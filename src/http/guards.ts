import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { AuthUser, CollectionConfig } from "../core/types.ts";
import { forbidden, unauthorized } from "../core/errors.ts";
import { getCollection } from "../core/registry.ts";

/** PB RequireSuperuserAuth: 401 without auth, 403 for any other auth collection. */
export function requireSuperuser(c: Context<AppEnv>): AuthUser {
  const user = c.get("user");
  if (!user) throw unauthorized("The request requires superuser authorization token.");
  if (user.collection !== "_superusers") {
    throw forbidden("The authorized record is not allowed to perform this action.");
  }
  return user;
}

/** The collection a URL names, for the routes that answer their own error when there is none. */
export function findCollection(ctx: Ctx, name: string): CollectionConfig | undefined {
  try {
    return getCollection(name, ctx.collections);
  } catch {
    return undefined;
  }
}

/** requireSuperuser as route middleware. */
export const superuser: MiddlewareHandler<AppEnv> = async (c, next) => {
  requireSuperuser(c);
  await next();
};
