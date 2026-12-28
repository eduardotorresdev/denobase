import { decodeBase64 } from "@std/encoding/base64";
import { encodeBase64Url } from "@std/encoding/base64url";
import { badRequest } from "../../core/errors.ts";
import type { AuthUser } from "../../core/types.ts";
import type { Store } from "../../store/mod.ts";
import { tracedFetch } from "../../telemetry/instrument/fetch.ts";
import type { DeviceInput, NotificationMessage, Provider, ProviderStatus, SendResult } from "../types.ts";
import { devicesOf } from "./devices.ts";

export const FCM = "fcm";

/** The parts used of a Google service account key file. */
export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface FcmOptions {
  /** The service account's key; it stays in this process, never in a collection. */
  serviceAccount: ServiceAccount;
  timeoutMs?: number;
  id?: string;
  /** Other hosts (tests). */
  baseURL?: string;
  tokenURL?: string;
  fetch?: typeof fetch;
}

interface FcmAnswer {
  name?: string;
  error?: { status?: string; message?: string; details?: { errorCode?: string }[] };
}

/**
 * Push to Android and iOS apps through Firebase (HTTP v1), which hands Apple's to APNs. A client registers
 * `{ provider: "fcm", token }`, again whenever Firebase renews its token.
 */
export class FcmProvider implements Provider {
  readonly id: string;
  readonly channels = ["push"] as const;
  readonly #opts: FcmOptions;
  readonly #devices: ReturnType<typeof devicesOf>;
  /** Shared by the sends of its hour, the one that asks for it included. */
  #access: { token: Promise<string>; until: number } | null = null;

  constructor(store: Store, opts: FcmOptions) {
    const { project_id, client_email, private_key } = opts.serviceAccount;
    if (!project_id || !client_email || !private_key) throw new Error("fcm: incomplete service account");
    this.#opts = opts;
    this.id = opts.id ?? FCM;
    this.#devices = devicesOf(store, this.id);
  }

  status(): ProviderStatus {
    return { state: "connected", account: this.#opts.serviceAccount.project_id };
  }

  addresses(user: AuthUser): Promise<string[]> {
    return this.#devices.of(user);
  }

  device({ token }: Record<string, unknown>): DeviceInput {
    if (typeof token !== "string" || !token || token.length > 4096) throw badRequest("Invalid device token.");
    return { token };
  }

  async send(msg: NotificationMessage): Promise<SendResult> {
    const device = await this.#devices.get(msg.to);
    if (!device) return { gone: true };
    const { baseURL = "https://fcm.googleapis.com", serviceAccount } = this.#opts;
    const { status, answer } = await this.#post<FcmAnswer>(
      `${baseURL}/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`,
      { Authorization: `Bearer ${await this.#token()}`, "Content-Type": "application/json" },
      JSON.stringify({ message: toFcmMessage(msg, device.token) }),
    );
    if (status === 200) return { externalId: answer?.name };
    if (answer?.error?.details?.some((d) => d.errorCode === "UNREGISTERED")) {
      await this.#devices.drop(device);
      return { gone: true };
    }
    // Revoked before its time: the next try asks for another.
    if (status === 401) this.#access = null;
    const why = [answer?.error?.status, answer?.error?.message].filter(Boolean).join(" ");
    throw new Error(`fcm: ${status} ${why.replaceAll(device.token, "***").slice(0, 300)}`);
  }

  async #post<T>(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; answer?: T }> {
    const signal = AbortSignal.timeout(this.#opts.timeoutMs ?? 10_000);
    const res = await tracedFetch(url, { method: "POST", headers, body, signal }, this.#opts.fetch);
    const text = await res.text();
    try {
      return { status: res.status, answer: JSON.parse(text) };
    } catch {
      return { status: res.status };
    }
  }

  #token(): Promise<string> {
    if (this.#access && this.#access.until > Date.now()) return this.#access.token;
    const access = { token: this.#newToken(), until: Date.now() + 50 * 60_000 };
    this.#access = access;
    access.token.catch(() => {
      if (this.#access === access) this.#access = null;
    });
    return access.token;
  }

  /** Google's OAuth for service accounts: a JWT signed with the key buys an access token for an hour. */
  async #newToken(): Promise<string> {
    const { tokenURL = "https://oauth2.googleapis.com/token", serviceAccount } = this.#opts;
    const { status, answer } = await this.#post<{ access_token?: string }>(
      tokenURL,
      { "Content-Type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: await assertion(serviceAccount, tokenURL),
      }).toString(),
    );
    if (!answer?.access_token) throw new Error(`fcm: Google refused the service account (${status})`);
    return answer.access_token;
  }
}

async function assertion({ client_email, private_key }: ServiceAccount, aud: string): Promise<string> {
  const part = (v: unknown) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(v)));
  const now = Math.floor(Date.now() / 1000);
  const scope = "https://www.googleapis.com/auth/firebase.messaging";
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${
    part({ iss: client_email, scope, aud, iat: now, exp: now + 3600 })
  }`;
  const der = decodeBase64(private_key.replace(/-----[^-]+-----|\s/g, ""));
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", der, alg, false, ["sign"]);
  return `${unsigned}.${encodeBase64Url(await crypto.subtle.sign(alg, key, new TextEncoder().encode(unsigned)))}`;
}

/** The `message` of messages:send. A repeated one replaces the first on the device (tag, apns-collapse-id). */
export function toFcmMessage(msg: NotificationMessage, token: string): Record<string, unknown> {
  // Data values must be strings; the app reads the url from here on a tap.
  const data = { ...(msg.url ? { url: msg.url } : {}), ...(msg.tag ? { tag: msg.tag } : {}) };
  return {
    token,
    notification: { title: msg.subject ?? "", body: msg.text ?? "" },
    data,
    ...(msg.tag
      ? { android: { notification: { tag: msg.tag } }, apns: { headers: { "apns-collapse-id": msg.tag.slice(0, 64) } } }
      : {}),
  };
}
