import type { Hono } from "hono";
import { decodeHex } from "@std/encoding/hex";
import type { AppEnv } from "../../http/app.ts";
import { tracedFetch } from "../../telemetry/instrument/fetch.ts";
import {
  type MessageTemplate,
  type NotificationMessage,
  type Provider,
  type ProviderEvents,
  type ProviderStatus,
  type ReceiptStatus,
  SendOutcomeUnknown,
  type SendResult,
} from "../types.ts";

export const WHATSAPP_META = "whatsapp-meta";

export interface MetaWhatsAppOptions {
  /**
   * The system user's access token, or how to read it. It stays in this process: `_notification_providers`, whose rows
   * superusers read, never holds it.
   */
  token: string | (() => string);
  /** The sender's id in the WhatsApp Business account (not its number). */
  phoneNumberId: string;
  /** Graph API version; Meta retires each about two years after its release. */
  version?: string;
  /** Language of a template that names none; default "en_US". */
  language?: string;
  /** How long to wait for Meta's answer; default 15 s. Past it the outcome is unknown. */
  timeoutMs?: number;
  /** Receipts by webhook, at `/api/notifications/whatsapp/meta/webhook`: the app's secret and the token Meta echoes. */
  webhook?: { appSecret: string; verifyToken: string };
  /** Provider id; default "whatsapp-meta". */
  id?: string;
  /** Another Graph API host (tests). */
  baseURL?: string;
  fetch?: typeof fetch;
}

interface GraphAnswer {
  messages?: { id?: string }[];
  error?: { message?: string; code?: number; error_data?: { details?: string } };
}

/**
 * WhatsApp through Meta's Cloud API: official and charged per message. Free text only reaches a person who wrote in
 * the last 24 hours; anything else needs an approved template (`message.template`). No session: connected once it has
 * a token and a sender.
 */
export class MetaWhatsAppProvider implements Provider {
  readonly id: string;
  readonly channels = ["whatsapp"] as const;
  readonly templates = true;
  readonly #opts: MetaWhatsAppOptions;
  #events: ProviderEvents | null = null;

  constructor(opts: MetaWhatsAppOptions) {
    this.#opts = opts;
    this.id = opts.id ?? WHATSAPP_META;
  }

  #token(): string {
    const { token } = this.#opts;
    return typeof token === "string" ? token : token();
  }

  status(): ProviderStatus {
    return this.#token() && this.#opts.phoneNumberId
      ? { state: "connected", account: this.#opts.phoneNumberId }
      : { state: "disconnected", error: "no access token or phone number id" };
  }

  start(events: ProviderEvents): void {
    this.#events = events;
  }

  stop(): void {
    this.#events = null;
  }

  async send(msg: NotificationMessage): Promise<SendResult> {
    const token = this.#token();
    if (!token) throw new Error("WhatsApp Cloud API: no access token");
    const { baseURL = "https://graph.facebook.com", version = "v26.0", phoneNumberId } = this.#opts;
    // Meta may quote the token back ("Malformed access token ..."), and the error goes to the send log.
    const clean = (text: string) => text.replaceAll(token, "***").slice(0, 500);
    let status: number;
    let answer: GraphAnswer | undefined;
    try {
      const res = await tracedFetch(`${baseURL}/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(toCloudMessage(msg, this.#opts.language ?? "en_US")),
        signal: AbortSignal.timeout(this.#opts.timeoutMs ?? 15_000),
      }, this.#opts.fetch);
      status = res.status;
      answer = parse(await res.text());
    } catch (err) {
      const text = clean(reasonOf(err));
      // Only a connection that never opened proves that Meta did not get it.
      if (text.includes("client error (Connect)")) throw new Error(`WhatsApp Cloud API: ${text}`);
      throw new SendOutcomeUnknown(`WhatsApp Cloud API: ${text}`);
    }
    if (answer?.error) {
      const { code, message, error_data } = answer.error;
      const text = [message, error_data?.details].filter(Boolean).join(": ");
      throw new Error(clean(`WhatsApp Cloud API: ${status} (${code ?? "no code"}) ${text}`));
    }
    const externalId = answer?.messages?.[0]?.id;
    if (status < 300 && externalId) return { externalId };
    // A gateway's own page, or a 200 that names no message: Meta may have taken it before that.
    if (status < 300 || status >= 500) throw new SendOutcomeUnknown(`WhatsApp Cloud API: ${status} with no answer`);
    throw new Error(`WhatsApp Cloud API: ${status}`);
  }

  /** The receipts webhook: Meta's subscription check and the signed status updates. A no-op without `webhook`. */
  mount(app: Hono<AppEnv>): void {
    const hook = this.#opts.webhook;
    if (!hook?.appSecret || !hook.verifyToken) return;
    const path = "/api/notifications/whatsapp/meta/webhook";
    app.get(path, (c) => {
      const ok = c.req.query("hub.mode") === "subscribe" && c.req.query("hub.verify_token") === hook.verifyToken;
      return ok ? c.text(c.req.query("hub.challenge") ?? "") : c.body(null, 403);
    });
    app.post(path, async (c) => {
      const raw = new Uint8Array(await c.req.arrayBuffer());
      if (!(await signedBy(hook.appSecret, c.req.header("x-hub-signature-256"), raw))) return c.body(null, 401);
      for (const s of statusesOf(parse(new TextDecoder().decode(raw)))) {
        await this.#events?.receipt(this.id, s.id, s.status);
      }
      return c.body(null, 200);
    });
  }
}

/** The body of POST /<phone number id>/messages. */
export function toCloudMessage(msg: NotificationMessage, language: string): Record<string, unknown> {
  if (msg.media) throw new Error("WhatsApp Cloud API: media is not supported by this provider");
  const to = msg.to.replace(/@.*$/, "").replace(/\D/g, "");
  if (!to || /@(g\.us|lid)$/.test(msg.to)) throw new Error("WhatsApp Cloud API: the address must be a phone number");
  const base = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    ...(msg.reply ? { context: { message_id: msg.reply.id } } : {}),
  };
  if (msg.template) return { ...base, type: "template", template: toTemplate(msg.template, language) };
  if (!msg.text) throw new Error("WhatsApp Cloud API: the message needs text or a template");
  return { ...base, type: "text", text: { body: msg.text, preview_url: false } };
}

function toTemplate(t: MessageTemplate, language: string): Record<string, unknown> {
  const text = (v: string) => ({ type: "text", text: v });
  const body = t.body ?? (t.code ? [t.code] : []);
  const components = [
    ...(body.length ? [{ type: "body", parameters: body.map(text) }] : []),
    // Authentication templates: the copy code button is a url button that takes the code again.
    ...(t.code ? [{ type: "button", sub_type: "url", index: "0", parameters: [text(t.code)] }] : []),
  ];
  return { name: t.name, language: { code: t.language ?? language }, ...(components.length ? { components } : {}) };
}

function parse<T = GraphAnswer>(text: string): T | undefined {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Deno's fetch says "fetch failed" and keeps the reason in the cause. */
function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? err.cause.message : err.message;
}

async function signedBy(
  secret: string,
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const hex = header?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!hex) return false;
  const alg = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), alg, false, ["verify"]);
  return await crypto.subtle.verify("HMAC", key, decodeHex(hex), body);
}

const RECEIPTS: Record<string, ReceiptStatus> = { delivered: "delivered", read: "read", failed: "failed" };

/** entry[].changes[].value.statuses[] of a webhook body, those the log tracks. */
function statusesOf(body: unknown): { id: string; status: ReceiptStatus }[] {
  const list = (v: unknown, k: string): Record<string, unknown>[] => {
    const x = (v as Record<string, unknown> | undefined)?.[k];
    return Array.isArray(x) ? x.filter((i) => i && typeof i === "object") : [];
  };
  return list(body, "entry").flatMap((e) => list(e, "changes")).flatMap((c) => list(c.value, "statuses"))
    .flatMap(({ id, status }) =>
      typeof id === "string" && Object.hasOwn(RECEIPTS, String(status))
        ? [{ id, status: RECEIPTS[String(status)] }]
        : []
    );
}
