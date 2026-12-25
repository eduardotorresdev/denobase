import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import { superuser } from "./guards.ts";
import { loadBody, notInList, required, str, validate } from "./form.ts";
import { checkS3 } from "../files/s3/check.ts";
import type { S3Config } from "../settings/model.ts";

/**
 * Staged check of an unsaved S3 config (not a PB API: the admin UI checks a draft before it is saved, where PB's
 * POST /api/settings/test/s3 only tests the saved one).
 */
export function s3CheckRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const path = "/api/_denobase/s3/check";
  app.use(path, superuser);
  app.post(path, async (c) => {
    const b = await loadBody(c);
    const fs = b.filesystem;
    const failed = "Failed to check the S3 filesystem.";
    validate({ filesystem: fs === "storage" || fs === "backups" ? null : notInList }, failed);
    const d = (b.s3 && typeof b.s3 === "object" ? b.s3 : {}) as Record<string, unknown>;
    const saved = fs === "backups" ? ctx.settings.backups.s3 : ctx.settings.s3;
    const cfg: S3Config = {
      enabled: true,
      endpoint: str(d.endpoint).trim(),
      bucket: str(d.bucket).trim(),
      region: str(d.region).trim(),
      accessKey: str(d.accessKey).trim(),
      secret: str(d.secret).trim(),
      forcePathStyle: d.forcePathStyle === true,
    };
    // The secret never leaves the server, so a draft leaves it empty; it stays bound to the key it was saved with.
    if (!cfg.secret && saved.secret && cfg.accessKey === saved.accessKey) cfg.secret = saved.secret;
    const blank = (["bucket", "region", "accessKey", "secret"] as const).filter((k) => !cfg[k]);
    validate(Object.fromEntries(blank.map((k) => [k, required])), failed);
    return c.json(await checkS3(cfg));
  });
}
