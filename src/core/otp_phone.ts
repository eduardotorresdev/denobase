import type { CollectionConfig } from "./types.ts";

/** The field request-otp looks a phone up by (`auth.otp.phoneField`); undefined when the collection did not opt in. */
export function otpPhoneField(c: CollectionConfig): string | undefined {
  return typeof c.auth === "object" && c.auth.otp?.enabled ? c.auth.otp.phoneField || undefined : undefined;
}

/** Predicates of a partial unique index that still hold every phone. */
const NOT_BLANK = /^"?(\w+)"?\s*(?:(?:!=|<>)\s*''|is\s+not\s+null)$/i;

/**
 * What is wrong with `auth.otp.phoneField`, or null. A phone must name one account and be found without reading the
 * table, so the field is a stored text under a unique index of its own (partial only to leave blanks out).
 */
export function otpPhoneProblem(c: CollectionConfig): string | null {
  const name = typeof c.auth === "object" ? c.auth.otp?.phoneField : undefined;
  if (!name) return null;
  const f = c.fields.find((x) => x.name === name);
  if (!f || f.type !== "text" || f.virtual) return `auth.otp.phoneField "${name}" must be a stored text field`;
  const indexed = f.unique || c.indexes?.some((i) =>
    i.unique && i.fields.length === 1 && i.fields[0] === name &&
    (!i.where || NOT_BLANK.exec(i.where.trim())?.[1] === name)
  );
  return indexed
    ? null
    : `auth.otp.phoneField "${name}" needs a unique index (unique: true, or one where ${name} != '')`;
}
