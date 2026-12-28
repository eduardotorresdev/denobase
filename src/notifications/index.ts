import type { App } from "../app.ts";
import type { CollectionConfig } from "../core/types.ts";
import type { Store } from "../store/mod.ts";
import { notificationCollections } from "./collections.ts";
import { type NotificationAuthorize, notificationRoutes } from "./http.ts";
import { Notifications, type NotificationsOptions } from "./registry.ts";
import type { Provider } from "./types.ts";
import { WhatsAppWebProvider } from "./whatsapp/provider.ts";
import { MetaWhatsAppProvider } from "./whatsapp/meta.ts";
import { EmailProvider } from "./email/provider.ts";
import { type LoginCodeMessage, loginCodeSender } from "./login_code.ts";
import type { RouteMessage, RouteResult } from "./route.ts";
import { setCodeSender } from "../auth/otp.ts";
import { defineDelivery, deliver, type Delivery } from "./people/deliver.ts";
import { peopleRoutes } from "./people/http.ts";
import { type PeopleOptions, setupPeople } from "./people/state.ts";
import { service, type ServiceHandle } from "../services/handle.ts";
import type { NotificationMessage } from "./types.ts";
import type { NotificationRecord } from "./registry.ts";

export * from "./types.ts";
export * from "./collections.ts";
export { type NotificationRecord, Notifications, type NotificationsOptions } from "./registry.ts";
export type { RouteMessage, RouteResult, Routes, RouteSpec, RouteTry } from "./route.ts";
export { LOGIN_ROUTE, type LoginCode, type LoginCodeMessage } from "./login_code.ts";
export { type MetaWhatsAppOptions, MetaWhatsAppProvider, WHATSAPP_META } from "./whatsapp/meta.ts";
export {
  defineNotification,
  type NotificationContent,
  type NotificationDefinition,
  type NotificationInput,
  type PersonChannel,
} from "./people/define.ts";
export { notify, type NotifyOptions, type Person } from "./people/notify.ts";
export type { Delivery } from "./people/deliver.ts";
export type { PeopleOptions } from "./people/state.ts";
export { peopleCollections, personKey } from "./people/schema.ts";
export { generateVapidKeys, type VapidKeys } from "./push/encrypt.ts";
export { WEB_PUSH, type WebPushOptions, WebPushProvider } from "./push/webpush.ts";
export { FCM, type FcmOptions, FcmProvider, type ServiceAccount } from "./push/fcm.ts";
export { type NotificationAction, type NotificationAuthorize, notificationRoutes } from "./http.ts";
export {
  mergeContacts,
  quotedOf,
  receiptOf,
  toContent,
  toJid,
  toReply,
  WHATSAPP_WEB,
  type WhatsAppContact,
  type WhatsAppGroup,
  type WhatsAppMe,
  type WhatsAppReply,
  type WhatsAppWebOptions,
  WhatsAppWebProvider,
} from "./whatsapp/provider.ts";
export { type StoreAuthState, useStoreAuthState } from "./whatsapp/auth_state.ts";
export { EMAIL, EmailProvider } from "./email/provider.ts";

/** Native collections of the module; the consumer registers them (registerCollections) before migrate create. */
export const collections: CollectionConfig[] = notificationCollections;

export interface RegisterNotificationsOptions extends NotificationsOptions {
  /** Providers built over the app's store; default is WhatsApp Web alone. */
  providers?: (store: Store) => Provider[];
  /** Also registers an EmailProvider (id `email`) over app.mailer, so e-mails go through the same send log. */
  email?: boolean;
  /** Who may call /api/notifications/*; default superusers only. */
  authorize?: NotificationAuthorize;
  /**
   * What a login code sent to a phone says (`auth.otp.phoneField`, by the route `login`); each key replaces the
   * default's. Meta's provider sends `template`, by default the authentication template "login_code".
   */
  loginCode?: LoginCodeMessage;
  /**
   * Opt-in: notify(), its inbox, preferences and devices. Needs `peopleCollections` registered, and register() called
   * in the setup module (defineSetup), so that the processes that run jobs know the deliveries.
   */
  people?: PeopleOptions;
}

/**
 * The serve's notifications as a long service: a job in a worker sends through it (`notificationsService.send(msg)`),
 * the serve's providers (a WhatsApp session) deliver. On the serve itself the call is direct.
 */
export type NotificationsMethods = {
  send(input: NotificationMessage, opts?: { maxAttempts?: number }): Promise<NotificationRecord>;
  retry(id: string): Promise<NotificationRecord>;
  route(purpose: string, message: RouteMessage): Promise<RouteResult>;
  /** The sends of one notify() job; answers how many failed. */
  deliver(delivery: Delivery): Promise<{ failed: number }>;
};

/** A delivery is 50 people at most, each channel a request or two of up to 15 s, five at a time. */
const DELIVER_DEADLINE_MS = 10 * 60_000;

export const notificationsService: ServiceHandle<NotificationsMethods> = service<NotificationsMethods>(
  "notifications",
);

/**
 * Plugs notifications into an app (call it in beforeServe, or in the setup): on the serve, providers registered and
 * started when enabled, REST routes mounted, the `notifications` service provided, every provider stopped on
 * app.terminate(). In an executor, worker or mcp nothing starts (one WhatsApp session, on the serve): the returned
 * registry's send, retry and route go to the serve, and routes() does nothing (the serve's are used).
 */
export async function register(app: App, opts: RegisterNotificationsOptions = {}): Promise<Notifications> {
  const people = opts.people && setupPeople(app, opts.people);
  if (app.role === "executor" || app.role === "worker" || app.role === "mcp") {
    const remote = notificationsService.on(app);
    if (people) {
      const patient = notificationsService.with({ deadlineMs: DELIVER_DEADLINE_MS }).on(app);
      defineDelivery(app, (d) => patient.deliver(d));
    }
    return new Proxy({} as Notifications, {
      get: (_t, p) => {
        if (p === "send") return (m: NotificationMessage, o?: { maxAttempts?: number }) => remote.send(m, o);
        if (p === "retry") return (id: string) => remote.retry(id);
        if (p === "route") return (purpose: string, m: RouteMessage) => remote.route(purpose, m);
        if (p === "routes") return () => {};
        if (p === "then") return undefined;
        return () => {
          throw new Error(`notifications.${String(p)} runs on the serve only (here: ${app.role})`);
        };
      },
    });
  }
  const n = new Notifications(app.store, opts);
  app.onTerminate(() => n.stop());
  if (people) {
    // Direct: the inline runs of a db in memory; on a file the executors run it.
    defineDelivery(app, (d) => deliver(app, n, d));
    peopleRoutes(app, n, people);
  }
  notificationRoutes(app.http, app.store, n, opts.authorize);
  const providers = opts.providers?.(app.store) ?? [new WhatsAppWebProvider(app.store)];
  for (const p of providers) {
    await n.register(p);
    if (p instanceof MetaWhatsAppProvider) p.mount(app.http);
  }
  if (opts.email) await n.register(new EmailProvider(() => app.mailer));
  // Not a singleton: every serve can deliver (the providers' own session state decides who connects).
  const serves: NotificationsMethods = {
    send: (m, o) => n.send(m, o),
    retry: (id) => n.retry(id),
    route: (purpose, m) => n.route(purpose, m),
    deliver: (d) => deliver(app, n, d),
  };
  setCodeSender(app.db, loginCodeSender(n, opts.loginCode), { replace: false });
  await notificationsService.provide(app, serves, { singleton: false });
  return n;
}
