# Changelog

## 0.1.1 (2 Dec 2026)

Needs `emdash-niaga-commerce-contracts` `^0.3.0` (contract version 0.3.0). Provider plugins must declare `^0.3.0` too:
Mayar and Biteship 0.1.1 do.

### Added

- Order documents for print plugins carry `publicTrackingUrl` (no access token) and `courier` (code, service and the
  label the buyer chose, "JNE Reguler").
- `paths.track` setting ("Public tracking page" in Store settings): the store's order lookup with `{code}` and no token.
  Empty, the public link is the order page without its token parameter.
- The document source implements `recordPrint(orderId, docKind, station, reprint)`: a printed shipping label is
  recorded server side (first print time, copy count, a staff-only history line naming the station). The admin's
  "printed" action uses the same code.

### Fixed

- Booking the courier again after a cancel failed on `UNIQUE(provider, provider_shipment_id)` with the mock shipping
  provider, which handed back the cancelled shipment. The mock now behaves like Biteship (contracts 0.3.0): a reused
  reference is a conflict while the first shipment is live (core keeps the claim as "check the carrier dashboard"), and
  free again after a cancel, so the rebook gets a new shipment.
- Sites that install core from GitHub no longer fail the build with TS2883 (inferred JSX types in the admin entry that
  cannot be named from a consumer's node_modules): every admin export has an explicit type, checked by a test.

## 0.1.0 (2 Dec 2026)

First version of the store, ported from FaRaQueen's shop and rebuilt as an EmDash plugin.

- D1 schema (`niaga_` tables) with migrations applied on first request or by `niaga migrate`.
- Catalogue, variant sheet that saves stock as a change from what the page showed, option axes, media from the EmDash
  library, `importCatalog()`.
- Cart and checkout with stock reserved in the order's D1 batch, reservation expiry, vouchers with slot-based limits,
  free shipping programme, Turnstile.
- Orders, work queue, shipments (duplicate carrier reference means "check the dashboard", never a second booking),
  tracking, hand-over, returns and failed deliveries with refunds through the gateway or by hand.
- Events outbox with per-subscriber cursors, retries and parking; email notifications; document source for print
  plugins.
- Buyer accounts with Google sign-in (optional).
- Commerce roles on top of EmDash's login: staff, owner, super admin.
- Sales reports with CSV; operator fee module with frozen rates, statements, PDF and CSV (optional).
- Admin pages in English and Indonesian, built for 390 px first.
- `niagaStorefront()` with the storefront API and `/api/webhooks/<provider>`; `niagaMockProviders()` for local stores.
