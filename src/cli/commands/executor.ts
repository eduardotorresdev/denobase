import type { CommandContext } from "../engine.ts";
import { EXECUTOR_COMMAND, EXECUTOR_ENV } from "../../queue/launch.ts";
import { runExecutor } from "../../queue/executor.ts";
import { executorArgsFrom } from "../../queue/executor_main.ts";
import type { ServeOptions } from "./serve.ts";

/** The `__executor` command (src/cli/commands.ts). */
export async function runExecutorCommand(c: CommandContext, opts: ServeOptions): Promise<number> {
  if (!Deno.env.get(EXECUTOR_ENV)) {
    console.error(`${EXECUTOR_COMMAND} is internal: a supervisor launches it`);
    return 2;
  }
  // Exits at once: stdin and the parent watch keep the loop alive after the last job (R4).
  Deno.exit(await runExecutor(executorArgsFrom(c.flags), opts.setup, opts.queue));
}
