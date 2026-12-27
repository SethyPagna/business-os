-- account-name-shapes-20261227: counts of account name shapes (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 20000
SELECT
 (SELECT COUNT(*) FROM users) AS staff_accounts,
 (SELECT COUNT(*) FROM users WHERE SUBSTR(username,1,1) NOT GLOB '[A-Za-z0-9]' AND UNICODE(SUBSTR(username,1,1))<128) AS staff_names_starting_with_a_sign,
 (SELECT COUNT(*) FROM login_lockouts) AS waiting_rows,
 (SELECT COUNT(*) FROM login_lockouts WHERE locked_until IS NOT NULL) AS rows_with_a_wait,
 (SELECT COUNT(*) FROM login_lockouts WHERE SUBSTR(username,1,1) NOT GLOB '[A-Za-z0-9]' AND UNICODE(SUBSTR(username,1,1))<128) AS rows_starting_with_a_sign,
 (SELECT COALESCE(MAX(failed_count),0) FROM login_lockouts WHERE SUBSTR(username,1,1) NOT GLOB '[A-Za-z0-9]' AND UNICODE(SUBSTR(username,1,1))<128) AS most_tries_in_those,
 (SELECT COUNT(*) FROM login_lockouts WHERE updated_at>='2026-12-27 11:07') AS rows_touched_since_1107,
 (SELECT COUNT(*) FROM login_lockouts WHERE updated_at>='2026-12-27 11:07' AND SUBSTR(username,1,1) NOT GLOB '[A-Za-z0-9]' AND UNICODE(SUBSTR(username,1,1))<128) AS of_these_starting_with_a_sign;
