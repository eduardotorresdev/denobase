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

/** The writes the caller runs inside, outermost first: "<collection>.<op>:<id>". */
const chain = new AsyncLocalStorage<readonly string[]>();
/** Past this many nested writes, or this many of the same record, a hook is writing what makes it run again. */
const MAX_DEPTH = 100;
const MAX_SAME = 10;

/** Runs one write; hooks that write in a circle fail (and roll back) instead of freezing the process. */
export function guardLoop<T>(step: string, sameRecord: boolean, fn: () => Promise<T>): Promise<T> {
  const path = [...(chain.getStore() ?? []), step];
  if (path.length > MAX_DEPTH || (sameRecord && path.filter((s) => s === step).length > MAX_SAME)) {
    return Promise.reject(new Error(`hooks in a loop: ${path.slice(-4).join(" -> ")}`));
  }
  return chain.run(path, fn);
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
