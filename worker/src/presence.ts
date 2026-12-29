import { getDefaultEdgeCache } from './quotes'
import type { UserRow } from './types'

export const ONLINE_WINDOW_MS = 180_000
export const PRESENCE_POLL_INTERVAL_SEC = 90
export const PRESENCE_STATUS_CACHE_KEY = 'https://mirrorinfo.xyz/__edge_cache/presence_status_v1'

const ZH_COUNTRY_CODES = new Set(['CN', 'HK', 'MO', 'TW'])

export function normalizeCountryCode(raw: string | null | undefined): string {
  const cc = String(raw || '').trim().toUpperCase().slice(0, 8)
  if (!cc || cc === 'XX') return ''
  return cc
}

export function resolveSuggestedLangFromCountry(countryCode: string | null | undefined): 'zh' | 'en' | null {
  const cc = normalizeCountryCode(countryCode)
  if (!cc || cc === 'T1' || !/^[A-Z]{2}$/.test(cc)) return null
  return ZH_COUNTRY_CODES.has(cc) ? 'zh' : 'en'
}

export async function purgePresenceStatusEdgeCache(): Promise<void> {
  const cache = getDefaultEdgeCache()
  if (!cache) return
  try {
    await cache.delete(new Request(PRESENCE_STATUS_CACHE_KEY))
  } catch {
    // Ignore edge cache deletion failures
  }
}

export type OnlineCounterMode = 'real' | 'simulated'
export type OnlineRealScope = 'all' | 'logged_in' | 'guest'
export type PresencePlatform = 'desktop' | 'mobile' | 'android'

export interface RealOnlineCounts {
  total: number
  logged_in: number
  guest: number
}

export interface OnlineDisplayPayload {
  enabled: boolean
  count: number
  label: string
  mode: OnlineCounterMode
  real_scope: OnlineRealScope
  server_time_ms: number
  poll_interval_sec: number
  sim_drift: {
    base: number
    delta: number
    interval_sec: number
  } | null
}

function shanghaiIsoFromMs(ms: number): string {
  const d = new Date(ms + 8 * 3600_000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`
}

function hashSlot(n: number): number {
  let x = (n | 0) + 0x9e3779b9
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b)
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35)
  x = (x ^ (x >>> 16)) >>> 0
  return x / 4294967296
}

/**
 * Deterministic smooth mean-reverting random walk matching web/src/core/presenceStore.ts.
 */
export function computeSimulatedOnlineCount(
  base: number,
  delta: number,
  intervalSec: number,
  nowMs = Date.now(),
): number {
  const cleanBase = Math.max(1, Math.round(Number.isFinite(base) ? base : 68))
  const cleanDelta = Math.max(0, Math.round(Number.isFinite(delta) ? delta : 12))
  const cleanInterval = Math.max(3, Math.min(300, Math.round(Number.isFinite(intervalSec) ? intervalSec : 12)))
  if (cleanDelta === 0) return cleanBase
  const lo = Math.max(1, cleanBase - cleanDelta)
  const hi = Math.max(lo, cleanBase + cleanDelta)
  const slot = Math.floor(nowMs / (cleanInterval * 1000))
  let val = cleanBase
  const maxStep = Math.max(1, Math.min(cleanDelta, Math.ceil(cleanDelta * 0.25)))
  for (let s = slot - 24; s <= slot; s++) {
    const pull = (cleanBase - val) / Math.max(1, cleanDelta)
    const r = hashSlot(s) * 2 - 1 + pull * 0.45
    let step = Math.round(r * maxStep)
    if (step === 0) {
      step = r >= 0 ? 1 : -1
    }
    val = Math.max(lo, Math.min(hi, val + step))
  }
  return val
}

function sanitizePlatform(raw: unknown): PresencePlatform {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'android' || s === 'mobile' || s === 'desktop') return s
  return 'desktop'
}

function sanitizeTab(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().replace(/[^a-zA-Z0-9_-]/g, '') : ''
  return s.slice(0, 32) || 'today'
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map((v) => String(v || '').trim()).filter(Boolean)
  } catch {
    return []
  }
}

function appendUniqueLimited(list: string[], value: string, maxLen: number): string[] {
  const clean = value.trim()
  if (!clean) return list.slice(0, maxLen)
  const next = list.filter((x) => x !== clean)
  next.unshift(clean)
  return next.slice(0, maxLen)
}

export async function getRealOnlineCounts(db: D1Database, nowMs = Date.now()): Promise<RealOnlineCounts> {
  const cutoff = nowMs - ONLINE_WINDOW_MS
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN has_auth = 1 THEN 1 ELSE 0 END), 0) AS logged_in,
         COALESCE(SUM(CASE WHEN has_auth = 0 THEN 1 ELSE 0 END), 0) AS guest
       FROM (
         SELECT
           CASE WHEN ip != '' AND ip != 'unknown' THEN 'ip:' || ip ELSE 'sess:' || session_key END AS person_key,
           MAX(CASE WHEN is_logged_in = 1 AND user_id IS NOT NULL THEN 1 ELSE 0 END) AS has_auth
         FROM presence_sessions
         WHERE last_seen_ms >= ?1
         GROUP BY person_key
       )`,
    )
    .bind(cutoff)
    .first<{ total: number; logged_in: number; guest: number }>()
  return {
    total: Number(row?.total ?? 0),
    logged_in: Number(row?.logged_in ?? 0),
    guest: Number(row?.guest ?? 0),
  }
}

export type IpIdentityCategory = 'self' | 'proxy_node' | 'real_visitor' | 'bot'
export type TrafficRange = 'all' | 'today' | '7d' | '30d' | 'day'

export interface AdminSelfDevice {
  device_id: string
  label: string
  claimed_at: string
  last_ip: string
  platform?: string
}

export interface TrafficViewerInput {
  ip?: string
  country?: string
  city?: string
  asn?: number
  asOrg?: string
  deviceId?: string
}

export function normalizeDeviceIdKey(raw: string | null | undefined): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  return (s.startsWith('dev:') ? s.slice(4) : s).slice(0, 96)
}

export function computeIpPrefix(ip: string | null | undefined): string {
  let clean = String(ip || '').trim().toLowerCase()
  if (!clean || clean === 'unknown') return ''
  if (clean.startsWith('[') && clean.includes(']')) {
    clean = clean.slice(1, clean.indexOf(']'))
  }
  const zoneIdx = clean.indexOf('%')
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx)

  const v4Mapped = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (v4Mapped) clean = v4Mapped[1]

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) {
    const parts = clean.split('.')
    if (parts.every((p) => { const n = Number(p); return n >= 0 && n <= 255 })) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`
    }
    return ''
  }

  if (clean.includes(':')) {
    const halves = clean.split('::')
    if (halves.length > 2) return ''
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
    const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
    const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
    if (missing < 0) return ''
    const groups = halves.length === 2
      ? [...left, ...Array.from({ length: missing }, () => '0'), ...right]
      : left
    if (groups.length !== 8) return ''
    if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ''
    const norm = groups.slice(0, 4).map((g) => g.replace(/^0+(?=[0-9a-f])/, '') || '0')
    return `${norm.join(':')}::/64`
  }

  return ''
}

const RESIDENTIAL_ISP_RE =
  /\b(china\s*(telecom|net|unicom|mobile|broadband|railway)|chinanet|cmnet|cbn|comcast|xfinity|at&t\s*(services|internet|mobility)|verizon\s*(fios|wireless|business)?|charter|spectrum|t-mobile|cox\s*communications|ntt\s*(east|west|communications|docomo)|kddi|softbank|hkt|pccw|hkbn|chunghwa\s*telecom|far\s*eastone|taiwan\s*mobile|singtel|starhub|m1\s*limited|bt\s*group|british\s*telecom|virgin\s*media|sky\s*uk|deutsche\s*telekom|vodafone|orange\s*s\.a\.|rogers|bell\s*canada|telus|telstra|optus|tpg)\b/i

const DATACENTER_ASN_SET = new Set<number>([
  13335, 209242, 16509, 14618, 15169, 396982, 8075, 14061, 20473, 63949,
  24940, 16276, 25820, 906, 54574, 9009, 174, 31898, 45102, 37963,
  132203, 45090, 212238, 136787, 60068, 36352, 21859, 53667, 62567, 398101,
  136907, 55960, 59028, 199524, 49981, 60781, 206092, 9370, 51167, 12876,
  16265, 3257, 137409, 202425, 46562, 35916, 8100, 29761, 46844, 62240,
  197540, 24429,
  19318, 3356, 138915, 24282, 3949, 19551, 20940, 54113, 132892, 63023,
  398324, 40676, 29802, 32097, 46606, 26496,
])

const DATACENTER_ORG_RE =
  /(amazon|aws|google\s*cloud|google\s*llc|microsoft\s*corp|microsoft|azure|digitalocean|vultr|choopa|linode|akamai\s*connected|oracle\s*cloud|oracle\s*corp|hetzner|ovh\b|cloudflare|warp|contabo|leaseweb|scaleway|upcloud|racknerd|colocrossing|multacom|zenlayer|alibaba\s*cloud|aliyun|tencent\s*cloud|huawei\s*cloud|ucloud|dmit|it7\b|bandwagon|cogent|m247|datacamp|packethub|gsl\s*networks|xtom|misaka|cdn77|psychz|quadranet|sharktech|voxility|frantech|buyvm|hosthatch|greencloud|nordvpn|surfshark|expressvpn|mullvad|proton\s*(ag|vpn)|private\s*internet|vpn|proxy|hosting|datacenter|data\s*center|dedicated|vps\b|cloud\s*server|colocation|server\s*host|g-core|sakura\s*internet|netcup|clouvider|\bhost\s+department\b|\bweb\s*host|palo\s*alto\s*networks|zscaler|netskope|fortinet|kaopu|kagoya|airenetworks|incapsula|imperva|\bcloud\b)/i

const KNOWN_CLOUD_IPV6_PREFIXES: Array<[string, string]> = [
  ['2606:54c0:', 'Cloudflare'],
  ['2606:54c1:', 'Cloudflare'],
  ['2606:4700:', 'Cloudflare'],
  ['2a06:98c0:', 'Cloudflare'],
  ['2a06:98c1:', 'Cloudflare'],
  ['2001:41d0:', 'OVHcloud'],
  ['2a01:4f8:', 'Hetzner'],
  ['2a01:4f9:', 'Hetzner'],
]

const KNOWN_CLOUD_IPV4_PREFIXES: Array<[string, string]> = [
  ['205.209.122.', 'Host Department NJ'],
  ['205.169.39.', 'Palo Alto Networks'],
  ['154.206.87.', 'Kaopu Cloud'],
  ['133.18.143.', 'KAGOYA JAPAN'],
  ['44.227.', 'AWS EC2'],
  ['45.77.', 'Vultr'],
  ['81.71.', 'Tencent Cloud'],
  ['129.151.', 'Oracle Cloud'],
]

export function isKnownCloudIpPrefix(ip: string | null | undefined): { matched: boolean; reason: string } {
  const clean = String(ip || '').trim().toLowerCase()
  if (!clean || clean === 'unknown') return { matched: false, reason: '' }
  for (const [pref, label] of KNOWN_CLOUD_IPV6_PREFIXES) {
    if (clean.startsWith(pref)) {
      return { matched: true, reason: `已知云/机房 IPv6 网段: ${label}` }
    }
  }
  for (const [pref, label] of KNOWN_CLOUD_IPV4_PREFIXES) {
    if (clean.startsWith(pref)) {
      return { matched: true, reason: `已知云/机房 IPv4 网段: ${label}` }
    }
  }
  return { matched: false, reason: '' }
}

const BOT_UA_RE =
  /(bot|crawler|spider|headless|curl\/|wget\/|python-requests|python-urllib|go-http-client|scrapy|lighthouse|bingpreview|uptime|pingdom|censys|shodan|zgrab|httpx|nmap|masscan|ahrefs|semrush|mj12bot|bytespider|petalbot|gptbot|claudebot|anthropic-ai|oai-searchbot|perplexitybot|amazonbot|applebot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|telegrambot|slackbot|discordbot|whatsapp|linkedinbot|meta-externalagent|ccbot|diffbot|omgili|google-inspectiontool|googleother|adsbot-google)/i

export function isProxyOrDatacenterNetwork(
  asn: number,
  asOrg: string,
): { matched: boolean; reason: string } {
  const numAsn = Number(asn) || 0
  const org = String(asOrg || '').trim()
  const label = [numAsn > 0 ? `AS${numAsn}` : '', org].filter(Boolean).join(' · ')
  if (numAsn > 0 && DATACENTER_ASN_SET.has(numAsn)) {
    return { matched: true, reason: `机房/代理 ASN: ${label || `AS${numAsn}`}` }
  }
  if (org && DATACENTER_ORG_RE.test(org)) {
    return { matched: true, reason: `云厂商/机房/VPN: ${label || org}` }
  }
  if (org && RESIDENTIAL_ISP_RE.test(org)) {
    return { matched: false, reason: '' }
  }
  return { matched: false, reason: '' }
}

export function isBotUserAgent(ua: string | null | undefined): boolean {
  const s = String(ua || '').trim()
  if (!s) return false
  return BOT_UA_RE.test(s)
}

export function classifyIpIdentity(
  input: {
    ip: string
    asn: number
    asOrg: string
    usernames: string[]
    deviceIds: string[]
    hasAdminLogin: boolean
    userAgent?: string
    manualCategory?: string
  },
  ctx: {
    selfDeviceMap: Map<string, AdminSelfDevice>
    adminUsernames: Set<string>
    multiHopDevices?: Set<string>
    adminSelfV6Prefixes?: Map<string, string>
  },
): {
  category: IpIdentityCategory
  auto_category: IpIdentityCategory
  auto_reason: string
  is_via_proxy: boolean
  is_manual: boolean
  manual_category: '' | IpIdentityCategory
} {
  const asnProxyMatch = isProxyOrDatacenterNetwork(input.asn, input.asOrg)
  const cloudPrefixMatch =
    !asnProxyMatch.matched && (!input.asn || input.asn <= 0) && !String(input.asOrg || '').trim()
      ? isKnownCloudIpPrefix(input.ip)
      : { matched: false, reason: '' }
  const proxyMatch = asnProxyMatch.matched ? asnProxyMatch : cloudPrefixMatch
  const ipPrefix = computeIpPrefix(input.ip)
  const matchedSelfDevice = input.deviceIds
    .map((d) => ctx.selfDeviceMap.get(normalizeDeviceIdKey(d)))
    .find(Boolean)
  const adminMatchName = input.usernames.find((u) => ctx.adminUsernames.has(u))
  const isSelfByAdmin = input.hasAdminLogin || Boolean(adminMatchName)
  const selfV6Owner =
    !matchedSelfDevice && !isSelfByAdmin && ipPrefix.endsWith('::/64') && ctx.adminSelfV6Prefixes
      ? ctx.adminSelfV6Prefixes.get(ipPrefix) || ''
      : ''
  const isMultiHop = input.deviceIds.some((d) => ctx.multiHopDevices?.has(normalizeDeviceIdKey(d)))
  const botMatch = isBotUserAgent(input.userAgent)

  let autoCategory: IpIdentityCategory = 'real_visitor'
  let autoReason = ''

  if (matchedSelfDevice || isSelfByAdmin) {
    autoCategory = 'self'
    const parts: string[] = []
    if (matchedSelfDevice) parts.push(`已认领设备「${matchedSelfDevice.label}」`)
    if (isSelfByAdmin) parts.push(adminMatchName ? `曾登录管理员 @${adminMatchName}` : '曾登录管理员账号')
    if (proxyMatch.matched) parts.push(`经代理节点 (${input.asOrg || `AS${input.asn}` || cloudPrefixMatch.reason})`)
    autoReason = parts.join(' · ')
  } else if (selfV6Owner) {
    autoCategory = 'self'
    autoReason = `同管理员家庭 IPv6 /64 网段 (${selfV6Owner})`
  } else if (botMatch) {
    autoCategory = 'bot'
    autoReason = '命中爬虫 / 扫描探针特征 UA'
  } else if (proxyMatch.matched) {
    autoCategory = 'proxy_node'
    autoReason = proxyMatch.reason
  } else if (isMultiHop) {
    autoCategory = 'proxy_node'
    autoReason = '同设备跨多国或多 IP 频繁跳变'
  } else {
    autoCategory = 'real_visitor'
    const org = String(input.asOrg || '').trim()
    if (org) {
      autoReason = RESIDENTIAL_ISP_RE.test(org) ? `住宅/移动宽带: ${org}` : `常规网络: ${org}`
    } else {
      autoReason = '历史记录（待采集 ASN，可手动核验）'
    }
  }

  const rawManual = String(input.manualCategory || '').trim().toLowerCase()
  const isValidManual =
    rawManual === 'self' || rawManual === 'proxy_node' || rawManual === 'real_visitor' || rawManual === 'bot'
  const manualCategory: '' | IpIdentityCategory = isValidManual ? rawManual : ''

  return {
    category: manualCategory || autoCategory,
    auto_category: autoCategory,
    auto_reason: autoReason,
    is_via_proxy: proxyMatch.matched,
    is_manual: Boolean(manualCategory),
    manual_category: manualCategory,
  }
}

const ADMIN_SELF_DEVICES_KEY = 'admin_self_devices'

export async function getAdminSelfDevices(db: D1Database): Promise<AdminSelfDevice[]> {
  try {
    const row = await db
      .prepare('SELECT value FROM site_settings WHERE key = ?1 LIMIT 1')
      .bind(ADMIN_SELF_DEVICES_KEY)
      .first<{ value: string }>()
    if (!row?.value) return []
    const parsed = JSON.parse(row.value)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((x) => ({
        device_id: normalizeDeviceIdKey(x?.device_id),
        label: String(x?.label || '我的设备').trim().slice(0, 40) || '我的设备',
        claimed_at: String(x?.claimed_at || ''),
        last_ip: String(x?.last_ip || '').slice(0, 64),
        platform: x?.platform ? String(x.platform).slice(0, 16) : undefined,
      }))
      .filter((x) => x.device_id.length >= 4)
  } catch {
    return []
  }
}

async function saveAdminSelfDevices(db: D1Database, list: AdminSelfDevice[], nowIso: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO site_settings (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(ADMIN_SELF_DEVICES_KEY, JSON.stringify(list.slice(0, 24)), nowIso)
    .run()
}

export async function claimAdminSelfDevice(
  db: D1Database,
  opts: {
    deviceId: string
    label?: string
    ip?: string
    platform?: string
    cfMeta?: { country?: string; city?: string; region?: string; asn?: number; asOrg?: string }
    nowMs?: number
  },
): Promise<AdminSelfDevice[]> {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const nowIso = shanghaiIsoFromMs(nowMs)
  const devId = normalizeDeviceIdKey(opts.deviceId)
  if (!devId) return getAdminSelfDevices(db)

  const existing = await getAdminSelfDevices(db)
  const cleanLabel = String(opts.label || '').trim().slice(0, 40) || `站长设备 ${existing.length + 1}`
  const cleanIp = String(opts.ip || '').trim().slice(0, 64)
  const cleanPlatform = opts.platform ? sanitizePlatform(opts.platform) : undefined

  const nextList = [
    { device_id: devId, label: cleanLabel, claimed_at: nowIso, last_ip: cleanIp, platform: cleanPlatform },
    ...existing.filter((d) => d.device_id !== devId),
  ].slice(0, 24)
  await saveAdminSelfDevices(db, nextList, nowIso)

  if (cleanIp && cleanIp !== 'unknown') {
    const existingProf = await db
      .prepare('SELECT device_ids_json, country, city, region, asn, as_org FROM ip_profiles WHERE ip = ?1 LIMIT 1')
      .bind(cleanIp)
      .first<{ device_ids_json: string; country: string; city: string; region: string; asn: number; as_org: string }>()
    const prefix = computeIpPrefix(cleanIp)
    const country = normalizeCountryCode(opts.cfMeta?.country) || existingProf?.country || ''
    const city = String(opts.cfMeta?.city || existingProf?.city || '').slice(0, 64)
    const region = String(opts.cfMeta?.region || existingProf?.region || '').slice(0, 64)
    const asn = opts.cfMeta?.asn && opts.cfMeta.asn > 0 ? Math.round(opts.cfMeta.asn) : Number(existingProf?.asn || 0)
    const asOrg = String(opts.cfMeta?.asOrg || existingProf?.as_org || '').slice(0, 120)
    const devArr = appendUniqueLimited(parseJsonStringArray(existingProf?.device_ids_json).map(normalizeDeviceIdKey), devId, 12)
    await db
      .prepare(
        `INSERT INTO ip_profiles (
           ip, ip_prefix, country, city, region, asn, as_org,
           total_visits, total_auth_visits, total_guest_visits, total_heartbeats,
           active_days, last_day_cst, usernames_json, device_ids_json, platforms_json,
           has_admin_login, auto_category, auto_reason, first_seen_at, last_seen_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 0, 0, ?8, '[]', ?9, '[]', 1, 'self', ?10, ?11, ?11, ?11)
         ON CONFLICT(ip) DO UPDATE SET
           ip_prefix = CASE WHEN excluded.ip_prefix != '' THEN excluded.ip_prefix ELSE ip_profiles.ip_prefix END,
           country = CASE WHEN excluded.country != '' THEN excluded.country ELSE ip_profiles.country END,
           city = CASE WHEN excluded.city != '' THEN excluded.city ELSE ip_profiles.city END,
           region = CASE WHEN excluded.region != '' THEN excluded.region ELSE ip_profiles.region END,
           asn = CASE WHEN excluded.asn > 0 THEN excluded.asn ELSE ip_profiles.asn END,
           as_org = CASE WHEN excluded.as_org != '' THEN excluded.as_org ELSE ip_profiles.as_org END,
           device_ids_json = excluded.device_ids_json,
           has_admin_login = 1,
           auto_category = 'self',
           auto_reason = excluded.auto_reason,
           updated_at = excluded.updated_at`,
      )
      .bind(cleanIp, prefix, country, city, region, asn, asOrg, nowIso.slice(0, 10), JSON.stringify(devArr), `已认领设备「${cleanLabel}」`, nowIso)
      .run()
  }
  return nextList
}

export async function unclaimAdminSelfDevice(
  db: D1Database,
  deviceId: string,
  nowMs = Date.now(),
): Promise<AdminSelfDevice[]> {
  const devId = normalizeDeviceIdKey(deviceId)
  const existing = await getAdminSelfDevices(db)
  const next = existing.filter((d) => d.device_id !== devId)
  await saveAdminSelfDevices(db, next, shanghaiIsoFromMs(nowMs))
  return next
}

export async function setAdminIpManualTag(
  db: D1Database,
  opts: { ip: string; category: '' | IpIdentityCategory; note?: string; nowMs?: number },
): Promise<void> {
  const cleanIp = String(opts.ip || '').trim().slice(0, 64)
  if (!cleanIp) return
  const nowIso = shanghaiIsoFromMs(opts.nowMs ?? Date.now())
  const existing = await db
    .prepare('SELECT ip, manual_note FROM ip_profiles WHERE ip = ?1 LIMIT 1')
    .bind(cleanIp)
    .first<{ ip: string; manual_note: string }>()
  const nextNote = opts.note !== undefined ? opts.note.trim().slice(0, 80) : (existing?.manual_note || '')
  if (existing) {
    await db
      .prepare('UPDATE ip_profiles SET manual_category = ?1, manual_note = ?2, updated_at = ?3 WHERE ip = ?4')
      .bind(opts.category, nextNote, nowIso, cleanIp)
      .run()
  } else {
    await db
      .prepare(
        `INSERT INTO ip_profiles (ip, ip_prefix, manual_category, manual_note, first_seen_at, last_seen_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5)`,
      )
      .bind(cleanIp, computeIpPrefix(cleanIp), opts.category, nextNote, nowIso)
      .run()
  }
}

export function sanitizeAttributionToken(raw: string | null | undefined, maxLen = 48): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.\-:]/g, '')
    .slice(0, maxLen)
}

export function extractExternalReferrerHost(raw: string | null | undefined): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (!host || host === 'mirrorinfo.xyz' || host === 'localhost' || host === '127.0.0.1') {
      return ''
    }
    return host.slice(0, 64)
  } catch {
    return ''
  }
}

export async function recordPresencePing(
  db: D1Database,
  opts: {
    sessionKey: string
    ip: string
    country?: string
    city?: string
    region?: string
    asn?: number
    asOrg?: string
    user: UserRow | null
    platform?: string
    tab?: string
    userAgent?: string
    isVisit?: boolean
    utmSource?: string
    utmMedium?: string
    utmCampaign?: string
    referrer?: string
    landingTab?: string
    nowMs?: number
  },
): Promise<void> {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const nowIso = shanghaiIsoFromMs(nowMs)
  const dayCst = nowIso.slice(0, 10)
  const hourCst = Math.max(0, Math.min(23, Number(nowIso.slice(11, 13)) || 0))
  const sessionKey = (opts.sessionKey || 'anon').trim().slice(0, 96) || 'anon'
  const cleanDeviceId = normalizeDeviceIdKey(sessionKey)
  const cleanIp = (opts.ip || 'unknown').trim().slice(0, 64) || 'unknown'
  const cleanCountry = normalizeCountryCode(opts.country)
  const cleanCity = String(opts.city || '').trim().slice(0, 64)
  const cleanRegion = String(opts.region || '').trim().slice(0, 64)
  const cleanAsn = typeof opts.asn === 'number' && Number.isFinite(opts.asn) && opts.asn > 0 ? Math.round(opts.asn) : 0
  const cleanAsOrg = String(opts.asOrg || '').trim().slice(0, 120)
  const platform = sanitizePlatform(opts.platform)
  const tab = sanitizeTab(opts.tab)
  const ua = (opts.userAgent || '').trim().slice(0, 200)
  const userId = opts.user ? opts.user.id : null
  const username = opts.user ? (opts.user.username || '').slice(0, 48) : ''
  const displayName = opts.user ? (opts.user.display_name || opts.user.username || '').slice(0, 64) : ''
  const isLoggedIn = opts.user ? 1 : 0
  const isAdminUser = Boolean(opts.user && (opts.user.role === 'admin' || opts.user.role === 'super_admin'))

  await db
    .prepare(
      `INSERT INTO presence_sessions (
         session_key, ip, country, user_id, username, display_name, is_logged_in,
         platform, current_tab, user_agent, first_seen_at, last_seen_at, last_seen_ms
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)
       ON CONFLICT(session_key) DO UPDATE SET
         ip = excluded.ip,
         country = CASE WHEN excluded.country != '' THEN excluded.country ELSE presence_sessions.country END,
         user_id = excluded.user_id,
         username = excluded.username,
         display_name = excluded.display_name,
         is_logged_in = excluded.is_logged_in,
         platform = excluded.platform,
         current_tab = excluded.current_tab,
         user_agent = excluded.user_agent,
         last_seen_at = excluded.last_seen_at,
         last_seen_ms = excluded.last_seen_ms`,
    )
    .bind(sessionKey, cleanIp, cleanCountry, userId, username, displayName, isLoggedIn, platform, tab, ua, nowIso, nowMs)
    .run()

  const existingIp = await db
    .prepare('SELECT visit_count, usernames_json, platforms_json FROM daily_ip_visits WHERE day_cst = ?1 AND ip = ?2 LIMIT 1')
    .bind(dayCst, cleanIp)
    .first<{ visit_count: number; usernames_json: string; platforms_json: string }>()

  const prevUsernames = parseJsonStringArray(existingIp?.usernames_json)
  const prevPlatforms = parseJsonStringArray(existingIp?.platforms_json)
  const effectiveIsVisit = Boolean(opts.isVisit) || !existingIp
  const hasNewUsername = Boolean(username && !prevUsernames.includes(username))
  const hasNewPlatform = !prevPlatforms.includes(platform)

  // D1 free-tier write hygiene: NEVER write daily_ip_visits or ip_profiles on plain 90s keepalive heartbeats.
  if (effectiveIsVisit || hasNewUsername || hasNewPlatform) {
    const visitInc = effectiveIsVisit ? 1 : 0
    const authVisitInc = effectiveIsVisit && isLoggedIn === 1 ? 1 : 0
    const guestVisitInc = effectiveIsVisit && isLoggedIn === 0 ? 1 : 0

    const usernamesArr = appendUniqueLimited(prevUsernames, username, 12)
    const platformsArr = appendUniqueLimited(prevPlatforms, platform, 6)

    await db
      .prepare(
        `INSERT INTO daily_ip_visits (
           day_cst, ip, country, visit_count, auth_visit_count, guest_visit_count,
           heartbeat_count, last_user_id, last_username, usernames_json, platforms_json,
           last_tab, first_seen_at, last_seen_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?10, ?11, ?12, ?12)
         ON CONFLICT(day_cst, ip) DO UPDATE SET
           country = CASE WHEN excluded.country != '' THEN excluded.country ELSE daily_ip_visits.country END,
           visit_count = daily_ip_visits.visit_count + ?4,
           auth_visit_count = daily_ip_visits.auth_visit_count + ?5,
           guest_visit_count = daily_ip_visits.guest_visit_count + ?6,
           heartbeat_count = daily_ip_visits.heartbeat_count + 1,
           last_user_id = COALESCE(excluded.last_user_id, daily_ip_visits.last_user_id),
           last_username = CASE WHEN excluded.last_username != '' THEN excluded.last_username ELSE daily_ip_visits.last_username END,
           usernames_json = excluded.usernames_json,
           platforms_json = excluded.platforms_json,
           last_tab = excluded.last_tab,
           last_seen_at = excluded.last_seen_at`,
      )
      .bind(dayCst, cleanIp, cleanCountry, visitInc, authVisitInc, guestVisitInc, userId, username, JSON.stringify(usernamesArr), JSON.stringify(platformsArr), tab, nowIso)
      .run()

    if (cleanIp && cleanIp !== 'unknown') {
      const existingProf = await db
        .prepare(
          `SELECT ip_prefix, country, city, region, asn, as_org, last_day_cst,
                  usernames_json, device_ids_json, platforms_json, has_admin_login
           FROM ip_profiles WHERE ip = ?1 LIMIT 1`,
        )
        .bind(cleanIp)
        .first<{
          ip_prefix: string
          country: string
          city: string
          region: string
          asn: number
          as_org: string
          last_day_cst: string
          usernames_json: string
          device_ids_json: string
          platforms_json: string
          has_admin_login: number
        }>()

      const ipPrefix = computeIpPrefix(cleanIp) || existingProf?.ip_prefix || ''
      const profCountry = cleanCountry || existingProf?.country || ''
      const profCity = cleanCity || existingProf?.city || ''
      const profRegion = cleanRegion || existingProf?.region || ''
      const profAsn = cleanAsn > 0 ? cleanAsn : Number(existingProf?.asn || 0)
      const profAsOrg = cleanAsOrg || existingProf?.as_org || ''
      const profUsernames = appendUniqueLimited(parseJsonStringArray(existingProf?.usernames_json), username, 12)
      const profDevices = appendUniqueLimited(
        parseJsonStringArray(existingProf?.device_ids_json).map(normalizeDeviceIdKey),
        cleanDeviceId,
        12,
      )
      const profPlatforms = appendUniqueLimited(parseJsonStringArray(existingProf?.platforms_json), platform, 6)
      const activeDayInc = existingProf?.last_day_cst !== dayCst ? 1 : 0
      const hasAdminFlag = isAdminUser || Number(existingProf?.has_admin_login || 0) === 1 ? 1 : 0

      const classified = classifyIpIdentity(
        {
          ip: cleanIp,
          asn: profAsn,
          asOrg: profAsOrg,
          usernames: profUsernames,
          deviceIds: profDevices,
          hasAdminLogin: hasAdminFlag === 1,
          userAgent: ua,
        },
        {
          selfDeviceMap: new Map(),
          adminUsernames: isAdminUser && username ? new Set([username]) : new Set(),
        },
      )

      await db
        .prepare(
          `INSERT INTO ip_profiles (
             ip, ip_prefix, country, city, region, asn, as_org,
             total_visits, total_auth_visits, total_guest_visits, total_heartbeats,
             active_days, last_day_cst, last_user_id, last_username,
             usernames_json, device_ids_json, platforms_json,
             last_tab, last_user_agent, has_admin_login,
             auto_category, auto_reason, manual_category, manual_note,
             first_seen_at, last_seen_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, '', '', ?23, ?23, ?23)
           ON CONFLICT(ip) DO UPDATE SET
             ip_prefix = CASE WHEN excluded.ip_prefix != '' THEN excluded.ip_prefix ELSE ip_profiles.ip_prefix END,
             country = CASE WHEN excluded.country != '' THEN excluded.country ELSE ip_profiles.country END,
             city = CASE WHEN excluded.city != '' THEN excluded.city ELSE ip_profiles.city END,
             region = CASE WHEN excluded.region != '' THEN excluded.region ELSE ip_profiles.region END,
             asn = CASE WHEN excluded.asn > 0 THEN excluded.asn ELSE ip_profiles.asn END,
             as_org = CASE WHEN excluded.as_org != '' THEN excluded.as_org ELSE ip_profiles.as_org END,
             total_visits = ip_profiles.total_visits + ?8,
             total_auth_visits = ip_profiles.total_auth_visits + ?9,
             total_guest_visits = ip_profiles.total_guest_visits + ?10,
             total_heartbeats = ip_profiles.total_heartbeats + 1,
             active_days = ip_profiles.active_days + ?11,
             last_day_cst = excluded.last_day_cst,
             last_user_id = COALESCE(excluded.last_user_id, ip_profiles.last_user_id),
             last_username = CASE WHEN excluded.last_username != '' THEN excluded.last_username ELSE ip_profiles.last_username END,
             usernames_json = excluded.usernames_json,
             device_ids_json = excluded.device_ids_json,
             platforms_json = excluded.platforms_json,
             last_tab = excluded.last_tab,
             last_user_agent = CASE WHEN excluded.last_user_agent != '' THEN excluded.last_user_agent ELSE ip_profiles.last_user_agent END,
             has_admin_login = MAX(ip_profiles.has_admin_login, excluded.has_admin_login),
             auto_category = excluded.auto_category,
             auto_reason = excluded.auto_reason,
             last_seen_at = excluded.last_seen_at,
             updated_at = excluded.updated_at`,
        )
        .bind(
          cleanIp,
          ipPrefix,
          profCountry,
          profCity,
          profRegion,
          profAsn,
          profAsOrg,
          visitInc,
          authVisitInc,
          guestVisitInc,
          activeDayInc,
          dayCst,
          userId,
          username,
          JSON.stringify(profUsernames),
          JSON.stringify(profDevices),
          JSON.stringify(profPlatforms),
          tab,
          ua,
          hasAdminFlag,
          classified.auto_category,
          classified.auto_reason,
          nowIso,
        )
        .run()
    }
  }

  if (effectiveIsVisit) {
    await Promise.all([
      db
        .prepare(
          `INSERT INTO hourly_visit_stats (day_cst, hour_cst, total_visits, auth_visits, guest_visits)
           VALUES (?1, ?2, 1, ?3, ?4)
           ON CONFLICT(day_cst, hour_cst) DO UPDATE SET
             total_visits = hourly_visit_stats.total_visits + 1,
             auth_visits = hourly_visit_stats.auth_visits + excluded.auth_visits,
             guest_visits = hourly_visit_stats.guest_visits + excluded.guest_visits`,
        )
        .bind(dayCst, hourCst, isLoggedIn === 1 ? 1 : 0, isLoggedIn === 0 ? 1 : 0)
        .run(),
      db
        .prepare('INSERT OR IGNORE INTO hourly_ip_seen (day_cst, hour_cst, ip) VALUES (?1, ?2, ?3)')
        .bind(dayCst, hourCst, cleanIp)
        .run(),
    ])

    // D1 write hygiene: ONLY record channel_attribution when an external UTM or referrer is present on a real visit
    const utmSource = sanitizeAttributionToken(opts.utmSource, 36)
    const utmMedium = sanitizeAttributionToken(opts.utmMedium, 36)
    const utmCampaign = sanitizeAttributionToken(opts.utmCampaign, 48)
    const refHost = extractExternalReferrerHost(opts.referrer)
    if (utmSource || utmMedium || utmCampaign || refHost) {
      const landTab = sanitizeTab(opts.landingTab || tab)
      try {
        const curAttr = await db
          .prepare(
            `SELECT ips_json FROM channel_attribution
             WHERE day_cst = ?1 AND utm_source = ?2 AND utm_medium = ?3
               AND utm_campaign = ?4 AND referrer_host = ?5 AND landing_tab = ?6
             LIMIT 1`,
          )
          .bind(dayCst, utmSource, utmMedium, utmCampaign, refHost, landTab)
          .first<{ ips_json: string }>()
        const nextIps = appendUniqueLimited(parseJsonStringArray(curAttr?.ips_json), cleanIp, 80)
        await db
          .prepare(
            `INSERT INTO channel_attribution (
               day_cst, utm_source, utm_medium, utm_campaign, referrer_host, landing_tab,
               visits, auth_visits, guest_visits, ips_json, first_seen_at, last_seen_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?10, ?10)
             ON CONFLICT(day_cst, utm_source, utm_medium, utm_campaign, referrer_host, landing_tab) DO UPDATE SET
               visits = channel_attribution.visits + 1,
               auth_visits = channel_attribution.auth_visits + excluded.auth_visits,
               guest_visits = channel_attribution.guest_visits + excluded.guest_visits,
               ips_json = excluded.ips_json,
               last_seen_at = excluded.last_seen_at`,
          )
          .bind(
            dayCst,
            utmSource,
            utmMedium,
            utmCampaign,
            refHost,
            landTab,
            isLoggedIn === 1 ? 1 : 0,
            isLoggedIn === 0 ? 1 : 0,
            JSON.stringify(nextIps),
            nowIso,
          )
          .run()
      } catch {
        // Non-blocking if migration 0009 has not yet been applied
      }
    }
  }
}

export async function markPresenceLeave(db: D1Database, sessionKey: string): Promise<void> {
  const clean = (sessionKey || '').trim().slice(0, 96)
  if (!clean) return
  await db.prepare('DELETE FROM presence_sessions WHERE session_key = ?1').bind(clean).run()
}

export function resolveOnlineDisplay(
  settings: Record<string, unknown>,
  realCounts: RealOnlineCounts,
  nowMs = Date.now(),
): OnlineDisplayPayload {
  const enabled = settings.online_counter_enabled !== false
  const modeRaw = typeof settings.online_counter_mode === 'string' ? settings.online_counter_mode.trim() : ''
  const mode: OnlineCounterMode = modeRaw === 'simulated' ? 'simulated' : 'real'
  const scopeRaw = typeof settings.online_real_scope === 'string' ? settings.online_real_scope.trim() : ''
  const realScope: OnlineRealScope =
    scopeRaw === 'logged_in' || scopeRaw === 'guest' || scopeRaw === 'all' ? scopeRaw : 'all'
  const base = Number(settings.online_sim_base ?? 68)
  const delta = Number(settings.online_sim_delta ?? 12)
  const intervalSec = Number(settings.online_sim_interval_sec ?? 12)
  const label =
    typeof settings.online_counter_label === 'string' && settings.online_counter_label.trim()
      ? settings.online_counter_label.trim().slice(0, 16)
      : '在线'

  let count = realCounts.total
  if (mode === 'simulated') {
    count = computeSimulatedOnlineCount(base, delta, intervalSec, nowMs)
  } else if (realScope === 'logged_in') {
    count = realCounts.logged_in
  } else if (realScope === 'guest') {
    count = realCounts.guest
  }

  return {
    enabled,
    count,
    label,
    mode,
    real_scope: realScope,
    server_time_ms: nowMs,
    poll_interval_sec: PRESENCE_POLL_INTERVAL_SEC,
    sim_drift:
      mode === 'simulated'
        ? {
            base: Math.max(1, Math.round(Number.isFinite(base) ? base : 68)),
            delta: Math.max(0, Math.round(Number.isFinite(delta) ? delta : 12)),
            interval_sec: Math.max(3, Math.min(300, Math.round(Number.isFinite(intervalSec) ? intervalSec : 12))),
          }
        : null,
  }
}

interface IpProfileDbRow {
  ip: string
  ip_prefix: string
  country: string
  city: string
  region: string
  asn: number
  as_org: string
  total_visits: number
  total_auth_visits: number
  total_guest_visits: number
  total_heartbeats: number
  active_days: number
  last_day_cst: string
  last_user_id: number | null
  last_username: string
  usernames_json: string
  device_ids_json: string
  platforms_json: string
  last_tab: string
  last_user_agent: string
  has_admin_login: number
  auto_category: string
  auto_reason: string
  manual_category: string
  manual_note: string
  first_seen_at: string
  last_seen_at: string
}

interface EnrichedIpRow {
  day_cst: string
  ip: string
  ip_prefix: string
  country: string
  city: string
  region: string
  asn: number
  as_org: string
  visit_count: number
  auth_visit_count: number
  guest_visit_count: number
  heartbeat_count: number
  total_visits: number
  total_auth_visits: number
  total_guest_visits: number
  total_heartbeats: number
  today_visits: number
  period_visits: number
  active_days: number
  last_user_id: number | null
  last_username: string
  usernames: string[]
  device_ids: string[]
  device_count: number
  platforms: string[]
  last_tab: string
  first_seen_at: string
  last_seen_at: string
  is_online: boolean
  has_auth: boolean
  category: IpIdentityCategory
  auto_category: IpIdentityCategory
  auto_reason: string
  is_via_proxy: boolean
  manual_category: '' | IpIdentityCategory
  manual_note: string
  is_manual: boolean
  is_current_viewer: boolean
}

function emptyCategoryBuckets() {
  return {
    real_visitor: { visits: 0, today_visits: 0, unique_ips: 0, unique_entities: 0 },
    self: { visits: 0, today_visits: 0, unique_ips: 0, unique_entities: 0 },
    proxy_node: { visits: 0, today_visits: 0, unique_ips: 0, unique_entities: 0 },
    bot: { visits: 0, today_visits: 0, unique_ips: 0, unique_entities: 0 },
  }
}

export async function getAdminTrafficReport(
  db: D1Database,
  settings: Record<string, unknown>,
  opts: {
    range?: TrafficRange
    category?: 'all' | IpIdentityCategory
    day?: string
    filter?: string
    country?: string
    sort?: string
    q?: string
    limit?: number
    viewer?: TrafficViewerInput
    nowMs?: number
  } = {},
) {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const todayCst = shanghaiIsoFromMs(nowMs).slice(0, 10)
  const reqDay = typeof opts.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.day.trim()) ? opts.day.trim() : todayCst
  // Option A default: 'all' when neither range nor legacy day is specified
  const range: TrafficRange = opts.range
    ? opts.range
    : opts.day
      ? 'day'
      : 'all'
  const categoryFilter =
    opts.category === 'self' || opts.category === 'proxy_node' || opts.category === 'real_visitor' || opts.category === 'bot'
      ? opts.category
      : 'all'
  const filter = opts.filter === 'auth' || opts.filter === 'guest' || opts.filter === 'online' ? opts.filter : 'all'
  const sort =
    opts.sort === 'recent' || opts.sort === 'days' || opts.sort === 'period_visits' || opts.sort === 'visits'
      ? opts.sort
      : range === 'all'
        ? 'visits'
        : 'period_visits'
  const q = (opts.q || '').trim().toLowerCase()
  const limit = Math.max(1, Math.min(400, Math.round(opts.limit ?? 200)))
  const cutoff = nowMs - ONLINE_WINDOW_MS

  const periodStartDay =
    range === '7d'
      ? shanghaiIsoFromMs(nowMs - 6 * 86_400_000).slice(0, 10)
      : range === '30d'
        ? shanghaiIsoFromMs(nowMs - 29 * 86_400_000).slice(0, 10)
        : range === 'today'
          ? todayCst
          : reqDay
  const chartDay = typeof opts.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.day.trim()) ? opts.day.trim() : todayCst

  const [
    realCounts,
    activeSessionsRes,
    daysRes,
    aggRow,
    hourlyStatsRes,
    hourlyIpRes,
    todayIpRes,
    periodIpRes,
    profilesRes,
    adminUsersRes,
    selfDevices,
  ] = await Promise.all([
    getRealOnlineCounts(db, nowMs),
    db
      .prepare(
        `SELECT session_key, ip, country, user_id, username, display_name, is_logged_in, platform, current_tab, last_seen_at, last_seen_ms
         FROM presence_sessions
         WHERE last_seen_ms >= ?1
         ORDER BY last_seen_ms DESC
         LIMIT 80`,
      )
      .bind(cutoff)
      .all<{
        session_key: string
        ip: string
        country: string
        user_id: number | null
        username: string
        display_name: string
        is_logged_in: number
        platform: string
        current_tab: string
        last_seen_at: string
        last_seen_ms: number
      }>(),
    db.prepare('SELECT DISTINCT day_cst FROM daily_ip_visits ORDER BY day_cst DESC LIMIT 30').all<{ day_cst: string }>(),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(visit_count), 0) AS total_visits,
           COALESCE(SUM(auth_visit_count), 0) AS auth_visits,
           COALESCE(SUM(guest_visit_count), 0) AS guest_visits,
           COUNT(*) AS unique_ips,
           COALESCE(SUM(CASE WHEN auth_visit_count > 0 OR (usernames_json != '[]' AND usernames_json != '') THEN 1 ELSE 0 END), 0) AS auth_ips,
           COALESCE(SUM(CASE WHEN auth_visit_count = 0 AND (usernames_json = '[]' OR usernames_json = '') THEN 1 ELSE 0 END), 0) AS guest_only_ips,
           COALESCE(SUM(CASE WHEN visit_count >= 2 THEN 1 ELSE 0 END), 0) AS repeat_ips,
           COALESCE(SUM(heartbeat_count), 0) AS total_heartbeats
         FROM daily_ip_visits
         WHERE day_cst = ?1`,
      )
      .bind(chartDay)
      .first<{
        total_visits: number
        auth_visits: number
        guest_visits: number
        unique_ips: number
        auth_ips: number
        guest_only_ips: number
        repeat_ips: number
        total_heartbeats: number
      }>(),
    db
      .prepare('SELECT hour_cst, total_visits, auth_visits, guest_visits FROM hourly_visit_stats WHERE day_cst = ?1')
      .bind(chartDay)
      .all<{ hour_cst: number; total_visits: number; auth_visits: number; guest_visits: number }>(),
    db
      .prepare('SELECT hour_cst, COUNT(*) AS unique_ips FROM hourly_ip_seen WHERE day_cst = ?1 GROUP BY hour_cst')
      .bind(chartDay)
      .all<{ hour_cst: number; unique_ips: number }>(),
    db
      .prepare('SELECT ip, visit_count, auth_visit_count, guest_visit_count, heartbeat_count FROM daily_ip_visits WHERE day_cst = ?1')
      .bind(todayCst)
      .all<{ ip: string; visit_count: number; auth_visit_count: number; guest_visit_count: number; heartbeat_count: number }>(),
    range === 'all'
      ? Promise.resolve({ results: [] as Array<{ ip: string; visit_count: number; auth_visit_count: number; guest_visit_count: number; heartbeat_count: number; active_days: number }> })
      : range === '7d' || range === '30d'
        ? db
            .prepare(
              `SELECT ip,
                      SUM(visit_count) AS visit_count,
                      SUM(auth_visit_count) AS auth_visit_count,
                      SUM(guest_visit_count) AS guest_visit_count,
                      SUM(heartbeat_count) AS heartbeat_count,
                      COUNT(DISTINCT day_cst) AS active_days
               FROM daily_ip_visits
               WHERE day_cst >= ?1 AND day_cst <= ?2
               GROUP BY ip`,
            )
            .bind(periodStartDay, todayCst)
            .all<{ ip: string; visit_count: number; auth_visit_count: number; guest_visit_count: number; heartbeat_count: number; active_days: number }>()
        : db
            .prepare(
              `SELECT ip, visit_count, auth_visit_count, guest_visit_count, heartbeat_count, 1 AS active_days
               FROM daily_ip_visits WHERE day_cst = ?1`,
            )
            .bind(periodStartDay)
            .all<{ ip: string; visit_count: number; auth_visit_count: number; guest_visit_count: number; heartbeat_count: number; active_days: number }>(),
    db
      .prepare('SELECT * FROM ip_profiles ORDER BY total_visits DESC, last_seen_at DESC LIMIT 1000')
      .all<IpProfileDbRow>(),
    db
      .prepare("SELECT username FROM users WHERE role IN ('admin', 'super_admin')")
      .all<{ username: string }>(),
    getAdminSelfDevices(db),
  ])

  const display = resolveOnlineDisplay(settings, realCounts, nowMs)
  const activeSessions = activeSessionsRes.results || []
  const onlineIpSet = new Set(activeSessions.map((s) => s.ip).filter(Boolean))

  const availableDaysSet = new Set<string>([todayCst])
  for (const r of daysRes.results || []) {
    if (r.day_cst) availableDaysSet.add(r.day_cst)
  }
  const availableDays = Array.from(availableDaysSet).sort((a, b) => b.localeCompare(a))

  const statsMap = new Map<number, { total: number; auth: number; guest: number }>()
  for (const h of hourlyStatsRes.results || []) {
    statsMap.set(Number(h.hour_cst), {
      total: Number(h.total_visits ?? 0),
      auth: Number(h.auth_visits ?? 0),
      guest: Number(h.guest_visits ?? 0),
    })
  }
  const ipHourMap = new Map<number, number>()
  for (const h of hourlyIpRes.results || []) {
    ipHourMap.set(Number(h.hour_cst), Number(h.unique_ips ?? 0))
  }
  const hourly = Array.from({ length: 24 }, (_, hour) => {
    const st = statsMap.get(hour)
    return {
      hour,
      label: `${String(hour).padStart(2, '0')}:00`,
      total_visits: st?.total ?? 0,
      auth_visits: st?.auth ?? 0,
      guest_visits: st?.guest ?? 0,
      unique_ips: ipHourMap.get(hour) ?? 0,
    }
  })

  let peakHour: { hour: number; label: string; total_visits: number } | null = null
  for (const h of hourly) {
    if (h.total_visits > 0 && (!peakHour || h.total_visits > peakHour.total_visits)) {
      peakHour = { hour: h.hour, label: h.label, total_visits: h.total_visits }
    }
  }

  const todayMap = new Map<string, { visits: number; auth: number; guest: number; hb: number }>()
  for (const t of todayIpRes.results || []) {
    todayMap.set(t.ip, {
      visits: Number(t.visit_count ?? 0),
      auth: Number(t.auth_visit_count ?? 0),
      guest: Number(t.guest_visit_count ?? 0),
      hb: Number(t.heartbeat_count ?? 0),
    })
  }

  const periodMap = new Map<string, { visits: number; auth: number; guest: number; hb: number; days: number }>()
  for (const p of periodIpRes.results || []) {
    periodMap.set(p.ip, {
      visits: Number(p.visit_count ?? 0),
      auth: Number(p.auth_visit_count ?? 0),
      guest: Number(p.guest_visit_count ?? 0),
      hb: Number(p.heartbeat_count ?? 0),
      days: Number(p.active_days ?? 1),
    })
  }

  const adminUsernames = new Set((adminUsersRes.results || []).map((u) => u.username).filter(Boolean))
  const selfDeviceMap = new Map<string, AdminSelfDevice>()
  for (const sd of selfDevices) {
    selfDeviceMap.set(normalizeDeviceIdKey(sd.device_id), sd)
  }

  const rawProfiles = profilesRes.results || []
  // Collect residential/non-cloud IPv6 /64 prefixes belonging to admins or claimed self devices
  const adminSelfV6Prefixes = new Map<string, string>()
  for (const p of rawProfiles) {
    const pref = p.ip_prefix || computeIpPrefix(p.ip)
    if (!pref.endsWith('::/64')) continue
    const asnNum = Number(p.asn ?? 0)
    const orgStr = p.as_org || ''
    if (isProxyOrDatacenterNetwork(asnNum, orgStr).matched || isKnownCloudIpPrefix(p.ip).matched) continue
    const uList = parseJsonStringArray(p.usernames_json)
    const dList = parseJsonStringArray(p.device_ids_json).map(normalizeDeviceIdKey).filter(Boolean)
    const adminName = uList.find((u) => adminUsernames.has(u))
    const selfDev = dList.map((d) => selfDeviceMap.get(d)).find(Boolean)
    const isAdminOrSelf =
      Number(p.has_admin_login ?? 0) === 1 ||
      Boolean(adminName) ||
      Boolean(selfDev) ||
      String(p.manual_category || '').trim().toLowerCase() === 'self'
    if (isAdminOrSelf && !adminSelfV6Prefixes.has(pref)) {
      const ownerLabel = adminName ? `@${adminName}` : selfDev ? `设备「${selfDev.label}」` : '管理员账号'
      adminSelfV6Prefixes.set(pref, ownerLabel)
    }
  }

  // Detect devices hopping across >= 3 countries or >= 4 distinct prefixes
  const devCountries = new Map<string, Set<string>>()
  const devPrefixes = new Map<string, Set<string>>()
  for (const p of rawProfiles) {
    const devs = parseJsonStringArray(p.device_ids_json).map(normalizeDeviceIdKey).filter(Boolean)
    const pref = p.ip_prefix || computeIpPrefix(p.ip) || p.ip
    const cc = normalizeCountryCode(p.country)
    for (const d of devs) {
      if (cc) {
        const s = devCountries.get(d) || new Set<string>()
        s.add(cc)
        devCountries.set(d, s)
      }
      if (pref) {
        const s = devPrefixes.get(d) || new Set<string>()
        s.add(pref)
        devPrefixes.set(d, s)
      }
    }
  }
  const multiHopDevices = new Set<string>()
  for (const [d, cs] of devCountries.entries()) {
    if (cs.size >= 3) multiHopDevices.add(d)
  }
  for (const [d, ps] of devPrefixes.entries()) {
    if (ps.size >= 4) multiHopDevices.add(d)
  }

  const viewerIp = String(opts.viewer?.ip || '').trim()
  const viewerDevId = normalizeDeviceIdKey(opts.viewer?.deviceId)
  const viewerInfo = opts.viewer
    ? {
        ip: viewerIp,
        country: normalizeCountryCode(opts.viewer.country),
        city: String(opts.viewer.city || '').trim(),
        asn: Number(opts.viewer.asn || 0),
        as_org: String(opts.viewer.asOrg || '').trim(),
        device_id: viewerDevId,
        is_claimed: Boolean(viewerDevId && selfDeviceMap.has(viewerDevId)),
      }
    : undefined

  const enrichedAll: EnrichedIpRow[] = rawProfiles.map((p) => {
    const usernames = parseJsonStringArray(p.usernames_json)
    const deviceIds = parseJsonStringArray(p.device_ids_json).map(normalizeDeviceIdKey).filter(Boolean)
    const platforms = parseJsonStringArray(p.platforms_json)
    const ipPrefix = p.ip_prefix || computeIpPrefix(p.ip)
    const cls = classifyIpIdentity(
      {
        ip: p.ip,
        asn: Number(p.asn ?? 0),
        asOrg: p.as_org || '',
        usernames,
        deviceIds,
        hasAdminLogin: Number(p.has_admin_login ?? 0) === 1,
        userAgent: p.last_user_agent || '',
        manualCategory: p.manual_category || '',
      },
      { selfDeviceMap, adminUsernames, multiHopDevices, adminSelfV6Prefixes },
    )
    const todayHit = todayMap.get(p.ip)
    const periodHit = range === 'all' ? null : periodMap.get(p.ip)
    const totalVisits = Number(p.total_visits ?? 0)
    const totalAuthVisits = Number(p.total_auth_visits ?? 0)
    const totalGuestVisits = Number(p.total_guest_visits ?? 0)
    const totalHeartbeats = Number(p.total_heartbeats ?? 0)
    const periodVisits = range === 'all' ? totalVisits : (periodHit?.visits ?? 0)
    const visitCount = range === 'all' ? totalVisits : (periodHit?.visits ?? 0)
    const authVisitCount = range === 'all' ? totalAuthVisits : (periodHit?.auth ?? 0)
    const guestVisitCount = range === 'all' ? totalGuestVisits : (periodHit?.guest ?? 0)
    const heartbeatCount = range === 'all' ? totalHeartbeats : (periodHit?.hb ?? 0)
    const isAuth = totalAuthVisits > 0 || usernames.length > 0

    return {
      day_cst: range === 'all' ? (p.last_day_cst || todayCst) : chartDay,
      ip: p.ip,
      ip_prefix: ipPrefix,
      country: p.country || '',
      city: p.city || '',
      region: p.region || '',
      asn: Number(p.asn ?? 0),
      as_org: p.as_org || '',
      visit_count: visitCount,
      auth_visit_count: authVisitCount,
      guest_visit_count: guestVisitCount,
      heartbeat_count: heartbeatCount,
      total_visits: totalVisits,
      total_auth_visits: totalAuthVisits,
      total_guest_visits: totalGuestVisits,
      total_heartbeats: totalHeartbeats,
      today_visits: todayHit?.visits ?? 0,
      period_visits: periodVisits,
      active_days: Number(p.active_days ?? 1),
      last_user_id: p.last_user_id ?? null,
      last_username: p.last_username || '',
      usernames,
      device_ids: deviceIds,
      device_count: deviceIds.length,
      platforms,
      last_tab: p.last_tab || 'today',
      first_seen_at: p.first_seen_at,
      last_seen_at: p.last_seen_at,
      is_online: onlineIpSet.has(p.ip),
      has_auth: isAuth,
      category: cls.category,
      auto_category: cls.auto_category,
      auto_reason: cls.auto_reason,
      is_via_proxy: cls.is_via_proxy,
      manual_category: cls.manual_category,
      manual_note: p.manual_note || '',
      is_manual: cls.is_manual,
      is_current_viewer: Boolean(
        (viewerIp && p.ip === viewerIp) || (viewerDevId && deviceIds.includes(viewerDevId)),
      ),
    }
  })

  // Union-find to collapse rotating IPv6 /64 subnets, shared device_ids, and admin self IPs into natural human entities
  const n = enrichedAll.length
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]
      x = parent[x]
    }
    return x
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const firstSelfIdx = enrichedAll.findIndex((r) => r.category === 'self')
  const deviceOwner = new Map<string, number>()
  const v6Owner = new Map<string, number>()
  for (let i = 0; i < n; i += 1) {
    const r = enrichedAll[i]
    if (r.category === 'self' && firstSelfIdx >= 0) {
      union(i, firstSelfIdx)
      continue
    }
    for (const d of r.device_ids) {
      if (deviceOwner.has(d)) union(i, deviceOwner.get(d)!)
      else deviceOwner.set(d, i)
    }
    if (r.ip_prefix.endsWith('::/64') && r.category !== 'proxy_node' && r.category !== 'bot') {
      if (v6Owner.has(r.ip_prefix)) union(i, v6Owner.get(r.ip_prefix)!)
      else v6Owner.set(r.ip_prefix, i)
    }
  }

  const groupMembers = new Map<number, EnrichedIpRow[]>()
  for (let i = 0; i < n; i += 1) {
    const root = find(i)
    const arr = groupMembers.get(root) || []
    arr.push(enrichedAll[i])
    groupMembers.set(root, arr)
  }

  const categoryPriority: Record<IpIdentityCategory, number> = {
    self: 4,
    real_visitor: 3,
    proxy_node: 2,
    bot: 1,
  }

  const allGroupedEntities = Array.from(groupMembers.values()).map((members) => {
    const primary = [...members].sort((a, b) => b.total_visits - a.total_visits || b.last_seen_at.localeCompare(a.last_seen_at))[0]
    const cat = members.reduce<IpIdentityCategory>(
      (best, m) => (categoryPriority[m.category] > categoryPriority[best] ? m.category : best),
      primary.category,
    )
    const countries = Array.from(new Set(members.map((m) => normalizeCountryCode(m.country)).filter(Boolean)))
    const asOrgs = Array.from(new Set(members.map((m) => m.as_org).filter(Boolean)))
    const usernames = Array.from(new Set(members.flatMap((m) => m.usernames).filter(Boolean)))
    const platforms = Array.from(new Set(members.flatMap((m) => m.platforms).filter(Boolean)))
    const ips = members.map((m) => m.ip)
    const periodIps = range === 'all' ? ips : members.filter((m) => m.period_visits > 0).map((m) => m.ip)
    const hasSharedV6 = members.length > 1 && members.every((m) => m.ip_prefix === primary.ip_prefix) && primary.ip_prefix.endsWith('::/64')
    const hasSharedDev = members.length > 1 && !hasSharedV6 && primary.device_ids.length > 0
    const entityType: 'self' | 'device' | 'ipv6_subnet' | 'ip' =
      cat === 'self'
        ? 'self'
        : hasSharedV6
          ? 'ipv6_subnet'
          : hasSharedDev
            ? 'device'
            : 'ip'
    const label =
      cat === 'self'
        ? (usernames[0] ? `站长本人 (@${usernames[0]})` : '站长本人')
        : hasSharedV6
          ? primary.ip_prefix
          : members.length > 1
            ? (usernames[0] ? `@${usernames[0]} · ${members.length} IP` : `${primary.ip} (+${members.length - 1})`)
            : primary.ip
    const firstSeen = members.reduce((min, m) => (m.first_seen_at < min ? m.first_seen_at : min), primary.first_seen_at)
    const lastSeen = members.reduce((max, m) => (m.last_seen_at > max ? m.last_seen_at : max), primary.last_seen_at)
    const totalVisitsSum = members.reduce((s, m) => s + m.total_visits, 0)
    const todayVisitsSum = members.reduce((s, m) => s + m.today_visits, 0)
    const periodVisitsSum = members.reduce((s, m) => s + m.period_visits, 0)
    const activeDaysMax = Math.max(...members.map((m) => m.active_days))

    return {
      entity_key: `${entityType}:${primary.ip}`,
      entity_type: entityType,
      label,
      ips,
      ip_count: members.length,
      period_ips: periodIps,
      period_ip_count: periodIps.length,
      countries,
      as_orgs: asOrgs,
      usernames,
      platforms,
      total_visits: totalVisitsSum,
      today_visits: todayVisitsSum,
      period_visits: periodVisitsSum,
      active_days: activeDaysMax,
      category: cat,
      is_via_proxy: members.some((m) => m.is_via_proxy),
      auto_reason: primary.auto_reason,
      manual_note: members.find((m) => m.manual_note)?.manual_note || '',
      is_online: members.some((m) => m.is_online),
      is_current_viewer: members.some((m) => m.is_current_viewer),
      first_seen_at: firstSeen,
      last_seen_at: lastSeen,
    }
  })

  // Compute all-time and period category summaries
  const allByCat = emptyCategoryBuckets()
  const periodByCat = emptyCategoryBuckets()
  let allTotalVisits = 0
  let allTodayVisits = 0
  let activeDaysMax = 0
  let periodTotalVisits = 0

  for (const r of enrichedAll) {
    allTotalVisits += r.total_visits
    allTodayVisits += r.today_visits
    periodTotalVisits += r.period_visits
    if (r.active_days > activeDaysMax) activeDaysMax = r.active_days
    const b = allByCat[r.category]
    b.visits += r.total_visits
    b.today_visits += r.today_visits
    b.unique_ips += 1
    if (range === 'all' || r.period_visits > 0) {
      const pb = periodByCat[r.category]
      pb.visits += r.period_visits
      pb.today_visits += r.today_visits
      pb.unique_ips += 1
    }
  }
  for (const ent of allGroupedEntities) {
    allByCat[ent.category].unique_entities += 1
    if (range === 'all' || ent.period_visits > 0) {
      periodByCat[ent.category].unique_entities += 1
    }
  }

  // Scope rows for current range (non-'all' ranges only show IPs with visits in that window)
  const scopedRows = range === 'all' ? enrichedAll : enrichedAll.filter((r) => r.period_visits > 0)
  const periodUniqueEntities = allGroupedEntities.filter((ent) => range === 'all' || ent.period_visits > 0).length
  const unverifiedAsnRealIps = scopedRows.filter((r) => r.category === 'real_visitor' && (!r.asn || r.asn <= 0) && !r.as_org).length

  const countrySourceRows = categoryFilter === 'all' ? scopedRows : scopedRows.filter((r) => r.category === categoryFilter)
  const countryStatsMap = new Map<string, { country: string; unique_ips: number; total_visits: number; online_ips: number }>()
  for (const row of countrySourceRows) {
    const cc = normalizeCountryCode(row.country) || 'UNKNOWN'
    const cur = countryStatsMap.get(cc) || { country: cc, unique_ips: 0, total_visits: 0, online_ips: 0 }
    cur.unique_ips += 1
    cur.total_visits += range === 'all' ? row.total_visits : row.period_visits
    if (row.is_online) cur.online_ips += 1
    countryStatsMap.set(cc, cur)
  }
  const countryStats = Array.from(countryStatsMap.values()).sort(
    (a, b) => b.total_visits - a.total_visits || b.unique_ips - a.unique_ips || a.country.localeCompare(b.country),
  )

  const countryFilter = (opts.country || '').trim().toUpperCase()
  const matchRow = (row: EnrichedIpRow) => {
    if (categoryFilter !== 'all' && row.category !== categoryFilter) return false
    if (filter === 'auth' && !row.has_auth) return false
    if (filter === 'guest' && row.has_auth) return false
    if (filter === 'online' && !row.is_online) return false
    if (countryFilter && countryFilter !== 'ALL') {
      const rowCc = normalizeCountryCode(row.country) || 'UNKNOWN'
      if (rowCc !== countryFilter) return false
    }
    if (q) {
      const hay = `${row.ip} ${row.ip_prefix} ${row.country} ${row.city} ${row.as_org} ${row.asn ? `as${row.asn}` : ''} ${row.last_username} ${row.usernames.join(' ')} ${row.manual_note} ${row.auto_reason} ${row.last_tab}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  }

  const filtered = scopedRows.filter(matchRow).sort((a, b) => {
    if (sort === 'recent') return b.last_seen_at.localeCompare(a.last_seen_at) || b.total_visits - a.total_visits
    if (sort === 'days') return b.active_days - a.active_days || b.total_visits - a.total_visits
    if (sort === 'period_visits') return b.period_visits - a.period_visits || b.total_visits - a.total_visits || b.last_seen_at.localeCompare(a.last_seen_at)
    return b.total_visits - a.total_visits || b.last_seen_at.localeCompare(a.last_seen_at)
  })

  const filteredEntities = allGroupedEntities
    .filter((ent) => {
      if (range !== 'all' && ent.period_visits <= 0) return false
      if (categoryFilter !== 'all' && ent.category !== categoryFilter) return false
      if (filter === 'auth' && ent.usernames.length === 0) return false
      if (filter === 'guest' && ent.usernames.length > 0) return false
      if (filter === 'online' && !ent.is_online) return false
      if (countryFilter && countryFilter !== 'ALL') {
        if (!ent.countries.includes(countryFilter)) return false
      }
      if (q) {
        const hay = `${ent.label} ${ent.ips.join(' ')} ${ent.countries.join(' ')} ${ent.as_orgs.join(' ')} ${ent.usernames.join(' ')} ${ent.manual_note} ${ent.auto_reason}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    .sort((a, b) => {
      if (sort === 'recent') return b.last_seen_at.localeCompare(a.last_seen_at) || b.total_visits - a.total_visits
      if (sort === 'days') return b.active_days - a.active_days || b.total_visits - a.total_visits
      if (sort === 'period_visits') return b.period_visits - a.period_visits || b.total_visits - a.total_visits
      return b.total_visits - a.total_visits || b.last_seen_at.localeCompare(a.last_seen_at)
    })

  const totalVisits = Number(aggRow?.total_visits ?? 0)
  const uniqueIps = Number(aggRow?.unique_ips ?? 0)

  return {
    range,
    day: chartDay,
    today_cst: todayCst,
    available_days: availableDays,
    viewer: viewerInfo,
    self_devices: selfDevices,
    online: {
      real_total: realCounts.total,
      real_logged_in: realCounts.logged_in,
      real_guest: realCounts.guest,
      display_count: display.count,
      enabled: display.enabled,
      mode: display.mode,
      real_scope: display.real_scope,
      label: display.label,
      sim_base: Number(settings.online_sim_base ?? 68),
      sim_delta: Number(settings.online_sim_delta ?? 12),
      sim_interval_sec: Number(settings.online_sim_interval_sec ?? 12),
      window_sec: Math.round(ONLINE_WINDOW_MS / 1000),
    },
    summary: {
      total_visits: totalVisits,
      auth_visits: Number(aggRow?.auth_visits ?? 0),
      guest_visits: Number(aggRow?.guest_visits ?? 0),
      unique_ips: uniqueIps,
      auth_ips: Number(aggRow?.auth_ips ?? 0),
      guest_only_ips: Number(aggRow?.guest_only_ips ?? 0),
      repeat_ips: Number(aggRow?.repeat_ips ?? 0),
      total_heartbeats: Number(aggRow?.total_heartbeats ?? 0),
      avg_visits_per_ip: uniqueIps > 0 ? Number((totalVisits / uniqueIps).toFixed(2)) : 0,
      peak_hour: peakHour,
    },
    all_time_summary: {
      total_visits: allTotalVisits,
      today_visits: allTodayVisits,
      unique_ips: enrichedAll.length,
      unique_entities: allGroupedEntities.length,
      active_days_max: activeDaysMax,
      by_category: allByCat,
      period_total_visits: periodTotalVisits,
      period_unique_ips: scopedRows.length,
      period_unique_entities: periodUniqueEntities,
      unverified_asn_real_ips: unverifiedAsnRealIps,
      period_by_category: periodByCat,
    },
    hourly,
    country_stats: countryStats,
    channel_stats: await getChannelStatsForRange(db, range, periodStartDay, todayCst),
    ip_rows: filtered.slice(0, limit),
    grouped_entities: filteredEntities.slice(0, limit),
    filtered_total: filtered.length,
    filtered_entities_total: filteredEntities.length,
    active_sessions: activeSessions.map((s) => ({
      session_key: s.session_key,
      ip: s.ip,
      country: s.country || '',
      user_id: s.user_id ?? null,
      username: s.username || '',
      display_name: s.display_name || '',
      is_logged_in: Boolean(s.is_logged_in),
      platform: s.platform || 'desktop',
      current_tab: s.current_tab || 'today',
      last_seen_at: s.last_seen_at,
    })),
    server_time_ms: nowMs,
  }
}

export interface ChannelAttributionSummary {
  total_attributed_visits: number
  by_source: Array<{
    utm_source: string
    utm_medium: string
    utm_campaign: string
    referrer_host: string
    landing_tab: string
    visits: number
    unique_ips: number
    auth_visits: number
    guest_visits: number
    last_seen_at: string
  }>
  by_agent: Array<{
    agent: string
    visits: number
    unique_ips: number
  }>
}

async function getChannelStatsForRange(
  db: D1Database,
  range: TrafficRange,
  periodStartDay: string,
  todayCst: string,
): Promise<ChannelAttributionSummary> {
  try {
    const query =
      range === 'all'
        ? db.prepare('SELECT * FROM channel_attribution ORDER BY last_seen_at DESC LIMIT 400')
        : range === '7d' || range === '30d'
          ? db
              .prepare('SELECT * FROM channel_attribution WHERE day_cst >= ?1 AND day_cst <= ?2 ORDER BY last_seen_at DESC LIMIT 400')
              .bind(periodStartDay, todayCst)
          : db
              .prepare('SELECT * FROM channel_attribution WHERE day_cst = ?1 ORDER BY last_seen_at DESC LIMIT 400')
              .bind(periodStartDay)
    const res = await query.all<{
      utm_source: string
      utm_medium: string
      utm_campaign: string
      referrer_host: string
      landing_tab: string
      visits: number
      auth_visits: number
      guest_visits: number
      ips_json: string
      last_seen_at: string
    }>()
    const rows = res.results || []
    const bucketMap = new Map<
      string,
      {
        utm_source: string
        utm_medium: string
        utm_campaign: string
        referrer_host: string
        landing_tab: string
        visits: number
        ipSet: Set<string>
        auth_visits: number
        guest_visits: number
        last_seen_at: string
      }
    >()
    const agentMap = new Map<string, { visits: number; ipSet: Set<string> }>()
    let totalAttributed = 0
    for (const r of rows) {
      const visits = Number(r.visits ?? 0)
      totalAttributed += visits
      const key = `${r.utm_source}|${r.utm_medium}|${r.utm_campaign}|${r.referrer_host}|${r.landing_tab}`
      const ips = parseJsonStringArray(r.ips_json)
      const cur = bucketMap.get(key) || {
        utm_source: r.utm_source || '',
        utm_medium: r.utm_medium || '',
        utm_campaign: r.utm_campaign || '',
        referrer_host: r.referrer_host || '',
        landing_tab: r.landing_tab || 'today',
        visits: 0,
        ipSet: new Set<string>(),
        auth_visits: 0,
        guest_visits: 0,
        last_seen_at: r.last_seen_at || '',
      }
      cur.visits += visits
      cur.auth_visits += Number(r.auth_visits ?? 0)
      cur.guest_visits += Number(r.guest_visits ?? 0)
      if ((r.last_seen_at || '') > cur.last_seen_at) cur.last_seen_at = r.last_seen_at
      for (const ip of ips) cur.ipSet.add(ip)
      bucketMap.set(key, cur)

      const agentKey = r.utm_medium || (r.referrer_host ? 'referral' : 'direct_utm')
      const ag = agentMap.get(agentKey) || { visits: 0, ipSet: new Set<string>() }
      ag.visits += visits
      for (const ip of ips) ag.ipSet.add(ip)
      agentMap.set(agentKey, ag)
    }
    const bySource = Array.from(bucketMap.values())
      .map((x) => ({
        utm_source: x.utm_source,
        utm_medium: x.utm_medium,
        utm_campaign: x.utm_campaign,
        referrer_host: x.referrer_host,
        landing_tab: x.landing_tab,
        visits: x.visits,
        unique_ips: x.ipSet.size,
        auth_visits: x.auth_visits,
        guest_visits: x.guest_visits,
        last_seen_at: x.last_seen_at,
      }))
      .sort((a, b) => b.visits - a.visits || b.last_seen_at.localeCompare(a.last_seen_at))
      .slice(0, 60)

    const byAgent = Array.from(agentMap.entries())
      .map(([agent, v]) => ({ agent, visits: v.visits, unique_ips: v.ipSet.size }))
      .sort((a, b) => b.visits - a.visits)

    return {
      total_attributed_visits: totalAttributed,
      by_source: bySource,
      by_agent: byAgent,
    }
  } catch {
    return { total_attributed_visits: 0, by_source: [], by_agent: [] }
  }
}

export async function cleanupOldPresenceAndTraffic(db: D1Database, nowMs = Date.now()): Promise<void> {
  const staleSessionCutoffMs = nowMs - 86_400_000
  const cutoffDay = shanghaiIsoFromMs(nowMs - 45 * 86_400_000).slice(0, 10)
  await Promise.all([
    db.prepare('DELETE FROM presence_sessions WHERE last_seen_ms < ?1').bind(staleSessionCutoffMs).run(),
    db.prepare('DELETE FROM daily_ip_visits WHERE day_cst < ?1').bind(cutoffDay).run(),
    db.prepare('DELETE FROM hourly_visit_stats WHERE day_cst < ?1').bind(cutoffDay).run(),
    db.prepare('DELETE FROM hourly_ip_seen WHERE day_cst < ?1').bind(cutoffDay).run(),
  ])
}
