import type { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import type { ViewQuery } from "../view/types.ts";
import type { Store } from "../store/mod.ts";

/** Payload-style where; operators map 1:1 to Payload so access fns read the same as in Payload docs. */
export type WhereOp = {
  equals?: unknown;
  not_equals?: unknown;
  in?: unknown[];
  not_in?: unknown[];
  like?: string;
  exists?: boolean;
  greater_than?: unknown;
  less_than?: unknown;
  /** Additive: PB filters need >=, <= and !~, which Payload also names this way. */
  greater_than_equal?: unknown;
  less_than_equal?: unknown;
  not_like?: string;
};
export type Where = { and?: Where[]; or?: Where[] } & { [path: string]: WhereOp | Where[] | undefined };

export type Doc = Record<string, unknown> & { id: string; created?: string; updated?: string };

/** Authenticated principal; collection tells superuser from users. */
export interface AuthUser {
  id: string;
  collection: string;
  record: Doc;
}

/** Per-request context passed to access fns and hooks; db is the active (possibly tx) handle. */
export interface Req {
  db: DatabaseSync;
  /** The app's one system store (injected at the root), for hooks and access fns that read or write records. */
  store: Store;
  user: AuthUser | null;
  isSuperuser: boolean;
  /** Free-form bag for hooks to pass data within one operation. */
  context: Record<string, unknown>;
}

export interface AccessArgs {
  req: Req;
  user: AuthUser | null;
  data?: Record<string, unknown>;
  id?: string;
}
/** LOCKED from a fn is a PB nil rule for this call, e.g. `({ id }) => id ? LOCKED : true` for "list open, view nil". */
export type AccessResult = boolean | Where | typeof LOCKED;
export type AccessFn = (args: AccessArgs) => AccessResult | Promise<AccessResult>;
/**
 * A PB nil rule: superusers only, non-superusers get 403. Same as leaving the op out of `access`; a fn returning
 * false is instead a PB rule that matched nothing (list 200 empty, view/update/delete 404, create 400).
 */
export const LOCKED: unique symbol = Symbol("denobase.access.locked");
export type CollectionAccess = AccessFn | typeof LOCKED;

export interface FieldAccess {
  read?: (args: AccessArgs & { doc?: Doc }) => boolean | Promise<boolean>;
  update?: (args: AccessArgs & { doc?: Doc }) => boolean | Promise<boolean>;
}

export interface FieldHookArgs {
  req: Req;
  value: unknown;
  data: Record<string, unknown>;
  originalDoc?: Doc;
  operation: Operation;
}
export type FieldHook = (args: FieldHookArgs) => unknown | Promise<unknown>;
export interface FieldHooks {
  beforeValidate?: FieldHook[];
  beforeChange?: FieldHook[];
  afterRead?: FieldHook[];
}

/** Opt-in text search index, kept by the migrations: `~` and `like` with 3+ letters stop reading the whole table. */
interface Searchable {
  searchable?: boolean;
}

interface BaseField {
  name: string;
  required?: boolean;
  unique?: boolean;
  /** Virtual fields are computed in hooks and never stored. */
  virtual?: boolean;
  /** Hidden fields never leave the server (password hash, tokenKey). */
  hidden?: boolean;
  defaultValue?: unknown;
  access?: FieldAccess;
  hooks?: FieldHooks;
  /**
   * Zod schema run after the type check, on the value the type check accepted. On a json field it also types
   * the value (z.infer). An issue may carry params.code to answer with that PB error code.
   */
  schema?: ZodType;
}
export type Field =
  | (BaseField & Searchable & { type: "text"; minLength?: number; maxLength?: number })
  | (BaseField & Searchable & { type: "email" })
  | (BaseField & { type: "number"; min?: number; max?: number; integer?: boolean })
  | (BaseField & { type: "checkbox" })
  | (BaseField & { type: "date" })
  | (BaseField & { type: "json" })
  | (BaseField & { type: "select"; options: string[]; hasMany?: boolean })
  | (BaseField & {
    type: "relationship";
    relationTo: string;
    hasMany?: boolean;
    /** PB's cascadeDelete: deleting the last record this field points at deletes this record too. */
    cascadeDelete?: boolean;
  })
  | (BaseField & {
    type: "file";
    /** More than 1 stores a list of names; PB's default is a single file. */
    maxSelect?: number;
    /** Bytes per file; PB's default is 5MB. */
    maxSize?: number;
    mimeTypes?: string[];
    /** Extra thumb sizes ("WxH") clients may ask for, besides PB's 100x100. */
    thumbs?: string[];
    /** Formats the field's thumbs may also be served in, by the request's Accept; on a tie the first listed wins. */
    thumbFormats?: ("webp" | "avif")[];
    /**
     * Lets clients send the file straight to S3 (POST /api/collections/:c/records/upload-url) and give the write a
     * ticket in its place. Needs settings.s3, and CORS for PUT on the bucket.
     */
    directUpload?: boolean;
    /** Downloads need a file token and pass the collection's read access. */
    protected?: boolean;
  });
export type FieldType = Field["type"];

export type Operation = "create" | "update" | "read" | "delete";

export interface HookArgs {
  req: Req;
  collection: CollectionConfig;
  operation: Operation;
  data: Record<string, unknown>;
  originalDoc?: Doc;
}
/** One record an afterChangeMany hook sees: what was sent, the record before (absent on create) and after. */
export interface ChangedItem {
  data: Record<string, unknown>;
  originalDoc?: Doc;
  doc: Doc;
}

export interface ChangeManyArgs {
  req: Req;
  collection: CollectionConfig;
  operation: "create" | "update";
  items: readonly ChangedItem[];
}

export type AfterChangeHook = (a: HookArgs & { doc: Doc }) => Doc | void | Promise<Doc | void>;
/** An afterChange hook for some fields: runs on create, and on an update that changed the stored value of one. */
export interface FieldsChangedHook {
  fields: readonly string[];
  run: AfterChangeHook;
}

export type Hooks = {
  beforeValidate?: ((a: HookArgs) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>)[];
  beforeChange?: ((a: HookArgs) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>)[];
  afterChange?: (AfterChangeHook | FieldsChangedHook)[];
  /**
   * After every create or update, once per write call with the records it wrote: one item for create and update, all
   * of them for updateMany. It cannot replace the records. A collection whose only after-write work is here (no
   * afterChange, no before hooks) lets updateMany write its rows in one statement.
   */
  afterChangeMany?: ((a: ChangeManyArgs) => void | Promise<void>)[];
  beforeRead?: ((a: { req: Req; collection: CollectionConfig; doc: Doc }) => Doc | void | Promise<Doc | void>)[];
  afterRead?: ((a: { req: Req; collection: CollectionConfig; doc: Doc }) => Doc | void | Promise<Doc | void>)[];
  /** doc is the record as the delete read it, before any of these hooks ran. */
  beforeDelete?: ((a: { req: Req; collection: CollectionConfig; id: string; doc: Doc }) => void | Promise<void>)[];
  afterDelete?: ((a: { req: Req; collection: CollectionConfig; id: string; doc: Doc }) => void | Promise<void>)[];
};

export interface IndexConfig {
  name?: string;
  fields: string[];
  unique?: boolean;
  /** Fields (of `fields`) indexed DESC, so a mixed ORDER BY (e.g. -a,b) is served by the index. */
  desc?: string[];
  /** Partial index predicate (raw SQLite, over the collection's own columns), e.g. "encerrada_em = ''". */
  where?: string;
}

export interface AuthConfig {
  /** Seconds; PB default 7 days is mirrored. */
  tokenExpiration?: number;
  otp?: {
    enabled: boolean;
    duration?: number;
    length?: number;
    /**
     * Opt-in (not PB): request-otp also takes `{ phone }`, looked up in this field, a text under a unique index. The
     * code goes by the notifications' `login` route. Whoever holds the phone signs in: write only checked numbers.
     */
    phoneField?: string;
  };
  /** PB authAlert: mail the record when it logs in from a new origin (ip + user agent). */
  authAlert?: { enabled: boolean };
  /** PB manageRule: who may set email/verified directly and change a password without oldPassword. */
  manage?: AccessFn;
  /**
   * Accounts without email or password (POST auth-as-guest), which become normal ones in place, same id
   * (POST upgrade-guest). Off by default. `maxPerHour`: how many one IP may create, 60 when unset.
   */
  guest?: boolean | { maxPerHour?: number };
}

export interface CollectionConfig {
  slug: string;
  /**
   * The slug this collection had before: the next migration renames its table instead of dropping it, and the
   * collectionId (file paths, tokens) stays the old one. Keep it while any database or stored file predates it.
   */
  renamedFrom?: string;
  /** Auth collections get email, password hash, tokenKey and verified columns implicitly. */
  auth?: boolean | AuthConfig;
  fields: Field[];
  access?: { read?: CollectionAccess; create?: CollectionAccess; update?: CollectionAccess; delete?: CollectionAccess };
  hooks?: Hooks;
  indexes?: IndexConfig[];
  /**
   * Accepts children in a create body under their back relation's name, `items_via_order: [{...}]`, as many as `max`
   * (100 when true) counting every depth: one transaction, each child created under its own collection's rules, hooks
   * and validation, and answered under `expand`. Off, PB's behaviour: an unknown key is ignored.
   */
  nestedCreate?: boolean | { max: number };
  /** Zod schema over the whole candidate record (after field checks), for rules spanning fields. */
  schema?: ZodType;
  /** View collection: rows come from this query (a SQL VIEW); fields are derived from it and writes refused. */
  view?: ViewQuery;
  /**
   * PB's id field when it is not the default 15 chars of [a-z0-9]: a client-chosen id must match it. With `generate`
   * a blank id is made by it (PB's autogeneratePattern); without `generate` or `autogenerate` the id is required on
   * create (PB's empty autogeneratePattern).
   */
  id?: IdConfig;
  /** One record only, with a fixed id, made from the defaults on first use: set by defineSingleton. */
  singleton?: true;
  /** Records older than this are deleted by the hourly cleanup job. */
  expire?: ExpireConfig;
}

/** A whole number of minutes, hours, days or weeks: "30m", "12h", "30d", "2w". */
export type ExpireAfter = `${number}${"m" | "h" | "d" | "w"}`;

/**
 * A record goes at the first hourly cleanup once `field` is more than `after` in the past ("0h" on a field that holds
 * the deadline itself). An empty date never expires.
 */
export interface ExpireConfig {
  /** A date field of the collection, or `created`/`updated`. */
  field: string;
  after: ExpireAfter;
  /** Only the records matching this expire. */
  where?: Where;
}

export interface IdConfig {
  min: number;
  max: number;
  pattern: RegExp;
  /** A blank id gets the default 15-char id. */
  autogenerate?: boolean;
  /** A blank id gets a fresh one from here, retried while it collides with an existing row. */
  generate?: () => string;
}
