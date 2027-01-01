-- barcode-odd-signs-census: products on sale whose barcode holds a sign outside plain printable ASCII (a tab, a line end). Count only.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 40000
SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND barcode GLOB '*[^ -~]*'
