-- Read only. Texts that hold a zero sign (char 0), which ends a text early in a search or an export.
SELECT (SELECT COUNT(*) FROM products WHERE instr(COALESCE(name,''),char(0))>0) AS product_names,
  (SELECT COUNT(*) FROM products WHERE instr(COALESCE(sku,'')||COALESCE(barcode,''),char(0))>0) AS product_codes,
  (SELECT COUNT(*) FROM customers WHERE instr(COALESCE(name,'')||COALESCE(phone,''),char(0))>0) AS customers
