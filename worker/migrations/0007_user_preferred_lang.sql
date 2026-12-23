-- MirrorBrief (镜信) v3.3.0 Account-Locked Language Preference Migration (0007)
ALTER TABLE users ADD COLUMN preferred_lang TEXT NOT NULL DEFAULT '';
