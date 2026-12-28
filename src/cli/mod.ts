import { Cli, type Command } from "./engine.ts";
import type { ServeOptions } from "./commands/serve.ts";
import {
  executorCommand,
  genesisCommand,
  mcpCommand,
  migrateCommand,
  reconcileCommand,
  serveCommand,
  storageCommand,
  testDataCommand,
  workerCommand,
} from "./commands.ts";
import { markCliEntry } from "../queue/launch.ts";

/** The CLI: the command engine plus the built-in commands, one file each under commands/, loaded when they run. */
export * from "./engine.ts";
export * from "./commands.ts";
export { DEFAULT_DB, INSTALLER_EMAIL } from "./data.ts";
export type { ServeOptions } from "./commands/serve.ts";

/** The built-ins; createCli registers them, and a consumer adds, replaces or removes on the returned Cli. */
export function defaultCommands(opts: ServeOptions = {}): Command[] {
  return [
    serveCommand(opts),
    migrateCommand,
    reconcileCommand,
    genesisCommand,
    testDataCommand,
    mcpCommand(opts),
    storageCommand(opts),
    workerCommand(opts),
    executorCommand(opts),
  ];
}

/**
 * The CLI with the built-ins. `setup` is the module every process sets the app up with (jobs, schedules, hooks);
 * the queue's executors are this same program relaunched with the hidden `__executor` command.
 */
export function createCli(opts: ServeOptions = {}): Cli {
  markCliEntry(opts.executorFlags);
  return new Cli(defaultCommands(opts));
}
