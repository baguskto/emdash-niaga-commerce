# Example: basic store

A small EmDash site running Niaga commerce, used to try the plugin and to test it end to end. It has a storefront page
(catalogue, cart, rates, checkout), the buyer's order page, and the full admin under **Niaga**.

By default it uses `niagaMockProviders()`: a mock gateway whose payment page at `/mock-pay/<invoice>` delivers a signed
webhook to Niaga's real webhook route, and a mock carrier with three areas (`Cob`, `Ser`, `Keb`).

## Run it

From the repository root:

```bash
pnpm install && pnpm build
cd examples/basic-store
pnpm dev            # writes .dev.vars with fresh mock webhook tokens on first run; http://localhost:4410
```

Sign in at `http://localhost:4410/_emdash/api/setup/dev-bypass?redirect=/_emdash/admin` (dev only). The dev user,
`dev@emdash.local`, is a Niaga super admin. Import `seed/catalog.json` from Niaga > Products > Import JSON, or let the
end to end script do it:

```bash
bash scripts/e2e.sh
```

It signs in, imports the catalogue (resetting stock to the file's counts), adds to cart, asks for rates, checks out,
pays at the mock gateway, books the courier, reads the label data, marks it printed and hands it over, printing PASS
or FAIL per step.

The mock providers keep their invoices and parcels in memory, so after a dev server restart the old mock orders can no
longer be paid or have their labels fetched. New orders work as before.

## With Mayar and Biteship

The real provider plugins are installed from their GitHub repositories. Put their credentials in `.dev.vars` (never
commit it), then:

```bash
NIAGA_PROVIDERS=live pnpm dev
```

Use Biteship's test key (`BITESHIP_API_KEY`). A Mayar key creates real invoices, so only use a sandbox key
(`MAYAR_API_KEY`, `mode: "sandbox"`) for checkouts here.
