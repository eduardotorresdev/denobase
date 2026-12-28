import type { CollectionConfig, Req } from "../core/types.ts";
import { afterCommit, inTransaction, writeTx } from "../core/db.ts";
import { hashPassword, verifyPassword } from "../auth/password.ts";
import { allFields } from "./fields.ts";
import type { Upload } from "./files.ts";
import { fileList } from "./values.ts";

/**
 * What a write does before its transaction opens. bcrypt and uploads take from tens of ms to minutes, and inside the
 * transaction every other write of the app would wait for them. So a write that brings a password or a file runs its
 * checks once outside, only to know what will be hashed and stored, and then in full inside, where each slow result is
 * found ready. The pass outside decides nothing: the rules, the hooks and every error are those of the transaction, and
 * what it needs and does not find ready (a file a hook made) it does itself.
 */

/** bcrypt results of one write, each computed once. */
export class Secrets {
  readonly #hashes = new Map<string, string>();
  readonly #checks = new Map<string, boolean>();

  async hash(plain: string): Promise<string> {
    let h = this.#hashes.get(plain);
    if (h === undefined) this.#hashes.set(plain, h = await hashPassword(plain));
    return h;
  }

  async verify(plain: string, hash: string): Promise<boolean> {
    // Keyed by the hash too: a password changed in between is checked against the new one.
    const key = `${hash}\0${plain}`;
    let ok = this.#checks.get(key);
    if (ok === undefined) this.#checks.set(key, ok = await verifyPassword(plain, hash));
    return ok;
  }
}

/**
 * Deletes files nobody awaits, once a commit or a rollback left them behind. A storage failure (S3 down, 5xx) must only
 * be logged, as PB does, since an unhandled rejection would end the process.
 */
export function dropFiles(req: Req, keys: readonly string[]): void {
  const { storage } = req.store;
  for (const key of keys) void storage.delete(key).catch((e) => console.error("Failed to delete files", key, e));
}

/** The uploads a write will store, found outside its transaction: whose record, and which files. */
export interface Plan {
  id: string;
  /** The record's directory in storage. */
  dir: string;
  uploads: Upload[];
}

export class Staged {
  readonly secrets: Secrets = new Secrets();
  #plan?: Plan;
  readonly #taken = new Set<Upload>();
  readonly #stored = new Map<Upload, string>();

  /** The id the files were stored under: a create that may still choose its id takes this one. */
  get id(): string | undefined {
    return this.#plan?.id;
  }

  async store(req: Req, plan: Plan): Promise<void> {
    this.#plan = plan;
    for (const u of plan.uploads) {
      const key = plan.dir + u.name;
      // Listed before the put: a put that fails midway may still have left an object behind.
      this.#stored.set(u, key);
      await req.store.storage.put(key, u.file.stream(), { type: u.type });
      u.stored = true;
    }
  }

  /** The stored upload of this file for this record's field; each is given once. */
  take(id: string, field: string, file: File): Upload | undefined {
    if (id !== this.id) return undefined;
    const u = this.#plan?.uploads.find((x) => x.field === field && x.file === file && !this.#taken.has(x));
    if (u) this.#taken.add(u);
    return u;
  }

  /** Deletes what the write did not keep: everything when it failed. */
  discard(req: Req, committed: boolean): void {
    dropFiles(req, [...this.#stored].filter(([u]) => !committed || !this.#taken.has(u)).map(([, key]) => key));
  }
}

/** The keys of data that make a write slow: a password to hash, files to store. */
export function slowKeys(c: CollectionConfig, data: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (c.auth && typeof data.password === "string" && data.password !== "") out.push("password");
  for (const f of allFields(c)) {
    if (f.type !== "file") continue;
    for (const k of [f.name, `+${f.name}`, `${f.name}+`]) {
      if (fileList(data[k]).some((x) => x instanceof File)) out.push(k);
    }
  }
  return out;
}

/**
 * The transaction of a write. plan is its pass outside: it hashes through the Staged it gets and answers the uploads to
 * store; what it throws is left for the transaction to find again. It is skipped inside a caller's transaction (a
 * batch, a hook), which holds the lock anyway and may have written what the checks read: there everything runs inside.
 * Only a storage that fails is an error of its own, before any lock is taken.
 */
export async function stagedTx<T>(
  req: Req,
  plan: ((s: Staged) => Promise<Plan | undefined>) | undefined,
  fn: (s: Staged) => Promise<T>,
): Promise<T> {
  const staged = new Staged();
  if (!plan || inTransaction(req.db)) return await writeTx(req.db, () => fn(staged));
  const found = await plan(staged).catch(() => undefined);
  let committed = false;
  try {
    if (found) await staged.store(req, found);
    return await writeTx(req.db, () => {
      // First in line, so a later callback that throws cannot make a committed write look like a failed one.
      afterCommit(req.db, () => void (committed = true));
      return fn(staged);
    });
  } finally {
    staged.discard(req, committed);
  }
}
