# emdash-niaga-commerce

An online store for [EmDash](https://github.com/emdash-cms/emdash) sites, built for Indonesian sellers: products with a
Shopee-style variant sheet, stock that never oversells, cart and checkout, an order work queue for packing on a phone,
returns and failed deliveries, vouchers, buyer accounts, email notifications, sales reports and an optional operator
fee module. Payments, shipping and printing come from separate plugins that implement
[emdash-niaga-commerce-contracts](https://github.com/baguskto/emdash-niaga-commerce/tree/main/packages/contracts), so a store can swap Mayar for another gateway or Biteship for another
carrier without touching the store.

Bahasa Indonesia: [README.id.md](README.id.md).

**Status: 0.1, on npm.** It runs end to end (see `examples/basic-store`) and is tested, but it has not run a production
store yet.

![Orders work queue at 390 px](https://raw.githubusercontent.com/baguskto/emdash-niaga-commerce/main/docs/screenshots/orders-390.png)

## What it does

- **Catalogue**: products, up to two option types (colour, size), a variant sheet with set-all and paste-a-column,
  photos and videos picked from the EmDash media library, categories, Indonesian and English names, search, and
  `importCatalog()` for a JSON catalogue (Shopee exports map onto it).
- **Stock**: every unit is reserved when a buyer checks out, in the same D1 batch as the order. A database constraint
  (`reserved <= stock`) refuses the last unit twice, so two buyers can never pay for one item. Unpaid orders give their
  units back when the payment deadline passes. Every change is in a stock log.
- **Checkout**: guest checkout by WhatsApp number, live courier rates from the shipping plugin, vouchers, free shipping
  from a minimum spend, Cloudflare Turnstile, and a hosted payment page from the payment plugin.
- **Orders**: a work queue in the order things happen: book the courier, print the label, hand over. Bulk actions,
  address edits before booking, cancelling an unpaid order (its invoice is closed at the gateway), re-check payment.
- **Returns and failed deliveries**: open a case, restock what came back, close it with resend, refund, exchange,
  store credit or no action.
- **Vouchers**: batches of single-use card codes or one campaign code, percent, amount or shipping discounts, minimum
  spend, first order only, per-buyer limits and quotas, with a CSV of codes for printing.
- **Buyer accounts** (optional): Google sign-in, order history and saved addresses. Guests never need an account.
- **Events**: every change goes into an outbox (`niaga_events`) and is delivered to subscribers (emails, the print
  station, your own code) with retries; failed deliveries show in the admin and can be sent again.
- **Notifications**: emails to buyers on payment, shipping, delivery and refunds through EmDash's email provider.
- **Reports**: sales by day, best products and variants, payment methods, couriers, cities, vouchers, returning
  buyers and dispatch speed, for owners and super admins, with CSV export.
- **Operator fee module** (optional): for an operator who runs stores for brands. Frozen rates per order, gateway fees
  from the provider when it reports them, monthly statements with PDF and CSV.
- **Store settings**: time zone, currency, languages (English and Indonesian), order and invoice prefixes, pickup
  address, couriers offered, dispatch cut-off.

## Requirements

- EmDash 1.7 or 1.8 on Astro 7.4 with the Cloudflare adapter, a D1 database and an R2 bucket.
- A Cloudflare Workers Paid plan (an EmDash site with native plugins is larger than the free plan's 3 MiB).
- Node 22 or later for builds, pnpm recommended.
- A payment plugin and a shipping plugin, for example
  [emdash-niaga-payment-mayar](https://github.com/baguskto/emdash-niaga-payment-mayar) and
  [emdash-niaga-shipping-biteship](https://github.com/baguskto/emdash-niaga-shipping-biteship).

## Install

```bash
pnpm add emdash-niaga-commerce emdash-niaga-commerce-contracts emdash-niaga-payment-mayar emdash-niaga-shipping-biteship
```

Core 0.1.1 needs contracts 0.3 (`^0.3.0`), and so do the provider plugins it loads: a provider built for another
contract minor is refused at startup.

To try an unreleased commit, install from GitHub instead (`"github:baguskto/emdash-niaga-commerce#<sha>&path:/packages/core"`).
pnpm builds git packages on install only when allowed: if it stops with `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`, add the
exact key it prints to `allowBuilds` in `pnpm-workspace.yaml` and run the install again.

## Wire it into the site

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
          // Defaults; every value can be changed later in Niaga > Store settings, which wins.
          store: {
            name: "Toko Saya",
            siteUrl: "https://toko-saya.id",
            orderPrefix: "TS",
            origin: { name: "Gudang", phone: "+6281200000000", line1: "Jl. Contoh No. 1", postalCode: "40132", country: "ID" },
            shipping: { provider: null, couriers: ["jne", "sicepat", "jnt", "anteraja"] },
          },
          superadmins: ["you@example.com"],
          owners: ["owner@example.com"],
        }),
      ],
    }),
    // Storefront API at /api/niaga/* and webhooks at /api/webhooks/<provider>.
    niagaStorefront(),
  ],
});
```

The order of plugins does not matter: providers register into a shared registry, and core looks them up when it needs
them. `niagaStorefront({ basePath, webhookPath })` moves the two route groups if your theme needs other paths.

`wrangler.jsonc` needs the D1 and R2 bindings EmDash already uses, and a cron trigger for Niaga's scheduled tasks
(payment expiry every minute, tracking every two hours, fee sync daily):

```jsonc
{
  "d1_databases": [{ "binding": "DB", "database_name": "my-store" }],
  "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "my-store-media" }],
  "triggers": { "crons": ["* * * * *"] }
}
```

### Options

| Option | Default | What it does |
| --- | --- | --- |
| `store` | built-in defaults | Store settings to start from (see `StoreSettings`). The admin's Store settings page overrides them key by key |
| `d1Binding` | `"DB"` | D1 binding with EmDash's tables and the `niaga_` tables |
| `queueBinding` | none | Queue for webhooks: the route answers at once and your queue consumer calls `processQueuedWebhook(msg)` from `emdash-niaga-commerce/host`. Without it webhooks are processed inline; anything left over is processed by the minute task |
| `migrations` | `"auto"` | `"auto"` applies migrations on an isolate's first request; `"manual"` expects `niaga migrate` in your deploy |
| `superadmins`, `owners` | none | Seeds the commerce roles once; rows changed in the admin are never overwritten |
| `providerPlugins` | `{}` | Provider id to EmDash plugin id, for provider plugins not named `niaga-<kind>-<id>` |
| `env` | see below | Names of Worker variables, if yours differ |

## Database migrations

All tables start with `niaga_` and live in the same D1 database as EmDash. With `migrations: "auto"` (the default) the
schema is applied on the first request of each isolate; it is idempotent and quick. To run them in your deploy instead:

```bash
pnpm exec niaga migrate --print                       # the SQL, to review or apply yourself
pnpm exec niaga migrate --database DB --remote        # through wrangler d1 execute
pnpm exec niaga migrate --database DB --local         # the local dev database
```

## Secrets and settings

Provider credentials live with the provider plugin: set them as Worker secrets (the env names are in each plugin's
README, for example `MAYAR_API_KEY`) or in the plugin's settings page in the EmDash admin. A Worker secret wins over a
setting. Core reads:

| Worker variable | Needed for |
| --- | --- |
| `TURNSTILE_SECRET` | Turnstile check on checkout (optional; without it checkout runs without the check) |
| `GOOGLE_CLIENT_ID` | Google sign-in for buyers (optional; without it accounts are off) |
| `PUBLIC_SITE_URL` | The storefront URL in emails, invoices and payment return links (overrides the setting) |

Set them with `wrangler secret put NAME`. Never commit them; for `astro dev` put them in `.dev.vars`, which is
git-ignored.

## Sign-in, roles and Cloudflare Access

Niaga uses EmDash's own login. In production, put the admin behind Cloudflare Access and let EmDash map your identity
provider's groups to its role levels. On top of that, Niaga has three commerce roles:

| Role | Can |
| --- | --- |
| Staff | Today, Orders, Products, Returns, Vouchers (no sales figures) |
| Owner | Everything staff can, plus Sales, Store settings, catalogue import and new voucher batches |
| Super admin | Everything, plus the fee module, statements and the list of people and roles |

A row in Niaga's list of people (Store settings) decides the role by email. Without a row, an EmDash Editor is an owner
and a Contributor or Author is staff. Super admin is only ever an explicit row (seed it with `superadmins`), except
while no super admin exists at all, when an EmDash Admin counts as one so the first roles can be set. The last active
super admin can never be removed, and nobody changes their own row. Every admin API call checks the role again on the
server.

## Admin pages

The pages appear under **Niaga** in the EmDash admin sidebar (`/_emdash/admin/plugins/niaga-commerce/...`). They use
EmDash's own design tokens, so they follow its light and dark themes, and they are built for a 390 px phone first.

| Page | What it is for | Screenshots |
| --- | --- | --- |
| Today | The work queue: book the courier, print, hand over, problems, open returns, low stock | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/today-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/today-1440.png) |
| Orders | Stage tabs with counts, search, filters, bulk actions; the order page with its next step, label data, timeline | [list 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/orders-390.png), [list 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/orders-1440.png), [order 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/order-detail-390.png), [order 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/order-detail-1440.png) |
| Products | The list with low stock; the variant sheet, options, photos from the media library, stock log | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/products-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/products-1440.png), [sheet 390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/variant-sheet-390.png), [sheet 1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/variant-sheet-1440.png) |
| Returns | Open and closed cases, restock, close with a decision | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/returns-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/returns-1440.png) |
| Vouchers | Batches with usage, pause or end, codes as CSV, new batch | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/vouchers-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/vouchers-1440.png) |
| Sales | Owners and super admins: a period against the one before, day by day, what sold, CSV | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/reports-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/reports-1440.png) |
| Fees | Super admins, fee module on: transactions, summary, statements, rates | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/fees-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/fees-1440.png) |
| Store settings | Store, language and region, checkout, providers, pickup address, notifications, roles, event deliveries | [390](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/settings-390.png), [1440](https://github.com/baguskto/emdash-niaga-commerce/blob/main/docs/screenshots/settings-1440.png) |

The admin follows EmDash's language when it is English or Indonesian, otherwise the store's default language.

## Storefront API and webhooks

`niagaStorefront()` adds JSON routes your theme calls from the browser (or import `emdash-niaga-commerce/server` in
Astro pages and read the database directly, as `examples/basic-store` does):

| Route | What it does |
| --- | --- |
| `GET /api/niaga/catalog?q=&category=&sort=` | Products and categories |
| `GET /api/niaga/products/<slug>` | Product page data and JSON-LD |
| `GET, POST /api/niaga/cart` | The cart in an httpOnly cookie: add, set, remove, voucher, clear |
| `GET /api/niaga/areas?q=` | Area search from the shipping plugin |
| `POST /api/niaga/rates` | Courier rates for the cart |
| `POST /api/niaga/checkout` | Places the order, reserves stock, returns the payment URL |
| `GET /api/niaga/orders/<code>?t=<token>` | The buyer's order page data (re-checks an unpaid order with the gateway) |
| `GET /api/niaga/vouchers/<code>` | Voucher landing; the first open starts a card code's validity |
| `/api/niaga/auth/google/*`, `/api/niaga/account*` | Optional Google sign-in and the buyer's account |

A provider refusal (for example a postal code the carrier does not know) comes back as status 502 with
`error.code: "provider"` and the provider's reason, so the theme can show it.

Gateways and carriers post to `/api/webhooks/<provider id>`, for example `/api/webhooks/mayar` and
`/api/webhooks/biteship`. Every delivery is verified by its provider, stored once by event id and processed in order;
a payment webhook never trusts the payload and always re-reads the payment from the gateway.

## Print stations and your own code

Core sets the registry's document source, so a print plugin such as
[emdash-niaga-autoprint](https://github.com/baguskto/emdash-niaga-autoprint) reads order documents and carrier labels
without talking to a carrier, and records printed labels server side with `recordPrint()` (the order moves to "hand
over", the next copy says REPRINT, the order history names the station). The order document carries a
`publicTrackingUrl` with no access token for the QR on parcels: set the store's order lookup page as **Public tracking
page** in Store settings (`paths.track`, for example `/orders/lookup?code={code}`); empty means the order page without
its token. To react to orders in your own code, subscribe to events:

```ts
import { subscribe } from "emdash-niaga-commerce-contracts";

subscribe({ subscriber: "my-sheet", types: ["order.paid"], handle: async (event) => { /* ... */ } });
```

Each subscriber has its own cursor, retries with backoff, and is parked after repeated failures; parked deliveries are
listed in Store settings with a button to send them again.

## Try it locally

`examples/basic-store` in this repository is a complete EmDash site with mock payment and shipping providers:

```bash
pnpm install && pnpm build
cd examples/basic-store
pnpm dev                     # http://localhost:4410, admin at /_emdash/admin (dev sign-in)
bash scripts/e2e.sh          # checkout, pay by webhook, book, label, print, hand over: PASS or FAIL per step
```

`NIAGA_PROVIDERS=live pnpm dev` runs the same store with Mayar and Biteship instead (credentials in `.dev.vars`).

## Development

```bash
pnpm install
pnpm --filter emdash-niaga-commerce typecheck
pnpm --filter emdash-niaga-commerce test
pnpm --filter emdash-niaga-commerce build
```

Tests run on Node's built-in SQLite through a small D1 shim (`emdash-niaga-commerce/testing`), with the contracts'
mock providers. After editing `migrations/*.sql`, run `pnpm --filter emdash-niaga-commerce gen`.

## Licence

MIT
