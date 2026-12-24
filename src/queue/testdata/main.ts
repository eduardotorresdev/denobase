import { createCli } from "../../cli/mod.ts";

if (import.meta.main) {
  const keep = Deno.env.get("T_KEEP_DONE");
  const queue = keep ? { retention: { keepDone: Number(keep) } } : undefined;
  Deno.exit(await createCli({ setup: new URL("./setup.ts", import.meta.url), queue }).run(Deno.args));
}
