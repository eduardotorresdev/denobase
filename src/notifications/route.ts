import { ApiError } from "../core/errors.ts";
import type { NotificationRecord, SendOptions } from "./registry.ts";
import type { Channel, NotificationMessage, Provider } from "./types.ts";

/** The providers of a purpose, in order of preference. */
export interface RouteSpec {
  providers: readonly string[];
  /**
   * After a send whose outcome is unknown (no answer came back): `stop` (default) goes no further, as the message may
   * have arrived and another could be charged or repeat it; `next` prefers a possible second message to none.
   */
  onUnknown?: "stop" | "next";
}

/** Purpose -> its providers, or the whole spec: `{ login: ["whatsapp-meta", "email"] }`. */
export type Routes = Record<string, readonly string[] | RouteSpec>;

/** A message with no provider chosen yet: each one takes the parts it understands (text, subject and html, template). */
export interface RouteMessage extends Omit<NotificationMessage, "provider" | "to"> {
  /** One address, used by the channels it fits (an e-mail address only by e-mail), or one per channel. */
  to: string | Partial<Record<Channel, string>>;
}

/** What happened with one provider of the route. */
export interface RouteTry {
  provider: string;
  outcome: "sent" | "failed" | "unknown" | "skipped";
  reason?: string;
  /** Its row in the send log. */
  id?: string;
}

export interface RouteResult {
  /** `unknown`: no provider confirmed it, and at least one may have delivered it. */
  outcome: "sent" | "failed" | "unknown";
  /** The provider that sent it. */
  provider?: string;
  channel?: Channel;
  notification?: NotificationRecord;
  tried: RouteTry[];
}

/** Start of a row's error when nobody knows whether the message went out. */
export const UNKNOWN = "outcome unknown: ";

export const isUnknown = (row: Pick<NotificationRecord, "status" | "error">): boolean =>
  row.status === "failed" && row.error.startsWith(UNKNOWN);

/** A row's error when the address is gone. */
export const GONE = "the address no longer exists";

/** Jids have an "@" too. */
const JID = /@(s\.whatsapp\.net|c\.us|g\.us|lid)$/;

function addressFor(to: RouteMessage["to"], channel: Channel): string | undefined {
  if (typeof to !== "string") return to[channel] || undefined;
  const email = to.includes("@") && !JID.test(to);
  return (channel === "email") === email ? to : undefined;
}

export interface RouteDeps {
  provider(id: string): Provider | undefined;
  isEnabled(id: string): Promise<boolean>;
  send(msg: NotificationMessage, opts: SendOptions): Promise<NotificationRecord>;
  /** The row already sent under one of the keys. */
  sent(keys: string[]): Promise<NotificationRecord | undefined>;
}

/** Notifications.route: see there. `idem` is the caller's key; a repeated call never sends what an earlier one sent. */
export async function routeMessage(
  deps: RouteDeps,
  spec: RouteSpec,
  message: RouteMessage,
  idem: string,
): Promise<RouteResult> {
  const tried: RouteTry[] = [];
  // A key per provider: the log holds one row per key.
  const keyOf = (id: string) => (idem ? `${idem}:${id}` : "");
  const sent = (row: NotificationRecord): RouteResult => {
    tried.push({ provider: row.provider, outcome: "sent", id: row.id });
    return {
      outcome: "sent",
      provider: row.provider,
      channel: row.channel as Channel,
      notification: row,
      tried,
    };
  };
  const before = idem ? await deps.sent(spec.providers.map(keyOf)) : undefined;
  if (before) return sent(before);

  const { to, ...rest } = message;
  const stop = spec.onUnknown !== "next";
  for (const id of spec.providers) {
    const skip = (reason: string) => tried.push({ provider: id, outcome: "skipped", reason });
    const p = deps.provider(id);
    if (!p) {
      skip("not registered");
      continue;
    }
    if (!(await deps.isEnabled(id))) {
      skip("not enabled");
      continue;
    }
    const { state } = p.status();
    if (state !== "connected") {
      skip(state);
      continue;
    }
    const address = addressFor(to, p.channels[0]);
    if (!address) {
      skip("no address");
      continue;
    }
    let row: NotificationRecord;
    try {
      row = await deps.send({ ...rest, provider: id, to: address }, { maxAttempts: 1, idem: keyOf(id), once: true });
    } catch (err) {
      // The message does not fit this provider (an e-mail with no subject): nothing was sent or logged.
      if (!(err instanceof ApiError) || err.status !== 400) throw err;
      skip(err.message);
      continue;
    }
    if (row.status !== "failed") return sent(row);
    const unknown = isUnknown(row);
    tried.push({ provider: id, outcome: unknown ? "unknown" : "failed", reason: row.error, id: row.id });
    if (unknown && stop) break;
  }
  return { outcome: tried.some((t) => t.outcome === "unknown") ? "unknown" : "failed", tried };
}

/** A route's failure in one line, for a log. */
export const routeReasons = (r: RouteResult): string =>
  r.tried.map((t) => `${t.provider}: ${t.reason ?? t.outcome}`).join("; ") || "the route has no providers";
