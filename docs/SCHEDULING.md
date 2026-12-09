# 调度链路审计、超时补跑修复与外部精准触发配置说明

## 一、历史延迟与周记卡死根因核查（2026-11-15 与 2026-12-08 实测）

1. **GitHub Actions `schedule` 队列严重滞后（9.5–14.5 小时）**：
   - `spider_worker.yml`（设定 `*/15 * * * *`）与 `ai_analyst.yml`（设定 `15 */1 * * *`）实际运行时经常被 GitHub 免费托管的 `schedule` 队列延迟 9.5–14.5 小时才执行（GitHub 官方文档明确对 `schedule` 不提供 SLA）。
2. **周记 `weekly_digest.py` 原精确整点校验导致永久 `SCHEDULE_SKIP`（停留在 `2026-11-26`）**：
   - 旧版 `pipeline/weekly_digest.py` 在非 `--force` 模式下强校验 `cur_js_day == sched["day"] and now_dt.hour == sched["hour"]`（默认周日 18:00 CST 整点窗口）。
   - 一旦 `weekly_digest.yml` 的 `cron: '2 * * * *'` 在周日 18:00 附近被队列延迟超过 1 小时（例如 19:20 才触发，或延至周一早晨），脚本即打印 `SCHEDULE_SKIP` 退出，之后整周再无机会补跑。
   - 同时旧版 `.github/workflows/weekly_digest.yml` 缺少 `repository_dispatch` 触发入口，外部定时器无法触发周记。

---

## 二、仓库内已落地的调度与周记自愈机制

1. **周记超时自动补跑（Catch-up，`pipeline/weekly_digest.py`）**：
   - 新增纯函数 `evaluate_weekly_schedule(...)`，以 Asia/Shanghai（`UTC+8`）自然周（周一至周日）与目标触发时间（默认每周日 18:00，可由 D1 `/api/public/settings` 动态覆盖）计算**最近一个应触发窗口（`due_target_dt` 与 `due_week_id`）**。
   - **当周或跨周自动补跑**：只要当前时间已越过 `due_target_dt`，且本地 `data/weekly_digest.json`、`data/weekly_digests/{week_id}.json`、`data/weekly_digests_index.json` 中均无 `generated_at >= due_target_dt` 的记录，则触发生成（`trigger_mode` 记为 `on_time` 或 `catch_up`）。
   - **周中预览不阻塞周末正式版**：若周四曾用 `--force` 提前预览生成过本周 `week_id`，由于该记录的 `generated_at < 本周日 18:00`，周日 18:00 到点（或滞后补跑）时仍会自动刷新本周完整版。
   - **跨周防污染与防回退保护**：
     - 若延迟到下周一/周二才补跑上一周（`due_week_id != cur_week_id`），`distill_weekly_candidates(..., include_root=False)` 会优先仅扫描上一自然周归档快照，避免把新一周根目录 `analysis_*.json` 混入上一周周记，同时 `generated_at` 如实写入当前真实生成时间。
     - 若当前 `data/weekly_digest.json` 已覆盖更新的周次（`existing.week_id > due_week_id`），自动跳过以免覆盖回退。
   - **显式控制保留**：
     - D1 后台配置 `weekly_digest_enabled=false` 时直接跳过（`SCHEDULE_SKIP`）；
     - 新增 CLI 参数 `--no-catchup` 与 `--max-catchup-hours`（默认 `168.0` 小时 / 7 天），可按需关闭补跑或限制过期窗口；
     - `--force`（以及 `workflow_dispatch` / `repository_dispatch` 的 `force=true` 载荷）始终无视门控立即强制重建。
2. **补齐三路 `repository_dispatch` 入口**：
   - `.github/workflows/spider_worker.yml`：`repository_dispatch.types: [trigger-crawl]`
   - `.github/workflows/ai_analyst.yml`：`repository_dispatch.types: [trigger-briefing]`
   - `.github/workflows/weekly_digest.yml`：`repository_dispatch.types: [trigger-weekly-digest]`
3. **并发锁与保鲜兜底**：
   - 三条数据流共享 `concurrency: group: data-pipeline-commit`（`cancel-in-progress: false`），避免写入 R2 与提交 `main` 时互相踩踏；
   - `ai_analyst.yml` 运行前执行 `python -m pipeline.check_freshness --max-age-minutes 45`；
   - `ci_check.yml` 保留每 6 小时 `25 */6 * * *` 的 Watchdog 巡检作为最后一层兜底。

---

## 三、单 Worker 三路 Cloudflare Cron Adapter（彻底替代 GitHub `schedule` 滞后）

> **为什么有效**：GitHub 对 `schedule` 队列不保证 SLA，但通过 REST API `POST /repos/{owner}/{repo}/dispatches` 发送的 `repository_dispatch` 事件几乎即时入队（通常秒级至 1 分钟内启动）。Cloudflare Workers 的 Cron Trigger 准点率极高，免费账户每日提供 100,000 次请求与最多 5 个 Cron Trigger。

已将 [`scripts/external_cron_worker.js`](../scripts/external_cron_worker.js) 升级为**单 Worker、单 Cron（`*/15 * * * *`）、三路错峰调度适配器**（仅占用 1 个 Cron Trigger 名额，不影响主站 `mirrorbrief-api` 已占用的 `*/2 * * * *`）：

| 调度目标 | Workflow 文件 | `event_type` | 触发分钟（CST） | 默认频次 | 错峰与防浪费设计 |
|---|---|---|---|---|---|
| 采集爬虫 | `spider_worker.yml` | `trigger-crawl` | `:00`、`:30` | 每 30 分钟（48 次/天） | 避开 `:15` 与 `:45`，与简报零锁冲突 |
| AI 简报 | `ai_analyst.yml` | `trigger-briefing` | `:15` | 每 2 小时偶数整点（12 次/天） | 在 `:00` 采集完成 15 分钟后运行，`check_freshness` 直接命中新鲜抓包；默认 2h 一轮较 1h 省 50% Gemini Key 配额，缓解 429 |
| 每周大事记 | `weekly_digest.yml` | `trigger-weekly-digest` | `:45` | **智能门控（正常仅 1 次/周）** | 每次 `:45` 先 5 秒超时预检 D1 `/api/public/settings` 与 R2 `data/weekly_digest.json`；本周已生成即零触发跳过，未生成才即时触发，滞后失败时默认每 3 小时补跑重试 |

### Actions 额度估算

- 对公开仓库（如 `Soulmove/daily-news-ai`），GitHub Actions 标准 Linux Runner 分钟数免费无 2,000 分钟上限。
- 若未来切为私有仓库（免费档 2,000 分钟/月）：默认配置约 48 次采集（每次 ~0.5–1 分钟）+ 12 次简报（每次 ~1–1.5 分钟）+ 4 次周记/月；如需压入 2,000 分钟内，只需将 Worker 环境变量改为 `CRAWL_INTERVAL_MINUTES=60`、`BRIEFING_INTERVAL_HOURS=3`、`BRIEFING_QUIET_HOURS_CST=2,3,4,5` 即可无需改代码在线降频。

### 环境变量与 Secret 清单

| 名称 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `GITHUB_TOKEN` | Secret（必填） | 无 | 仅授予 `Soulmove/daily-news-ai` 的 Fine-grained PAT，权限仅需 `Actions: Read and write` 与 `Contents: Read and write` |
| `GITHUB_REPO` | Variable | `Soulmove/daily-news-ai` | 目标仓库 |
| `ENABLE_CRAWL` / `ENABLE_BRIEFING` / `ENABLE_WEEKLY` | Variable | `"true"` | 各路独立开关（`"false"` 可在线秒停某一路） |
| `CRAWL_INTERVAL_MINUTES` | Variable | `"30"` | 采集间隔，支持 `"15"` / `"30"` / `"60"` |
| `BRIEFING_INTERVAL_HOURS` | Variable | `"2"` | 简报间隔小时数（设 `"1"` 恢复每小时，设 `"2"` 或 `"3"` 省 Gemini Key 配额） |
| `BRIEFING_MINUTE` | Variable | `"15"` | 简报触发的 CST 分钟桶（建议保持 `15`） |
| `BRIEFING_QUIET_HOURS_CST` | Variable | `""` | 可选休眠小时（北京时），如 `"2,3,4,5"` 表示凌晨 2–5 点不跑 AI 简报 |
| `WEEKLY_CHECK_MINUTE` | Variable | `"45"` | 周记门控检查分钟桶（建议保持 `45`） |
| `WEEKLY_PRECHECK_ENABLED` | Variable | `"true"` | 是否在 Worker 侧先检查 `weekly_digest.json` 避免空跑 Actions |
| `WEEKLY_CATCHUP_RETRY_HOURS` | Variable | `"3"` | 周记错过且持续未生成时的重试间隔小时数 |
| `SITE_SETTINGS_URL` | Variable | `https://mirrorinfo.xyz/api/public/settings` | 后台周记时间表读取接口 |
| `WEEKLY_STATUS_URL` | Variable | `https://data.mirrorinfo.xyz/data/weekly_digest.json` | 周记状态主检 URL |
| `WEEKLY_FALLBACK_STATUS_URL` | Variable | `https://mirrorinfo.xyz/api/r2-mirror/data/weekly_digest.json` | 主检异常时的同域备检 URL |
| `WEEKLY_DAY_CST` / `WEEKLY_HOUR_CST` | Variable | `"0"` / `"18"` | 远端设置与状态均不可达时的静态兜底时间（周日 18:00 CST） |

### 五步快速上线与验证

1. 在 GitHub `Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens` 新建 Token：Repository 仅选 `Soulmove/daily-news-ai`，Permissions 仅开 `Actions (Read and write)` 与 `Contents (Read and write)`。
2. 在 Cloudflare Dashboard 创建新 Worker（建议命名为 `mirrorbrief-cron-dispatcher`），粘贴 `scripts/external_cron_worker.js` 部署。
3. 在该 Worker 的 `Settings -> Variables and Secrets` 添加 Secret `GITHUB_TOKEN`（及按需覆盖 Variable 如 `BRIEFING_INTERVAL_HOURS=2`）。
4. 在 `Settings -> Triggers -> Cron Triggers` 添加唯一一条规则：`*/15 * * * *`。
5. 浏览器或终端访问 `GET https://<your-cron-worker>.workers.dev/health`，确认返回 `"ok": true, "has_github_token": true`；随后可用下述命令联调周记触发入口：
   ```bash
   curl -X POST "https://api.github.com/repos/Soulmove/daily-news-ai/dispatches" \
     -H "Authorization: Bearer <YOUR_GITHUB_PAT>" \
     -H "Accept: application/vnd.github+json" \
     -d '{"event_type":"trigger-weekly-digest","client_payload":{"force":false}}'
   ```
