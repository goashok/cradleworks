// The core's domain model (Build spec, section 4). Entities hold opaque references
// into external systems but no vendor-specific fields.

import type { AgentProfile, ExternalRef, GateName, Timestamp } from '@cradleworks/interfaces';

export type WorkItemState =
  | 'received'
  | 'specifying'
  | 'awaiting_spec_approval'
  /** A breakdown was approved: its proposed requests wait to be submitted, one at a time. */
  | 'broken_down'
  | 'planning'
  | 'in_progress'
  | 'awaiting_change_approval'
  | 'merged'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export type TaskState =
  | 'queued'
  | 'building'
  | 'verifying'
  | 'rework'
  | 'ready'
  | 'merged'
  | 'escalated'
  | 'budget_exceeded'
  | 'failed'
  | 'cancelled';

export type TaskSize = 'small' | 'medium' | 'large';

export type Station =
  | 'intake'
  | 'specify'
  | 'approve_spec'
  | 'plan'
  | 'build'
  | 'verify'
  | 'approve_change'
  | 'merge';

export type GateMode = 'human' | 'ai' | 'skipped';
export type GateVerdict = 'approved' | 'rejected';

export interface GateDecision {
  id: string;
  gate: GateName;
  /** Spec id for spec_approval, work item id for plan_check, task id for change_approval. */
  subjectId: string;
  mode: GateMode;
  decidedBy: string;
  verdict: GateVerdict;
  reason: string;
  at: Timestamp;
}

export interface SpecPointer {
  specId: string;
  version: number;
  approved: boolean;
}

export interface Task {
  id: string;
  specId: string;
  title: string;
  dependsOn: string[];
  size: TaskSize;
  description?: string;
  /** Knowledge the plan chose for it, given to its implementer, tester and reviewer: `skill:x`, `rule:<id>`, `repo:x`. */
  uses?: string[];
  state: TaskState;
  branch?: string;
  pr?: ExternalRef;
  /** Verify → Build loops so far; escalates past the work item's limit. */
  reworkLoops: number;
  /** Rework requested at the change gate; not limited. */
  gateReworks: number;
  /** Extra loops a human granted after an escalation. */
  extraLoops: number;
  changeApproved: boolean;
  /** State to return to when an exceeded budget is extended. */
  resumeState?: 'building' | 'verifying';
  /** Set when the change conflicted with its base: the next build starts from the current base, not the old branch. */
  rebuildOnBase?: boolean;
  /** Protected files the change touches: the change gate waits for a person and nothing merges it automatically. */
  protectedPaths?: string[];
  /** Model spend on this task so far, every attempt and agent together. */
  spentUsd: number;
  /** The task's spend limit, when someone raised it above the project's `per_task_usd`. */
  budgetUsd?: number;
  mergedSha?: string;
  lastReason?: string;
  /**
   * What people told the agents about this task after the spec was approved: retry notes and
   * reasons for sending a change back. Every later build and review reads them; they hold over
   * the task and the spec where they differ.
   */
  personNotes?: { by: string; note: string; at: string }[];
  /** The latest Verify result, the basis for rework feedback and the change gate. */
  evidence?: Evidence;
  /** Project the task changes, when it isn't the work item's own. */
  repo?: string;
  /** The tester agent's tests, written from the spec before it saw the diff. */
  acceptanceTests?: { runId: string; files: string[]; patch: string };
  /** Times the implementer's dispute of the acceptance tests was reviewed: at most once. */
  testDisputes?: number;
  /** The screenshots from the latest Verify that saved any. */
  screenshots?: { runId: string; ref: string; commit: string; shots: Screenshot[] };
  /**
   * The final check of the whole feature in one repository: its branch is the work item's
   * branch, its pull request goes from there into the base branch, and a person approves it.
   */
  feature?: boolean;
}

/** One screenshot a test saved: `criterion-2-cancel-disabled.png` is about acceptance criterion 2. */
export interface Screenshot {
  file: string;
  /** Where a browser can show it. */
  url: string;
  bytes: number;
  /** The acceptance criterion it shows, by number, when its name says so. */
  criterion?: number;
  /** Its name in words: `cancel disabled`. */
  caption: string;
}

/** What Verify found for one commit of a task (Build spec, section 4). */
export interface Evidence {
  /** The verify run that produced it. */
  runId: string;
  /** The commit that was verified; a merge is refused if the PR head has moved. */
  sha: string;
  checks: CheckResult[];
  ci: CiResult;
  review?: ReviewResult;
  /** The git tree of `.factory/` on the base branch when it ran: which factory config judged it. */
  factoryConfig?: string;
  /** The project's agent checks (`verify.agent_checks`), in config order. */
  agentChecks?: AgentCheckResult[];
  /**
   * The change as verified, kept only when a task in another repository depends on this one,
   * so that task can see what it builds on. At most 100,000 characters.
   */
  change?: { patch: string; truncated?: boolean };
  /** Related repositories started while the tests ran (`verify.services`), and the commit of each. */
  services?: ServiceRun[];
  verdict: VerifyVerdict;
  /** One line, for status and the event log. */
  reason: string;
  costUsd: number;
  verifiedAt: Timestamp;
}

export type VerifyVerdict = 'pass' | 'rework' | 'escalate';

/** A related repository Verify started for the tests, from its own checkout. */
export interface ServiceRun {
  repo: string;
  /** The branch it was checked out from, and the commit that was there. */
  ref: string;
  commit: string;
  /** How long it took to answer, the last time it started. */
  readyMs?: number;
  /** The end of its output, for the run log; not kept in the evidence. */
  outputTail?: string;
}

export interface CheckResult {
  /** The stack command's name: build, test, lint, or a project-defined one. */
  name: string;
  command: string;
  outcome: 'passed' | 'failed' | 'timed_out' | 'skipped';
  exitCode?: number;
  durationMs: number;
  /** The last lines of output, for rework feedback. */
  outputTail?: string;
  /** Passed only when run a second time. */
  flaky?: boolean;
}

export interface CiResult {
  state: 'passed' | 'failed' | 'timed_out' | 'none' | 'not_configured' | 'skipped' | 'error';
  runs: Array<{ id: string; url: string; state: string; failedJobs: string[] }>;
  /** Log tails of failed jobs. */
  failureLogs?: string;
  note?: string;
}

export interface ReviewResult {
  verdict: VerifyVerdict;
  risk: 'low' | 'medium' | 'high';
  reasons: string[];
  model: string;
  /** Reasons that name the team rule they rest on: given back to the implementer with the rule. */
  citations?: Citation[];
}

/** A reason that rests on a team rule: which rule (`rule:<id>`), and where in the change. */
export interface Citation {
  rule?: string;
  file?: string;
  reason: string;
}

/** One agent check's verdict: a reviewer with one focus, given a skill. */
export interface AgentCheckResult extends ReviewResult {
  name: string;
  skill: string;
  /** Whether its verdict counted toward Verify's; otherwise it was only reported. */
  blocking: boolean;
  /** Why a check set to block ran as advisory, e.g. it has no known-bad drill cases. */
  advisoryReason?: string;
  /** Set when it gave no verdict: its run failed, its verdict couldn't be read, or it reached its ceiling. */
  couldNotCheck?: string;
  costUsd: number;
}

export type RunOutcome = 'succeeded' | 'failed' | 'stopped' | 'timed_out' | 'limit_reached';

export interface Run {
  id: string;
  /** Task id, or the work item id for work-item-level stations. */
  subjectId: string;
  station: Station;
  agentProfile?: AgentProfile;
  startedAt: Timestamp;
  endedAt?: Timestamp;
  outcome?: RunOutcome;
}

/** One request a breakdown proposes, opened as an item of its own when someone submits it. */
export interface BreakdownItem {
  /** Its number in the breakdown, from 1, as `/submit <n>` names it. */
  n: number;
  title: string;
  /** The request as it will be opened: Markdown, naming the code it changes or replaces. */
  body: string;
  /** Numbers of the items that must have merged before this one starts. */
  dependsOn: number[];
  size: TaskSize;
  submitted?: { item: ExternalRef; by: string; at: Timestamp };
}

/** A request split into smaller ones: what the factory proposes instead of building. */
export interface Breakdown {
  version: number;
  /** What the breakdown agent found, and how the items fit together. */
  summary: string;
  items: BreakdownItem[];
  approved: boolean;
}

export interface WorkItem {
  id: string;
  /**
   * `breakdown`: the request is split into proposed requests, and nothing is built; each is
   * submitted as an item of its own. Unset: the request is built.
   */
  kind?: 'breakdown';
  breakdown?: Breakdown;
  source: ExternalRef;
  requester: string;
  projectId: string;
  title: string;
  state: WorkItemState;
  /** State to return to when unblocked. */
  blockedFrom?: WorkItemState;
  blockedReason?: string;
  maxReworkLoops: number;
  /** Branch the work starts from and merges into, when not the project's default. */
  baseBranch?: string;
  /**
   * The work item's own branch, in each repository its tasks change: tasks merge into it, and
   * the whole feature merges from it into the base branch once a person approves it.
   */
  featureBranch?: { name: string; repos: string[] };
  spec?: SpecPointer;
  /** Questions the spec agent asked; it asks one round at most. */
  specQuestions?: string[];
  /** Plan awaiting the plan check; moved to `tasks` once approved. */
  proposedTasks: Task[];
  /** Steps the latest plan leaves for a person after the work merges, such as publishing a release. */
  followUps?: string[];
  /** Who said the follow-ups are done, and when. */
  followUpsDone?: { by: string; at: Timestamp };
  /** Model spend on the work item so far, its own agents and its tasks'. */
  spentUsd: number;
  tasks: Task[];
  gateDecisions: GateDecision[];
  runs: Run[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** Number of events folded into this state. */
  version: number;
  endReason?: string;
}

export const TERMINAL_WORK_ITEM_STATES: ReadonlySet<WorkItemState> = new Set(['merged', 'failed', 'cancelled']);
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set(['merged', 'failed', 'cancelled']);
