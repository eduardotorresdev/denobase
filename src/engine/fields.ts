import type { CollectionConfig, Doc, Field } from "../core/types.ts";

/** Auth columns are implicit in configs (CONTRACTS invariant); modelled as fields so one code path handles them. */
const AUTH_FIELDS: Field[] = [
  { name: "email", type: "email", required: true, unique: true },
  { name: "passwordHash", type: "text", hidden: true },
  { name: "tokenKey", type: "text", hidden: true },
  { name: "emailVisibility", type: "checkbox" },
  { name: "verified", type: "checkbox" },
];

/** Never exported, not even to superusers (PB always drops password and tokenKey). */
export const SECRET_FIELDS = new Set(["passwordHash", "tokenKey"]);

/** compute(c) kept until the schema changes, which brings a new fields array (or turns auth on). */
export function perSchema<T>(compute: (c: CollectionConfig) => T): (c: CollectionConfig) => T {
  const kept = new WeakMap<CollectionConfig, { fields: Field[]; size: number; auth: unknown; value: T }>();
  return (c) => {
    const { fields, auth } = c, size = fields.length;
    const hit = kept.get(c);
    if (hit && hit.fields === fields && hit.size === size && hit.auth === auth) return hit.value;
    const value = compute(c);
    kept.set(c, { fields, size, auth, value });
    return value;
  };
}

const withAuth = perSchema((c) => {
  const own = new Set(c.fields.map((f) => f.name));
  return [...AUTH_FIELDS.filter((f) => !own.has(f.name)), ...c.fields];
});

/** Declared fields plus implicit auth fields; a declared field with the same name wins. */
export const allFields = (c: CollectionConfig): Field[] => c.auth ? withAuth(c) : c.fields;

/** Whether c takes guest accounts; never the superusers, whatever their config says. */
export const guestsAllowed = (c: CollectionConfig): boolean =>
  typeof c.auth === "object" && !!c.auth.guest && c.slug !== "_superusers";

/** A guest account: a stored auth record with neither email nor password. */
export const isGuest = (c: CollectionConfig, doc: Partial<Doc> | undefined): boolean =>
  guestsAllowed(c) && !!doc && !doc.email && !doc.passwordHash;

export function storedFields(c: CollectionConfig): Field[] {
  return allFields(c).filter((f) => !f.virtual);
}
