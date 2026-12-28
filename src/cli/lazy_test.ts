import { assertEquals } from "@std/assert";
import { proto } from "baileys";
import { receiptOf } from "../notifications/whatsapp/provider.ts";

interface Module {
  specifier: string;
  dependencies?: { isDynamic?: boolean; code?: { specifier?: string } }[];
}

/** What importing `entry` evaluates: its graph without the types and without what only an import() reaches. */
async function loaded(entry: string): Promise<string[]> {
  const root = new URL("../../", import.meta.url);
  const { stdout } = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", new URL(entry, root).href],
    cwd: root,
    stderr: "null",
  }).output();
  const g = JSON.parse(new TextDecoder().decode(stdout)) as {
    roots: string[];
    redirects?: Record<string, string>;
    modules: Module[];
  };
  const modules = new Map(g.modules.map((m) => [m.specifier, m]));
  const seen = new Set<string>();
  const walk = (specifier: string) => {
    const s = g.redirects?.[specifier] ?? specifier;
    if (seen.has(s)) return;
    seen.add(s);
    for (const d of modules.get(s)?.dependencies ?? []) if (!d.isDynamic && d.code?.specifier) walk(d.code.specifier);
  };
  g.roots.forEach(walk);
  return [...seen];
}

const HEAVY = /baileys|modelcontextprotocol|jpeg-js|omggif|fast-png|jsquash/;

for (const entry of ["mod.ts", "src/cli/commands/serve.ts", "src/queue/supervisor_thread.ts"]) {
  Deno.test(`${entry} loads no WhatsApp, MCP SDK or image codec up front`, async () => {
    const all = await loaded(entry);
    assertEquals(all.some((s) => s.endsWith(entry)), true);
    assertEquals(all.filter((s) => HEAVY.test(s)), []);
  });
}

Deno.test("the package loads no command's module, nor the test helpers one of them uses", async () => {
  assertEquals((await loaded("mod.ts")).filter((s) => /\/src\/(cli\/commands|testing)\//.test(s)), []);
});

Deno.test("receiptOf's copied status values are Baileys' own", () => {
  const S = proto.WebMessageInfo.Status;
  assertEquals(
    [S.ERROR, S.PENDING, S.SERVER_ACK, S.DELIVERY_ACK, S.READ, S.PLAYED].map(receiptOf),
    ["failed", undefined, undefined, "delivered", "read", "read"],
  );
});
