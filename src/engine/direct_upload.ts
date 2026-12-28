import type { CollectionConfig, Req } from "../core/types.ts";
import { LOCKED } from "../core/types.ts";
import { badRequest, forbidden } from "../core/errors.ts";
import { access, bypass, guarded, locked, writable } from "./access.ts";
import type { FileField } from "./files.ts";
import { known, withDefaults } from "./input.ts";

/**
 * Whether the caller may ask for a direct upload to a field: the collection's create rule, or its update rule on
 * `record`, answering exactly as the write itself would. `data` is what the write will send, for rules that look at it.
 * The write checks everything again; this only keeps out who could not make it.
 */
export async function assertMayUpload(
  req: Req,
  c: CollectionConfig,
  opts: { record?: string; data: Record<string, unknown> },
): Promise<void> {
  writable(c);
  const data = known(c, opts.data);
  if (opts.record) {
    await guarded(req, c, "update", opts.record, false, data);
    return;
  }
  if (bypass(req)) return;
  const r = await access(c, "create", { req, user: req.user, data: withDefaults(c, data) });
  if (r === LOCKED) throw locked();
  if (r !== true) throw badRequest("Failed to create record.");
}

/** An update drops the fields the caller may not change; asking for an upload to one is refused instead. */
export async function assertMayUpdateField(
  req: Req,
  f: FileField,
  record: string,
  data: Record<string, unknown>,
): Promise<void> {
  if (bypass(req) || !f.access?.update) return;
  if (!(await f.access.update({ req, user: req.user, id: record, data }))) throw forbidden();
}
