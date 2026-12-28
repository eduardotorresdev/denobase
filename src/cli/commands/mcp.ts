import process from "node:process";
import { FsStorage } from "../../files/storage.ts";
import { openDb } from "../../core/db.ts";
import { type CommandContext, UsageError } from "../engine.ts";
import { createApp, loadSetup } from "../../app.ts";
import { dbPlace, onStop, openFileDb } from "../data.ts";
import { principalByEmail, serveMcpStdio, STDIO_SUPERUSER } from "../../mcp/stdio.ts";
import type { ServeOptions } from "./serve.ts";

/** The `mcp` command (src/cli/commands.ts). */
export async function runMcp(c: CommandContext, opts: ServeOptions): Promise<void> {
  // stdout is the protocol channel: anything the app prints goes to stderr.
  console.log = console.error;
  console.info = console.error;
  const { path, own, dir } = dbPlace(c.str("db"));
  const app = createApp({
    db: openFileDb(path),
    settings: opts.settings,
    mcp: opts.mcp,
    queue: opts.queue,
    storage: new FsStorage(`${dir}/storage`),
    auxDb: openDb(`${dir}/auxiliary.db`),
    dataDir: own,
    adminUiDir: false,
    setup: opts.setup,
    // Long services (a WhatsApp session) belong to the serve: here a provide() is skipped.
    role: "mcp",
  });
  await loadSetup(app);
  await opts.beforeServe?.(app);
  const email = c.str("as");
  const user = email ? await principalByEmail(app, email) : STDIO_SUPERUSER;
  if (!user) throw new UsageError(`--as: no superuser with email ${email}`);
  const handle = serveMcpStdio(app, user);
  const closed = Promise.withResolvers<void>();
  // The client closing stdin ends the session; an extra listener does not steal the transport's data.
  process.stdin.once("end", () => closed.resolve());
  onStop(() => closed.resolve());
  await closed.promise;
  await handle.close();
  await app.terminate();
}
