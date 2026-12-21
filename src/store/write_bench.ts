/**
 * Cost of the record write path, on a file db inside a trace, as a request runs it in production:
 * `deno run -A src/store/write_bench.ts [A [n] [aoFalhar]|B]`. One warm-up round (which also counts the SQL statements) and five
 * measured rounds; the median is reported.
 *
 * A: a batch move as pbS's transitionMany does it: one transaction, the rows read in one statement per 400 ids, then
 *    per row a nested level with no savepoint that updates one field (with a field hook) and inserts one event.
 *    `A <n> aoFalhar`: transitionMany with aoFalhar, a savepoint per row around that level. (Before tx took the
 *    savepoint option every nested level was a savepoint: running this file there measures that.)
 * B: the common path, saving one task: one update of one row outside any batch, 500 times; p50 and p95 per call.
 * Besides wall time each run reports the process CPU time (user + system): on a loaded machine it moves far less.
 */
import { StatementSync } from "node:sqlite";
import { cpuUsage } from "node:process";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { openDb, tx } from "../core/db.ts";
import { createApp } from "../app.ts";
import { dbWith } from "../testing/mod.ts";

const wb_pecas = defineCollection({
  slug: "wb_pecas",
  fields: [
    { name: "codigo", type: "text" },
    { name: "ambiente", type: "text" },
    { name: "largura", type: "number" },
    { name: "altura", type: "number" },
    {
      name: "etapa",
      type: "text",
      hooks: { beforeChange: [({ value }) => typeof value === "string" ? value.trim() : value] },
    },
    { name: "entrou_em", type: "date" },
    { name: "evento_chapa", type: "text" },
  ],
});
const wb_eventos = defineCollection({
  slug: "wb_eventos",
  fields: [
    { name: "tipo", type: "text" },
    { name: "dono", type: "text" },
    { name: "autor", type: "text" },
    { name: "dados", type: "json" },
  ],
});
const wb_tarefas = defineCollection({
  slug: "wb_tarefas",
  fields: [
    { name: "titulo", type: "text", required: true },
    { name: "descricao", type: "text" },
    { name: "prioridade", type: "select", options: ["low", "medium", "high"] },
    { name: "inicio", type: "date" },
    { name: "fim", type: "date" },
    { name: "criterios", type: "json" },
  ],
});
registerCollections(wb_pecas, wb_eventos, wb_tarefas);

const dir = await Deno.makeTempDir({ prefix: "denobase-write-bench-" });
const db = await dbWith([wb_pecas, wb_eventos, wb_tarefas], openDb(`${dir}/data.db`));
const app = createApp({ db, auxDb: openDb(`${dir}/auxiliary.db`), adminUiDir: false, mcp: { enabled: false } });
const store = app.store;
const pecas = store.collection(wb_pecas);
const eventos = store.collection(wb_eventos);

/** Statements run (get/all/run of any prepared statement), counted only while counting is on. */
let statements = 0;
let counting = false;
for (const m of ["get", "all", "run"] as const) {
  const orig = StatementSync.prototype[m] as (...a: unknown[]) => unknown;
  (StatementSync.prototype as unknown as Record<string, unknown>)[m] = function (this: StatementSync, ...a: unknown[]) {
    if (counting) statements++;
    return orig.apply(this, a);
  };
}

/** CPU ms of the process since `from` (a cpuUsage() reading). */
const cpuMs = (from: ReturnType<typeof cpuUsage>) => {
  const d = cpuUsage(from);
  return (d.user + d.system) / 1000;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

/** Runs fn once counting statements, then five times timed; fn returns its own measures. */
async function rounds<T>(fn: () => Promise<T>): Promise<{ sql: number; runs: T[] }> {
  counting = true;
  statements = 0;
  await fn();
  counting = false;
  const sql = statements;
  const runs: T[] = [];
  for (let i = 0; i < 5; i++) runs.push(await fn());
  return { sql, runs };
}

async function seedPecas(n: number): Promise<string[]> {
  const ids: string[] = [];
  await tx(db, async () => {
    for (let i = 0; i < n; i++) {
      ids.push(
        (await pecas.create({ codigo: `P-${i}`, ambiente: "amb1", largura: 550 + i, altura: 720, etapa: "corte" })).id,
      );
    }
  });
  return ids;
}

async function scenarioA(n: number): Promise<void> {
  const ids = await seedPecas(n);
  let turn = 0;
  const move = () =>
    app.tracer.root(`POST /bench/mover`, {}, async () => {
      const etapa = `etapa-${turn++}`;
      const t0 = performance.now();
      const c0 = cpuUsage();
      await tx(db, async () => {
        const lidas = new Map<string, unknown>();
        for (let i = 0; i < ids.length; i += 400) {
          for (const d of await pecas.query().where("id", "in", ids.slice(i, i + 400)).all()) lidas.set(d.id, d);
        }
        for (const id of ids) {
          const mover = () =>
            tx(db, async () => {
              await pecas.update(id, { etapa, entrou_em: "2026-12-21 12:00:00.000Z", evento_chapa: "" });
              await eventos.create({ tipo: "stage_transitioned", dono: id, autor: "u1", dados: { to: etapa } });
            }, { savepoint: false });
          // With aoFalhar each row is a savepoint the caller may catch; without it nothing per row is.
          await (aoFalhar ? tx(db, mover) : mover());
        }
      });
      return { wall: performance.now() - t0, cpu: cpuMs(c0) };
    });
  const { sql, runs } = await rounds(move);
  const ms = median(runs.map((r) => r.wall));
  const cpu = median(runs.map((r) => r.cpu));
  console.log(
    `A n=${n}${aoFalhar ? " aoFalhar" : ""}: total ${ms.toFixed(1)} ms, ${(ms / n).toFixed(3)} ms/linha, CPU ${
      (cpu / n).toFixed(3)
    } ms/linha, ` +
      `${(sql / n).toFixed(2)} SQL/linha (${sql} SQL) | rodadas ${runs.map((r) => r.wall.toFixed(0)).join(" ")}`,
  );
}

async function scenarioB(): Promise<void> {
  const tarefas = store.collection(wb_tarefas);
  const t = await tarefas.create({
    titulo: "Salvar uma tarefa",
    descricao: "<p>texto</p>",
    prioridade: "medium",
    inicio: "2026-12-21 00:00:00.000Z",
    criterios: [{ text: "a", met: false }],
  });
  let k = 0;
  const save = async () => {
    const times: number[] = [];
    const c0 = cpuUsage();
    for (let i = 0; i < 500; i++) {
      const t0 = performance.now();
      await app.tracer.root(
        "PATCH /api/collections/wb_tarefas/records/:id",
        {},
        () => tarefas.update(t.id, { titulo: `Salvar uma tarefa ${k++}`, prioridade: k % 2 ? "high" : "medium" }),
      );
      times.push(performance.now() - t0);
    }
    return { p50: pct(times, 0.5), p95: pct(times, 0.95), cpu: cpuMs(c0) / 500 };
  };
  const { sql, runs } = await rounds(save);
  console.log(
    `B 500x update: p50 ${median(runs.map((r) => r.p50)).toFixed(3)} ms, p95 ${
      median(runs.map((r) => r.p95)).toFixed(3)
    } ms, CPU ${median(runs.map((r) => r.cpu)).toFixed(3)} ms/update, ${(sql / 500).toFixed(2)} SQL/update | p50 ${
      runs.map((r) => r.p50.toFixed(3)).join(" ")
    }`,
  );
}

const only = Deno.args[0]?.toUpperCase();
const aoFalhar = Deno.args[2] === "aoFalhar";
if (!only || only === "A") {
  for (const n of Deno.args[1] ? [Number(Deno.args[1])] : [1000, 10000]) {
    await scenarioA(n);
  }
}
if (!only || only === "B") await scenarioB();
await app.terminate();
await Deno.remove(dir, { recursive: true });
