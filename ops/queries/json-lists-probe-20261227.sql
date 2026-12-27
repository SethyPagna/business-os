-- json-lists-probe-20261227: how the database hands on lists built in subqueries (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 json_type(json_array((SELECT json_group_array(1))), '$[0]') AS scalar_subquery,
 (SELECT json_type(json_array(x), '$[0]') FROM (SELECT json_group_array(1) AS x)) AS derived_table,
 (WITH m AS (SELECT json_group_array(1) AS x) SELECT json_type(json_array(x), '$[0]') FROM m) AS cte,
 (WITH m AS MATERIALIZED (SELECT json_group_array(1) AS x) SELECT json_type(json_array(x), '$[0]') FROM m) AS materialized_cte,
 json_type(json_object('a', (SELECT json_object('b', 1))), '$.a') AS object_in_subquery,
 json_type(json_array(json((SELECT json_group_array(1)))), '$[0]') AS with_json_around,
 (SELECT COUNT(*) FROM returns WHERE COALESCE(return_scope,'customer')='customer' AND status='cancelled') AS cancelled_customer_returns,
 (SELECT COUNT(*) FROM returns WHERE COALESCE(return_scope,'customer')='customer') AS customer_returns;
