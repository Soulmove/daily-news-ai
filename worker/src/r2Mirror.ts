import { getDefaultEdgeCache, safeWaitUntil, type WaitUntilHost } from './quotes'
import type { AccessMode } from './types'

export const R2_MIRROR_ROUTE_PREFIX = '/api/r2-mirror/'
export const R2_MIRROR_CACHE_ORIGIN = 'https://mirrorinfo.xyz/__edge_cache/r2_mirror_v1/'

export const R2_MIRROR_BLOCKLIST = new Set<string>([
  'data/gemini_quota_state.json',
  'data/ai_usage_telemetry.json',
])

export const R2_MIRROR_ALLOWED_PREFIXES = [
  'data/',
  'archives/smart/',
  'archives/raw/',
  'history/',
] as const

export const R2_MIRROR_ALLOWED_ROOT_FILES = new Set<string>([
  'analysis_finance.json',
  'analysis_global.json',
  'analysis_tech.json',
  'analysis_general.json',
  'comments_finance.json',
  'comments_global.json',
  'comments_tech.json',
  'comments_general.json',
  'data_finance.json',
  'data_global.json',
  'data_tech.json',
  'data_general.json',
  'feed.xml',
])

export const R2_MIRROR_EXT_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.ics': 'text/calendar; charset=utf-8',
}

const IMMUTABLE_ARCHIVE_RE = /^archives\/(smart|raw)\/20\d{2}-\d{2}-\d{2}.*\.json$/
const VALID_KEY_CHARSET_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export interface MirrorRouteContext extends WaitUntilHost {
  req: {
    url: string
    method: string
    header: (name: string) => string | undefined
  }
  env: {
    R2_DATA: R2Bucket
  }
  get: (key: 'accessMode') => AccessMode
}

export function extractRawMirrorKeyFromUrl(reqUrl: string): string {
  let rawPath = ''
  const absMatch = reqUrl.match(/^https?:\/\/[^/?#]+(\/[^?#]*)/i)
  if (absMatch) {
    rawPath = absMatch[1]
  } else {
    const relMatch = reqUrl.match(/^(\/[^?#]*)/)
    if (relMatch) {
      rawPath = relMatch[1]
    } else {
      try {
        rawPath = new URL(reqUrl).pathname
      } catch {
        return ''
      }
    }
  }
  if (rawPath === '/api/r2-mirror') return ''
  if (rawPath.startsWith(R2_MIRROR_ROUTE_PREFIX)) {
    return rawPath.slice(R2_MIRROR_ROUTE_PREFIX.length)
  }
  return ''
}

export function parseAndValidateR2MirrorKey(
  rawKey: string,
): { ok: true; key: string; contentType: string } | { ok: false; status: 400 | 403; detail: string } {
  if (!rawKey || CONTROL_CHAR_RE.test(rawKey)) {
    return { ok: false, status: 400, detail: 'Invalid mirror object key' }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(rawKey)
  } catch {
    return { ok: false, status: 400, detail: 'Malformed percent-encoding in mirror key' }
  }

  if (
    CONTROL_CHAR_RE.test(decoded) ||
    decoded.includes('..') ||
    decoded.includes('\\') ||
    decoded.includes('//') ||
    decoded.includes('%')
  ) {
    return { ok: false, status: 400, detail: 'Invalid path characters in mirror key' }
  }

  const key = decoded.replace(/^\/+/, '').replace(/^(?:\.\/)+/, '')
  if (!key || key.length > 180 || /(?:^|\/)\.(?:\/|$)/.test(key) || !VALID_KEY_CHARSET_RE.test(key)) {
    return { ok: false, status: 400, detail: 'Invalid mirror object key format' }
  }

  if (R2_MIRROR_BLOCKLIST.has(key.toLowerCase())) {
    return { ok: false, status: 403, detail: 'Forbidden mirror key' }
  }

  let contentType = ''
  for (const [ext, mime] of Object.entries(R2_MIRROR_EXT_MIME)) {
    if (key.endsWith(ext)) {
      contentType = mime
      break
    }
  }
  if (!contentType) {
    return { ok: false, status: 403, detail: 'File extension not allowed' }
  }

  const allowedPath =
    R2_MIRROR_ALLOWED_ROOT_FILES.has(key) ||
    R2_MIRROR_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))
  if (!allowedPath) {
    return { ok: false, status: 403, detail: 'Path not allowed' }
  }

  return { ok: true, key, contentType }
}

export function buildMirrorCacheKey(objectKey: string): string {
  return `${R2_MIRROR_CACHE_ORIGIN}${objectKey}`
}

export function resolveMirrorCacheControl(objectKey: string, accessMode: AccessMode): string {
  if (accessMode === 'private_gate') {
    return 'private, no-store'
  }
  if (IMMUTABLE_ARCHIVE_RE.test(objectKey)) {
    return 'public, max-age=31536000, immutable'
  }
  if (objectKey === 'data/live_wire_edge.json') {
    return 'public, max-age=20'
  }
  return 'public, max-age=30'
}

export function extractR2Etag(obj: { httpEtag?: string; etag?: string }): string {
  const httpEtag = typeof obj.httpEtag === 'string' ? obj.httpEtag.trim() : ''
  if (httpEtag) return httpEtag
  const rawEtag = typeof obj.etag === 'string' ? obj.etag.trim().replace(/^"|"$/g, '') : ''
  return rawEtag ? `"${rawEtag}"` : ''
}

function normalizeEtagToken(raw: string): string {
  return raw.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
}

export function matchesIfNoneMatch(headerVal: string | null | undefined, etag: string): boolean {
  if (!headerVal || !etag) return false
  const target = normalizeEtagToken(etag)
  if (!target) return false
  for (const part of headerVal.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    if (normalizeEtagToken(token) === target) return true
  }
  return false
}

function cancelBodySafely(body: unknown): void {
  if (body && typeof (body as { cancel?: unknown }).cancel === 'function') {
    try {
      const res = (body as { cancel: () => Promise<void> }).cancel()
      if (res && typeof res.catch === 'function') {
        void res.catch(() => undefined)
      }
    } catch {
      // Ignore stream cancel errors
    }
  }
}

export async function handleR2MirrorRequest(c: MirrorRouteContext): Promise<Response> {
  const accessMode = c.get('accessMode')
  const isPrivateGate = accessMode === 'private_gate'
  const isHead = c.req.method === 'HEAD'

  const parsed = parseAndValidateR2MirrorKey(extractRawMirrorKeyFromUrl(c.req.url))
  if (!parsed.ok) {
    return new Response(isHead ? null : JSON.stringify({ detail: parsed.detail }), {
      status: parsed.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': isPrivateGate ? 'private, no-store' : 'no-store',
        'X-MirrorBrief-Source': 'r2-mirror',
        'X-MirrorBrief-Cache': 'BYPASS',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  const { key, contentType } = parsed
  let hasVersionParam = false
  try {
    hasVersionParam = new URL(c.req.url).searchParams.has('_v')
  } catch {
    hasVersionParam = false
  }
  const ifNoneMatch = c.req.header('if-none-match')
  const cacheControl = resolveMirrorCacheControl(key, accessMode)
  const cache = isPrivateGate ? null : getDefaultEdgeCache()
  const cacheReq = new Request(buildMirrorCacheKey(key), { method: 'GET' })

  if (cache && !hasVersionParam) {
    try {
      const hit = await cache.match(cacheReq)
      if (hit) {
        const hitEtag = hit.headers.get('etag') || ''
        const headers = new Headers({
          'Cache-Control': cacheControl,
          'X-MirrorBrief-Source': 'r2-mirror',
          'X-MirrorBrief-Cache': 'HIT',
          'X-Content-Type-Options': 'nosniff',
        })
        if (hitEtag) {
          headers.set('ETag', hitEtag)
        }
        if (matchesIfNoneMatch(ifNoneMatch, hitEtag)) {
          cancelBodySafely(hit.body)
          return new Response(null, { status: 304, headers })
        }
        headers.set('Content-Type', hit.headers.get('content-type') || contentType)
        if (isHead) {
          const hitLen = hit.headers.get('content-length')
          if (hitLen) headers.set('Content-Length', hitLen)
          cancelBodySafely(hit.body)
          return new Response(null, { status: 200, headers })
        }
        return new Response(hit.body, { status: 200, headers })
      }
    } catch {
      // Ignore cache lookup failures and fall back to R2
    }
  }

  const cacheStatus = isPrivateGate || hasVersionParam ? 'BYPASS' : 'MISS'

  if (isHead) {
    const headObj =
      typeof c.env.R2_DATA.head === 'function'
        ? await c.env.R2_DATA.head(key)
        : await c.env.R2_DATA.get(key)
    if (!headObj) {
      return new Response(null, {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': isPrivateGate ? 'private, no-store' : 'no-store',
          'X-MirrorBrief-Source': 'r2-mirror',
          'X-MirrorBrief-Cache': cacheStatus,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    const maybeBodyObj = headObj as { body?: unknown }
    if ('body' in maybeBodyObj) {
      cancelBodySafely(maybeBodyObj.body)
    }
    const etag = extractR2Etag(headObj)
    const headers = new Headers({
      'Cache-Control': cacheControl,
      'X-MirrorBrief-Source': 'r2-mirror',
      'X-MirrorBrief-Cache': cacheStatus,
      'X-Content-Type-Options': 'nosniff',
    })
    if (etag) {
      headers.set('ETag', etag)
    }
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers })
    }
    headers.set('Content-Type', contentType)
    if (typeof headObj.size === 'number') {
      headers.set('Content-Length', String(headObj.size))
    }
    return new Response(null, { status: 200, headers })
  }

  const obj = await c.env.R2_DATA.get(key)
  if (!obj) {
    return new Response(JSON.stringify({ detail: 'Object not found', key }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': isPrivateGate ? 'private, no-store' : 'no-store',
        'X-MirrorBrief-Source': 'r2-mirror',
        'X-MirrorBrief-Cache': cacheStatus,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  const etag = extractR2Etag(obj)
  const cacheHeaders = new Headers({
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-MirrorBrief-Source': 'r2-mirror',
    'X-Content-Type-Options': 'nosniff',
  })
  if (etag) {
    cacheHeaders.set('ETag', etag)
  }

  const clientHeaders = new Headers(cacheHeaders)
  clientHeaders.set('X-MirrorBrief-Cache', cacheStatus)

  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    if (cache) {
      const cacheResp = new Response(obj.body as unknown as BodyInit, {
        status: 200,
        headers: cacheHeaders,
      })
      await safeWaitUntil(c, cache.put(cacheReq, cacheResp))
    } else {
      cancelBodySafely(obj.body)
    }
    const notModifiedHeaders = new Headers({
      'Cache-Control': cacheControl,
      'X-MirrorBrief-Source': 'r2-mirror',
      'X-MirrorBrief-Cache': cacheStatus,
      'X-Content-Type-Options': 'nosniff',
    })
    if (etag) {
      notModifiedHeaders.set('ETag', etag)
    }
    return new Response(null, { status: 304, headers: notModifiedHeaders })
  }

  if (cache) {
    const baseResp = new Response(obj.body as unknown as BodyInit, {
      status: 200,
      headers: cacheHeaders,
    })
    const cacheResp = baseResp.clone()
    await safeWaitUntil(c, cache.put(cacheReq, cacheResp))
    return new Response(baseResp.body, {
      status: 200,
      headers: clientHeaders,
    })
  }

  return new Response(obj.body as unknown as BodyInit, {
    status: 200,
    headers: clientHeaders,
  })
}
