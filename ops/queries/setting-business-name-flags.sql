-- setting-business-name-flags: is the shop's own name stored, so that texts
-- which fall back to a built-in name can read it from settings instead.
--   present              1 when the settings row 'business_name' exists
--   filled               1 when its trimmed value is not empty
--   value_chars          length of the trimmed value (the text itself stays in Settings)
--   is_builtin_name_1/2  1 when the value equals one of the two names the code
--                        carries as its fallback today
-- Flags and one length only. Read-only.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 10
SELECT
  COUNT(*) AS present,
  COALESCE(MAX(CASE WHEN trim(COALESCE(value, '')) <> '' THEN 1 ELSE 0 END), 0) AS filled,
  COALESCE(MAX(length(trim(COALESCE(value, '')))), 0) AS value_chars,
  COALESCE(MAX(CASE WHEN trim(COALESCE(value, '')) = 'Leang Cosmetics' THEN 1 ELSE 0 END), 0) AS is_builtin_name_1,
  COALESCE(MAX(CASE WHEN trim(COALESCE(value, '')) = 'Leang Beauty' THEN 1 ELSE 0 END), 0) AS is_builtin_name_2
FROM settings
WHERE key = 'business_name'
