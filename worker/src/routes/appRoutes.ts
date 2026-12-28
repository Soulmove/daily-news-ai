import { Hono } from 'hono'
import { requireUser } from '../authMiddleware'
import { nowShanghaiIso } from '../crypto'
import {
  buildCreatorDailyPack,
  buildCreatorMetricsReport,
  verifyCreatorMetricsToken,
  type CreatorFocus,
  type CreatorLang,
  type CreatorMetricsRange,
} from '../creatorApi'
import { getSiteSettings, getUserState, logAudit, sanitizeAvatarValue, saveUserState } from '../db'
import {
  PRESENCE_STATUS_CACHE_KEY,
  getRealOnlineCounts,
  isBotUserAgent,
  markPresenceLeave,
  normalizeCountryCode,
  purgePresenceStatusEdgeCache,
  recordPresencePing,
  resolveOnlineDisplay,
  resolveSuggestedLangFromCountry,
  sanitizeAttributionToken,
} from '../presence'
import {
  ALLOWED_REACTION_KEYS,
  countRecentFeedback,
  createWaitlistEntry,
  getEditorialOverridesDoc,
  getPredictionCrowdStats,
  getReactionsBatch,
  isValidReactionKey,
  isValidReactionTargetType,
  listUserFeedback,
  saveFeedback,
  upsertContentReaction,
  upsertPredictionVote,
} from '../dbExtras'
import { handleQaAsk, type QaRequestBody } from '../qa'
import {
  ALLOWED_REASON_TAGS,
  ARENA_ANON_FULL_CACHE_KEY,
  ARENA_ANON_SLIM_CACHE_KEY,
  buildPredictionArenaPayload,
  computeEarlyMultiplier,
  createPredictionProposal,
  findPredictionDeadline,
  getActivePredictionBonusQaQuota,
  isPredictionLocked,
  isValidReasonTag,
  listUserPredictionProposals,
  purgePredictionArenaEdgeCache,
} from '../predictionArena'
import {
  QUOTES_CACHE_KEY,
  fetchAndBuildMarketQuotes,
  getDefaultEdgeCache,
  publishMarketQuotesEdgeToR2,
  safeWaitUntil,
} from '../quotes'
import { handleR2MirrorRequest } from '../r2Mirror'
import { checkAndHitRateLimit } from '../rateLimit'
import { resolveShareMeta } from '../shareMeta'
import type { Env, HonoVariables } from '../types'
import {
  AI_PROGRESS_CACHE_KEY,
  WIRE_CACHE_KEY,
  WIRE_HISTORY_CACHE_PREFIX,
  getWireHistoryDoc,
  getWireLatestDoc,
  publishWireSnapshotToR2,
} from '../wireCron'

export const publicAndCoreRoutes = new Hono<{ Bindings: Env; Variables: HonoVariables }>()

publicAndCoreRoutes.get('/health', (c) => {
  return c.json({
    status: 'ok',
    version: '6.0-cloudflare',
    access_mode: c.get('accessMode'),
    server_time: nowShanghaiIso(),
  })
})

publicAndCoreRoutes.get('/public/access-config', (c) => {
  const accessMode = c.get('accessMode')
  const visitorCountry = normalizeCountryCode(
    c.req.header('cf-ipcountry') || (c.req.raw as { cf?: { country?: string } }).cf?.country || '',
  )
  return c.json(
    {
      access_mode: accessMode,
      login_required: accessMode === 'private_gate',
      invite_required: accessMode !== 'public',
      site_url: c.env.SITE_PUBLIC_URL || 'https://mirrorinfo.xyz',
      data_base_url: c.env.DATA_PUBLIC_BASE_URL || 'https://data.mirrorinfo.xyz',
      data_fallback_base_url: '/api/r2-mirror',
      visitor_country: visitorCountry,
      suggested_lang: resolveSuggestedLangFromCountry(visitorCountry),
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

publicAndCoreRoutes.on(['GET', 'HEAD'], '/r2-mirror', (c) => handleR2MirrorRequest(c))
publicAndCoreRoutes.on(['GET', 'HEAD'], '/r2-mirror/*', (c) => handleR2MirrorRequest(c))

publicAndCoreRoutes.get('/public/settings', async (c) => {
  const rawSettings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const {
    online_counter_mode: _m,
    online_real_scope: _s,
    online_sim_base: _b,
    online_sim_delta: _d,
    online_sim_interval_sec: _i,
    ...publicSettings
  } = rawSettings
  return c.json(publicSettings, 200, { 'Cache-Control': 'no-store' })
})

// ---------------- Live Online Presence & Visit Telemetry ----------------

async function readJsonBodySafe<T extends Record<string, unknown>>(c: {
  req: { raw: Request; text: () => Promise<string> }
}): Promise<{ aborted: boolean; body: T }> {
  if (c.req.raw?.signal?.aborted) {
    return { aborted: true, body: {} as T }
  }
  let rawText = ''
  try {
    rawText = await c.req.text()
  } catch {
    return { aborted: Boolean(c.req.raw?.signal?.aborted), body: {} as T }
  }
  if (c.req.raw?.signal?.aborted) {
    return { aborted: true, body: {} as T }
  }
  if (!rawText || !rawText.trim()) {
    return { aborted: false, body: {} as T }
  }
  try {
    const parsed = JSON.parse(rawText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { aborted: false, body: parsed as T }
    }
  } catch {
    // Ignore malformed JSON body
  }
  return { aborted: false, body: {} as T }
}

publicAndCoreRoutes.post('/presence/ping', async (c) => {
  const { aborted, body } = await readJsonBodySafe<{
    is_visit?: boolean
    platform?: string
    tab?: string
    device_id?: string
    utm_source?: string
    utm_medium?: string
    utm_campaign?: string
    referrer?: string
    landing_tab?: string
  }>(c)
  if (aborted) {
    return new Response(null, { status: 204 })
  }
  const userAgent = c.req.header('user-agent') || ''
  if (!c.get('user') && isBotUserAgent(userAgent)) {
    return c.json(
      {
        ok: true,
        skipped_bot: true,
        enabled: false,
        count: 0,
        label: '在线',
        mode: 'real',
        real_scope: 'all',
        server_time_ms: Date.now(),
        poll_interval_sec: 90,
        sim_drift: null,
      },
      200,
      { 'Cache-Control': 'public, max-age=300' },
    )
  }
  const hasDevHeader = Boolean((c.req.header('x-device-id') || '').trim())
  const rawDev = typeof body.device_id === 'string' ? body.device_id.trim() : ''
  const sessionKey =
    !hasDevHeader && rawDev.length >= 8 && rawDev.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(rawDev)
      ? `dev:${rawDev}`
      : c.get('deviceId')
  const cfInfo = (c.req.raw as {
    cf?: { country?: string; city?: string; region?: string; asn?: number | string; asOrganization?: string }
  }).cf
  const cfCountry = String(c.req.header('cf-ipcountry') || cfInfo?.country || '').trim()
  const cfAsn = Number(cfInfo?.asn || 0)
  await recordPresencePing(c.env.DB, {
    sessionKey,
    ip: c.get('clientIp'),
    country: cfCountry,
    city: String(cfInfo?.city || '').trim(),
    region: String(cfInfo?.region || '').trim(),
    asn: Number.isFinite(cfAsn) && cfAsn > 0 ? Math.round(cfAsn) : 0,
    asOrg: String(cfInfo?.asOrganization || '').trim(),
    user: c.get('user'),
    platform: body.platform,
    tab: body.tab,
    userAgent,
    isVisit: Boolean(body.is_visit),
    utmSource: body.is_visit ? body.utm_source : undefined,
    utmMedium: body.is_visit ? body.utm_medium : undefined,
    utmCampaign: body.is_visit ? body.utm_campaign : undefined,
    referrer: body.is_visit ? body.referrer : undefined,
    landingTab: body.is_visit ? body.landing_tab : undefined,
  })
  if (body.is_visit) {
    await purgePresenceStatusEdgeCache()
  }
  const [settings, realCounts] = await Promise.all([
    getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE),
    getRealOnlineCounts(c.env.DB),
  ])
  return c.json({ ok: true, ...resolveOnlineDisplay(settings, realCounts) }, 200, {
    'Cache-Control': 'no-store',
  })
})

publicAndCoreRoutes.post('/presence/leave', async (c) => {
  const { aborted, body } = await readJsonBodySafe<{ device_id?: string }>(c)
  if (aborted) {
    return new Response(null, { status: 204 })
  }
  if (!c.get('user') && isBotUserAgent(c.req.header('user-agent') || '')) {
    return c.json({ ok: true, skipped_bot: true }, 200, { 'Cache-Control': 'no-store' })
  }
  const rawDev = typeof body.device_id === 'string' ? body.device_id.trim() : ''
  const sessionKey =
    rawDev.length >= 8 && rawDev.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(rawDev)
      ? `dev:${rawDev}`
      : c.get('deviceId')
  await markPresenceLeave(c.env.DB, sessionKey)
  await purgePresenceStatusEdgeCache()
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' })
})

publicAndCoreRoutes.get('/presence/status', async (c) => {
  const cache = getDefaultEdgeCache()
  const cacheReq = new Request(PRESENCE_STATUS_CACHE_KEY)

  if (cache) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Ignore cache miss error
    }
  }

  const [settings, realCounts] = await Promise.all([
    getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE),
    getRealOnlineCounts(c.env.DB),
  ])
  const bodyStr = JSON.stringify({ ok: true, ...resolveOnlineDisplay(settings, realCounts) })

  if (cache) {
    const cacheResp = new Response(bodyStr, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=8',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }

  return new Response(bodyStr, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-MirrorBrief-Cache': 'MISS',
    },
  })
})

publicAndCoreRoutes.get('/public/overrides', async (c) => {
  const doc = await getEditorialOverridesDoc(c.env.DB)
  return c.json(doc, 200, { 'Cache-Control': 'no-store' })
})

// ---------------- Market Quotes (45s Edge Cache + R2 Fallback) ----------------

function httpCacheControl(
  c: { get: (k: 'accessMode') => 'private_gate' | 'invite_only' | 'public' },
  publicDirective: string,
): string {
  return c.get('accessMode') === 'private_gate' ? 'private, no-store' : publicDirective
}

publicAndCoreRoutes.get('/market/quotes', async (c) => {
  const cache = getDefaultEdgeCache()
  const cacheReq = new Request(QUOTES_CACHE_KEY)

  if (cache) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': httpCacheControl(c, 'public, max-age=45'),
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Cache read failure ignored
    }
  }

  const doc = await fetchAndBuildMarketQuotes(c.env)
  const bodyStr = JSON.stringify(doc)

  if (doc.status === 'ok') {
    await safeWaitUntil(c, publishMarketQuotesEdgeToR2(c.env, doc))
  }

  if (cache && doc.status !== 'unavailable') {
    const cacheResp = new Response(bodyStr, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': doc.status === 'ok' ? 'public, max-age=45' : 'public, max-age=15',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }

  return new Response(bodyStr, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': httpCacheControl(c, 'public, max-age=45'),
      'X-MirrorBrief-Cache': 'MISS',
    },
  })
})

// ---------------- 7x24 Live Wire (30s Edge Cache replacing SSE) ----------------

publicAndCoreRoutes.get('/wire/latest', async (c) => {
  const cache = getDefaultEdgeCache()
  const cacheReq = new Request(WIRE_CACHE_KEY)

  if (cache) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': httpCacheControl(c, 'public, max-age=30'),
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Ignore cache miss error
    }
  }

  const doc = await getWireLatestDoc(c.env)
  const bodyStr = JSON.stringify(doc)

  if (doc.status === 'ok' && c.env.R2_DATA) {
    await safeWaitUntil(c, publishWireSnapshotToR2(c.env, doc))
  }

  if (cache && doc.status === 'ok') {
    const cacheResp = new Response(bodyStr, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=30',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }

  return new Response(bodyStr, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': httpCacheControl(c, 'public, max-age=30'),
      'X-MirrorBrief-Cache': 'MISS',
    },
  })
})

publicAndCoreRoutes.get('/wire/history', async (c) => {
  const rawDay = (c.req.query('day') || '').trim()
  const rawDays = Number(c.req.query('days') || 0)
  const importance = c.req.query('importance') === 'high' ? 'high' : 'all'
  const before = (c.req.query('before') || '').trim()
  const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') || 80)))
  const cacheKey = `${WIRE_HISTORY_CACHE_PREFIX}day=${encodeURIComponent(rawDay)}&days=${rawDays || 0}&imp=${importance}&before=${encodeURIComponent(before)}&limit=${limit}`
  const cache = getDefaultEdgeCache()
  const cacheReq = new Request(cacheKey)

  if (cache && c.get('accessMode') !== 'private_gate') {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=60',
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Ignore cache error
    }
  }

  const doc = await getWireHistoryDoc(c.env, {
    day: rawDay || undefined,
    days: Number.isFinite(rawDays) && rawDays > 0 ? rawDays : undefined,
    importance,
    before: before || undefined,
    limit,
  })
  const bodyStr = JSON.stringify(doc)

  if (cache && c.get('accessMode') !== 'private_gate') {
    const cacheResp = new Response(bodyStr, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }

  return new Response(bodyStr, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': httpCacheControl(c, 'public, max-age=60'),
      'X-MirrorBrief-Cache': 'MISS',
    },
  })
})

publicAndCoreRoutes.get('/ai-progress/latest', async (c) => {
  const cache = getDefaultEdgeCache()
  const cacheReq = new Request(AI_PROGRESS_CACHE_KEY)

  if (cache) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': httpCacheControl(c, 'public, max-age=60'),
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Ignore
    }
  }

  const r2Obj = await c.env.R2_DATA.get('data/ai_progress.json')
  if (!r2Obj) {
    return c.json({
      schema_version: '4.0',
      generated_at: '',
      batch_id: '',
      weekly_digest: { period_label: '', summary: '', highlights: [] },
      companies: [],
      timeline: [],
    })
  }

  const rawText = await r2Obj.text()
  if (cache) {
    const cacheResp = new Response(rawText, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }

  return new Response(rawText, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': httpCacheControl(c, 'public, max-age=60'),
      'X-MirrorBrief-Cache': 'MISS',
    },
  })
})

// ---------------- User Encrypted Cloud Sync State ----------------

publicAndCoreRoutes.get('/user/state', requireUser, async (c) => {
  const user = c.get('user')!
  const st = await getUserState(c.env, user.id)
  if (!st) {
    return c.json({ has_state: false, state: null, updated_at: null, counts: null })
  }
  return c.json({ has_state: true, ...st })
})

publicAndCoreRoutes.put('/user/state', requireUser, async (c) => {
  const user = c.get('user')!
  const body = (await c.req.json().catch(() => null)) as { state?: Record<string, unknown> } | null
  if (!body || !body.state || typeof body.state !== 'object') {
    return c.json({ detail: '无效的云端同步载荷' }, 400)
  }

  const rawBytes = new TextEncoder().encode(JSON.stringify(body.state)).length
  if (rawBytes > 2 * 1024 * 1024) {
    return c.json({ detail: '同步数据包超过 2 MB 上限' }, 413)
  }

  const sanitized: Record<string, unknown> = { ...body.state }
  delete sanitized.ai_client_config
  if ('avatar' in sanitized) {
    sanitized.avatar = sanitizeAvatarValue(sanitized.avatar)
  }

  const res = await saveUserState(c.env, { userId: user.id, payload: sanitized })
  await logAudit(c.env.DB, {
    action: 'sync_push',
    userId: user.id,
    username: user.username,
    detail: `Synced ${rawBytes}B AES-256-GCM state`,
    ip: c.get('clientIp'),
  })
  return c.json({
    ok: true,
    ...res,
    avatar: 'avatar' in sanitized ? sanitized.avatar : user.avatar || '',
  })
})

// ---------------- Predictions Crowd Consensus & Arena ----------------

publicAndCoreRoutes.get('/predictions/arena', async (c) => {
  const user = c.get('user')
  const accessMode = c.get('accessMode')
  const includePublic = !['0', 'false'].includes((c.req.query('include_public') || '').trim().toLowerCase())

  if (!user && accessMode !== 'private_gate') {
    const cache = getDefaultEdgeCache()
    const cacheKey = includePublic ? ARENA_ANON_FULL_CACHE_KEY : ARENA_ANON_SLIM_CACHE_KEY
    const cacheReq = new Request(cacheKey)
    if (cache) {
      try {
        const hit = await cache.match(cacheReq)
        if (hit) {
          return new Response(hit.body, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=15',
              'X-MirrorBrief-Cache': 'HIT',
            },
          })
        }
      } catch {
        // Ignore cache miss error
      }
    }

    const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
    const minUnlock = Math.max(1, Math.min(50, Number(settings.crowd_vote_min_unlock ?? 3)))
    const payload = await buildPredictionArenaPayload(c.env, {
      userId: null,
      minVotes: minUnlock,
      includePublic,
    })
    const bodyStr = JSON.stringify(payload)
    if (cache) {
      const cacheResp = new Response(bodyStr, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=15',
        },
      })
      await safeWaitUntil(c, cache.put(cacheReq, cacheResp))
    }
    return new Response(bodyStr, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=15',
        'X-MirrorBrief-Cache': 'MISS',
      },
    })
  }

  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const minUnlock = Math.max(1, Math.min(50, Number(settings.crowd_vote_min_unlock ?? 3)))
  const payload = await buildPredictionArenaPayload(c.env, {
    userId: user ? user.id : null,
    minVotes: minUnlock,
    includePublic,
  })
  return c.json(payload, 200, {
    'Cache-Control': accessMode === 'private_gate' ? 'private, no-store' : 'no-store',
  })
})

publicAndCoreRoutes.get('/predictions/crowd', async (c) => {
  const user = c.get('user')
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const minUnlock = Math.max(1, Math.min(50, Number(settings.crowd_vote_min_unlock ?? 3)))
  const stats = await getPredictionCrowdStats(c.env.DB, {
    userId: user ? user.id : null,
    minVotes: minUnlock,
  })
  return c.json(stats, 200, { 'Cache-Control': 'no-store' })
})

publicAndCoreRoutes.put('/predictions/:predictionId/vote', requireUser, async (c) => {
  const user = c.get('user')!
  const pid = decodeURIComponent(c.req.param('predictionId') || '').trim()
  if (!pid || pid.length > 120) {
    return c.json({ detail: '无效的预测条目 ID' }, 400)
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    prob_pct?: number
    reason_tag?: string
    challenger_ref?: string
  }
  const prob = Number(body.prob_pct)
  if (!Number.isFinite(prob) || prob < 5 || prob > 95) {
    return c.json({ detail: '概率值须在 5 至 95 之间' }, 422)
  }
  const reasonTag = String(body.reason_tag || '').trim()
  if (!isValidReasonTag(reasonTag)) {
    return c.json({ detail: `无效的判断逻辑标签，仅支持：${ALLOWED_REASON_TAGS.join(' / ')}` }, 400)
  }

  const deadlineInfo = await findPredictionDeadline(c.env, pid)
  if (deadlineInfo.found && isPredictionLocked(deadlineInfo.due_at, deadlineInfo.status, deadlineInfo.lock_at)) {
    return c.json(
      {
        detail: '该预测题已封盘，正在等待客观结算，禁止继续投票',
        locked: true,
      },
      400,
    )
  }

  const earlyMultiplier = deadlineInfo.found
    ? computeEarlyMultiplier(deadlineInfo.created_at, deadlineInfo.lock_at)
    : 1.0

  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const minUnlock = Math.max(1, Math.min(50, Number(settings.crowd_vote_min_unlock ?? 3)))
  await upsertPredictionVote(c.env.DB, {
    predictionId: pid,
    userId: user.id,
    probPct: prob,
    earlyMultiplier,
    reasonTag,
    challengerRef: String(body.challenger_ref || '').trim(),
  })
  await purgePredictionArenaEdgeCache()
  const stats = await getPredictionCrowdStats(c.env.DB, { userId: user.id, minVotes: minUnlock })
  return c.json(
    {
      ok: true,
      min_votes: stats.min_votes,
      early_multiplier: earlyMultiplier,
      reason_tag: reasonTag,
      item: stats.items[pid] ?? null,
      items: stats.items,
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

publicAndCoreRoutes.post('/predictions/proposals', requireUser, async (c) => {
  const user = c.get('user')!
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  if (settings.prediction_proposals_enabled === false) {
    return c.json({ detail: '当前未开放用户共创预测投稿，请联系管理员' }, 403)
  }
  const rl = await checkAndHitRateLimit(c.env.DB, {
    scope: 'pred_proposal_daily',
    key: `uid:${user.id}`,
    limit: 5,
    windowSec: 86_400,
  })
  if (!rl.allowed) {
    return c.json({ detail: '24 小时内最多投稿 5 条预测提案，请明日再试' }, 429)
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    category?: string
    title?: string
    question?: string
    win_rule?: string
    lose_rule?: string
    due_at?: string
  }
  const title = (body.title || '').trim()
  const question = (body.question || '').trim()
  const dueAt = (body.due_at || '').trim()
  if (title.length < 4 || question.length < 6) {
    return c.json({ detail: '请填写明确的预测标题（至少 4 字）与可核验问题（至少 6 字）' }, 400)
  }
  const dueMs = Date.parse(dueAt)
  if (!dueAt || !Number.isFinite(dueMs) || dueMs <= Date.now() + 3600_000) {
    return c.json({ detail: '预测到期时间须至少晚于当前时间 1 小时' }, 400)
  }
  const proposal = await createPredictionProposal(c.env.DB, {
    userId: user.id,
    username: user.username,
    category: (body.category || 'market').trim(),
    title,
    question,
    winRule: (body.win_rule || '').trim(),
    loseRule: (body.lose_rule || '').trim(),
    dueAt,
  })
  await logAudit(c.env.DB, {
    action: 'user_submit_prediction_proposal',
    userId: user.id,
    username: user.username,
    detail: `Proposal #${proposal.id}: ${title.slice(0, 60)}`,
    ip: c.get('clientIp'),
  })
  return c.json({ ok: true, proposal })
})

publicAndCoreRoutes.get('/predictions/proposals/mine', requireUser, async (c) => {
  const user = c.get('user')!
  const items = await listUserPredictionProposals(c.env.DB, user.id)
  return c.json({ items }, 200, { 'Cache-Control': 'no-store' })
})

publicAndCoreRoutes.get('/share/meta', async (c) => {
  const rawType = (c.req.query('type') || 'pred').trim()
  const id = (c.req.query('id') || '').trim()
  if (!id || (rawType !== 'pred' && rawType !== 'event')) {
    return c.json({ detail: '请提供有效的分享类型 (pred/event) 与 id' }, 400)
  }
  const meta = await resolveShareMeta(c.env, {
    type: rawType,
    id,
    p: c.req.query('p'),
    ref: c.req.query('ref'),
  })
  return c.json({ type: rawType, id, ...meta }, 200, { 'Cache-Control': 'public, max-age=120' })
})

// ---------------- Feedback ----------------

publicAndCoreRoutes.post('/feedback', async (c) => {
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  if (!settings.feedback_enabled) {
    return c.json({ detail: '意见反馈通道当前维护中，请通过页面公布的联系方式直接联系团队' }, 403)
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    content?: string
    contact?: string
    category?: string
    page_url?: string
  }
  const text = (body.content || '').trim()
  if (text.length < 4) {
    return c.json({ detail: '请至少填写 4 个字的反馈或问题描述' }, 400)
  }

  const user = c.get('user')
  const ip = c.get('clientIp')
  const devRaw = (c.req.header('x-device-id') || '').trim().slice(0, 80)
  const limitN = Number(settings.feedback_daily_limit ?? 5)
  const recentN = await countRecentFeedback(c.env.DB, {
    ip,
    userId: user ? user.id : null,
    deviceId: devRaw,
    hours: 24,
  })
  if (recentN >= limitN) {
    return c.json({ detail: `24 小时内最多提交 ${limitN} 条反馈，感谢您的理解与支持` }, 429)
  }

  const saved = await saveFeedback(c.env.DB, {
    content: text,
    contact: (body.contact || '').trim(),
    category: (body.category || 'suggestion').trim() || 'suggestion',
    pageUrl: (body.page_url || '').trim(),
    ip,
    userId: user ? user.id : null,
    username: user ? user.username : '',
    deviceId: devRaw,
  })
  await logAudit(c.env.DB, {
    action: 'user_feedback',
    userId: user ? user.id : null,
    username: (user?.username || body.contact || 'guest').slice(0, 32),
    detail: text.slice(0, 120),
    ip,
  })
  return c.json({ ok: true, ...saved })
})

publicAndCoreRoutes.get('/feedback/mine', async (c) => {
  const user = c.get('user')
  const devRaw = (c.req.header('x-device-id') || '').trim().slice(0, 80)
  const items = await listUserFeedback(c.env.DB, {
    userId: user ? user.id : null,
    deviceId: devRaw,
  })
  return c.json({ items })
})

// ---------------- Waitlist Application (Stage 3/4) ----------------

publicAndCoreRoutes.post('/public/waitlist', async (c) => {
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  if (!settings.invite_waitlist_enabled) {
    return c.json({ detail: '当前未开放候补席位申请，请联系邀请人或管理员' }, 403)
  }
  const ip = c.get('clientIp')
  const rl = await checkAndHitRateLimit(c.env.DB, {
    scope: 'waitlist_submit',
    key: ip,
    limit: 5,
    windowSec: 3600,
  })
  if (!rl.allowed) {
    return c.json({ detail: '提交过于频繁，请 1 小时后再试' }, 429)
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    contact?: string
    focus_areas?: string | string[]
    note?: string
  }
  const contact = (body.contact || '').trim()
  if (contact.length < 3 || contact.length > 160) {
    return c.json({ detail: '请填写有效的联系方式（邮箱、手机号或微信号，至少 3 个字符）' }, 400)
  }
  const focusAreas = Array.isArray(body.focus_areas)
    ? body.focus_areas.map((s) => String(s || '').trim()).filter(Boolean).join('、')
    : String(body.focus_areas || '').trim()
  const row = await createWaitlistEntry(c.env.DB, {
    contact,
    focusAreas,
    note: String(body.note || '').trim(),
    ip,
  })
  await logAudit(c.env.DB, {
    action: 'public_waitlist_submit',
    username: contact.slice(0, 48),
    detail: `Waitlist #${row.id} focus=${focusAreas.slice(0, 80)}`,
    ip,
  })
  return c.json({ ok: true, id: row.id, status: row.status })
})

// ---------------- Structured 1-Click Reactions (Zero Open-Text UGC) ----------------

function resolveReactionVoterKey(c: {
  get: ((k: 'user') => { id: number } | null) & ((k: 'deviceId') => string) & ((k: 'clientIp') => string)
}): string {
  const user = c.get('user')
  if (user) return `u:${user.id}`
  const dev = (c.get('deviceId') || '').trim()
  if (dev && dev !== 'anonymous') return `dev:${dev.slice(0, 80)}`
  return `ip:${(c.get('clientIp') || 'unknown').slice(0, 64)}`
}

publicAndCoreRoutes.get('/reactions/batch', async (c) => {
  const rawType = (c.req.query('target_type') || '').trim()
  if (!isValidReactionTargetType(rawType)) {
    return c.json({ detail: '无效的 target_type，仅支持 event / finance / prediction' }, 400)
  }
  const idsRaw = (c.req.query('ids') || '').trim()
  const ids = idsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const voterKey = resolveReactionVoterKey(c)
  const items = await getReactionsBatch(c.env.DB, {
    targetType: rawType,
    ids,
    voterKey,
  })
  return c.json(
    {
      target_type: rawType,
      allowed_keys: ALLOWED_REACTION_KEYS[rawType],
      items,
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

publicAndCoreRoutes.post('/reactions', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    target_type?: string
    target_id?: string
    reaction_key?: string
  }
  const rawType = (body.target_type || '').trim()
  const targetId = (body.target_id || '').trim()
  const reactionKey = (body.reaction_key || '').trim()
  if (!isValidReactionTargetType(rawType)) {
    return c.json({ detail: '无效的 target_type，仅支持 event / finance / prediction' }, 400)
  }
  if (!targetId || targetId.length > 120) {
    return c.json({ detail: '无效的 target_id' }, 400)
  }
  if (!isValidReactionKey(rawType, reactionKey)) {
    return c.json({ detail: `无效的表态键值 ${reactionKey}` }, 400)
  }
  const voterKey = resolveReactionVoterKey(c)
  const item = await upsertContentReaction(c.env.DB, {
    targetType: rawType,
    targetId,
    voterKey,
    reactionKey,
  })
  return c.json({ ok: true, item }, 200, { 'Cache-Control': 'no-store' })
})

// ---------------- Guest Email Digest Subscribe / Unsubscribe ----------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const ALLOWED_SUB_TOPICS = new Set(['tech_daily', 'today', 'weekly', 'finance'])

function generateUnsubToken(): string {
  const bytes = new Uint8Array(18)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

publicAndCoreRoutes.post('/public/subscribe', async (c) => {
  const { aborted, body } = await readJsonBodySafe<{
    email?: string
    lang?: string
    topics?: string[]
    utm_source?: string
    utm_medium?: string
    utm_campaign?: string
  }>(c)
  if (aborted) return new Response(null, { status: 204 })

  const email = String(body.email || '').trim().toLowerCase().slice(0, 160)
  if (!EMAIL_RE.test(email)) {
    return c.json({ ok: false, detail: '请输入有效的邮箱地址' }, 400)
  }

  const clientIp = c.get('clientIp')
  const nowIso = nowShanghaiIso()
  const oneHourAgoIso = new Date(Date.now() - 3600_000 + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00'

  const existing = await c.env.DB.prepare('SELECT id, status FROM email_subscribers WHERE email = ?1 LIMIT 1')
    .bind(email)
    .first<{ id: number; status: string }>()

  if (!existing && clientIp && clientIp !== 'unknown') {
    const recent = await c.env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM email_subscribers WHERE ip = ?1 AND created_at >= ?2',
    )
      .bind(clientIp, oneHourAgoIso)
      .first<{ cnt: number }>()
    if (Number(recent?.cnt ?? 0) >= 5) {
      return c.json({ ok: false, detail: '操作过于频繁，请稍后再试' }, 429)
    }
  }

  const lang = body.lang === 'en' ? 'en' : 'zh'
  const topics = Array.isArray(body.topics)
    ? body.topics.map((x) => String(x || '').trim()).filter((x) => ALLOWED_SUB_TOPICS.has(x))
    : []
  const topicsJson = JSON.stringify(topics.length > 0 ? Array.from(new Set(topics)) : ['tech_daily', 'today'])
  const utmSource = sanitizeAttributionToken(body.utm_source, 36)
  const utmMedium = sanitizeAttributionToken(body.utm_medium, 36)
  const utmCampaign = sanitizeAttributionToken(body.utm_campaign, 48)

  if (existing) {
    await c.env.DB.prepare(
      `UPDATE email_subscribers
       SET lang = ?1, topics_json = ?2, status = 'active', updated_at = ?3
       WHERE id = ?4`,
    )
      .bind(lang, topicsJson, nowIso, existing.id)
      .run()
    return c.json(
      {
        ok: true,
        already_subscribed: existing.status === 'active',
        message: existing.status === 'active' ? '你已订阅每日简报，偏好已更新' : '已重新恢复订阅每日简报',
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  }

  await c.env.DB.prepare(
    `INSERT INTO email_subscribers (
       email, lang, topics_json, status, unsubscribe_token, utm_source, utm_medium, utm_campaign, ip, created_at, updated_at
     ) VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
  )
    .bind(email, lang, topicsJson, generateUnsubToken(), utmSource, utmMedium, utmCampaign, clientIp, nowIso)
    .run()

  return c.json(
    {
      ok: true,
      already_subscribed: false,
      message: lang === 'en' ? 'Subscribed! You will receive our daily verified briefing.' : '订阅成功！我们将在每日更新时向你发送精选简报。',
    },
    200,
    { 'Cache-Control': 'no-store' },
  )
})

publicAndCoreRoutes.get('/public/unsubscribe', async (c) => {
  const token = (c.req.query('token') || '').trim()
  if (!token || token.length < 16) {
    return c.html('<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>无效的退订链接 / Invalid link</h2></body></html>', 400)
  }
  const res = await c.env.DB.prepare(
    "UPDATE email_subscribers SET status = 'unsubscribed', updated_at = ?1 WHERE unsubscribe_token = ?2",
  )
    .bind(nowShanghaiIso(), token)
    .run()
  const ok = Number(res.meta?.changes ?? 0) > 0
  return c.html(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>镜信退订确认</title></head>
    <body style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
      <main style="max-width:440px;background:#1e293b;border-radius:16px;padding:28px;text-align:center;">
        <h2 style="margin:0 0 12px;">${ok ? '已成功退订每日简报' : '未找到对应的订阅记录'}</h2>
        <p style="color:#cbd5e1;font-size:14px;line-height:1.6;">${ok ? 'You have been unsubscribed from MirrorBrief Daily Digest.' : 'The subscription may have already been removed.'}</p>
        <a href="https://www.mirrorinfo.xyz/" style="display:inline-block;margin-top:16px;padding:10px 18px;border-radius:10px;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;">返回镜信首页</a>
      </main>
    </body></html>`,
    200,
  )
})

// ---------------- Evidence Q&A ----------------

publicAndCoreRoutes.post('/qa/ask', async (c) => {
  const user = c.get('user')
  const body = (await c.req.json().catch(() => ({}))) as QaRequestBody
  let bonusQa = 0
  if (user) {
    const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
    if (settings.prediction_rewards_enabled !== false) {
      bonusQa = await getActivePredictionBonusQaQuota(c.env.DB, user.id)
    }
  }
  const result = await handleQaAsk(c.env, body, {
    clientIp: c.get('clientIp'),
    userId: user ? user.id : null,
    deviceId: c.get('deviceId'),
    extraQaQuota: user ? Number(user.extra_qa_quota ?? 0) + bonusQa : 0,
  })
  return c.json(result.payload, result.status as 200 | 400 | 429)
})

// ---------------- Muse & Dot Creator API (Zero-PII + Read-Only Material Pack) ----------------

publicAndCoreRoutes.get('/creator/daily-pack', async (c) => {
  const rawFocus = (c.req.query('focus') || 'all').trim().toLowerCase()
  const focus: CreatorFocus = rawFocus === 'tech' || rawFocus === 'finance' ? rawFocus : 'all'
  const rawLang = (c.req.query('lang') || 'both').trim().toLowerCase()
  const lang: CreatorLang = rawLang === 'zh' || rawLang === 'en' ? rawLang : 'both'
  const rawLimit = Number(c.req.query('limit') || 12)
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, Math.round(rawLimit))) : 12

  const pack = await buildCreatorDailyPack(c.env, { focus, lang, limit })
  return c.json(pack, 200, {
    'Cache-Control': 'public, max-age=120',
  })
})

publicAndCoreRoutes.get('/creator/metrics', async (c) => {
  const user = c.get('user')
  const isAdmin = Boolean(user && (user.role === 'admin' || user.role === 'super_admin'))
  if (!isAdmin) {
    const candidate = (c.req.header('x-creator-token') || c.req.query('token') || '').trim()
    const valid = await verifyCreatorMetricsToken(c.env.DB, candidate)
    if (!valid) {
      return c.json(
        { ok: false, detail: '需要有效的 Creator Token（?token= 或 X-Creator-Token）或管理员身份' },
        401,
        { 'Cache-Control': 'no-store' },
      )
    }
  }
  const rawRange = (c.req.query('range') || 'all').trim().toLowerCase()
  const range: CreatorMetricsRange =
    rawRange === 'today' || rawRange === '7d' || rawRange === '30d' ? rawRange : 'all'
  const settings = await getSiteSettings(c.env.DB, c.env.SITE_ACCESS_MODE)
  const report = await buildCreatorMetricsReport(c.env.DB, settings, { range })
  return c.json(report, 200, {
    'Cache-Control': 'private, no-store',
  })
})
