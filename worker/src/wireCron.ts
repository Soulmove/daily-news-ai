import { nowShanghaiIso, sha256Hex } from './crypto'
import { getDefaultEdgeCache } from './quotes'
import type { Env } from './types'

export const WIRE_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/wire_latest_v1'
export const WIRE_HISTORY_CACHE_PREFIX = 'https://mirrorinfo.xyz/__edge_cache/wire_history_v1?'
export const AI_PROGRESS_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/ai_progress_latest_v1'
export const WIRE_R2_EDGE_KEY = 'data/live_wire_edge.json'
export const WIRE_EN_CACHE_KEY = 'data/wire_en_cache.json'
export const WIRE_ARCHIVE_PREFIX = 'data/wire_archive/'
export const WIRE_ARCHIVE_INDEX_KEY = 'data/wire_archive/index.json'
const WIRE_D1_RETENTION_DAYS = 14
const WIRE_R2_ARCHIVE_DAYS = 90
const WIRE_EN_CACHE_MAX_ENTRIES = 600
const WIRE_CJK_RE = /[\u4e00-\u9fff]/

function normalizeWireCacheKey(title: string): string {
  return String(title || '').replace(/\s+/g, ' ').trim().slice(0, 180)
}

function isCleanEnglish(val: unknown): val is string {
  if (typeof val !== 'string') return false
  const s = val.trim()
  if (!s) return false
  const cjkCount = (s.match(/[\u4e00-\u9fff]/g) || []).length
  return cjkCount < 2
}

export async function enrichWireItemsWithEnglish(
  env: Env,
  items: Array<WireMergeInput & { title_en?: string }>,
  opts: { allowLlm?: boolean } = {},
): Promise<void> {
  if (!items.length || !env.R2_DATA) return
  let cacheMap: Record<string, string> = {}
  try {
    const cacheObj = await env.R2_DATA.get(WIRE_EN_CACHE_KEY)
    if (cacheObj) {
      const parsed = (await cacheObj.json()) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (isCleanEnglish(v)) cacheMap[k] = v.trim()
        }
      }
    }
  } catch {
    cacheMap = {}
  }

  const uncached: Array<{ key: string; title: string; importance: string }> = []
  const seenKeys = new Set<string>()
  for (const it of items) {
    if (isCleanEnglish(it.title_en)) continue
    const rawTitle = String(it.title || '').trim()
    if (!rawTitle || !WIRE_CJK_RE.test(rawTitle)) {
      if (rawTitle) it.title_en = rawTitle
      continue
    }
    const ck = normalizeWireCacheKey(rawTitle)
    const cached = cacheMap[ck]
    if (cached) {
      it.title_en = cached
      continue
    }
    if (!seenKeys.has(ck)) {
      seenKeys.add(ck)
      uncached.push({ key: ck, title: rawTitle, importance: it.importance || 'normal' })
    }
  }

  const allowLlm = opts.allowLlm !== false
  const apiKey = allowLlm ? String(env.GEMINI_API_KEY || '').trim() : ''
  if (!apiKey || uncached.length === 0) return

  // Prioritize breaking/high-importance wire items first, max 40 per tick in 20-item chunks
  uncached.sort((a, b) => (a.importance === 'high' ? 0 : 1) - (b.importance === 'high' ? 0 : 1))
  const targets = uncached.slice(0, 40)
  let cacheDirty = false

  for (let start = 0; start < targets.length; start += 20) {
    const batch = targets.slice(start, start + 20)
    const prompt =
      'Translate each Chinese breaking-news wire headline below into concise, accurate journalistic English. ' +
      'Return ONLY a JSON array of strings matching the exact input length and order. No markdown fences.\n' +
      JSON.stringify(batch.map((b) => b.title))

    let translated: string[] | null = null
    for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash']) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 2048 },
          }),
        })
        if (!resp.ok) continue
        const payload = (await resp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
        }
        const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text || ''
        const m = rawText.match(/\[[\s\S]*\]/)
        if (!m) continue
        const arr = JSON.parse(m[0]) as unknown
        if (Array.isArray(arr) && arr.length === batch.length) {
          translated = arr.map((x) => {
            if (typeof x === 'string') return x.trim()
            if (x && typeof x === 'object') {
              const rec = x as Record<string, unknown>
              const v = rec.title_en ?? rec.en ?? rec.text
              return typeof v === 'string' ? v.trim() : ''
            }
            return ''
          })
          break
        }
      } catch {
        // Fail silently; try fallback model or exit cleanly without slowing wire cron
      }
    }

    if (!translated) continue
    for (let i = 0; i < batch.length; i += 1) {
      const enVal = translated[i]
      if (isCleanEnglish(enVal)) {
        cacheMap[batch[i].key] = enVal
        cacheDirty = true
      }
    }
  }

  if (!cacheDirty) return
  for (const it of items) {
    if (!isCleanEnglish(it.title_en)) {
      const ck = normalizeWireCacheKey(it.title)
      if (cacheMap[ck]) it.title_en = cacheMap[ck]
    }
  }

  if (cacheDirty) {
    const entries = Object.entries(cacheMap)
    const bounded =
      entries.length > WIRE_EN_CACHE_MAX_ENTRIES
        ? Object.fromEntries(entries.slice(entries.length - WIRE_EN_CACHE_MAX_ENTRIES))
        : cacheMap
    try {
      await env.R2_DATA.put(WIRE_EN_CACHE_KEY, JSON.stringify(bounded), {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=120',
        },
      })
    } catch {
      // Ignore R2 cache write failures
    }
  }
}

const HTML_RE = /<[^>]+>/g
const URL_TAIL_RE = /https?:\/\/\S+/gi

const AI_KW_RE =
  /(?:(?<![A-Za-z])ai(?![A-Za-z])|大模型|gemini|openai|gpt-\d|chatgpt|claude|anthropic|qwen|千问|kimi|混元|workbuddy|元宝|豆包|deepseek|算力|英伟达|nvidia|芯片|gpu|开源模型|智能体|具身智能|人形机器人)/i
const GEO_RE =
  /(?:导弹|空袭|无人机|击落|战机|航母|油轮|海峡|霍尔木兹|红海|国防|南海|军演|停火|和平协议|俄乌|美伊|以色列|加沙|北约|外交|元首|白宫|峰会|联合国)/i
const FIN_RE =
  /(?:a股|美股|港股|美联储|央行|降息|加息|黄金|原油|汇率|人民币|美元|纳指|标普|沪指|创业板|涨停|跌停|财报|ipo|关税|国债|cpi|非农|回购|比特币|以太坊|\bBTC\b|\bETH\b)/i
const GLOBAL_KW_RE =
  /(?:特朗普|拜登|白宫|欧盟|联合国|apec|峰会|外交|中东|俄乌|停火|制裁|总统|首相|外交部|美国商务部|美商务部|访华|日央行|欧洲央行)/i
const PROMO_FLUFF_RE =
  /(?:剧场版|动画电影|斗破苍穹|首支单曲|主题曲|演唱会|节气|天气预报|刑拘|逮捕|派出所|优惠券|拼多多|大促|首发价|促销|史低)/i

const HEAVY_GEO_RE =
  /(?:宣布停火|达成停火|停火协议|签署(?:和平|停火|安保|防务|贸易|关税|核)协议|开战|正式宣战|击落|遇袭|空袭|导弹袭击|关闭海峡|封锁航道|全面制裁|紧急状态|核武|军演|战机|航母)/i
const LOCAL_GOV_ROUTINE_RE =
  /(?:省委书记|省委常委|省长|副省长|市委书记|市长|副市长|区委书记|区长|县委书记|县长|省政协|市政协).{0,24}(?:会见|调研|考察|座谈|签约|致辞|出席|强调)|(?:会见|接待).{0,20}(?:董事长|总裁|CEO|一行|代表团)/i
const HEAVY_GOV_RE =
  /(?:中美元首|习近平|国务院总理|国务院常务会议|国常会|国务院(?:印发|发布|公布|批准|决定|出台)|证监会(?:发布|出台|宣布|印发)|发改委(?:发布|印发|宣布)|财政部(?:印发|宣布|发行|下达)|商务部(?:发布|宣布|决定|裁定|出台)|中国人民银行|中国央行|央行(?:宣布|决定|下调|上调|降息|降准)|美联储(?:宣布|决定|维持|加息|降息)|FOMC|鲍威尔|欧央行|欧洲央行|日本央行|特朗普(?:宣布|签署|下令)|白宫(?:宣布|发表声明))/i
const HEAVY_MKT_RE =
  /(?:纳指|标普|道指|沪指|恒生|英伟达|台积电|原油|布伦特|黄金).*(?:\d+(?:\.\d+)?%|\d+美元|历史新高|熔断|暴涨|暴跌|重挫|飙升)/i

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
}

function dedupRepeatedSentences(raw: string): string {
  let txt = String(raw || '').trim()
  if (!txt) return ''
  const half = Math.floor(txt.length / 2)
  if (half >= 10) {
    const h1 = txt.slice(0, half).trim().replace(/[\s。！!?.，,]+$/g, '')
    const h2 = txt.slice(half).trim().replace(/[\s。！!?.，,]+$/g, '')
    if (h1 && (h1 === h2 || h2.startsWith(h1.slice(0, Math.max(8, h1.length - 2))))) {
      txt = txt.slice(0, half).trim()
    }
  }
  const parts = txt.split(/(?<=[。！？!?;；])/g)
  const out: string[] = []
  let prevNorm = ''
  for (const rawPart of parts) {
    const p = rawPart.trim()
    if (!p) continue
    const norm = p.toLowerCase().replace(/[\s\-_·:：,，.。!！?？;；()（）[\]【】'"]+/g, '')
    if (!norm) continue
    if (prevNorm && (norm === prevNorm || (norm.length >= 8 && prevNorm.includes(norm)))) continue
    out.push(p)
    prevNorm = norm
  }
  return out.length > 0 ? out.join('') : txt
}

function cleanWireText(raw: unknown, maxLen = 240): string {
  if (!raw) return ''
  let s = decodeBasicEntities(String(raw).replace(HTML_RE, ' '))
  s = s.replace(URL_TAIL_RE, ' ').replace(/\s+/g, ' ').trim()
  s = dedupRepeatedSentences(s)
  return s.length > maxLen ? `${s.slice(0, maxLen - 1).trim()}…` : s
}

function isEmptyClockWire(title: string, excerpt = ''): boolean {
  const blob = !excerpt || excerpt === title ? title : `${title} ${excerpt}`
  const core = blob.replace(/[\s《》【】「」『』()（）[\],，.。!！?？:：;；\-—·'"]+/g, '')
  if (!core) return true
  if (!/\d/.test(blob)) {
    if (core.length <= 8) return true
    if (
      /(?:商品期货|股指期货|国债期货|国内期货|期市|欧股|美股|A股|港股)(?:早盘|午盘|夜盘)?(?:开盘|收盘|休市)/.test(core) &&
      core.length <= 18
    ) {
      return true
    }
    if (
      core.length < 14 &&
      !/(?:美联储|央行|降息|加息|通胀|证监会|交易所|发布|宣布|签署|批准|起诉|收购|裁员|停火|袭击|发射|上市|关税|制裁|总统|财长|英伟达|OpenAI|谷歌|华为|腾讯)/i.test(
        core,
      )
    ) {
      return true
    }
  }
  return false
}

function classifyWireItem(title: string, content: string, defaultCat: string): string {
  const text = `${title} ${content}`
  if (AI_KW_RE.test(text)) return 'tech'
  if (GEO_RE.test(text)) return 'global'
  if (FIN_RE.test(text)) return 'finance'
  if (GLOBAL_KW_RE.test(text)) return 'global'
  return defaultCat
}

export function inferSeverityAndTag(
  title: string,
  content: string,
  baseImportant: boolean,
): { tier: 'S' | 'A' | 'B'; reasonTag: string | null } {
  const text = `${title} ${content}`
  const isLocalRoutine = LOCAL_GOV_ROUTINE_RE.test(text)
  if (HEAVY_GEO_RE.test(text)) {
    return { tier: 'S', reasonTag: '地缘与军事突发' }
  }
  if (
    !isLocalRoutine &&
    HEAVY_GOV_RE.test(text) &&
    (baseImportant || /\d|宣布|决定|签署|批准|印发|出台|下调|关税|降息|加息/.test(text))
  ) {
    return { tier: 'A', reasonTag: '元首/央行表态' }
  }
  if (!isLocalRoutine && HEAVY_MKT_RE.test(text)) {
    return { tier: 'A', reasonTag: '大宗与市场剧震' }
  }
  if (!isLocalRoutine && baseImportant) {
    return { tier: 'A', reasonTag: '重磅' }
  }
  return { tier: 'B', reasonTag: null }
}

function epochToShanghaiIso(tsVal: unknown, fallbackIso: string): string {
  let num = Number(tsVal)
  if (!Number.isFinite(num) || num <= 0) return fallbackIso
  if (num > 1e12) num /= 1000
  if (num < 1_500_000_000) return fallbackIso
  const d = new Date(num * 1000 + 8 * 3600_000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`
}

export function normalizeDedupKey(title: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/【[^】]+】/g, '')
    .replace(/（[^）]{1,36}）/g, '')
    .replace(/\([^)]{1,36}\)/g, '')
    .replace(/[\s\-_·:：,，.。!！?？()（）[\]【】'"%％+、/]+/g, '')
    .slice(0, 36)
}

const WIRE_FILLER_RE =
  /表示|指出|称|透露|宣布|据悉|消息|报道|项目|事宜|方面|进行|已经|已就|有关|相关|的|了|在|中|是|与|和|对|他|她|其|将|为|于/g

function extractSubstantiveCore(title: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/【[^】]+】/g, '')
    .replace(/（[^）]{1,36}）/g, '')
    .replace(/\([^)]{1,36}\)/g, '')
    .replace(/[\s\-_·:：,，.。!！?？()（）[\]【】'"%％+、/]+/g, '')
    .replace(WIRE_FILLER_RE, '')
}

function buildCharBigrams(s: string): Set<string> {
  const out = new Set<string>()
  if (s.length < 2) {
    if (s) out.add(s)
    return out
  }
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2))
  }
  return out
}

function parseEpochMs(iso: string): number {
  const t = Date.parse(String(iso || ''))
  return Number.isFinite(t) ? t : 0
}

export function areWireTitlesSimilar(aTitle: string, bTitle: string, aPubIso: string, bPubIso: string): boolean {
  const tA = parseEpochMs(aPubIso)
  const tB = parseEpochMs(bPubIso)
  if (tA > 0 && tB > 0) {
    const gapMin = Math.abs(tA - tB) / 60_000
    if (gapMin > 240) return false
  }

  const keyA = normalizeDedupKey(aTitle)
  const keyB = normalizeDedupKey(bTitle)
  if (keyA.length >= 6 && keyA === keyB) {
    return true
  }

  const gapMin = tA > 0 && tB > 0 ? Math.abs(tA - tB) / 60_000 : 0
  if (gapMin > 90) return false

  const aCore = extractSubstantiveCore(aTitle)
  const bCore = extractSubstantiveCore(bTitle)
  if (aCore.length < 6 || bCore.length < 6) return false

  // Numeric conflict guard: distinct multi-digit figures without overlap must not fuzzy-merge
  const numsA = new Set((aTitle.match(/\d{2,}/g) || []))
  const numsB = new Set((bTitle.match(/\d{2,}/g) || []))
  if (numsA.size > 0 && numsB.size > 0) {
    let sharedNum = false
    for (const n of numsA) {
      if (numsB.has(n)) {
        sharedNum = true
        break
      }
    }
    if (!sharedNum) return false
  }

  const bgA = buildCharBigrams(aCore)
  const bgB = buildCharBigrams(bCore)
  let inter = 0
  for (const bg of bgA) {
    if (bgB.has(bg)) inter++
  }
  if (inter === 0) return false

  const dice = (2 * inter) / (bgA.size + bgB.size)
  const minBigrams = Math.max(1, Math.min(bgA.size, bgB.size))
  const contain = inter / minBigrams
  const minLen = Math.min(aCore.length, bCore.length)
  const maxLen = Math.max(aCore.length, bCore.length)

  if (dice >= 0.56) return true
  if (contain >= 0.72 && minLen >= 10 && maxLen / Math.max(1, minLen) <= 1.65) return true

  if (gapMin <= 20 && Math.abs(aCore.length - bCore.length) <= 8 && dice >= 0.36) {
    let prefixLen = 0
    const limit = Math.min(aCore.length, bCore.length)
    while (prefixLen < limit && aCore[prefixLen] === bCore[prefixLen]) {
      prefixLen++
    }
    const latA = new Set((aTitle.toLowerCase().match(/[a-z0-9]{2,}/g) || []))
    const latB = new Set((bTitle.toLowerCase().match(/[a-z0-9]{2,}/g) || []))
    let sharedLat = 0
    for (const tok of latA) {
      if (latB.has(tok)) sharedLat++
    }
    if (prefixLen >= 6 && sharedLat >= 1) return true
  }

  return false
}

export interface WireMergeSourceEntry {
  source_name: string
  url: string
  published_at: string
}

export interface WireMergeInput {
  id: string
  title: string
  excerpt?: string
  category?: string
  source_name: string
  url: string
  published_at: string
  fetched_at?: string
  severity_tier?: string
  heavy_reason_tag?: string | null
  importance?: string
  tag?: string
}

export type WireMergedOutput<T extends WireMergeInput> = T & {
  source_count: number
  merged_count: number
  evidence_status: 'multi_source' | 'single_source'
  merged_sources: WireMergeSourceEntry[]
}

const SEV_RANK: Record<string, number> = { S: 3, A: 2, B: 1 }

export function mergeWireClusterItems<T extends WireMergeInput>(rows: T[]): Array<WireMergedOutput<T>> {
  const sorted = [...rows].sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')))
  const clusters: T[][] = []

  for (const row of sorted) {
    if (!row || !row.title) continue
    let matched: T[] | null = null
    for (const cl of clusters) {
      const rep = cl[0]
      if (areWireTitlesSimilar(rep.title, row.title, rep.published_at, row.published_at)) {
        matched = cl
        break
      }
    }
    if (matched) {
      matched.push(row)
    } else {
      clusters.push([row])
    }
  }

  return clusters.map((cl) => {
    const sortedMembers = [...cl].sort((a, b) => {
      const sevDiff = (SEV_RANK[String(b.severity_tier || 'B')] || 1) - (SEV_RANK[String(a.severity_tier || 'B')] || 1)
      if (sevDiff !== 0) return sevDiff
      const lenA = String(a.title || '').length
      const lenB = String(b.title || '').length
      if (Math.abs(lenA - lenB) > 2 && lenA <= 110 && lenB <= 110) {
        return lenB - lenA
      }
      return String(b.published_at || '').localeCompare(String(a.published_at || ''))
    })
    const primary = sortedMembers[0]
    const newest = cl[0]

    let bestSev = String(primary.severity_tier || 'B')
    let bestReason = primary.heavy_reason_tag || null
    let highImp = String(primary.importance || 'normal') === 'high'
    let bestExcerpt = String(primary.excerpt || '')
    for (const m of cl) {
      const mSev = String(m.severity_tier || 'B')
      if ((SEV_RANK[mSev] || 1) > (SEV_RANK[bestSev] || 1)) {
        bestSev = mSev
      }
      if (!bestReason && m.heavy_reason_tag) {
        bestReason = m.heavy_reason_tag
      }
      if (String(m.importance || 'normal') === 'high') {
        highImp = true
      }
      const ex = String(m.excerpt || '')
      if (ex && ex !== m.title && ex.length > bestExcerpt.length) {
        bestExcerpt = ex
      }
    }

    const srcSeen = new Set<string>()
    const mergedSources: WireMergeSourceEntry[] = []
    for (const m of cl) {
      const sName = String(m.source_name || '').trim() || '实时快讯'
      const normSrc = sName.toLowerCase().replace(/\s+/g, '')
      if (srcSeen.has(normSrc)) continue
      srcSeen.add(normSrc)
      mergedSources.push({
        source_name: sName,
        url: String(m.url || ''),
        published_at: String(m.published_at || newest.published_at || ''),
      })
    }

    const sourceCount = Math.max(1, mergedSources.length)
    return {
      ...primary,
      published_at: newest.published_at || primary.published_at,
      fetched_at: newest.fetched_at || primary.fetched_at,
      excerpt: bestExcerpt || primary.excerpt || primary.title,
      severity_tier: bestSev,
      heavy_reason_tag: bestReason,
      importance: highImp || bestSev !== 'B' ? 'high' : 'normal',
      source_count: sourceCount,
      merged_count: cl.length,
      evidence_status: sourceCount >= 2 ? 'multi_source' : 'single_source',
      merged_sources: mergedSources,
    }
  })
}

export interface RawWireCandidate {
  id: string
  dedupKey: string
  sourceId: string
  sourceName: string
  category: string
  title: string
  excerpt: string
  url: string
  publishedAt: string
  fetchedAt: string
  importance: 'high' | 'normal'
  severityTier: 'S' | 'A' | 'B'
  heavyReasonTag: string | null
  metricLabel: string | null
  thumbnailUrl: string | null
}

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 3500): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(url, { headers, signal: controller.signal })
    if (!resp.ok) return null
    return await resp.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function fetchWallstreetcnWireChannel(
  channel: 'global-channel' | 'tech-channel' | 'us-stock-channel',
  defaultCategory: 'finance' | 'tech' | 'global',
  sourceId: string,
  sourceName: string,
  fetchedIso: string,
): Promise<RawWireCandidate[]> {
  const urls = [
    `https://api-one.wallstcn.com/apiv1/content/lives?channel=${channel}&limit=20`,
    `https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=${channel}&limit=20`,
  ]
  let data: Record<string, unknown> | null = null
  for (const u of urls) {
    const res = await fetchJsonWithTimeout(u, {
      'User-Agent': 'Mozilla/5.0 MirrorBrief/5.2',
      Referer: 'https://wallstreetcn.com/',
    })
    if (res && typeof res === 'object') {
      data = res as Record<string, unknown>
      break
    }
  }
  const rows = ((data?.data as Record<string, unknown> | undefined)?.items as Array<Record<string, unknown>>) || []
  const out: RawWireCandidate[] = []
  for (const row of rows) {
    const content = cleanWireText(row.content_text || row.content, 260)
    let title = cleanWireText(row.title, 150)
    if (!title && content) {
      const m = content.match(/【([^】]{4,80})】/)
      title = m ? m[1] : cleanWireText(content, 88)
    }
    if (!title || title.length < 4 || PROMO_FLUFF_RE.test(title) || isEmptyClockWire(title, content)) continue
    const url = String(row.uri || `https://wallstreetcn.com/livenews/${row.id || ''}`).trim()
    const pubIso = epochToShanghaiIso(row.display_time, fetchedIso)
    const high = Number(row.score || 1) >= 2
    const sev = inferSeverityAndTag(title, content, high)
    const id = `wscn_${await sha256Hex(`${url}|${title}`)}`.slice(0, 32)
    out.push({
      id,
      dedupKey: normalizeDedupKey(title) || id,
      sourceId,
      sourceName,
      category: classifyWireItem(title, content, defaultCategory),
      title,
      excerpt: content && content !== title ? content : '',
      url,
      publishedAt: pubIso,
      fetchedAt: fetchedIso,
      importance: high || sev.tier !== 'B' ? 'high' : 'normal',
      severityTier: sev.tier,
      heavyReasonTag: sev.reasonTag,
      metricLabel: high ? '重要快讯' : null,
      thumbnailUrl: null,
    })
  }
  return out
}

async function fetchSinaWire(fetchedIso: string): Promise<RawWireCandidate[]> {
  const data = (await fetchJsonWithTimeout(
    'https://zhibo.sina.com.cn/api/zhibo/feed?zhibo_id=152&tag_id=0&page=1&page_size=20&type=0',
    { 'User-Agent': 'Mozilla/5.0 MirrorBrief/5.2', Referer: 'https://finance.sina.com.cn/7x24/' },
  )) as Record<string, unknown> | null
  const result = data?.result as Record<string, unknown> | undefined
  const dataObj = result?.data as Record<string, unknown> | undefined
  const feedObj = dataObj?.feed as Record<string, unknown> | undefined
  const rows = (feedObj?.list as Array<Record<string, unknown>>) || []
  const out: RawWireCandidate[] = []
  for (const row of rows) {
    if (!row || Number(row.is_delete || 0) === 1) continue
    const content = cleanWireText(row.rich_text, 260)
    if (!content || content.length < 6 || PROMO_FLUFF_RE.test(content)) continue
    const m = content.match(/【([^】]{4,80})】/)
    const title = m ? m[1] : cleanWireText(content, 88)
    if (!title || title.length < 4 || PROMO_FLUFF_RE.test(title) || isEmptyClockWire(title, content)) continue
    const url = String(row.docurl || `https://finance.sina.com.cn/7x24/?id=${row.id || ''}`).trim()
    const rawTime = String(row.create_time || '').trim()
    const pubIso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(rawTime)
      ? `${rawTime.slice(0, 10)}T${rawTime.slice(11, 19)}+08:00`
      : fetchedIso
    const high = Number(row.is_focus || 0) === 1
    const sev = inferSeverityAndTag(title, content, high)
    const id = `sina_${await sha256Hex(`${url}|${title}`)}`.slice(0, 32)
    out.push({
      id,
      dedupKey: normalizeDedupKey(title) || id,
      sourceId: 'sina-7x24',
      sourceName: '新浪财经 7×24',
      category: classifyWireItem(title, content, 'finance'),
      title,
      excerpt: content && content !== title ? content : '',
      url,
      publishedAt: pubIso,
      fetchedAt: fetchedIso,
      importance: high || sev.tier !== 'B' ? 'high' : 'normal',
      severityTier: sev.tier,
      heavyReasonTag: sev.reasonTag,
      metricLabel: high ? '焦点快讯' : null,
      thumbnailUrl: null,
    })
  }
  return out
}

export async function cleanupOldWireItems(db: D1Database, nowMs = Date.now()): Promise<void> {
  const cutoffDt = new Date(nowMs + 8 * 3600_000 - WIRE_D1_RETENTION_DAYS * 86_400_000)
  const staleCutoff = `${cutoffDt.toISOString().slice(0, 19)}+08:00`
  await db.prepare('DELETE FROM live_wire_items WHERE published_at < ?1').bind(staleCutoff).run()
}

interface WireDbRow {
  id: string
  dedup_key: string
  source_id: string
  source_name: string
  category: string
  title: string
  excerpt: string
  url: string
  published_at: string
  fetched_at: string
  importance: string
  severity_tier: string
  heavy_reason_tag: string | null
  metric_label: string | null
}

function cstDayFromMs(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function addDaysCst(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T12:00:00+08:00`) + deltaDays * 86_400_000
  return cstDayFromMs(ms)
}

function mapWireRowToRaw(r: WireDbRow) {
  return {
    id: r.id,
    title: r.title,
    excerpt: r.excerpt || r.title,
    category: r.category || 'finance',
    source_name: r.source_name,
    url: r.url,
    published_at: r.published_at,
    fetched_at: r.fetched_at,
    severity_tier: r.severity_tier || 'B',
    heavy_reason_tag: r.heavy_reason_tag,
    importance: r.importance || 'normal',
    tag: r.metric_label || CAT_TAG_MAP[r.category] || '实时快讯',
  }
}

export async function archiveDailyWireSnapshotsToR2(
  env: Env,
  nowMs = Date.now(),
): Promise<{ archived_days: string[] }> {
  if (!env.R2_DATA) return { archived_days: [] }
  const todayCst = cstDayFromMs(nowMs)
  const yesterdayCst = addDaysCst(todayCst, -1)
  const targetDays = [yesterdayCst, todayCst]
  const archivedDays: string[] = []

  let indexEntries: Array<{ day: string; total: number; high_count: number; updated_at: string }> = []
  try {
    const idxObj = await env.R2_DATA.get(WIRE_ARCHIVE_INDEX_KEY)
    if (idxObj) {
      const idxJson = (await idxObj.json()) as { days?: Array<{ day: string; total: number; high_count: number; updated_at: string }> }
      if (Array.isArray(idxJson?.days)) {
        indexEntries = idxJson.days.filter((e) => e && /^\d{4}-\d{2}-\d{2}$/.test(String(e.day || '')))
      }
    }
  } catch {
    indexEntries = []
  }

  const byDay = new Map(indexEntries.map((e) => [e.day, e]))
  const updatedAt = `${new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`

  for (const day of targetDays) {
    try {
      const startIso = `${day}T00:00:00+08:00`
      const endIso = `${addDaysCst(day, 1)}T00:00:00+08:00`
      const res = await env.DB.prepare(
        'SELECT * FROM live_wire_items WHERE published_at >= ?1 AND published_at < ?2 ORDER BY published_at DESC LIMIT 2000',
      )
        .bind(startIso, endIso)
        .all<WireDbRow>()
      const rows = res.results || []
      if (rows.length === 0) continue

      const items = mergeWireClusterItems(rows.map(mapWireRowToRaw))
      const highCount = items.filter((it) => it.importance === 'high').length
      const doc = {
        schema_version: '5.2',
        day,
        updated_at: updatedAt,
        total: items.length,
        high_count: highCount,
        items,
      }
      await env.R2_DATA.put(`${WIRE_ARCHIVE_PREFIX}${day}.json`, JSON.stringify(doc), {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: day === todayCst ? 'public, max-age=120' : 'public, max-age=3600',
        },
      })
      byDay.set(day, { day, total: items.length, high_count: highCount, updated_at: updatedAt })
      archivedDays.push(day)
    } catch {
      // Non-fatal archive failure for a single day
    }
  }

  if (archivedDays.length > 0) {
    const cutoffDay = addDaysCst(todayCst, -WIRE_R2_ARCHIVE_DAYS)
    const kept: Array<{ day: string; total: number; high_count: number; updated_at: string }> = []
    for (const entry of byDay.values()) {
      if (entry.day < cutoffDay) {
        try {
          if (typeof env.R2_DATA.delete === 'function') {
            await env.R2_DATA.delete(`${WIRE_ARCHIVE_PREFIX}${entry.day}.json`)
          }
        } catch {
          // Ignore delete errors during pruning
        }
      } else {
        kept.push(entry)
      }
    }
    kept.sort((a, b) => b.day.localeCompare(a.day))
    try {
      await env.R2_DATA.put(
        WIRE_ARCHIVE_INDEX_KEY,
        JSON.stringify({ schema_version: '1.0', updated_at: updatedAt, days: kept }),
        {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'public, max-age=120',
          },
        },
      )
    } catch {
      // Ignore index write failure
    }
  }

  return { archived_days: archivedDays }
}

export async function getWireHistoryDoc(
  env: Env,
  opts: {
    day?: string
    days?: number
    importance?: string
    before?: string
    limit?: number
    nowMs?: number
  } = {},
): Promise<Record<string, unknown>> {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const todayCst = cstDayFromMs(nowMs)
  const limit = Math.max(1, Math.min(200, Math.round(Number(opts.limit || 80))))
  const importance: 'all' | 'high' = opts.importance === 'high' ? 'high' : 'all'
  const day = typeof opts.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.day.trim()) ? opts.day.trim() : ''
  const rangeDays =
    typeof opts.days === 'number' && Number.isFinite(opts.days) && opts.days >= 1
      ? Math.max(1, Math.min(WIRE_D1_RETENTION_DAYS, Math.round(opts.days)))
      : 0
  const before = typeof opts.before === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(opts.before.trim()) ? opts.before.trim() : ''

  const availSet = new Set<string>()
  try {
    const dbDaysRes = await env.DB.prepare(
      'SELECT DISTINCT substr(published_at, 1, 10) AS day FROM live_wire_items ORDER BY day DESC LIMIT 30',
    ).all<{ day: string }>()
    for (const r of dbDaysRes.results || []) {
      if (r.day && /^\d{4}-\d{2}-\d{2}$/.test(r.day)) availSet.add(r.day)
    }
  } catch {
    // Ignore
  }
  if (env.R2_DATA) {
    try {
      const idxObj = await env.R2_DATA.get(WIRE_ARCHIVE_INDEX_KEY)
      if (idxObj) {
        const idxDoc = (await idxObj.json()) as { days?: Array<{ day: string }> }
        for (const e of idxDoc?.days || []) {
          if (e?.day && /^\d{4}-\d{2}-\d{2}$/.test(e.day)) availSet.add(e.day)
        }
      }
    } catch {
      // Ignore
    }
  }
  const availableDays = Array.from(availSet).sort((a, b) => b.localeCompare(a))

  const fetchRawLimit = Math.min(1200, Math.max(limit * 3, limit + 80))
  let clustered: ReturnType<typeof mergeWireClusterItems> = []
  let source = 'd1'

  if (day) {
    const startIso = `${day}T00:00:00+08:00`
    const endIso = `${addDaysCst(day, 1)}T00:00:00+08:00`
    const params: unknown[] = [startIso, endIso]
    let sql = 'SELECT * FROM live_wire_items WHERE published_at >= ?1 AND published_at < ?2'
    if (importance === 'high') {
      sql += " AND importance = 'high'"
    }
    if (before) {
      params.push(before)
      sql += ` AND published_at < ?${params.length}`
    }
    params.push(fetchRawLimit)
    sql += ` ORDER BY published_at DESC LIMIT ?${params.length}`
    const rowsRes = await env.DB.prepare(sql).bind(...params).all<WireDbRow>()
    const rows = rowsRes.results || []
    if (rows.length > 0) {
      clustered = mergeWireClusterItems(rows.map(mapWireRowToRaw))
    } else if (env.R2_DATA) {
      try {
        const r2Obj = await env.R2_DATA.get(`${WIRE_ARCHIVE_PREFIX}${day}.json`)
        if (r2Obj) {
          const parsed = (await r2Obj.json()) as { items?: ReturnType<typeof mergeWireClusterItems> }
          if (Array.isArray(parsed?.items)) {
            source = 'r2_archive'
            clustered = parsed.items.filter((it) => {
              if (importance === 'high' && it.importance !== 'high') return false
              if (before && String(it.published_at || '') >= before) return false
              return true
            })
          }
        }
      } catch {
        // Leave empty
      }
    }
  } else {
    const effectiveDays = rangeDays || (before ? WIRE_D1_RETENTION_DAYS : 1)
    const startDay = addDaysCst(todayCst, -(effectiveDays - 1))
    const startIso = `${startDay}T00:00:00+08:00`
    const params: unknown[] = [startIso]
    let sql = 'SELECT * FROM live_wire_items WHERE published_at >= ?1'
    if (importance === 'high') {
      sql += " AND importance = 'high'"
    }
    if (before) {
      params.push(before)
      sql += ` AND published_at < ?${params.length}`
    }
    params.push(fetchRawLimit)
    sql += ` ORDER BY published_at DESC LIMIT ?${params.length}`
    const rowsRes = await env.DB.prepare(sql).bind(...params).all<WireDbRow>()
    const rows = rowsRes.results || []
    clustered = mergeWireClusterItems(rows.map(mapWireRowToRaw))
  }

  if (importance === 'high') {
    clustered = clustered.filter((it) => it.importance === 'high')
  }

  const hasMore = clustered.length > limit
  const items = clustered.slice(0, limit)
  await enrichWireItemsWithEnglish(env, items, { allowLlm: false })
  const nextBefore = hasMore && items.length > 0 ? items[items.length - 1].published_at : null

  return {
    schema_version: '5.2',
    status: 'ok',
    mode: 'history',
    source,
    day: day || null,
    days: day ? 1 : rangeDays || 1,
    importance,
    total_returned: items.length,
    has_more: hasMore,
    next_before: nextBefore,
    available_days: availableDays,
    updated_at: nowShanghaiIso(),
    items,
  }
}

export async function runWireCron(
  env: Env,
  opts: { forcePublishR2?: boolean } = {},
): Promise<{ inserted: number; skipped_existing: number; total_fetched: number; updated_at: string }> {
  const fetchedIso = nowShanghaiIso()
  const [wscnGlobal, wscnTech, sina] = await Promise.all([
    fetchWallstreetcnWireChannel('global-channel', 'finance', 'wscn-global-channel', '华尔街见闻 7×24', fetchedIso),
    fetchWallstreetcnWireChannel('tech-channel', 'tech', 'wscn-tech-channel', '华尔街见闻 科技AI', fetchedIso),
    fetchSinaWire(fetchedIso),
  ])

  const combined = [...wscnGlobal, ...wscnTech, ...sina].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  const seenDedup = new Set<string>()
  const unique: RawWireCandidate[] = []
  for (const item of combined) {
    // Dedup per sourceId+dedupKey so different publishers on the same story are preserved for multi-source clustering
    const perSourceKey = `${item.sourceId}::${item.dedupKey}`
    if (seenDedup.has(perSourceKey)) continue
    seenDedup.add(perSourceKey)
    unique.push(item)
  }

  const candidates = unique.slice(0, 60)
  let newItems: RawWireCandidate[] = []
  if (candidates.length > 0) {
    const placeholders = candidates.map((_, idx) => `?${idx + 1}`).join(', ')
    const existingRes = await env.DB.prepare(
      `SELECT id FROM live_wire_items WHERE id IN (${placeholders})`,
    )
      .bind(...candidates.map((it) => it.id))
      .all<{ id: string }>()
    const existingIds = new Set((existingRes.results || []).map((r) => r.id))
    newItems = candidates.filter((it) => !existingIds.has(it.id))
  }

  if (newItems.length > 0) {
    const stmts = newItems.map((it) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO live_wire_items (
           id, dedup_key, source_id, source_name, category, title, excerpt, url,
           published_at, fetched_at, importance, severity_tier, heavy_reason_tag, metric_label, thumbnail_url
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
      ).bind(
        it.id,
        it.dedupKey,
        it.sourceId,
        it.sourceName,
        it.category,
        it.title,
        it.excerpt,
        it.url,
        it.publishedAt,
        it.fetchedAt,
        it.importance,
        it.severityTier,
        it.heavyReasonTag,
        it.metricLabel,
        it.thumbnailUrl,
      ),
    )
    await env.DB.batch(stmts)
  }

  if (newItems.length > 0 || opts.forcePublishR2) {
    const cache = getDefaultEdgeCache()
    if (cache) {
      try {
        await cache.delete(new Request(WIRE_CACHE_KEY))
      } catch {
        // Ignore cache delete failures
      }
    }
    await publishWireSnapshotToR2(env)
  } else if (env.R2_DATA) {
    let needsRepublish = false
    const hasGeminiKey = Boolean(String(env.GEMINI_API_KEY || '').trim())
    try {
      if (hasGeminiKey) {
        const existingObj = await env.R2_DATA.get(WIRE_R2_EDGE_KEY)
        if (!existingObj) {
          needsRepublish = true
        } else {
          const parsed = (await existingObj.json()) as { items?: Array<{ title?: string; title_en?: string }> }
          const arr = Array.isArray(parsed?.items) ? parsed.items : []
          const zhItems = arr.filter((x) => WIRE_CJK_RE.test(String(x?.title || '')))
          const missingEn = zhItems.filter((x) => !isCleanEnglish(x?.title_en))
          if (zhItems.length > 0 && missingEn.length / zhItems.length > 0.1) {
            needsRepublish = true
          }
        }
      } else {
        const existingHead =
          typeof env.R2_DATA.head === 'function'
            ? await env.R2_DATA.head(WIRE_R2_EDGE_KEY)
            : await env.R2_DATA.get(WIRE_R2_EDGE_KEY)
        needsRepublish = existingHead === null
      }
    } catch {
      needsRepublish = false
    }
    if (needsRepublish) {
      const cache = getDefaultEdgeCache()
      if (cache) {
        try {
          await cache.delete(new Request(WIRE_CACHE_KEY))
        } catch {
          // Ignore cache delete failures
        }
      }
      await publishWireSnapshotToR2(env)
    }
  }

  return {
    inserted: newItems.length,
    skipped_existing: candidates.length - newItems.length,
    total_fetched: combined.length,
    updated_at: fetchedIso,
  }
}

const CAT_TAG_MAP: Record<string, string> = {
  finance: '金融市场',
  global: '全球动态',
  tech: 'AI与科技',
  general: '要闻速递',
}

export async function publishWireSnapshotToR2(
  env: Env,
  prebuiltDoc?: Record<string, unknown>,
): Promise<boolean> {
  if (!env.R2_DATA) return false
  try {
    const doc = prebuiltDoc ?? (await getWireLatestDoc(env))
    if (!doc || doc.status !== 'ok' || !Array.isArray(doc.items) || doc.items.length === 0) {
      return false
    }
    await env.R2_DATA.put(WIRE_R2_EDGE_KEY, JSON.stringify(doc), {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'public, max-age=30',
      },
    })
    return true
  } catch {
    return false
  }
}

export async function getWireLatestDoc(env: Env): Promise<Record<string, unknown>> {
  const rows = await env.DB.prepare(
    'SELECT * FROM live_wire_items ORDER BY published_at DESC LIMIT 180',
  ).all<WireDbRow>()

  const results = rows.results || []
  if (results.length > 0) {
    const rawItems = results.map(mapWireRowToRaw)

    const items = mergeWireClusterItems(rawItems).slice(0, 80)
    await enrichWireItemsWithEnglish(env, items, { allowLlm: true })

    const breaking = items
      .filter((it) => it.severity_tier === 'S' || it.severity_tier === 'A' || it.importance === 'high')
      .slice(0, 6)
      .map((it) => ({
        id: it.id,
        title: it.title,
        title_en: (it as { title_en?: string }).title_en || undefined,
        excerpt: it.excerpt,
        excerpt_en: (it as { excerpt_en?: string }).excerpt_en || undefined,
        category: it.category,
        severity_tier: it.severity_tier,
        breaking_label: it.heavy_reason_tag || '重要快讯',
        source_name: it.source_name,
        url: it.url,
        published_at: it.published_at,
        related_count: it.source_count,
      }))

    const allSrcNames: string[] = []
    for (const it of items) {
      for (const ms of it.merged_sources) {
        if (ms.source_name && !allSrcNames.includes(ms.source_name)) {
          allSrcNames.push(ms.source_name)
        }
      }
    }
    const sourceNames = allSrcNames.join(' · ')
    const updatedAt = results[0].fetched_at || nowShanghaiIso()

    return {
      schema_version: '5.1',
      updated_at: updatedAt,
      generated_at: updatedAt,
      status: 'ok',
      sources_online: sourceNames || '华尔街见闻 · 新浪7×24',
      total: items.length,
      breaking_highlights: breaking,
      items,
    }
  }

  // Fallback gracefully to R2 edge snapshot first, then GitHub Actions snapshot
  for (const r2Key of [WIRE_R2_EDGE_KEY, 'data/live_wire.json']) {
    try {
      const r2Obj = await env.R2_DATA.get(r2Key)
      if (r2Obj) {
        const parsed = (await r2Obj.json()) as Record<string, unknown>
        if (parsed && typeof parsed === 'object') return parsed
      }
    } catch {
      // Try next fallback key
    }
  }

  return {
    schema_version: '5.0',
    updated_at: nowShanghaiIso(),
    generated_at: nowShanghaiIso(),
    status: 'empty',
    sources_online: 'Edge Cron Warming',
    total: 0,
    breaking_highlights: [],
    items: [],
  }
}
