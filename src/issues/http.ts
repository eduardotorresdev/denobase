import type { Hono } from "hono";
import type { AppEnv, Ctx } from "../http/app.ts";
import { digits, loadBody, notInList, validate } from "../http/form.ts";
import { superuser } from "../http/guards.ts";
import type { IssueState } from "./mod.ts";

const isState = (v: unknown): v is IssueState => v === "open" || v === "resolved";

/** Denobase-only and superusers only, under the prefix tracing and the request counts skip. */
export function issueRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  app.use("/api/_denobase/issues/*", superuser);
  app.get("/api/_denobase/issues", (c) => {
    const { state, page, perPage } = c.req.query();
    return c.json(
      ctx.issues.list({ state: isState(state) ? state : undefined, page: digits(page), perPage: digits(perPage) }),
    );
  });
  app.get("/api/_denobase/issues/:id", (c) => c.json(ctx.issues.get(c.req.param("id"))));
  app.patch("/api/_denobase/issues/:id", async (c) => {
    const { state } = await loadBody(c);
    if (!isState(state)) validate({ state: notInList });
    return c.json(ctx.issues.setState(c.req.param("id"), state as IssueState));
  });
}
