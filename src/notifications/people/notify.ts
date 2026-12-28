import { currentJob } from "../../queue/context.ts";
import { newId, tx } from "../../core/db.ts";
import { isAuthCollection } from "../../core/registry.ts";
import type { AuthUser, CollectionConfig, Doc } from "../../core/types.ts";
import type { InferRecord } from "../../core/infer.ts";
import { whoCanView } from "../../engine/visible.ts";
import { sha256 } from "../../services/idem.ts";
import type { Store } from "../../store/mod.ts";
import type { NotificationContent, NotificationDefinition, PersonChannel } from "./define.ts";
import type { Channel } from "../types.ts";
import { DELIVER_JOB, type Delivery } from "./deliver.ts";
import { inboxCollection, personKey, preferencesCollection } from "./schema.ts";
import { loadUsers, type People, peopleOf } from "./state.ts";

/** Somebody to tell: the signed-in principal, `{ collection, id }`, or a record of an auth collection as read. */
export type Person = { id: string; collection?: unknown; collectionName?: unknown };

export interface NotifyOptions<C extends CollectionConfig> {
  /** The record it is about, saved already: the view rule is asked about the stored one. */
  record: InferRecord<C> | Doc;
  to: readonly Person[];
  /**
   * Names the event ("approved:<order id>"): each person is told once per key, however often notify runs. Default: in
   * a job, one event per job, notification and record, so a retry repeats nothing; outside one, every call is new.
   */
  key?: string;
}

/** People looked up per statement, and per transaction outside the caller's. */
const PEOPLE_PER_READ = 500;
/** People per delivery job. */
const PEOPLE_PER_JOB = 50;

/**
 * Tells people about a record, by the channels they left on. Only those the record's view rule lets see it are told;
 * the others are passed over in silence, as are accounts that no longer exist. The inbox is written here and the rest
 * goes by jobs, all in the caller's transaction when there is one: a rollback leaves nothing written and sends nothing.
 */
export async function notify<C extends CollectionConfig>(
  store: Pick<Store, "db">,
  def: NotificationDefinition<C>,
  { record, to, key }: NotifyOptions<C>,
): Promise<void> {
  const people = peopleOf(store.db);
  if (people.defs.get(def.id) !== def) {
    throw new Error(`notify: "${def.id}" is not in the notifications given to register(app, { people })`);
  }
  const refs = new Map(to.map(refOf).map((r) => [personKey(r), r]));
  if (!refs.size) return;
  const content = await def.message({ record });
  const job = currentJob()?.job.id;
  const about = String(record.id);
  const event = (await sha256(JSON.stringify([def.id, ...(key ? [key] : [about, job ?? newId() + newId()])])))
    .slice(0, 40);
  const list = [...refs.values()];
  for (let i = 0; i < list.length; i += PEOPLE_PER_READ) {
    const some = list.slice(i, i + PEOPLE_PER_READ);
    await tx(store.db, () => tell(people, def, about, content, event, some));
  }
}

function refOf(p: Person): { collection: string; id: string } {
  // A record says its collection by collectionName, whatever a field of its own named "collection" holds.
  const collection = p.collectionName ?? p.collection;
  if (typeof collection !== "string" || !isAuthCollection(collection)) {
    throw new Error("notify: `to` takes records of an auth collection, or { collection, id }");
  }
  return { collection, id: p.id };
}

async function tell(
  people: People,
  def: NotificationDefinition,
  about: string,
  content: NotificationContent,
  event: string,
  refs: { collection: string; id: string }[],
): Promise<void> {
  const { store, queue } = people.app;
  const users = await whoCanView(store, def.about, about, loadUsers(store, refs));
  if (!users.length) return;
  const channelsOf = await preferred(store, def, users);

  const inbox = store.collection(inboxCollection);
  const persons = users.filter((u) => channelsOf(u).includes("inbox")).map(personKey);
  const told = new Set(
    (await inbox.find({ where: { person: { in: persons }, event: { equals: event } } })).map((r) => r.person),
  );
  for (const person of persons) {
    if (told.has(person)) continue;
    await inbox.create({
      person,
      notification: def.id,
      title: content.title,
      body: content.body,
      url: content.url ?? "",
      about: def.about.slug,
      record: about,
      event,
    });
  }

  const outside = users.map((u) => ({
    collection: u.collection,
    id: u.id,
    channels: channelsOf(u).filter((c): c is Channel => c !== "inbox"),
  })).filter((p) => p.channels.length);
  for (let i = 0; i < outside.length; i += PEOPLE_PER_JOB) {
    const delivery: Delivery = { event, content, people: outside.slice(i, i + PEOPLE_PER_JOB) };
    await queue.enqueue(DELIVER_JOB, delivery);
  }
}

/** Whether a person left a channel on: their word on this notification, else on all of them ("*"), else yes. */
export type Preferences = (person: string, notification: string, channel: PersonChannel) => boolean;

/** The preferences of some people about some notifications, read in one statement. */
export async function readPreferences(
  store: Store,
  persons: readonly string[],
  notifications: readonly string[],
): Promise<Preferences> {
  const where = { person: { in: [...persons] }, notification: { in: [...notifications, "*"] } };
  const rows = await store.collection(preferencesCollection).find({ where });
  const said = new Map(rows.map((r) => [JSON.stringify([r.person, r.notification, r.channel]), r.enabled]));
  return (person, notification, channel) =>
    said.get(JSON.stringify([person, notification, channel])) ??
      said.get(JSON.stringify([person, "*", channel])) ?? true;
}

/** The channels of def each user is told by. */
async function preferred(
  store: Store,
  def: NotificationDefinition,
  users: readonly AuthUser[],
): Promise<(u: AuthUser) => PersonChannel[]> {
  const on = await readPreferences(store, users.map(personKey), [def.id]);
  return (u) => def.channels.filter((c) => def.required?.includes(c) || on(personKey(u), def.id, c));
}
