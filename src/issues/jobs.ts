import { AsyncLocalStorage } from "node:async_hooks";
import type { App } from "../app.ts";
import type { Queue } from "../queue/queue.ts";
import { service } from "../services/handle.ts";
import type { NotificationMessage } from "../notifications/types.ts";
import { ALERT_JOB, DIGEST_JOB, type DueIssue, type IssueAlert, type IssueEvent } from "./mod.ts";

/** How long after an issue the alert goes out: what one failure breaks at once comes in one message. */
const GATHER_MS = 10_000;
/** The least time between two alerts: in a flood of different issues, the rest wait for the next one. */
export const GAP_MS: number = 5 * 60_000;
/** Issues spelled out in one message; the others are a count. */
const MAX_LISTED = 10;

/** The part of the `notifications` service used here, by name: importing its module would load every provider. */
type Outbox = {
  send(m: NotificationMessage, o?: { maxAttempts?: number }): Promise<{ status: string; error: string }>;
  route(purpose: string, m: Omit<NotificationMessage, "provider">): Promise<{ outcome: string }>;
};
const outbox = service<Outbox>("notifications");

type Message = Pick<IssueAlert, "provider" | "route"> & { to: string; subject: string; text: string };

/** Asks for the digest job: once however many ask, and never closer than GAP_MS to the last alert. */
export function askDigest(queue: Queue, now: number, lastAlert: number): Promise<unknown> {
  const runAt = Math.max(now + GATHER_MS, lastAlert + GAP_MS);
  return queue.enqueue(DIGEST_JOB, {}, { runAt, dedupe: DIGEST_JOB });
}

/**
 * Two jobs: the digest turns every issue due into one message per person, the alert sends one of them. The text is
 * fixed in the alert's payload, so its retry is the same send to the notifications, which never repeat one that went
 * out. An alert that cannot be sent fails after its tries and is over: the issues were already ticked off.
 */
export function issueJobs(queue: Queue): void {
  // On a db in memory an enqueue runs the queue right there: inside the digest, under the lease the digest is losing.
  const outside = AsyncLocalStorage.snapshot();
  queue.define(DIGEST_JOB, async ({ app, job }) => {
    const { issues } = app;
    const due = issues.due();
    if (!due.length) return;
    if (!issues.rules.length) {
      console.warn("issues: an alert is due and no rule is set in this process: call app.issues.alert in the setup");
      return;
    }
    for (const [n, rule] of issues.rules.entries()) {
      const mine = due.filter((i) => i.events.some((e) => !rule.on || rule.on.includes(e)));
      if (!mine.length) continue;
      const message = compose(app, mine, rule.on);
      for (const to of [rule.to].flat()) {
        const payload: Message = { provider: rule.provider, route: rule.route, to, ...message };
        await outside(() => queue.enqueue(ALERT_JOB, payload, { dedupe: `${ALERT_JOB}:${job.id}:${n}:${to}` }));
      }
    }
    issues.alerted(due);
  });
  queue.define<Message>(ALERT_JOB, async ({ app, payload }) => {
    const { provider, route, ...message } = payload;
    if (route) {
      const r = await outbox.on(app).route(route, message);
      // `unknown` may have arrived: sending it again could repeat it.
      if (r.outcome === "failed") throw new Error(`issue alert not sent: no provider of "${route}" took it`);
      return;
    }
    const r = await outbox.on(app).send({ provider: provider!, ...message }, { maxAttempts: 1 });
    if (r.status === "failed") throw new Error(`issue alert not sent: ${r.error}`);
  }, { sensitive: true, backoffMs: 60_000 });
}

const LABEL: Record<IssueEvent, string> = { new: "New", regressed: "Back after resolved", spike: "Spike" };

export function compose(app: App, issues: DueIssue[], on?: IssueEvent[]): { subject: string; text: string } {
  const { appName, appURL } = app.settings.meta;
  const lines = issues.slice(0, MAX_LISTED).map((i) => {
    const events = i.events.filter((e) => !on || on.includes(e)).map((e) => LABEL[e]).join(", ");
    const times = `${i.count} ${i.count === 1 ? "time" : "times"}`;
    return `${events}: ${i.type}: ${i.message.slice(0, 200)}\n${[i.where, i.place, times].filter(Boolean).join(" · ")}`;
  });
  if (issues.length > MAX_LISTED) lines.push(`and ${issues.length - MAX_LISTED} more`);
  const subject = `${appName}: ${issues.length === 1 ? "1 issue" : `${issues.length} issues`}`;
  return { subject, text: [subject, ...lines, `${appURL.replace(/\/+$/, "")}/_/#/issues`].join("\n\n") };
}
