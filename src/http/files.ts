import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { Doc } from "../core/types.ts";
import { notFound, unauthorized } from "../core/errors.ts";
import { findOne } from "../store/sqlite.ts";
import { signToken, verifyToken } from "../auth/jwt.ts";
import { allFields } from "../engine/fields.ts";
import { recordDir } from "../engine/files.ts";
import { truthy } from "./form.ts";
import { findCollection } from "./guards.ts";
import { serveContent } from "./serve_content.ts";
import { DEFAULT_THUMB_SIZES, THUMB_CONTENT_TYPES, thumbName, thumbsDir, thumbsFor } from "../files/thumbs.ts";
import { defaultThumbType, pickThumbFormat, type ThumbFormat } from "../files/thumb_format.ts";

/** PB file routes: POST /api/files/token and GET /api/files/{collection}/{recordId}/{filename}. */

const INLINE = new Set([
  "image/png",
  "image/jpg",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/x-icon",
  "image/bmp",
  "video/webm",
  "video/mp4",
  "video/3gpp",
  "video/quicktime",
  "video/x-ms-wmv",
  "audio/basic",
  "audio/aiff",
  "audio/mpeg",
  "audio/midi",
  "audio/mp3",
  "audio/wave",
  "audio/wav",
  "audio/x-wav",
  "audio/x-mpeg",
  "audio/x-m4a",
  "audio/aac",
  "application/pdf",
  "application/x-pdf",
]);

/** By extension when the upload carried no type (and PB's manual overrides). */
const BY_EXT: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".csv": "text/csv",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
};

function contentType(name: string, uploaded: string): string {
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  const manual = [".svg", ".css", ".js", ".mjs", ".xlsx"].includes(ext);
  return (!manual && uploaded) || BY_EXT[ext] || "application/octet-stream";
}

export function fileRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  app.post("/api/files/token", async (c) => {
    const user = c.get("user");
    if (!user) throw unauthorized();
    const cred = ctx.s.credentials(ctx.db, user.collection, { id: user.id });
    if (!cred) throw unauthorized();
    const token = await signToken(user.collection, cred, "file");
    return c.json({ token });
  });

  app.get("/api/files/:c/:id/:filename", async (c) => {
    const col = findCollection(ctx, c.req.param("c"));
    if (!col) throw notFound();
    const id = c.req.param("id");
    const filename = c.req.param("filename");
    const doc = findOne(ctx.db, col, id) as Doc | undefined;
    if (!doc) throw notFound();
    const field = allFields(col).find((f) => {
      if (f.type !== "file") return false;
      const v = doc[f.name];
      return Array.isArray(v) ? v.includes(filename) : v === filename;
    });
    if (!field || field.type !== "file") throw notFound();
    if (field.protected) {
      // Only the ?token= file token counts, never the Authorization header (PB RequestInfoContextProtectedFile).
      const v = await verifyToken(ctx.db, c.req.query("token") ?? "", "file");
      const user = v && { id: v.claims.id, collection: v.collection.slug, record: { id: v.claims.id } as Doc };
      try {
        await ctx.s.findById({ collection: col.slug, req: ctx.s.makeReq(ctx.store, user), id });
      } catch {
        throw notFound();
      }
    }
    const dir = recordDir(col, id);
    const originalKey = dir + filename;
    const storage = ctx.store.storage;
    let servedKey = originalKey;
    let servedName = filename;
    let negotiated = false;
    let info = await storage.stat(originalKey);
    if (!info) throw notFound();
    // PB: only a default or field-listed size, and only for an image original; otherwise the original is served.
    const size = c.req.query("thumb") ?? "";
    if (size && (DEFAULT_THUMB_SIZES.includes(size) || (field.thumbs ?? []).includes(size))) {
      const originalType = info.type.split(";")[0].trim();
      if (THUMB_CONTENT_TYPES.includes(originalType)) {
        const thumbOf = async (format?: ThumbFormat) => {
          const name = thumbName(size, filename, format);
          const key = dir + thumbsDir(filename) + name;
          let thumb = await storage.stat(key);
          if (!thumb) {
            try {
              await thumbsFor(storage).create(storage, originalKey, key, size, format);
              thumb = await storage.stat(key);
            } catch (e) {
              console.warn(`Fallback to ${format ? "PB's format" : "original"} - failed to create thumb ${name}`, e);
            }
          }
          return thumb && { key, info: thumb };
        };
        const formats = field.thumbFormats ?? [];
        negotiated = formats.length > 0;
        const format = pickThumbFormat(c.req.header("accept"), defaultThumbType(originalType), formats);
        const thumb = (format && await thumbOf(format)) || await thumbOf();
        if (thumb) {
          [servedKey, info] = [thumb.key, thumb.info];
          // Under the format's key there may be PB's own thumb, when it was the smaller one.
          servedName = thumbName(size, filename, info.type === `image/${format}` ? format : undefined);
        }
      }
    }
    const type = contentType(servedName, info.type);
    // PB serves no AVIF inline, but it makes no AVIF thumbs either: one of ours shows like any other thumb.
    const inline = INLINE.has(type.split(";")[0]) || (servedKey !== originalKey && type === "image/avif");
    const disposition = !truthy(c.req.query("download")) && inline ? "inline" : "attachment";
    const headers = new Headers({
      "Content-Disposition": `${disposition}; filename=${JSON.stringify(servedName)}`,
      "Content-Type": type,
      "Content-Security-Policy": "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      "Cache-Control": "max-age=2592000, stale-while-revalidate=86400",
    });
    if (negotiated) headers.set("Vary", "Accept");
    return await serveContent({
      request: c.req.raw,
      info,
      headers,
      open: async (range) => (await storage.get(servedKey, { range }))?.body ?? null,
    });
  });
}
