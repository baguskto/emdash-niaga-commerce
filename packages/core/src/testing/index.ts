/**
 * emdash-niaga-commerce/testing: a node:sqlite D1 shim with the niaga migrations applied, for store repos that test their
 * theme code or import mappings against the real schema. Node only.
 */
export { createTestDb, type TestDb } from "./d1.js";
