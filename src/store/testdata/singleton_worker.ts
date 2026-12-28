import { openDb } from "../../core/db.ts";
import { createStore } from "../mod.ts";
import { sg_race } from "./singleton.ts";

/** Says it is up, then on the db path it is sent uses the singleton for the first time and answers what it got. */
const scope = self as unknown as { onmessage: (m: MessageEvent<string>) => void; postMessage(v: unknown): void };
scope.onmessage = async (m) => {
  const db = openDb(m.data);
  try {
    const all = await Promise.all(Array.from({ length: 5 }, () => createStore(db).singleton(sg_race).get()));
    scope.postMessage(all.map((r) => [r.id, r.created, r.fee]));
  } catch (e) {
    scope.postMessage(String(e));
  } finally {
    db.close();
  }
};
scope.postMessage("up");
