import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../core/db.ts";

/** PB's pb_data: where the db lives by default (env DB_PATH overrides). */
export const DEFAULT_DB = "pb_data/data.db";

/** PocketBase core.DefaultInstallerEmail. */
export const INSTALLER_EMAIL = "__pbinstaller@example.com";

/** The dir holding the db file, or null for a bare file name (then there is no pb_data dir to own). */
export function dataDirOf(path: string): string | null {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
}

/** A command's db (--db, DB_PATH or pb_data) and its dir: `own` when there is one, `dir` to put files beside it. */
export function dbPlace(flag?: string) {
  const path = flag ?? Deno.env.get("DB_PATH") ?? DEFAULT_DB;
  const own = dataDirOf(path) ?? undefined;
  return { path, own, dir: own ?? "." };
}

/** Runs fn on SIGINT and SIGTERM (Windows only has the first). */
export function onStop(fn: () => void): void {
  Deno.addSignalListener("SIGINT", fn);
  if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", fn);
}

export function openFileDb(path = dbPlace().path): DatabaseSync {
  const dir = dataDirOf(path);
  if (dir) Deno.mkdirSync(dir, { recursive: true });
  return openDb(path);
}
