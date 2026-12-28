import type { App } from "../../app.ts";
import type { AuthUser } from "../../core/types.ts";
import { escapeHtml } from "../email/provider.ts";
import type { Notifications } from "../registry.ts";
import { GONE, isUnknown, type RouteSpec } from "../route.ts";
import type { Channel } from "../types.ts";
import type { NotificationContent } from "./define.ts";
import { personKey } from "./schema.ts";
import { addressOf, loadUsers, type People, peopleOf } from "./state.ts";

export const DELIVER_JOB = "__denobaseNotify__";

/** The payload of a delivery job: one message to up to 50 people, outside the app. */
export interface Delivery {
  event: string;
  content: NotificationContent;
  people: { collection: string; id: string; channels: Channel[] }[];
}

/** Sends in flight at once in one job: what may be sent twice when the serve dies in the middle. */
const AT_ONCE = 5;

/**
 * Defines the job that sends outside the app. The sends themselves run on the serve, where the providers are:
 * `remote` is how a job elsewhere reaches it. What failed is tried again by the job; what was sent is in the send log
 * under its key, so a retry passes over it.
 */
export function defineDelivery(app: App, send: (d: Delivery) => Promise<{ failed: number }>): void {
  // Eight tries are about twenty minutes: a restarting serve, a WhatsApp reconnecting.
  app.queue.define<Delivery>(DELIVER_JOB, async (ctx) => {
    const { failed } = await send(ctx.payload);
    if (failed) throw new Error(`${failed} message(s) not delivered; see the send log`);
  }, { maxAttempts: 8, sensitive: true });
}

/** Sends one job's messages, here; answers how many are worth another try. */
export async function deliver(app: App, n: Notifications, d: Delivery): Promise<{ failed: number }> {
  const people = peopleOf(app.db);
  const channels = new Map(d.people.map((p) => [personKey(p), p.channels]));
  const todo = loadUsers(app.store, d.people).flatMap((user) =>
    channels.get(personKey(user))!.map((channel) => ({ user, channel }))
  );
  let failed = 0;
  const worker = async () => {
    for (let t = todo.shift(); t; t = todo.shift()) {
      const send = t.channel === "push" ? push : direct;
      // One person's failure (a provider that throws, a busy db) must not leave the others untold.
      const ok = await send(people, n, d, t.user, t.channel as never).catch((err) => {
        console.error("notifications: delivery failed:", err);
        return false;
      });
      if (!ok) failed++;
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return { failed };
}

function specOf(people: People, n: Notifications, channel: Channel): RouteSpec {
  const chosen = people.opts.channels?.[channel];
  if (chosen) return "providers" in chosen ? chosen : { providers: chosen };
  return { providers: n.list().filter((p) => p.channels.includes(channel)).map((p) => p.id) };
}

/** Skipped for now, not for good: the provider is on and should come back. */
const away = (state: string | undefined) =>
  ["disconnected", "connecting", "pairing", "logged_out"].includes(state ?? "");

/** E-mail or WhatsApp: the channel's providers in order, one address. True when there is nothing more to try. */
async function direct(
  people: People,
  n: Notifications,
  d: Delivery,
  user: AuthUser,
  channel: "email" | "whatsapp",
): Promise<boolean> {
  const address = addressOf(people, user, channel);
  if (!address) return true;
  const { title, body, email, whatsapp } = d.content;
  const url = absolute(people.app, d.content.url);
  const message = channel === "email"
    ? { subject: email?.subject ?? title, html: email?.html ?? toHtml(title, body, url), replyTo: email?.replyTo }
    : {
      text: whatsapp?.text ?? [`*${title}*`, body, url].filter(Boolean).join("\n"),
      template: whatsapp?.template,
    };
  const r = await n.routeBy(
    specOf(people, n, channel),
    { ...message, to: { [channel]: address } },
    keyOf(d, user, channel),
  );
  // An unknown outcome is final: the message may be there already.
  return r.outcome !== "failed" ||
    !r.tried.some((t) => t.outcome === "failed" || (t.outcome === "skipped" && away(t.reason)));
}

/** Push: every device of the person, by the provider each belongs to. */
async function push(people: People, n: Notifications, d: Delivery, user: AuthUser): Promise<boolean> {
  const { title, body } = d.content;
  let ok = true;
  for (const id of specOf(people, n, "push").providers) {
    const provider = n.find(id);
    if (!provider?.addresses || !(await n.isEnabled(id))) continue;
    if (provider.status().state !== "connected") {
      ok = false;
      continue;
    }
    for (const to of await provider.addresses(user)) {
      const row = await n.sendAs({
        provider: id,
        to,
        subject: title,
        text: body || title,
        url: absolute(people.app, d.content.url),
        tag: d.event,
      }, { maxAttempts: 1, idem: `${keyOf(d, user, "push")}:${to}` });
      if (row.status === "failed" && row.error !== GONE && !isUnknown(row)) ok = false;
    }
  }
  return ok;
}

const keyOf = (d: Delivery, user: AuthUser, channel: Channel) => `${d.event}:${personKey(user)}:${channel}`;

function absolute(app: App, url: string | undefined): string | undefined {
  if (!url) return undefined;
  return URL.canParse(url, app.settings.meta.appURL) ? new URL(url, app.settings.meta.appURL).href : url;
}

function toHtml(title: string, body: string, url: string | undefined): string {
  const text = escapeHtml(body).replaceAll("\n", "<br/>\n");
  const link = url ? `\n<p><a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a></p>` : "";
  return `<p><strong>${escapeHtml(title)}</strong></p>\n<p>${text}</p>${link}`;
}
