import type { RecordAction } from "../engine/events.ts";

/** Messages one client may have waiting; above it the connection ends, and the client reconnects and reloads. */
export const MAX_WAITING = 1000;
/** The same limit in characters, for few but large records. */
export const MAX_WAITING_CHARS = 4 * 1024 * 1024;

/** The write behind a message, which lets a newer write of the same record take its place while it waits. */
export interface RecordChange {
  id: string;
  action: RecordAction;
  /** JSON of the record as the subscription sees it. */
  record: string;
}

/** A record message's data; PB's key order. */
export const changeData = (c: RecordChange): string => `{"record":${c.record},"action":"${c.action}"}`;

interface Message {
  name: string;
  data: string;
  change?: RecordChange;
}

/**
 * What a client that reads slower than it is sent to still has to get: only the newest state of each record per topic,
 * in the place of its first waiting message. Messages without a change (custom topics) are all kept.
 */
export class Waiting {
  size = 0;
  private chars = 0;
  private loose = 0;
  /** Per topic and record at most two messages: a delete, and what the record became when it was created again. */
  private readonly entries = new Map<string | number, Message[]>();

  get over(): boolean {
    return this.size > MAX_WAITING || this.chars > MAX_WAITING_CHARS;
  }

  push(name: string, data: string, change?: RecordChange): void {
    const key = change ? `${change.id}\0${name}` : ++this.loose;
    let kept = this.entries.get(key);
    if (!kept) this.entries.set(key, kept = []);
    const last = kept.at(-1)?.change?.action;
    if (change?.action === "delete") {
      while (kept.length) this.took(kept.pop()!);
    } else if (change && last && last !== "delete") {
      this.took(kept.pop()!);
      // The client never heard of the record: to it this is still the create.
      if (last === "create") data = changeData(change = { ...change, action: "create" });
    }
    kept.push({ name, data, change });
    this.size++;
    this.chars += data.length;
  }

  shift(): Message | undefined {
    for (const [key, kept] of this.entries) {
      const m = kept.shift()!;
      if (!kept.length) this.entries.delete(key);
      this.took(m);
      return m;
    }
  }

  clear(): void {
    this.entries.clear();
    this.size = this.chars = 0;
  }

  private took(m: Message): void {
    this.size--;
    this.chars -= m.data.length;
  }
}
