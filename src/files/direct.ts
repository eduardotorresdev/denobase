/**
 * Direct uploads (a file field's `directUpload`): the client sends the bytes straight to S3, to a temporary key named by
 * a presigned URL, and the record write carries a ticket in the file's place. From there on it is an upload like any
 * other: hooks and validation get a File, and the object is copied to the record's directory inside the bucket.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url";
import { writeTx } from "../core/db.ts";
import type { FieldError } from "../core/errors.ts";
import { collections } from "../core/registry.ts";
import { nowStamp } from "../core/time.ts";
import { CurrentStorage } from "./current.ts";
import { S3Storage } from "./s3/storage.ts";
import type { BlobStore } from "./storage.ts";

/** Temporary objects live here: not the record-file shape ("<col>/<id>/<file>"), so no migration picks them up. */
export const DIRECT_PREFIX = "_denobase_uploads/";
/** How long the URL takes an upload. S3 checks it when the upload starts, so a slow one may end later. */
export const DIRECT_URL_SECONDS = 600;
/** Outlives the URL by the longest upload we expect, and by a form sent again after a validation error. */
const TICKET_MS = 3_600_000;
/** An object's date is never before its ticket's: past this no ticket can name it (an hour of slack for the clocks). */
const ABANDONED_MS = TICKET_MS + 3_600_000;
/** S3's limit for one PUT, and for one server-side copy. */
export const DIRECT_MAX_SIZE = 5 * 1024 ** 3;

/** No stored name starts like this (normalizeName drops the colon), so a ticket never passes for one. */
const TICKET = "upload:";
export const isTicket = (v: unknown): v is string => typeof v === "string" && v.startsWith(TICKET);

export const INVALID_TICKET: FieldError = {
  code: "validation_invalid_upload_ticket",
  message: "The upload ticket is invalid or expired.",
};

/** Who may use a ticket and where; "" is a guest. */
export interface TicketScope {
  /** The collection's id. */
  collection: string;
  field: string;
  /** "<collection>/<record id>" of the caller. */
  user: string;
}

/** The file the client announced: what the URL is signed for. */
export interface Announced {
  name: string;
  size: number;
  type: string;
}

interface Ticket extends TicketScope, Announced {
  key: string;
  /** Epoch ms. */
  exp: number;
}

/** The S3 behind a storage right now, or null when files are local. */
export function s3Of(storage: BlobStore): S3Storage | null {
  const target = storage instanceof CurrentStorage ? storage.target : storage;
  return target instanceof S3Storage ? target : null;
}

// --- tickets ---------------------------------------------------------------------------------------------------

const KEY_PARAM = "direct_upload_key";

function readKey(db: DatabaseSync): string | undefined {
  const row = db.prepare(`SELECT value FROM _params WHERE id = ?`).get(KEY_PARAM) as { value: string } | undefined;
  return row && JSON.parse(row.value);
}

/** The key tickets are signed with: random, kept in the data db so every process of the app shares it. */
async function ticketKey(db: DatabaseSync): Promise<string> {
  const key = readKey(db);
  if (key) return key;
  return await writeTx(db, () => {
    const now = nowStamp();
    // OR IGNORE: two processes racing on the first ticket agree on whichever key landed.
    db.prepare(`INSERT OR IGNORE INTO _params (id, value, created, updated) VALUES (?, ?, ?, ?)`)
      .run(KEY_PARAM, JSON.stringify(randomBytes(32).toString("base64")), now, now);
    return readKey(db)!;
  });
}

const sign = (key: string, payload: string) => createHmac("sha256", key).update(payload).digest("base64url");

export interface IssuedUpload {
  /** Where to PUT the bytes, with exactly these headers. */
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  /** Goes in the record write in place of the file. */
  ticket: string;
  /** Until when the URL takes the upload. */
  expires: Date;
}

/** A URL for one upload of exactly the announced size and type, and the ticket that stands for it. */
export async function issueUpload(
  db: DatabaseSync,
  s3: S3Storage,
  scope: TicketScope,
  file: Announced,
): Promise<IssuedUpload> {
  const key = DIRECT_PREFIX + crypto.randomUUID();
  const now = Date.now();
  const ticket: Ticket = { ...scope, ...file, key, exp: now + TICKET_MS };
  const payload = encodeBase64Url(JSON.stringify(ticket));
  const headers = { "content-type": file.type };
  return {
    url: s3.client.presign({
      method: "PUT",
      key,
      headers: { ...headers, "content-length": String(file.size) },
      expires: DIRECT_URL_SECONDS,
    }),
    method: "PUT",
    headers,
    ticket: `${TICKET}${payload}.${sign(await ticketKey(db), payload)}`,
    expires: new Date(now + DIRECT_URL_SECONDS * 1000),
  };
}

function openTicket(db: DatabaseSync, value: string, scope: TicketScope): Ticket | null {
  const key = readKey(db);
  const [payload, mac] = value.slice(TICKET.length).split(".");
  if (!key || !payload || !mac) return null;
  const [want, got] = [sign(key, payload), mac].map((s) => new TextEncoder().encode(s));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const t = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))) as Ticket;
  const mine = t.collection === scope.collection && t.field === scope.field && t.user === scope.user;
  return mine && t.exp > Date.now() ? t : null;
}

/**
 * The value a write goes on with: a ticket this scope may use becomes its DirectUpload, anything else stays as it is
 * (a ticket that does not hold then fails validation like any other name that was never uploaded). Nothing is asked of
 * S3 yet.
 */
export function redeem(db: DatabaseSync, s3: S3Storage | null, value: unknown, scope: TicketScope): unknown {
  if (Array.isArray(value)) return value.map((v) => redeem(db, s3, v, scope));
  const t = s3 && isTicket(value) ? openTicket(db, value, scope) : null;
  return t ? new DirectUpload(s3!, t.key, t) : value;
}

// --- the upload ------------------------------------------------------------------------------------------------

/** A File whose bytes are in the bucket, under a temporary key. */
export class DirectUpload extends File {
  readonly #s3: S3Storage;
  readonly #key: string;
  readonly #size: number;
  #etag = "";

  constructor(s3: S3Storage, key: string, file: Announced) {
    super([], file.name, { type: file.type });
    this.#s3 = s3;
    this.#key = key;
    this.#size = file.size;
  }

  override get size(): number {
    return this.#size;
  }

  /**
   * Finds the object and reads its first n bytes, for the real type to be sniffed; the error when it is not there or not
   * the size announced. One ranged GET answers the bytes, the size and the ETag of one version of the object: the
   * client can still write to the key, and every later read or copy is tied to that ETag.
   */
  async open(n: number): Promise<Uint8Array | FieldError> {
    const o = await this.#s3.peek(this.#key, n);
    if (!o) {
      return { code: "validation_missing_upload", message: "The file was not uploaded yet, or was already used." };
    }
    if (o.size !== this.#size) {
      return { code: "validation_invalid_upload", message: "The uploaded file does not have the announced size." };
    }
    this.#etag = o.etag;
    return o.head;
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    const read = async () => {
      const headers = this.#etag ? { "if-match": this.#etag } : undefined;
      return (await this.#s3.client.send({ method: "GET", key: this.#key, headers })).body;
    };
    // Asked for by the first read: a stream nobody reads makes no request.
    return ReadableStream.from((async function* () {
      yield* (await read()) ?? [];
    })());
  }

  override arrayBuffer(): Promise<ArrayBuffer> {
    return new Response(this.stream()).arrayBuffer();
  }

  override bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return new Response(this.stream()).bytes();
  }

  override text(): Promise<string> {
    return new Response(this.stream()).text();
  }

  /** Puts the file at key: a copy inside the bucket, or through here if settings.s3 changed since the ticket. */
  async storeAs(storage: BlobStore, key: string, type: string): Promise<void> {
    if (s3Of(storage) === this.#s3) await this.#s3.copy(this.#key, key, { type, etag: this.#etag });
    else await storage.put(key, this.stream(), { type });
  }

  /** Drops the temporary object, once a record holds its copy. One left behind goes with the abandoned ones. */
  discard(): void {
    void this.#s3.delete(this.#key).catch(() => {});
  }
}

// --- cleanup ---------------------------------------------------------------------------------------------------

/** Deletes the temporary objects no ticket can name anymore; answers how many. */
export async function cleanDirectUploads(storage: BlobStore, now = Date.now()): Promise<number> {
  const s3 = s3Of(storage);
  // Most apps have no such field: they pay no request for it.
  if (!s3 || !collections.some((c) => c.fields.some((f) => f.type === "file" && f.directUpload))) return 0;
  const old: string[] = [];
  for await (const o of s3.list(DIRECT_PREFIX)) {
    // A server that names no date leaves 0, which says nothing about the age.
    const at = o.modified.getTime();
    if (at > 0 && at < now - ABANDONED_MS) old.push(o.key);
  }
  await s3.deleteKeys(old);
  return old.length;
}
