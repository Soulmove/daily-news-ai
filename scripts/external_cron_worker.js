// MirrorBrief Tri-Route Cloudflare Worker Cron Adapter
//
// Uses a SINGLE Cloudflare Cron Trigger (`*/15 * * * *`) to reliably drive all
// three GitHub Actions data workflows via `repository_dispatch`, eliminating
// GitHub's 9-15 hour free `schedule` queue lag without lock contention or
// wasted Actions quota:
//
//   - `:00` & `:30` CST -> `trigger-crawl`         (.github/workflows/spider_worker.yml)
//   - `:15` CST (even hours by default) -> `trigger-briefing` (.github/workflows/ai_analyst.yml)
//   - `:45` CST (smart precheck + catch-up) -> `trigger-weekly-digest` (.github/workflows/weekly_digest.yml)
//
// Required Worker Secret:
//   - `GITHUB_TOKEN`: Fine-grained PAT on `Soulmove/daily-news-ai` with
//     `Actions: Read and write` and `Contents: Read and write`
//
// Optional Worker Variables (defaults work out of the box):
//   - `GITHUB_REPO`: `Soulmove/daily-news-ai`
//   - `ENABLE_CRAWL` / `ENABLE_BRIEFING` / `ENABLE_WEEKLY`: `"true"` | `"false"`
//   - `CRAWL_INTERVAL_MINUTES`: `"30"` (`15` | `30` | `60`)
//   - `BRIEFING_INTERVAL_HOURS`: `"2"` (`1` | `2` | `3` | `4` | `6`)
//   - `BRIEFING_MINUTE`: `"15"`
//   - `BRIEFING_QUIET_HOURS_CST`: `""` (e.g. `"2,3,4,5"` to pause overnight)
//   - `WEEKLY_CHECK_MINUTE`: `"45"`
//   - `WEEKLY_PRECHECK_ENABLED`: `"true"`
//   - `WEEKLY_CATCHUP_RETRY_HOURS`: `"3"`
//   - `SITE_SETTINGS_URL`: `"https://mirrorinfo.xyz/api/public/settings"`
//   - `WEEKLY_STATUS_URL`: `"https://data.mirrorinfo.xyz/data/weekly_digest.json"`
//   - `WEEKLY_FALLBACK_STATUS_URL`: `"https://mirrorinfo.xyz/api/r2-mirror/data/weekly_digest.json"`
//   - `WEEKLY_DAY_CST`: `"0"` (Sunday=0 .. Saturday=6 fallback)
//   - `WEEKLY_HOUR_CST`: `"18"` (fallback hour CST)

const CST_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;
const WEEK_ID_RE = /^\d{4}-W\d{2}$/;

function clampInt(val, min, max, fallback) {
  const n = Number.parseInt(String(val ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseBoolEnv(val, defaultVal = true) {
  if (val === undefined || val === null || val === "") return defaultVal;
  const s = String(val).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  return defaultVal;
}

function parseIntSet(csv) {
  const out = new Set();
  for (const part of String(csv || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const n = Number.parseInt(trimmed, 10);
    if (Number.isFinite(n) && n >= 0 && n <= 23) {
      out.add(n);
    }
  }
  return out;
}

export function computeCstParts(nowMs) {
  const cstDate = new Date(Number(nowMs) + CST_OFFSET_MS);
  const year = cstDate.getUTCFullYear();
  const month = cstDate.getUTCMonth() + 1;
  const day = cstDate.getUTCDate();
  const jsDay = cstDate.getUTCDay();
  const hour = cstDate.getUTCHours();
  const minute = cstDate.getUTCMinutes();
  const pad2 = (n) => String(n).padStart(2, "0");
  const cstIso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00+08:00`;
  return { year, month, day, jsDay, hour, minute, cstIso };
}

export function computeIsoWeekIdFromYmd(year, month, day) {
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const isoDay = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + (4 - isoDay));
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const diffDays = Math.floor((utcDate.getTime() - yearStart.getTime()) / DAY_MS);
  const isoWeek = Math.floor(diffDays / 7) + 1;
  return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

export function computeMostRecentWeeklySlot(nowMs, schedule = {}) {
  const cst = computeCstParts(nowMs);
  const todayUtc = new Date(Date.UTC(cst.year, cst.month - 1, cst.day));
  const isoWeekday = todayUtc.getUTCDay() || 7;
  const mondayUtc = new Date(todayUtc.getTime() - (isoWeekday - 1) * DAY_MS);

  const schedDay = clampInt(schedule.day, 0, 6, 0);
  const targetPyWeekday = ((schedDay - 1) + 7) % 7;
  const targetDateUtc = new Date(mondayUtc.getTime() + targetPyWeekday * DAY_MS);
  const targetHour = clampInt(schedule.hour, 0, 23, 18);
  const targetMinute = clampInt(schedule.minute, 0, 59, 0);

  const thisWeekTargetMs =
    Date.UTC(
      targetDateUtc.getUTCFullYear(),
      targetDateUtc.getUTCMonth(),
      targetDateUtc.getUTCDate(),
      targetHour,
      targetMinute,
      0,
    ) - CST_OFFSET_MS;

  const dueTargetMs = nowMs >= thisWeekTargetMs ? thisWeekTargetMs : thisWeekTargetMs - 7 * DAY_MS;
  const dueCst = computeCstParts(dueTargetMs);
  const weekId = computeIsoWeekIdFromYmd(dueCst.year, dueCst.month, dueCst.day);
  const lagMinutes = Math.max(0, (nowMs - dueTargetMs) / 60_000);

  return {
    weekId,
    targetMs: dueTargetMs,
    targetCstIso: dueCst.cstIso,
    lagMinutes,
  };
}

export function parseEnvConfig(env = {}) {
  const rawCrawlInterval = clampInt(env.CRAWL_INTERVAL_MINUTES, 15, 60, 30);
  const crawlIntervalMinutes =
    rawCrawlInterval === 15 || rawCrawlInterval === 60 ? rawCrawlInterval : 30;

  return {
    repo: String(env.GITHUB_REPO || "Soulmove/daily-news-ai").trim() || "Soulmove/daily-news-ai",
    enableCrawl: parseBoolEnv(env.ENABLE_CRAWL, true),
    enableBriefing: parseBoolEnv(env.ENABLE_BRIEFING, true),
    enableWeekly: parseBoolEnv(env.ENABLE_WEEKLY, true),
    crawlIntervalMinutes,
    briefingIntervalHours: clampInt(env.BRIEFING_INTERVAL_HOURS, 1, 24, 2),
    briefingMinute: clampInt(env.BRIEFING_MINUTE, 0, 59, 15),
    briefingQuietHoursCst: parseIntSet(env.BRIEFING_QUIET_HOURS_CST || ""),
    weeklyCheckMinute: clampInt(env.WEEKLY_CHECK_MINUTE, 0, 59, 45),
    weeklyPrecheckEnabled: parseBoolEnv(env.WEEKLY_PRECHECK_ENABLED, true),
    weeklyCatchupRetryHours: clampInt(env.WEEKLY_CATCHUP_RETRY_HOURS, 1, 24, 3),
    siteSettingsUrl: String(
      env.SITE_SETTINGS_URL || "https://mirrorinfo.xyz/api/public/settings",
    ).trim(),
    weeklyStatusUrl: String(
      env.WEEKLY_STATUS_URL || "https://data.mirrorinfo.xyz/data/weekly_digest.json",
    ).trim(),
    weeklyFallbackStatusUrl: String(
      env.WEEKLY_FALLBACK_STATUS_URL || "https://mirrorinfo.xyz/api/r2-mirror/data/weekly_digest.json",
    ).trim(),
    weeklyDayCst: clampInt(env.WEEKLY_DAY_CST, 0, 6, 0),
    weeklyHourCst: clampInt(env.WEEKLY_HOUR_CST, 0, 23, 18),
  };
}

async function fetchJsonWithTimeout(fetchFn, url, timeoutMs = 5000) {
  if (!url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "mirrorbrief-cron-adapter/3.0",
      },
      signal: controller.signal,
    });
    if (!resp || !resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isBucketMatch(currentMinute, targetMinute) {
  return Math.floor(currentMinute / 15) === Math.floor(targetMinute / 15);
}

function isWeeklyDocFreshForSlot(doc, dueSlot) {
  if (!doc || typeof doc !== "object") return false;
  const wid = String(doc.week_id || "").trim();
  if (wid === dueSlot.weekId) {
    const genMs = Date.parse(String(doc.generated_at || ""));
    if (Number.isFinite(genMs) && genMs >= dueSlot.targetMs) {
      return true;
    }
  }
  if (WEEK_ID_RE.test(wid) && wid > dueSlot.weekId) {
    return true;
  }
  return false;
}

async function evaluateWeeklyDispatch(nowMs, cst, cfg, fetchFn) {
  if (!cfg.weeklyPrecheckEnabled) {
    return evaluateStaticWeeklyFallback(cst, cfg, "precheck_disabled");
  }

  const settings = await fetchJsonWithTimeout(fetchFn, cfg.siteSettingsUrl, 5000);
  if (!settings || typeof settings !== "object") {
    return evaluateStaticWeeklyFallback(cst, cfg, "settings_unreachable");
  }

  if (settings.weekly_digest_enabled === false) {
    return { shouldDispatch: false, reason: "weekly_digest_enabled=false" };
  }

  const schedule = {
    day: clampInt(settings.weekly_digest_day, 0, 6, cfg.weeklyDayCst),
    hour: clampInt(settings.weekly_digest_hour, 0, 23, cfg.weeklyHourCst),
    minute: clampInt(settings.weekly_digest_minute, 0, 59, 0),
  };
  const dueSlot = computeMostRecentWeeklySlot(nowMs, schedule);

  let weeklyDoc = await fetchJsonWithTimeout(fetchFn, cfg.weeklyStatusUrl, 5000);
  if (!weeklyDoc && cfg.weeklyFallbackStatusUrl) {
    weeklyDoc = await fetchJsonWithTimeout(fetchFn, cfg.weeklyFallbackStatusUrl, 5000);
  }

  if (!weeklyDoc) {
    return evaluateStaticWeeklyFallback(cst, { ...cfg, weeklyDayCst: schedule.day, weeklyHourCst: schedule.hour }, "status_unreachable");
  }

  if (isWeeklyDocFreshForSlot(weeklyDoc, dueSlot)) {
    return {
      shouldDispatch: false,
      reason: `already_fresh:${dueSlot.weekId}`,
      dueWeekId: dueSlot.weekId,
    };
  }

  if (dueSlot.lagMinutes < 60) {
    return {
      shouldDispatch: true,
      reason: `on_time:${dueSlot.weekId}`,
      dueWeekId: dueSlot.weekId,
    };
  }

  const overdueHours = Math.floor(dueSlot.lagMinutes / 60);
  if (overdueHours % cfg.weeklyCatchupRetryHours === 0) {
    return {
      shouldDispatch: true,
      reason: `catch_up:${dueSlot.weekId}:lag_${overdueHours}h`,
      dueWeekId: dueSlot.weekId,
    };
  }

  return {
    shouldDispatch: false,
    reason: `catchup_throttled:${dueSlot.weekId}:lag_${overdueHours}h`,
    dueWeekId: dueSlot.weekId,
  };
}

function evaluateStaticWeeklyFallback(cst, cfg, fallbackOrigin) {
  const targetDay = cfg.weeklyDayCst;
  const targetHour = cfg.weeklyHourCst;
  const nextDay = (targetDay + 1) % 7;
  const catchupSameDayHour = (targetHour + 3) % 24;
  const catchupSameDay = targetHour + 3 < 24 ? targetDay : nextDay;

  if (cst.jsDay === targetDay && cst.hour === targetHour) {
    return { shouldDispatch: true, reason: `static_on_time(${fallbackOrigin})` };
  }
  if (cst.jsDay === catchupSameDay && cst.hour === catchupSameDayHour) {
    return { shouldDispatch: true, reason: `static_same_day_catchup(${fallbackOrigin})` };
  }
  if (cst.jsDay === nextDay && cst.hour === 9) {
    return { shouldDispatch: true, reason: `static_next_morning_catchup(${fallbackOrigin})` };
  }
  return { shouldDispatch: false, reason: `static_skip(${fallbackOrigin})` };
}

export async function planDispatches(nowMs, env = {}, deps = {}) {
  const cfg = parseEnvConfig(env);
  const cst = computeCstParts(nowMs);
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const events = [];

  if (cfg.enableCrawl && cst.minute % cfg.crawlIntervalMinutes < 15) {
    events.push({
      eventType: "trigger-crawl",
      reason: `crawl_tick_min_${cst.minute}`,
    });
  }

  if (
    cfg.enableBriefing &&
    isBucketMatch(cst.minute, cfg.briefingMinute) &&
    cst.hour % cfg.briefingIntervalHours === 0 &&
    !cfg.briefingQuietHoursCst.has(cst.hour)
  ) {
    events.push({
      eventType: "trigger-briefing",
      reason: `briefing_hour_${cst.hour}`,
    });
  }

  if (cfg.enableWeekly && isBucketMatch(cst.minute, cfg.weeklyCheckMinute)) {
    const decision = await evaluateWeeklyDispatch(nowMs, cst, cfg, fetchFn);
    if (decision.shouldDispatch) {
      events.push({
        eventType: "trigger-weekly-digest",
        reason: decision.reason,
        dueWeekId: decision.dueWeekId || null,
      });
    }
  }

  return { cst, config: cfg, events };
}

export async function dispatchGitHubEvent(repo, token, eventType, payload, fetchFn = globalThis.fetch) {
  const res = await fetchFn(`https://api.github.com/repos/${repo}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "mirrorbrief-cron-adapter/3.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      event_type: eventType,
      client_payload: payload,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub dispatch ${eventType} failed (${res.status}): ${text}`);
  }
  return { eventType, status: res.status };
}

export default {
  async scheduled(event, env, _ctx) {
    const token = String(env?.GITHUB_TOKEN || "").trim();
    if (!token) {
      throw new Error("Missing GITHUB_TOKEN secret for MirrorBrief Cron Adapter");
    }

    const nowMs = Number(event?.scheduledTime) || Date.now();
    const plan = await planDispatches(nowMs, env);
    if (plan.events.length === 0) {
      console.log(`[cron] ${plan.cst.cstIso} -> no workflow due`);
      return;
    }

    const results = await Promise.allSettled(
      plan.events.map((item) =>
        dispatchGitHubEvent(plan.config.repo, token, item.eventType, {
          triggered_at: new Date(nowMs).toISOString(),
          triggered_cst: plan.cst.cstIso,
          cron: event?.cron || "*/15 * * * *",
          reason: item.reason,
          due_week_id: item.dueWeekId || undefined,
        }),
      ),
    );

    const summary = [];
    const failures = [];
    for (let i = 0; i < results.length; i++) {
      const ev = plan.events[i];
      const r = results[i];
      if (r.status === "fulfilled") {
        summary.push(`${ev.eventType}=ok(${ev.reason})`);
      } else {
        const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
        summary.push(`${ev.eventType}=err(${msg})`);
        failures.push(msg);
      }
    }
    console.log(`[cron] ${plan.cst.cstIso} -> ${summary.join(", ")}`);
    if (failures.length > 0) {
      throw new Error(failures.join("; "));
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      const cfg = parseEnvConfig(env);
      const cst = computeCstParts(Date.now());
      return new Response(
        JSON.stringify({
          ok: true,
          service: "mirrorbrief-cron-dispatcher",
          repo: cfg.repo,
          cst_now: cst.cstIso,
          has_github_token: Boolean(String(env?.GITHUB_TOKEN || "").trim()),
          config: {
            enableCrawl: cfg.enableCrawl,
            enableBriefing: cfg.enableBriefing,
            enableWeekly: cfg.enableWeekly,
            crawlIntervalMinutes: cfg.crawlIntervalMinutes,
            briefingIntervalHours: cfg.briefingIntervalHours,
            briefingMinute: cfg.briefingMinute,
            briefingQuietHoursCst: Array.from(cfg.briefingQuietHoursCst),
            weeklyCheckMinute: cfg.weeklyCheckMinute,
            weeklyPrecheckEnabled: cfg.weeklyPrecheckEnabled,
            weeklyCatchupRetryHours: cfg.weeklyCatchupRetryHours,
            weeklyDayCst: cfg.weeklyDayCst,
            weeklyHourCst: cfg.weeklyHourCst,
          },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        },
      );
    }

    return new Response(JSON.stringify({ detail: "Not found" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  },
};
