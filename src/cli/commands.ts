import type { DatabaseSync } from "node:sqlite";
import type { Command, CommandContext } from "./engine.ts";
import type { ServeOptions } from "./commands/serve.ts";
import { EXECUTOR_COMMAND } from "../queue/launch.ts";

/**
 * The built-in commands as the CLI lists them. Each one's module loads when it runs, so a process pays only for the
 * command it is: a worker never loads the serve, `migrate` never loads the MCP.
 */

/** `serve [--port --db]`; the consumer registers its own instance to plug beforeServe. */
export function serveCommand(opts: ServeOptions = {}): Command {
  return {
    name: "serve",
    usage: "[--port N] [--db path] [--no-worker] [--queues normal,heavy] [--concurrency N] [--heavy-concurrency N]",
    description: "apply pending migrations and serve HTTP (with an embedded queue worker)",
    run: async (c) => await (await import("./commands/serve.ts")).runServe(c, opts),
  };
}

export const migrateCommand: Command = {
  name: "migrate",
  usage: "up|status|create [--db path]",
  description: "apply, inspect or generate migrations",
  run: async (c) => await (await import("./commands/migrate.ts")).migrate(c.args[0], c.str("db")),
};

export const reconcileCommand: Command = {
  name: "reconcile",
  description: "write a merge migration for multiple heads",
  run: async () => await (await import("./commands/migrate.ts")).reconcile(),
};

export const genesisCommand: Command = {
  name: "genesis",
  usage: "[--email --password] [--db path]",
  description: "start a new database with the first superuser",
  run: (c) => genesis({ dbPath: c.str("db"), email: c.str("email"), password: c.str("password") }),
};

export const testDataCommand: Command = {
  name: "test-data",
  usage: "[--check]",
  description: "rebuild (or check) the test template db",
  run: (c) => testData({ check: c.flags.check === true }),
};

/**
 * `mcp [--db path] [--as email]`: the app's MCP over stdio, for a local client (Claude Code) pointing at the
 * binary. Only superusers use the MCP: without --as the session is the implicit superuser, --as names one; the
 * consumer's beforeServe runs so its tools are registered.
 */
export function mcpCommand(opts: ServeOptions = {}): Command {
  return {
    name: "mcp",
    usage: "[--db path] [--as email]",
    description: "serve the MCP server over stdio (as a superuser: implicit, or --as email)",
    run: async (c) => await (await import("./commands/mcp.ts")).runMcp(c, opts),
  };
}

/** `storage migrate`: moves record files from the old storage to the one settings.s3 names now, in this process. */
export function storageCommand(opts: ServeOptions = {}): Command {
  return {
    name: "storage",
    usage: "migrate --from local|s3 --to local|s3 [--delete-source] [--dry-run] [--db path] [--from-s3-* ...]",
    description: "migrate record files between local storage and S3",
    run: async (c) => await (await import("./commands/storage.ts")).runStorage(c, opts),
  };
}

/**
 * `worker`: a background node (§12). It consumes the queues it is told to, in executors of the consumer's program,
 * and nothing else (no HTTP, no long services, no scheduler). N of them run on the same db file.
 */
export function workerCommand(opts: ServeOptions = {}): Command {
  return {
    name: "worker",
    usage: "[--db path] [--queues normal,heavy] [--concurrency N] [--heavy-concurrency N] [--id name]",
    description: "consume the job queue (normal and/or heavy) in executor subprocesses",
    run: async (c) => await (await import("./commands/worker.ts")).runWorker(c, opts),
  };
}

/**
 * `__executor` (hidden, internal): the program relaunched by a supervisor to run jobs (§16 N1). Refused without the
 * env a supervisor sets, and that env refuses every other command (Cli.run): no launch chain.
 */
export function executorCommand(opts: ServeOptions = {}): Command {
  return {
    name: EXECUTOR_COMMAND,
    hidden: true,
    run: async (c: CommandContext) => await (await import("./commands/executor.ts")).runExecutorCommand(c, opts),
  };
}

// The commands' functions a consumer may call itself, loading their module the same way.

/** Applies pending migrations first, like PB automigrate, so a dev db is never served behind the code. */
export async function serve(
  opts: { port?: number; dbPath?: string; concurrency?: { normal: number; heavy: number } } & ServeOptions,
): Promise<void> {
  await (await import("./commands/serve.ts")).serve(opts);
}

/** Starts a new database once with the first superuser; migrations stay schema only (api/cmd/genesis). */
export async function genesis(opts: { dbPath?: string; email?: string; password?: string }): Promise<void> {
  await (await import("./commands/genesis.ts")).genesis(opts);
}

/** Refusals checked before any write, in order: missing credentials, multiple heads, pending migrations. */
export async function genesisPreflight(
  db: DatabaseSync,
  email?: string,
  password?: string,
  dir?: URL,
): Promise<void> {
  await (await import("./commands/genesis.ts")).genesisPreflight(db, email, password, dir);
}

/** The write half of genesis, in one tx so a failed superuser leaves the db unstarted. */
export async function runGenesis(db: DatabaseSync, email: string, password: string): Promise<void> {
  await (await import("./commands/genesis.ts")).runGenesis(db, email, password);
}

/**
 * Rebuilds test_data/data.db: every migration applied and no data, like api/cmd/testdata, so each test
 * seeds what it reads through factories. check=true fails when the file differs from a fresh build.
 */
export async function testData(opts: { check?: boolean }): Promise<void> {
  await (await import("./commands/test_data.ts")).testData(opts);
}
