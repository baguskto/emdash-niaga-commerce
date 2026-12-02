# Changelog

## 0.1.0 (unreleased)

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
