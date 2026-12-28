# Beyond PocketBase

Everything here is opt-in: an app that uses none of it answers exactly like PocketBase.

## Collections

```ts
import { defineCollection, defineSingleton } from "denobase";

export const orders = defineCollection({
  slug: "orders",
  fields: [
    { name: "title", type: "text", required: true, searchable: true },
    { name: "status", type: "text" },
    { name: "total", type: "number" },
    { name: "photo", type: "file", thumbs: ["200x200"], thumbFormats: ["avif", "webp"], directUpload: true },
  ],
  access: { read: ({ user }) => !!user, create: ({ user }) => !!user },
  nestedCreate: true,
  // Drafts untouched for 30 days are deleted, hourly.
  expire: { field: "updated", after: "30d", where: { status: { equals: "draft" } } },
});

export const shop = defineSingleton({
  slug: "shop",
  fields: [{ name: "name", type: "text", defaultValue: "My shop" }],
  access: { read: () => true },
});
```

- **`searchable: true`** (text, email): a trigram index that makes `~` fast for 3 letters or more. Answers do not
  change.
- **`expire`**: rows past the deadline are deleted every hour, with their realtime events; through the store when the
  collection has files, delete hooks, auth or relations pointing at it.
- **`defineSingleton`**: one record, created from the defaults on first use. `store.singleton(shop).get()` and
  `.update()`; over REST it has the fixed id `SINGLETON_ID`. A second record or a delete is 400. Raw SQL and views see
  the row only after the first use.
- **`thumbFormats`**: thumbnails follow the request's `Accept`, with `Vary: Accept`. The usual one is served when it is
  smaller, and for animated GIFs.
- **`directUpload`**: `POST /api/collections/:c/records/upload-url` answers a URL, valid for 10 minutes, for a file of
  that exact size and type; the browser sends the file to the bucket and the ticket goes in the record in its place.
  Needs `settings.s3`, and a CORS rule on the bucket that allows `PUT` with `content-type`.
- **`cascadeDelete: true`** on a relation is PocketBase's own.

## Reads

| Request                                                      | Answers                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| `GET …/records?count=comments_via_post`                      | each record with how many records point at it                |
| `GET …/records?fields=title,body:excerpt(100,true)`          | PocketBase's `excerpt`, also in the store                    |
| `GET /api/collections/:c/aggregate?groupBy=status&sum=total` | count, sum, avg, min and max per group                       |
| `POST /api/query` `{ "a": {…}, "b": {…} }`                   | up to 20 named reads; one may use another's with `{:a.path}` |

All of them run under the collection's list rule. In code: `store.collection(c).aggregate(…)` and
`.query().withCount(…)`. Read hooks do not run for totals.

## Writes

| Request                               | In code                      | Does                                                       |
| ------------------------------------- | ---------------------------- | ---------------------------------------------------------- |
| `POST …/records` with nested children | `nestedCreate` on the parent | creates the record and its children in one transaction     |
| `PUT …/records?by=<unique field>`     | `upsert("sku", data)`        | creates or updates by a unique field                       |
| `PATCH …/records?filter=…&limit=…`    | `updateWhere(where, data)`   | updates what matches, 1000 at most; repeat while `hasMore` |
| `DELETE …/records?filter=…&limit=…`   | `deleteWhere(where)`         | deletes what matches, 1000 at most; repeat while `hasMore` |

Each record goes through its own rules, hooks and validation.

## Accounts

- `auth: { guest: true }`: `POST …/auth-as-guest` signs in an account with no e-mail; `POST …/upgrade-guest` makes it a
  normal one, with the same id.
- `auth: { otp: { enabled: true, phoneField: "phone" } }`: `request-otp` also takes `{ phone }`. The field needs a
  unique index. **Whoever holds that phone signs in**, so store only numbers you have checked. The code goes by the
  notifications' `login` route and is never kept in the send log.
- `settings.rateLimits`: PocketBase's rules, per route and IP, in the memory of each process. Edit them in the admin.

## Notifications

A route tries its providers in order, once each. When a provider does not say whether it delivered, the route stops, so
nobody gets the message twice; `onUnknown: "next"` prefers a possible repeat.

```ts
// setup.ts: runs in every process, so the jobs know the deliveries too
import { type App, defineCollection, defineSetup, notifications, registerCollections } from "denobase";

const orders = defineCollection({
  slug: "orders",
  fields: [{ name: "title", type: "text" }],
  access: { read: ({ user }) => !!user },
});

export const approved = notifications.defineNotification({
  id: "order.approved",
  about: orders,
  channels: ["inbox", "whatsapp", "email"],
  required: ["inbox"],
  message: ({ record }) => ({ title: "Order approved", body: record.title ?? "", url: `/orders/${record.id}` }),
});

registerCollections(orders, ...notifications.collections, ...notifications.peopleCollections);

export default defineSetup(async (app: App) => {
  await notifications.register(app, {
    email: true,
    providers: () => [
      new notifications.MetaWhatsAppProvider({ token: Deno.env.get("META_TOKEN") ?? "", phoneNumberId: "123" }),
    ],
    routes: { login: ["whatsapp-meta", "email"] },
    people: { notifications: [approved] },
  });
  // New, returning or suddenly frequent errors, by e-mail.
  app.issues.alert({ provider: "email", to: "team@example.com", on: ["new", "regressed", "spike"] });
});
```

- A provider sends only once it is enabled, on the admin's Notifications page.
- `notify(store, approved, { record, to: [user] })` writes the inbox and queues the rest **inside the caller's
  transaction** (`store.tx`). Only people the record's view rule lets see it are told.
- People have an inbox (`_inbox`), preferences per notification and channel, and devices, under `/api/notifications/`:
  `inbox/unread`, `inbox/read`, `preferences`, `devices/config`, `devices`. The admin has no page for these.
- Push: `WebPushProvider(store, { vapid })` with keys from `generateVapidKeys()`, and
  `FcmProvider(store,
  { serviceAccount })`.
- `settings.notifications.maxDays` trims the send log; `0` keeps all. The log is also what stops a repeat, so do not
  make it short.

## Watching it run

- **Queries** (admin): statements over 50 ms, grouped, with why they are slow and the index that would help. Every
  suggestion is tried on an empty copy of the schema first. One over an expression cannot go in `indexes`: write that
  migration by hand.
- **Issues** (admin): 500s and failed jobs, one line per distinct error, open or resolved.

## Data files

The db is memory mapped. Never truncate or overwrite an open db file; put the new one in place with a rename.
