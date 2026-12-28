import type { Doc, Req, Where } from "../core/types.ts";
import type { RequestInfo } from "../query/mod.ts";
import type { Query } from "../store/query.ts";

/** What engine reads and writes take and return. */

export interface FindArgs {
  collection: string;
  req: Req;
  where?: Where;
  /** Raw PB filter; compiled by the PB filter compiler and ANDed with where and access. */
  filter?: string;
  /** Values for the `{:name}` of filter: bound as SQL parameters, never made part of the filter's text. */
  params?: Record<string, unknown>;
  sort?: string;
  page?: number;
  perPage?: number;
  expand?: string;
  fields?: string;
  /** Back relations to count on each record ("orders_via_customer,..."): `item.count.orders_via_customer`. */
  count?: string;
  /** Skips access checks; for internal/system calls only. */
  overrideAccess?: boolean;
  /** Keeps hidden fields (passwordHash, tokenKey); auth needs them to verify credentials. */
  showHidden?: boolean;
  /** PB skipTotal: no COUNT query; totalItems and totalPages come back as -1. */
  skipTotal?: boolean;
  /** Overrides the PB request info `@request.*` reads (realtime passes its subscription's query and headers). */
  requestInfo?: Partial<Omit<RequestInfo, "auth">>;
}
export interface ListResult {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: Doc[];
}
export interface WriteArgs {
  collection: string;
  req: Req;
  data: Record<string, unknown>;
  overrideAccess?: boolean;
  /**
   * The guest routes only: a create without email and password, or the update that gives a guest both (it needs no
   * manage access nor old password). Rules, hooks and validation run as always.
   */
  guest?: boolean;
  /** Same as FindArgs.showHidden, for the returned doc. */
  showHidden?: boolean;
  /** PB expand/fields query params applied to the returned record, as on reads. */
  expand?: string;
  fields?: string;
}

/** An update of the record whose unique field `by` holds data's value, or a create when there is none. */
export interface UpsertArgs extends WriteArgs {
  by: string;
}

/** What updateWhere and removeWhere act on: a filter or a where that says something, and at most limit records. */
export interface ManyArgs extends Pick<FindArgs, "collection" | "req" | "where" | "filter" | "requestInfo"> {
  overrideAccess?: boolean;
  /** Up to 1000, the default. */
  limit?: number;
}
/** hasMore: others the caller may write still matched when the limit was reached. */
export interface UpdatedMany {
  updated: number;
  hasMore: boolean;
}
export interface DeletedMany {
  deleted: number;
  hasMore: boolean;
}

export type ByIdArgs = Omit<FindArgs, "where" | "filter" | "params" | "sort" | "page" | "perPage" | "requestInfo"> & {
  id: string;
};

export interface QueryArgs {
  collection: string;
  req: Req;
  query?: Query;
  overrideAccess?: boolean;
  showHidden?: boolean;
  expand?: string;
}
