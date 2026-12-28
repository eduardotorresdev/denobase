import { randomBytes } from "node:crypto";
import { ApiError } from "../core/errors.ts";
import { bcryptJob } from "./bcrypt_thread.ts";

/** Cost from BCRYPT_COST env (default 10); tests set 4. */
export function bcryptCost(): number {
  return Number(Deno.env.get("BCRYPT_COST") ?? 10);
}
export function hashPassword(plain: string, cost: number = bcryptCost()): Promise<string> {
  return bcryptJob({ op: "hash", plain, cost }) as Promise<string>;
}
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  // What is no bcrypt hash (empty for OTP-only and guest accounts) matches nothing: no trip to the thread for it.
  if (typeof hash !== "string" || hash.length !== 60) return false;
  // Malformed hashes must fail closed, not throw. A full queue is not an answer about the password: it stays a 429.
  try {
    return await bcryptJob({ op: "compare", plain, hash }) as boolean;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return false;
  }
}

let dummy: Promise<string> | undefined;
/** A hash to verify against when there is no account, so a miss costs what a wrong password costs. */
export function dummyHash(): Promise<string> {
  return dummy ??= hashPassword(newTokenKey()).catch((e) => {
    // A refusal (the queue was full) is not kept: the next miss tries again.
    dummy = undefined;
    throw e;
  });
}
/** Random tokenKey; rotating it invalidates every JWT of the record. */
export function newTokenKey(): string {
  return randomBytes(32).toString("hex");
}
