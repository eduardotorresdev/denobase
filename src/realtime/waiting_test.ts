import { assertEquals } from "@std/assert";
import type { RecordAction } from "../engine/events.ts";
import { changeData, MAX_WAITING, MAX_WAITING_CHARS, type RecordChange, Waiting } from "./waiting.ts";

const change = (id: string, action: RecordAction, v = 0): RecordChange => ({
  id,
  action,
  record: JSON.stringify({ id, v }),
});

/** What a client gets of these writes on one topic, as "action id v". */
function after(...changes: RecordChange[]): string[] {
  const w = new Waiting();
  for (const c of changes) w.push("t/*", changeData(c), c);
  const out: string[] = [];
  for (let m = w.shift(); m; m = w.shift()) {
    const d = JSON.parse(m.data);
    out.push(`${d.action} ${d.record.id} ${d.record.v}`);
  }
  assertEquals([w.size, w.over], [0, false]);
  return out;
}

Deno.test("waiting: only the newest state of a record is kept, in its first place", () => {
  assertEquals(after(change("a", "update", 1), change("b", "update", 1), change("a", "update", 2)), [
    "update a 2",
    "update b 1",
  ]);
});

Deno.test("waiting: create then update is a create with the newest state", () => {
  assertEquals(after(change("a", "create", 1), change("a", "update", 2), change("a", "update", 3)), ["create a 3"]);
});

Deno.test("waiting: a delete wins over what came before it", () => {
  assertEquals(after(change("a", "update", 1), change("a", "delete", 1)), ["delete a 1"]);
  assertEquals(after(change("a", "create", 1), change("a", "delete", 1)), ["delete a 1"]);
});

Deno.test("waiting: a record created again after a delete arrives as delete, then create", () => {
  const again = [
    change("a", "update", 1),
    change("a", "delete", 1),
    change("a", "create", 2),
    change("a", "update", 3),
  ];
  assertEquals(after(...again), ["delete a 1", "create a 3"]);
  assertEquals(after(...again, change("a", "delete", 3)), ["delete a 3"]);
});

Deno.test("waiting: a create whose delete already left still merges with its updates", () => {
  const w = new Waiting();
  const push = (c: RecordChange) => w.push("t/*", changeData(c), c);
  push(change("a", "delete", 1));
  push(change("a", "create", 2));
  assertEquals(JSON.parse(w.shift()!.data).action, "delete");
  push(change("a", "update", 3));
  assertEquals([w.size, JSON.parse(w.shift()!.data)], [1, { record: { id: "a", v: 3 }, action: "create" }]);
});

Deno.test("waiting: topics are apart, and a message without a change is never merged", () => {
  const w = new Waiting();
  const c = change("a", "update");
  w.push("t/*", changeData(c), c);
  w.push("t/a", changeData(c), c);
  // Looks like a record message, but it is a custom topic's data.
  w.push("painel", changeData(c));
  w.push("painel", changeData(c));
  assertEquals(w.size, 4);
});

Deno.test("waiting: over by count or by size, not by many writes of one record", () => {
  const same = new Waiting();
  for (let i = 0; i < MAX_WAITING * 2; i++) {
    same.push("t/*", changeData(change("a", "update", i)), change("a", "update", i));
  }
  assertEquals([same.size, same.over], [1, false]);
  const many = new Waiting();
  for (let i = 0; i < MAX_WAITING; i++) many.push("painel", "1");
  assertEquals(many.over, false);
  many.push("painel", "1");
  assertEquals(many.over, true);
  many.clear();
  assertEquals([many.size, many.over, many.shift()], [0, false, undefined]);
  const big = new Waiting();
  big.push("painel", "x".repeat(MAX_WAITING_CHARS + 1));
  assertEquals(big.over, true);
  big.shift();
  assertEquals(big.over, false);
});
