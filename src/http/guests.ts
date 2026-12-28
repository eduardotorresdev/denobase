import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { CollectionConfig } from "../core/types.ts";
import { type FieldError, forbidden, notFound, tooManyRequests, unauthorized } from "../core/errors.ts";
import { tx } from "../core/db.ts";
import { MIN_PASSWORD } from "../engine/auth.ts";
import { guestsAllowed } from "../engine/fields.ts";
import { RateLimiter } from "../oauth/ratelimit.ts";
import { collectionToTable, createIndexSql, quoteIdent, tableName } from "../schema/mod.ts";
import { emailError, form, length } from "./auth_flows.ts";
import { findCollection } from "./guards.ts";
import { required, str, validate } from "./form.ts";
import { realIp } from "./logs.ts";
import { ownRecord } from "./routes.ts";

const BASE = "/api/collections/:c";
const HOUR_MS = 3_600_000;
const MAX_PER_HOUR = 60;

const notForGuests: FieldError = {
  code: "validation_guest_credentials",
  message: "A guest has no email or password; upgrade-guest sets them.",
};

/**
 * Guest accounts, opt-in per auth collection (`auth: { guest: true }`): a record without email or password, so with
 * nothing to log in with, only the token it was born with. Everything it writes stays its own after the upgrade,
 * which fills in the same record. Abandoned ones are the records with a blank email.
 */
export function guestRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const { s, db } = ctx;
  // Always on, whatever settings.rateLimits says: creating one asks for nothing, not even the cost of a password.
  const limiter = new RateLimiter();

  function guestCol(c: Context<AppEnv>): CollectionConfig {
    const col = findCollection(ctx, c.req.param("c") ?? "");
    if (!col?.auth) throw notFound("Missing or invalid auth collection context.");
    if (!guestsAllowed(col)) throw forbidden("The collection is not configured to allow guest accounts.");
    return col;
  }

  async function authResponse(c: Context<AppEnv>, col: CollectionConfig, id: string): Promise<Response> {
    const cred = s.credentials(db, col.slug, { id });
    if (!cred) throw notFound();
    return c.json({ token: await s.signAuthToken(col.slug, cred), record: await ownRecord(ctx, col, id, c) });
  }

  app.post(`${BASE}/auth-as-guest`, async (c) => {
    const col = guestCol(c);
    const { guest } = col.auth as { guest: true | { maxPerHour?: number } };
    const max = typeof guest === "object" ? guest.maxPerHour ?? MAX_PER_HOUR : MAX_PER_HOUR;
    if (!limiter.hit(`${col.slug}|${realIp(c, ctx).slice(0, 64)}`, max, HOUR_MS)) throw tooManyRequests();
    // Other fields may come along: a collection can require some.
    const data = await form(c);
    validate(
      Object.fromEntries(["email", "password", "passwordConfirm"].map((k) => [k, data[k] ? notForGuests : null])),
      "Failed to create record.",
    );
    await allowBlankEmails(db, col);
    const doc = await s.create({ collection: col.slug, req: s.makeReq(ctx.store, c.get("user")), data, guest: true });
    return await authResponse(c, col, doc.id);
  });

  app.post(`${BASE}/upgrade-guest`, async (c) => {
    const col = guestCol(c);
    const user = c.get("user");
    if (!user) throw unauthorized();
    if (user.collection !== col.slug) throw forbidden("The request requires valid record authorization token.");
    const b = await form(c);
    const [email, password, passwordConfirm] = [str(b.email), str(b.password), str(b.passwordConfirm)];
    validate({
      email: emailError(email),
      password: password ? length(password, MIN_PASSWORD, 255) : required,
      passwordConfirm: !passwordConfirm
        ? required
        : passwordConfirm !== password
        ? { code: "validation_values_mismatch", message: "Values don't match." }
        : null,
    });
    await s.update({
      collection: col.slug,
      req: s.makeReq(ctx.store, user),
      id: user.id,
      data: { email, password, passwordConfirm },
      guest: true,
    });
    // The password changed the tokenKey, so the guest's token is dead: this one takes its place.
    return await authResponse(c, col, user.id);
  });
}

/** Tables whose email index was already seen to take blanks. */
const ready = new WeakMap<DatabaseSync, Set<string>>();

/**
 * Tables created before guests existed hold a unique index over every email, blank ones included, which would let in a
 * single guest. It is swapped here, by the first guest, so databases that never have one are left as they are.
 */
async function allowBlankEmails(db: DatabaseSync, col: CollectionConfig): Promise<void> {
  const seen = ready.getOrInsertComputed(db, () => new Set());
  if (seen.has(col.slug)) return;
  const t = tableName(col.slug);
  // By what they index, not by name: a renamed collection keeps the names of its old slug.
  const old = () =>
    (db.prepare(
      `SELECT l.name, count(*) AS n, max(i.name) AS col FROM pragma_index_list(?) l, pragma_index_info(l.name) i
       WHERE l."unique" = 1 AND l.partial = 0 AND l.origin = 'c' GROUP BY l.name`,
    ).all(t) as { name: string; n: number; col: string | null }[]).filter((i) => i.n === 1 && i.col === "email");
  if (old().length) {
    await tx(db, () => {
      for (const { name } of old()) db.exec(`DROP INDEX ${quoteIdent(name)}`);
      const have = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`);
      for (const i of collectionToTable(col).indexes) {
        if (i.blanks && !have.get(i.name)) db.exec(createIndexSql(t, i));
      }
    });
  }
  seen.add(col.slug);
}
