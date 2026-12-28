import { decodeBase64Url } from "@std/encoding/base64url";
import { badRequest } from "../../core/errors.ts";
import type { AuthUser } from "../../core/types.ts";
import { assertPublicUrl, SsrfError } from "../../oauth/ssrf.ts";
import type { Store } from "../../store/mod.ts";
import type { DeviceInput, NotificationMessage, Provider, ProviderStatus, SendResult } from "../types.ts";
import { devicesOf } from "./devices.ts";
import { encryptPush, type PushKeys, toJwk, vapidHeader, type VapidKeys } from "./encrypt.ts";

export const WEB_PUSH = "webpush";

export interface WebPushOptions {
  /** From generateVapidKeys(), kept forever: browsers are subscribed to the public one. */
  vapid: VapidKeys & {
    /** How a push service reaches whoever runs this: "mailto:..." or an https URL. */
    subject: string;
  };
  /** How long the push service keeps a message for a browser that is off, in seconds; default a day. */
  ttl?: number;
  timeoutMs?: number;
  id?: string;
  fetch?: typeof fetch;
  /** DNS lookup of the endpoint check (tests). */
  resolve?: (host: string) => Promise<string[]>;
}

/** What a push service takes in one message is 4096 bytes, encryption included. */
const MAX_PAYLOAD = 3900;

/**
 * Push to browsers (RFC 8030). A client registers `{ provider: "webpush", ...subscription.toJSON() }`; its service
 * worker gets `{ title, body, url, tag }` as JSON and shows it. The endpoint comes from the browser, so it is checked
 * as any URL of a stranger, both when it is registered and before each send.
 */
export class WebPushProvider implements Provider {
  readonly id: string;
  readonly channels = ["push"] as const;
  readonly #opts: WebPushOptions;
  readonly #devices: ReturnType<typeof devicesOf>;

  constructor(store: Store, opts: WebPushOptions) {
    toJwk(opts.vapid); // a bad key fails the boot, not the first push
    this.#opts = opts;
    this.id = opts.id ?? WEB_PUSH;
    this.#devices = devicesOf(store, this.id);
  }

  status(): ProviderStatus {
    return { state: "connected" };
  }

  clientConfig(): Record<string, unknown> {
    return { publicKey: this.#opts.vapid.publicKey };
  }

  addresses(user: AuthUser): Promise<string[]> {
    return this.#devices.of(user);
  }

  async device(body: Record<string, unknown>): Promise<DeviceInput> {
    const { endpoint, keys } = body as { endpoint?: unknown; keys?: Partial<PushKeys> };
    if (typeof endpoint !== "string" || endpoint.length > 4096) throw badRequest("Invalid push endpoint.");
    if (bytes(keys?.p256dh) !== 65 || bytes(keys?.auth) !== 16) throw badRequest("Invalid push keys.");
    try {
      await assertPublicUrl(endpoint, this.#opts.resolve);
    } catch (e) {
      if (e instanceof SsrfError) throw badRequest("Invalid push endpoint.");
      throw e;
    }
    return { token: endpoint, keys: { p256dh: keys!.p256dh!, auth: keys!.auth! } };
  }

  async send(msg: NotificationMessage): Promise<SendResult> {
    const device = await this.#devices.get(msg.to);
    if (!device) return { gone: true };
    const { vapid, ttl = 86_400, timeoutMs = 10_000 } = this.#opts;
    await assertPublicUrl(device.token, this.#opts.resolve);
    const body = await encryptPush(payloadOf(msg), device.keys as PushKeys);
    // Not traced nor quoted in an error: the endpoint is the address, and spans and the log would keep it.
    const res = await (this.#opts.fetch ?? fetch)(device.token, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: await vapidHeader(device.token, vapid, vapid.subject),
        TTL: String(ttl),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => {
      throw new Error(`web push: ${e instanceof Error && e.name === "TimeoutError" ? "timed out" : "no connection"}`);
    });
    await res.body?.cancel();
    if (res.status === 404 || res.status === 410) {
      await this.#devices.drop(device);
      return { gone: true };
    }
    if (!res.ok) throw new Error(`web push: ${res.status}`);
    return {};
  }
}

/** Length of a base64url value; -1 when it is not one. */
function bytes(v: unknown): number {
  try {
    return typeof v === "string" ? decodeBase64Url(v).length : -1;
  } catch {
    return -1;
  }
}

/** What the service worker reads, its body shortened until it fits. */
export function payloadOf(msg: NotificationMessage): Uint8Array<ArrayBuffer> {
  let body = [...(msg.text ?? "")];
  for (;;) {
    const data = { title: msg.subject ?? "", body: body.join(""), url: msg.url, tag: msg.tag };
    const out = new TextEncoder().encode(JSON.stringify(data));
    if (out.length <= MAX_PAYLOAD) return out;
    if (!body.length) throw new Error("web push: the title and url alone are too long");
    body = body.slice(0, Math.floor(body.length / 2));
  }
}
