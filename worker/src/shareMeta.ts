import { Hono } from 'hono'
import { getEffectiveAccessMode } from './db'
import { findPredictionDeadline } from './predictionArena'
import { getDefaultEdgeCache, safeWaitUntil, type WaitUntilHost } from './quotes'
import type { Env, HonoVariables } from './types'

export const shareMetaRoutes = new Hono<{ Bindings: Env; Variables: HonoVariables }>()

const SITEMAP_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/sitemap_xml_v1'
const RSS_FEED_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/rss_feed_xml_v1'
const TECH_DAILY_OG_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/tech_daily_og_v1'

const CRAWLER_UA_RE =
  /(twitterbot|facebookexternalhit|facebot|telegrambot|slackbot|whatsapp|linkedinbot|discordbot|lark|feishu|micromessenger|dingtalk|qq\/|bingbot|googlebot|baiduspider|curl\/|wget\/)/i

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function getSiteOrigin(env: Env): string {
  return String(env.SITE_PUBLIC_URL || 'https://mirrorinfo.xyz').replace(/\/+$/, '')
}

async function findEventSummaryForShare(
  env: Env,
  eventId: string,
): Promise<{ title: string; summary: string; sourceCount: number } | null> {
  for (const cat of ['finance', 'global', 'tech', 'general']) {
    try {
      const obj = await env.R2_DATA.get(`analysis_${cat}.json`)
      if (!obj) continue
      const doc = (await obj.json()) as { events?: Array<Record<string, unknown>> }
      for (const ev of doc.events || []) {
        if (String(ev.event_id || '') === eventId) {
          const sources = Array.isArray(ev.sources) ? ev.sources : []
          const summaryRaw = String(ev.fact_summary || ev.ai_analysis || ev.summary || '').trim()
          return {
            title: String(ev.title_zh || ev.title || '镜信核验事件简报'),
            summary: summaryRaw.slice(0, 140),
            sourceCount: sources.length,
          }
        }
      }
    } catch {
      continue
    }
  }
  return null
}

async function findWeeklyDigestForShare(
  env: Env,
  weekId: string,
): Promise<{ weekId: string; dateRange: string; weekTheme: string; thesisSummary: string } | null> {
  const candidates = weekId === 'latest' ? ['data/weekly_digest.json'] : [`data/weekly_digests/${weekId}.json`, 'data/weekly_digest.json']
  for (const key of candidates) {
    try {
      const obj = await env.R2_DATA.get(key)
      if (!obj) continue
      const doc = (await obj.json()) as {
        week_id?: string
        date_range_label?: string
        week_theme?: string
        executive_thesis?: string[]
        stats?: { selected_items?: number; p0_count?: number }
      }
      const theme = String(doc.week_theme || '').trim()
      if (!theme) continue
      const bullets = Array.isArray(doc.executive_thesis) ? doc.executive_thesis.filter(Boolean).slice(0, 2) : []
      const statPrefix = doc.stats?.selected_items
        ? `精选 ${doc.stats.selected_items} 件本周真大事（${doc.stats.p0_count || 0} 件 P0 重磅）· `
        : ''
      return {
        weekId: String(doc.week_id || weekId),
        dateRange: String(doc.date_range_label || ''),
        weekTheme: theme,
        thesisSummary: `${statPrefix}${bullets.join(' ')}`.trim().slice(0, 155),
      }
    } catch {
      continue
    }
  }
  return null
}

export async function resolveShareMeta(
  env: Env,
  opts: {
    type: 'pred' | 'event' | 'weekly'
    id: string
    p?: string
    ref?: string
  },
): Promise<{ title: string; description: string; target_url: string; found: boolean }> {
  const siteUrl = getSiteOrigin(env)
  const accessMode = await getEffectiveAccessMode(env.DB, env.SITE_ACCESS_MODE)
  const id = opts.id.trim().slice(0, 120)

  if (opts.type === 'weekly') {
    const dest = new URL(`${siteUrl}/`)
    dest.searchParams.set('tab', 'weekly')
    if (id && id !== 'latest') {
      dest.searchParams.set('week', id)
    }

    if (accessMode === 'private_gate') {
      return {
        title: '镜信 MirrorBrief · 每周大事盘点与下周走向',
        description: '登录镜信查看周一至周日去重精炼大事盘点、四大板块拆解与下周走向剧本。',
        target_url: dest.toString(),
        found: false,
      }
    }

    const wk = await findWeeklyDigestForShare(env, id || 'latest')
    if (wk) {
      return {
        title: `${wk.weekId} 一周大事：${wk.weekTheme} · 镜信`,
        description: wk.thesisSummary || `${wk.dateRange} 全球政经与 AI 核心大事一图看透。`,
        target_url: dest.toString(),
        found: true,
      }
    }

    return {
      title: '镜信 MirrorBrief · 每周大事盘点',
      description: '每周一至周日全球重要事件去重精炼 · 4 大板块拆解 + 下周走向动态。',
      target_url: dest.toString(),
      found: false,
    }
  }

  if (opts.type === 'pred') {
    const dest = new URL(`${siteUrl}/`)
    dest.searchParams.set('tab', 'calendar')
    dest.searchParams.set('pred', id)
    if (opts.p && Number.isFinite(Number(opts.p))) {
      dest.searchParams.set('p', String(Math.round(Number(opts.p))))
    }
    if (opts.ref) {
      dest.searchParams.set('ref', opts.ref.slice(0, 48))
    }

    if (accessMode === 'private_gate') {
      return {
        title: '镜信 MirrorBrief · 好友发起前瞻预测 PK',
        description: '登录镜信工作台参与可验证概率预判，查看实时人类共识与 AI 校准对比。',
        target_url: dest.toString(),
        found: false,
      }
    }

    const info = await findPredictionDeadline(env, id)
    if (info.found && info.title) {
      const pVal = opts.p && Number.isFinite(Number(opts.p)) ? Math.round(Number(opts.p)) : null
      const prefix = pVal !== null ? `我押 ${pVal}% | ` : ''
      const title = `${prefix}${info.title} · 镜信前瞻预测 PK`
      const desc = `${info.question || info.title}（镜信 AI 基准 ${Math.round(info.ai_prob_pct)}%${info.win_rule ? ` · 判定：${info.win_rule.slice(0, 60)}` : ''}）`
      return {
        title,
        description: desc,
        target_url: dest.toString(),
        found: true,
      }
    }

    return {
      title: '镜信 MirrorBrief · 前瞻预测对赌 PK',
      description: '点击参与概率推演并生成你的专属校验战绩。',
      target_url: dest.toString(),
      found: false,
    }
  }

  const dest = new URL(`${siteUrl}/`)
  dest.searchParams.set('event', id)

  if (accessMode === 'private_gate') {
    return {
      title: '镜信 MirrorBrief · 多源核验重大事件简报',
      description: '登录镜信查看多源交叉核验事实、三视角拆解与市场传导推演。',
      target_url: dest.toString(),
      found: false,
    }
  }

  const ev = await findEventSummaryForShare(env, id)
  if (ev) {
    return {
      title: `${ev.title} · 镜信多源核验简报`,
      description: `${ev.sourceCount} 路信源核验 · ${ev.summary || '点击查看官方定调 / 顺风逻辑 / 风险质疑三视角拆解。'}`,
      target_url: dest.toString(),
      found: true,
    }
  }

  return {
    title: '镜信 MirrorBrief · 一镜照见全球真实大事',
    description: '75+ 一手信源交叉核验 · 免费 AI 证据问答 · 持仓宏观传导推演',
    target_url: dest.toString(),
    found: false,
  }
}

function renderOgHtml(meta: {
  title: string
  description: string
  target_url: string
  share_url: string
  highlights?: Array<{ title: string; time?: string; url?: string }>
}): string {
  const safeTitle = escapeHtml(meta.title)
  const safeDesc = escapeHtml(meta.description)
  const safeTarget = escapeHtml(meta.target_url)
  const safeShareUrl = escapeHtml(meta.share_url)
  const ogImageUrl = 'https://www.mirrorinfo.xyz/og-cover.png'
  const itemsHtml =
    meta.highlights && meta.highlights.length > 0
      ? `<ul style="margin:14px 0 18px;padding-left:18px;color:#E2E8F0;font-size:14px;line-height:1.7;">${meta.highlights
          .map(
            (h) =>
              `<li>${h.time ? `<span style="color:#93C5FD;font-family:monospace;margin-right:6px;">${escapeHtml(h.time)}</span>` : ''}${escapeHtml(h.title)}</li>`,
          )
          .join('')}</ul>`
      : ''
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <link rel="canonical" href="${safeTarget}" />
  <meta property="og:site_name" content="镜信 MirrorBrief" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:url" content="${safeShareUrl}" />
  <meta property="og:image" content="${ogImageUrl}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${ogImageUrl}" />
  <meta http-equiv="refresh" content="0;url=${safeTarget}" />
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#0B1220;color:#F8FAFC;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <main style="max-width:620px;width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);border-radius:18px;padding:24px;">
    <div style="font-size:12px;font-weight:700;color:#60A5FA;letter-spacing:0.06em;">镜信 MIRRORBRIEF</div>
    <h1 style="font-size:20px;line-height:1.45;margin:10px 0 8px;">${safeTitle}</h1>
    <p style="font-size:14px;line-height:1.6;color:#CBD5E1;margin:0 0 12px;">${safeDesc}</p>
    ${itemsHtml}
    <a href="${safeTarget}" style="display:inline-block;padding:10px 18px;border-radius:12px;background:#007AFF;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;">立即前往查看完整看板</a>
  </main>
  <script>try{window.location.replace(${JSON.stringify(meta.target_url)});}catch(e){}</script>
</body>
</html>`
}

async function handleShareRedirect(
  c: {
    req: {
      param: (name: string) => string
      query: (name: string) => string | undefined
      header: (name: string) => string | undefined
      url: string
    }
    env: Env
  },
  type: 'pred' | 'event' | 'weekly',
) {
  const id = decodeURIComponent(c.req.param('id') || c.req.param('weekId') || '').trim()
  if (!id) {
    return Response.redirect(`${getSiteOrigin(c.env)}/`, 302)
  }
  const p = c.req.query('p')
  const ref = c.req.query('ref')
  const meta = await resolveShareMeta(c.env, { type, id, p, ref })
  const ua = c.req.header('user-agent') || ''
  const previewFlag = c.req.query('preview') === '1'
  if (previewFlag || CRAWLER_UA_RE.test(ua)) {
    const html = renderOgHtml({
      ...meta,
      share_url: c.req.url,
    })
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=120',
      },
    })
  }
  return Response.redirect(meta.target_url, 302)
}

async function handleTechDailyShare(c: {
  req: {
    query: (name: string) => string | undefined
    header: (name: string) => string | undefined
    url: string
  }
  env: Env
  executionCtx?: WaitUntilHost['executionCtx']
}) {
  const siteUrl = getSiteOrigin(c.env)
  const dest = new URL(`${siteUrl}/`)
  dest.searchParams.set('tab', 'tech_daily')
  const incoming = new URL(c.req.url)
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'ref', 'lang']) {
    const val = incoming.searchParams.get(key)
    if (val) dest.searchParams.set(key, val.slice(0, 64))
  }
  const ua = c.req.header('user-agent') || ''
  const previewFlag = c.req.query('preview') === '1'
  if (!previewFlag && !CRAWLER_UA_RE.test(ua)) {
    return Response.redirect(dest.toString(), 302)
  }

  const useEdgeCache = !incoming.search
  const cache = useEdgeCache ? getDefaultEdgeCache() : null
  const cacheReq = cache ? new Request(TECH_DAILY_OG_CACHE_KEY) : null
  if (cache && cacheReq) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=180',
            'X-MirrorBrief-Cache': 'HIT',
          },
        })
      }
    } catch {
      // Ignore cache miss error
    }
  }

  const highlights: Array<{ title: string; time?: string }> = []
  let desc = '精选近 24 小时硬核 AI 模型发布、芯片半导体与航天科研突破，自动去重合并，支持中英双语对照。'
  try {
    const obj = await c.env.R2_DATA.get('data/tech_daily.json')
    if (obj) {
      const doc = (await obj.json()) as {
        items?: Array<{ headline_zh?: string; title?: string; occurred_at?: string }>
      }
      const items = (doc.items || []).slice(0, 8)
      for (const it of items) {
        const title = String(it.headline_zh || it.title || '').trim()
        if (!title) continue
        const timeMatch = String(it.occurred_at || '').match(/T(\d{2}:\d{2})/)
        highlights.push({ title, time: timeMatch ? timeMatch[1] : undefined })
      }
      if (highlights.length > 0) {
        desc = `最新精选 ${highlights.length} 件硬核科技突破：${highlights
          .slice(0, 3)
          .map((h) => h.title)
          .join('；')}。`
      }
    }
  } catch {
    // fallback description
  }

  const html = renderOgHtml({
    title: '镜信科技圈每日速览 · 近 24 小时 AI 与硬核科技突破清单',
    description: desc.slice(0, 180),
    target_url: dest.toString(),
    share_url: c.req.url,
    highlights,
  })
  if (cache && cacheReq) {
    const cacheResp = new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=180',
      },
    })
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
  }
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=180',
      ...(useEdgeCache ? { 'X-MirrorBrief-Cache': 'MISS' } : {}),
    },
  })
}

shareMetaRoutes.get('/tech-daily', (c) => handleTechDailyShare(c))
shareMetaRoutes.get('/pred/:id', (c) => handleShareRedirect(c, 'pred'))
shareMetaRoutes.get('/event/:id', (c) => handleShareRedirect(c, 'event'))
shareMetaRoutes.get('/weekly/:weekId', (c) => handleShareRedirect(c, 'weekly'))

const SHORT_LINK_SLUG_PRESETS: Record<string, { tab?: string; utm_medium?: string; utm_source?: string }> = {
  tech: { tab: 'tech_daily' },
  wire: { tab: 'wire' },
  ai: { tab: 'ai_progress' },
  markets: { tab: 'finance' },
  weekly: { tab: 'weekly' },
  today: { tab: 'today' },
  go: {},
  muse: { tab: 'tech_daily', utm_medium: 'muse' },
  dot: { tab: 'tech_daily', utm_medium: 'dot' },
}

const VALID_SHORT_TABS = new Set(['today', 'wire', 'tech_daily', 'finance', 'ai_progress', 'calendar', 'predictions', 'tracking', 'weekly', 'briefing'])

function cleanShortParam(raw: string | null | undefined, maxLen = 48): string {
  return String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_.\-:]/g, '')
    .slice(0, maxLen)
}

function escapeXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function buildFallbackRssXml(
  siteUrl: string,
  items: Array<{ title: string; link: string; description: string; pubDate?: string; guid: string }>,
): string {
  const nowRfc = new Date().toUTCString()
  const rows = items
    .map(
      (it) => `    <item>
      <title>${escapeXml(it.title)}</title>
      <link>${escapeXml(it.link)}</link>
      <guid isPermaLink="false">${escapeXml(it.guid)}</guid>
      <description>${escapeXml(it.description)}</description>
      <pubDate>${escapeXml(it.pubDate || nowRfc)}</pubDate>
    </item>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>镜信 MirrorBrief · 全球真实大事与 AI 科技突破</title>
    <link>${escapeXml(siteUrl)}/</link>
    <description>75+ 一手信源交叉核验 · 每日科技圈 AI 突破速览 · 7x24 全球财经快讯</description>
    <language>zh-CN</language>
    <lastBuildDate>${escapeXml(nowRfc)}</lastBuildDate>
${rows}
  </channel>
</rss>`
}

export function registerSeoAndRedirectRoutes(app: Hono<{ Bindings: Env; Variables: HonoVariables }>) {
  app.get('/sitemap.xml', async (c) => {
    const cache = getDefaultEdgeCache()
    const cacheReq = cache ? new Request(SITEMAP_CACHE_KEY) : null
    if (cache && cacheReq) {
      try {
        const hit = await cache.match(cacheReq)
        if (hit) {
          return new Response(hit.body, {
            status: 200,
            headers: {
              'Content-Type': 'application/xml; charset=utf-8',
              'Cache-Control': 'public, max-age=1800',
              'X-MirrorBrief-Cache': 'HIT',
            },
          })
        }
      } catch {
        // Ignore cache miss error
      }
    }
    const base = 'https://www.mirrorinfo.xyz'
    const todayIso = new Date().toISOString().slice(0, 10)
    const entries: Array<{ loc: string; lastmod?: string; changefreq: string; priority: string }> = [
      { loc: `${base}/`, lastmod: todayIso, changefreq: 'hourly', priority: '1.0' },
      { loc: `${base}/s/tech-daily`, lastmod: todayIso, changefreq: 'hourly', priority: '0.9' },
      { loc: `${base}/?tab=tech_daily`, lastmod: todayIso, changefreq: 'hourly', priority: '0.9' },
      { loc: `${base}/?tab=wire`, lastmod: todayIso, changefreq: 'always', priority: '0.8' },
      { loc: `${base}/?tab=finance`, lastmod: todayIso, changefreq: 'hourly', priority: '0.8' },
      { loc: `${base}/?tab=ai_progress`, lastmod: todayIso, changefreq: 'daily', priority: '0.8' },
      { loc: `${base}/?tab=calendar`, lastmod: todayIso, changefreq: 'daily', priority: '0.7' },
      { loc: `${base}/?tab=tracking`, lastmod: todayIso, changefreq: 'daily', priority: '0.7' },
      { loc: `${base}/s/weekly/latest`, lastmod: todayIso, changefreq: 'weekly', priority: '0.8' },
      { loc: `${base}/about.html`, changefreq: 'monthly', priority: '0.5' },
      { loc: `${base}/help.html`, changefreq: 'monthly', priority: '0.5' },
    ]
    const seen = new Set(entries.map((e) => e.loc))

    try {
      const wIdxObj = await c.env.R2_DATA.get('data/weekly_digests_index.json')
      if (wIdxObj) {
        const wIdx = (await wIdxObj.json()) as { issues?: Array<{ week_id?: string; generated_at?: string }> }
        for (const issue of (wIdx.issues || []).slice(0, 8)) {
          if (!issue.week_id) continue
          const loc = `${base}/s/weekly/${encodeURIComponent(issue.week_id)}`
          if (!seen.has(loc)) {
            seen.add(loc)
            entries.push({
              loc,
              lastmod: String(issue.generated_at || '').slice(0, 10) || todayIso,
              changefreq: 'monthly',
              priority: '0.6',
            })
          }
        }
      }
    } catch {
      // ignore missing weekly index
    }

    let eventCount = 0
    for (const cat of ['tech', 'finance', 'global', 'general']) {
      if (eventCount >= 40) break
      try {
        const catObj = await c.env.R2_DATA.get(`analysis_${cat}.json`)
        if (!catObj) continue
        const doc = (await catObj.json()) as {
          generated_at?: string
          events?: Array<{ event_id?: string; latest_reported_at?: string }>
        }
        const fallbackDate = String(doc.generated_at || '').slice(0, 10) || todayIso
        for (const ev of (doc.events || []).slice(0, 10)) {
          if (eventCount >= 40) break
          const eid = String(ev.event_id || '').trim()
          if (!eid) continue
          const loc = `${base}/s/event/${encodeURIComponent(eid)}`
          if (!seen.has(loc)) {
            seen.add(loc)
            entries.push({
              loc,
              lastmod: String(ev.latest_reported_at || '').slice(0, 10) || fallbackDate,
              changefreq: 'daily',
              priority: '0.6',
            })
            eventCount += 1
          }
        }
      } catch {
        continue
      }
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries
  .map(
    (e) => `  <url>
    <loc>${escapeXml(e.loc)}</loc>${e.lastmod ? `\n    <lastmod>${escapeXml(e.lastmod)}</lastmod>` : ''}
    <changefreq>${e.changefreq}</changefreq>
    <priority>${e.priority}</priority>
  </url>`,
  )
  .join('\n')}
</urlset>`
    if (cache && cacheReq) {
      const cacheResp = new Response(xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': 'public, max-age=1800',
        },
      })
      await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
    }
    return new Response(xml, {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=1800',
        'X-MirrorBrief-Cache': 'MISS',
      },
    })
  })

  const serveRssFeed = async (c: { env: Env; executionCtx?: WaitUntilHost['executionCtx'] }) => {
    const cache = getDefaultEdgeCache()
    const cacheReq = cache ? new Request(RSS_FEED_CACHE_KEY) : null
    if (cache && cacheReq) {
      try {
        const hit = await cache.match(cacheReq)
        if (hit) {
          return new Response(hit.body, {
            status: 200,
            headers: {
              'Content-Type': 'application/rss+xml; charset=utf-8',
              'Cache-Control': 'public, max-age=300',
              'X-MirrorBrief-Cache': 'HIT',
            },
          })
        }
      } catch {
        // Ignore cache miss error
      }
    }
    for (const key of ['data/feed.xml', 'feed.xml']) {
      try {
        const obj = await c.env.R2_DATA.get(key)
        if (obj) {
          const text = await obj.text()
          if (text && text.includes('<rss')) {
            if (cache && cacheReq) {
              const cacheResp = new Response(text, {
                status: 200,
                headers: {
                  'Content-Type': 'application/rss+xml; charset=utf-8',
                  'Cache-Control': 'public, max-age=300',
                },
              })
              await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
            }
            return new Response(text, {
              status: 200,
              headers: {
                'Content-Type': 'application/rss+xml; charset=utf-8',
                'Cache-Control': 'public, max-age=300',
                'X-MirrorBrief-Cache': 'MISS',
              },
            })
          }
        }
      } catch {
        continue
      }
    }
    const items: Array<{ title: string; link: string; description: string; pubDate?: string; guid: string }> = []
    try {
      const tdObj = await c.env.R2_DATA.get('data/tech_daily.json')
      if (tdObj) {
        const td = (await tdObj.json()) as {
          items?: Array<{ id?: string; headline_zh?: string; detail_zh?: string; occurred_at?: string }>
        }
        for (const it of (td.items || []).slice(0, 15)) {
          const title = String(it.headline_zh || '').trim()
          if (!title) continue
          const dt = it.occurred_at ? new Date(it.occurred_at) : null
          items.push({
            title,
            link: 'https://www.mirrorinfo.xyz/?tab=tech_daily',
            description: String(it.detail_zh || title).slice(0, 260),
            pubDate: dt && !Number.isNaN(dt.getTime()) ? dt.toUTCString() : undefined,
            guid: `tech-${String(it.id || title.slice(0, 24))}`,
          })
        }
      }
    } catch {
      // ignore
    }
    if (items.length === 0) {
      try {
        const lwObj = await c.env.R2_DATA.get('data/live_wire_edge.json')
        if (lwObj) {
          const lw = (await lwObj.json()) as {
            items?: Array<{ id?: string; title?: string; excerpt?: string; published_at?: string }>
          }
          for (const it of (lw.items || []).slice(0, 15)) {
            const title = String(it.title || '').trim()
            if (!title) continue
            const dt = it.published_at ? new Date(it.published_at) : null
            items.push({
              title,
              link: 'https://www.mirrorinfo.xyz/?tab=wire',
              description: String(it.excerpt || title).slice(0, 260),
              pubDate: dt && !Number.isNaN(dt.getTime()) ? dt.toUTCString() : undefined,
              guid: `wire-${String(it.id || title.slice(0, 24))}`,
            })
          }
        }
      } catch {
        // ignore
      }
    }
    const rssXml = buildFallbackRssXml('https://www.mirrorinfo.xyz', items)
    if (cache && cacheReq) {
      const cacheResp = new Response(rssXml, {
        status: 200,
        headers: {
          'Content-Type': 'application/rss+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
        },
      })
      await safeWaitUntil(c, cache.put(cacheReq, cacheResp.clone()))
    }
    return new Response(rssXml, {
      status: 200,
      headers: {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        'X-MirrorBrief-Cache': 'MISS',
      },
    })
  }

  app.get('/feed.xml', (c) => serveRssFeed(c))
  app.get('/data/feed.xml', (c) => serveRssFeed(c))

  const handleShortRedirect = (c: { req: { url: string; param?: (n: string) => string | undefined } }) => {
    const incoming = new URL(c.req.url)
    const slug = c.req.param ? String(c.req.param('slug') || '').trim().toLowerCase() : ''
    const preset = SHORT_LINK_SLUG_PRESETS[slug] || {}
    const dest = new URL('https://www.mirrorinfo.xyz/')

    const utmSource = cleanShortParam(incoming.searchParams.get('s') || incoming.searchParams.get('utm_source') || preset.utm_source)
    const utmMedium = cleanShortParam(incoming.searchParams.get('a') || incoming.searchParams.get('m') || incoming.searchParams.get('utm_medium') || preset.utm_medium)
    const utmCampaign = cleanShortParam(incoming.searchParams.get('c') || incoming.searchParams.get('utm_campaign'))
    const rawTab = cleanShortParam(incoming.searchParams.get('tab') || preset.tab, 24).toLowerCase()
    const lang = cleanShortParam(incoming.searchParams.get('lang'), 8).toLowerCase()
    const ref = cleanShortParam(incoming.searchParams.get('ref'), 32).toUpperCase()

    if (VALID_SHORT_TABS.has(rawTab)) dest.searchParams.set('tab', rawTab)
    if (utmSource) dest.searchParams.set('utm_source', utmSource.toLowerCase())
    if (utmMedium) dest.searchParams.set('utm_medium', utmMedium.toLowerCase())
    if (utmCampaign) dest.searchParams.set('utm_campaign', utmCampaign.toLowerCase())
    if (lang === 'zh' || lang === 'en') dest.searchParams.set('lang', lang)
    if (ref) dest.searchParams.set('ref', ref)

    return Response.redirect(dest.toString(), 302)
  }

  app.get('/t', (c) => handleShortRedirect(c))
  app.get('/t/:slug', (c) => handleShortRedirect(c))
}
