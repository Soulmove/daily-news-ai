-- MirrorBrief (镜信) D1 Schema Migration 0008: Permanent All-Time IP Intelligence & Identity Profiles
-- Never pruned by the 45-day daily_ip_visits cleanup job.

CREATE TABLE IF NOT EXISTS ip_profiles (
    ip TEXT PRIMARY KEY,
    ip_prefix TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    asn INTEGER NOT NULL DEFAULT 0,
    as_org TEXT NOT NULL DEFAULT '',
    total_visits INTEGER NOT NULL DEFAULT 0,
    total_auth_visits INTEGER NOT NULL DEFAULT 0,
    total_guest_visits INTEGER NOT NULL DEFAULT 0,
    total_heartbeats INTEGER NOT NULL DEFAULT 0,
    active_days INTEGER NOT NULL DEFAULT 0,
    last_day_cst TEXT NOT NULL DEFAULT '',
    last_user_id INTEGER,
    last_username TEXT NOT NULL DEFAULT '',
    usernames_json TEXT NOT NULL DEFAULT '[]',
    device_ids_json TEXT NOT NULL DEFAULT '[]',
    platforms_json TEXT NOT NULL DEFAULT '[]',
    last_tab TEXT NOT NULL DEFAULT 'today',
    last_user_agent TEXT NOT NULL DEFAULT '',
    has_admin_login INTEGER NOT NULL DEFAULT 0,
    auto_category TEXT NOT NULL DEFAULT 'real_visitor',
    auto_reason TEXT NOT NULL DEFAULT '',
    manual_category TEXT NOT NULL DEFAULT '',
    manual_note TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ip_profiles_visits ON ip_profiles(total_visits DESC, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_ip_profiles_seen ON ip_profiles(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_ip_profiles_prefix ON ip_profiles(ip_prefix);

-- Idempotent backfill from existing daily_ip_visits history
INSERT OR IGNORE INTO ip_profiles (
    ip, ip_prefix, country, city, region, asn, as_org,
    total_visits, total_auth_visits, total_guest_visits, total_heartbeats,
    active_days, last_day_cst, last_user_id, last_username,
    usernames_json, device_ids_json, platforms_json,
    last_tab, last_user_agent, has_admin_login,
    auto_category, auto_reason, manual_category, manual_note,
    first_seen_at, last_seen_at, updated_at
)
SELECT
    d.ip,
    '',
    COALESCE(MAX(CASE WHEN d.country != '' THEN d.country END), ''),
    '',
    '',
    0,
    '',
    COALESCE(SUM(d.visit_count), 0),
    COALESCE(SUM(d.auth_visit_count), 0),
    COALESCE(SUM(d.guest_visit_count), 0),
    COALESCE(SUM(d.heartbeat_count), 0),
    COUNT(DISTINCT d.day_cst),
    MAX(d.day_cst),
    MAX(CASE WHEN d.last_user_id IS NOT NULL THEN d.last_user_id END),
    COALESCE(MAX(CASE WHEN d.last_username != '' THEN d.last_username END), ''),
    COALESCE(MAX(CASE WHEN d.usernames_json != '[]' AND d.usernames_json != '' THEN d.usernames_json END), '[]'),
    '[]',
    COALESCE(MAX(CASE WHEN d.platforms_json != '[]' AND d.platforms_json != '' THEN d.platforms_json END), '[]'),
    COALESCE(MAX(d.last_tab), 'today'),
    '',
    0,
    'real_visitor',
    '历史回填记录',
    '',
    '',
    MIN(d.first_seen_at),
    MAX(d.last_seen_at),
    MAX(d.last_seen_at)
FROM daily_ip_visits d
WHERE d.ip != ''
GROUP BY d.ip;

-- Mark any historically admin-logged IPs as self
UPDATE ip_profiles
SET has_admin_login = 1,
    auto_category = 'self',
    auto_reason = '历史曾登录管理员账号'
WHERE has_admin_login = 0
  AND EXISTS (
    SELECT 1 FROM users u
    WHERE u.role IN ('admin', 'super_admin')
      AND (
        u.id = ip_profiles.last_user_id
        OR INSTR(ip_profiles.usernames_json, '"' || u.username || '"') > 0
      )
  );
