# Changelog

All notable changes to `emdash-niaga-commerce-contracts`. The package follows semver; `CONTRACT_VERSION` is
versioned separately and is listed with each release.

## 0.3.0 (2 Dec 2026)

Contract version `0.3.0`. Additive: the new fields and `OrderDocumentSource.recordPrint` are optional, so code written
for 0.2.0 compiles unchanged. Under the 0.x rule a provider declaring `^0.2.0` is refused by a 0.3.0 registry, so
providers bump their declared range to `^0.3.0` when they move to this release.

### Added

- `OrderDocumentData.publicTrackingUrl`: a buyer-safe tracking link with no access token, for the QR on stickers, slips
  and printed invoices. `trackingPageUrl` stays the buyer's own page and may carry the token.
- `OrderDocumentData.courier` (`OrderCourier`: `code`, `serviceCode`, `label`): the courier and service chosen at
  checkout, so a packing slip can say "JNE Reguler" before a shipment is booked.
- `OrderDocumentSource.recordPrint(orderId, docKind, station, reprint)` with the `PrintRecord` result: server-side print
  recording, so auto print and later PrintNode jobs mark the label printed without a browser call to core's admin API.

### Changed

- `MockShippingProvider.book()` now behaves like Biteship with a reused reference: a second booking while the first is
  live is refused with a `conflict` (`vendorCode` `reference_id_used`, exported as `MOCK_REFERENCE_USED`), and a cancelled
  or rejected shipment frees the reference, so the same claim key books a new shipment (new id and waybill). Before, the
  mock returned the old shipment, also after a cancel, which made core's rebook after cancel hit
  `UNIQUE(provider, provider_shipment_id)`.

## 0.2.0 (2 Dec 2026)

Contract version `0.2.0`. Additive: every new field is optional, so code written for 0.1.0 compiles unchanged. Under
the 0.x rule a provider declaring `^0.1.0` is refused by a 0.2.0 registry, so providers bump their declared range to
`^0.2.0` when they move to this release.

### Added

- `LabelData.serviceCode`, `LabelData.weightGrams` (total grams as booked) and `LabelData.items` (parcel lines as
  booked, no prices), with the new `LabelItem` type. The Biteship adapter already returns them.
- `MockShippingProvider.labelData()` fills the new fields; the shipping conformance suite checks them when present.

### Changed

- The package no longer declares a `prepare` script, which pnpm 10 and later reported as a blocked build script
  (`ERR_PNPM_IGNORED_BUILDS`) for every consumer of 0.1.0. The build runs on `prepack`; inside the monorepo the root
  `prepare` builds it after install. Consumers of 0.1.0 can set `allowBuilds: { emdash-niaga-commerce-contracts: false }`.

## 0.1.0 (2 Dec 2026)

Contract version `0.1.0`. First release, from the Phase 0 contracts in the architecture workspace.

### Added

- Contracts: `PaymentProvider`, `ShippingProvider`, `OrderDocumentSource`, `PrintStation`, `DocumentTemplate`,
  `NotificationChannel`, the `CommerceEvent` union and `EventSubscription`, `ProviderRuntime`, `Money`,
  `StoreLocale`, `Address`, `ParcelItem`, `RawWebhook`, `WebhookVerdict` and `ProviderError`.
- Registry on `globalThis` with the contract version check (`isCompatible`); registration refuses an incompatible or
  missing contract range, a provider of the wrong kind and a duplicate id unless `override` is set.
  `getPaymentProvider()` and `getShippingProvider()` read it.
- `credentialFields[].env`: the Worker secret core reads before the plugin setting.
- Helpers: `constantTimeEqual`, `percentOf` (exact basis-point rounding, ported from FaRaQueen), `stableHash` (sync
  FNV-1a for webhook event ids), `errorCodeForStatus`, `isProviderError`, and the exhaustive lists
  `PAYMENT_STATUSES`, `PAYMENT_METHOD_FAMILIES` and `SHIPMENT_STATUSES`.
- `/testing`: `createFakeRuntime`, `createFailingRuntime`, `MockPaymentProvider`, `MockShippingProvider`, sample
  addresses, parcels, rate queries and invoices, `resetRegistry`.
- `/conformance`: `describePaymentProviderConformance` and `describeShippingProviderConformance`.
- ESM build with type declarations and source maps.
