import type { CommentRef, FactoryStatus, Identity, ItemRef, Timestamp } from './common.ts';

export interface TrackerComment {
  ref: CommentRef;
  /** True for comments the factory itself posted. */
  byFactory?: boolean;
  author: Identity;
  body: string;
  at: Timestamp;
}

export interface TrackerItem {
  ref: ItemRef;
  title: string;
  /** Markdown. */
  body: string;
  author: Identity;
  labels: string[];
  /**
   * The person an automated author (an app acting for a console, say) opened this for, when the
   * tracker can tell the author is automated. Unset for items people opened themselves.
   */
  onBehalfOf?: string;
  state: 'open' | 'closed';
  createdAt: Timestamp;
  comments: TrackerComment[];
}

export interface WatchQuery {
  /** Opaque project or repository id in the tracker. */
  project: string;
  /** Only items carrying all of these labels. */
  labels?: string[];
}

export type TrackerEvent =
  | { type: 'item_ready'; item: ItemRef; at: Timestamp }
  | { type: 'item_updated'; item: ItemRef; at: Timestamp }
  | { type: 'comment_added'; item: ItemRef; comment: CommentRef; at: Timestamp };

export interface TrackerLink {
  kind: 'pull_request' | 'spec' | 'run';
  url: string;
  title?: string;
}

export interface NewItem {
  title: string;
  /** Markdown. */
  body: string;
  labels: string[];
  onBehalfOf?: string;
}

export interface Tracker {
  readonly id: string;

  /** Yields events until `signal` aborts. Webhook or polling is the adapter's choice. */
  watch(query: WatchQuery, signal: AbortSignal): AsyncIterable<TrackerEvent>;
  /** Open items matching the query right now, oldest first. For polling and restarts. */
  listOpen(query: WatchQuery): Promise<ItemRef[]>;
  getItem(item: ItemRef): Promise<TrackerItem>;
  comment(item: ItemRef, body: string): Promise<CommentRef>;
  setStatus(item: ItemRef, status: FactoryStatus): Promise<void>;
  /**
   * Opens a new item in `project` with these labels. With `onBehalfOf`, it records that person as
   * the one asking, read back as `TrackerItem.onBehalfOf`. Optional: trackers that can't open
   * items leave it out.
   */
  create?(project: string, input: NewItem): Promise<ItemRef>;
  /** Closes the item as completed. */
  close(item: ItemRef): Promise<void>;
  link(item: ItemRef, target: TrackerLink): Promise<void>;
  /** True when `handle` may decide gates on this item (for a code host: write access to the repo). */
  canApprove(item: ItemRef, handle: string): Promise<boolean>;
}
