import { stamp } from "../core/time.ts";
import type { BlobBody, BlobStore } from "../files/storage.ts";

export interface BackupInfo {
  key: string;
  size: number;
  modified: string;
}

const ZIP = { type: "application/zip" };

/** Lists a backups BlobStore's zips: only the top level, never the FsStorage sidecars or a zip being written. */
export async function listBackups(store: BlobStore): Promise<BackupInfo[]> {
  const out: BackupInfo[] = [];
  for await (const b of store.list("")) {
    if (b.key.includes("/")) continue;
    out.push({ key: b.key, size: b.size, modified: stamp(b.modified) });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** Puts a zip under key, refusing a taken one (PB never overwrites a backup). */
export async function writeBackup(store: BlobStore, key: string, body: BlobBody): Promise<void> {
  if (await store.stat(key)) {
    if (body instanceof ReadableStream) await body.cancel();
    throw new Error(`backup ${key} already exists`);
  }
  await store.put(key, body, ZIP);
}

/** PB autobackup pruning: keep the newest `maxKeep` zips with the prefix; returns how many went. */
export async function pruneBackups(store: BlobStore, prefix: string, maxKeep: number): Promise<number> {
  if (maxKeep <= 0) return 0;
  const auto = (await listBackups(store)).filter((b) => b.key.startsWith(prefix));
  auto.sort((a, b) => b.modified.localeCompare(a.modified) || b.key.localeCompare(a.key));
  const old = auto.slice(maxKeep);
  for (const b of old) await store.delete(b.key);
  return old.length;
}
