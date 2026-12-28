import { assertEquals, assertNotEquals } from "@std/assert";
import { normalizeMessage, shapeOf } from "./fingerprint.ts";

Deno.test("normalizeMessage: what varies between two occurrences goes, the rest stays", () => {
  const same: [string, string][] = [
    [`payment ${crypto.randomUUID()} timed out after 31ms`, `payment ${crypto.randomUUID()} timed out after 5207ms`],
    ["order k3j9x0a1b2c3d4e not found", "order abcdefghijklmno not found"],
    ["Cannot read properties of undefined (reading 'x1')", "Cannot read properties of undefined (reading 'name')"],
    [`can't find 'ana' here`, `can't find 'it's bob' here`],
    ['bad "a b"', 'bad "'],
    ["fetch https://api.x.io/v1/orders/77?k=1 failed", "fetch https://api.x.io/v2/customers failed"],
    ["ids 1, 2, 3", "ids 9"],
    ["blob 9f86d081884c7d65 missing", "blob 01ARZ3NDEKTSV4RRFFQ69G5FAV missing"],
  ];
  for (const [a, b] of same) assertEquals(normalizeMessage(a), normalizeMessage(b), `${a} | ${b}`);
  assertNotEquals(normalizeMessage("order 5 not found"), normalizeMessage("customer 5 not found"));
  assertNotEquals(
    normalizeMessage("fetch https://a.io/x failed"),
    normalizeMessage("fetch https://b.io/x failed"),
  );
  assertEquals(
    normalizeMessage("UNIQUE constraint failed: orders.code"),
    "UNIQUE constraint failed: orders.code",
  );
});

Deno.test("shapeOf: the frame is the app's own code, without its line; the message is redacted", () => {
  const e = new TypeError("mail to ana@x.io failed, token=abc123");
  e.stack = [
    "TypeError: x",
    "    at query (https://jsr.io/@denobase/denobase/0.9.2/src/store/sqlite.ts:36:10)",
    "    at Object.all (file:///srv/app/node_modules/lib/index.js:3:1)",
    "    at async charge (file:///srv/app/src/pay.ts:42:7)",
    "    at file:///srv/app/main.ts:1:1",
  ].join("\n");
  const s = shapeOf(e);
  assertEquals([s.type, s.frame, s.place], [
    "TypeError",
    "charge file:///srv/app/src/pay.ts",
    "file:///srv/app/src/pay.ts:42",
  ]);
  assertEquals(s.message, "mail to [email] failed, token=[redacted]");
});

Deno.test("shapeOf: no app frame falls back to the first file, and a thrown value that is no Error has none", () => {
  const e = new Error("x");
  e.stack = "Error: x\n    at all (node:sqlite:1:1)\n    at query (https://jsr.io/x/y.ts:36:10)";
  assertEquals(shapeOf(e).place, "https://jsr.io/x/y.ts:36");
  assertEquals(shapeOf("boom 7"), { type: "string", message: "boom 7", pattern: "boom <n>", frame: "", place: "" });
});
