import type { CommentRef, Identity, PullRequestRef, RepoRef, Timestamp } from './common.ts';

/** A local checkout the factory can read and write. */
export interface WorkingCopy {
  repo: RepoRef;
  /** Absolute path on the host. */
  path: string;
}

export interface CommitRef {
  sha: string;
  url?: string;
}

export interface OpenPullRequestInput {
  repo: RepoRef;
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
  labels?: string[];
}

export type ReviewVerdict = 'approved' | 'changes_requested' | 'commented';

export interface Review {
  author: Identity;
  verdict: ReviewVerdict;
  body: string;
  at: Timestamp;
}

/**
 * The combined state of the checks and statuses on a pull request's head. `unknown` when the
 * credentials may not read them, as with a token scoped too narrowly to see them.
 */
export type ChecksState = 'none' | 'pending' | 'passing' | 'failing' | 'unknown';

export interface PullRequestStatus {
  ref: PullRequestRef;
  state: 'open' | 'merged' | 'closed';
  headSha: string;
  baseBranch: string;
  /** `unknown` while the external system is still computing it. */
  mergeable: boolean | 'unknown';
  checks: ChecksState;
  /** Reviews in time order; gates read the latest verdict per reviewer. */
  reviews: Review[];
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface SourceControl {
  /** Registry id of this adapter. */
  readonly id: string;

  clone(repo: RepoRef, into: string, options?: { ref?: string; depth?: number }): Promise<WorkingCopy>;
  createBranch(copy: WorkingCopy, name: string, from?: string): Promise<void>;
  /** Commits all staged and unstaged changes, or only `paths` when given. */
  commit(copy: WorkingCopy, message: string, options?: { author?: Identity; paths?: string[] }): Promise<CommitRef>;
  /**
   * Pushes the branch to the same name. With `replace`, an existing remote branch is
   * overwritten; the core only asks for that on its own branches: one with no PR yet, or one
   * rebuilt on the current base after its change conflicted with it.
   */
  push(copy: WorkingCopy, branch: string, options?: { replace?: boolean }): Promise<void>;
  openPR(input: OpenPullRequestInput): Promise<PullRequestRef>;
  getPRStatus(pr: PullRequestRef): Promise<PullRequestStatus>;
  /**
   * Refuses (AdapterError `conflict`) if the head moved past `expectedHeadSha`, and with
   * `merge_conflict` if the change conflicts with the base branch.
   */
  merge(pr: PullRequestRef, options: { method: MergeMethod; expectedHeadSha: string }): Promise<CommitRef>;
  comment(pr: PullRequestRef, body: string): Promise<CommentRef>;
  /**
   * Merges `from` into `branch` on the remote: for a branch that collects several changes
   * before they reach `from`, to bring in what `from` gained since. Answers whether anything was
   * merged and the branch's head after. With AdapterError `merge_conflict` if the two conflict;
   * the branch is then left as it was. Optional, with `deleteBranch`: without both, every task
   * merges into the base branch directly.
   */
  updateBranch?(repo: RepoRef, branch: string, from: string): Promise<{ updated: boolean; sha: string }>;
  /** Deletes a branch on the remote; one that is already gone is not an error. */
  deleteBranch?(repo: RepoRef, branch: string): Promise<void>;
  /** Closes a pull request without merging it; one already closed or merged is left alone. */
  closePR?(pr: PullRequestRef): Promise<void>;
  /**
   * Stores files (screenshots from Verify, say) in a commit of their own under `ref`
   * (`refs/factory/...`), outside every branch, replacing what was there, and gives a link a
   * browser can show each one at. Optional: without it, the factory keeps no such files.
   */
  publishFiles?(repo: RepoRef, ref: string, files: PublishedFileInput[], message: string): Promise<PublishedFiles>;
}

/** A file to publish: its name in the commit, and where it is on this machine. */
export interface PublishedFileInput {
  name: string;
  hostPath: string;
}

export interface PublishedFiles {
  /** The commit that holds them. */
  commit: string;
  /** By name: a link a browser can show the file at. */
  urls: Record<string, string>;
}
