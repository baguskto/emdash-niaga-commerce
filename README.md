# Niaga Commerce for EmDash

EmDash Commerce for Indonesia: a complete online store plugin (products, variants, stock, cart, checkout, orders, vouchers, admin) that plugs into any payment, shipping or print plugin.

**Status: in development, not ready for production use.**

## The Niaga family

| Plugin | What it does |
|---|---|
| [emdash-niaga-commerce](https://github.com/baguskto/emdash-niaga-commerce) | The store: products, variants, stock, cart, checkout, orders, vouchers, admin |
| [emdash-niaga-payment-mayar](https://github.com/baguskto/emdash-niaga-payment-mayar) | Payments: QRIS, virtual accounts and e-wallets through Mayar |
| [emdash-niaga-shipping-biteship](https://github.com/baguskto/emdash-niaga-shipping-biteship) | Shipping: live courier rates, booking, labels and tracking through Biteship |
| [emdash-niaga-autoprint](https://github.com/baguskto/emdash-niaga-autoprint) | Auto-print labels, invoices and packing slips on a thermal printer |

Install the commerce plugin, then add the payment, shipping and print plugins you need. Each one can be swapped for
another provider that implements the same contract.

## Packages in this repository

| Package | npm | What it is |
|---|---|---|
| [packages/contracts](packages/contracts) | `emdash-niaga-commerce-contracts` | Types, the cross-plugin registry, testing mocks and conformance suites. Provider plugins depend on it as a peer |
| [packages/core](packages/core) | `emdash-niaga-commerce` | The store itself: catalogue, stock, checkout, orders, returns, vouchers, reports, admin pages ([README](packages/core/README.md), [Bahasa Indonesia](packages/core/README.id.md)) |
| [examples/basic-store](examples/basic-store) | (private) | An EmDash site running the store with mock or real providers, and an end to end script |

## Development

pnpm workspace, Node 22 or later.

```bash
pnpm install     # also builds packages/contracts
pnpm typecheck
pnpm test
pnpm build       # contracts, core and the example site
```

The example store runs with `pnpm --filter niaga-basic-store dev`; see [examples/basic-store](examples/basic-store).

Commits are authored by the maintainer only; a `commit-msg` hook and the `authorship` workflow enforce it.

## Licence

MIT
