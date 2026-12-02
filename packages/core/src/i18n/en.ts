/** English messages. Keys are stable; `{name}` is a parameter. The Indonesian catalogue (id.ts) has the same keys. */
export const en = {
	"settings.invalid": "This setting is not valid: {field}.",
	"eta.hours": "{range} hours",
	"eta.days": "{range} days",

	"catalog.category_name_required": "Give the category a name.",
	"catalog.product_not_found": "Product not found.",
	"catalog.invalid_weight": "Weight must be a whole number of grams, 0 or more.",
	"catalog.invalid_status": "Unknown product status.",
	"catalog.name_required": "Give the product a name.",
	"catalog.slug_taken": "Another product already uses the address {slug}.",

	"stock.stale_page": "This page was opened before an update. Reload the page, then save again.",
	"stock.invalid_stock": "Stock must be a whole number, 0 or more.",
	"stock.invalid_price": "Price is not valid.",
	"stock.invalid_sku": "SKU may use letters, digits, dot, dash, underscore and slash (up to 64).",
	"stock.below_reserved": "Stock cannot go below {reserved}: buyers who have not paid yet hold those units. Stock now: {stock}.",
	"stock.changed_meanwhile": "Stock just changed (an order came in). Reload the page, then save again.",
	"stock.sku_taken": "Another variant already uses this SKU.",
	"stock.too_many_axes": "At most 3 option types per product.",
	"stock.too_many_values": "At most 60 values per option type.",
	"stock.too_many_variants": "At most 400 variants per product.",
} as const;
