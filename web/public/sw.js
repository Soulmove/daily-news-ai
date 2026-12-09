const SW_VERSION = 'v2'
const SHELL_CACHE = 'mirrorbrief-shell-' + SW_VERSION
const DATA_CACHE = 'mirrorbrief-data-' + SW_VERSION
const NAV_TIMEOUT_MS = 3500
const DATA_TIMEOUT_MS = 4500

function fetchWithTimeout(req, init, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(req, init)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const opts = Object.assign({}, init, { signal: controller.signal })
  return fetch(req, opts).finally(() => {
    clearTimeout(timer)
  })
}

async function matchCachedFallback(req, isNavigate) {
  const direct = await caches.match(req)
  if (direct) return direct
  const ignored = await caches.match(req, { ignoreSearch: true })
  if (ignored) return ignored
  if (isNavigate) {
    const indexCached = (await caches.match('./index.html')) || (await caches.match('./'))
    if (indexCached) return indexCached
  }
  return undefined
}

function buildOfflineHtmlResponse() {
  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<title>镜信 · 离线或弱网等待</title>',
    '<style>',
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;background:#f5f5f7;color:#1d1d1f;}',
    '.card{max-width:400px;width:100%;background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:16px;padding:24px;box-sizing:border-box;}',
    'h1{margin:0 0 8px;font-size:18px;font-weight:700;}',
    'p{margin:0 0 18px;font-size:13px;line-height:1.6;color:#52525b;}',
    'button{appearance:none;border:0;border-radius:10px;background:#007aff;color:#fff;font-size:13px;font-weight:600;padding:10px 16px;cursor:pointer;}',
    '@media (prefers-color-scheme:dark){body{background:#0b0f17;color:#f5f5f7;}.card{background:#131823;border-color:rgba(255,255,255,.1);}p{color:#a1a1aa;}}',
    '</style>',
    '</head>',
    '<body>',
    '<div class="card">',
    '<h1>网络连接较慢或暂不可用</h1>',
    '<p>页面请求在 3.5 秒内未收到响应，且当前设备尚无离线页面缓存。请检查网络后重试。</p>',
    '<button type="button" onclick="location.reload()">重新加载</button>',
    '</div>',
    '</body>',
    '</html>',
  ].join('')
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      Promise.all(
        ['./icon.svg', './manifest.webmanifest', './index.html', './'].map((u) =>
          cache.add(u).catch(() => {}),
        ),
      ),
    ),
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== DATA_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return

  const pathname = url.pathname
  // Never intercept backend API requests (including /api/r2-mirror/*)
  if (pathname.includes('/api/')) {
    return
  }

  // Always fetch HTML navigations fresh with a strict 3.5s timeout so slow networks fall back cleanly to cache
  if (req.mode === 'navigate' || pathname.endsWith('.html') || pathname.endsWith('/')) {
    event.respondWith(
      fetchWithTimeout(req, { cache: 'no-store' }, NAV_TIMEOUT_MS)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone()
            caches.open(DATA_CACHE).then((cache) => cache.put(req, clone)).catch(() => {})
          }
          return res
        })
        .catch(() =>
          matchCachedFallback(req, true).then((cached) => cached || buildOfflineHtmlResponse()),
        ),
    )
    return
  }

  const isDynamicData =
    pathname.endsWith('.json') ||
    pathname.endsWith('.xml') ||
    pathname.endsWith('.ics')

  if (isDynamicData) {
    event.respondWith(
      fetchWithTimeout(req, { cache: 'no-cache' }, DATA_TIMEOUT_MS)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone()
            caches.open(DATA_CACHE).then((cache) => cache.put(req, clone)).catch(() => {})
          }
          return res
        })
        .catch(() =>
          matchCachedFallback(req, false).then(
            (cached) =>
              cached ||
              new Response(JSON.stringify({ detail: 'Offline or request timeout' }), {
                status: 503,
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'no-store',
                },
              }),
          ),
        ),
    )
    return
  }

  // Immutable hashed assets: cache-first ONLY for valid 200 responses
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached
      return fetch(req).then((res) => {
        if (res.ok && pathname.includes('/assets/')) {
          const clone = res.clone()
          caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => {})
        }
        return res
      })
    }),
  )
})
