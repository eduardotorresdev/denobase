import type { DatabaseSync } from "node:sqlite";
import type { App } from "../../app.ts";
import { collections, isAuthCollection } from "../../core/registry.ts";
import type { AuthUser, CollectionConfig } from "../../core/types.ts";
import { otpPhoneField } from "../../core/otp_phone.ts";
import { publicAuthRecord } from "../../auth/jwt.ts";
import { quoteIdent, tableName } from "../../schema/mod.ts";
import { selectRows } from "../../sql/read.ts";
import type { Store } from "../../store/mod.ts";
import { onRecordEvent } from "../../engine/events.ts";
import { deleteInBatches } from "../../cron/tasks/batched_delete.ts";
import { notificationCollections } from "../collections.ts";
import type { Channel } from "../types.ts";
import type { RouteSpec } from "../route.ts";
import type { NotificationDefinition } from "./define.ts";
import { peopleCollections, personKey } from "./schema.ts";

export interface PeopleOptions {
  /** Every notification of the app (defineNotification): notify() takes no other. */
  // deno-lint-ignore no-explicit-any
  notifications: readonly NotificationDefinition<any>[];
  /**
   * The providers of each outside channel, in order, as in a route (push goes to all of them: each has its own
   * devices). Default: every registered provider of the channel, in the order they were registered.
   */
  channels?: Partial<Record<Channel, readonly string[] | RouteSpec>>;
  /**
   * A person's address in a channel; none, they are not told there. Default: the account's `email`, verified or not,
   * and the field of `auth.otp.phoneField`. `user.record` is the stored row.
   */
  address?: (user: AuthUser, channel: "email" | "whatsapp") => string | undefined;
}

/** What notify() and the deliveries need of an app. */
export interface People {
  app: App;
  // deno-lint-ignore no-explicit-any
  defs: ReadonlyMap<string, NotificationDefinition<any>>;
  opts: PeopleOptions;
}

const states = new WeakMap<DatabaseSync, People>();

export function peopleOf(db: DatabaseSync): People {
  const p = states.get(db);
  if (!p) throw new Error("notify: notifications.register(app, { people }) has not run in this process");
  return p;
}

const FORGET_JOB = "__denobaseForgetPerson__";

/** Checks and keeps the options; in every process, so that a job may notify too. */
export function setupPeople(app: App, opts: PeopleOptions): People {
  const missing = [...notificationCollections, ...peopleCollections].filter((c) =>
    !collections.some((x) => x.slug === c.slug)
  );
  if (missing.length) {
    throw new Error(
      `notifications: register ${missing.map((c) => c.slug).join(", ")} first: ` +
        "registerCollections(...notifications.collections, ...notifications.peopleCollections)",
    );
  }
  const defs = new Map<string, NotificationDefinition>();
  for (const d of opts.notifications) {
    if (defs.has(d.id)) throw new Error(`notifications: "${d.id}" is defined twice`);
    defs.set(d.id, d);
  }
  const state: People = { app, defs, opts };
  states.set(app.db, state);
  forgetDeleted(app);
  return state;
}

/** A deleted account takes its inbox, preferences and devices with it: in a job, as an inbox may be long. */
function forgetDeleted(app: App): void {
  app.queue.define<{ person: string }>(FORGET_JOB, async (ctx) => {
    await ctx.fence();
    for (const { slug } of peopleCollections) {
      await deleteInBatches(ctx.internalDb("data"), slug, "person = ?", [ctx.payload.person]);
    }
  });
  app.onTerminate(onRecordEvent({
    // Inside the delete's transaction, so the job exists only if the account is really gone.
    deleting: async (e) => {
      if (e.db !== app.db || e.remote || !isAuthCollection(e.collection.slug)) return;
      await app.queue.enqueue(FORGET_JOB, { person: personKey({ collection: e.collection.slug, id: e.id }) });
    },
  }));
}

/** The accounts that exist, each as its own token would authenticate it: what access fns are written against. */
export function loadUsers(store: Pick<Store, "db">, refs: readonly { collection: string; id: string }[]): AuthUser[] {
  const byCollection = Map.groupBy(refs, (r) => r.collection);
  return [...byCollection].flatMap(([collection, some]) => {
    if (!isAuthCollection(collection)) return [];
    const sql = `SELECT * FROM ${quoteIdent(tableName(collection))} WHERE id IN (SELECT value FROM json_each(?))`;
    return selectRows(store.db, sql, [JSON.stringify(some.map((r) => r.id))])
      .map((row) => ({ id: String(row.id), collection, record: publicAuthRecord(row) }));
  });
}

/** A person's address in a channel that is not push. */
export function addressOf(p: People, user: AuthUser, channel: "email" | "whatsapp"): string | undefined {
  if (p.opts.address) return p.opts.address(user, channel) || undefined;
  const c: CollectionConfig | undefined = collections.find((x) => x.slug === user.collection);
  const field = channel === "email" ? "email" : c && otpPhoneField(c);
  const value = field ? user.record[field] : undefined;
  return typeof value === "string" && value ? value : undefined;
}
