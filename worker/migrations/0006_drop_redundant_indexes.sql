-- MirrorBrief (镜信) D1 Schema Migration 0006: Drop unused/redundant secondary indexes to slash D1 rows_written
DROP INDEX IF EXISTS idx_wire_dedup;
DROP INDEX IF EXISTS idx_presence_logged_seen;
DROP INDEX IF EXISTS idx_daily_ip_day_visits;
DROP INDEX IF EXISTS idx_daily_ip_day_seen;
