import { encodeHex } from "@std/encoding/hex";
import type { DatabaseSync } from "node:sqlite";
import { getCollection, isAuthCollection } from "../core/registry.ts";
import { type Mailer, sendInBackground } from "./mailer.ts";
import type { Doc } from "../core/types.ts";
import { otpPhoneField } from "../core/otp_phone.ts";
import { badRequest } from "../core/errors.ts";
import { newId } from "../core/db.ts";
import { isGuest } from "../engine/fields.ts";
import { publicAuthRecord, quoteIdent } from "./jwt.ts";
import { renderTemplate, TEMPLATES } from "./templates.ts";
import { deleteInBatches } from "../cron/tasks/batched_delete.ts";
import { DEFAULT_SETTINGS, type Settings } from "../settings/mod.ts";

export const OTP_TTL_SEC = 180;
export const OTP_MAX_ATTEMPTS = 5;
const OTP_LENGTH = 8;

/** Creates _otps table if missing (system table, not a migration-managed collection). */
export function ensureOtpTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS _otps (
    id TEXT PRIMARY KEY, collection TEXT NOT NULL, recordId TEXT NOT NULL, codeHash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, created TEXT NOT NULL, sentTo TEXT)`);
  if (hasSentTo.has(db)) return;
  // PB's sentTo, for a table created before it: NULL there is a code that went to the account's e-mail.
  const has = () => db.prepare(`SELECT 1 FROM pragma_table_info('_otps') WHERE name = 'sentTo'`).get();
  if (!has()) {
    try {
      db.exec(`ALTER TABLE _otps ADD COLUMN sentTo TEXT`);
    } catch (e) {
      // Another process added it meanwhile.
      if (!has()) throw e;
    }
  }
  hasSentTo.add(db);
}

const hasSentTo = new WeakSet<DatabaseSync>();

const sha256 = async (s: string) => encodeHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

function randomCode(): string {
  const b = crypto.getRandomValues(new Uint32Array(OTP_LENGTH));
  return Array.from(b, (x) => String(x % 10)).join("");
}

function authTable(collection: string): string {
  if (!isAuthCollection(collection)) throw badRequest("Invalid auth collection.");
  return quoteIdent(collection);
}

/** Drops expired codes (PB __pbOTPCleanup__). */
export async function deleteExpiredOtps(db: DatabaseSync, now: number = Date.now()): Promise<void> {
  ensureOtpTable(db);
  await deleteInBatches(db, "_otps", "expires < ?", [now]);
}

/**
 * Always returns an otpId, even for unknown emails, so emails can't be enumerated. The code mail goes out in the
 * background, as PB does: the answer never waits for the provider, and a failed send deletes
 * the otp and is reported to onMailError.
 */
export async function requestOtp(
  db: DatabaseSync,
  mailer: Mailer,
  collection: string,
  email: string,
  meta: Settings["meta"] = DEFAULT_SETTINGS.meta,
  onMailError: (err: unknown) => void = (err) => console.error("Failed to send OTP email", err),
): Promise<{ otpId: string }> {
  const table = authTable(collection);
  ensureOtpTable(db);
  const otpId = newId();
  const row = db.prepare(`SELECT id, email FROM ${table} WHERE email = ? COLLATE NOCASE`).get(email) as
    | { id: string; email: string }
    | undefined;
  // Guest accounts have a blank email, which is nobody's address.
  if (!row || !email) return { otpId };
  const code = randomCode();
  await insertOtp(db, otpId, collection, row.id, code, row.email);
  sendInBackground(
    () => mailer.send({ to: email, ...renderTemplate(TEMPLATES.otp, meta, { "{OTP_ID}": otpId, "{OTP}": code }) }),
    (err) => {
      db.prepare(`DELETE FROM _otps WHERE id = ?`).run(otpId);
      onMailError(err);
    },
  );
  return { otpId };
}

/** Code is stored hashed so a DB leak does not grant logins inside the 3 min window. */
async function insertOtp(
  db: DatabaseSync,
  otpId: string,
  collection: string,
  recordId: string,
  code: string,
  sentTo: string,
): Promise<void> {
  const [hash, now] = [await sha256(otpId + code), Date.now()];
  db.prepare(
    `INSERT INTO _otps (id, collection, recordId, codeHash, attempts, expires, created, sentTo) VALUES (?,?,?,?,0,?,?,?)`,
  ).run(otpId, collection, recordId, hash, now + OTP_TTL_SEC * 1000, new Date(now).toISOString(), sentTo);
}

/** A login code asked for by phone, for whoever delivers it. */
export interface PhoneCode {
  collection: string;
  recordId: string;
  /** As the account holds it. */
  phone: string;
  /** The account's e-mail, for a delivery that falls back to it. */
  email: string;
  code: string;
  otpId: string;
  meta: Settings["meta"];
}

/**
 * Delivers a code, answering the address it went to; rejects when it surely went nowhere, and says `unknown` when it
 * may have arrived. notifications.register plugs the `login` route in; a consumer may set its own (an SMS gateway).
 */
export type CodeSender = (c: PhoneCode) => Promise<{ sentTo: string; unknown?: string }>;

const senders = new WeakMap<DatabaseSync, CodeSender>();

/** Who delivers the login codes asked for by phone, for the app of `db`; `replace: false` keeps one already set. */
export function setCodeSender(db: DatabaseSync, send: CodeSender, opts: { replace?: boolean } = {}): void {
  if (opts.replace !== false || !senders.has(db)) senders.set(db, send);
}

/** PB's cap on the live codes of one account: past it the last one is answered again and nothing is sent. */
const OTP_MAX_LIVE = 10;

/**
 * requestOtp for a phone, on a collection with `auth.otp.phoneField`: the same answer for an unknown number, the code
 * sent in the background, and a failed send deletes it and is reported.
 */
export async function requestPhoneOtp(
  db: DatabaseSync,
  collection: string,
  phone: string,
  meta: Settings["meta"] = DEFAULT_SETTINGS.meta,
  onSendError: (err: unknown) => void = (err) => console.error("Failed to send OTP", err),
): Promise<{ otpId: string }> {
  const table = authTable(collection);
  const c = getCollection(collection);
  const field = otpPhoneField(c);
  const send = senders.get(db);
  // Before the lookup, so it tells nothing about the number.
  if (!field || !send) throw badRequest("The collection is not configured to allow OTP authentication.");
  ensureOtpTable(db);
  const otpId = newId();
  const col = quoteIdent(field);
  // The blank check lets SQLite use a unique index that leaves blanks out.
  const find = db.prepare(
    `SELECT id, email, passwordHash, ${col} AS phone FROM ${table} WHERE ${col} = ? AND ${col} != ''`,
  );
  const digits = phone.replace(/\D/g, "");
  // As typed, then the two ways a number is usually stored.
  const row = [phone, digits, `+${digits}`].map((p) => find.get(p)).find((r) => r) as
    | { id: string; email: string; passwordHash: string; phone: string }
    | undefined;
  // A guest typed its own number, and nobody checked it.
  if (!row || isGuest(c, row)) return { otpId };
  // A message to a phone may be charged: nobody gets to order them without end.
  const live = db.prepare(
    `SELECT id FROM _otps WHERE collection = ? AND recordId = ? AND expires >= ? ORDER BY created DESC, rowid DESC`,
  ).all(collection, row.id, Date.now()) as { id: string }[];
  if (live.length >= OTP_MAX_LIVE) return { otpId: live[0].id };
  const code = randomCode();
  // No address until it is sent: a code that went to a phone must not verify the e-mail.
  await insertOtp(db, otpId, collection, row.id, code, "");
  sendInBackground(
    async () => {
      const r = await send({
        collection,
        recordId: row.id,
        phone: row.phone,
        email: row.email ?? "",
        code,
        otpId,
        meta,
      });
      db.prepare(`UPDATE _otps SET sentTo = ? WHERE id = ?`).run(r.sentTo, otpId);
      // It may have arrived, so the code stays good; somebody should still know.
      if (r.unknown) onSendError(new Error(r.unknown));
    },
    (err) => {
      db.prepare(`DELETE FROM _otps WHERE id = ?`).run(otpId);
      onSendError(err);
    },
  );
  return { otpId };
}

/** Single use; counts attempts; throws ApiError 400 on bad/expired. Returns the auth record. */
export async function verifyOtp(db: DatabaseSync, collection: string, otpId: string, code: string): Promise<Doc> {
  const table = authTable(collection);
  ensureOtpTable(db);
  const fail = () => badRequest("Invalid or expired OTP.");
  const otp = db.prepare(`SELECT * FROM _otps WHERE id = ? AND collection = ?`).get(otpId, collection) as
    | { recordId: string; codeHash: string; sentTo: string | null }
    | undefined;
  if (!otp) throw fail();
  // Claim an attempt atomically before awaiting the hash, so parallel guesses cannot all pass a stale count.
  const claimed = db.prepare(`UPDATE _otps SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND expires >= ?`)
    .run(otpId, OTP_MAX_ATTEMPTS, Date.now());
  if (Number(claimed.changes) === 0) {
    db.prepare(`DELETE FROM _otps WHERE id = ?`).run(otpId);
    throw fail();
  }
  if (await sha256(otpId + String(code)) !== otp.codeHash) throw fail();
  // Another request may have consumed it while hashing; only the one that deletes it logs in.
  if (Number(db.prepare(`DELETE FROM _otps WHERE id = ?`).run(otpId).changes) === 0) throw fail();
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(otp.recordId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw fail();
  // PB marks the email verified once an OTP proves mailbox ownership: only when the code went to that e-mail.
  if (!row.verified && (otp.sentTo === null || (otp.sentTo !== "" && otp.sentTo === row.email))) {
    db.prepare(`UPDATE ${table} SET verified = 1 WHERE id = ?`).run(otp.recordId);
    row.verified = 1;
  }
  return publicAuthRecord(row);
}
