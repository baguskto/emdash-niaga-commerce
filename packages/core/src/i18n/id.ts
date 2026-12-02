/** Pesan dalam Bahasa Indonesia. Kuncinya sama dengan en.ts. */
import type { en } from "./en.js";

export const id: Record<keyof typeof en, string> = {
	"settings.invalid": "Pengaturan ini tidak valid: {field}.",
	"eta.hours": "{range} jam",
	"eta.days": "{range} hari",

	"catalog.category_name_required": "Isi nama kategori.",
	"catalog.product_not_found": "Produk tidak ditemukan.",
	"catalog.invalid_weight": "Berat harus angka bulat dalam gram, 0 atau lebih.",
	"catalog.invalid_status": "Status produk tidak dikenal.",
	"catalog.name_required": "Isi nama produk.",
	"catalog.slug_taken": "Alamat {slug} sudah dipakai produk lain.",

	"stock.stale_page": "Halaman ini dibuka sebelum pembaruan. Muat ulang halaman lalu simpan lagi.",
	"stock.invalid_stock": "Stok harus angka 0 atau lebih.",
	"stock.invalid_price": "Harga tidak valid.",
	"stock.invalid_sku": "SKU boleh berisi huruf, angka, titik, strip, garis bawah dan garis miring (maksimal 64).",
	"stock.below_reserved": "Stok tidak bisa di bawah {reserved} (sedang dipesan pembeli yang belum bayar). Stok sekarang {stock}.",
	"stock.changed_meanwhile": "Stok baru saja berubah (ada pesanan masuk). Muat ulang halaman lalu simpan lagi.",
	"stock.sku_taken": "SKU ini sudah dipakai varian lain.",
	"stock.too_many_axes": "Maksimal 3 jenis pilihan per produk.",
	"stock.too_many_values": "Maksimal 60 pilihan per jenis.",
	"stock.too_many_variants": "Maksimal 400 varian per produk.",
};
