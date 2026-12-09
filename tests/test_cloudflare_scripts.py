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


if __name__ == "__main__":
    unittest.main()
