import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "./app.ts";
import type { CollectionConfig } from "../core/types.ts";
import { badRequest, type FieldError, forbidden, notFound, unauthorized } from "../core/errors.ts";
import { quoteIdent, tableName } from "../schema/mod.ts";
import { MIN_PASSWORD } from "../engine/auth.ts";
import { isGuest } from "../engine/fields.ts";
import { signToken, tokenClaims, type TokenType, type VerifiedToken, verifyToken } from "../auth/jwt.ts";
import { renderTemplate, TEMPLATES } from "../auth/templates.ts";
import { sendInBackground } from "../auth/mailer.ts";
import { LEVEL } from "../logs/mod.ts";
import { verifyPassword } from "../auth/password.ts";
import { ownRecord } from "./routes.ts";
import { findCollection, requireSuperuser } from "./guards.ts";
import { notEmail, required, str, validate } from "./form.ts";

/**
 * PB verification, password reset and email change flows, auth-methods and impersonate. Messages, codes
 * and statuses mirror PB so the official JS SDK works unchanged.
 */

const BASE = "/api/collections/:c";
const SUPERUSERS = "_superusers";
const RESEND_MS = 2 * 60 * 1000;
const MAILS = {
  verification: TEMPLATES.verification,
  passwordReset: TEMPLATES.resetPassword,
  emailChange: TEMPLATES.confirmEmailChange,
};
const invalidToken: FieldError = { code: "validation_invalid_token", message: "Invalid or expired token." };
const collectionMismatch: FieldError = {
  code: "validation_token_collection_mismatch",
  message: "The provided token is for different auth collection.",
};

/** PB BindBody: an empty body binds nothing; anything but a JSON object is a load error. */
export async function form(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    const b = JSON.parse(text);
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch { /* falls through */ }
  throw badRequest("An error occurred while loading the submitted data.");
}

export function length(v: string, min: number, max: number): FieldError | null {
  return v.length < min || v.length > max
    ? { code: "validation_length_out_of_range", message: `The length must be between ${min} and ${max}.` }
    : null;
}

export function emailError(v: string): FieldError | null {
  if (!v) return required;
  return length(v, 1, 255) ?? (z.email().safeParse(v).success ? null : notEmail);
}

export function authFlowRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const { s, db } = ctx;
  const system = () => s.makeReq(ctx.store, null);
  // PB app.Store() resend keys: one mail per record and kind every 2 minutes.
  const sentAt = new Map<string, number>();
  const throttled = (key: string) => (sentAt.get(key) ?? 0) > Date.now();

  function authCol(c: Context<AppEnv>): CollectionConfig {
    const col = findCollection(ctx, c.req.param("c") ?? "");
    if (!col?.auth) throw notFound("Missing or invalid auth collection context.");
    return col;
  }

  type Row = { id: string; email: string; verified: unknown; tokenKey: string; passwordHash: string };
  const byEmail = (col: CollectionConfig, email: string) =>
    db.prepare(`SELECT * FROM ${quoteIdent(tableName(col.slug))} WHERE email = ? COLLATE NOCASE LIMIT 1`)
      .get(email) as Row | undefined;
  const byId = (col: CollectionConfig, id: string) =>
    db.prepare(`SELECT * FROM ${quoteIdent(tableName(col.slug))} WHERE id = ?`).get(id) as Row | undefined;

  async function tokenMail(to: string, col: CollectionConfig, row: Row, type: keyof typeof MAILS, newEmail?: string) {
    const token = await signToken(col.slug, row, type, { email: row.email, newEmail });
    return { to, ...renderTemplate(MAILS[type], ctx.settings.meta, { "{TOKEN}": token }) };
  }

  /**
   * PB sends the verification and reset mails in the background (the client sees 204 either way): the request never
   * waits for the provider. The resend window starts only once the mail went out; a failure is logged.
   */
  async function requestMail(c: Context<AppEnv>, col: CollectionConfig, type: "verification" | "passwordReset") {
    const email = str((await form(c)).email);
    validate({ email: emailError(email) });
    const row = byEmail(col, email);
    const key = `${type}:${col.slug}:${row?.id}`;
    // Unknown email, resend window or already verified all answer 204, so accounts cannot be enumerated.
    if (row && !(type === "verification" && row.verified) && !throttled(key)) {
      const m = await tokenMail(row.email, col, row, type);
      const what = type === "verification" ? "verification" : "password reset";
      sendInBackground(
        () => ctx.mailer.send(m).then(() => void sentAt.set(key, Date.now() + RESEND_MS)),
        (err) =>
          ctx.logs.add(LEVEL.error, `Failed to send ${what} email`, {
            error: err instanceof Error ? err.message : String(err),
          }, 0),
      );
    }
    return c.body(null, 204);
  }

  /** Verified token of `type` for this route's collection, or the field error PB reports for it. */
  async function checkToken(
    col: CollectionConfig,
    token: string,
    type: TokenType,
  ): Promise<{ error?: FieldError; v?: VerifiedToken }> {
    if (!token) return { error: required };
    const v = await verifyToken(db, token, type);
    if (!v) return { error: invalidToken };
    if (v.collection.slug !== col.slug) return { error: collectionMismatch };
    return { v };
  }

  const save = (col: CollectionConfig, id: string, data: Record<string, unknown>) =>
    s.update({ collection: col.slug, req: system(), id, data, overrideAccess: true });

  app.get(`${BASE}/auth-methods`, (c) => {
    const col = authCol(c);
    const otp = typeof col.auth === "object" ? col.auth.otp : undefined;
    return c.json({
      password: { identityFields: ["email"], enabled: true },
      oauth2: { providers: [], enabled: false },
      mfa: { enabled: false, duration: 0 },
      otp: { enabled: !!otp?.enabled, duration: otp?.enabled ? otp.duration ?? 180 : 0 },
      // Legacy fields; PB answers the untouched providers list as null.
      authProviders: null,
      usernamePassword: false,
      emailPassword: true,
    });
  });

  app.post(`${BASE}/request-verification`, async (c) => {
    const col = authCol(c);
    if (col.slug === SUPERUSERS) throw badRequest("All superusers are verified by default.");
    return await requestMail(c, col, "verification");
  });

  app.post(`${BASE}/confirm-verification`, async (c) => {
    const col = authCol(c);
    if (col.slug === SUPERUSERS) throw badRequest("All superusers are verified by default.");
    const token = str((await form(c)).token);
    let { error, v } = token && !tokenClaims(token).email
      ? { error: { code: "validation_invalid_token_claims", message: "Missing email token claim." } }
      : await checkToken(col, token, "verification");
    if (v && v.row.email !== v.claims.email) {
      error = {
        code: "validation_token_email_mismatch",
        message: "The record email doesn't match with the requested token claims.",
      };
    }
    validate({ token: error });
    if (!v!.row.verified) await save(col, v!.claims.id, { verified: true });
    sentAt.delete(`verification:${col.slug}:${v!.claims.id}`);
    return c.body(null, 204);
  });

  app.post(`${BASE}/request-password-reset`, (c) => requestMail(c, authCol(c), "passwordReset"));

  app.post(`${BASE}/confirm-password-reset`, async (c) => {
    const col = authCol(c);
    const b = await form(c);
    const [token, password, passwordConfirm] = [str(b.token), str(b.password), str(b.passwordConfirm)];
    const { error, v } = await checkToken(col, token, "passwordReset");
    validate({
      token: error,
      password: password ? length(password, MIN_PASSWORD, 255) : required,
      passwordConfirm: !passwordConfirm
        ? required
        : passwordConfirm !== password
        ? { code: "validation_values_mismatch", message: "Values don't match." }
        : null,
    });
    const { row, claims } = v!;
    // A reset link proves mailbox ownership, so PB also verifies the email it was sent to.
    const verify = !row.verified && row.email === claims.email ? { verified: true } : {};
    await save(col, claims.id, { password, passwordConfirm, ...verify });
    sentAt.delete(`passwordReset:${col.slug}:${claims.id}`);
    return c.body(null, 204);
  });

  app.post(`${BASE}/request-email-change`, async (c) => {
    const col = authCol(c);
    const user = c.get("user");
    if (!user) throw unauthorized("The request requires valid record authorization token.");
    if (user.collection !== col.slug) throw forbidden("The request requires valid record authorization token.");
    if (col.slug === SUPERUSERS) throw badRequest("All superusers can change their emails directly.");
    const newEmail = str((await form(c)).newEmail);
    const row = byId(col, user.id)!;
    // Confirming the change takes the password a guest does not have.
    if (isGuest(col, row)) throw badRequest("Guest accounts set their email with upgrade-guest.");
    let error = emailError(newEmail);
    if (!error && newEmail === row.email) {
      error = { code: "validation_not_in_invalid", message: "Must not be in list." };
    }
    const taken = !error && byEmail(col, newEmail);
    if (taken && taken.id !== row.id) {
      error = { code: "validation_invalid_new_email", message: "Invalid new email address." };
    }
    validate({ newEmail: error });
    try {
      await ctx.mailer.send(await tokenMail(newEmail, col, row, "emailChange", newEmail));
    } catch {
      throw badRequest("Failed to request email change.");
    }
    return c.body(null, 204);
  });

  app.post(`${BASE}/confirm-email-change`, async (c) => {
    const col = authCol(c);
    if (col.slug === SUPERUSERS) throw badRequest("All superusers can change their emails directly.");
    const b = await form(c);
    const [token, password] = [str(b.token), str(b.password)];
    const newEmail = str(tokenClaims(token).newEmail);
    let { error, v } = token && !newEmail
      ? {
        error: { code: "validation_invalid_token_payload", message: "Invalid token payload - newEmail must be set." },
      }
      : await checkToken(col, token, "emailChange");
    if (v && byEmail(col, newEmail)) {
      error = { code: "validation_invalid_token_email", message: "The new email address is invalid." };
      v = undefined;
    }
    let passwordError = password ? length(password, 1, 100) : required;
    if (!passwordError && !(v && await verifyPassword(password, String(v.row.passwordHash ?? "")))) {
      passwordError = { code: "validation_invalid_password", message: "Missing or invalid auth record password." };
    }
    validate({ token: error, password: passwordError });
    await save(col, v!.claims.id, { email: newEmail, verified: true });
    return c.body(null, 204);
  });

  app.post(`${BASE}/impersonate/:id`, async (c) => {
    requireSuperuser(c);
    const col = authCol(c);
    const row = byId(col, c.req.param("id") ?? "");
    if (!row) throw notFound();
    const duration = (await form(c)).duration ?? 0;
    if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 0) {
      throw badRequest("An error occurred while validating the submitted data.", {
        duration: { code: "validation_min_greater_equal_than_required", message: "Must be no less than 0." },
      });
    }
    // PB NewStaticAuthToken: zero falls back to the collection's auth duration.
    const token = await signToken(col.slug, row, "auth", {
      ttl: duration > 0 ? duration : undefined,
      refreshable: false,
    });
    return c.json({ token, record: await ownRecord(ctx, col, row.id, c) });
  });
}
