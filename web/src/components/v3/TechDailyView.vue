<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import {
  ArrowDownUp,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Pin,
  Share2,
  Sparkles,
  Zap,
} from 'lucide-vue-next'
import EmailSubscribeStrip from '../EmailSubscribeStrip.vue'
import LoadingSkeleton from '../LoadingSkeleton.vue'
import { appLang, pickBiText, t } from '../../core/i18n'
import { normalizeExternalUrl } from '../../core/legacyAdapter'
import type { TechDailyPosterPayload } from '../../core/techDailyPoster'
import {
  detectedVisitorCountry,
  explicitTechTz,
  formatInTechTz,
  setTechPulseTz,
  techPulseTz,
  type TechPulseTz,
} from '../../core/time'
import type { TechDailyDoc, TechDailyItem } from '../../core/types'

const props = defineProps<{
  doc: TechDailyDoc | null
  searchQuery?: string
  nowMs?: number
  loading?: boolean
}>()

const emit = defineEmits<{
  (e: 'jump-event-id', eventId: string): void
  (e: 'open-poster', payload: TechDailyPosterPayload): void
}>()

type WindowPreset = '24h' | 'today' | 'yesterday' | '3d' | '7d'
type RegionPreset = 'all' | 'china' | 'global'
type DomainPreset = 'all' | 'ai_model' | 'agent_oss' | 'aerospace_robotics' | 'chips_hw'

const windowPreset = ref<WindowPreset>('24h')
const regionPreset = ref<RegionPreset>('all')
const domainPreset = ref<DomainPreset>('all')
const chronologicalAsc = ref(false)
const hoveredId = ref<string | null>(null)
const pinnedIds = ref<Set<string>>(new Set())
const copied = ref(false)

let hoverTimer: ReturnType<typeof setTimeout> | null = null
let leaveTimer: ReturnType<typeof setTimeout> | null = null

onUnmounted(() => {
  if (hoverTimer) clearTimeout(hoverTimer)
  if (leaveTimer) clearTimeout(leaveTimer)
})

const effectiveNowMs = computed(() => props.nowMs ?? Date.now())
const isAutoTz = computed(() => !explicitTechTz.value && Boolean(detectedVisitorCountry.value))

const CHINA_ENTITY_SET = new Set([
  'DeepSeek', 'Qwen', 'Alibaba', 'Ant', 'Inverse Matrix', 'Zhipu', 'Kimi',
  'Moonshot', 'MiniMax', 'ByteDance', 'Tencent', 'Baidu', 'Huawei',
  'Unitree', 'Accelerated Evolution', 'Booster Robotics', 'Xiaomi', 'DJI',
  'SenseTime', 'Cambricon', 'SMIC', 'TSMC', 'MediaTek', 'Foxconn', 'ASUS',
  'LandSpace', 'StepFun', '01.AI', 'Biwin', 'Linkly', 'MetaX',
  'Moore Threads', 'Biren', 'Muyuan',
])
const CHINA_TEXT_RE = /中国|国产|台湾|台北|新竹|高雄|香港|澳门|台积电|联发科|鸿海|富士康|华硕|华为|昇腾|阿里|通义|千问|字节|豆包|腾讯|混元|百度|文心|智谱|月之暗面|宇树|智元|加速进化|小米|大疆|寒武纪|中芯|蓝箭|逆矩阵|蚂蚁|佰维|沐曦|牧原|中科院|清华|北大|复旦|浙大|深度求索|北京|上海|深圳|杭州|广州|成都|苏州|南京|武汉|合肥|无锡|西安|重庆|天津|\b(?:tsmc|mediatek|foxconn|asus|physissilicon|biwin|linkly)\b/i

function resolveItemRegion(item: TechDailyItem): 'china' | 'global' {
  if (item.region === 'china') return 'china'
  if (CHINA_ENTITY_SET.has(item.entity)) return 'china'
  if (CHINA_TEXT_RE.test(`${item.headline_zh} ${item.detail_zh}`)) return 'china'
  if (item.region === 'global') return 'global'
  return 'global'
}

function onSelectTz(tz: TechPulseTz) {
  setTechPulseTz(tz)
}

function getTimeMeta(iso: string) {
  return formatInTechTz(iso, techPulseTz.value, effectiveNowMs.value)
}

function getAltTzLabel(iso: string): string {
  const otherTz: TechPulseTz = techPulseTz.value === 'Asia/Shanghai' ? 'America/Los_Angeles' : 'Asia/Shanghai'
  const meta = formatInTechTz(iso, otherTz, effectiveNowMs.value)
  return appLang.value === 'en' ? meta.fullLabelEn : meta.fullLabelZh
}

const todayKeyInTz = computed(() => formatInTechTz(new Date(effectiveNowMs.value).toISOString(), techPulseTz.value, effectiveNowMs.value).dateKey)
const yesterdayKeyInTz = computed(() => formatInTechTz(new Date(effectiveNowMs.value - 86_400_000).toISOString(), techPulseTz.value, effectiveNowMs.value).dateKey)

function matchesDomain(item: TechDailyItem, filter: DomainPreset): boolean {
  if (filter === 'all') return true
  if (filter === 'aerospace_robotics') return item.domain === 'aerospace' || item.domain === 'robotics'
  if (filter === 'chips_hw') return item.domain === 'chips_hw' || item.domain === 'science'
  return item.domain === filter
}

function matchesWindowAndSearch(it: TechDailyItem): boolean {
  if (!matchesDomain(it, domainPreset.value)) return false
  const nowMs = effectiveNowMs.value
  const q = (props.searchQuery || '').trim().toLowerCase()
  const tm = Date.parse(it.occurred_at)
  const meta = getTimeMeta(it.occurred_at)
  if (windowPreset.value === '24h') {
    if (!Number.isNaN(tm) && nowMs - tm > 28 * 3600_000) return false
  } else if (windowPreset.value === 'today') {
    if (meta.dateKey !== todayKeyInTz.value) return false
  } else if (windowPreset.value === 'yesterday') {
    if (meta.dateKey !== yesterdayKeyInTz.value) return false
  } else if (windowPreset.value === '3d') {
    if (!Number.isNaN(tm) && nowMs - tm > 3.5 * 86_400_000) return false
  } else if (windowPreset.value === '7d') {
    if (!Number.isNaN(tm) && nowMs - tm > 7.5 * 86_400_000) return false
  }
  if (q) {
    const hay = `${it.headline_zh} ${it.headline_en || ''} ${it.entity} ${it.highlight_token || ''} ${it.detail_zh} ${it.detail_en || ''}`.toLowerCase()
    if (!hay.includes(q)) return false
  }
  return true
}

const windowScopedItems = computed<TechDailyItem[]>(() => (props.doc?.items || []).filter(matchesWindowAndSearch))

const regionCounts = computed(() => {
  let china = 0
  let global = 0
  for (const it of windowScopedItems.value) {
    if (resolveItemRegion(it) === 'china') china += 1
    else global += 1
  }
  return { all: china + global, china, global }
})

const filteredItems = computed<TechDailyItem[]>(() => {
  const out = windowScopedItems.value.filter((it) => {
    if (regionPreset.value !== 'all' && resolveItemRegion(it) !== regionPreset.value) return false
    return true
  })

  return [...out].sort((a, b) => {
    const cmp = String(b.occurred_at || '').localeCompare(String(a.occurred_at || ''))
    return chronologicalAsc.value ? -cmp : cmp
  })
})

// Fallback: if 24h has zero items, show the latest matching-region items when user hasn't clicked a strict day preset
const displayedItems = computed<TechDailyItem[]>(() => {
  if (filteredItems.value.length > 0) return filteredItems.value
  if (windowPreset.value === '24h' && !props.searchQuery?.trim() && domainPreset.value === 'all') {
    const all = [...(props.doc?.items || [])]
      .filter((it) => regionPreset.value === 'all' || resolveItemRegion(it) === regionPreset.value)
      .sort((a, b) => {
        const cmp = String(b.occurred_at || '').localeCompare(String(a.occurred_at || ''))
        return chronologicalAsc.value ? -cmp : cmp
      })
    return all.slice(0, 16)
  }
  return []
})

interface GroupedDay {
  dateKey: string
  labelZh: string
  labelEn: string
  items: TechDailyItem[]
}

const groupedDays = computed<GroupedDay[]>(() => {
  const map = new Map<string, GroupedDay>()
  const order: string[] = []
  for (const it of displayedItems.value) {
    const meta = getTimeMeta(it.occurred_at)
    const dk = meta.dateKey || 'unknown'
    let g = map.get(dk)
    if (!g) {
      g = {
        dateKey: dk,
        labelZh: meta.dayBadgeZh ? `${meta.monthDayZh} · ${meta.dayBadgeZh}` : meta.monthDayZh,
        labelEn: meta.dayBadgeEn ? `${meta.monthDayEn} · ${meta.dayBadgeEn}` : meta.monthDayEn,
        items: [],
      }
      map.set(dk, g)
      order.push(dk)
    }
    g.items.push(it)
  }
  return order.map((k) => map.get(k)!).filter(Boolean)
})

const summaryHeadline = computed(() => {
  const n = displayedItems.value.length
  const tzNameZh = techPulseTz.value === 'America/Los_Angeles' ? '太平洋时间' : '北京时间'
  const tzNameEn = techPulseTz.value === 'America/Los_Angeles' ? 'Pacific Time (PT)' : 'Beijing Time (CST)'
  const winMap: Record<WindowPreset, { zh: string; en: string }> = {
    '24h': { zh: '近 24 小时', en: 'Last 24h' },
    today: { zh: '今日', en: 'Today' },
    yesterday: { zh: '昨日', en: 'Yesterday' },
    '3d': { zh: '近 3 天', en: 'Past 3 Days' },
    '7d': { zh: '近 7 天', en: 'Past 7 Days' },
  }
  const w = winMap[windowPreset.value]
  const regZh = regionPreset.value === 'china' ? '中国' : regionPreset.value === 'global' ? '国外' : ''
  const regEn = regionPreset.value === 'china' ? 'China ' : regionPreset.value === 'global' ? 'Global ' : ''
  return appLang.value === 'en'
    ? `${tzNameEn} · ${w.en}: ${n} ${regEn}tech breakthrough${n === 1 ? '' : 's'}`
    : `${tzNameZh}${w.zh}，${regZh}科技圈发生了 ${n} 件核心突破：`
})

function domainLabel(dom: string): { label: string; cls: string } {
  if (dom === 'aerospace') {
    return { label: t('航天', 'Space'), cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/20' }
  }
  if (dom === 'robotics') {
    return { label: t('机器人', 'Robotics'), cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/20' }
  }
  if (dom === 'chips_hw') {
    return { label: t('芯片硬件', 'Hardware'), cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/20' }
  }
  if (dom === 'science') {
    return { label: t('前沿科研', 'Science'), cls: 'bg-teal-500/12 text-teal-700 dark:text-teal-300 border-teal-500/20' }
  }
  if (dom === 'agent_oss') {
    return { label: t('Agent/开源', 'Agent / OSS'), cls: 'bg-violet-500/12 text-violet-700 dark:text-violet-300 border-violet-500/20' }
  }
  return { label: t('AI 模型', 'AI Model'), cls: 'bg-blue-500/12 text-blue-700 dark:text-blue-300 border-blue-500/20' }
}

interface HeadlinePart {
  text: string
  highlighted: boolean
}

function splitHighlightedHeadline(raw: string): HeadlinePart[] {
  const parts: HeadlinePart[] = []
  const re = /(「[^」]+」)/g
  let lastIdx = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    if (m.index > lastIdx) {
      parts.push({ text: raw.slice(lastIdx, m.index), highlighted: false })
    }
    parts.push({ text: m[1], highlighted: true })
    lastIdx = m.index + m[1].length
  }
  if (lastIdx < raw.length) {
    parts.push({ text: raw.slice(lastIdx), highlighted: false })
  }
  return parts.length ? parts : [{ text: raw, highlighted: false }]
}

function isExpanded(id: string): boolean {
  return hoveredId.value === id || pinnedIds.value.has(id)
}

function onRowEnter(id: string) {
  if (leaveTimer) {
    clearTimeout(leaveTimer)
    leaveTimer = null
  }
  if (hoverTimer) clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => {
    hoveredId.value = id
  }, 100)
}

function onRowLeave(id: string) {
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  leaveTimer = setTimeout(() => {
    if (hoveredId.value === id) hoveredId.value = null
  }, 160)
}

function togglePin(id: string) {
  const next = new Set(pinnedIds.value)
  if (next.has(id)) {
    next.delete(id)
    if (hoveredId.value === id) hoveredId.value = null
  } else {
    next.add(id)
  }
  pinnedIds.value = next
}

async function copySummary() {
  const tzTag = techPulseTz.value === 'America/Los_Angeles' ? 'PT' : 'CST'
  const lines: string[] = [summaryHeadline.value, '']
  for (const it of displayedItems.value) {
    const meta = getTimeMeta(it.occurred_at)
    const headline = pickBiText(it.headline_zh, it.headline_en)
    lines.push(`${meta.hhmm} ${headline}`)
  }
  lines.push('')
  lines.push(t(`来源：镜信 MirrorBrief · 时间基准 ${tzTag}`, `Source: MirrorBrief · Timezone ${tzTag}`))
  const payload = lines.join('\n')
  try {
    await navigator.clipboard.writeText(payload)
    copied.value = true
    setTimeout(() => {
      copied.value = false
    }, 1800)
  } catch {
    // ignore clipboard errors in restricted browsers
  }
}

function openPoster() {
  if (!displayedItems.value.length) return
  const isEn = appLang.value === 'en'
  const tzCode: 'CST' | 'PT' = techPulseTz.value === 'America/Los_Angeles' ? 'PT' : 'CST'
  const tzLabel =
    tzCode === 'PT' ? (isEn ? 'Pacific Time (PT)' : '太平洋时间 (PT)') : isEn ? 'Beijing Time (CST)' : '北京时间 (CST)'
  const winLabels: Record<WindowPreset, { zh: string; en: string }> = {
    '24h': { zh: '近 24h', en: 'Last 24h' },
    today: { zh: '今日', en: 'Today' },
    yesterday: { zh: '昨日', en: 'Yesterday' },
    '3d': { zh: '近 3 天', en: 'Past 3 Days' },
    '7d': { zh: '近 7 天', en: 'Past 7 Days' },
  }
  const regionLabels: Record<RegionPreset, { zh: string; en: string }> = {
    all: { zh: '全球', en: 'All Regions' },
    china: { zh: '中国', en: 'China' },
    global: { zh: '国外', en: 'Global' },
  }
  const shareUrl = `https://www.mirrorinfo.xyz/t/go?s=poster&tab=tech_daily${isEn ? '&lang=en' : ''}&c=tech_poster`
  const payload: TechDailyPosterPayload = {
    kind: 'tech_daily',
    lang: isEn ? 'en' : 'zh',
    tzCode,
    tzLabel,
    windowLabel: isEn ? winLabels[windowPreset.value].en : winLabels[windowPreset.value].zh,
    regionLabel: isEn ? regionLabels[regionPreset.value].en : regionLabels[regionPreset.value].zh,
    summaryHeadline: summaryHeadline.value,
    totalCount: displayedItems.value.length,
    items: displayedItems.value.map((it) => ({
      id: it.id,
      hhmm: getTimeMeta(it.occurred_at).hhmm,
      headline: pickBiText(it.headline_zh, it.headline_en),
      region: resolveItemRegion(it),
      entity: it.entity || '',
      domainLabel: domainLabel(it.domain).label,
      importance: it.importance,
      breakthrough: pickBiText(it.breakthrough_zh, it.breakthrough_en),
      sourceCount: Number(it.source_count || 1),
    })),
    shareUrl,
  }
  emit('open-poster', payload)
}
</script>

<template>
  <section class="space-y-3" data-testid="tech-daily-view" :aria-label="t('科技圈每日总结', 'Daily Tech Pulse')">
    <!-- Editorial Header Card -->
    <div class="ios-card p-4 sm:p-5 space-y-3.5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="space-y-1 min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#007AFF]/12 text-[#007AFF] dark:text-[#66B2FF] text-[11px] font-bold">
              <Zap class="w-3.5 h-3.5" :stroke-width="2" />
              <span>{{ t('科技圈每日总结', 'Daily Tech Pulse') }}</span>
            </span>
            <span class="text-[11px] text-zinc-500 dark:text-zinc-400">
              {{ t('仅保留 AI · 航天 · 机器人 · 芯片硬科技突破，自动去重', 'Strictly AI · Space · Robotics · Chips breakthroughs, deduplicated') }}
            </span>
          </div>
          <h1 class="text-[17px] sm:text-[20px] font-bold tracking-tight text-zinc-950 dark:text-white leading-snug">
            {{ summaryHeadline }}
          </h1>
          <p class="text-[11.5px] text-zinc-500 dark:text-zinc-400">
            {{
              t(
                '悬停任意一行展开技术细节与突破点，点击可固定展开；时间默认按当前 IP 仅显示中国时间或太平洋时间。',
                'Hover any line to preview specs & breakthrough impact; click to pin open. Auto-detected between CST and Pacific Time.',
              )
            }}
          </p>
        </div>

        <!-- Dual Timezone Toggle (Strictly CST / PT) + Copy -->
        <div class="flex flex-col items-end gap-1.5 shrink-0">
          <div class="flex items-center gap-1.5">
            <div
              class="ios-segmented inline-flex items-center"
              role="group"
              :aria-label="t('时区切换', 'Timezone')"
              data-testid="tech-daily-tz-toggle"
            >
              <button
                type="button"
                @click="onSelectTz('Asia/Shanghai')"
                class="ios-segmented-btn min-h-[30px] px-2.5 text-[11px] font-semibold whitespace-nowrap"
                :class="techPulseTz === 'Asia/Shanghai' ? 'ios-segmented-btn-active' : 'text-zinc-600 dark:text-zinc-400'"
              >
                {{ t('中国时间 (CST)', 'CST') }}
              </button>
              <button
                type="button"
                @click="onSelectTz('America/Los_Angeles')"
                class="ios-segmented-btn min-h-[30px] px-2.5 text-[11px] font-semibold whitespace-nowrap"
                :class="techPulseTz === 'America/Los_Angeles' ? 'ios-segmented-btn-active' : 'text-zinc-600 dark:text-zinc-400'"
              >
                {{ t('太平洋时间 (PT)', 'Pacific (PT)') }}
              </button>
            </div>
            <button
              type="button"
              @click="copySummary"
              class="ios-tap inline-flex items-center gap-1 h-[34px] px-2.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-[11.5px] font-semibold text-zinc-700 dark:text-zinc-200 whitespace-nowrap transition-colors"
              data-testid="tech-daily-copy-btn"
            >
              <Check v-if="copied" class="w-3.5 h-3.5 text-emerald-600" />
              <Copy v-else class="w-3.5 h-3.5" />
              <span>{{ copied ? t('已复制', 'Copied') : t('复制清单', 'Copy List') }}</span>
            </button>
            <button
              type="button"
              @click="openPoster"
              :disabled="!displayedItems.length"
              class="ios-tap inline-flex items-center gap-1 h-[34px] px-2.5 rounded-xl bg-[#007AFF] hover:bg-[#0066D6] text-white text-[11.5px] font-semibold whitespace-nowrap transition-colors disabled:opacity-45 disabled:pointer-events-none"
              data-testid="tech-daily-poster-btn"
            >
              <Share2 class="w-3.5 h-3.5" />
              <span>{{ t('生成长图', 'Share Poster') }}</span>
            </button>
          </div>
          <div class="inline-flex items-center gap-1 text-[10.5px] text-zinc-400">
            <Globe class="w-3 h-3" />
            <span>
              {{
                isAutoTz
                  ? t(`已按 IP (${detectedVisitorCountry}) 自动匹配`, `Auto-matched via IP (${detectedVisitorCountry})`)
                  : t('手动锁定 · 仅保留 CST / PT 双时区', 'Locked · CST / PT only')
              }}
            </span>
          </div>
        </div>
      </div>

      <!-- Filters Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-black/[0.06] dark:border-white/[0.08]">
        <div class="flex flex-wrap items-center gap-1.5">
          <!-- Region Toggle: All / China / Global -->
          <div
            class="ios-segmented inline-flex items-center"
            role="group"
            :aria-label="t('地区筛选', 'Region Filter')"
            data-testid="tech-daily-region-filter"
          >
            <button
              v-for="reg in ([
                { id: 'all', label: t('全看', 'All'), count: regionCounts.all },
                { id: 'china', label: t('中国', 'China'), count: regionCounts.china },
                { id: 'global', label: t('国外', 'Global'), count: regionCounts.global },
              ] as const)"
              :key="reg.id"
              type="button"
              @click="regionPreset = reg.id"
              class="ios-segmented-btn min-h-[28px] px-2.5 text-[11px] font-semibold whitespace-nowrap inline-flex items-center gap-1"
              :class="regionPreset === reg.id ? 'ios-segmented-btn-active' : 'text-zinc-600 dark:text-zinc-400'"
            >
              <span>{{ reg.label }}</span>
              <span class="font-mono text-[10px] opacity-70 tabular-nums">{{ reg.count }}</span>
            </button>
          </div>

          <span class="hidden sm:inline-block w-px h-4 bg-black/[0.08] dark:bg-white/[0.1] mx-0.5" />

          <button
            v-for="w in ([
              { id: '24h', label: t('近 24h', '24h') },
              { id: 'today', label: t('今日', 'Today') },
              { id: 'yesterday', label: t('昨日', 'Yesterday') },
              { id: '3d', label: t('近 3 天', '3 Days') },
              { id: '7d', label: t('近 7 天', '7 Days') },
            ] as const)"
            :key="w.id"
            type="button"
            @click="windowPreset = w.id"
            class="ios-tap px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors whitespace-nowrap"
            :class="
              windowPreset === w.id
                ? 'bg-[#007AFF] text-white border-[#007AFF]'
                : 'bg-white dark:bg-[#2C2C2E] text-zinc-600 dark:text-zinc-300 border-black/[0.06] dark:border-white/[0.08] hover:border-[#007AFF]/50'
            "
          >
            {{ w.label }}
          </button>

          <span class="hidden sm:inline-block w-px h-4 bg-black/[0.08] dark:bg-white/[0.1] mx-0.5" />

          <button
            v-for="d in ([
              { id: 'all', label: t('全部科技', 'All') },
              { id: 'ai_model', label: t('AI 模型', 'Models') },
              { id: 'agent_oss', label: t('Agent 与开源', 'Agents & OSS') },
              { id: 'aerospace_robotics', label: t('航天与机器人', 'Space & Robots') },
              { id: 'chips_hw', label: t('芯片与科研', 'Chips & Science') },
            ] as const)"
            :key="d.id"
            type="button"
            @click="domainPreset = d.id"
            class="ios-tap px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors whitespace-nowrap"
            :class="
              domainPreset === d.id
                ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 font-semibold'
                : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
            "
          >
            {{ d.label }}
          </button>
        </div>

        <button
          type="button"
          @click="chronologicalAsc = !chronologicalAsc"
          class="ios-tap inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-zinc-600 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 whitespace-nowrap"
        >
          <ArrowDownUp class="w-3 h-3" />
          <span>{{ chronologicalAsc ? t('时间正序', 'Oldest First') : t('最新在前', 'Newest First') }}</span>
        </button>
      </div>
    </div>

    <LoadingSkeleton v-if="loading && !displayedItems.length" variant="list" :count="8" />

    <div
      v-else-if="groupedDays.length === 0"
      class="ios-card p-8 text-center text-xs sm:text-sm text-zinc-500 dark:text-zinc-400 space-y-2"
    >
      <p>{{ t('当前时间窗或领域下暂无科技圈核心突破记录。', 'No matching tech breakthroughs in this window.') }}</p>
      <button
        type="button"
        @click="windowPreset = '7d'; domainPreset = 'all'"
        class="ios-tap px-3.5 py-1.5 rounded-xl bg-[#007AFF] text-white text-xs font-semibold"
      >
        {{ t('展开近 7 天全部科技突破', 'Show Past 7 Days') }}
      </button>
    </div>

    <!-- Clean Chronological Breakthrough Timeline -->
    <div v-else class="space-y-3">
      <div
        v-for="group in groupedDays"
        :key="group.dateKey"
        class="ios-card overflow-hidden"
      >
        <div class="px-4 py-2 bg-[#F5F5F7]/90 dark:bg-[#1C1C1E]/95 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between text-[12px] font-bold text-zinc-600 dark:text-zinc-300">
          <span>{{ appLang === 'en' ? group.labelEn : group.labelZh }}</span>
          <span class="font-mono text-[11px] text-zinc-400 tabular-nums">
            {{ group.items.length }} {{ t('件', 'items') }}
          </span>
        </div>

        <ul class="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
          <li
            v-for="item in group.items"
            :key="item.id"
            @mouseenter="onRowEnter(item.id)"
            @mouseleave="onRowLeave(item.id)"
            @click="togglePin(item.id)"
            class="group relative px-3.5 sm:px-4 py-2.5 sm:py-3 cursor-pointer transition-colors"
            :class="
              isExpanded(item.id)
                ? 'bg-[#007AFF]/[0.04] dark:bg-[#0A84FF]/[0.08]'
                : 'hover:bg-black/[0.02] dark:hover:bg-white/[0.03]'
            "
            data-testid="tech-daily-item"
          >
            <!-- Single-Row Editorial Summary Line -->
            <div class="flex items-start sm:items-center gap-2.5 sm:gap-3">
              <!-- Time + Milestone Dot -->
              <div class="flex items-center gap-2 shrink-0 w-[64px] sm:w-[70px] pt-0.5 sm:pt-0">
                <span
                  class="w-2 h-2 rounded-full shrink-0 transition-transform"
                  :class="
                    item.importance === 'milestone'
                      ? 'bg-[#007AFF] shadow-[0_0_0_3px_rgba(0,122,255,0.18)]'
                      : 'bg-zinc-300 dark:bg-zinc-600'
                  "
                />
                <span class="font-mono text-[13px] font-bold tabular-nums text-zinc-800 dark:text-zinc-100">
                  {{ getTimeMeta(item.occurred_at).hhmm }}
                </span>
              </div>

              <!-- Crisp One-Line Headline with 「Token」 Highlight -->
              <div class="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span class="text-[14px] sm:text-[14.5px] leading-snug text-zinc-900 dark:text-zinc-100 font-medium">
                  <template
                    v-for="(part, pIdx) in splitHighlightedHeadline(pickBiText(item.headline_zh, item.headline_en))"
                    :key="pIdx"
                  >
                    <strong
                      v-if="part.highlighted"
                      class="font-bold text-[#007AFF] dark:text-[#66B2FF]"
                    >{{ part.text }}</strong>
                    <span v-else>{{ part.text }}</span>
                  </template>
                </span>
              </div>

              <!-- Compact Metadata Pills -->
              <div class="hidden sm:flex items-center gap-1.5 shrink-0 text-[10.5px]">
                <span
                  class="px-1.5 py-0.5 rounded-md font-semibold whitespace-nowrap"
                  :class="
                    resolveItemRegion(item) === 'china'
                      ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                      : 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                  "
                >
                  {{ resolveItemRegion(item) === 'china' ? t('中国', 'CN') : t('国外', 'Global') }}
                </span>
                <span
                  v-if="item.entity && item.entity !== 'Tech'"
                  class="px-1.5 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-semibold whitespace-nowrap"
                >
                  {{ item.entity }}
                </span>
                <span
                  class="px-1.5 py-0.5 rounded-md border font-medium whitespace-nowrap"
                  :class="domainLabel(item.domain).cls"
                >
                  {{ domainLabel(item.domain).label }}
                </span>
                <span
                  v-if="item.source_count >= 2"
                  class="px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-semibold tabular-nums whitespace-nowrap"
                >
                  {{ t(`${item.source_count} 源`, `${item.source_count} src`) }}
                </span>
                <Pin
                  v-if="pinnedIds.has(item.id)"
                  class="w-3.5 h-3.5 text-[#007AFF]"
                />
              </div>
            </div>

            <!-- Hover / Pinned Detail Drawer -->
            <div
              v-if="isExpanded(item.id)"
              class="mt-2.5 sm:ml-[82px] rounded-xl bg-white dark:bg-[#1C1C1E] border border-[#007AFF]/20 p-3 space-y-2 text-xs shadow-xs jx-collapse-reveal"
              data-testid="tech-daily-detail"
              @click.stop
            >
              <p class="text-zinc-800 dark:text-zinc-100 leading-relaxed">
                {{ pickBiText(item.detail_zh, item.detail_en) }}
              </p>

              <div
                v-if="pickBiText(item.breakthrough_zh, item.breakthrough_en)"
                class="flex items-start gap-1.5 rounded-lg bg-[#007AFF]/[0.06] dark:bg-[#0A84FF]/[0.12] px-2.5 py-1.5 text-[#0055B3] dark:text-[#7CC0FF] leading-relaxed"
              >
                <Sparkles class="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span><strong>{{ t('核心突破：', 'Breakthrough: ') }}</strong>{{ pickBiText(item.breakthrough_zh, item.breakthrough_en) }}</span>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-mono">
                    {{ appLang === 'en' ? getTimeMeta(item.occurred_at).fullLabelEn : getTimeMeta(item.occurred_at).fullLabelZh }}
                    · {{ getAltTzLabel(item.occurred_at) }}
                  </span>
                </div>

                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    v-if="item.event_id"
                    type="button"
                    @click="emit('jump-event-id', item.event_id)"
                    class="px-2 py-0.5 rounded-md bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold hover:underline"
                  >
                    {{ t('关联简报', 'Briefing') }}
                  </button>
                  <template v-for="(src, sIdx) in (item.sources || []).slice(0, 4)" :key="sIdx">
                    <a
                      v-if="normalizeExternalUrl(src.url)"
                      :href="normalizeExternalUrl(src.url)!"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:text-[#007AFF] hover:underline"
                    >
                      <span>{{ src.name }}</span>
                      <ExternalLink class="w-2.5 h-2.5" />
                    </a>
                  </template>
                </div>
              </div>
            </div>
          </li>
        </ul>
      </div>
    </div>

    <div id="email-subscribe-anchor" class="pt-1 scroll-mt-16">
      <EmailSubscribeStrip default-topic="tech_daily" />
    </div>
  </section>
</template>
