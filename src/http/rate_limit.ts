import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { CollectionConfig } from "../core/types.ts";
import { tooManyRequests } from "../core/errors.ts";
import { RateLimiter } from "../oauth/ratelimit.ts";
import { findRateLimitRule, ipMatcher } from "../settings/rate_limits.ts";
import { findCollection } from "./guards.ts";
import { realIp } from "./logs.ts";

/** PB's tags per auth route (apis/record_auth.go); a rule names them "users:authWithPassword" or "*:auth". */
const AUTH_TAGS: Record<string, readonly string[]> = {
  "GET auth-methods": ["listAuthMethods"],
  "POST auth-refresh": ["authRefresh"],
  "POST auth-with-password": ["authWithPassword", "auth"],
  "POST auth-with-oauth2": ["authWithOAuth2", "auth"],
  "POST request-otp": ["requestOTP"],
  "POST auth-with-otp": ["authWithOTP", "auth"],
  "POST request-password-reset": ["requestPasswordReset"],
  "POST confirm-password-reset": ["confirmPasswordReset"],
  "POST request-verification": ["requestVerification"],
  "POST confirm-verification": ["confirmVerification"],
  "POST request-email-change": ["requestEmailChange"],
  "POST confirm-email-change": ["confirmEmailChange"],
  // Denobase only (src/http/guests.ts).
  "POST auth-as-guest": ["authAsGuest", "auth"],
  "POST upgrade-guest": ["upgradeGuest"],
};
/** PUT, PATCH and DELETE on the collection are Denobase only: an upsert is whichever of the two has a rule. */
const LIST_TAGS: Record<string, readonly string[]> = {
  GET: ["list"],
  POST: ["create"],
  PUT: ["create", "update"],
  PATCH: ["update"],
  DELETE: ["delete"],
};
const RECORD_TAGS: Record<string, string> = { GET: "view", PATCH: "update", DELETE: "delete" };

/** The collection a path names and what the request does to it; null when only the general labels apply. */
function actionOf(method: string, path: string): { collection: string; route: string; tags: readonly string[] } | null {
  const m = /^\/api\/(collections|files)\/([^/]+)\/(.+)$/.exec(path);
  if (!m) return null;
  const verb = method === "HEAD" ? "GET" : method;
  const rest = m[3];
  const of = (route: string, tags: readonly (string | undefined)[]) =>
    tags[0] ? { collection: decoded(m[2]), route: `${verb} ${route}`, tags: tags as string[] } : null;
  if (m[1] === "files") return of("file", [verb === "GET" && /^[^/]+\/[^/]+$/.test(rest) ? "file" : undefined]);
  if (rest === "records") return of("records", LIST_TAGS[verb] ?? []);
  // Denobase only: totals read the rows a list reads.
  if (rest === "aggregate") return of("aggregate", [verb === "GET" ? "list" : undefined]);
  if (/^records\/[^/]+$/.test(rest)) return of("records/:id", [RECORD_TAGS[verb]]);
  return of(rest, AUTH_TAGS[`${verb} ${rest}`] ?? []);
}

/** As the router decodes a path parameter: an escaped name must not slip past the rules of its collection. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * settings.rateLimits, PB apis/middlewares_rate_limit.go: one rule per request, picked by its labels and by whether it
 * is signed in; the counters are per route and IP. Superusers and excluded IPs are never limited. The IP is the
 * connection's unless settings.trustedProxy names the header the proxy sets: behind one, everyone is a single IP
 * without it. Counters live in this process, as in PB.
 */
export class RateLimits {
  readonly #ctx: Ctx;
  #limiter = new RateLimiter();
  #excluded?: (ip: string) => boolean;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
    // PB starts over whenever the settings are saved.
    ctx.onSettingsChange.push(() => {
      this.#limiter = new RateLimiter();
      this.#excluded = undefined;
    });
  }

  readonly middleware: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (this.#ctx.settings.rateLimits.enabled) {
      const { method, path } = c.req;
      const action = actionOf(method, path);
      if (!action) this.#check(c, [`${method} ${path}`, path]);
      else {
        const col = findCollection(this.#ctx, action.collection);
        // PB answers an unknown collection, or a write to a view, before it counts anything.
        const write = !/^(list|view|file)$/.test(action.tags[0]);
        if (col && !(col.view && write)) this.checkCollection(c, col, method, path, action.tags, action.route);
      }
    }
    await next();
  };

  /** PB checkCollectionRateLimit; a batch and a POST /api/query call it for each of their requests, which count apart
   * from the plain ones. */
  checkCollection(
    c: Context<AppEnv>,
    col: CollectionConfig,
    method: string,
    path: string,
    tags: readonly string[],
    route = "",
  ): void {
    const labels = [
      ...tags.map((t) => `${col.slug}:${t}`),
      ...tags.map((t) => `*:${t}`),
      `${method} ${path}`,
      path,
    ];
    this.#check(c, labels, `${col.slug} ${route} ${tags}`);
  }

  #check(c: Context<AppEnv>, labels: string[], bucket = ""): void {
    const cfg = this.#ctx.settings.rateLimits;
    const user = c.get("user");
    if (!cfg.enabled || user?.collection === "_superusers") return;
    const rule = findRateLimitRule(cfg.rules, labels, ["", user ? "@auth" : "@guest"]);
    if (!rule) return;
    const ip = realIp(c, this.#ctx);
    this.#excluded ??= ipMatcher(cfg.excludedIPs);
    // No IP to count by (a request made in process), as in PB.
    if (!ip || this.#excluded(ip)) return;
    // The cap is on what a forged header may store per key.
    const key = `${bucket}|${rule.label}|${rule.audience ?? ""}|${ip.slice(0, 64)}`;
    if (!this.#limiter.hit(key, rule.maxRequests, rule.duration * 1000)) throw tooManyRequests();
  }
}
