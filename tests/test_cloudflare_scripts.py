"""Unit tests for Cloudflare R2 incremental sync, private digest push, and SQLite->D1 migration."""

from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts.migrate_sqlite_to_d1 import (
    aes256gcm_encrypt_json,
    export_sqlite_to_d1_sql,
    pbkdf2_sha256_hash,
)
from scripts.send_digest import build_digest_markdown, send_digest
from scripts.sync_to_r2 import (
    cache_control_for_key,
    collect_sync_files,
    select_expired_r2_archive_keys,
    sync_to_r2,
)


class CloudflareScriptsTests(unittest.TestCase):
    def test_sync_to_r2_ordering_and_cache_control(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "data").mkdir(parents=True)
            (root / "archives" / "smart" / "2026-11-25-18").mkdir(parents=True)
            (root / "archives" / "raw" / "2026-11-25-18-00").mkdir(parents=True)
            (root / "history").mkdir(parents=True)

            (root / "analysis_finance.json").write_text('{"events":[]}', encoding="utf-8")
            (root / "data" / "live_wire.json").write_text('{"items":[]}', encoding="utf-8")
            (root / "data" / "market_quotes.json").write_text('{"quotes":{}}', encoding="utf-8")
            (root / "history" / "smart_index.json").write_text("[]", encoding="utf-8")
            (root / "archives" / "smart" / "index.json").write_text("[]", encoding="utf-8")
            (root / "archives" / "smart" / "2026-11-25-18" / "analysis_finance.json").write_text(
                '{"events":[]}', encoding="utf-8"
            )
            (root / "archives" / "raw" / "2026-11-25-18-00" / "meta.json").write_text("{}", encoding="utf-8")
            (root / "data" / "manifest.json").write_text(
                json.dumps(
                    {
                        "smart": {
                            "categories": {
                                "finance": {"path": "archives/smart/2026-11-25-18/analysis_finance.json"}
                            }
                        },
                        "raw": {"meta_path": "archives/raw/2026-11-25-18-00/meta.json"},
                    }
                ),
                encoding="utf-8",
            )

            files = collect_sync_files(root, scope="full")
            rels = [p.as_posix() for p in files]
            self.assertGreater(len(rels), 5)
            # Atomic invariant: data/manifest.json MUST always be strictly last
            self.assertEqual(rels[-1], "data/manifest.json")

            # Verify Cache-Control policy
            self.assertEqual(cache_control_for_key("data/manifest.json"), "public, max-age=60")
            self.assertEqual(cache_control_for_key("data/live_wire.json"), "public, max-age=60")
            self.assertEqual(cache_control_for_key("archives/smart/index.json"), "public, max-age=60")
            self.assertEqual(
                cache_control_for_key("archives/smart/2026-11-25-18/analysis_finance.json"),
                "public, max-age=31536000, immutable",
            )
            self.assertEqual(
                cache_control_for_key("archives/raw/2026-11-25-18-00/meta.json"),
                "public, max-age=31536000, immutable",
            )

    def test_sync_to_r2_graceful_skip_without_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {}, clear=True):
                res = sync_to_r2(tmp)
                self.assertEqual(res["uploaded"], 0)
                self.assertEqual(res["failed"], 0)
                self.assertEqual(res["deleted"], 0)

    def test_select_expired_r2_archive_keys_and_sync_prune(self) -> None:
        now_cst = dt.datetime(2026, 12, 6, 12, 0, tzinfo=dt.timezone(dt.timedelta(hours=8)))
        remote_keys = [
            # Expired raw (>3 days: < 2026-12-03)
            "archives/raw/2026-12-01/10-00/data_tech.json",
            "archives/raw/2026-12-02-08-00/meta.json",
            # Retained raw (>= 2026-12-03)
            "archives/raw/2026-12-03/10-00/data_tech.json",
            "archives/raw/2026-12-06/10-00/data_tech.json",
            # Expired smart (>14 days: < 2026-11-22)
            "archives/smart/2026-11-20/19-49/analysis_finance.json",
            "archives/smart/2026-11-20/19-49/comments_finance.json",
            # Retained smart (>= 2026-11-22)
            "archives/smart/2026-11-22/18-00/analysis_finance.json",
            "archives/smart/2026-12-05/18-00/analysis_finance.json",
            # Protected index/root/history/data files
            "archives/raw/index.json",
            "archives/smart/index.json",
            "data/manifest.json",
            "history/smart_index.json",
            "analysis_finance.json",
        ]

        # When manifest references 2026-11-20/19-49, protect that batch even if older than 14 days
        manifest_protect = {
            "smart": {
                "latest_path": "archives/smart/2026-11-20/19-49/",
                "meta_path": "archives/smart/2026-11-20/19-49/batch_meta.json",
                "categories": {
                    "finance": {
                        "path": "archives/smart/2026-11-20/19-49/analysis_finance.json",
                        "comments_path": "archives/smart/2026-11-20/19-49/comments_finance.json",
                    }
                },
            }
        }
        expired_protected = select_expired_r2_archive_keys(
            remote_keys, manifest_data=manifest_protect, now_cst=now_cst
        )
        self.assertEqual(
            expired_protected,
            [
                "archives/raw/2026-12-01/10-00/data_tech.json",
                "archives/raw/2026-12-02-08-00/meta.json",
            ],
        )

        # Without manifest reference, both expired raw and expired smart are selected (index/data/history untouched)
        expired_all = select_expired_r2_archive_keys(remote_keys, now_cst=now_cst)
        self.assertEqual(
            expired_all,
            [
                "archives/raw/2026-12-01/10-00/data_tech.json",
                "archives/raw/2026-12-02-08-00/meta.json",
                "archives/smart/2026-11-20/19-49/analysis_finance.json",
                "archives/smart/2026-11-20/19-49/comments_finance.json",
            ],
        )

        # scope='raw' only prunes raw archives
        expired_raw_only = select_expired_r2_archive_keys(
            remote_keys, now_cst=now_cst, allowed_kinds=("raw",)
        )
        self.assertEqual(
            expired_raw_only,
            [
                "archives/raw/2026-12-01/10-00/data_tech.json",
                "archives/raw/2026-12-02-08-00/meta.json",
            ],
        )

        # Verify sync_to_r2 integration: deletes expired keys unless prune_expired=False or full_archives=True or scope='weekly'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "data").mkdir(parents=True)
            (root / "data" / "live_wire.json").write_text('{"items":[]}', encoding="utf-8")
            (root / "data" / "weekly_digest.json").write_text("{}", encoding="utf-8")
            (root / "data" / "manifest.json").write_text(
                json.dumps({"smart": {"latest_path": "archives/smart/2026-12-05/18-00/"}}),
                encoding="utf-8",
            )

            deleted_batches = []
            uploaded_keys = []

            def _fake_backend(_ep, _bk, _ak, _sk):
                def _list():
                    return {
                        "archives/raw/2020-01-01/00-00/data_tech.json": "oldmd5",
                        "archives/smart/2020-01-01/00-00/analysis_finance.json": "oldmd5",
                        "archives/smart/2026-12-05/18-00/analysis_finance.json": "curmd5",
                        "data/manifest.json": "manmd5",
                    }

                def _put(key, _body, _ct, _cc):
                    uploaded_keys.append(key)

                def _delete(keys):
                    deleted_batches.append(list(keys))
                    return len(keys)

                return _list, _put, _delete

            env_cfg = {
                "R2_ENDPOINT": "https://example.r2.cloudflarestorage.com",
                "R2_ACCESS_KEY_ID": "ak",
                "R2_SECRET_ACCESS_KEY": "sk",
                "R2_BUCKET": "mirrorbrief-data",
            }
            with patch.dict(os.environ, env_cfg, clear=True), patch(
                "scripts.sync_to_r2._create_backend", side_effect=_fake_backend
            ):
                res_prune = sync_to_r2(root, scope="full")
                self.assertEqual(res_prune["failed"], 0)
                self.assertEqual(res_prune["deleted"], 2)
                self.assertEqual(
                    deleted_batches[-1],
                    [
                        "archives/raw/2020-01-01/00-00/data_tech.json",
                        "archives/smart/2020-01-01/00-00/analysis_finance.json",
                    ],
                )

                deleted_batches.clear()
                res_no_prune = sync_to_r2(root, scope="full", prune_expired=False)
                self.assertEqual(res_no_prune["deleted"], 0)
                self.assertEqual(deleted_batches, [])

                res_full_arch = sync_to_r2(root, scope="full", full_archives=True)
                self.assertEqual(res_full_arch["deleted"], 0)
                self.assertEqual(deleted_batches, [])

                res_weekly = sync_to_r2(root, scope="weekly")
                self.assertEqual(res_weekly["deleted"], 0)
                self.assertEqual(deleted_batches, [])

    def test_send_digest_bark_feishu_wecom_telegram_and_skip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "data").mkdir(parents=True)
            (root / "data" / "manifest.json").write_text(
                json.dumps({"smart": {"latest_batch_id": "2026-11-25-18"}}), encoding="utf-8"
            )
            (root / "analysis_global.json").write_text(
                json.dumps({"events": [{"title": "测试事件 A"}]}), encoding="utf-8"
            )

            # Empty env -> silent False
            with patch.dict(os.environ, {}, clear=True):
                self.assertFalse(send_digest(root))

            # Bark + Feishu + WeCom + Telegram configured -> posts to all 4
            posted = []

            class _Resp:
                status_code = 200

            def _fake_post(url: str, json=None, timeout=10):
                posted.append((url, json))
                return _Resp()

            with patch.dict(
                os.environ,
                {
                    "SITE_PUBLIC_URL": "https://mirrorinfo.xyz/",
                    "BARK_URL": "https://api.day.app/testkey/",
                    "FEISHU_WEBHOOK": "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
                    "WECOM_WEBHOOK": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz",
                    "TELEGRAM_BOT_TOKEN": "123:tok",
                    "TELEGRAM_CHAT_ID": "999",
                },
                clear=True,
            ), patch("scripts.send_digest.requests.post", side_effect=_fake_post):
                ok = send_digest(root)
                self.assertTrue(ok)
                self.assertEqual(len(posted), 4)
                urls = [u for u, _ in posted]
                self.assertIn("https://api.day.app/testkey/", urls)
                self.assertTrue(any("feishu.cn" in u for u in urls))
                self.assertTrue(any("qyapi.weixin.qq.com" in u for u in urls))
                self.assertTrue(any("api.telegram.org" in u for u in urls))

            md = build_digest_markdown(root)
            self.assertIn("https://mirrorinfo.xyz/", md)
            self.assertNotIn("Insight Pro", md)

    def test_migrate_sqlite_crypto_format_and_sql(self) -> None:
        h = pbkdf2_sha256_hash("TestPass123!")
        self.assertTrue(h.startswith("pbkdf2_sha256$65000$"))
        self.assertEqual(len(h.split("$")), 4)

        try:
            import cryptography  # type: ignore  # noqa: F401
            has_crypto = True
        except ImportError:
            has_crypto = False

        with tempfile.TemporaryDirectory() as tmp:
            db_p = Path(tmp) / "insight.db"
            ov_p = Path(tmp) / "editorial_overrides.json"
            ov_p.write_text(
                json.dumps(
                    {
                        "updated_at": "2026-11-25T18:00:00+08:00",
                        "items": {
                            "k1": {
                                "key": "k1",
                                "target_type": "event",
                                "event_id": "ev_1",
                                "title": "置顶测试",
                                "severity_override": "S",
                                "pinned": True,
                                "hidden": False,
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            conn = sqlite3.connect(str(db_p))
            conn.executescript(
                """
                CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, phone TEXT, role TEXT, password_hash TEXT, encrypted_password TEXT, is_active INTEGER, token_version INTEGER, email_digest_enabled INTEGER, digest_last_sent_date TEXT, avatar TEXT, created_at TEXT, last_login_at TEXT, last_login_ip TEXT, login_count INTEGER);
                CREATE TABLE user_states (user_id INTEGER PRIMARY KEY, encrypted_payload TEXT, watchlist_count INTEGER, bookmarks_count INTEGER, read_later_count INTEGER, notes_count INTEGER, predictions_count INTEGER, muted_count INTEGER, payload_bytes INTEGER, updated_at TEXT);
                CREATE TABLE push_configs (id TEXT PRIMARY KEY, encrypted_config TEXT, updated_at TEXT);
                CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
                CREATE TABLE feedback_messages (id INTEGER PRIMARY KEY, user_id INTEGER, username TEXT, device_id TEXT, contact TEXT, category TEXT, content TEXT, page_url TEXT, ip TEXT, status TEXT, admin_reply TEXT, replied_by TEXT, replied_at TEXT, created_at TEXT);
                CREATE TABLE prediction_crowd_votes (prediction_id TEXT, user_id INTEGER, prob_pct REAL, updated_at TEXT);
                INSERT INTO site_settings VALUES ('monitor_public', 'true', '2026-11-25T18:00:00+08:00');
                """
            )
            conn.commit()
            conn.close()

            sql = export_sqlite_to_d1_sql(
                db_p,
                old_fernet_key="unused",
                new_aes_key="new-secret-key",
                overrides_path=ov_p,
            )
            self.assertIn("INSERT OR REPLACE INTO site_settings", sql)
            self.assertIn("INSERT OR REPLACE INTO editorial_overrides", sql)
            if has_crypto:
                tok = aes256gcm_encrypt_json({"ok": True}, "new-secret-key")
                self.assertTrue(tok.startswith("aes256gcm$"))

    def test_external_cron_worker_tri_route_dispatch_and_weekly_precheck(self) -> None:
        worker_uri = (
            Path(__file__).resolve().parent.parent / "scripts" / "external_cron_worker.js"
        ).as_uri()
        boundary_dates = [(2026, 11, 26), (2026, 12, 6), (2026, 12, 7), (2026, 12, 31), (2027, 1, 1)]
        expected_iso_weeks = {
            f"{y:04d}-{m:02d}-{d:02d}": f"{iso_y}-W{iso_w:02d}"
            for (y, m, d) in boundary_dates
            for (iso_y, iso_w, _) in [dt.date(y, m, d).isocalendar()]
        }
        expected_json = json.dumps(expected_iso_weeks)

        js_script = f"""
import assert from "node:assert/strict";
import worker, {{
  computeIsoWeekIdFromYmd,
  planDispatches,
}} from {json.dumps(worker_uri)};

const expectedWeeks = {expected_json};
for (const [ymd, expectedWid] of Object.entries(expectedWeeks)) {{
  const [y, m, d] = ymd.split("-").map(Number);
  assert.equal(computeIsoWeekIdFromYmd(y, m, d), expectedWid, `ISO week mismatch for ${{ymd}}`);
}}

const makeMockFetch = (settingsBody, weeklyBody, opts = {{}}) => async (url) => {{
  if (opts.throwFetch) throw new Error("network_down");
  if (url.includes("/api/public/settings")) {{
    if (opts.settingsStatus && opts.settingsStatus >= 400) {{
      return {{ ok: false, status: opts.settingsStatus, json: async () => ({{}}) }};
    }}
    return {{ ok: true, status: 200, json: async () => settingsBody }};
  }}
  if (url.includes("weekly_digest.json")) {{
    if (opts.weeklyStatus && opts.weeklyStatus >= 400) {{
      return {{ ok: false, status: opts.weeklyStatus, json: async () => ({{}}) }};
    }}
    return {{ ok: true, status: 200, json: async () => weeklyBody }};
  }}
  return {{ ok: false, status: 404, json: async () => ({{}}) }};
}};

const settingsOn = {{
  weekly_digest_enabled: true,
  weekly_digest_day: 0,
  weekly_digest_hour: 18,
  weekly_digest_minute: 0,
}};

// :00 and :30 CST -> trigger-crawl
let p = await planDispatches(Date.parse("2026-12-08T12:00:00+08:00"), {{}});
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-crawl"]);
p = await planDispatches(Date.parse("2026-12-08T12:30:00+08:00"), {{}});
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-crawl"]);

// :15 CST even hour -> trigger-briefing; odd hour -> []; quiet hour -> []
p = await planDispatches(Date.parse("2026-12-08T12:15:00+08:00"), {{}});
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-briefing"]);
p = await planDispatches(Date.parse("2026-12-08T13:15:00+08:00"), {{}});
assert.deepEqual(p.events.map((e) => e.eventType), []);
p = await planDispatches(Date.parse("2026-12-08T02:15:00+08:00"), {{ BRIEFING_QUIET_HOURS_CST: "2,3" }});
assert.deepEqual(p.events.map((e) => e.eventType), []);

// :45 CST with on-time Sun 18:45 and stale 2026-W48 -> trigger-weekly-digest (on_time)
p = await planDispatches(
  Date.parse("2026-12-06T18:45:00+08:00"),
  {{}},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-weekly-digest"]);
assert.ok(p.events[0].reason.startsWith("on_time:"));

// :45 CST with stale 2026-W48 -> trigger-weekly-digest (catch-up)
// 2026-12-07T07:45:00+08:00 is 13h45m past Sun 2026-12-06T18:00+08:00 -> overdueHours=13
p = await planDispatches(
  Date.parse("2026-12-07T07:45:00+08:00"),
  {{ WEEKLY_CATCHUP_RETRY_HOURS: "3" }},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), []);

// overdueHours=12 (2026-12-07T06:45+08:00, 12 % 3 === 0) triggers catch-up
p = await planDispatches(
  Date.parse("2026-12-07T06:45:00+08:00"),
  {{ WEEKLY_CATCHUP_RETRY_HOURS: "3" }},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-weekly-digest"]);

// :45 CST with fresh 2026-W49 -> []
p = await planDispatches(
  Date.parse("2026-12-07T06:45:00+08:00"),
  {{}},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W49",
      generated_at: "2026-12-06T18:05:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), []);

// :45 CST with weekly_digest_enabled: false -> []
p = await planDispatches(
  Date.parse("2026-12-06T18:45:00+08:00"),
  {{}},
  {{
    fetchFn: makeMockFetch({{ ...settingsOn, weekly_digest_enabled: false }}, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), []);

// :45 CST lag throttling check (Sun 19:45 overdueHours=1 -> [], Sun 21:45 overdueHours=3 -> trigger)
p = await planDispatches(
  Date.parse("2026-12-06T19:45:00+08:00"),
  {{}},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), []);

p = await planDispatches(
  Date.parse("2026-12-06T21:45:00+08:00"),
  {{}},
  {{
    fetchFn: makeMockFetch(settingsOn, {{
      week_id: "2026-W48",
      generated_at: "2026-11-26T18:00:00+08:00",
    }}),
  }},
);
assert.deepEqual(p.events.map((e) => e.eventType), ["trigger-weekly-digest"]);

// :45 CST precheck failure -> static fallback on Sun 18:45 / Sun 21:45 / Mon 09:45, empty on Wed 14:45
for (const [iso, expected] of [
  ["2026-12-06T18:45:00+08:00", ["trigger-weekly-digest"]],
  ["2026-12-06T21:45:00+08:00", ["trigger-weekly-digest"]],
  ["2026-12-07T09:45:00+08:00", ["trigger-weekly-digest"]],
  ["2026-12-09T14:45:00+08:00", []],
]) {{
  const pf = await planDispatches(
    Date.parse(iso),
    {{}},
    {{ fetchFn: makeMockFetch(null, null, {{ throwFetch: true }}) }},
  );
  assert.deepEqual(pf.events.map((e) => e.eventType), expected, `Fallback mismatch for ${{iso}}`);
}}

// /health endpoint returns 200 JSON without leaking GITHUB_TOKEN
const secretTok = "ghp_super_secret_token_do_not_leak";
const healthResp = await worker.fetch(new Request("https://cron.example/health"), {{
  GITHUB_TOKEN: secretTok,
  GITHUB_REPO: "Soulmove/daily-news-ai",
}});
assert.equal(healthResp.status, 200);
const healthText = await healthResp.text();
assert.ok(!healthText.includes(secretTok), "Token leaked in /health response");
const healthJson = JSON.parse(healthText);
assert.equal(healthJson.ok, true);
assert.equal(healthJson.has_github_token, true);
assert.equal(healthJson.repo, "Soulmove/daily-news-ai");
console.log("CRON_WORKER_JS_TEST_OK");
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", js_script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"Node test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        self.assertIn("CRON_WORKER_JS_TEST_OK", proc.stdout)

    def test_v310_helium_independent_quota_lineage_and_bilingual(self) -> None:
        from datetime import datetime, timezone
        from unittest.mock import patch
        from pipeline import gemini_pool, ai_radar_builder, ai_live_refresh, bilingual

        # 1. gemini-4-helium registered independently of gemini-4-hydrogen & 2.5-flash-lite retired
        self.assertIn("gemini-4-helium", gemini_pool.MODEL_QUOTA_SPECS)
        self.assertEqual(gemini_pool.MODEL_QUOTA_SPECS["gemini-4-helium"]["rpm"], 5)
        self.assertEqual(gemini_pool.MODEL_QUOTA_SPECS["gemini-4-helium"]["rpd"], 20)
        self.assertEqual(gemini_pool.MODEL_QUOTA_SPECS["gemini-4-helium"]["soft_rpd"], 18)
        self.assertTrue(gemini_pool.MODEL_QUOTA_SPECS["gemini-2.5-flash-lite"].get("retired"))
        self.assertNotIn("gemini-2.5-flash-lite", gemini_pool.TIER1_DEEP_MODELS)
        self.assertNotIn("gemini-2.5-flash-lite", gemini_pool.TIER2_HIGH_THROUGHPUT_MODELS)

        # Exhausting Helium on a key must NOT block Hydrogen on the exact same key
        now = datetime.now(timezone.utc)
        rec = {"model_daily_calls": {"gemini-4-helium": 18, "gemini-4-hydrogen": 0}}
        self.assertFalse(gemini_pool._is_slot_available_for_model(rec, "gemini-4-helium", now))
        self.assertTrue(gemini_pool._is_slot_available_for_model(rec, "gemini-4-hydrogen", now))

        # 2. Brand-guarded lineage rejects "Gemini 4 is" & cross-lab "Grok 4.8" under openai; accepts "Gemini Helium"
        dirty_openai = [
            {"generation": "GPT-6.2 Astra", "release_date": "2026-11", "highlight": "ok"},
            {"generation": "Grok 4.8", "release_date": "2026-12", "highlight": "wrong lab"},
        ]
        clean_openai = ai_radar_builder._sanitize_existing_lineage("openai", dirty_openai)
        self.assertEqual([n["generation"] for n in clean_openai], ["GPT-6.2 Astra"])

        dirty_google = [
            {"generation": "Gemini 4 is", "release_date": "2026-12", "highlight": "bad sentence fragment"},
            {"generation": "Gemini 4 Neon", "release_date": "2026-11", "highlight": "ok"},
        ]
        google_absorbed = ai_radar_builder._auto_absorb_new_lineage_nodes(
            dirty_google,
            [
                {
                    "title": "Google releases Gemini Helium for parallel agent coding",
                    "milestone_dim": "flagship_release",
                    "date": "2026-12-19",
                    "what_it_does": "Parallel agent flagship",
                }
            ],
            company_id="google",
        )
        gens = [n["generation"] for n in google_absorbed]
        self.assertNotIn("Gemini 4 is", gens)
        self.assertTrue(any("helium" in g.lower() for g in gens), f"Expected Gemini Helium in {gens}")

        # 3. ai_live_refresh retains >8 items, emits ZERO transient _ keys, preserves Gemini Helium, persists archive
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "data"
            data_dir.mkdir(parents=True)
            distinct_topics = [
                "AlphaFold protein folding update",
                "Genie 4 interactive world engine",
                "Veo cinema video generator release",
                "Gemini Helium parallel agent launch",
                "Gemma open weights benchmark card",
                "SynthID watermark detector SDK",
                "Lyria real-time music synthesizer",
                "Imagen photorealistic diffusion model",
                "Quantum error correction decoder",
                "Robotics manipulation policy RT-X",
                "TPU v7 pod interconnect announcement",
                "MedLM clinical QA evaluation",
                "GraphCast global weather forecast",
                "NotebookLM audio studio expansion",
            ]
            seed_items = [
                {
                    "id": f"ai_seed_{i}",
                    "company_id": "google",
                    "company_name": "Google DeepMind",
                    "region": "海外",
                    "date": f"2026-12-{max(1, 22 - i // 2):02d}T10:00:00+08:00",
                    "title": f"Google DeepMind: {topic}",
                    "what_it_does": f"Distinct research milestone: {topic}",
                    "source_name": "Google Blog",
                    "source_url": f"https://blog.google/ai/{topic.lower().replace(' ', '-')}",
                    "milestone_dim": "research_breakthrough",
                }
                for i, topic in enumerate(distinct_topics)
            ]
            merged_doc, _new_ids = ai_live_refresh.merge_live_ai_items_into_doc(
                {
                    "companies": [
                        {
                            "company_id": "google",
                            "company_name": "Google DeepMind",
                            "model_lineage": [{"generation": "Gemini 4 is", "release_date": "2026-12", "highlight": "dirty"}],
                            "items": seed_items,
                        }
                    ],
                    "timeline": seed_items,
                },
                [],
                "2026-12-22T12:00:00+08:00",
            )
            self.assertNotIn("_archive_timeline", merged_doc)
            g_comp = next(c for c in merged_doc["companies"] if c["company_id"] == "google")
            self.assertNotIn("_full_items", g_comp)
            self.assertGreater(len(g_comp["items"]), 8)
            g_gens = [n["generation"] for n in g_comp["model_lineage"]]
            self.assertNotIn("Gemini 4 is", g_gens)
            self.assertTrue(any("helium" in g.lower() for g in g_gens))

            # refresh_ai_progress_live writes data/ai_progress_archive.json without dropping older archive items
            (data_dir / "ai_progress_archive.json").write_text(
                json.dumps(
                    {
                        "companies": [{"company_id": "google", "items": [{"id": "old_g_1", "company_id": "google", "date": "2026-09-01T00:00:00+08:00", "title": "Old Gemini milestone", "source_url": "https://blog.google/old-1"}]}],
                        "timeline": [{"id": "old_g_1", "company_id": "google", "date": "2026-09-01T00:00:00+08:00", "title": "Old Gemini milestone", "source_url": "https://blog.google/old-1"}],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            (data_dir / "live_wire.json").write_text(
                json.dumps({"items": [{"id": "wire_ai_1", "title": "Google releases Gemini Helium update", "url": "https://blog.google/helium-2", "source_name": "Google Blog", "published_at": "2026-12-22T11:00:00+08:00"}]}, ensure_ascii=False),
                encoding="utf-8",
            )
            ai_live_refresh.refresh_ai_progress_live(root, include_remote_first_hand=False)
            arch_after = json.loads((data_dir / "ai_progress_archive.json").read_text(encoding="utf-8"))
            arch_ids = {x.get("id") for x in arch_after.get("timeline") or []}
            self.assertIn("old_g_1", arch_ids)

        # 4. Bilingual helpers populate *_en cleanly when mocked
        with patch.object(bilingual, "_has_llm_translation_key", return_value=True), patch(
            "pipeline.gemini_pool.count_healthy_keys", return_value=1
        ), patch.object(
            bilingual,
            "_translate_texts_with_pipeline",
            side_effect=lambda texts, lang, **kw: ([f"EN: {i}" for i in range(len(texts))], 1, None),
        ):
            ai_doc = {
                "companies": [
                    {
                        "company_id": "google",
                        "model_lineage": [{"generation": "Gemini Helium", "status": "最新旗舰", "specs": "1M 上下文", "pricing_or_license": "商业", "highlight": "高并发编程旗舰"}],
                        "items": [{"id": "t1", "title": "谷歌发布新模型", "what_it_does": "提速三成", "limitations": "限频"}],
                    }
                ],
                "timeline": [{"id": "t1", "title": "谷歌发布新模型", "what_it_does": "提速三成", "limitations": "限频"}],
            }
            bilingual.enrich_en_ai_progress(ai_doc)
            self.assertEqual(ai_doc["timeline"][0]["title_en"], "EN: 0")
            self.assertTrue(ai_doc["companies"][0]["model_lineage"][0].get("highlight_en"))

            fin_doc = {"event_impacts": [{"title": "央行降准", "summary": "释放流动性", "tag": "宽松", "one_liner": "利好债市", "analysis": "银行受益"}]}
            bilingual.enrich_en_finance_impact(fin_doc)
            self.assertEqual(fin_doc["event_impacts"][0]["title_en"], "EN: 0")

    def test_v320_tech_daily_and_bilingual_coverage(self) -> None:
        from unittest.mock import patch
        from pipeline import bilingual, tech_daily_builder

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ai_doc = {
                "timeline": [
                    {
                        "id": "ai_1",
                        "date": "2026-12-22T22:08:00+08:00",
                        "company_name": "OpenAI",
                        "title": "OpenAI发布实时对话模型「GPT-Live-1.2」",
                        "what_it_does": "延迟低于200ms，支持多模态打断",
                        "source_name": "OpenAI Blog",
                        "source_url": "https://openai.com/blog/gpt-live-1-2",
                    },
                    {
                        "id": "ai_1_dup",
                        "date": "2026-12-22T22:15:00+08:00",
                        "company_name": "OpenAI",
                        "title": "OpenAI发布实时对话模型「GPT-Live-1.2」",
                        "what_it_does": "支持多模态实时语音对话",
                        "source_name": "TechCrunch",
                        "source_url": "https://techcrunch.com/gpt-live-1-2",
                    },
                    {
                        "id": "noise_stock",
                        "date": "2026-12-22T23:00:00+08:00",
                        "company_name": "Alphabet",
                        "title": "Alphabet股价上涨，美联储降息预期升温",
                        "what_it_does": "市场关注美股与关税谈判",
                        "source_name": "Reuters",
                        "source_url": "https://reuters.com/goog-stock",
                    },
                ]
            }
            cat_docs = {
                "tech": {
                    "events": [
                        {
                            "event_id": "ev_spx",
                            "published_at": "2026-12-22T05:20:00+08:00",
                            "title": "SpaceX V3助推器首次被塔臂接住",
                            "fact_summary": "星舰第16次试飞完成完整回收里程碑",
                            "sources": [{"source_name": "SpaceX", "url": "https://spacex.com/flight-16"}],
                        }
                    ]
                }
            }
            doc = tech_daily_builder.build_tech_daily_artifact(
                batch_id="batch-v320",
                generated_at_iso="2026-12-23T10:00:00+08:00",
                cat_docs=cat_docs,
                ai_progress_doc=ai_doc,
                live_wire_doc={"items": []},
                base_dir=root,
            )
            headlines = " ".join(it.get("headline_zh", "") for it in doc["items"])
            self.assertIn("GPT-Live-1.2", headlines)
            self.assertIn("SpaceX", headlines)
            self.assertNotIn("股价上涨", headlines)
            # Duplicate OpenAI items collapsed with merged sources
            openai_items = [it for it in doc["items"] if "GPT-Live-1.2" in it.get("headline_zh", "")]
            self.assertEqual(len(openai_items), 1)
            self.assertGreaterEqual(openai_items[0]["source_count"], 2)

        # Bilingual helpers on real v3.2.0 schema keys
        with patch.object(bilingual, "_has_llm_translation_key", return_value=True), patch(
            "pipeline.gemini_pool.count_healthy_keys", return_value=1
        ), patch.object(
            bilingual,
            "_translate_texts_with_pipeline",
            side_effect=lambda texts, lang, **kw: ([f"EN_{i}" for i in range(len(texts))], 1, None),
        ):
            fin_doc = {
                "event_impacts": [
                    {
                        "event_title": "芯片出口管制升级",
                        "event_summary": "影响先进制程供应链",
                        "tag": "半导体",
                        "one_liner": "国产替代预期升温",
                        "priced_in_analysis": {"expectation_gap": "市场已计价部分利空", "status_label": "部分计价"},
                        "bars": [{"sector": "GPU", "logic": "上游受限"}],
                        "tiered_stocks": [{"name": "NVDA", "exposure_logic": "算力受限"}],
                        "historical_precedents": [{"event_title": "2023管制", "market_reaction": "短跌后反弹"}],
                    }
                ]
            }
            bilingual.enrich_en_finance_impact(fin_doc)
            imp = fin_doc["event_impacts"][0]
            self.assertTrue(imp.get("event_title_en"))
            self.assertTrue(imp["priced_in_analysis"].get("expectation_gap_en"))
            self.assertTrue(imp["tiered_stocks"][0].get("exposure_logic_en"))
            self.assertTrue(imp["historical_precedents"][0].get("event_title_en"))

            storylines = {"s1": {"title": "中美关税博弈", "ai_analysis": {"core_fact": "双方重启谈判"}}}
            bilingual.enrich_en_storylines(storylines)
            self.assertTrue(storylines["s1"].get("title_en"))

            cal_events = [{"calendar_id": "c1", "title": "FOMC议息", "watch_variable": "点阵图"}]
            bilingual.enrich_en_calendar(cal_events)
            self.assertTrue(cal_events[0].get("watch_variable_en"))

            tools_list = [{"id": "t1", "summary": "开源推理引擎", "pain_point": "显存占用高", "best_for": "本地部署"}]
            bilingual.enrich_en_tech_tools(tools_list)
            self.assertTrue(tools_list[0].get("pain_point_en"))

    def test_v330_tech_daily_timestamps_region_and_dedup(self) -> None:
        from pipeline import tech_daily_builder

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cat_docs = {
                "global": {
                    "events": [
                        {
                            "event_id": "ev_bbc_spx",
                            "published_at": "2026-12-23T04:13:34+08:00",
                            "first_reported_at": "2026-12-23T04:13:34+08:00",
                            "title": "SpaceX 历史性地实现双重捕获星舰火箭",
                            "fact_summary": "星舰助推器与飞船首次在同一任务中被塔臂接住",
                            "sources": [{"source_name": "BBC News World", "published_at": "2026-12-23T04:13:34+08:00", "url": "https://bbc.com/news/spacex-catch"}],
                        }
                    ]
                },
                "finance": {
                    "events": [
                        {
                            "event_id": "ev_cnbc_spx",
                            "published_at": "2026-12-23T05:20:44+08:00",
                            "title": "SpaceX 在试飞中首次回收星舰助推器与飞船",
                            "fact_summary": "SpaceX 完成星舰完整回收",
                            "sources": [{"source_name": "CNBC", "published_at": "2026-12-23T05:20:44+08:00", "url": "https://cnbc.com/spacex-catch"}],
                        }
                    ]
                },
                "general": {
                    "events": [
                        {
                            "event_id": "ev_qq_spx_undated",
                            "published_at": None,
                            "title": "星舰首次实现“一塔双捕”，马斯克宣布两级都将复飞",
                            "fact_summary": "腾讯早报",
                            "sources": [{"source_name": "腾讯新闻综合早报", "published_at": None, "url": "https://view.inews.qq.com/a/20261223A03Y"}],
                        }
                    ]
                },
                "tech": {
                    "events": [
                        {
                            "event_id": "ev_grok_1",
                            "published_at": "2026-12-23T09:00:14+08:00",
                            "title": "马斯克旗下 Grok Bot 接入苹果 iMessage，支持加入群聊",
                            "fact_summary": "支持群聊投票",
                            "sources": [{"source_name": "IT之家", "published_at": "2026-12-23T09:00:14+08:00", "url": "https://www.ithome.com/1/046/041.htm"}],
                        },
                        {
                            "event_id": "ev_grok_2",
                            "published_at": "2026-12-23T09:00:14+08:00",
                            "title": "Grok Bot 接入苹果 iMessage，支持群聊投票与行程预订",
                            "fact_summary": "支持行程预订",
                            "sources": [{"source_name": "IT之家", "published_at": "2026-12-23T09:00:14+08:00", "url": "https://www.ithome.com/1/046/041.htm"}],
                        },
                        {
                            "event_id": "ev_cn_1",
                            "published_at": "2026-12-23T09:30:52+08:00",
                            "title": "逆矩阵发布用 AI 设计芯片的框架 PhysisSilicon",
                            "fact_summary": "国产 AI 芯片设计框架突破",
                            "sources": [{"source_name": "IT之家", "published_at": "2026-12-23T09:30:52+08:00", "url": "https://www.ithome.com/1/046/051.htm"}],
                        },
                        {
                            "event_id": "ev_noise_1",
                            "published_at": "2026-12-23T07:30:32+08:00",
                            "title": "华尔街见闻早餐 | 2026年12月23日",
                            "fact_summary": "AI 与芯片早间资讯汇总",
                            "sources": [{"source_name": "华尔街见闻", "url": "https://wallstreetcn.com/livenews/321939"}],
                        },
                        {
                            "event_id": "ev_noise_2",
                            "published_at": "2026-12-23T08:49:08+08:00",
                            "title": "摩托罗拉 Moto G68 跑分曝光：高通骁龙 6 Gen 5 芯片",
                            "fact_summary": "跑分曝光",
                            "sources": [{"source_name": "IT之家", "url": "https://www.ithome.com/1/046/036.htm"}],
                        },
                        {
                            "event_id": "ev_noise_3",
                            "published_at": "2026-12-23T10:19:59+08:00",
                            "title": "中国半导体行业协会：全力支持政府采取一切必要措施",
                            "fact_summary": "行业协会表态",
                            "sources": [{"source_name": "腾讯新闻", "url": "https://view.inews.qq.com/a/20261222A0EQ"}],
                        },
                    ]
                },
            }
            doc = tech_daily_builder.build_tech_daily_artifact(
                batch_id="batch-v330",
                generated_at_iso="2026-12-23T10:58:52+08:00",
                cat_docs=cat_docs,
                ai_progress_doc={"timeline": []},
                live_wire_doc={"items": []},
                base_dir=root,
            )
            self.assertEqual(doc["schema_version"], "2.0")
            items = doc["items"]
            # SpaceX collapsed to ONE entry at earliest BBC 04:13, NEVER 10:58
            spx = [x for x in items if x.get("entity") == "SpaceX"]
            self.assertEqual(len(spx), 1)
            self.assertTrue(spx[0]["occurred_at"].startswith("2026-12-23T04:13"))
            self.assertEqual(spx[0]["region"], "global")
            self.assertGreaterEqual(spx[0]["source_count"], 2)

            # Duplicate Grok Bot URLs merged into ONE entry
            grok = [x for x in items if "Grok" in x.get("headline_zh", "")]
            self.assertEqual(len(grok), 1)

            # Chinese AI chip framework tagged china
            cn = [x for x in items if "PhysisSilicon" in x.get("headline_zh", "")]
            self.assertEqual(len(cn), 1)
            self.assertEqual(cn[0]["region"], "china")

            # Noise rejected
            all_zh = " | ".join(x.get("headline_zh", "") for x in items)
            self.assertNotIn("早餐", all_zh)
            self.assertNotIn("跑分曝光", all_zh)
            self.assertNotIn("全力支持", all_zh)

            # LLM curation path exercises GeminiCallResult.error_message cleanly without AttributeError
            from unittest.mock import patch
            from pipeline.gemini_pool import GeminiCallResult
            fake_res = GeminiCallResult(
                ok=True,
                model_used="gemini-4-helium",
                data={
                    "items": [
                        {
                            "primary_id": spx[0]["id"],
                            "merged_ids": [],
                            "entity": "SpaceX",
                            "region": "global",
                            "highlight_token": "Starship",
                            "domain": "aerospace",
                            "importance": "milestone",
                            "headline_zh": "SpaceX「Starship」首次实现一塔双捕",
                            "headline_en": "SpaceX Starship completes first tower double catch",
                            "detail_zh": "助推器与飞船先后被发射塔机械臂接住回收。",
                            "detail_en": "Both booster and ship were caught by the launch tower arms.",
                            "breakthrough_zh": "轨道级火箭首次实现两级完整回收。",
                            "breakthrough_en": "First full recovery of an orbital-class rocket stack.",
                        }
                    ]
                },
            )
            with patch.object(tech_daily_builder, "collect_api_key_slots", return_value=[object()]), patch.object(
                tech_daily_builder, "call_gemini_json", return_value=fake_res
            ):
                doc_llm = tech_daily_builder.build_tech_daily_artifact(
                    batch_id="batch-v331",
                    generated_at_iso="2026-12-23T11:45:00+08:00",
                    cat_docs=cat_docs,
                    ai_progress_doc={"timeline": []},
                    live_wire_doc={"items": []},
                    base_dir=root,
                )
            self.assertEqual(doc_llm["generation_mode"], "llm_curated")
            self.assertEqual(doc_llm["model_used"], "gemini-4-helium")

    def test_v331_tech_daily_v20_taiwan_china_strict_filter_and_gpt_ada_dedup(self) -> None:
        from pipeline import tech_daily_builder

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cat_docs = {
                "tech": {
                    "events": [
                        # 5 separate GPT-Ada posts -> MUST merge into 1 at earliest 08:00
                        {"event_id": "a1", "published_at": "2026-12-22T08:00:00+08:00", "title": "深夜炸场！OpenAI 发布下一代模型 GPT-Ada", "fact_summary": "OpenAI GPT-Ada 面向受邀伙伴开放", "sources": [{"source_name": "爱范儿", "url": "https://ifanr.com/ada1"}]},
                        {"event_id": "a2", "published_at": "2026-12-22T09:39:00+08:00", "title": "OpenAI GPT-Ada 新模型发布，奥特曼称非常强大", "fact_summary": "GPT-Ada 强化科研与芯片设计", "sources": [{"source_name": "36氪", "url": "https://36kr.com/ada2"}]},
                        {"event_id": "a3", "published_at": "2026-12-22T10:33:00+08:00", "title": "OpenAI推出GPT-Ada与Voyager计划，前沿模型提前开放", "fact_summary": "Voyager 计划提前开放", "sources": [{"source_name": "IT之家", "url": "https://ithome.com/ada3"}]},
                        {"event_id": "a4", "published_at": "2026-12-22T10:50:00+08:00", "title": "OpenAI 发布 GPT-Ada", "fact_summary": "GPT-Ada 正式公布", "sources": [{"source_name": "OpenAI", "url": "https://openai.com/ada4"}]},
                        {"event_id": "a5", "published_at": "2026-12-22T18:31:00+08:00", "title": "OpenAI GPT-Ada 开启限量内测", "fact_summary": "开启受邀内测", "sources": [{"source_name": "量子位", "url": "https://qbitai.com/ada5"}]},
                        # Taiwan/TSMC, Shanghai, Accelerated Evolution -> MUST ALL be china
                        {"event_id": "cn_tsmc", "published_at": "2026-12-23T09:00:00+08:00", "title": "台积电发布新一代 2nm GAA 制程工艺突破", "fact_summary": "台湾新竹厂区量产良率提升", "sources": [{"source_name": "TechNews", "url": "https://technews.tw/tsmc-2nm"}]},
                        {"event_id": "cn_sh", "published_at": "2026-12-23T09:10:00+08:00", "title": "上海团队发布开源光量子计算芯片原型", "fact_summary": "国内光量子算力新进展", "sources": [{"source_name": "IT之家", "url": "https://ithome.com/sh-q"}]},
                        {"event_id": "cn_bot", "published_at": "2026-12-23T11:12:00+08:00", "title": "加速进化发布人形机器人 BOOSTER 1", "fact_summary": "身高95cm，23自由度", "sources": [{"source_name": "IT之家", "url": "https://ithome.com/booster1"}]},
                        # Hy-World 3 duplicate spellings -> 1 item
                        {"event_id": "hw1", "published_at": "2026-12-22T19:56:00+08:00", "title": "腾讯混元发布 Hy World 3：一张图生成 3D 世界", "fact_summary": "支持自由探索编辑", "sources": [{"source_name": "DoNews", "url": "https://donews.com/hw1"}]},
                        {"event_id": "hw2", "published_at": "2026-12-23T03:02:00+08:00", "title": "腾讯混元发布 8K 全景生成 3D 世界模型「Hy-World 3」", "fact_summary": "人类评测3.07分", "sources": [{"source_name": "腾讯", "url": "https://hunyuan.tencent.com/hw2"}]},
                        # Screenshot banned noise -> ALL MUST BE REJECTED
                        {"event_id": "b1", "published_at": "2026-12-22T16:14:00+08:00", "title": "港股收盘：恒生指数收涨0.07%，恒生科技指数收跌2.66%。AI应用股走低", "fact_summary": "港股行情", "sources": [{"source_name": "财联社", "url": "https://cls.cn/b1"}]},
                        {"event_id": "b2", "published_at": "2026-12-22T21:19:00+08:00", "title": "中国警告称，若美国实施国会提出的 AI 出口管制，将采取反制措施", "fact_summary": "政策警告", "sources": [{"source_name": "Reuters", "url": "https://reuters.com/b2"}]},
                        {"event_id": "b3", "published_at": "2026-12-23T10:14:00+08:00", "title": "民进党当局称特朗普“芯片在中国制造”说法是“错误言论” 国台办回应", "fact_summary": "政治回应", "sources": [{"source_name": "央视", "url": "https://cctv.com/b3"}]},
                        {"event_id": "b4", "published_at": "2026-12-22T13:26:00+08:00", "title": "2026 年最佳开源 AI 模型排行榜与对比", "fact_summary": "榜单汇总", "sources": [{"source_name": "Fello", "url": "https://fello.ai/b4"}]},
                        {"event_id": "b5", "published_at": "2026-12-22T18:01:00+08:00", "title": "实测 Kimi 首款 Flash 模型，养一只鹈鹕的钱，现在可以开一家动物园了", "fact_summary": "个人实测", "sources": [{"source_name": "博客", "url": "https://blog.example/b5"}]},
                        {"event_id": "b6", "published_at": "2026-12-22T18:11:00+08:00", "title": "由 GPT 驱动的 Bitrue AI 机器人庆祝 GPT-Ada 发布", "fact_summary": "币圈活动", "sources": [{"source_name": "PR", "url": "https://pr.example/b6"}]},
                        {"event_id": "b7", "published_at": "2026-12-22T15:38:00+08:00", "title": "Claude 假期活动：订阅用户额度翻倍，老用户获重置卡", "fact_summary": "促销优惠", "sources": [{"source_name": "IT之家", "url": "https://ithome.com/b7"}]},
                        {"event_id": "b8", "published_at": "2026-12-22T19:09:00+08:00", "title": "发布“地球最强”模型仅几天后 OpenAI首席科学家发长文呼吁放慢AI开发", "fact_summary": "观点呼吁", "sources": [{"source_name": "澎湃", "url": "https://thepaper.cn/b8"}]},
                    ]
                }
            }
            doc = tech_daily_builder.build_tech_daily_artifact(
                batch_id="batch-v20",
                generated_at_iso="2026-12-23T12:00:00+08:00",
                cat_docs=cat_docs,
                ai_progress_doc={"timeline": []},
                live_wire_doc={"items": []},
                base_dir=root,
            )
            self.assertEqual(doc["schema_version"], "2.0")
            items = doc["items"]
            ada = [x for x in items if "ada" in (x.get("headline_zh") or "").lower()]
            self.assertEqual(len(ada), 1)
            self.assertTrue(ada[0]["occurred_at"].startswith("2026-12-22T08:00"))
            self.assertGreaterEqual(ada[0]["source_count"], 5)

            hw = [x for x in items if "world 3" in (x.get("headline_zh") or "").lower() or "world3" in (x.get("headline_zh") or "").lower().replace("-", "").replace(" ", "")]
            self.assertEqual(len(hw), 1)
            self.assertEqual(hw[0]["region"], "china")

            for key in ("台积电", "上海", "BOOSTER 1"):
                matched = [x for x in items if key in (x.get("headline_zh") or "") or key in (x.get("detail_zh") or "")]
                self.assertEqual(len(matched), 1, f"expected 1 item for {key}, got {matched}")
                self.assertEqual(matched[0]["region"], "china", f"{key} must be china")

            blob = " | ".join(x.get("headline_zh", "") for x in items)
            for banned in ("恒生", "港股", "出口管制", "国台办", "排行榜", "鹈鹕", "Bitrue", "假期活动", "呼吁放慢"):
                self.assertNotIn(banned, blob)


if __name__ == "__main__":
    unittest.main()
