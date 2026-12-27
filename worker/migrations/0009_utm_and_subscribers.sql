-- MirrorBrief (镜信) D1 Schema Migration 0009: UTM Channel Attribution & Email Digest Subscribers

CREATE TABLE IF NOT EXISTS channel_attribution (
    day_cst TEXT NOT NULL,
    utm_source TEXT NOT NULL DEFAULT '',
    utm_medium TEXT NOT NULL DEFAULT '',
    utm_campaign TEXT NOT NULL DEFAULT '',
    referrer_host TEXT NOT NULL DEFAULT '',
    landing_tab TEXT NOT NULL DEFAULT 'today',
    visits INTEGER NOT NULL DEFAULT 0,
    auth_visits INTEGER NOT NULL DEFAULT 0,
    guest_visits INTEGER NOT NULL DEFAULT 0,
    ips_json TEXT NOT NULL DEFAULT '[]',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (day_cst, utm_source, utm_medium, utm_campaign, referrer_host, landing_tab)
);
CREATE INDEX IF NOT EXISTS idx_channel_attr_day ON channel_attribution(day_cst DESC, visits DESC);

CREATE TABLE IF NOT EXISTS email_subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    lang TEXT NOT NULL DEFAULT 'zh',
    topics_json TEXT NOT NULL DEFAULT '["tech_daily","today"]',
    status TEXT NOT NULL DEFAULT 'active',
    unsubscribe_token TEXT NOT NULL UNIQUE,
    utm_source TEXT NOT NULL DEFAULT '',
    utm_medium TEXT NOT NULL DEFAULT '',
    utm_campaign TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_sub_status ON email_subscribers(status, created_at DESC);
