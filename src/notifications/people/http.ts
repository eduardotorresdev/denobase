import type { Context } from "hono";
import { z } from "zod";
import type { App } from "../../app.ts";
import { tx } from "../../core/db.ts";
import { badRequest, stableBadRequest } from "../../core/errors.ts";
import type { AppEnv } from "../../http/app.ts";
import { authed } from "../../http/guard.ts";
import { sha256 } from "../../services/idem.ts";
import type { Notifications } from "../registry.ts";
import { parsed } from "../schema.ts";
import { readPreferences } from "./notify.ts";
import { devicesCollection, inboxCollection, personKey, preferencesCollection } from "./schema.ts";
import type { People } from "./state.ts";

/** A person's devices kept; registering another drops the oldest. */
const MAX_DEVICES = 20;
const PER_WRITE = 500;

const object = async (c: Context<AppEnv>): Promise<Record<string, unknown>> => {
  const v = await c.req.json().catch(() => null);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("Invalid JSON body.");
  return v;
};

/**
 * What a signed-in person does with their own notifications, beyond the records API of `_inbox` and `_devices` (list,
 * mark one read, delete, realtime): unread count, mark many read, preferences, device registration.
 */
export function peopleRoutes(app: App, n: Notifications, people: People): void {
  const { http, store } = app;

  http.get(
    "/api/notifications/inbox/unread",
    authed(app, {}, async (c, { user }) => {
      const where = { person: { equals: personKey(user) }, read: { equals: false } };
      return c.json({ unread: await store.collection(inboxCollection).count({ where }) });
    }),
  );

  /** `{ ids }`, or an empty object for everything unread. */
  http.post(
    "/api/notifications/inbox/read",
    authed(app, {}, async (c, { user }) => {
      const { ids } = parsed(z.object({ ids: z.array(z.string()).max(PER_WRITE).optional() }), await object(c));
      const inbox = store.collection(inboxCollection);
      const where = {
        person: { equals: personKey(user) },
        read: { equals: false },
        ...(ids ? { id: { in: ids } } : {}),
      };
      for (;;) {
        const rows = await inbox.find({ where, limit: PER_WRITE });
        if (rows.length) await inbox.updateMany(rows.map((r) => ({ id: r.id, data: { read: true } })));
        if (rows.length < PER_WRITE) return c.body(null, 204);
      }
    }),
  );

  http.get(
    "/api/notifications/preferences",
    authed(app, {}, async (c, { user }) => {
      const on = await readPreferences(store, [personKey(user)], [...people.defs.keys()]);
      return c.json([...people.defs.values()].map((d) => ({
        notification: d.id,
        channels: d.channels.map((channel) => {
          const required = !!d.required?.includes(channel);
          return { channel, enabled: required || on(personKey(user), d.id, channel), required };
        }),
      })));
    }),
  );

  /** `{ notification, channel, enabled }`; notification "*" speaks for every one without a word of its own. */
  http.patch(
    "/api/notifications/preferences",
    authed(app, {}, async (c, { user }) => {
      const p = parsed(
        z.object({ notification: z.string(), channel: z.string(), enabled: z.boolean() }),
        await object(c),
      );
      const def = people.defs.get(p.notification);
      if (!def && p.notification !== "*") throw badRequest(`Unknown notification "${p.notification}".`);
      const known = (def ? [def] : [...people.defs.values()]).some((d) =>
        (d.channels as readonly string[]).includes(p.channel)
      );
      if (!known) throw badRequest(`Unknown channel "${p.channel}".`);
      if (!p.enabled && (def?.required as readonly string[] | undefined)?.includes(p.channel)) {
        throw stableBadRequest("notification_required", "This channel cannot be turned off for this notification.");
      }
      const rows = store.collection(preferencesCollection);
      const person = personKey(user);
      await tx(app.db, async () => {
        const row = await rows.query().where("person", "equals", person)
          .where("notification", "equals", p.notification).where("channel", "equals", p.channel).first();
        if (row) await rows.update(row.id, { enabled: p.enabled });
        else await rows.create({ person, ...p });
      });
      return c.body(null, 204);
    }),
  );

  /** What a client needs to subscribe, per push provider that is on: `{ webpush: { publicKey } }`. */
  http.get("/api/notifications/devices/config", async (c) => {
    const out: Record<string, unknown> = {};
    for (const { id, channels } of n.list()) {
      if (channels.includes("push") && await n.isEnabled(id)) out[id] = n.get(id).clientConfig?.() ?? {};
    }
    return c.json(out);
  });

  /**
   * `{ provider, name?, ...what the provider reads }`. A device known already is updated, and moves to whoever is
   * signed in on it now. Answers its id: the client deletes `_devices/<id>` before it logs out.
   */
  http.post(
    "/api/notifications/devices",
    authed(app, {}, async (c, { user }) => {
      const b = await object(c);
      const { provider, name } = parsed(z.object({ provider: z.string(), name: z.string().max(200).optional() }), b);
      const p = n.find(provider);
      if (!p?.device) throw badRequest(`Unknown push provider "${provider}".`);
      const { token, keys } = await p.device(b);
      const tokenHash = await sha256(token);
      const rows = store.collection(devicesCollection);
      const data = { person: personKey(user), provider, name: name ?? "", token, tokenHash, keys: keys ?? null };
      const row = await tx(app.db, async () => {
        const known = await rows.query().where("tokenHash", "equals", tokenHash).first();
        const row = known ? await rows.update(known.id, data) : await rows.create(data);
        const extra = await rows.query().where("person", "equals", data.person).orderBy("updated", "desc")
          .limit(PER_WRITE).offset(MAX_DEVICES).all();
        for (const old of extra) await rows.delete(old.id);
        return row;
      });
      return c.json({ id: row.id, provider, name: row.name });
    }),
  );
}
