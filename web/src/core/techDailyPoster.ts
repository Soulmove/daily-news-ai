export type TechDailyPosterMode = 'share' | 'xhs_clean'
export type TechDailyPosterTheme = 'dark' | 'light'

export interface TechDailyPosterItem {
  id: string
  hhmm: string
  headline: string
  region: 'china' | 'global'
  entity: string
  domainLabel: string
  importance: string
  breakthrough?: string
  sourceCount: number
}

export interface TechDailyPosterPayload {
  kind: 'tech_daily'
  lang: 'zh' | 'en'
  tzCode: 'CST' | 'PT'
  tzLabel: string
  windowLabel: string
  regionLabel: string
  summaryHeadline: string
  totalCount: number
  items: TechDailyPosterItem[]
  shareUrl: string
  defaultMode?: TechDailyPosterMode
}

export interface TechHeadlineToken {
  text: string
  highlighted: boolean
}

const URL_OR_DOMAIN_RE =
  /(?:https?:\/\/|\bwww\.|\bmirrorinfo\.xyz\b|\b[a-z0-9-]+\.(?:xyz|com|org|net|io|cn)\b)/i

export function splitTechHeadlineTokens(raw: string): TechHeadlineToken[] {
  const input = String(raw || '')
  const parts: TechHeadlineToken[] = []
  const re = /(「[^」]+」)/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ text: input.slice(lastIdx, match.index), highlighted: false })
    }
    parts.push({ text: match[1], highlighted: true })
    lastIdx = match.index + match[1].length
  }
  if (lastIdx < input.length) {
    parts.push({ text: input.slice(lastIdx), highlighted: false })
  }
  return parts.length > 0 ? parts : [{ text: input, highlighted: false }]
}

export function selectTechPosterItems(
  items: TechDailyPosterItem[],
  maxItems = 10,
): { visible: TechDailyPosterItem[]; omittedCount: number } {
  const limit = Math.max(1, Math.floor(maxItems))
  const list = Array.isArray(items) ? items : []
  if (list.length <= limit) {
    return { visible: list.slice(), omittedCount: 0 }
  }
  return {
    visible: list.slice(0, limit),
    omittedCount: list.length - limit,
  }
}

export function computeTechPosterCanvasHeight(
  itemCount: number,
  showBreakthroughLines: boolean,
  mode: TechDailyPosterMode,
  omittedCount = 0,
): number {
  const safeCount = Math.max(1, Math.floor(itemCount))
  const rowHeight = showBreakthroughLines ? 114 : 94
  const headerHeight = 236
  const omittedBannerHeight = omittedCount > 0 ? 44 : 0
  const footerHeight = mode === 'xhs_clean' ? 124 : 182
  const rawHeight = headerHeight + safeCount * rowHeight + omittedBannerHeight + footerHeight
  return Math.max(880, Math.min(1520, rawHeight))
}

export function assertZeroUrlInText(text: string): boolean {
  return !URL_OR_DOMAIN_RE.test(String(text || ''))
}

function stripUrlsForCleanMode(text: string): string {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/\bmirrorinfo\.xyz\b/gi, '')
    .replace(/\b[a-z0-9-]+\.(?:xyz|com|org|net|io|cn)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function buildTechDailyShareCopy(
  payload: TechDailyPosterPayload,
  mode: TechDailyPosterMode,
): string {
  const { visible } = selectTechPosterItems(payload.items, 8)
  const isEn = payload.lang === 'en'

  if (mode === 'xhs_clean') {
    const lines = visible.map((it) => `- ${it.hhmm} ${stripUrlsForCleanMode(it.headline)}`)
    if (isEn) {
      return [
        "Today's real tech breakthroughs in one scan (deduped, zero fluff):",
        '',
        ...lines,
        '',
        'Full 24h timeline and primary sources on MirrorBrief.',
      ].join('\n')
    }
    return [
      '今天科技圈真正有含金量的进展压成了一屏（已自动去重，剔除水文和情绪）：',
      '',
      ...lines,
      '',
      '完整 24h 时间线和官方一手原文，主页搜「镜信」就能看。',
    ].join('\n')
  }

  const lines = visible.map((it) => `- ${it.hhmm} ${String(it.headline || '').trim()}`)
  if (isEn) {
    return [
      "Skipped the recycled takes — here are today's real tech breakthroughs in one scan via MirrorBrief (mirrorinfo.xyz):",
      '',
      ...lines,
      '',
      'Full 24h deduped timeline & primary sources (free, no login):',
      payload.shareUrl,
    ].join('\n')
  }
  return [
    '受够了到处翻二手转载，顺手用「镜信」把今天科技圈真正有含金量的突破压成了一张图：',
    '',
    ...lines,
    '',
    '完整 24h 时间线 + 官方原文直链（零广告免登录）：',
    payload.shareUrl,
  ].join('\n')
}
