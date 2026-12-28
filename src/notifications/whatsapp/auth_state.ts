import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from "baileys";
import type { Store } from "../../store/mod.ts";
import { whatsappAuthCollection as whatsappAuth } from "../schema.ts";

/**
 * Baileys on first use (some 44 MB of the process): only the process that holds a WhatsApp session pays for it. Every
 * runtime import of it goes through here; the rest of the module takes only its types.
 */
export const loadBaileys = () => import("baileys");

/** Buffers survive the json column through Baileys' own replacer/reviver, as its file store does. */
const json = async () => {
  const { BufferJSON } = await loadBaileys();
  return {
    encode: (v: unknown): unknown => JSON.parse(JSON.stringify(v, BufferJSON.replacer)),
    decode: <T>(v: unknown): T => JSON.parse(JSON.stringify(v), BufferJSON.reviver),
  };
};

export interface StoreAuthState {
  state: AuthenticationState;
  saveCreds(): Promise<void>;
  /** Drops the whole session (logout): the next start pairs again. */
  clear(): Promise<void>;
}

/** The rows of a session in _whatsapp_auth, by key. */
export function sessionRows(store: Store, session: string) {
  const rows = store.collection(whatsappAuth);
  const row = (key: string) => rows.query().where("session", "equals", session).where("key", "equals", key).first();
  const read = async <T>(key: string): Promise<T | null> => {
    const r = await row(key);
    return r?.value == null ? null : (await json()).decode<T>(r.value);
  };
  const write = async (key: string, value: unknown) => {
    const { encode } = await json();
    const r = await row(key);
    // Encoded right at the write: the creds object goes on changing while the row is read.
    if (r) await rows.update(r.id, { value: encode(value) });
    else await rows.create({ session, key, value: encode(value) });
  };
  const remove = async (key: string) => {
    const r = await row(key);
    if (r) await rows.delete(r.id);
  };
  const clear = async () => {
    for (const r of await rows.query().where("session", "equals", session).all()) await rows.delete(r.id);
  };
  return { read, write, remove, clear };
}

/** Baileys AuthenticationState kept in _whatsapp_auth (one row per key of a session), through the app's store. */
export async function useStoreAuthState(store: Store, session: string): Promise<StoreAuthState> {
  const { initAuthCreds, proto } = await loadBaileys();
  const { read, write, remove, clear } = sessionRows(store, session);
  const creds = (await read<AuthenticationCreds>("creds")) ?? initAuthCreds();
  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          let v = await read<SignalDataTypeMap[T]>(`${type}-${id}`);
          if (type === "app-state-sync-key" && v) {
            v = proto.Message.AppStateSyncKeyData.fromObject(v as never) as unknown as SignalDataTypeMap[T];
          }
          if (v) out[id] = v;
        }
        return out;
      },
      set: async (data) => {
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, v] of Object.entries(entries ?? {})) {
            if (v) await write(`${type}-${id}`, v);
            else await remove(`${type}-${id}`);
          }
        }
      },
    },
  };
  return {
    state,
    saveCreds: () => write("creds", state.creds),
    clear: async () => {
      await clear();
      state.creds = initAuthCreds();
    },
  };
}
