import type { CodeSender } from "../auth/otp.ts";
import { renderTemplate, TEMPLATES } from "../auth/templates.ts";
import type { Settings } from "../settings/mod.ts";
import type { Notifications } from "./registry.ts";
import { type RouteMessage, routeReasons } from "./route.ts";

/** The purpose a login code to a phone is routed by. */
export const LOGIN_ROUTE = "login";

/** What a consumer's message for a login code is made from. */
export interface LoginCode {
  code: string;
  /** The auth collection. */
  collection: string;
  meta: Settings["meta"];
}

export type LoginCodeMessage = (c: LoginCode) => Partial<Omit<RouteMessage, "to" | "secrets">>;

/**
 * Sends the code of request-otp by the `login` route: to the phone by WhatsApp, to the account's e-mail when the
 * route falls back to it. The code is a secret of the message, so the send log never holds it.
 */
export function loginCodeSender(n: Notifications, custom?: LoginCodeMessage): CodeSender {
  return async ({ collection, phone, email, code, otpId, meta }) => {
    const r = await n.route(LOGIN_ROUTE, {
      text: `${code} is your ${meta.appName} code.`,
      ...renderTemplate(TEMPLATES.otp, meta, { "{OTP_ID}": otpId, "{OTP}": code }),
      template: { name: "login_code", code },
      ...custom?.({ code, collection, meta }),
      to: { whatsapp: phone, ...(email ? { email } : {}) },
      secrets: [code],
    });
    if (r.outcome === "failed") throw new Error(routeReasons(r));
    if (r.outcome === "unknown") return { sentTo: "", unknown: routeReasons(r) };
    return { sentTo: r.channel === "email" ? email : phone };
  };
}
