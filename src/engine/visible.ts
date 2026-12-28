import type { DatabaseSync } from "node:sqlite";
import { type AuthUser, type CollectionConfig, LOCKED, type Req } from "../core/types.ts";
import { ApiError } from "../core/errors.ts";
import * as sql from "../store/sqlite.ts";
import type { Store } from "../store/mod.ts";
import { access } from "./access.ts";

/**
 * Those of `users` whom the view rule of c lets read the record `id`: what GET /records/:id would answer each. The
 * record is read once per distinct answer of the rule, not once per user.
 */
export async function whoCanView(
  store: Store & { db: DatabaseSync },
  c: CollectionConfig,
  id: string,
  users: readonly AuthUser[],
): Promise<AuthUser[]> {
  const matches = new Map<string, boolean>();
  const out: AuthUser[] = [];
  for (const user of users) {
    const isSuperuser = user.collection === "_superusers";
    const req: Req = { db: store.db, store, user, isSuperuser, context: {} };
    let rule: Awaited<ReturnType<typeof access>> = true;
    if (!isSuperuser) {
      try {
        rule = await access(c, "read", { req, user, id });
      } catch (e) {
        // A rule may refuse by throwing its own 403: that is this user's answer, not a failure of the others'.
        if (!(e instanceof ApiError)) throw e;
        rule = false;
      }
    }
    if (rule === false || rule === LOCKED) continue;
    const where = rule === true ? {} : rule;
    if (matches.getOrInsertComputed(JSON.stringify(where), () => !!sql.findOne(store.db, c, id, where))) out.push(user);
  }
  return out;
}
