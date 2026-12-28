import type { InferRecord } from "../../core/infer.ts";
import { type CollectionConfig, type Doc, LOCKED } from "../../core/types.ts";
import type { Channel, MessageTemplate } from "../types.ts";

/** Where a notification reaches a person: the app's own inbox, or outside it. */
export type PersonChannel = "inbox" | Channel;
const CHANNELS: readonly PersonChannel[] = ["inbox", "push", "email", "whatsapp"];

/** What a notification says, the same to everybody told. */
export interface NotificationContent {
  title: string;
  body: string;
  /** What a click opens; a path is completed with settings.meta.appURL outside the app. */
  url?: string;
  /** Instead of the e-mail made from title, body and url. */
  email?: { subject?: string; html?: string; replyTo?: string };
  /** Instead of the text made from them; Meta's API needs a template to open a conversation. */
  whatsapp?: { text?: string; template?: MessageTemplate };
}

export interface NotificationDefinition<C extends CollectionConfig = CollectionConfig> {
  /** Stable name: preferences are stored under it. */
  id: string;
  /** The collection of the record told about: only people its view rule lets see that record are told. */
  about: C;
  channels: readonly PersonChannel[];
  /** Those of `channels` a person cannot turn off. */
  required?: readonly PersonChannel[];
  message(args: { record: InferRecord<C> | Doc }): NotificationContent | Promise<NotificationContent>;
}

/** What defineNotification takes: `message` gets the record typed by `about`. */
export interface NotificationInput<C extends CollectionConfig> extends Omit<NotificationDefinition<C>, "message"> {
  message(args: { record: InferRecord<C> }): NotificationContent | Promise<NotificationContent>;
}

/**
 * Declares a notification about a record of `about`. Throws, so at startup, for one nobody could ever receive: a
 * collection with no read rule is for superusers only.
 */
export function defineNotification<const C extends CollectionConfig>(
  def: NotificationInput<C>,
): NotificationDefinition<C> {
  const bad = (why: string) => new Error(`notification "${def.id}": ${why}`);
  if (!/^[\w.-]{1,100}$/.test(def.id)) throw bad("the id takes letters, digits, '.', '_' and '-'");
  if (!def.channels.length) throw bad("it needs a channel");
  const odd = def.channels.find((c) => !CHANNELS.includes(c));
  if (odd) throw bad(`unknown channel "${odd}"`);
  const extra = def.required?.find((c) => !def.channels.includes(c));
  if (extra) throw bad(`required channel "${extra}" is not one of its channels`);
  const read = def.about.access?.read;
  if (!read || read === LOCKED) {
    throw bad(`collection "${def.about.slug}" has no read rule, so nobody could be told about its records`);
  }
  return def as unknown as NotificationDefinition<C>;
}
