import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { AuthUser, CollectionConfig } from "../core/types.ts";
import { badRequest, type FieldError, stableBadRequest } from "../core/errors.ts";
import { collectionId, getCollection } from "../core/registry.ts";
import { stamp } from "../core/time.ts";
import { assertMayUpdateField, assertMayUpload } from "../engine/direct_upload.ts";
import { allFields } from "../engine/fields.ts";
import { checkUpload } from "../engine/files.ts";
import { DIRECT_MAX_SIZE, issueUpload, redeem, s3Of, type TicketScope } from "../files/direct.ts";
import { mimeNamed } from "../files/mimetype.ts";
import { notInList, readBody, required, str, validate } from "./form.ts";

/** What travels as a header value: "type/subtype", parameters allowed, visible ASCII only. */
const CONTENT_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(;[ -~]*)?$/;

const scopeOf = (c: CollectionConfig, field: string, user: AuthUser | null): TicketScope => ({
  collection: collectionId(c),
  field,
  user: user ? `${user.collection}/${user.id}` : "",
});

/** The record data of a write with its upload tickets turned into the files they stand for. */
export function withDirectUploads(
  ctx: Ctx,
  user: AuthUser | null,
  c: CollectionConfig,
  data: Record<string, unknown>,
): Record<string, unknown> {
  for (const f of allFields(c)) {
    if (f.type !== "file" || !f.directUpload) continue;
    for (const key of [f.name, `+${f.name}`, `${f.name}+`]) {
      if (key in data) data[key] = redeem(ctx.db, s3Of(ctx.store.storage), data[key], scopeOf(c, f.name, user));
    }
  }
  return data;
}

/**
 * POST /api/collections/:c/records/upload-url (not PB): a presigned S3 URL for a file the caller is about to put in a
 * record, and the ticket the create or update then carries in the file's place. Body: `field`, `name`, `size`, `type`,
 * `record` (its id, for an update) and `data` (what the write will send, for rules that look at it).
 */
export function directUploadRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  app.post("/api/collections/:c/records/upload-url", async (c) => {
    const col = getCollection(c.req.param("c"), ctx.collections);
    const b = await readBody(c);
    const user = c.get("user");
    const req = ctx.s.makeReq(ctx.store, user);
    const record = str(b.record);
    const data = b.data && typeof b.data === "object" && !Array.isArray(b.data)
      ? b.data as Record<string, unknown>
      : {};
    await assertMayUpload(req, col, { record, data });

    const f = allFields(col).find((x) => x.name === b.field);
    if (f?.type !== "file") {
      const field: FieldError = b.field ? notInList : required;
      throw badRequest("Failed to authorize the upload.", { field });
    }
    if (!f.directUpload) {
      throw stableBadRequest("direct_upload_disabled", "The field does not take direct uploads.");
    }
    const s3 = s3Of(ctx.store.storage);
    if (!s3) {
      throw stableBadRequest(
        "direct_upload_unavailable",
        "Direct uploads need the S3 files storage; send the file in the record request instead.",
      );
    }
    if (record) await assertMayUpdateField(req, f, record, data);

    const [name, size] = [str(b.name).slice(-300), Number(b.size)];
    // A browser knows no type for some files; what counts in the end is the type sniffed from the bytes.
    const type = str(b.type).trim() || "application/octet-stream";
    const invalid: FieldError = { code: "validation_invalid_value", message: "Invalid value." };
    validate({
      name: name ? null : required,
      size: b.size == null || b.size === "" ? required : Number.isSafeInteger(size) && size >= 0 ? null : invalid,
      type: CONTENT_TYPE.test(type) && type.length <= 255 ? null : invalid,
    }, "Failed to authorize the upload.");
    // The write checks both again, on the object itself.
    const capped = { ...f, maxSize: f.maxSize && Math.min(f.maxSize, DIRECT_MAX_SIZE) };
    validate({ [f.name]: checkUpload(capped, { name, size }, mimeNamed(type)) }, "Failed to authorize the upload.");

    const { expires, ...upload } = await issueUpload(ctx.db, s3, scopeOf(col, f.name, user), { name, size, type });
    return c.json({ ...upload, expires: stamp(expires) });
  });
}
