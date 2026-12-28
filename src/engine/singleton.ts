import type { CollectionConfig, Req } from "../core/types.ts";
import { writeTx } from "../core/db.ts";
import { badRequest } from "../core/errors.ts";
import { SINGLETON_ID } from "../core/singleton.ts";
import * as sql from "../store/sqlite.ts";
import { failed } from "./validate.ts";

/** What sets a singleton (defineSingleton) apart in the pipelines: its record is always there, alone and for good. */

/**
 * Creates the record from the defaults if it is not there yet, through the whole write pipeline as the system. Checked
 * again under the write lock, so callers racing here, in any process, make one. With an `id`, only for the record's own.
 */
export async function ensureSingleton(req: Req, c: CollectionConfig, id: string = SINGLETON_ID): Promise<void> {
  if (!c.singleton || id !== SINGLETON_ID || sql.exists(req.db, c, id)) return;
  await writeTx(req.db, async () => {
    if (!sql.exists(req.db, c, id)) await req.store.collection(c.slug).create({});
  });
}

/** The id of a singleton's create, whoever asks: only the fixed one, and only while it is free. */
export function singletonId(req: Req, c: CollectionConfig, raw: unknown): string {
  const blank = raw === undefined || raw === null || raw === "";
  if ((blank || raw === SINGLETON_ID) && !sql.exists(req.db, c, SINGLETON_ID)) return SINGLETON_ID;
  const message = `This collection holds a single record: update "${SINGLETON_ID}" instead.`;
  throw failed("create", { id: { code: "validation_pk_invalid", message } });
}

/** Records left from before the collection was a singleton may still go. */
export function refuseSingletonDelete(c: CollectionConfig, id: string): void {
  if (c.singleton && id === SINGLETON_ID) throw badRequest("The record of a singleton collection cannot be deleted.");
}
