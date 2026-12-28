import { backup, type DatabaseSync } from "node:sqlite";
import { dbPath, runTask } from "../workers/mod.ts";
import archiveTask, { type ArchiveInput } from "./tasks/archive.ts";
import type { ExtractInput } from "./tasks/extract.ts";
import { type BackupInfo, listBackups, pruneBackups, writeBackup } from "./store.ts";
import { validKey } from "./name.ts";
import { CurrentStorage } from "../files/current.ts";
import { type BlobInfo, type BlobObject, type BlobRange, type BlobStore, FsStorage } from "../files/storage.ts";
import type { S3Config } from "../settings/model.ts";
import { swapDataDir, TRASH_DIR } from "./restore.ts";
import { openDb } from "../core/db.ts";
import { pauseReader, resumeReader } from "../sql/reader.ts";
import { sweepRestored } from "../queue/table.ts";
import { withMarker } from "../queue/restore_marker.ts";
import type { JobCtx } from "../queue/types.ts";

export { isZip } from "./archive.ts";
export { backupName, validKey } from "./name.ts";
export type { BackupInfo } from "./store.ts";
export { autoBackups, BACKUP_JOB, backupJobs, BACKUPS_KEY, MANUAL_BACKUP, RESTORE_JOB } from "./auto.ts";

/**
 * PB-style backups over pb_data, zips kept in pb_data/backups or in the bucket settings.backups.s3 names (`use`, run
 * on every settings change). One backup or restore at a time across every process: both are jobs of the queue under
 * the dedupe key `backups` (§8); this class does the work where the job runs.
 */
export class Backups {
  readonly dir: string;
  /** Behind a CurrentStorage so a settings save swaps the backend; a run in flight finishes where it started. */
  readonly #current: CurrentStorage;
  /** The config a worker rebuilds the same backend from (null: the local dir). */
  #s3: S3Config | null = null;
  /** PB carries pb_data/storage only while files are local; with settings.s3 on it is not the files. */
  #filesLocal = true;
  /** settings.backups.includeAuxiliary: logs and traces only, so off by default; a restore without it starts empty. */
  #withAux = false;

  constructor(
    readonly dataDir: string,
    readonly db: DatabaseSync,
    readonly auxDb: DatabaseSync,
    /** Runs after a restore swapped pb_data; PB restarts the process (see serve). */
    readonly onRestored: () => void,
  ) {
    this.dir = `${dataDir}/backups`;
    this.#current = new CurrentStorage(new FsStorage(this.dir));
  }

  get #blobs(): BlobStore {
    return this.#current.target;
  }

  /**
   * Applies settings: settings.backups.s3 picks the store, settings.s3 whether storage/ goes in the zip,
   * settings.backups.includeAuxiliary whether auxiliary.db does.
   */
  use(backupsS3: S3Config, filesS3: S3Config, includeAuxiliary = false): void {
    this.#s3 = backupsS3.enabled ? structuredClone(backupsS3) : null;
    this.#current.use(backupsS3);
    this.#filesLocal = !filesS3.enabled;
    this.#withAux = includeAuxiliary;
  }

  list(): Promise<BackupInfo[]> {
    return listBackups(this.#blobs);
  }
  exists(key: string): Promise<boolean> {
    return this.stat(key).then((s) => s !== null, () => false);
  }
  /** The zip as a stream; null when absent. */
  get(key: string, opts?: { range?: BlobRange }): Promise<BlobObject | null> {
    return this.#blobs.get(key, opts);
  }
  /** Size and mod time, for Range and conditional downloads; null when absent. */
  async stat(key: string): Promise<BlobInfo | null> {
    return validKey(key) ? await this.#blobs.stat(key) : null;
  }
  delete(key: string): Promise<void> {
    return this.#blobs.delete(key);
  }
  /** Never overwrites: a taken key fails. */
  upload(key: string, data: Uint8Array | ReadableStream<Uint8Array>): Promise<void> {
    return writeBackup(this.#blobs, key, data);
  }

  /**
   * Zips pb_data into `key`: here when a job runs it (`ctx`, the heavy executor), else in a thread of its own (a
   * manual backup, on the serve). `prune` then keeps the newest maxKeep zips with that prefix. Callers hold the
   * `backups` key, which keeps it to one at a time.
   */
  async create(
    key: string,
    prune?: { prefix: string; maxKeep: number },
    ctx?: Pick<JobCtx, "span" | "record">,
  ): Promise<void> {
    const dbs: Record<string, DatabaseSync> = this.#withAux
      ? { "data.db": this.db, "auxiliary.db": this.auxDb }
      : { "data.db": this.db };
    const input: ArchiveInput = {
      dataDir: this.dataDir,
      dbPaths: {},
      store: { dir: this.dir, s3: this.#s3 },
      key,
      includeStorage: this.#filesLocal,
      prune,
    };
    // An in-memory db only exists on this connection, so it is copied to a file here first.
    let tmp: string | undefined;
    try {
      for (const [name, db] of Object.entries(dbs)) {
        let path = dbPath(db);
        if (!path) {
          tmp ??= await Deno.makeTempDir();
          await backup(db, path = `${tmp}/${name}`);
        }
        input.dbPaths[name] = path;
      }
      if (ctx) await archiveTask(input, ctx);
      else await runTask(new URL("./tasks/archive.ts", import.meta.url), input);
    } finally {
      if (tmp) await Deno.remove(tmp, { recursive: true });
    }
  }

  /**
   * PB RestoreBackup: download the zip into pb_data's trash dir (streamed, so S3 works the same as local), extract it
   * next to pb_data, sweep its _jobs, swap it in, then restart: the open db handles still point at the old files.
   * While it runs the `.restoring` marker tells every other node to stop and go (§16 N6); it is removed before the
   * restart, which the other nodes also see through data.db's inode.
   */
  async restore(key: string, owner = `restore:${Deno.pid}`): Promise<void> {
    const marker = { owner, pid: Deno.pid, host: Deno.hostname(), started: Date.now(), key };
    await withMarker(this.dataDir, marker, async () => {
      const id = Date.now();
      const trash = `${this.dataDir}/${TRASH_DIR}`;
      const zip = `${trash}/pb_restore_${id}.zip`;
      const extracted = `${trash}/pb_restore_${id}`;
      await Deno.mkdir(trash, { recursive: true });
      try {
        const obj = await this.get(key);
        if (!obj) throw new Error(`backup ${key} not found`);
        await Deno.writeFile(zip, obj.body, { createNew: true });
        const input: ExtractInput = { zip, dir: extracted };
        // Inflating is CPU-heavy and runs on the serve: a thread of its own, which holds no db connection.
        await runTask(new URL("./tasks/extract.ts", import.meta.url), input);
        // Nothing pending or running when the zip was taken runs again (the backup itself, old sends).
        if (await Deno.stat(`${extracted}/data.db`).then(() => true, () => false)) {
          const restored = openDb(`${extracted}/data.db`);
          try {
            sweepRestored(restored, Date.now());
          } finally {
            restored.close();
          }
        }
      } catch (e) {
        await Deno.remove(extracted, { recursive: true }).catch(() => {});
        throw e;
      } finally {
        await Deno.remove(zip).catch(() => {});
      }
      // The reader thread lets go of the old files, and opens none of the new ones: the process restarts on them.
      await pauseReader(this.db);
      try {
        await swapDataDir(this.dataDir, extracted, id);
      } catch (e) {
        resumeReader(this.db);
        throw e;
      }
    });
    this.onRestored();
  }

  /** PB autobackup pruning: keep the newest `maxKeep` keys with the given prefix. */
  async prune(prefix: string, maxKeep: number): Promise<void> {
    await pruneBackups(this.#blobs, prefix, maxKeep);
  }
}
