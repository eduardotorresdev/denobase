import { AsyncLocalStorage } from "node:async_hooks";
import type { CollectionConfig, Doc, Field, HookArgs, Operation, Req } from "../core/types.ts";
import { allFields } from "./fields.ts";
import { traced } from "../telemetry/instrument/child.ts";

/**
 * A `hook <collection>.<phase>` span (or `<collection>.<field>.<phase>`) around a phase's hooks; phases without hooks
 * open none, so traces show only code that ran.
 */
export function traceHook<T>(
  c: CollectionConfig,
  phase: string,
  count: number,
  fn: () => Promise<T>,
  field?: string,
): Promise<T> {
  if (!count) return fn();
  const target = field ? `${c.slug}.${field}` : c.slug;
  return traced(`hook ${target}.${phase}`, {
    attributes: { "denobase.collection": c.slug, "denobase.hook.phase": phase, "denobase.hook.count": count },
  }, fn);
}

/** A write the caller runs inside, "<collection>.<op>:<id>", linked to the one around it. */
interface Step {
  name: string;
  outer?: Step;
  /** Nested writes up to this one that some hook asked for. */
  depth: number;
}
const chain = new AsyncLocalStorage<Step>();
/** Past this many nested writes, or this many of the same record, a hook is writing what makes it run again. */
const MAX_DEPTH = 100;
const MAX_SAME = 10;

function countInside(name: string): number {
  let n = 0;
  for (let s = chain.getStore(); s; s = s.outer) if (s.name === name) n++;
  return n;
}

/** Whether the caller runs inside this write, however deep. */
export const insideWrite = (name: string): boolean => countInside(name) > 0;

/**
 * Runs one write; hooks that write in a circle fail (and roll back) instead of freezing the process. A write the engine
 * makes to follow a delete (`cascade`) does not count as nesting: it ends by itself, each record goes once, and a long
 * chain of records pointing at one another is as deep as the data.
 */
export function guardLoop<T>(name: string, sameRecord: boolean, fn: () => Promise<T>, cascade = false): Promise<T> {
  const outer = chain.getStore();
  const step: Step = { name, outer, depth: (outer?.depth ?? 0) + (cascade ? 0 : 1) };
  if (step.depth > MAX_DEPTH || (sameRecord && countInside(name) >= MAX_SAME)) {
    const last: string[] = [];
    for (let s: Step | undefined = step; s && last.length < 4; s = s.outer) last.unshift(s.name);
    return Promise.reject(new Error(`hooks in a loop: ${last.join(" -> ")}`));
  }
  return chain.run(step, fn);
}

interface Plan {
  fields: Field[];
  size: number;
  beforeValidate: Field[];
  beforeChange: Field[];
}
const plans = new WeakMap<CollectionConfig, Plan>();

/** The fields with hooks per phase, found once per fields array. */
function planOf(c: CollectionConfig): Plan {
  const fields = allFields(c);
  const hit = plans.get(c);
  if (hit?.fields === fields && hit.size === fields.length) return hit;
  const having = (k: "beforeValidate" | "beforeChange") => fields.filter((f) => f.hooks?.[k]?.length);
  const plan = {
    fields,
    size: fields.length,
    beforeValidate: having("beforeValidate"),
    beforeChange: having("beforeChange"),
  };
  plans.set(c, plan);
  return plan;
}

/** The afterChange hooks, those with `fields` only when one of them changed. */
export async function runAfterChange(c: CollectionConfig, a: HookArgs & { doc: Doc }): Promise<Doc> {
  const before = a.originalDoc;
  const stored = a.doc;
  const changed = (n: string) => !before || JSON.stringify(before[n]) !== JSON.stringify(stored[n]);
  const hooks = (c.hooks?.afterChange ?? []).flatMap((h) =>
    typeof h === "function" ? [h] : h.fields.some(changed) ? [h.run] : []
  );
  let { doc } = a;
  return await traceHook(c, "afterChange", hooks.length, async () => {
    for (const h of hooks) doc = (await h({ ...a, doc })) ?? doc;
    return doc;
  });
}

/** Field and collection write hooks, in declaration order; a hook returning undefined leaves data as is. */

export async function runFieldHooks(
  req: Req,
  c: CollectionConfig,
  kind: "beforeValidate" | "beforeChange",
  data: Record<string, unknown>,
  operation: Operation,
  originalDoc?: Doc,
): Promise<void> {
  for (const f of planOf(c)[kind]) {
    const hooks = f.hooks![kind]!;
    await traceHook(c, kind, hooks.length, async () => {
      for (const h of hooks) {
        const v = await h({ req, value: data[f.name], data, originalDoc, operation });
        // Undefined means "no opinion" so a hook can observe without clearing the value.
        if (v !== undefined) data[f.name] = v;
      }
    }, f.name);
  }
}

type CollHook = (a: {
  req: Req;
  collection: CollectionConfig;
  operation: Operation;
  data: Record<string, unknown>;
  originalDoc?: Doc;
}) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;

export async function runCollHooks(
  req: Req,
  c: CollectionConfig,
  phase: "beforeValidate" | "beforeChange",
  data: Record<string, unknown>,
  operation: Operation,
  originalDoc?: Doc,
): Promise<Record<string, unknown>> {
  const hooks: CollHook[] = c.hooks?.[phase] ?? [];
  return await traceHook(c, phase, hooks.length, async () => {
    for (const h of hooks) data = (await h({ req, collection: c, operation, data, originalDoc })) ?? data;
    return data;
  });
}
