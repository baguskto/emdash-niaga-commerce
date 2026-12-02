# Changelog

All notable changes to `emdash-niaga-commerce-contracts`. The package follows semver; `CONTRACT_VERSION` is
versioned separately and is listed with each release.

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
