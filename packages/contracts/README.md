# emdash-niaga-commerce-contracts

The contracts between the Niaga commerce plugins for [EmDash](https://github.com/emdash-cms/emdash): TypeScript types,
a tiny cross-plugin registry, testing mocks and contract conformance suites. Payment, shipping, print and notification
plugins depend on this package as a **peer dependency** and never on the rest of the commerce core.

**Status: 0.x, in development.** During 0.x a minor version may break; see "Versioning" below.

## What is in it

| Entry point | Contents |
| --- | --- |
| `emdash-niaga-commerce-contracts` | `PaymentProvider`, `ShippingProvider`, `PrintStation` and document types, `NotificationChannel`, `CommerceEvent`, `ProviderRuntime`, `Money`, `ProviderError`, the registry (`registerPaymentProvider`, `registerShippingProvider`, ...), `isCompatible()`, and small shared helpers (`constantTimeEqual`, `percentOf`, `stableHash`, `errorCodeForStatus`, `isProviderError`) |
| `emdash-niaga-commerce-contracts/testing` | `createFakeRuntime()` (route-table fetch, captured logs, fixed clock), `MockPaymentProvider`, `MockShippingProvider`, sample inputs, `resetRegistry()` |
| `emdash-niaga-commerce-contracts/conformance` | `describePaymentProviderConformance()` and `describeShippingProviderConformance()`: the test suites every provider runs |

Rules every contract follows: money is an integer in minor units with an explicit currency (IDR has exponent 0), times
are ISO 8601 in UTC, weights are grams and lengths millimetres, providers return message codes and never prose, and
providers are stateless adapters: core injects `fetch`, credentials and settings through `ProviderRuntime`.

## Install

From npm, once 0.1.0 is published:

```bash
pnpm add -D emdash-niaga-commerce-contracts   # plus a peer dependency "emdash-niaga-commerce-contracts": "^0.1.0"
```

Before that, install from git (pnpm, which supports a package inside a monorepo):

```jsonc
// package.json of a provider plugin
{
  "peerDependencies": { "emdash-niaga-commerce-contracts": "^0.1.0" },
  "devDependencies": {
    "emdash-niaga-commerce-contracts": "github:baguskto/emdash-niaga-commerce#<commit>&path:/packages/contracts"
  }
}
```

The package builds itself on install (`prepare`). pnpm 10 and later only run that script for dependencies you allow,
so add it to `pnpm-workspace.yaml`:

```yaml
allowBuilds:
  "emdash-niaga-commerce-contracts": true
```

After the npm release the git reference becomes `"^0.1.0"`.

## Registering a provider

```ts
import { registerPaymentProvider } from "emdash-niaga-commerce-contracts";
import { definePlugin } from "emdash";

export function createPlugin() {
  registerPaymentProvider(myProvider); // throws if myProvider.contract is not compatible with this contract version
  return definePlugin({ id: "my-payment", version: "0.1.0" });
}
```

The registry lives on `globalThis` under `Symbol.for("niaga.commerce.registry")`, so a provider that resolved its own
copy of this package still registers into the same map core reads. EmDash's hook names are a fixed list, which is why
plugins register here instead of declaring hooks for each other.

## Versioning

`CONTRACT_VERSION` (now `0.1.0`) is separate from the npm version. Each provider declares the range it implements in
`ProviderInfo.contract`, for example `"^0.1.0"`. `isCompatible()` accepts the same major and, during 0.x, the same minor
at or below core's patch; it refuses another 0.x minor because a 0.x minor may break. From 1.0, any minor at or above
the provider's is accepted.

## Testing a provider

```ts
import { describe, it } from "vitest";
import { describePaymentProviderConformance } from "emdash-niaga-commerce-contracts/conformance";
import { createFakeRuntime, createFailingRuntime } from "emdash-niaga-commerce-contracts/testing";

describePaymentProviderConformance({ describe, it }, {
  provider,
  runtime: () => createFakeRuntime({ routes: fakeVendorRoutes(), credentials: { apiKey: "test-key" } }),
  failingRuntime: (status) => createFailingRuntime(status, { credentials: { apiKey: "test-key" } }),
  unconfiguredRuntime: () => createFakeRuntime(),
  webhooks: () => ({ valid: genuineDelivery, forged: [wrongToken, noToken] }),
});
```

The suites check identity and capability flags against the implemented methods, integer money, normalised statuses,
webhook verification (genuine passes, forged fails, missing secret answers `not_configured`), stable event ids across
retries, typed errors (401 is `unauthorized`, 429 and 5xx are retryable) and that no credential value appears in logs
or errors. They take the runner's `describe` and `it`, so this package does not depend on a test framework.

For core and local development, `MockPaymentProvider` and `MockShippingProvider` are complete providers with no
vendor behind them, plus test controls (`pay()`, `expire()`, `advance()`, `webhook()`).

## Development

```bash
pnpm install
pnpm --filter emdash-niaga-commerce-contracts typecheck
pnpm --filter emdash-niaga-commerce-contracts test
pnpm --filter emdash-niaga-commerce-contracts build   # ESM and .d.ts in dist/
```

## Licence

MIT
