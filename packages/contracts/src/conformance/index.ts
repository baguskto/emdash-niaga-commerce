/**
 * `emdash-niaga-commerce-contracts/conformance`: the contract test suites every provider plugin runs.
 *
 *   import { describe, it } from "vitest";
 *   import { describePaymentProviderConformance } from "emdash-niaga-commerce-contracts/conformance";
 *   describePaymentProviderConformance({ describe, it }, harness);
 */
export * from "./shared.js";
export * from "./payment.js";
export * from "./shipping.js";
