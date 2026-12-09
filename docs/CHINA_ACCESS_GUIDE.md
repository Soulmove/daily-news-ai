# 镜信（MirrorBrief）国内免梯直连改造与接入规格书

> **文档归属**：1号员工（采集·周记·调度官）编制，供 **2号（Worker 后端）**、**3号（前端网页）** 与 **项目管理员** 对齐执行。  
> **现网基线**：2026-12-08（主站 `https://www.mirrorinfo.xyz` / `https://mirrorinfo.xyz` -> Cloudflare Pages `mirrorbrief`；API Worker `mirrorbrief-api` 绑定 `/api/*` 与 `/s/*`；R2 数据桶 `mirrorbrief-data` 绑定 `https://data.mirrorinfo.xyz`）。

---

## 一、国内访问故障根因诊断（基于代码实测）

1. **双域叠加导致失败率翻倍（页面通了数据也挂）**：
   - `mirrorinfo.xyz`、`www.mirrorinfo.xyz`、`data.mirrorinfo.xyz` 目前均走 Cloudflare Free 国际 Anycast IP，在中国大陆三网晚高峰普遍存在丢包、TCP 重传或 SNI/TLS 阻断。
   - `.github/workflows/deploy_cloudflare.yml:201` 在构建前端时写死 `VITE_DATA_BASE_URL=https://data.mirrorinfo.xyz`。
   - `web/src/core/dataBase.ts:14-25` 的 `resolveDataUrl()` 直接拼接 `${VITE_DATA_BASE_URL}/${clean}`，没有任何同域兜底切换。
   - `web/src/core/fetcher.ts:37-56` 的 `fetchJson()` 每次请求最长等 `12000ms`（12 秒）且失败即抛错，不自动切换备用地址；而 `auth.ts:377`、`quotesStore.ts:177`、`wireStream.ts:186,212`、`BriefingApp.vue:4092-4093` 更是绕过 `fetchJson` 直接 `fetch(resolveDataUrl(...))`。只要 `data.mirrorinfo.xyz` 握手卡死或重置，全站首屏即呈空白或卡死 12 秒以上。
2. **Service Worker 导航无超时，弱网下转圈白屏**：
   - `sw.js:41-54`（及 `web/public/sw.js`）对 HTML 导航执行 `fetch(req, { cache: 'no-store' })` 时没有设置 `AbortController` 超时。在丢包但未立即断链的网络下，请求会一直挂起直到系统超时，无法快速回退离线缓存壳。
3. **客户端 BYOK 直连 Google API 国内必不通**：
   - `web/src/core/qa.ts:388` 在浏览器端直连 `https://generativelanguage.googleapis.com/v1beta/...`。该域名在中国大陆无法直连；而服务端 Worker `POST /api/qa/ask`（`worker/src/routes/appRoutes.ts:739`）运行在 Cloudflare 边缘可直接访问 Gemini。
4. **外链含 `news.google.com/rss/articles/...`**：
   - Google News 聚合原文跳转链路在国内打不开，前端需避免误导为可直连原文，提供优雅标注或直链源优先展示。

---

## 二、诚实路线对比：「零成本过渡方案」vs「彻底治本域名/加速路线」

> **诚实声明**：任何**纯代码层改造**都无法改变 `Cloudflare Free 国际 Anycast IP` 在大陆骨干网国际出口偶尔丢包的物理事实。以下两条路线分工明确，建议 **先落地路线 A 止血，再视预算上线路线 B1 或 B2 治本**。

| 维度 | 路线 A：零成本同域自愈过渡（立即可做） | 路线 B1：免备案亚太优化反代（独立接入域） | 路线 B2：ICP 备案 + 国内 CDN（彻底治本） |
|---|---|---|---|
| **月度成本** | **\$0 / 月** | 约 ¥20–¥60 / 月（香港 CN2 GIA / 新加坡优化轻量云 或 EdgeOne 国际版） | 域名年费 ¥35–¥60 + 国内 CDN 免费/按量额度（约 ¥0–¥30/月） |
| **域名与备案要求** | 无需新域名、无需备案 | 无需备案，沿用 `mirrorinfo.xyz` | **必须有可备案域名**（`.cn`/`.com` 等，`.xyz` 需查工信部最新支持名录与实名）+ **个人非经营性 ICP 备案（约 10–20 天）** |
| **DNS / 部署架构** | 保持 Cloudflare 全托管；Worker 新增 `/api/r2-mirror/*` 同域代读 R2；前端毫秒熔断降级 + SW 超时保护 + CF 开启 HTTP/3 与 0-RTT | **保留 `mirrorinfo.xyz` 在 Cloudflare 橙云托管**；在 Cloudflare DNS 新增独立**灰云子域 `cn.mirrorinfo.xyz`** 指向上游香港/新加坡优化节点反代回源 `https://mirrorinfo.xyz`（反代 `/api/*` 与 Pages 静态资源，Worker `ALLOWED_ORIGINS` 追加 `https://cn.mirrorinfo.xyz`） | 主域或国内专用域（如 `mirrorinfo.cn`）CNAME 接入阿里云 ESA / DCDN 或腾讯云 EdgeOne 国内版回源，配合同域 `/api/r2-mirror/*` |
| **国内真实可达性** | **明显改善但不承诺 100%**：消除双域叠加挂起与 12s 白屏；一次连上 `mirrorinfo.xyz` 后全站 100% 走同域复用 HTTP/2/3 连接 | **90%–98% 稳定秒开**：绕开 CF Free 国际绕美/丢包节点，晚高峰显著稳定 | **99.9% 全国三网毫秒直连**：国内边缘节点就近接入，彻底消除跨境丢包与 TLS 阻断 |
| **关键避坑** | 切勿把无鉴权内部遥测文件暴露给 `/api/r2-mirror/*` | **绝不能把主域 `mirrorinfo.xyz` NS 迁离 Cloudflare**，否则现有 `/api/*` 与 `/s/*` Worker 路由及 `wrangler` 部署会直接失效 | 本站为资讯聚合 + AI 分析平台，公开开放需注意国内合规要求，**建议国内接入点配合 `invite_only` 或 `private_gate` 使用** |

---

## 三、写死跨端接口契约 — 2号员工（Cloudflare Worker `worker/`）

### 3.1 新增同域 R2 只读镜像接口：`GET /api/r2-mirror/*` & `HEAD /api/r2-mirror/*`

- **挂载位置**：`worker/src/routes/appRoutes.ts`（`publicAndCoreRoutes`，实际生效路径为 `/api/r2-mirror/*`）。
- **读取方式**：直接从绑定 `c.env.R2_DATA.get(objectKey)` 读取对象（`HEAD` 可用 `c.env.R2_DATA.head(objectKey)`），**严禁产生任何 D1 写入或额外外网 `fetch()`**。
- **访问控制（`private_gate` 联动）**：
  - **严禁**将 `/api/r2-mirror/*` 加入 `worker/src/index.ts` 的 `PRIVATE_GATE_PUBLIC_ALLOWLIST`。
  - 当 `SITE_ACCESS_MODE=private_gate` 且未登录时，沿用全局中间件返回 `401`；当为 `invite_only` 或 `public`（或已登录用户）时正常放行。
- **`/api/public/access-config` 非破坏扩充**：
  - 在 `GET /api/public/access-config` 返回 JSON 中**新增**可选字段 `"data_fallback_base_url": "/api/r2-mirror"`，原有字段（`access_mode`、`login_required`、`invite_required`、`site_url`、`data_base_url`）保持不变。

### 3.2 严格路径规范化、白名单与黑名单

对 `GET /api/r2-mirror/<rawKey>` 去掉前缀 `/api/r2-mirror/`（忽略 query string）后，必须按以下顺序校验：

1. **防路径遍历与字符集清洗（不通过直接返回 `400 Bad Request`）**：
   - 先做**单次** `decodeURIComponent`（若抛出 `URIError` 返回 `400`）；
   - 去掉开头的 `/` 与 `./`；
   - 若长度为 0 或超过 `180` 字符，或包含 `..`、`\`、`//`、控制字符 / `\0`、或含 `%`（防二次编码绕过），返回 `400`；
   - 必须匹配正则 `^[A-Za-z0-9][A-Za-z0-9/_.-]*$`，否则返回 `400`。
2. **显式敏感文件黑名单（命中直接返回 `403 Forbidden`）**：
   - `data/gemini_quota_state.json`
   - `data/ai_usage_telemetry.json`
   - 注：上述两份遥测仅由管理员接口 `worker/src/aiTelemetry.ts` 通过内部 `R2_DATA` 绑定读取，严禁匿名镜像暴露。
3. **扩展名白名单（不通过返回 `403 Forbidden`）**：
   - 仅允许以 `.json`、`.xml`、`.ics` 结尾（对应 Content-Type 分别为 `application/json; charset=utf-8`、`application/xml; charset=utf-8`、`text/calendar; charset=utf-8`）。
4. **路径前缀与精确根文件白名单（不通过返回 `403 Forbidden`）**：
   - **允许的目录前缀**：
     - `data/`
     - `archives/smart/`
     - `archives/raw/`
     - `history/`
   - **允许的根目录精确文件名**：
     - `analysis_finance.json`、`analysis_global.json`、`analysis_tech.json`、`analysis_general.json`
     - `comments_finance.json`、`comments_global.json`、`comments_tech.json`、`comments_general.json`
     - `data_finance.json`、`data_global.json`、`data_tech.json`、`data_general.json`
     - `feed.xml`
   - 其他任何 R2 Key（如隐藏配置或未来临时文件）一律 `403`。

### 3.3 边缘缓存、ETag / 304 与响应头约定

1. **Edge Cache Key 规范化（防止 `?_v=...` 缓存击穿）**：
   - 前端会传 `?_v=<timestamp>` 强制破除浏览器缓存。Worker 使用 `caches.default`（沿用 `worker/src/quotes.ts` 的 `getDefaultEdgeCache()`）时：
   - 当请求**不带** `?_v=`（正常访问）：Edge Cache Key 固定为 `https://r2-mirror.internal/${objectKey}`，先查 `cache.match(cacheReq)`；
   - 当请求**显式携带** `?_v=`（用户点击刷新 / `forceFresh`）：跳过 `cache.match` 直接回源读取最新 `c.env.R2_DATA.get(objectKey)`，并在非 `private_gate` 模式下顺带 `ctx.waitUntil(cache.put(cacheReq, ...))` 更新共享边缘缓存（但绝不把 `_v=` 参数写入 Cache Key，避免边缘缓存碎片化）。
2. **分级 `Cache-Control` 策略**：
   - 若 `c.get('accessMode') === 'private_gate'`：强制响应头 `Cache-Control: private, no-store`，且**禁止写入** `caches.default` 公共缓存。
   - 否则（`invite_only` / `public`）：
     - 时间戳归档文件（匹配 `^archives/(smart|raw)/20\d{2}-\d{2}-\d{2}.*\.json$`）：`public, max-age=31536000, immutable`
     - 高频快讯（`data/live_wire_edge.json`）：`public, max-age=20`
     - 其余活跃数据（`data/manifest.json`、`data/weekly_digest.json`、`data/*.json`、根目录 JSON、`feed.xml`、`history/*.json`、`archives/*/index.json`）：`public, max-age=30`
3. **ETag 与 `304 Not Modified`**：
   - 从 R2 对象元数据提取 `etag = obj.httpEtag || (obj.etag ? `"${obj.etag}"` : '')` 并随响应返回 `ETag`。
   - 若请求头 `If-None-Match` 与 `etag` 匹配（需兼容弱标签 `W/` 与引号归一化比较），返回 `304 Not Modified`（空响应体，保留 `ETag`、`Cache-Control`、`X-MirrorBrief-Source`、`X-MirrorBrief-Cache`）。
4. **标准响应头与状态码汇总**：
   - 必带响应头：`Content-Type`、`ETag`（若存在）、`Cache-Control`、`X-MirrorBrief-Source: r2-mirror`、`X-MirrorBrief-Cache: HIT | MISS | BYPASS`、`X-Content-Type-Options: nosniff`。
   - 状态码：`200`（命中文件）、`304`（ETag 命中）、`400`（非法路径/遍历字符）、`401`（`private_gate` 未登录）、`403`（不在白名单或命中黑名单）、`404`（R2 中对象不存在，JSON `{"detail":"Object not found","key":...}`）。

---

## 四、写死跨端接口契约 — 3号员工（前端 `web/` 与 `sw.js`）

### 4.1 `web/src/core/dataBase.ts`：双源解析 + 全局熔断器

1. **环境变量约定**：
   - `VITE_DATA_BASE_URL`：主数据源（线上默认 `https://data.mirrorinfo.xyz`；若运维决定完全同域，只需在部署时设为 `"/api/r2-mirror"` 即可零改代码生效）。
   - `VITE_DATA_FALLBACK_BASE_URL`：可选环境变量，默认 `"/api/r2-mirror"`（同域相对路径）。
2. **核心导出函数契约**：
   - `getDataBaseUrl(): string`：保留现有签名（向后兼容）。
   - `getFallbackDataBaseUrl(): string`：当主源为外部绝对域（如 `https://data.mirrorinfo.xyz`）且未与当前同源时，返回 `VITE_DATA_FALLBACK_BASE_URL || '/api/r2-mirror'`；若 `VITE_DATA_BASE_URL` 本身已经是同域相对路径（如 `"/api/r2-mirror"` 或空字符串），返回 `""`（无需二次兜底）。
   - `isDataMirrorFallbackActive(): boolean` & `tripDataMirrorFallback(ttlMs = 600_000): void` & `resetDataMirrorFallback(): void`：
     - 使用**模块内存时间戳 + `sessionStorage['mirrorbrief_r2_fallback_until']`** 记录 10 分钟熔断窗口（`600_000 ms`）。
     - 在熔断激活期内，`resolveDataUrl(relPath, cacheBust)` **0ms 直接返回**同域兜底 URL（例如 `/api/r2-mirror/data/manifest.json`），让整站并发的 10+ 个 JSON 请求不再傻等 `data.mirrorinfo.xyz` 超时！
   - `resolveDataCandidateUrls(relPath, cacheBust = false): { primary: string; fallback: string | null }`：返回精确主 URL 与兜底 URL（熔断激活时把兜底地址提前为 `primary`，`fallback` 置 `null` 或保留主地址）。

### 4.2 `web/src/core/fetcher.ts` 与直调点改造：毫秒级自动切换

1. **首包极速故障切换 / 错峰竞速（Hedge）**：
   - 将单次 `fetchJson` 默认外域超时从 `12000ms` 降至 **`3000ms`**（当存在同域兜底时；若无兜底或已切换同域兜底，保持合理超时 `8000ms`–`12000ms`）。
   - 当存在 `fallback` URL（同域 `/api/r2-mirror/...`）时，推荐实现**错峰 Hedge 或快速切换**：
     - 主源发起请求，若主源在 **0–300ms 内发生网络错误 / TLS Reset**（`TypeError` / `Failed to fetch`），**立刻**改用 `fallback` 请求并调用 `tripDataMirrorFallback()`；
     - 若主源遭遇国内黑洞丢包一直挂起超过 **`1500ms`**（可通过内部定时器触发同域 `fallback` 请求与主源竞速，谁先成功取谁，最多在 1.5–2.5 秒内首屏出数，而不是死等 12 秒！）；只要 `fallback` 胜出且成功，即调用 `tripDataMirrorFallback(600_000)` 锁定同域镜像 10 分钟。
   - **严格防误熔断红线**：当主源返回明确 HTTP 状态码 **`404`、`401`、`403`、`400`**（说明 TCP/TLS 连通正常，只是文件不存在或未登录），**绝对禁止触发 `tripDataMirrorFallback()`**！仅当网络异常、`AbortError` 超时或 `5xx` 边缘故障时才触发兜底与熔断。
   - 保留 `401` 透传处理：若同域 `/api/r2-mirror/*` 返回 `401`（`private_gate` 未登录），正常按未授权向上抛出给登录门禁处理，不要当成网络断线死循环重试。
2. **必须统一走统一数据拉取器 / 双源切换的 4 处直调点**：
   - `web/src/core/auth.ts:377`：`data/editorial_overrides.json`
   - `web/src/core/quotesStore.ts:177`：`data/market_quotes.json`
   - `web/src/core/wireStream.ts:186` & `:212`：`data/live_wire.json`、`data/ai_progress.json`
   - `web/src/pages/BriefingApp.vue:4092-4093`：传入 `directWireUrl`、`directAiUrl` 时须跟随 `isDataMirrorFallbackActive()`（或使用会动态重算的函数/getter，切忌页面初始化时固化死 `data.mirrorinfo.xyz` 后不再切换）。
   - `web/src/pages/AndroidDevApp.vue:503` 的 `./feed.xml` 健康检查路径建议保留同域自检或适配 `/api/r2-mirror/feed.xml`。

### 4.3 `sw.js` 与 `web/public/sw.js` 弱网防卡死

- 对导航请求（`req.mode === 'navigate' || pathname.endsWith('.html') || pathname.endsWith('/')`）：
  - 保留“优先在线取最新 HTML，避免 hash 资源错配”的设计，但**必须包一层 `AbortController` 超时（`3500ms`）**：超时后立即 `.catch(() => caches.match(req))` 返回缓存页面（若缓存也没有再给出清晰离线提示），避免国内丢包时白屏转圈几十秒。
- 对 `pathname.includes('/api/')` 继续保持 `return`（不拦截不缓存 `/api/r2-mirror/*`，由 Worker + Edge Cache + 浏览器 HTTP 缓存控制）。
- 同步修改根目录 `sw.js` 与 `web/public/sw.js`，保持两处一致。

### 4.4 `web/src/core/qa.ts` 与 Google 外链降级

- **`web/src/core/qa.ts:388`（BYOK Gemini 直连）**：
  - 在国内无梯子环境下，浏览器直连 `generativelanguage.googleapis.com` 必然超时/失败。
  - 前端 UI 与 `callLiveLlmQa` 应对 Gemini 直连增加清晰超时（如 `8000ms`）与国内网络提示文案：若失败，明确告知“当前网络无法直连 Google Gemini，已建议切换站内免费/会员服务端问答（走 `/api/qa/ask`）或改用国内可直连的 OpenAI 兼容接口 Base URL”。
- **`news.google.com` 外链**：
  - 在事件来源列表中识别 `news.google.com` 链接，国内访客点击前显示醒目的外媒聚合标识或优先把直连媒体链接排在首位（不破坏现有数据结构）。

---

## 五、需要管理员本人在后台操作的傻瓜清单（Cloudflare / Spaceship / GitHub）

> 请严格按以下顺序核对，**非必要不要迁移主域名 NS**！

### 5.1 Cloudflare 后台操作（Zone：`mirrorinfo.xyz`）

1. **打开免费提速开关（Zone `mirrorinfo.xyz` -> Speed -> Optimization -> Protocol Optimization）**：
   - 开启 **HTTP/3 (with QUIC)**（对国内运营商丢包链路改善最明显）。
   - 开启 **0-RTT Connection Resumption**。
   - 开启 **Brotli**（`Content Optimization`）。
   - 开启 **Early Hints**（若可用），以及 `SSL/TLS -> Edge Certificates` 确认 **TLS 1.3** 为开启状态。
2. **确认 `data.mirrorinfo.xyz` 与 Pages 绑定状态（无需新建额外付费组件）**：
   - 在 `R2 -> mirrorbrief-data -> Settings -> Custom Domains` 确认 `data.mirrorinfo.xyz` 状态为 `Active`。
   - 等 2号员工上线 `/api/r2-mirror/*`、3号员工上线前端兜底后，国内用户即使直连 `data.mirrorinfo.xyz` 失败，也会在 1.5–2.5 秒内自动无感切换到 `mirrorinfo.xyz/api/r2-mirror/*`（单连接复用）。
3. **（已部署外部 Cron 后必做）配置三路精准定时 Worker**：
   - 按 [`docs/SCHEDULING.md`](SCHEDULING.md) 第 3 节新建 `mirrorbrief-cron-dispatcher`，配置 Secret `GITHUB_TOKEN` 与单 Cron Trigger `*/15 * * * *`。

### 5.2 GitHub 后台操作（仓库：`Soulmove/daily-news-ai`）

1. **（仅部署外部 Cron 需要）生成 Fine-grained PAT**：
   - 路径：`GitHub 右上角头像 -> Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens -> Generate new token`。
   - Repository access：选 `Only select repositories` -> `Soulmove/daily-news-ai`。
   - Repository permissions：只开 `Actions: Read and write` 和 `Contents: Read and write`，其余全部留 `No access`。
2. **GitHub Actions 构建环境变量（可选一刀切同域模式）**：
   - 当前 `.github/workflows/deploy_cloudflare.yml:201` 配置为 `VITE_DATA_BASE_URL: https://data.mirrorinfo.xyz`（适合海外直连 R2 + 国内自动切 `/api/r2-mirror`）。
   - **如果希望国内访客首屏 0ms 不做任何 `data.mirrorinfo.xyz` 探测**，可直接在 `deploy_cloudflare.yml`（由 4号发布官修改）将 `VITE_DATA_BASE_URL` 改为 `/api/r2-mirror`，全站所有静态 JSON 统一经由 Cloudflare Worker 同域缓存出数（注意会略微增加 Worker 请求数，但免费额度每日 10 万次通常充裕）。

### 5.3 Spaceship（域名注册商）重要避坑提醒

1. **路线 A 与路线 B1 下：Spaceship 后台什么都不用改！**
   - 保持 `mirrorinfo.xyz` 的 Nameserver（NS）继续指向 Cloudflare。**千万不要在 Spaceship 把 NS 切回 Spaceship 默认解析或国内 DNS**，否则你在 Cloudflare 配的 Pages、Worker `/api/*` 路由、`wrangler` 自动部署、SSL 证书会全部中断。
2. **仅当未来启用路线 B1（香港/新加坡轻量云反代）时**：
   - 在 **Cloudflare DNS** 添加一条 `cn.mirrorinfo.xyz` 的 `A`（或 `CNAME`）记录指向你的亚太优化反代节点，**云朵务必点成灰色（DNS Only，不走 Cloudflare 代理）**；
   - 在反代节点上回源 `https://mirrorinfo.xyz`（透传 `Host: mirrorinfo.xyz` 或在 `worker/wrangler.toml` 的 `ALLOWED_ORIGINS` 追加 `https://cn.mirrorinfo.xyz`），即可实现国内用户访问 `https://cn.mirrorinfo.xyz` 走亚太优质线路，海外用户继续访问 `https://www.mirrorinfo.xyz`。
3. **仅当未来启用路线 B2（国内备案 CDN）时**：
   - 建议额外注册一枚国内可备案域名（如 `.cn` / `.com`），完成实名与个人 ICP 备案后接入国内 CDN，再将 `ALLOWED_ORIGINS` 追加该国内域名即可，原 `mirrorinfo.xyz` 海外站点可永久并存。
