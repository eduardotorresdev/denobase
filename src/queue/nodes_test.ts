import { assert } from "@std/assert";

// The supervisor polls the outbox every 50 ms for as long as the process lives (RssAnon is Linux only).
Deno.test({ name: "polling the outbox does not grow the process", ignore: Deno.build.os !== "linux" }, async () => {
  const dir = await Deno.makeTempDir();
  const script = new URL("./testdata/events_memory.ts", import.meta.url).pathname;
  const out = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", script, `${dir}/aux.db`] }).output();
  await Deno.remove(dir, { recursive: true });
  assert(out.success, new TextDecoder().decode(out.stderr));
  const grew = Number(new TextDecoder().decode(out.stdout));
  assert(grew < 20, `100k polls grew the process by ${grew} MB`);
});
