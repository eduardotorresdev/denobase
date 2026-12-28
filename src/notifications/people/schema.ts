import { defineCollection } from "../../core/define.ts";
import type { AccessArgs, CollectionConfig, Where } from "../../core/types.ts";

/**
 * The collections of notify(), apart from the send log's: only a consumer that registers them sees a migration. A
 * person is `<auth collection>:<id>` in one column, as people may come from several auth collections.
 */

export const personKey = (u: { collection: string; id: string }): string => `${u.collection}:${u.id}`;

const own = ({ user }: AccessArgs): boolean | Where => user ? { person: { equals: personKey(user) } } : false;
/** Written by the server only; the owner may update the record for its other fields. */
const fixed = { access: { update: () => false } };

/** One row per person and event. The owner lists it, marks it read and deletes it through the records API. */
export const inboxCollection = defineCollection({
  slug: "_inbox",
  fields: [
    { name: "person", type: "text", required: true, ...fixed },
    { name: "notification", type: "text", required: true, ...fixed },
    { name: "title", type: "text", required: true, maxLength: 1000, ...fixed },
    { name: "body", type: "text", maxLength: 20000, ...fixed },
    { name: "url", type: "text", maxLength: 2000, ...fixed },
    /** What it is about: a collection and the id of a record that may be gone by the time it is read. */
    { name: "about", type: "text", ...fixed },
    { name: "record", type: "text", ...fixed },
    { name: "read", type: "checkbox", defaultValue: false },
    /** The same event told again (a job's retry) finds its row here. */
    { name: "event", type: "text", required: true, ...fixed },
  ],
  indexes: [
    // The person first: a page or a count reads that person's rows, however many the others have.
    { fields: ["person", "created"] },
    { fields: ["person", "read"] },
    { fields: ["person", "event"], unique: true },
  ],
  access: { read: own, update: own, delete: own },
});

/** What a person turned on or off, per notification ("*" is all of them) and channel; no row is on. */
export const preferencesCollection = defineCollection({
  slug: "_notification_preferences",
  fields: [
    { name: "person", type: "text", required: true },
    { name: "notification", type: "text", required: true },
    { name: "channel", type: "text", required: true },
    { name: "enabled", type: "checkbox", defaultValue: false },
  ],
  indexes: [{ fields: ["person", "notification", "channel"], unique: true }],
  access: { read: own },
});

/** Where a push reaches a person: one row per browser or app. Deleting it (at logout) ends its pushes. */
export const devicesCollection = defineCollection({
  slug: "_devices",
  fields: [
    { name: "person", type: "text", required: true },
    { name: "provider", type: "text", required: true },
    { name: "name", type: "text", maxLength: 200 },
    /** The FCM token or the push endpoint: whoever has it can address the device. */
    { name: "token", type: "text", required: true, hidden: true, maxLength: 4096 },
    { name: "tokenHash", type: "text", required: true, hidden: true, unique: true },
    { name: "keys", type: "json", hidden: true },
  ],
  indexes: [{ fields: ["person", "provider"] }],
  access: { read: own, delete: own },
});

/** To register (registerCollections) next to `collections` when notify() is used. */
export const peopleCollections: CollectionConfig[] = [inboxCollection, preferencesCollection, devicesCollection];
