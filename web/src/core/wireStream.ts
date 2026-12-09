import { getApiBase } from './auth'
import { resolveFallbackDataUrl, tripDataMirrorFallback } from './dataBase'
import { fetchJson } from './fetcher'
import type { AiProgressDoc, LiveWireDoc } from './types'

export type WireTransportMode = 'sse' | 'polling' | 'paused'

export interface LiveWireStreamHandle {
  seedFromDoc: (doc: LiveWireDoc | null) => void
  seedAiFromDoc: (doc: AiProgressDoc | null) => void
  stop: () => void
  getMode: () => WireTransportMode
}

export interface LiveWireStreamOptions {
  onUpdate: (doc: LiveWireDoc, newIds: string[]) => void
  onAiUpdate?: (doc: AiProgressDoc, newIds: string[]) => void
  onTransportChange?: (mode: WireTransportMode) => void
  fetchStaticFallback?: () => Promise<LiveWireDoc | null>
  fetchAiFallback?: () => Promise<AiProgressDoc | null>
  getAuthToken?: () => string | null
  sseUrl?: string
  pollUrl?: string
  aiPollUrl?: string
  directWireUrl?: string | (() => string | undefined)
  directAiUrl?: string | (() => string | undefined)
  directWirePath?: string
  directAiPath?: string
  shouldPreferDirectR2?: () => boolean
  allowStaticFallback?: () => boolean
  pollIntervalMs?: number
  aiPollIntervalMs?: number
  enableSse?: boolean
}

export function createLiveWireController(opts: LiveWireStreamOptions): LiveWireStreamHandle {
  const apiBase = getApiBase()
  const sseUrl = opts.sseUrl ?? `${apiBase}/api/wire/stream`
  const pollUrl = opts.pollUrl ?? `${apiBase}/api/wire/latest`
  const aiPollUrl = opts.aiPollUrl ?? `${apiBase}/api/ai-progress/latest`
  const pollIntervalMs = Math.max(15_000, opts.pollIntervalMs ?? 45_000)
  const aiPollIntervalMs = Math.max(30_000, opts.aiPollIntervalMs ?? 180_000)
  const enableSse = opts.enableSse ?? false

  let stopped = false
  let mode: WireTransportMode = 'polling'
  let source: EventSource | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  let hasSeededWire = false
  let lastWireSig = ''
  const knownWireIds = new Set<string>()

  let hasSeededAi = false
  let lastAiSig = ''
  let lastAiPollMs = 0
  const knownAiIds = new Set<string>()

  function setMode(next: WireTransportMode) {
    if (mode !== next) {
      mode = next
      opts.onTransportChange?.(next)
    }
  }

  function computeWireSig(doc: LiveWireDoc): string {
    const items = doc.items || []
    return `${doc.updated_at || ''}|${items
      .slice(0, 15)
      .map((i) => `${i.id}:${i.published_at}`)
      .join(',')}`
  }

  function computeAiSig(doc: AiProgressDoc): string {
    const tl = doc.timeline || []
    return `${doc.live_updated_at || doc.generated_at || ''}|${tl
      .slice(0, 20)
      .map((i) => `${i.id}:${i.date}:${i.is_first_hand ? '1' : '0'}`)
      .join(',')}`
  }

  function applyWireDoc(doc: LiveWireDoc | null | undefined, fromSeed = false) {
    if (!doc || !Array.isArray(doc.items)) return
    const incomingIds = doc.items.map((it) => it.id).filter(Boolean)
    const newIds: string[] = []
    if (!fromSeed && hasSeededWire) {
      for (const id of incomingIds) {
        if (!knownWireIds.has(id)) newIds.push(id)
      }
    }
    for (const id of incomingIds) knownWireIds.add(id)
    hasSeededWire = true

    const sig = computeWireSig(doc)
    if (!fromSeed && sig !== lastWireSig) {
      lastWireSig = sig
      opts.onUpdate(doc, newIds)
    } else if (fromSeed) {
      lastWireSig = sig
    }
  }

  function applyAiDoc(doc: AiProgressDoc | null | undefined, fromSeed = false) {
    if (!doc || !Array.isArray(doc.timeline)) return
    const incomingIds = doc.timeline.map((it) => it.id).filter(Boolean)
    const newIds: string[] = []
    if (!fromSeed && hasSeededAi) {
      for (const id of incomingIds) {
        if (!knownAiIds.has(id)) newIds.push(id)
      }
    }
    for (const id of incomingIds) knownAiIds.add(id)
    hasSeededAi = true
    if (fromSeed && doc.timeline.length > 0) {
      lastAiPollMs = Date.now()
    }

    const sig = computeAiSig(doc)
    if (!fromSeed && sig !== lastAiSig) {
      lastAiSig = sig
      opts.onAiUpdate?.(doc, newIds)
    } else if (fromSeed) {
      lastAiSig = sig
    }
  }

  function resolveOptUrl(val?: string | (() => string | undefined)): string | undefined {
    return typeof val === 'function' ? val() : val
  }

  function isMirrorEndpointUrl(url: string): boolean {
    return url.startsWith('/api/r2-mirror/') || url.includes('/api/r2-mirror/')
  }

  async function attemptDirectJson<T>(
    url: string,
    attachMirrorAuth: boolean,
  ): Promise<{ doc: T | null; networkError: boolean }> {
    if (typeof fetch === 'undefined') return { doc: null, networkError: false }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 3800) : null
    try {
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (attachMirrorAuth) {
        const token = opts.getAuthToken?.()
        if (token) headers.Authorization = `Bearer ${token}`
      }
      // Never attach Authorization or random query strings to public R2 so CORS stays simple and ETag 304 works natively
      const init: RequestInit = {
        cache: 'no-cache',
        headers,
      }
      if (controller) init.signal = controller.signal
      const resp = await fetch(url, init)
      if (!resp.ok) {
        return { doc: null, networkError: resp.status >= 500 }
      }
      const parsed = (await resp.json()) as T
      return { doc: parsed, networkError: false }
    } catch {
      return { doc: null, networkError: true }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async function fetchDirectR2Json<T>(
    url: string,
    relPath?: string,
  ): Promise<{ doc: T | null; shouldTripMirror: boolean }> {
    const first = await attemptDirectJson<T>(url, isMirrorEndpointUrl(url))
    if (first.doc !== null) {
      return { doc: first.doc, shouldTripMirror: false }
    }
    if (first.networkError) {
      const mirrorUrl = relPath ? resolveFallbackDataUrl(relPath, false) : null
      if (mirrorUrl && mirrorUrl !== url) {
        const mirrorRes = await attemptDirectJson<T>(mirrorUrl, true)
        if (mirrorRes.doc !== null) {
          tripDataMirrorFallback()
          return { doc: mirrorRes.doc, shouldTripMirror: true }
        }
      }
      return { doc: null, shouldTripMirror: true }
    }
    return { doc: null, shouldTripMirror: false }
  }

  async function fetchJsonNoStore<T>(url: string): Promise<T | null> {
    if (typeof fetch === 'undefined') return null
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null
    try {
      const headers: Record<string, string> = { Accept: 'application/json' }
      const token = opts.getAuthToken?.()
      if (token) headers.Authorization = `Bearer ${token}`
      const init: RequestInit = {
        cache: 'no-store',
        headers,
      }
      if (controller) init.signal = controller.signal
      const resp = await fetch(`${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}`, init)
      if (!resp.ok) return null
      return (await resp.json()) as T
    } catch {
      return null
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  function isValidWireDoc(doc: LiveWireDoc | null | undefined): doc is LiveWireDoc {
    return Boolean(doc && Array.isArray(doc.items) && doc.items.length > 0 && doc.status !== 'empty')
  }

  async function pollOnce() {
    if (stopped) return
    if (typeof document !== 'undefined' && document.hidden) return

    const preferDirectR2 = Boolean(opts.shouldPreferDirectR2?.())
    const allowFallback = opts.allowStaticFallback ? opts.allowStaticFallback() : true
    const directWireUrl = resolveOptUrl(opts.directWireUrl)
    const directAiUrl = resolveOptUrl(opts.directAiUrl)

    let wireDoc: LiveWireDoc | null = null
    if (preferDirectR2 && directWireUrl) {
      const wireRes = await fetchDirectR2Json<LiveWireDoc>(
        directWireUrl,
        opts.directWirePath ?? 'data/live_wire_edge.json',
      )
      wireDoc = wireRes.doc
      if (!isValidWireDoc(wireDoc)) {
        wireDoc = await fetchJsonNoStore<LiveWireDoc>(pollUrl)
        if (isValidWireDoc(wireDoc) && wireRes.shouldTripMirror) {
          tripDataMirrorFallback()
        }
      }
    } else {
      wireDoc = await fetchJsonNoStore<LiveWireDoc>(pollUrl)
    }

    if ((!wireDoc || !Array.isArray(wireDoc.items) || wireDoc.items.length === 0) && allowFallback && opts.fetchStaticFallback) {
      try {
        wireDoc = await opts.fetchStaticFallback()
      } catch {
        wireDoc = null
      }
    }
    if ((!wireDoc || !Array.isArray(wireDoc.items) || wireDoc.items.length === 0) && allowFallback) {
      wireDoc = await fetchJson<LiveWireDoc>('data/live_wire.json', {
        noStore: true,
        cacheBust: true,
        timeoutMs: 8000,
      }).catch(() => null)
    }
    if (!stopped && wireDoc) applyWireDoc(wireDoc, false)

    if (!stopped && opts.onAiUpdate) {
      const now = Date.now()
      const aiDue = lastAiPollMs === 0 || now - lastAiPollMs >= aiPollIntervalMs
      if (aiDue) {
        lastAiPollMs = now
        let aiDoc: AiProgressDoc | null = null
        if (preferDirectR2 && directAiUrl) {
          const aiRes = await fetchDirectR2Json<AiProgressDoc>(
            directAiUrl,
            opts.directAiPath ?? 'data/ai_progress.json',
          )
          aiDoc = aiRes.doc
          if (!aiDoc || !Array.isArray(aiDoc.timeline)) {
            aiDoc = await fetchJsonNoStore<AiProgressDoc>(aiPollUrl)
            if (aiDoc && Array.isArray(aiDoc.timeline) && aiRes.shouldTripMirror) {
              tripDataMirrorFallback()
            }
          }
        } else {
          aiDoc = await fetchJsonNoStore<AiProgressDoc>(aiPollUrl)
        }
        if ((!aiDoc || !Array.isArray(aiDoc.timeline)) && allowFallback && opts.fetchAiFallback) {
          try {
            aiDoc = await opts.fetchAiFallback()
          } catch {
            aiDoc = null
          }
        }
        if ((!aiDoc || !Array.isArray(aiDoc.timeline)) && allowFallback) {
          aiDoc = await fetchJson<AiProgressDoc>('data/ai_progress.json', {
            noStore: true,
            cacheBust: true,
            timeoutMs: 8000,
          }).catch(() => null)
        }
        if (!stopped && aiDoc) applyAiDoc(aiDoc, false)
      }
    }
  }

  function startPolling() {
    if (stopped || pollTimer) return
    setMode('polling')
    void pollOnce()
    pollTimer = setInterval(() => {
      void pollOnce()
    }, pollIntervalMs)
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function closeSse() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (source) {
      source.close()
      source = null
    }
  }

  function connectSse() {
    if (stopped) return
    if (!enableSse || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      startPolling()
      return
    }
    if (window.location.hostname.endsWith('github.io')) {
      startPolling()
      return
    }
    closeSse()
    try {
      const es = new EventSource(sseUrl)
      source = es
      es.addEventListener('open', () => {
        stopPolling()
        setMode('sse')
      })
      es.addEventListener('wire', (evt) => {
        try {
          const parsed = JSON.parse((evt as MessageEvent<string>).data) as LiveWireDoc
          applyWireDoc(parsed, false)
        } catch {
          // Ignore malformed SSE payload
        }
      })
      es.addEventListener('ai_progress', (evt) => {
        try {
          const parsed = JSON.parse((evt as MessageEvent<string>).data) as AiProgressDoc
          applyAiDoc(parsed, false)
        } catch {
          // Ignore malformed SSE payload
        }
      })
      es.addEventListener('error', () => {
        closeSse()
        if (stopped) return
        startPolling()
        reconnectTimer = setTimeout(() => {
          if (!stopped && !(typeof document !== 'undefined' && document.hidden)) {
            connectSse()
          }
        }, 20_000)
      })
    } catch {
      startPolling()
    }
  }

  function onVisibilityChange() {
    if (stopped || typeof document === 'undefined') return
    if (document.hidden) {
      closeSse()
      stopPolling()
      setMode('paused')
    } else {
      void pollOnce()
      connectSse()
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  connectSse()

  return {
    seedFromDoc: (doc) => applyWireDoc(doc, true),
    seedAiFromDoc: (doc) => applyAiDoc(doc, true),
    getMode: () => mode,
    stop: () => {
      stopped = true
      closeSse()
      stopPolling()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    },
  }
}
