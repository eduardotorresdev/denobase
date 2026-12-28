/// <reference lib="deno.worker" />
/** The password thread (bcrypt_thread.ts): one bcrypt job per message. */
import { type BcryptRequest, type BcryptResponse, runBcrypt } from "./bcrypt_thread.ts";

self.onmessage = async (e: MessageEvent<BcryptRequest>) => {
  const { id, job } = e.data;
  let out: BcryptResponse;
  try {
    out = { id, ok: true, value: await runBcrypt(job) };
  } catch (err) {
    out = { id, ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  self.postMessage(out);
};
