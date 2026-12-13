-- Optional per-pool member share overrides for subscription mode (Gemini weekly pool / third-party Claude weekly pool).
-- NULL = inherit `quota_pct` (which itself stays NULL = auto-equal split); 0 = no share in that pool.
ALTER TABLE members ADD COLUMN quota_pct_gemini REAL;
ALTER TABLE members ADD COLUMN quota_pct_3p REAL;
