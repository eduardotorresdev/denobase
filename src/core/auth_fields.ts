import type { Field } from "./types.ts";

/** The columns of every auth collection, implicit in configs (CONTRACTS invariant) and modelled as fields. */
export const AUTH_FIELDS: readonly Field[] = [
  { name: "email", type: "email", required: true, unique: true },
  { name: "passwordHash", type: "text", hidden: true },
  { name: "tokenKey", type: "text", hidden: true },
  { name: "emailVisibility", type: "checkbox" },
  { name: "verified", type: "checkbox" },
];
