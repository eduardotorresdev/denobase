import type { CollectionConfig, Doc, Field } from "../core/types.ts";
import type { ApiError } from "../core/errors.ts";
import { collectionId } from "../core/registry.ts";
import { isMany } from "../schema/mod.ts";
import type { BlobStore } from "../files/storage.ts";
import { normalizeName } from "../files/name.ts";
import { detectBytes, detectFile, mimeIs, type MimeType, READ_LIMIT } from "../files/mimetype.ts";
import { DirectUpload, INVALID_TICKET, isTicket } from "../files/direct.ts";
import { allFields } from "./fields.ts";
import { fileList, fromList } from "./values.ts";

/** PB file-field validation: what a write may put in a file field, and the uploads it brings. */

export type FileField = Extract<Field, { type: "file" }>;
export const DEFAULT_MAX_SIZE = 5 << 20;

const maxSelect = (f: FileField) => Math.max(1, f.maxSelect ?? 1);

/** "<collectionId>/<recordId>/" in storage, PB's record.BaseFilesPath(). */
export const recordDir = (c: CollectionConfig, id: string) => `${collectionId(c)}/${id}/`;

export interface Upload {
  field: string;
  name: string;
  file: File;
  /** Sniffed from the content (PB's mimetype.DetectReader), the stored Content-Type; the client's type is ignored. */
  type: string;
  /** Already in storage (engine/stage.ts), so the write has nothing left to upload. */
  stored?: boolean;
}

/** Puts an upload at key; a direct one (src/files/direct.ts) is in the bucket already, and is copied there. */
export async function putUpload(storage: BlobStore, key: string, u: Upload): Promise<void> {
  if (u.file instanceof DirectUpload) await u.file.storeAs(storage, key, u.type);
  else await storage.put(key, u.file.stream(), { type: u.type });
}

export interface FileChanges {
  uploads: Upload[];
  /** Stored names the write drops; deleted from storage after commit. */
  removed: string[];
}

type Errs = ApiError["data"];

/**
 * PB FileField.ValidateValue plus the upload naming: new names must come as uploads (a client cannot point a record
 * at a file it did not upload), then count, size and type. Uploads are replaced in data by their stored names; ready
 * answers the ones checked and stored before the transaction.
 */
export async function prepareFiles(
  c: CollectionConfig,
  data: Record<string, unknown>,
  original: Doc | undefined,
  errs: Errs,
  ready?: (field: string, file: File) => Upload | undefined,
): Promise<FileChanges> {
  const changes: FileChanges = { uploads: [], removed: [] };
  for (const f of allFields(c)) {
    if (f.type !== "file" || !(f.name in data)) continue;
    const items = fileList(data[f.name]);
    const before = fileList(original?.[f.name]).map(String);
    const kept = isMany(f) ? items : items.slice(-1);
    const added = kept.filter((x): x is string => typeof x === "string" && !before.includes(x));
    if (added.length) {
      errs[f.name] = f.directUpload && added.some(isTicket) ? INVALID_TICKET : {
        code: "validation_invalid_file",
        message: `Invalid new files: [${added.map((x) => x.slice(0, 250)).join(" ")}].`,
      };
      continue;
    }
    if (kept.length > maxSelect(f)) {
      errs[f.name] = { code: "validation_too_many_files", message: `The maximum allowed files is ${maxSelect(f)}` };
      continue;
    }
    const names: string[] = [];
    for (const item of kept) {
      if (typeof item === "string") {
        names.push(item);
        continue;
      }
      const done = ready?.(f.name, item);
      if (done) {
        changes.uploads.push(done);
        names.push(done.name);
        continue;
      }
      // Direct upload hook (src/files/direct.ts): its first bytes come from the bucket, where it must already be.
      const direct = item instanceof DirectUpload ? await item.open(READ_LIMIT) : null;
      if (direct && "code" in direct) {
        errs[f.name] = direct;
        break;
      }
      const mt = direct ? detectBytes(direct) : await detectFile(item);
      const error = checkUpload(f, item, mt);
      if (error) {
        errs[f.name] = error;
        break;
      }
      const name = normalizeName(item.name);
      changes.uploads.push({ field: f.name, name, file: item, type: mt.mime });
      names.push(name);
    }
    if (errs[f.name]) continue;
    changes.removed.push(...before.filter((x) => !names.includes(x)));
    data[f.name] = fromList(f, names);
  }
  return changes;
}

/** A file field's size and type limits. */
export function checkUpload(
  f: FileField,
  file: Pick<File, "name" | "size">,
  mt: MimeType,
): { code: string; message: string } | null {
  const original = file.name.slice(0, 300);
  const max = f.maxSize && f.maxSize > 0 ? f.maxSize : DEFAULT_MAX_SIZE;
  if (file.size > max) {
    return {
      code: "validation_file_size_limit",
      message: `Failed to upload ${original} - the maximum allowed file size is ${max} bytes.`,
    };
  }
  if (f.mimeTypes?.length && !f.mimeTypes.some((t) => mimeIs(mt, t))) {
    return {
      code: "validation_invalid_mime_type",
      message: `${JSON.stringify(original)} mime type must be one of: ${f.mimeTypes.join(", ")}.`,
    };
  }
  return null;
}

/** Every stored file name of a record, for cleanup on delete. */
export function fileNames(c: CollectionConfig, doc: Doc): string[] {
  return allFields(c).filter((f) => f.type === "file").flatMap((f) => fileList(doc[f.name]).map(String));
}
