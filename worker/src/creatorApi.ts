import { nowShanghaiIso } from './crypto'
import { getAdminTrafficReport } from './presence'
import { readFresherR2QuotesDoc } from './quotes'
import type { Env } from './types'

export const CREATOR_TOKEN_SETTING_KEY = 'creator_metrics_token'
const SITE_ORIGIN = 'https://www.mirrorinfo.xyz'
const TOKEN_HEX_RE = /^mb_cr_[a-f0-9]{32}$/

export type CreatorFocus = 'all' | 'tech' | 'finance'
export type CreatorLang = 'zh' | 'en' | 'both'
export type CreatorMetricsRange = 'all' | 'today' | '7d' | '30d'

interface R2TechDailyItem {
  id?: string
  occurred_at?: string
  entity?: string
  region?: string
  highlight_token?: string
  domain?: string
  importance?: string
  headline_zh?: string
  headline_en?: string
  detail_zh?: string
  detail_en?: string
  breakthrough_zh?: string
  breakthrough_en?: string
  source_count?: number
  sources?: Array<{ name?: string; url?: string }>
  event_id?: string
}

interface R2AnalysisEvent {
  event_id?: string
  title?: string
  title_zh?: string
  title_en?: string
  summary?: string
  summary_zh?: string
  summary_en?: string
  fact_summary?: string
  ai_analysis?: string
  ai_analysis_en?: string
  category?: string
  entities?: string[]
  importance?: string
  severity_tier?: string
  severity_label?: string
  evidence_status?: string
  evidence_label?: string
  source_count?: number
  radar_score?: number
  published_at?: string
  latest_reported_at?: string
  deep_qa?: Array<{ question?: string; question_en?: string }>
}

interface R2FinanceBar {
  market?: string
  sector?: string
  sector_en?: string
  pct_low?: number
  pct_high?: number
  direction?: string
  proxy_ticker?: string | null
  logic?: string
  logic_en?: string
}

interface R2TransmissionLayer {
  tier?: number
  tier_label?: string
  summary?: string
  stocks?: Array<{ name?: string; code?: string; market?: string; direction?: string; exposure_logic?: string }>
}

interface R2FinanceImpactCard {
  id?: string
  event_id?: string
  validation_status?: string
  event_title?: string
  event_title_en?: string
  category?: string
  published_at?: string
  tag?: string
  tag_en?: string
  polarity?: string
  intensity?: number
  one_liner?: string
  one_liner_en?: string
  bars?: R2FinanceBar[]
  transmission_layers?: R2TransmissionLayer[]
}

interface R2CalendarEvent {
  calendar_id?: string
  title?: string
  title_en?: string
  scheduled_at?: string
  event_type?: string
  region?: string
  country?: string
  category?: string
  certainty?: string
  certainty_label?: string
  watch_variable?: string
  pre_expectation?: string
  source_name?: string
  source_url?: string
  is_past?: boolean
}

interface R2WeeklyDigestDoc {
  week_id?: string
  week_start?: string
  week_end?: string
  date_range_label?: string
  generated_at?: string
  week_theme?: string
  executive_thesis?: string[]
  keywords?: string[]
  stats?: { selected_items?: number; p0_count?: number }
}

interface R2WireItem {
  id?: string
  title?: string
  title_en?: string
  excerpt?: string
  category?: string
  source_name?: string
  url?: string
  published_at?: string
  severity_tier?: string
  heavy_reason_tag?: string
  importance?: string
  source_count?: number
  evidence_status?: string
}

interface R2ManifestDoc {
  site_published_at?: string
  smart?: { generated_at?: string; latest_batch_id?: string; batch_id?: string }
  v3?: Record<string, unknown>
}

async function readR2JsonSafe<T>(env: Env, key: string): Promise<T | null> {
  if (!env.R2_DATA) return null
  try {
    const obj = await env.R2_DATA.get(key)
    if (!obj) return null
    const parsed = (await obj.json()) as T
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function cleanText(raw: unknown, maxLen: number): string {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, maxLen).trim()}` : s
}

function sanitizeCampaignSlug(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_.\-:]/g, '')
    .slice(0, 36)
}

function makeShortLink(
  agent: 'muse' | 'dot',
  platform: string,
  tab: string,
  campaign?: string,
  lang?: 'zh' | 'en',
): string {
  const qs = new URLSearchParams()
  qs.set('s', sanitizeCampaignSlug(platform) || 'social')
  qs.set('tab', tab)
  if (campaign) qs.set('c', sanitizeCampaignSlug(campaign))
  if (lang) qs.set('lang', lang)
  return `${SITE_ORIGIN}/t/${agent}?${qs.toString()}`
}

function toCstDateString(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function ensureQuestionMark(raw: string, isEn: boolean): string {
  const t = cleanText(raw, 120)
  if (!t) return ''
  if (t.endsWith('?') || t.endsWith('？')) return t
  return isEn ? `${t}?` : `${t}？`
}

const INTERNAL_JARGON_RE = /(无直接传导卡|不冒充|催化\s*0\s*项|多源转载不等于官方|本批无|质检|fallback|mock|schema_version)/i

function buildQuestionOnlyHooks(ev: R2AnalysisEvent, lang: CreatorLang): { zh: string[]; en: string[] } {
  const zhOut: string[] = []
  const enOut: string[] = []

  if (Array.isArray(ev.deep_qa)) {
    for (const q of ev.deep_qa) {
      const qZh = cleanText(q?.question, 96)
      if (qZh && !INTERNAL_JARGON_RE.test(qZh) && zhOut.length < 3) {
        const formatted = ensureQuestionMark(qZh, false)
        if (formatted && !zhOut.includes(formatted)) zhOut.push(formatted)
      }
      const qEn = cleanText(q?.question_en, 130)
      if (qEn && !INTERNAL_JARGON_RE.test(qEn) && enOut.length < 3) {
        const formatted = ensureQuestionMark(qEn, true)
        if (formatted && !enOut.includes(formatted)) enOut.push(formatted)
      }
    }
  }

  const titleZh = cleanText(ev.title_zh || ev.title, 44)
  const titleEn = cleanText(ev.title_en, 88)
  const entityZh = Array.isArray(ev.entities) && ev.entities[0] ? cleanText(ev.entities[0], 24) : ''
  const cat = String(ev.category || 'general')

  if (zhOut.length === 0 && titleZh) {
    if (cat === 'finance') {
      zhOut.push(`「${titleZh}」发生后，真正先受影响的上下游是谁？`)
      zhOut.push(entityZh ? `围绕 ${entityZh}，市场目前 priced-in 了多少预期？` : `这轮变动更像是短期情绪还是基本面拐点？`)
    } else if (cat === 'tech') {
      zhOut.push(`「${titleZh}」落地后，真实成本或效率变化到底有多大？`)
      zhOut.push(entityZh ? `对 ${entityZh} 的竞争对手来说，最紧迫的跟进窗口有多长？` : `普通开发者和企业现在就值得切换吗？`)
    } else {
      zhOut.push(`「${titleZh}」背后最容易被忽略的关键变量是什么？`)
      zhOut.push(`接下来一周，哪项信号最能验证这件事的真实走向？`)
    }
  }

  if (enOut.length === 0 && titleEn) {
    if (cat === 'finance') {
      enOut.push(`After "${titleEn}", which adjacent sector faces the first-order impact?`)
      enOut.push(`Is this move a temporary positioning squeeze or a structural repricing?`)
    } else if (cat === 'tech') {
      enOut.push(`What changes in real-world cost or latency after "${titleEn}"?`)
      enOut.push(`How quickly can rival labs match this benchmark in production?`)
    } else {
      enOut.push(`What key constraint sits underneath "${titleEn}"?`)
      enOut.push(`Which concrete milestone over the next 7 days confirms the trend?`)
    }
  }

  if (lang === 'zh') return { zh: zhOut.slice(0, 3), en: [] }
  if (lang === 'en') return { zh: [], en: enOut.slice(0, 3) }
  return { zh: zhOut.slice(0, 3), en: enOut.slice(0, 3) }
}

function extractTieredStocks(layers?: R2TransmissionLayer[]) {
  if (!Array.isArray(layers)) return []
  const out: Array<{ tier: number; tier_label: string; name: string; code: string; market: string; direction: string }> = []
  for (const layer of layers) {
    const stocks = Array.isArray(layer?.stocks) ? layer.stocks : []
    for (const s of stocks) {
      const name = cleanText(s?.name, 40)
      if (!name) continue
      out.push({
        tier: Number(layer?.tier || 1),
        tier_label: cleanText(layer?.tier_label, 24),
        name,
        code: cleanText(s?.code, 20),
        market: cleanText(s?.market, 16),
        direction: cleanText(s?.direction || 'mixed', 16),
      })
      if (out.length >= 6) return out
    }
  }
  return out
}

function hasRealImpactData(card: { bars?: R2FinanceBar[]; transmission_layers?: R2TransmissionLayer[]; validation_status?: string } | null | undefined): boolean {
  if (!card) return false
  if (card.validation_status === 'insufficient_evidence') return false
  const barsCount = Array.isArray(card.bars) ? card.bars.filter((b) => b && (b.sector || b.proxy_ticker)).length : 0
  const stocksCount = extractTieredStocks(card.transmission_layers).length
  return barsCount > 0 || stocksCount > 0
}

function sevRank(tier: string | undefined): number {
  const t = String(tier || '').toUpperCase()
  if (t === 'S') return 3
  if (t === 'A') return 2
  return 1
}

function impRank(imp: string | undefined): number {
  const v = String(imp || '').toLowerCase()
  if (v === 'high' || v === 'milestone') return 3
  if (v === 'medium' || v === 'major') return 2
  return 1
}

export async function buildCreatorDailyPack(
  env: Env,
  opts: { focus?: CreatorFocus; lang?: CreatorLang; limit?: number; nowMs?: number } = {},
) {
  const focus: CreatorFocus = opts.focus === 'tech' || opts.focus === 'finance' ? opts.focus : 'all'
  const lang: CreatorLang = opts.lang === 'zh' || opts.lang === 'en' ? opts.lang : 'both'
  const limit = Math.max(1, Math.min(20, Math.round(Number(opts.limit || 12))))
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const cstDay = toCstDateString(nowMs).replace(/-/g, '')

  const [
    techDailyDoc,
    financeImpactDoc,
    calendarDoc,
    weeklyDoc,
    wireEdgeDoc,
    manifestDoc,
    techAnalysis,
    financeAnalysis,
    globalAnalysis,
    generalAnalysis,
    quotesDoc,
  ] = await Promise.all([
    readR2JsonSafe<{ generated_at?: string; items?: R2TechDailyItem[] }>(env, 'data/tech_daily.json'),
    readR2JsonSafe<{
      generated_at?: string
      event_impacts?: R2FinanceImpactCard[]
      event_impact_map?: Record<string, R2FinanceImpactCard>
    }>(env, 'data/finance_impact.json'),
    readR2JsonSafe<{ generated_at?: string; events?: R2CalendarEvent[] }>(env, 'data/calendar.json'),
    readR2JsonSafe<R2WeeklyDigestDoc>(env, 'data/weekly_digest.json'),
    readR2JsonSafe<{ updated_at?: string; generated_at?: string; items?: R2WireItem[] }>(env, 'data/live_wire_edge.json'),
    readR2JsonSafe<R2ManifestDoc>(env, 'data/manifest.json'),
    readR2JsonSafe<{ events?: R2AnalysisEvent[] }>(env, 'analysis_tech.json'),
    readR2JsonSafe<{ events?: R2AnalysisEvent[] }>(env, 'analysis_finance.json'),
    readR2JsonSafe<{ events?: R2AnalysisEvent[] }>(env, 'analysis_global.json'),
    readR2JsonSafe<{ events?: R2AnalysisEvent[] }>(env, 'analysis_general.json'),
    readFresherR2QuotesDoc(env),
  ])

  // 1. Hot Tech Breakthroughs (top 12 / limit)
  const rawTechItems = Array.isArray(techDailyDoc?.items) ? techDailyDoc!.items! : []
  const hotTechBreakthroughs = rawTechItems
    .filter((it) => Boolean(it && (it.headline_zh || it.headline_en)))
    .slice(0, limit)
    .map((it) => {
      const slug = sanitizeCampaignSlug(String(it.id || it.event_id || `td_${cstDay}`))
      return {
        id: String(it.id || ''),
        event_id: String(it.event_id || ''),
        occurred_at: String(it.occurred_at || ''),
        entity: cleanText(it.entity, 40),
        region: cleanText(it.region, 16),
        domain: cleanText(it.domain, 24),
        importance: cleanText(it.importance, 20),
        headline_zh: lang === 'en' ? '' : cleanText(it.headline_zh, 80),
        headline_en: lang === 'zh' ? '' : cleanText(it.headline_en, 120),
        detail_zh: lang === 'en' ? '' : cleanText(it.detail_zh, 240),
        detail_en: lang === 'zh' ? '' : cleanText(it.detail_en, 320),
        breakthrough_zh: lang === 'en' ? '' : cleanText(it.breakthrough_zh, 180),
        breakthrough_en: lang === 'zh' ? '' : cleanText(it.breakthrough_en, 240),
        source_count: Number(it.source_count || (Array.isArray(it.sources) ? it.sources.length : 1)),
        sources: (Array.isArray(it.sources) ? it.sources : []).slice(0, 3).map((s) => ({
          name: cleanText(s?.name, 40),
          url: cleanText(s?.url, 260),
        })),
        share_url: `${SITE_ORIGIN}/s/tech-daily`,
        deep_link_muse: makeShortLink('muse', 'douyin', 'tech_daily', `td_${slug}`),
        deep_link_dot: makeShortLink('dot', 'medium', 'tech_daily', `td_${slug}`, 'en'),
      }
    })

  // 2. Market Impacts map + top non-empty list
  const impactMap = financeImpactDoc?.event_impact_map && typeof financeImpactDoc.event_impact_map === 'object'
    ? financeImpactDoc.event_impact_map
    : {}
  const rawImpacts = Array.isArray(financeImpactDoc?.event_impacts) ? financeImpactDoc!.event_impacts! : []
  const marketImpacts = rawImpacts
    .filter((card) => hasRealImpactData(card))
    .slice(0, 8)
    .map((card) => {
      const bars = (Array.isArray(card.bars) ? card.bars : [])
        .filter((b) => b && (b.sector || b.proxy_ticker))
        .slice(0, 4)
        .map((b) => ({
          market: cleanText(b.market, 16),
          sector: cleanText(b.sector, 32),
          sector_en: cleanText(b.sector_en, 48),
          pct_low: Number(b.pct_low ?? 0),
          pct_high: Number(b.pct_high ?? 0),
          direction: cleanText(b.direction, 16),
          proxy_ticker: cleanText(b.proxy_ticker, 24),
          logic: cleanText(b.logic, 140),
        }))
      const tieredStocks = extractTieredStocks(card.transmission_layers)
      const eid = String(card.event_id || card.id || '')
      return {
        event_id: eid,
        event_title: lang === 'en' ? '' : cleanText(card.event_title, 90),
        event_title_en: lang === 'zh' ? '' : cleanText(card.event_title_en, 120),
        category: cleanText(card.category, 24),
        tag: cleanText(card.tag, 32),
        tag_en: cleanText(card.tag_en, 48),
        polarity: cleanText(card.polarity, 16),
        intensity: Number(card.intensity ?? 0),
        one_liner: lang === 'en' ? '' : cleanText(card.one_liner, 160),
        one_liner_en: lang === 'zh' ? '' : cleanText(card.one_liner_en, 220),
        bars,
        tiered_stocks: tieredStocks,
        share_url: eid ? `${SITE_ORIGIN}/s/event/${encodeURIComponent(eid)}` : `${SITE_ORIGIN}/?tab=finance`,
        deep_link_muse: makeShortLink('muse', 'xueqiu', 'finance', `imp_${eid.slice(0, 20) || cstDay}`),
        deep_link_dot: makeShortLink('dot', 'medium', 'finance', `imp_${eid.slice(0, 20) || cstDay}`, 'en'),
      }
    })

  // 3. Top Stories (S/A events filtered by focus, deduped, questions-only curiosity_hooks)
  const pool: R2AnalysisEvent[] = []
  if (focus === 'all' || focus === 'tech') {
    if (Array.isArray(techAnalysis?.events)) pool.push(...techAnalysis!.events!)
  }
  if (focus === 'all' || focus === 'finance') {
    if (Array.isArray(financeAnalysis?.events)) pool.push(...financeAnalysis!.events!)
  }
  if (focus === 'all') {
    if (Array.isArray(globalAnalysis?.events)) pool.push(...globalAnalysis!.events!)
    if (Array.isArray(generalAnalysis?.events)) pool.push(...generalAnalysis!.events!)
  }

  const seenEventIds = new Set<string>()
  const dedupedPool: R2AnalysisEvent[] = []
  for (const ev of pool) {
    if (!ev || !ev.event_id) continue
    const eid = String(ev.event_id).trim()
    if (!eid || seenEventIds.has(eid)) continue
    seenEventIds.add(eid)
    dedupedPool.push(ev)
  }

  dedupedPool.sort((a, b) => {
    const sevDiff = sevRank(b.severity_tier) - sevRank(a.severity_tier)
    if (sevDiff !== 0) return sevDiff
    const impDiff = impRank(b.importance) - impRank(a.importance)
    if (impDiff !== 0) return impDiff
    const radarDiff = Number(b.radar_score ?? 0) - Number(a.radar_score ?? 0)
    if (radarDiff !== 0) return radarDiff
    const srcDiff = Number(b.source_count ?? 0) - Number(a.source_count ?? 0)
    if (srcDiff !== 0) return srcDiff
    return String(b.latest_reported_at || b.published_at || '').localeCompare(String(a.latest_reported_at || a.published_at || ''))
  })

  const topStories = dedupedPool
    .filter((ev) => sevRank(ev.severity_tier) >= 2 || impRank(ev.importance) >= 2)
    .slice(0, limit)
    .map((ev) => {
      const eid = String(ev.event_id || '')
      const rawCard = impactMap[eid] || rawImpacts.find((c) => c?.event_id === eid)
      const hasImpact = hasRealImpactData(rawCard)
      const hooks = buildQuestionOnlyHooks(ev, lang)
      const topTab = ev.category === 'finance' ? 'finance' : ev.category === 'tech' ? 'tech_daily' : 'today'
      return {
        event_id: eid,
        category: cleanText(ev.category, 24),
        severity_tier: cleanText(ev.severity_tier || 'B', 8),
        importance: cleanText(ev.importance || 'normal', 16),
        evidence_status: cleanText(ev.evidence_status, 32),
        source_count: Number(ev.source_count ?? 0),
        published_at: String(ev.latest_reported_at || ev.published_at || ''),
        entities: (Array.isArray(ev.entities) ? ev.entities : []).slice(0, 5).map((x) => cleanText(x, 32)).filter(Boolean),
        title_zh: lang === 'en' ? '' : cleanText(ev.title_zh || ev.title, 96),
        title_en: lang === 'zh' ? '' : cleanText(ev.title_en, 130),
        summary_zh: lang === 'en' ? '' : cleanText(ev.summary_zh || ev.fact_summary || ev.summary, 240),
        summary_en: lang === 'zh' ? '' : cleanText(ev.summary_en || ev.ai_analysis_en, 300),
        curiosity_hooks: hooks,
        has_market_impact: hasImpact,
        impact_preview: hasImpact && rawCard
          ? {
              tag: cleanText(rawCard.tag, 32),
              polarity: cleanText(rawCard.polarity, 16),
              one_liner: cleanText(rawCard.one_liner, 140),
              top_bars: (Array.isArray(rawCard.bars) ? rawCard.bars : []).slice(0, 2).map((b) => ({
                market: cleanText(b?.market, 16),
                sector: cleanText(b?.sector, 28),
                pct_low: Number(b?.pct_low ?? 0),
                pct_high: Number(b?.pct_high ?? 0),
                direction: cleanText(b?.direction, 16),
              })),
            }
          : null,
        share_url: `${SITE_ORIGIN}/s/event/${encodeURIComponent(eid)}`,
        deep_link_muse: makeShortLink('muse', 'xhs', topTab, `ev_${eid.slice(0, 18)}`),
        deep_link_dot: makeShortLink('dot', 'medium', topTab, `ev_${eid.slice(0, 18)}`, 'en'),
      }
    })

  // 4. Upcoming Catalysts (strictly future within 7 days)
  const sevenDaysMs = nowMs + 7 * 86_400_000
  const rawCal = Array.isArray(calendarDoc?.events) ? calendarDoc!.events! : []
  const upcomingCatalysts = rawCal
    .filter((ev) => {
      if (!ev || ev.is_past) return false
      const ms = Date.parse(String(ev.scheduled_at || ''))
      return Number.isFinite(ms) && ms > nowMs && ms <= sevenDaysMs
    })
    .sort((a, b) => Date.parse(String(a.scheduled_at || '')) - Date.parse(String(b.scheduled_at || '')))
    .slice(0, 8)
    .map((ev) => ({
      calendar_id: String(ev.calendar_id || ''),
      title: lang === 'en' ? '' : cleanText(ev.title, 96),
      title_en: lang === 'zh' ? '' : cleanText(ev.title_en, 130),
      scheduled_at: String(ev.scheduled_at || ''),
      region: cleanText(ev.region || ev.country, 24),
      category: cleanText(ev.category, 24),
      certainty_label: cleanText(ev.certainty_label || ev.certainty, 24),
      watch_variable: cleanText(ev.watch_variable, 120),
      pre_expectation: cleanText(ev.pre_expectation, 120),
      source_name: cleanText(ev.source_name, 40),
      source_url: cleanText(ev.source_url, 240),
    }))

  // 5. Breaking Wire (top 6 S/A or high)
  const rawWire = Array.isArray(wireEdgeDoc?.items) ? wireEdgeDoc!.items! : []
  const breakingWire = rawWire
    .filter((it) => it && (sevRank(it.severity_tier) >= 2 || impRank(it.importance) >= 3))
    .slice(0, 6)
    .map((it) => ({
      id: String(it.id || ''),
      published_at: String(it.published_at || ''),
      severity_tier: cleanText(it.severity_tier || 'A', 8),
      category: cleanText(it.category, 24),
      source_name: cleanText(it.source_name, 40),
      source_count: Number(it.source_count ?? 1),
      evidence_status: cleanText(it.evidence_status, 24),
      title_zh: lang === 'en' ? '' : cleanText(it.title, 120),
      title_en: lang === 'zh' ? '' : cleanText(it.title_en, 150),
      url: cleanText(it.url, 260),
    }))

  // 6. Weekly Highlight
  const weeklyHighlight = weeklyDoc && weeklyDoc.week_id
    ? {
        week_id: String(weeklyDoc.week_id),
        date_range_label: cleanText(weeklyDoc.date_range_label, 48),
        week_theme: cleanText(weeklyDoc.week_theme, 96),
        executive_thesis: (Array.isArray(weeklyDoc.executive_thesis) ? weeklyDoc.executive_thesis : [])
          .map((t) => cleanText(t, 160))
          .filter(Boolean)
          .slice(0, 3),
        keywords: (Array.isArray(weeklyDoc.keywords) ? weeklyDoc.keywords : []).slice(0, 6).map((k) => cleanText(k, 24)),
        selected_items: Number(weeklyDoc.stats?.selected_items ?? 0),
        p0_count: Number(weeklyDoc.stats?.p0_count ?? 0),
        share_url: `${SITE_ORIGIN}/s/weekly/${encodeURIComponent(String(weeklyDoc.week_id))}`,
      }
    : null

  // 7. Market Snapshot (top 6 index quotes)
  const rawIndices = Array.isArray(quotesDoc?.indices) && quotesDoc!.indices.length > 0
    ? quotesDoc!.indices
    : quotesDoc?.quotes && typeof quotesDoc.quotes === 'object'
      ? Object.values(quotesDoc.quotes)
      : []
  const marketSnapshot = rawIndices.slice(0, 6).map((q) => ({
    ticker: cleanText(q.ticker, 20),
    name: cleanText(q.name, 24),
    name_en: cleanText(q.name_en, 32),
    market: cleanText(q.market, 16),
    price: Number(q.price ?? 0),
    pct_change: q.pct_change === null || q.pct_change === undefined ? null : Number(q.pct_change),
    quote_time_hhmm: cleanText(q.quote_time_hhmm, 12),
  }))

  // 8. Ready UTM short links (always /t/muse or /t/dot — never bare /t)
  const readyShortLinks = {
    muse: {
      xueqiu_finance: makeShortLink('muse', 'xueqiu', 'finance', `xq_${cstDay}`),
      xhs_tech_daily: makeShortLink('muse', 'xhs', 'tech_daily', `xhs_${cstDay}`),
      douyin_tech_daily: makeShortLink('muse', 'douyin', 'tech_daily', `dy_${cstDay}`),
      bili_tech_daily: makeShortLink('muse', 'bili', 'tech_daily', `bili_${cstDay}`),
      weibo_today: makeShortLink('muse', 'weibo', 'today', `wb_${cstDay}`),
    },
    dot: {
      medium_tech_en: makeShortLink('dot', 'medium', 'tech_daily', `md_${cstDay}`, 'en'),
      yt_shorts_en: makeShortLink('dot', 'yt', 'tech_daily', `yts_${cstDay}`, 'en'),
      devto_tech_en: makeShortLink('dot', 'devto', 'tech_daily', `dev_${cstDay}`, 'en'),
      hashnode_tech_en: makeShortLink('dot', 'hashnode', 'tech_daily', `hn_${cstDay}`, 'en'),
      reddit_tech_en: makeShortLink('dot', 'reddit', 'tech_daily', `rd_${cstDay}`, 'en'),
      xhs_infographic_zh: makeShortLink('dot', 'xhs', 'tech_daily', `xhs_card_${cstDay}`, 'zh'),
    },
  }

  return {
    schema_version: '1.0',
    generated_at: nowShanghaiIso(),
    data_freshness: {
      manifest_published_at: String(manifestDoc?.site_published_at || ''),
      smart_generated_at: String(manifestDoc?.smart?.generated_at || ''),
      tech_daily_generated_at: String(techDailyDoc?.generated_at || ''),
      finance_impact_generated_at: String(financeImpactDoc?.generated_at || ''),
      calendar_generated_at: String(calendarDoc?.generated_at || ''),
      weekly_digest_generated_at: String(weeklyDoc?.generated_at || ''),
      wire_updated_at: String(wireEdgeDoc?.updated_at || wireEdgeDoc?.generated_at || ''),
      quotes_updated_at: String(quotesDoc?.updated_at || ''),
    },
    focus,
    lang,
    hot_tech_breakthroughs: hotTechBreakthroughs,
    top_stories: topStories,
    market_impacts: marketImpacts,
    upcoming_catalysts: upcomingCatalysts,
    breaking_wire: breakingWire,
    weekly_highlight: weeklyHighlight,
    market_snapshot: marketSnapshot,
    ready_short_links: readyShortLinks,
    editorial_guardrails: {
      banned_internal_jargon: [
        '本批无直接传导卡',
        '不冒充',
        '未来48小时催化0项',
        '多源转载不等于官方公告',
        '先摆清三件事',
      ],
      title_limits: {
        douyin_max_chars: 26,
        xhs_max_chars: 18,
        xueqiu_max_chars: 32,
        youtube_shorts_max_chars: 60,
      },
      image_rules: {
        xhs_allow_url_on_image: false,
        xhs_note: 'Do NOT print URLs or domain names on Xiaohongshu images (triggers 404 error_code=300031).',
      },
      xueqiu_recovery_rule: {
        pause_external_cta_days: 3,
        note: 'Pure high-value analysis only during recovery window; no mirrorinfo.xyz link or CTA in body or comments.',
      },
      video_upgrade_spec: {
        resolution: '1080x1920',
        fps: 30,
        muse_voice: 'zh-CN-YunxiNeural',
        dot_voice: 'en-US-AndrewNeural',
        max_outro_sec: 1.5,
        forbid_duplicate_headline_subtitles: true,
        forbid_sine_wave_hum_bgm: true,
      },
      short_link_prefix: `${SITE_ORIGIN}/t/{muse|dot}?s=<platform>&tab=<tab>&c=<campaign>`,
    },
  }
}

function generateCreatorToken(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `mb_cr_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

export async function getOrCreateCreatorMetricsToken(db: D1Database, rotate = false): Promise<string> {
  if (!rotate) {
    const existing = await db
      .prepare('SELECT value FROM site_settings WHERE key = ?1 LIMIT 1')
      .bind(CREATOR_TOKEN_SETTING_KEY)
      .first<{ value: string }>()
    const val = String(existing?.value || '').trim()
    if (TOKEN_HEX_RE.test(val)) {
      return val
    }
  }
  const token = generateCreatorToken()
  const ts = nowShanghaiIso()
  await db
    .prepare(
      `INSERT INTO site_settings (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(CREATOR_TOKEN_SETTING_KEY, token, ts)
    .run()
  return token
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export async function verifyCreatorMetricsToken(db: D1Database, candidate: string | null | undefined): Promise<boolean> {
  const clean = String(candidate || '').trim()
  if (!TOKEN_HEX_RE.test(clean)) return false
  const row = await db
    .prepare('SELECT value FROM site_settings WHERE key = ?1 LIMIT 1')
    .bind(CREATOR_TOKEN_SETTING_KEY)
    .first<{ value: string }>()
  const stored = String(row?.value || '').trim()
  if (!TOKEN_HEX_RE.test(stored)) return false
  return constantTimeEqual(clean, stored)
}

export async function buildCreatorMetricsReport(
  db: D1Database,
  settings: Record<string, unknown>,
  opts: { range?: CreatorMetricsRange; nowMs?: number } = {},
) {
  const range: CreatorMetricsRange =
    opts.range === 'today' || opts.range === '7d' || opts.range === '30d' ? opts.range : 'all'
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const todayCst = toCstDateString(nowMs)
  const weekStartCst = toCstDateString(nowMs - 6 * 86_400_000)

  const [userCounts, subCounts, trafficReport] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_users,
           COALESCE(SUM(CASE WHEN substr(created_at, 1, 10) = ?1 THEN 1 ELSE 0 END), 0) AS today_new_users,
           COALESCE(SUM(CASE WHEN substr(created_at, 1, 10) >= ?2 THEN 1 ELSE 0 END), 0) AS last_7d_new_users
         FROM users`,
      )
      .bind(todayCst, weekStartCst)
      .first<{ total_users: number; today_new_users: number; last_7d_new_users: number }>(),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS total_active,
           COALESCE(SUM(CASE WHEN status = 'active' AND substr(created_at, 1, 10) = ?1 THEN 1 ELSE 0 END), 0) AS today_new_subscribers,
           COALESCE(SUM(CASE WHEN status != 'active' THEN 1 ELSE 0 END), 0) AS total_unsubscribed
         FROM email_subscribers`,
      )
      .bind(todayCst)
      .first<{ total_active: number; today_new_subscribers: number; total_unsubscribed: number }>()
      .catch(() => ({ total_active: 0, today_new_subscribers: 0, total_unsubscribed: 0 })),
    getAdminTrafficReport(db, settings, { range, nowMs, limit: 1 }),
  ])

  const allTime = trafficReport.all_time_summary
  const channelStats = trafficReport.channel_stats

  return {
    schema_version: '1.0',
    zero_pii: true,
    generated_at: nowShanghaiIso(),
    today_cst: todayCst,
    range,
    users: {
      total_users: Number(userCounts?.total_users ?? 0),
      today_new_users: Number(userCounts?.today_new_users ?? 0),
      last_7d_new_users: Number(userCounts?.last_7d_new_users ?? 0),
    },
    subscribers: {
      total_active: Number(subCounts?.total_active ?? 0),
      today_new_subscribers: Number(subCounts?.today_new_subscribers ?? 0),
      total_unsubscribed: Number(subCounts?.total_unsubscribed ?? 0),
    },
    traffic: {
      all_time_total_visits: Number(allTime?.total_visits ?? 0),
      today_visits: Number(allTime?.today_visits ?? 0),
      all_time_unique_ips: Number(allTime?.unique_ips ?? 0),
      all_time_unique_entities: Number(allTime?.unique_entities ?? 0),
      period_total_visits: Number(allTime?.period_total_visits ?? 0),
      by_category: allTime?.by_category,
      period_by_category: allTime?.period_by_category,
      top_countries: (trafficReport.country_stats || []).slice(0, 12).map((c) => ({
        country: c.country,
        unique_ips: c.unique_ips,
        total_visits: c.total_visits,
      })),
    },
    channel_stats: {
      total_attributed_visits: Number(channelStats?.total_attributed_visits ?? 0),
      by_agent: channelStats?.by_agent || [],
      by_source: (channelStats?.by_source || []).slice(0, 30),
    },
    note: 'Strictly aggregate zero-PII metrics for Muse & Dot daily reporting. Raw IPs, emails, device IDs, and usernames are never returned.',
  }
}
