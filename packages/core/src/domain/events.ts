// Every change to a work item is one of these events, appended to the work item's stream.
// Agent-level events (tool calls, usage) go to each run's own stream instead.

import type { AgentProfile, ExternalRef, GateName, Timestamp } from '@cradleworks/interfaces';
import type { Evidence, GateMode, GateVerdict, RunOutcome, Screenshot, Station, TaskSize } from './types.ts';

interface Base {
  at: Timestamp;
}

export interface PlannedTask {
  taskId: string;
  title: string;
  dependsOn: string[];
  size: TaskSize;
  /** Markdown: what to change and how to tell it is done. */
  description?: string;
  /** Project the task changes, when it isn't the work item's own (a related repo). */
  repo?: string;
  /** Knowledge the plan chose for it: `skill:x`, `rule:<id>`, `repo:x`. */
  uses?: string[];
}

/** The final check of the whole feature in one repository, added once every task has merged. */
export interface FeatureTask {
  taskId: string;
  title: string;
  description: string;
  /** Project, when it isn't the work item's own. */
  repo?: string;
  branch: string;
  pr: ExternalRef;
  /** The feature tasks of repositories that merge before this one. */
  dependsOn: string[];
  /** Every task's acceptance tests in this repository, run together. */
  acceptanceTests?: { runId: string; files: string[]; patch: string };
  /** Protected files the tasks changed: the feature then waits for a person to merge it. */
  protectedPaths?: string[];
}

export type WorkItemEvent =
  | (Base & {
      type: 'work_item_received';
      workItemId: string;
      source: ExternalRef;
      requester: string;
      projectId: string;
      title: string;
      maxReworkLoops: number;
      /** Branch the work starts from and merges into; default the project's. */
      baseBranch?: string;
      /** `breakdown`: the request is split into proposed requests, not built. */
      kind?: 'breakdown';
    })
  /** The breakdown agent's proposed requests, a new version each time it is sent back. */
  | (Base & { type: 'breakdown_drafted'; version: number; summary: string; items: Array<{ title: string; body: string; dependsOn: number[]; size: TaskSize }> })
  /** One proposed request of an approved breakdown, opened as an item of its own. */
  | (Base & { type: 'breakdown_item_submitted'; n: number; item: ExternalRef; by: string })
  /** Every request of the breakdown was submitted and its work merged: the breakdown is done. */
  | (Base & { type: 'breakdown_finished' })
  | (Base & { type: 'specifying_started' })
  | (Base & { type: 'spec_drafted'; specId: string; version: number })
  /** The spec agent needs answers first; the work item then blocks until someone replies. */
  | (Base & { type: 'spec_questions_asked'; questions: string[] })
  | (Base & {
      type: 'gate_decided';
      decisionId: string;
      gate: GateName;
      subjectId: string;
      mode: GateMode;
      decidedBy: string;
      verdict: GateVerdict;
      reason: string;
    })
  /** `followUps`: steps the plan leaves for a person after the work merges, such as a release. */
  | (Base & { type: 'tasks_planned'; tasks: PlannedTask[]; followUps?: string[] })
  | (Base & { type: 'task_started'; taskId: string; branch: string })
  | (Base & { type: 'task_pr_opened'; taskId: string; pr: ExternalRef })
  /** `protectedPaths`: files the change touches that only a person may approve and merge. */
  | (Base & { type: 'task_built'; taskId: string; protectedPaths?: string[] })
  | (Base & { type: 'task_evidence_recorded'; taskId: string; evidence: Evidence })
  /** `protectedPaths`: protected files Verify found on the branch, when it scanned the whole of it. */
  | (Base & { type: 'task_verified'; taskId: string; verdict: 'pass' | 'rework' | 'escalate'; reason: string; protectedPaths?: string[] })
  /**
   * A person asked for the branch as it stands to be verified again, without building: after
   * pushing to it by hand, or to see how a check judges it. From ready, rework or escalated.
   */
  | (Base & { type: 'task_reverify_requested'; taskId: string; requestedBy: string; reason: string })
  /** The implementer finished without changing anything and said why; a human decides. */
  | (Base & { type: 'task_declined'; taskId: string; reason: string })
  /**
   * An approved task could not merge because its change conflicts with what has landed on the
   * base branch since it was built. It goes back to be built again on the current base, which
   * counts as a rework loop.
   */
  | (Base & { type: 'task_merge_conflicted'; taskId: string; base: string; reason: string })
  | (Base & { type: 'task_rework_started'; taskId: string })
  /** The tester agent wrote acceptance tests from the spec, once per task, before seeing the diff. */
  | (Base & { type: 'task_acceptance_tests_written'; taskId: string; runId: string; files: string[]; patch: string })
  /** Screenshots the tests saved in Verify, kept under a ref of their own for the person who approves. */
  | (Base & { type: 'task_screenshots_captured'; taskId: string; runId: string; ref: string; commit: string; shots: Screenshot[] })
  /**
   * The implementer refused to change sound code to satisfy a failing acceptance test, and the
   * tester reviewed its test against the spec: `revised` replaces the tests and verifies again,
   * `upheld` escalates with both sides. Once per task.
   */
  | (Base & { type: 'task_tests_disputed'; taskId: string; runId: string; dispute: string; verdict: 'revised' | 'upheld'; reasons: string[]; files?: string[]; patch?: string })
  /** A build stopped without finishing (the factory was stopped); the task builds again. */
  | (Base & { type: 'task_interrupted'; taskId: string; reason: string })
  | (Base & { type: 'task_retry_granted'; taskId: string; grantedBy: string; extraLoops: number; note?: string; /** The note is the person's own words, not the factory's default. */ byPerson?: boolean })
  | (Base & { type: 'task_merged'; taskId: string; sha: string })
  | (Base & { type: 'task_budget_exceeded'; taskId: string; spentUsd: number; reason?: string })
  | (Base & { type: 'task_budget_extended'; taskId: string; extendedBy: string; newLimitUsd: number })
  | (Base & { type: 'task_failed'; taskId: string; reason: string })
  | (Base & { type: 'task_cancelled'; taskId: string; reason: string })
  | (Base & { type: 'run_started'; runId: string; subjectId: string; station: Station; agentProfile?: AgentProfile })
  | (Base & { type: 'run_ended'; runId: string; outcome: RunOutcome })
  /** What one agent run cost, charged to the task (or the work item) and the requester. */
  | (Base & { type: 'agent_cost_recorded'; runId: string; subjectId: string; role: string; requester: string; costUsd: number })
  | (Base & { type: 'work_item_blocked'; reason: string })
  | (Base & { type: 'work_item_unblocked' })
  | (Base & { type: 'work_item_failed'; reason: string })
  | (Base & { type: 'work_item_cancelled'; reason: string })
  /** A person says the steps the plan left for them, after the work merged, are done. */
  | (Base & { type: 'follow_ups_done'; by: string })
  | (Base & { type: 'work_item_branched'; branch: string; repos: string[] })
  | (Base & { type: 'feature_check_started'; tasks: FeatureTask[] });

export type WorkItemEventType = WorkItemEvent['type'];

export const WORK_ITEM_EVENT_TYPES: ReadonlySet<WorkItemEventType> = new Set<WorkItemEventType>([
  'work_item_received',
  'specifying_started',
  'spec_drafted',
  'spec_questions_asked',
  'breakdown_drafted',
  'breakdown_item_submitted',
  'breakdown_finished',
  'gate_decided',
  'tasks_planned',
  'task_started',
  'task_pr_opened',
  'task_built',
  'task_evidence_recorded',
  'task_verified',
  'task_reverify_requested',
  'task_declined',
  'task_merge_conflicted',
  'task_rework_started',
  'task_acceptance_tests_written',
  'task_screenshots_captured',
  'task_tests_disputed',
  'task_interrupted',
  'task_retry_granted',
  'task_merged',
  'task_budget_exceeded',
  'task_budget_extended',
  'task_failed',
  'task_cancelled',
  'run_started',
  'run_ended',
  'agent_cost_recorded',
  'work_item_blocked',
  'work_item_unblocked',
  'work_item_failed',
  'work_item_cancelled',
  'follow_ups_done',
  'work_item_branched',
  'feature_check_started',
]);
