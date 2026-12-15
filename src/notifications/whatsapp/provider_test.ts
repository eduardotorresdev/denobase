import { EventEmitter } from "node:events";
import { assertEquals } from "@std/assert";
import type { UserFacingSocketConfig, WASocket, WAVersion } from "baileys";
import { createApp } from "../../app.ts";
import { MemoryMailer } from "../../auth/mailer.ts";
import { registerCollections } from "../../core/registry.ts";
import { superusers } from "../../core/superusers.ts";
import { dbWith } from "../../testing/mod.ts";
import { notificationCollections } from "../collections.ts";
import { whatsappAuthCollection } from "../schema.ts";
import type { ProviderEvents, ProviderStatus } from "../types.ts";
import { toReply, type WhatsAppWebOptions, WhatsAppWebProvider } from "./provider.ts";

registerCollections(...notificationCollections);

Deno.test("toReply quotes the message with its author and mentions it", () => {
  const { content, quoted } = toReply({
    to: "120363000000000000@g.us",
    text: "@5511999998888 Tem *3* peças.",
    quotedId: "ABC",
    quotedAuthor: "123456@lid",
    quotedText: "quantas peças?",
    mentions: ["123456@lid"],
  });
  assertEquals(content, { text: "@5511999998888 Tem *3* peças.", mentions: ["123456@lid"], linkPreview: null });
  assertEquals(quoted.key, {
    remoteJid: "120363000000000000@g.us",
    id: "ABC",
    fromMe: false,
    participant: "123456@lid",
  });
  assertEquals(quoted.message?.conversation, "quantas peças?");
});

// A fake socket: the provider only needs ev, end and user from it until "open".
function harness(opts: Partial<WhatsAppWebOptions> = {}) {
  const configs: UserFacingSocketConfig[] = [];
  const socks: EventEmitter[] = [];
  const states: ProviderStatus[] = [];
  /** What the provider asked of the socket once connected: [method, ...args]. */
  const calls: unknown[][] = [];
  const makeSocket = (config: UserFacingSocketConfig) => {
    configs.push(config);
    const ev = new EventEmitter();
    socks.push(ev);
    return {
      ev,
      end: () => {},
      user: { id: "5511000000000:1@s.whatsapp.net" },
      readMessages: (keys: unknown) => (calls.push(["readMessages", keys]), Promise.resolve()),
      sendMessage: (jid: string, content: unknown) => (
        calls.push(["sendMessage", jid, content]), Promise.resolve({ key: { id: "SENT1" } })
      ),
    } as unknown as WASocket;
  };
  const events: ProviderEvents = { receipt: () => {}, inbound: () => {}, status: (_, s) => void states.push(s) };
  const open = async () => {
    const cs = [superusers, ...notificationCollections];
    const app = createApp({ db: await dbWith(cs), mailer: new MemoryMailer(), collections: cs, adminUiDir: false });
    const wa = new WhatsAppWebProvider(app.store, { reconnectMs: 10, makeSocket, ...opts });
    await wa.start(events);
    const rows = () => app.store.collection(whatsappAuthCollection).query().all();
    return { wa, rows };
  };
  const close = (statusCode: number) =>
    socks.at(-1)!.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: Object.assign(new Error("Connection Failure"), { output: { statusCode } }) },
    });
  // creds.update makes the provider write the session's creds row.
  const saveCreds = (rows: () => Promise<unknown[]>) => {
    socks.at(-1)!.emit("creds.update", {});
    return until(async () => (await rows()).length === 1);
  };
  const connect = () => socks.at(-1)!.emit("connection.update", { connection: "open" });
  return { configs, states, calls, open, close, saveCreds, connect };
}

async function until(ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not reached");
}

const fetched = (version: WAVersion) => () => Promise.resolve({ version });

Deno.test("whatsapp: the fetched WhatsApp Web version goes to the socket, fetched once across reconnects", async () => {
  let calls = 0;
  const fetchVersion = () => (calls++, Promise.resolve({ version: [2, 3000, 1058029178] as WAVersion }));
  const h = harness({ fetchVersion });
  const { wa } = await h.open();
  try {
    assertEquals(h.configs[0].version, [2, 3000, 1058029178]);
    h.close(405);
    await until(() => h.configs.length === 2);
    assertEquals(h.configs[1].version, [2, 3000, 1058029178]);
    assertEquals(calls, 1);
  } finally {
    await wa.stop();
  }
});

Deno.test("whatsapp: a failed version fetch falls back to Baileys' default", async () => {
  const warn = console.warn;
  console.warn = () => {};
  const h = harness({ fetchVersion: () => Promise.resolve({ version: [2, 3000, 1], error: new Error("offline") }) });
  const { wa } = await h.open();
  try {
    assertEquals(h.configs[0].version, undefined);
  } finally {
    console.warn = warn;
    await wa.stop();
  }
});

Deno.test("whatsapp: an explicit socket.version wins over the fetched one", async () => {
  const h = harness({ fetchVersion: fetched([2, 3000, 9]), socket: { version: [2, 3000, 7] } });
  const { wa } = await h.open();
  try {
    assertEquals(h.configs[0].version, [2, 3000, 7]);
  } finally {
    await wa.stop();
  }
});

Deno.test("whatsapp: a 405 records the code and reconnects", async () => {
  const h = harness({ fetchVersion: fetched([2, 3000, 1]) });
  const { wa } = await h.open();
  try {
    h.close(405);
    assertEquals(wa.status().state, "disconnected");
    assertEquals(wa.status().code, 405);
    await until(() => h.configs.length === 2);
  } finally {
    await wa.stop();
  }
});

Deno.test("whatsapp: a 440 (session opened elsewhere) does not reconnect nor clear the auth", async () => {
  const h = harness({ fetchVersion: fetched([2, 3000, 1]) });
  const { wa, rows } = await h.open();
  try {
    await h.saveCreds(rows);
    h.close(440);
    assertEquals(wa.status(), { state: "disconnected", code: 440, error: "session opened elsewhere" });
    await new Promise((r) => setTimeout(r, 100));
    assertEquals(h.configs.length, 1);
    assertEquals((await rows()).length, 1);
  } finally {
    await wa.stop();
  }
});

Deno.test("whatsapp: a 401 (logged out from the phone) still clears the auth", async () => {
  const h = harness({ fetchVersion: fetched([2, 3000, 1]) });
  const { wa, rows } = await h.open();
  try {
    await h.saveCreds(rows);
    h.close(401);
    // logged_out is brief: the provider reconnects at once to pair again.
    await until(() => h.states.some((s) => s.state === "logged_out"));
    assertEquals(h.states.find((s) => s.state === "logged_out")?.code, 401);
    assertEquals((await rows()).length, 0);
  } finally {
    await wa.stop();
  }
});

Deno.test("whatsapp: read marks the messages read and react sends the emoji, both on the received keys", async () => {
  const h = harness();
  const { wa } = await h.open();
  await until(() => h.configs.length === 1);
  h.connect();
  await until(() => h.states.at(-1)?.state === "connected");
  await wa.read("5511988887777", ["A1", "A2"]);
  await wa.read("120363000000000000@g.us", ["G1"], "99@lid");
  await wa.read("5511988887777", []);
  const r = await wa.react("5511988887777@s.whatsapp.net", "A1", "👀");
  await wa.react("5511988887777", "A1", "");
  const pv = { remoteJid: "5511988887777@s.whatsapp.net", fromMe: false, participant: undefined };
  assertEquals(h.calls, [
    ["readMessages", [{ ...pv, id: "A1" }, { ...pv, id: "A2" }]],
    ["readMessages", [{ remoteJid: "120363000000000000@g.us", id: "G1", fromMe: false, participant: "99@lid" }]],
    ["sendMessage", pv.remoteJid, { react: { text: "👀", key: { ...pv, id: "A1" } } }],
    ["sendMessage", pv.remoteJid, { react: { text: "", key: { ...pv, id: "A1" } } }],
  ]);
  assertEquals(r.externalId, "SENT1");
  await wa.stop();
});
