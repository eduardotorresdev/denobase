import { badRequest } from "../core/errors.ts";
import { excerpt } from "./excerpt.ts";

/** PB's `fields` param (tools/picker), the one implementation: records, expands, logs and realtime. */

/** What a path of `fields` asks at one level; no keys below means the whole value. */
export interface FieldsTree {
  keys: Map<string, FieldsTree>;
  modify?: (v: unknown) => unknown;
}

/** Comma paths, "*" for all keys at a level, nested via dots, `:excerpt(max, withEllipsis?)` on the last one. */
export function parsePick(fields: string): FieldsTree {
  const root: FieldsTree = { keys: new Map() };
  for (const item of splitFields(fields)) {
    const colon = item.indexOf(":");
    let node = root;
    for (const part of (colon < 0 ? item : item.slice(0, colon)).split(".")) {
      node = node.keys.getOrInsertComputed(part, () => ({ keys: new Map() }));
    }
    node.modify = colon < 0 ? undefined : modifier(item.slice(colon + 1));
  }
  return root;
}

export function validPick(fields: string): boolean {
  try {
    parsePick(fields);
    return true;
  } catch {
    return false;
  }
}

/** The parts of v that tree asks for; v itself is never changed. */
export function pickFields<T>(v: T, tree: FieldsTree): T {
  return pick(v, tree) as T;
}

function pick(v: unknown, { keys, modify }: FieldsTree): unknown {
  if (keys.size === 0) return modify ? modify(v) : v;
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => pick(x, { keys }));
  const src = v as Record<string, unknown>;
  const res: Record<string, unknown> = {};
  const all = keys.get("*");
  if (all) { for (const k of Object.keys(src)) res[k] = all.modify ? all.modify(src[k]) : src[k]; }
  for (const [k, sub] of keys) if (k !== "*" && Object.hasOwn(src, k)) res[k] = pick(src[k], sub);
  return res;
}

/** The items of a comma list, but not the commas of a modifier's arguments; PB refuses an unclosed "(". */
function splitFields(fields: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= fields.length; i++) {
    const ch = fields[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === undefined || (ch === "," && depth === 0)) {
      out.push(fields.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth) throw badRequest();
  return out.filter(Boolean);
}

/** PB initModifer: excerpt is the only one there is; anything else is PB's generic 400. */
function modifier(raw: string): (v: unknown) => unknown {
  const [name, ...args] = raw.split(/[(), ]/).map((s) => s.trim()).filter(Boolean);
  const max = /^\+?\d+$/.test(args[0] ?? "") ? Number(args[0]) : 0;
  if (name !== "excerpt" || args.length > 2 || max <= 0) throw badRequest();
  const withEllipsis = ["1", "t", "T", "true", "TRUE", "True"].includes(args[1]);
  return (v) => typeof v === "string" ? excerpt(v, max, withEllipsis) : v;
}
