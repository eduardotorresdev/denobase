import { z } from "zod";
import type { AuthUser } from "../core/types.ts";

/** A delivery medium a provider serves. */
export type Channel = "whatsapp" | "email" | "push";

/** A media attachment: exactly one of a base64 payload (data) or a url the provider fetches itself. */
export interface Media {
  kind: "image" | "video" | "audio" | "document";
  data?: string;
  url?: string;
  mimetype?: string;
  filename?: string;
}

export const mediaSchema: z.ZodType<Media> = z.object({
  kind: z.enum(["image", "video", "audio", "document"]),
  /** Base64 payload; url is the alternative for media the provider can fetch itself. */
  data: z.string().optional(),
  url: z.string().url().optional(),
  mimetype: z.string().optional(),
  filename: z.string().optional(),
}).refine((m) => !!m.data !== !!m.url, { message: "media needs exactly one of data or url" });

/** A message the channel approved beforehand (Meta's templates): what may open a conversation, and what carries codes. */
export interface MessageTemplate {
  name: string;
  /** Language code it was approved in ("en_US", "pt_BR"); the provider has a default. */
  language?: string;
  /** Values of the body's placeholders, in order. */
  body?: string[];
  /** Authentication templates: the code, which goes in the body and in the copy button. */
  code?: string;
}

/** A message to send: text, media or both, optionally quoting an earlier one and mentioning jids. */
export interface NotificationMessage {
  provider: string;
  /**
   * Provider address: a phone number ("5511999999999"), a WhatsApp jid (user or group), an e-mail address, or the id
   * of a `_devices` record (push).
   */
  to: string;
  text?: string;
  /** The subject of an e-mail (required there) or the title of a push. E-mail only: the HTML body and the Reply-To address. */
  subject?: string;
  html?: string;
  replyTo?: string;
  media?: Media;
  /** Quotes an earlier message (a reply); id is the provider's id of the quoted message. */
  reply?: { id: string; author?: string; text?: string };
  /** Jids the text mentions; the text itself already carries each "@<user>". */
  mentions?: string[];
  /** Sent instead of the text by a provider with templates; the others send the text. */
  template?: MessageTemplate;
  /** Push only: what a tap opens, and a tag under which a repeated message replaces the first on the device. */
  url?: string;
  tag?: string;
  /** Values that must never be stored (a login code): the log keeps no content, and errors have them masked. */
  secrets?: string[];
}

export const messageSchema: z.ZodType<NotificationMessage> = z.object({
  provider: z.string().min(1),
  /** Provider address: a phone number ("5511999999999"), a WhatsApp jid (user or group) or an e-mail address. */
  to: z.string().min(1),
  text: z.string().optional(),
  /** E-mail only: the subject (required there), the HTML body and the Reply-To address. */
  subject: z.string().optional(),
  html: z.string().optional(),
  replyTo: z.string().optional(),
  media: mediaSchema.optional(),
  /** Quotes an earlier message (a reply); id is the provider's id of the quoted message. */
  reply: z.object({
    id: z.string().min(1),
    /** Author jid of the quoted message, as it arrived (a LID in a LID group). */
    author: z.string().optional(),
    /** Preview of the quoted text. */
    text: z.string().optional(),
  }).optional(),
  /** Jids the text mentions; the text itself already carries each "@<user>". */
  mentions: z.array(z.string().min(1)).optional(),
  template: z.object({
    name: z.string().min(1),
    language: z.string().optional(),
    body: z.array(z.string()).optional(),
    code: z.string().optional(),
  }).optional(),
  url: z.string().optional(),
  tag: z.string().optional(),
  secrets: z.array(z.string()).optional(),
}).refine((m) => !!m.text || !!m.media || !!m.html || !!m.template, {
  message: "message needs text or media (or html, by e-mail)",
});

export interface SendResult {
  /** The provider's id of the sent message; receipts refer back to it. */
  externalId?: string;
  /** The address no longer exists (an uninstalled app): not sent, never tried again, and the provider dropped it. */
  gone?: boolean;
}

/** What a client registers to be reached by push: the token or endpoint, and the keys that go with it. */
export interface DeviceInput {
  token: string;
  keys?: Record<string, string>;
}

/**
 * What a provider throws when the message may have gone out but no answer came back (a timeout, a connection cut after
 * the request). It is never sent again on its own: a second message could be charged, or reach the person twice.
 */
export class SendOutcomeUnknown extends Error {
  override name = "SendOutcomeUnknown";
}

/** Connection state a provider reports; qr is set while pairing. */
export interface ProviderStatus {
  state: "disconnected" | "connecting" | "pairing" | "connected" | "logged_out";
  qr?: string;
  /** The paired account (e.g. the WhatsApp jid). */
  account?: string;
  /** The paired account's display name (WhatsApp pushName), when the provider knows it. */
  accountName?: string;
  error?: string;
  /** Status code of the drop (WhatsApp's statusCode), in disconnected and logged_out. */
  code?: number;
}

export type ReceiptStatus = "delivered" | "read" | "failed";

/** Something a provider received: an inbound message the consuming app may react to. */
export interface InboundMessage {
  provider: string;
  from: string;
  /** Set when the message came in a group. */
  group?: string;
  externalId: string;
  text?: string;
  mediaKind?: Media["kind"];
  timestamp: number;
  /** The provider's raw payload, for download or anything this shape leaves out. */
  raw: unknown;
}

/** What the registry hands a provider so it can report back without knowing the store. */
export interface ProviderEvents {
  receipt(provider: string, externalId: string, status: ReceiptStatus): void | Promise<void>;
  inbound(msg: InboundMessage): void | Promise<void>;
  status(provider: string, status: ProviderStatus): void;
}

export interface Provider {
  readonly id: string;
  readonly channels: readonly Channel[];
  /** It sends `template`; without it a message needs text (or html). */
  readonly templates?: boolean;
  /** Where it reaches a person, when that is not on the account: the ids of their devices (push). */
  addresses?(user: AuthUser): string[] | Promise<string[]>;
  /** Push: reads what a client sent to register its device; refuses what it could not send to with a 400. */
  device?(body: Record<string, unknown>): DeviceInput | Promise<DeviceInput>;
  /** Push: what a client needs before it can subscribe; public. */
  clientConfig?(): Record<string, unknown>;
  send(msg: NotificationMessage): Promise<SendResult>;
  status(): ProviderStatus;
  /** Called once by the registry before any send. */
  start?(events: ProviderEvents): Promise<void> | void;
  /** Closes sockets; the app's onTerminate calls it. */
  stop?(): Promise<void> | void;
}
