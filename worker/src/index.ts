import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { cleanupOldAiUsageEvents, ensureLatest21hAiSnapshot } from './aiTelemetry'
import { attachContextMiddleware, isR2MirrorPath } from './authMiddleware'
import { ensureBootstrapAdmin } from './db'
import { cleanupOldPresenceAndTraffic } from './presence'
import { runPredictionArenaCron } from './predictionArena'
import { fetchAndBuildMarketQuotes, publishMarketQuotesEdgeToR2 } from './quotes'
import { adminRoutes } from './routes/admin'
import { publicAndCoreRoutes } from './routes/appRoutes'
import { authRoutes } from './routes/auth'
import { registerSeoAndRedirectRoutes, shareMetaRoutes } from './shareMeta'
import type { Env, HonoVariables } from './types'
import { archiveDailyWireSnapshotsToR2, cleanupOldWireItems, runWireCron } from './wireCron'

const PRIVATE_GATE_PUBLIC_ALLOWLIST = new Set([
  '/api/health',
  '/api/public/settings',
  '/api/public/access-config',
  '/api/public/waitlist',
  '/api/public/subscribe',
  '/api/public/unsubscribe',
  '/api/creator/daily-pack',
  '/api/creator/metrics',
  '/api/presence/ping',
  '/api/presence/leave',
  '/api/presence/status',
  '/api/share/meta',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/send-code',
  '/api/auth/reset-password',
])

export function createWorkerApp() {
  const app = new Hono<{ Bindings: Env; Variables: HonoVariables }>()

  app.use(
    '/api/*',
    cors({
      origin: (origin, c) => {
        if (!origin) return '*'
        const allowedRaw = String(c.env?.ALLOWED_ORIGINS || 'https://mirrorinfo.xyz,https://www.mirrorinfo.xyz')
        const allowedList = allowedRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        if (
          allowedList.includes(origin) ||
          origin.startsWith('http://localhost:') ||
          origin.startsWith('http://127.0.0.1:')
        ) {
          return origin
        }
        return allowedList[0] || 'https://mirrorinfo.xyz'
      },
      allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Authorization', 'Content-Type', 'X-Device-ID', 'X-Creator-Token', 'If-None-Match'],
      exposeHeaders: ['ETag', 'X-MirrorBrief-Source', 'X-MirrorBrief-Cache'],
      maxAge: 86400,
    }),
  )

  app.use('/api/*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname
    if (!isR2MirrorPath(pathname)) {
      await ensureBootstrapAdmin(c.env)
    }
    await next()
  })

  app.use('/api/*', attachContextMiddleware)

  // Global SITE_ACCESS_MODE gate for protected content & APIs
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      await next()
      return
    }
    const mode = c.get('accessMode')
    if (mode === 'private_gate' && !c.get('user')) {
      const path = new URL(c.req.url).pathname
      if (!PRIVATE_GATE_PUBLIC_ALLOWLIST.has(path)) {
        return c.json(
          {
            detail: '私有访问模式：请先登录账号后再读取站内数据',
            access_mode: 'private_gate',
            login_required: true,
          },
          401,
        )
      }
    }
    await next()
  })

  app.route('/s', shareMetaRoutes)
  registerSeoAndRedirectRoutes(app)
  app.route('/api/auth', authRoutes)
  app.route('/api/admin', adminRoutes)
  app.route('/api', publicAndCoreRoutes)

  app.notFound((c) => c.json({ detail: 'API route not found' }, 404))

  app.onError((err, c) => {
    if (err instanceof Error && err.name === 'AbortError') {
      return new Response(null, { status: 499 })
    }
    console.error('Worker error:', err)
    return c.json({ detail: '服务内部异常，请稍后重试' }, 500)
  })

  return app
}

const app = createWorkerApp()

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureBootstrapAdmin(env)
        try {
          await runWireCron(env)
        } catch (err) {
          console.error('runWireCron failed:', err)
        }
        try {
          await runPredictionArenaCron(env)
        } catch (err) {
          console.error('runPredictionArenaCron failed:', err)
        }
        try {
          const schedMs = _controller?.scheduledTime || Date.now()
          const cstDt = new Date(schedMs + 8 * 3600_000)
          const cstHour = cstDt.getUTCHours()
          const cstMin = cstDt.getUTCMinutes()
          if (cstHour === 21 && cstMin <= 35 && cstMin % 10 < 2) {
            await ensureLatest21hAiSnapshot(env, schedMs, false)
          }
          if (cstMin % 10 < 2) {
            try {
              const qDoc = await fetchAndBuildMarketQuotes(env)
              if (qDoc.status === 'ok') {
                await publishMarketQuotesEdgeToR2(env, qDoc)
              }
            } catch (err) {
              console.error('publishMarketQuotesEdgeToR2 failed:', err)
            }
          }
          if (cstMin % 30 < 2) {
            await archiveDailyWireSnapshotsToR2(env, schedMs)
            await cleanupOldWireItems(env.DB)
            await cleanupOldPresenceAndTraffic(env.DB)
            await cleanupOldAiUsageEvents(env.DB)
          }
        } catch (err) {
          console.error('periodic telemetry maintenance failed:', err)
        }
      })(),
    )
  },
}
