# emdash-niaga-commerce

Toko online untuk situs [EmDash](https://github.com/emdash-cms/emdash), dibuat untuk penjual di Indonesia: produk
dengan lembar varian ala Shopee, stok yang tidak pernah terjual dua kali, keranjang dan checkout, antrean kerja pesanan
untuk packing dari HP, retur dan paket gagal kirim, voucher, akun pembeli, notifikasi email, laporan penjualan, dan
modul biaya operator (opsional). Pembayaran, pengiriman, dan cetak label datang dari plugin terpisah yang mengikuti
[emdash-niaga-commerce-contracts](https://github.com/baguskto/emdash-niaga-commerce/tree/main/packages/contracts), jadi toko bisa mengganti Mayar dengan gateway lain atau Biteship dengan
kurir lain tanpa mengubah tokonya.

English: [README.md](README.md).

**Status: 0.1, sudah di npm.** Sudah berjalan dari ujung ke ujung (lihat `examples/basic-store`) dan sudah diuji,
tetapi belum dipakai toko produksi.

![Antrean pesanan di 390 px](https://raw.githubusercontent.com/baguskto/emdash-niaga-commerce/main/docs/screenshots/orders-390.png)

## Fiturnya

- **Katalog**: produk, sampai dua jenis pilihan (warna, ukuran), lembar varian dengan isi-semua dan tempel satu kolom
  dari spreadsheet, foto dan video dari pustaka media EmDash, kategori, nama dalam Bahasa Indonesia dan Inggris,
  pencarian, dan `importCatalog()` untuk katalog JSON (ekspor Shopee bisa dipetakan ke sini).
- **Stok**: setiap unit dikunci saat pembeli checkout, dalam batch D1 yang sama dengan pesanannya. Constraint database
  (`reserved <= stock`) menolak unit terakhir yang dipesan dua kali, jadi dua pembeli tidak mungkin membayar satu
  barang. Pesanan yang tidak dibayar melepas stoknya saat batas waktu bayar lewat. Setiap perubahan tercatat di log stok.
- **Checkout**: checkout tamu dengan nomor WhatsApp, ongkir langsung dari plugin pengiriman, voucher, gratis ongkir dari
  belanja minimum, Cloudflare Turnstile, dan halaman bayar dari plugin pembayaran.
- **Pesanan**: antrean kerja sesuai urutan kerja: pesan kurir, cetak label, serahkan ke kurir. Aksi massal, ubah alamat
  sebelum kurir dipesan, batalkan pesanan yang belum dibayar (tagihannya ditutup di gateway), cek ulang pembayaran.
- **Retur dan gagal kirim**: buka kasus, kembalikan barang ke stok, tutup dengan kirim ulang, refund, tukar, saldo toko,
  atau tanpa tindakan.
- **Voucher**: batch kode kartu sekali pakai atau satu kode kampanye, potongan persen, nominal, atau ongkir, belanja
  minimum, khusus pesanan pertama, batas per pembeli dan kuota, dengan CSV kode untuk dicetak.
- **Akun pembeli** (opsional): masuk dengan Google, riwayat pesanan, dan alamat tersimpan. Tamu tidak perlu akun.
- **Event**: setiap perubahan masuk ke outbox (`niaga_events`) dan dikirim ke pelanggan event (email, print station,
  kode Anda sendiri) dengan percobaan ulang; pengiriman yang gagal tampil di admin dan bisa dikirim lagi.
- **Notifikasi**: email ke pembeli saat dibayar, dikirim, sampai, dan refund, lewat penyedia email EmDash.
- **Laporan**: penjualan per hari, produk dan varian terlaris, metode bayar, kurir, kota, voucher, pembeli yang kembali,
  dan kecepatan kirim, untuk owner dan super admin, dengan ekspor CSV.
- **Modul biaya operator** (opsional): untuk operator yang menjalankan toko untuk brand. Tarif dibekukan per pesanan,
  biaya gateway asli dari provider kalau tersedia, tagihan bulanan dalam PDF dan CSV.
- **Pengaturan toko**: zona waktu, mata uang, bahasa (Indonesia dan Inggris), awalan kode pesanan dan invoice, alamat
  pickup, kurir yang ditawarkan, jam batas kirim hari yang sama.

## Kebutuhan

- EmDash 1.7 atau 1.8 di Astro 7.4 dengan adapter Cloudflare, satu database D1, dan satu bucket R2.
- Paket Cloudflare Workers Paid (situs EmDash dengan plugin native lebih besar dari batas 3 MiB paket gratis).
- Node 22 atau lebih baru untuk build, disarankan pnpm.
- Satu plugin pembayaran dan satu plugin pengiriman, misalnya
  [emdash-niaga-payment-mayar](https://github.com/baguskto/emdash-niaga-payment-mayar) dan
  [emdash-niaga-shipping-biteship](https://github.com/baguskto/emdash-niaga-shipping-biteship).

## Instalasi

```bash
pnpm add emdash-niaga-commerce emdash-niaga-commerce-contracts emdash-niaga-payment-mayar emdash-niaga-shipping-biteship
```

Core 0.1.1 butuh contracts 0.3 (`^0.3.0`), begitu juga plugin provider yang dimuatnya: provider yang dibuat untuk minor
contracts lain ditolak saat start.

Untuk mencoba commit yang belum dirilis, pasang dari GitHub (`"github:baguskto/emdash-niaga-commerce#<sha>&path:/packages/core"`).
pnpm hanya mem-build paket git kalau diizinkan: kalau berhenti dengan `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`, tambahkan
kunci persis yang dicetaknya ke `allowBuilds` di `pnpm-workspace.yaml`, lalu jalankan instalasi lagi.

## Pasang di situs

`astro.config.mjs`:

```js
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { d1, r2 } from "@emdash-cms/cloudflare";
import { defineConfig } from "astro/config";
import emdash from "emdash/astro";
import { niagaCommerce, niagaStorefront } from "emdash-niaga-commerce";
import { niagaPaymentMayar } from "emdash-niaga-payment-mayar";
import { niagaShippingBiteship } from "emdash-niaga-shipping-biteship";

export default defineConfig({
  output: "server",
  adapter: cloudflare(),
  integrations: [
    react(),
    emdash({
      database: d1({ binding: "DB", session: "auto" }),
      storage: r2({ binding: "MEDIA" }),
      plugins: [
        niagaPaymentMayar({ mode: "production" }),
        niagaShippingBiteship(),
        niagaCommerce({
          // Nilai awal; semuanya bisa diubah nanti di Niaga > Store settings, dan yang di sana yang dipakai.
          store: {
            name: "Toko Saya",
            siteUrl: "https://toko-saya.id",
            orderPrefix: "TS",
            origin: { name: "Gudang", phone: "+6281200000000", line1: "Jl. Contoh No. 1", postalCode: "40132", country: "ID" },
            shipping: { provider: null, couriers: ["jne", "sicepat", "jnt", "anteraja"] },
          },
          superadmins: ["anda@contoh.id"],
          owners: ["owner@contoh.id"],
        }),
      ],
    }),
    // API storefront di /api/niaga/* dan webhook di /api/webhooks/<provider>.
    niagaStorefront(),
  ],
});
```

Urutan plugin tidak berpengaruh: provider mendaftar ke registry bersama, dan core mencarinya saat dibutuhkan.
`niagaStorefront({ basePath, webhookPath })` memindahkan kedua kelompok route kalau tema Anda butuh path lain.

`wrangler.jsonc` butuh binding D1 dan R2 yang sudah dipakai EmDash, dan cron trigger untuk tugas terjadwal Niaga
(kedaluwarsa pembayaran tiap menit, pelacakan tiap dua jam, sinkron biaya tiap hari):

```jsonc
{
  "d1_databases": [{ "binding": "DB", "database_name": "toko-saya" }],
  "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "toko-saya-media" }],
  "triggers": { "crons": ["* * * * *"] }
}
```

### Opsi

| Opsi | Bawaan | Fungsinya |
| --- | --- | --- |
| `store` | bawaan core | Pengaturan toko awal (lihat `StoreSettings`). Halaman Store settings di admin menimpanya per kunci |
| `d1Binding` | `"DB"` | Binding D1 berisi tabel EmDash dan tabel `niaga_` |
| `queueBinding` | tidak ada | Queue untuk webhook: route langsung menjawab dan consumer queue Anda memanggil `processQueuedWebhook(msg)` dari `emdash-niaga-commerce/host`. Tanpa queue, webhook diproses langsung; sisanya diproses tugas tiap menit |
| `migrations` | `"auto"` | `"auto"` menjalankan migrasi pada request pertama sebuah isolate; `"manual"` mengharapkan `niaga migrate` saat deploy |
| `superadmins`, `owners` | tidak ada | Mengisi peran commerce sekali; baris yang diubah di admin tidak pernah ditimpa |
| `providerPlugins` | `{}` | Id provider ke id plugin EmDash, untuk plugin provider yang tidak bernama `niaga-<jenis>-<id>` |
| `env` | lihat di bawah | Nama variabel Worker, kalau milik Anda berbeda |

## Migrasi database

Semua tabel berawalan `niaga_` dan berada di database D1 yang sama dengan EmDash. Dengan `migrations: "auto"` (bawaan)
skema dipasang pada request pertama tiap isolate; aman diulang dan cepat. Untuk menjalankannya saat deploy:

```bash
pnpm exec niaga migrate --print                       # SQL-nya, untuk diperiksa atau dijalankan sendiri
pnpm exec niaga migrate --database DB --remote        # lewat wrangler d1 execute
pnpm exec niaga migrate --database DB --local         # database dev lokal
```

## Secret dan pengaturan

Kredensial provider disimpan di plugin provider: pasang sebagai secret Worker (nama env ada di README tiap plugin,
misalnya `MAYAR_API_KEY`) atau di halaman pengaturan plugin di admin EmDash. Secret Worker menang atas pengaturan.
Core membaca:

| Variabel Worker | Untuk |
| --- | --- |
| `TURNSTILE_SECRET` | Cek Turnstile saat checkout (opsional; tanpa ini checkout jalan tanpa cek) |
| `GOOGLE_CLIENT_ID` | Masuk dengan Google untuk pembeli (opsional; tanpa ini akun mati) |
| `PUBLIC_SITE_URL` | URL toko di email, invoice, dan link kembali dari pembayaran (menimpa pengaturan) |

Pasang dengan `wrangler secret put NAMA`. Jangan pernah di-commit; untuk `astro dev` taruh di `.dev.vars`, yang
diabaikan git.

## Login, peran, dan Cloudflare Access

Niaga memakai login EmDash. Di produksi, taruh admin di belakang Cloudflare Access dan biarkan EmDash memetakan grup
identity provider Anda ke level perannya. Di atas itu, Niaga punya tiga peran commerce:

| Peran | Bisa |
| --- | --- |
| Staff | Today, Orders, Products, Returns, Vouchers (tanpa angka penjualan) |
| Owner | Semua yang bisa staff, plus Sales, Store settings, impor katalog, dan batch voucher baru |
| Super admin | Semuanya, plus modul biaya, tagihan, dan daftar orang dan peran |

Baris di daftar orang Niaga (Store settings) menentukan peran berdasarkan email. Tanpa baris, Editor EmDash menjadi
owner, sedangkan Contributor atau Author menjadi staff. Super admin selalu berupa baris eksplisit (isi dengan
`superadmins`), kecuali selama belum ada super admin sama sekali, saat Admin EmDash dihitung sebagai super admin supaya
peran pertama bisa diatur. Super admin aktif terakhir tidak bisa dihapus, dan tidak ada yang bisa mengubah barisnya
sendiri. Setiap panggilan API admin memeriksa peran lagi di server.

## Halaman admin

Halaman muncul di bawah **Niaga** di sidebar admin EmDash (`/_emdash/admin/plugins/niaga-commerce/...`). Halaman memakai
design token EmDash sendiri, jadi ikut tema terang dan gelapnya, dan dibuat untuk HP 390 px lebih dulu.

| Halaman | Untuk apa | Tangkapan layar |
| --- | --- | --- |
| Today | Antrean kerja: pesan kurir, cetak, serahkan, masalah, retur terbuka, stok menipis | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/today-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/today-1440.png) |
| Orders | Tab tahap dengan jumlah, cari, filter, aksi massal; halaman pesanan dengan langkah berikutnya, data label, timeline | [daftar 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/orders-390.png), [daftar 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/orders-1440.png), [pesanan 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/order-detail-390.png), [pesanan 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/order-detail-1440.png) |
| Products | Daftar dengan stok menipis; lembar varian, pilihan, foto dari pustaka media, log stok | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/products-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/products-1440.png), [lembar 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/variant-sheet-390.png), [lembar 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/variant-sheet-1440.png) |
| Returns | Kasus terbuka dan selesai, kembalikan ke stok, tutup dengan keputusan | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/returns-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/returns-1440.png) |
| Vouchers | Batch dengan pemakaian, jeda atau akhiri, kode sebagai CSV, batch baru | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/vouchers-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/vouchers-1440.png) |
| Sales | Owner dan super admin: satu periode dibanding periode sebelumnya, per hari, yang terjual, CSV | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/reports-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/reports-1440.png) |
| Fees | Super admin, modul biaya aktif: transaksi, ringkasan, tagihan, tarif | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/fees-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/fees-1440.png) |
| Store settings | Toko, bahasa dan wilayah, checkout, provider, alamat pickup, notifikasi, peran, pengiriman event | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/settings-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/settings-1440.png) |

Admin mengikuti bahasa EmDash kalau Bahasa Indonesia atau Inggris, selain itu bahasa bawaan toko.

## API storefront dan webhook

`niagaStorefront()` menambahkan route JSON yang dipanggil tema dari browser (atau impor `emdash-niaga-commerce/server`
di halaman Astro dan baca database langsung, seperti `examples/basic-store`):

| Route | Fungsinya |
| --- | --- |
| `GET /api/niaga/catalog?q=&category=&sort=` | Produk dan kategori |
| `GET /api/niaga/products/<slug>` | Data halaman produk dan JSON-LD |
| `GET, POST /api/niaga/cart` | Keranjang di cookie httpOnly: tambah, ubah, hapus, voucher, kosongkan |
| `GET /api/niaga/areas?q=` | Cari area dari plugin pengiriman |
| `POST /api/niaga/rates` | Ongkir untuk isi keranjang |
| `POST /api/niaga/checkout` | Membuat pesanan, mengunci stok, mengembalikan URL bayar |
| `GET /api/niaga/orders/<kode>?t=<token>` | Data halaman pesanan pembeli (pesanan belum dibayar dicek ulang ke gateway) |
| `GET /api/niaga/vouchers/<kode>` | Halaman voucher; pembukaan pertama memulai masa berlaku kode kartu |
| `/api/niaga/auth/google/*`, `/api/niaga/account*` | Masuk dengan Google (opsional) dan akun pembeli |

Penolakan dari provider (misalnya kode pos yang tidak dikenal kurir) dijawab dengan status 502, `error.code:
"provider"`, dan alasan dari provider, supaya tema bisa menampilkannya.

Gateway dan kurir mengirim ke `/api/webhooks/<id provider>`, misalnya `/api/webhooks/mayar` dan `/api/webhooks/biteship`.
Setiap kiriman diverifikasi oleh providernya, disimpan sekali per id event, dan diproses berurutan; webhook pembayaran
tidak pernah dipercaya begitu saja dan status bayar selalu dibaca ulang dari gateway.

## Print station dan kode Anda sendiri

Core mengisi document source di registry, jadi plugin cetak seperti
[emdash-niaga-autoprint](https://github.com/baguskto/emdash-niaga-autoprint) membaca dokumen pesanan dan label kurir
tanpa berbicara dengan kurir, dan mencatat label yang sudah dicetak dari server lewat `recordPrint()` (pesanan pindah ke
"serahkan ke kurir", salinan berikutnya bertanda REPRINT, riwayat pesanan menyebut nama stasiunnya). Dokumen pesanan
membawa `publicTrackingUrl` tanpa token akses untuk QR di paket: isi halaman cek pesanan toko sebagai **Halaman lacak
publik** di Store settings (`paths.track`, misalnya `/orders/lookup?code={code}`); kosong berarti halaman pesanan tanpa
tokennya. Untuk bereaksi pada pesanan dari kode Anda sendiri, berlangganan event:

```ts
import { subscribe } from "emdash-niaga-commerce-contracts";

subscribe({ subscriber: "sheet-saya", types: ["order.paid"], handle: async (event) => { /* ... */ } });
```

Setiap pelanggan punya kursor sendiri, dicoba ulang dengan jeda, dan diparkir setelah gagal berulang kali; kiriman yang
diparkir tampil di Store settings dengan tombol untuk mengirim lagi.

## Coba di lokal

`examples/basic-store` di repositori ini adalah situs EmDash lengkap dengan provider pembayaran dan pengiriman tiruan:

```bash
pnpm install && pnpm build
cd examples/basic-store
pnpm dev                     # http://localhost:4410, admin di /_emdash/admin (login dev)
bash scripts/e2e.sh          # checkout, bayar lewat webhook, pesan kurir, label, cetak, serahkan: PASS atau FAIL
```

`NIAGA_PROVIDERS=live pnpm dev` menjalankan toko yang sama dengan Mayar dan Biteship (kredensial di `.dev.vars`).

## Pengembangan

```bash
pnpm install
pnpm --filter emdash-niaga-commerce typecheck
pnpm --filter emdash-niaga-commerce test
pnpm --filter emdash-niaga-commerce build
```

Tes berjalan di SQLite bawaan Node lewat shim D1 kecil (`emdash-niaga-commerce/testing`), dengan provider tiruan dari
contracts. Setelah mengubah `migrations/*.sql`, jalankan `pnpm --filter emdash-niaga-commerce gen`.

## Lisensi

MIT
