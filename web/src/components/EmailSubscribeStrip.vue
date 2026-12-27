<script setup lang="ts">
import { computed, ref } from 'vue'
import { CheckCircle2, Mail, X } from 'lucide-vue-next'
import { apiPublicSubscribe, readUtmAttribution } from '../core/auth'
import { appLang, t } from '../core/i18n'

const SUB_KEY = 'mirrorbrief_email_subscribed_v1'
const DISMISS_KEY = 'mirrorbrief_email_strip_dismissed_v1'

const props = defineProps<{
  defaultTopic?: 'tech_daily' | 'today' | 'weekly' | 'finance'
}>()

function readFlag(key: string): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

const alreadySubscribed = ref(readFlag(SUB_KEY))
const dismissed = ref(readFlag(DISMISS_KEY))
const email = ref('')
const selectedTopics = ref<Array<'tech_daily' | 'today' | 'weekly'>>(
  props.defaultTopic === 'tech_daily'
    ? ['tech_daily', 'weekly']
    : ['tech_daily', 'today'],
)
const busy = ref(false)
const errMsg = ref('')
const okMsg = ref('')

const hidden = computed(() => dismissed.value && !alreadySubscribed.value)

function toggleTopic(topic: 'tech_daily' | 'today' | 'weekly') {
  if (selectedTopics.value.includes(topic)) {
    if (selectedTopics.value.length <= 1) return
    selectedTopics.value = selectedTopics.value.filter((x) => x !== topic)
  } else {
    selectedTopics.value = [...selectedTopics.value, topic]
  }
}

function dismiss() {
  dismissed.value = true
  try {
    window.localStorage.setItem(DISMISS_KEY, '1')
  } catch {
    // ignore
  }
}

async function handleSubmit() {
  errMsg.value = ''
  const clean = email.value.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
    errMsg.value = t('请输入有效的邮箱地址', 'Please enter a valid email address')
    return
  }
  busy.value = true
  try {
    const utm = readUtmAttribution()
    const res = await apiPublicSubscribe({
      email: clean,
      lang: appLang.value === 'en' ? 'en' : 'zh',
      topics: selectedTopics.value,
      utm_source: utm?.utm_source,
      utm_medium: utm?.utm_medium,
      utm_campaign: utm?.utm_campaign,
    })
    alreadySubscribed.value = true
    okMsg.value = res.message || t('订阅成功', 'Subscribed!')
    email.value = ''
    try {
      window.localStorage.setItem(SUB_KEY, '1')
    } catch {
      // ignore
    }
  } catch (err) {
    errMsg.value = err instanceof Error ? err.message : t('订阅失败，请稍后重试', 'Subscription failed, please retry')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    v-if="!hidden"
    class="ios-card border border-blue-200/70 dark:border-blue-900/60 bg-gradient-to-r from-blue-50/70 via-white to-white dark:from-blue-950/30 dark:via-[#1C1C1E] dark:to-[#1C1C1E] px-4 py-3.5 relative"
    data-testid="email-subscribe-strip"
  >
    <button
      v-if="!alreadySubscribed"
      type="button"
      @click="dismiss"
      class="absolute top-2.5 right-2.5 w-6 h-6 inline-flex items-center justify-center rounded-full text-zinc-400 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-zinc-700 dark:hover:text-zinc-200"
      :aria-label="t('暂时隐藏订阅提示', 'Dismiss digest signup')"
    >
      <X class="w-3.5 h-3.5" />
    </button>

    <div v-if="alreadySubscribed" class="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300 font-medium">
      <CheckCircle2 class="w-4 h-4 shrink-0" />
      <span>{{ okMsg || t('已订阅镜信每日精选简报，感谢支持', 'You are subscribed to MirrorBrief Daily Digest') }}</span>
    </div>

    <form v-else @submit.prevent="handleSubmit" class="space-y-2.5 pr-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-[#007AFF]/12 text-[#007AFF] dark:text-[#0A84FF] shrink-0">
            <Mail class="w-4 h-4" />
          </span>
          <div>
            <div class="text-[13px] font-bold text-zinc-900 dark:text-white leading-snug">
              {{ t('免费订阅镜信每日早报', 'Free Daily Verified Briefing') }}
            </div>
            <div class="text-[11px] text-zinc-500 dark:text-zinc-400">
              {{ t('免注册 · 一键退订 · 每天直达 AI 突破与全球核心大事', 'No account needed · Unsubscribe anytime · AI & global highlights') }}
            </div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 text-[11px]">
          <button
            v-for="tp in [
              { id: 'tech_daily', zh: '科技突破', en: 'Tech Daily' },
              { id: 'today', zh: '全球要闻', en: 'Top Stories' },
              { id: 'weekly', zh: '每周盘点', en: 'Weekly' },
            ] as const"
            :key="tp.id"
            type="button"
            @click="toggleTopic(tp.id)"
            class="px-2 py-0.5 rounded-full border font-medium transition-colors"
            :class="
              selectedTopics.includes(tp.id)
                ? 'bg-[#007AFF] text-white border-[#007AFF]'
                : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700'
            "
          >
            {{ t(tp.zh, tp.en) }}
          </button>
        </div>
      </div>

      <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        <input
          v-model="email"
          type="email"
          required
          autocomplete="email"
          :placeholder="t('输入邮箱，每天接收无水份核心清单…', 'Enter your email for daily verified highlights…')"
          class="flex-1 h-9 px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40"
        />
        <button
          type="submit"
          :disabled="busy"
          class="h-9 px-4 rounded-xl bg-[#007AFF] hover:bg-[#0066D6] text-white text-xs font-semibold transition-colors disabled:opacity-50 shrink-0 whitespace-nowrap"
          data-testid="email-subscribe-submit-btn"
        >
          {{ busy ? t('订阅中…', 'Saving…') : t('免费订阅', 'Subscribe Free') }}
        </button>
      </div>
      <p v-if="errMsg" class="text-[11px] text-rose-600 dark:text-rose-400">{{ errMsg }}</p>
    </form>
  </div>
</template>
