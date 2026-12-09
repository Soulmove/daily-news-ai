/**
 * Resolves static data & historical archive URLs.
 * Uses `VITE_DATA_BASE_URL` (e.g. https://data.mirrorinfo.xyz) when configured at build time,
 * cleanly falling back to relative `./` resolution on local dev or legacy single-host setups,
 * and automatically tripping over to the same-origin Worker R2 mirror (`/api/r2-mirror`)
 * when an external data host is blocked or times out on restricted networks.
 */

export const DATA_MIRROR_FALLBACK_SESSION_KEY = 'mirrorbrief_r2_fallback_until'
export const DEFAULT_DATA_MIRROR_TTL_MS = 600_000

let fallbackUntilMs = 0
let runtimePrimaryBaseOverride: string | null = null
let runtimeFallbackBaseOverride: string | null = null

function getViteEnv(): Record<string, string> | undefined {
  return (import.meta as unknown as { env?: Record<string, string> }).env
}

function getSafeSessionStorage(): Storage | null {
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage
  } catch {
    // Ignore restricted storage access
  }
  return null
}

function appendCacheBust(url: string, cacheBust: boolean): string {
  if (!cacheBust) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}_v=${Date.now()}`
}

export function setRuntimeDataBaseUrl(base: string | null): void {
  if (base === null) {
    runtimePrimaryBaseOverride = null
    return
  }
  runtimePrimaryBaseOverride = base.trim().replace(/\/+$/, '')
}

export function getDataBaseUrl(): string {
  if (runtimePrimaryBaseOverride !== null) {
    return runtimePrimaryBaseOverride
  }
  const raw = getViteEnv()?.VITE_DATA_BASE_URL
  if (raw && raw.trim()) {
    return raw.trim().replace(/\/+$/, '')
  }
  return ''
}

export function setRuntimeDataFallbackBaseUrl(base: string | null): void {
  if (base === null) {
    runtimeFallbackBaseOverride = null
    return
  }
  runtimeFallbackBaseOverride = base.trim().replace(/\/+$/, '')
}

export function getFallbackDataBaseUrl(): string {
  const primary = getDataBaseUrl()
  if (!primary || !/^https?:\/\//i.test(primary)) {
    return ''
  }
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    try {
      if (new URL(primary).origin === window.location.origin) {
        return ''
      }
    } catch {
      return ''
    }
  }

  const env = getViteEnv()
  const rawFallback =
    runtimeFallbackBaseOverride !== null
      ? runtimeFallbackBaseOverride
      : env?.VITE_DATA_FALLBACK_BASE_URL !== undefined
        ? env.VITE_DATA_FALLBACK_BASE_URL
        : '/api/r2-mirror'
  const cleanFallback = String(rawFallback || '').trim().replace(/\/+$/, '')
  if (!cleanFallback) return ''

  const apiBase = env?.VITE_API_BASE ? env.VITE_API_BASE.trim().replace(/\/+$/, '') : ''
  if (apiBase && cleanFallback.startsWith('/api/')) {
    return `${apiBase}${cleanFallback}`
  }
  return cleanFallback
}

export function isDataMirrorFallbackActive(nowMs = Date.now()): boolean {
  if (!getFallbackDataBaseUrl()) return false
  if (fallbackUntilMs > nowMs) return true
  const storage = getSafeSessionStorage()
  if (storage) {
    try {
      const raw = storage.getItem(DATA_MIRROR_FALLBACK_SESSION_KEY)
      if (raw) {
        const parsed = Number(raw)
        if (Number.isFinite(parsed) && parsed > nowMs) {
          fallbackUntilMs = parsed
          return true
        }
        storage.removeItem(DATA_MIRROR_FALLBACK_SESSION_KEY)
      }
    } catch {
      // Ignore storage errors
    }
  }
  fallbackUntilMs = 0
  return false
}

export function tripDataMirrorFallback(
  ttlMs = DEFAULT_DATA_MIRROR_TTL_MS,
  nowMs = Date.now(),
): void {
  if (!getFallbackDataBaseUrl()) return
  const until = nowMs + Math.max(1_000, ttlMs)
  fallbackUntilMs = Math.max(fallbackUntilMs, until)
  const storage = getSafeSessionStorage()
  if (storage) {
    try {
      storage.setItem(DATA_MIRROR_FALLBACK_SESSION_KEY, String(fallbackUntilMs))
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }
}

export function resetDataMirrorFallback(): void {
  fallbackUntilMs = 0
  const storage = getSafeSessionStorage()
  if (storage) {
    try {
      storage.removeItem(DATA_MIRROR_FALLBACK_SESSION_KEY)
    } catch {
      // Ignore storage errors
    }
  }
}

export function resolveFallbackDataUrl(relPath: string, cacheBust = false): string | null {
  const clean = relPath.replace(/^\/+/, '').replace(/^\.\//, '')
  const fallbackBase = getFallbackDataBaseUrl()
  if (!fallbackBase || !clean) return null
  return appendCacheBust(`${fallbackBase}/${clean}`, cacheBust)
}

export function resolveDataCandidateUrls(
  relPath: string,
  cacheBust = false,
): { primary: string; fallback: string | null; isMirrorPrimary: boolean } {
  const clean = relPath.replace(/^\/+/, '').replace(/^\.\//, '')
  const configuredBase = getDataBaseUrl()
  const directBase = configuredBase
    ? `${configuredBase}/${clean}`
    : typeof window !== 'undefined' && window.location
      ? new URL(clean, window.location.href).toString()
      : `./${clean}`
  const directUrl = appendCacheBust(directBase, cacheBust)
  const mirrorUrl = resolveFallbackDataUrl(clean, cacheBust)
  const validMirror = mirrorUrl && mirrorUrl !== directUrl ? mirrorUrl : null

  if (validMirror && isDataMirrorFallbackActive()) {
    return {
      primary: validMirror,
      fallback: null,
      isMirrorPrimary: true,
    }
  }
  return {
    primary: directUrl,
    fallback: validMirror,
    isMirrorPrimary: false,
  }
}

export function resolveDataUrl(relPath: string, cacheBust = false): string {
  return resolveDataCandidateUrls(relPath, cacheBust).primary
}
