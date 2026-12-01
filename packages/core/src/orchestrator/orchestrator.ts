// The orchestrator drives a work item through the stations. Through M2 it accepts a
// hand-written task (the spec and plan stations are M3), runs Build and Verify in a loop
// until the change passes or needs a human, and applies the change gate.
// Every decision lands in the work item's stream; every step lands in the run's stream.

import { explainStop, stopHelpMarkdown, type StopHelp } from './stop-help.ts';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AdapterError,
  AGENT_ROLES,
  ZERO_USAGE,
  type AgentEvent,
  type AgentOutcome,
  type AgentProfile,
  type AgentRole,
  type AgentRuntime,
  type FactoryStatus,
  type GateName,
  type ItemRef,
  type KnowledgeRef,
  type KnowledgeSource,
  type CI,
  type ExternalRef,
  type NetworkPolicy,
  type PullRequestRef,
  type RepoRef,
  type Sandbox,
  type SandboxHandle,
  type SourceControl,
  type SpecDocument,
  type SpecStore,
  type StateStore,
  type Tracker,
  type TrackerItem,
  type WorkingCopy,
} from '@cradleworks/interfaces';
import { resolveAgent, type AgentCheckConfig, type ProjectConfig } from '../config/types.ts';
import type { FeatureTask, WorkItemEvent } from '../domain/events.ts';
import { newId, type IdKind } from '../domain/ids.ts';
import { TERMINAL_WORK_ITEM_STATES, type AgentCheckResult, type CheckResult, type CiResult, type Evidence, type GateMode, type ReviewResult, type RunOutcome, type Station, type Task, type TaskState, type VerifyVerdict, type WorkItem, type WorkItemState } from '../domain/types.ts';
import { DEFAULT_CONTEXT_BUDGET_BYTES, matchRules, promptAdditionPath, type ContextFile } from './context-pack.ts';
import {
  citedRule,
  effectiveVerify,
  knowledgeOpened,
  mergeKnowledge,
  packHash,
  packLayer,
  parsePacksLock,
  PACKS_LOCK,
  READ_ONLY_SUBDIR,
  repoLayer,
  sameSource,
  selectKnowledge,
  SKILLS_SUBDIR,
  usesId,
  withKnowledge,
  type GivenKnowledge,
  type Knowledge,
  type LayerContent,
  type PacksLock,
  type SkillItem,
} from './knowledge.ts';
import { parseLock, parseSkill, skillsOpened, SKILLS_DIR, SKILLS_LOCK, type SkillFile } from './skills.ts';

/** What #context hands an agent run: what it is given, where to read rules, and what to watch it open. */
interface GivenContext {
  given: GivenKnowledge;
  knowledge: Knowledge;
  /** The sandbox's reference folder, as the agent sees it. */
  root: string;
  readPaths: string[];
  /** On-demand skills, to record which the agent opened. */
  opened: { root: string; names: string[] };
  tree: string[];
}

/** The role prompt, then what packs add, then the skills, then the prompt additions. */
function withContext(rolePrompt: string, ctx: GivenContext): string {
  return withKnowledge(rolePrompt, ctx.given, ctx.root);
}

/** A read-only repository larger than this is left out. */
/** A read-only repository's name becomes a folder in the sandbox: nothing that could leave it. */
const SAFE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const READ_ONLY_REPO_MAX_BYTES = 200 * 1024 * 1024;
import { agentCheckPrompt, implementerPrompt, reviewerPrompt } from './prompts.ts';
import { advisoryReason } from './drill.ts';
import {
  baseDirective,
  checkerPrompt,
  MAX_TASKS,
  checkPlan,
  commandsAfter,
  retryNote,
  gateTag,
  parseCheck,
  parsePlan,
  parseSpecAnswer,
  planComment,
  parseFollowUps,
  followUpText,
  type FollowUp,
  followUpsMarkdown,
  DONE_TAG,
  doneCommandBy,
  plannerInput,
  plannerPrompt,
  questionsComment,
  repliesAfter,
  reposSection,
  slug,
  specBody,
  specComment,
  specFile,
  specifierInput,
  specifierPrompt,
  testerInput,
  testerPrompt,
  parseTestReview,
  testReviewInput,
  testReviewPrompt,
  type PlanDraftTask,
} from './issue-flow.ts';
import {
  approvedComment,
  answeredTag,
  BREAKDOWN_LABEL,
  breakdownComment,
  breakdownInput,
  breakdownMarkdown,
  breakdownPrompt,
  breakdownTag,
  checkBreakdown,
  parseBreakdown,
  submitCommands,
  submittedBody,
  submittedLabels,
  waitingOn,
  type BreakdownDraft,
} from './breakdown.ts';
import { RunLog } from './run-log.ts';
import { assertFactoryBranch, assertMergeTarget, describeSecrets, protectedPathsIn, scanDiffForSecrets, type SecretPattern } from './hard-rules.ts';
import { checkBudget, extendUserBudget, isBudgetStop, userSpend, type BudgetPeriod, type UserSpend } from './budget.ts';
import { EventSpecStore } from './spec-store.ts';
import { combine, evidenceMarkdown, isUnreadableReview, parseReview, REVIEW_RETRY_NOTE, reworkFeedback, runChecks, waitForCi, type CiWaitOptions } from './verify.ts';
import { startServices, type StartedServices } from './services.ts';
import { WorkItemRepository } from './work-item-repository.ts';

export interface OrchestratorDeps {
  store: StateStore;
  sourceControl: SourceControl;
  sandbox: Sandbox;
  runtime: AgentRuntime;
  /** CI for the Verify station; absent = the project has none. */
  ci?: CI;
  /**
   * More hard rules than the core's neutral ones: CI config files that are protected, and
   * known token formats for the secret scan. Projects can add to these, never remove them.
   */
  hardRules?: { protectedPaths?: readonly string[]; secretPatterns?: readonly SecretPattern[]; deniedCommands?: readonly string[] };
  /** Where requests come from and where the factory reports back; absent = CLI only. */
  tracker?: Tracker;
  /** Default: specs in the factory's event log. */
  specStore?: SpecStore;
  /** Wall-clock limit for the spec, plan, check and tester agents. Default 15 minutes. */
  stationWallSeconds?: number;
  /** Scratch space for checkouts; one folder per task, removed afterwards. */
  workRoot: string;
  clock?: () => string;
  newId?: (kind: IdKind) => string;
  contextBudgetBytes?: number;
  /** Wall-clock limit for one Build run. Default 30 minutes. */
  buildWallSeconds?: number;
  /** Wall-clock limit for the reviewer. Default 15 minutes. */
  reviewWallSeconds?: number;
  /** Per stack command in Verify. Default 20 minutes. */
  checkTimeoutSeconds?: number;
  ciWait?: CiWaitOptions;
  /** Where knowledge packs and read-only repositories are fetched from; absent = none can be used. */
  knowledge?: KnowledgeSource;
  /** The org's own pack, read at its newest commit for every run, before the repository's packs. */
  orgPack?: KnowledgeRef;
  /** A read-only repository larger than this is left out. Default 200 MB. */
  readOnlyRepoMaxBytes?: number;
}

export interface Project {
  repo: RepoRef;
  config: ProjectConfig;
  /** Branch PRs target. Default "main". */
  baseBranch?: string;
  /** Related projects, by project name, that the planner may give tasks to. */
  related?: Record<string, Project>;
}

export interface SubmitTaskInput {
  project: Project;
  title: string;
  /** Markdown: what to change and how to tell it is done. */
  body: string;
  requester: string;
  /** Where the request came from; defaults to a reference to the submitted task itself. */
  source?: ExternalRef;
}

export type BuildOutcome =
  | { outcome: 'pr_opened'; pr: PullRequestRef; runId: string; branch: string; reworked: boolean }
  | { outcome: 'declined'; reason: string; runId: string }
  | { outcome: 'failed'; reason: string; runId: string }
  /** Stopped by a spend cap; `factory budget extend` lets it build again. */
  | { outcome: 'paused'; reason: string; runId: string }
  /** The implementer disputed an acceptance test and the tester fixed it; the task verifies again. */
  | { outcome: 'tests_revised'; reason: string; runId: string };

/** What `reviewChange` found: the reviewer's verdict, a budget stop, or why it couldn't review. */
export interface ReviewChangeOutcome {
  runId: string;
  review?: ReviewResult;
  stop?: string;
  error?: string;
  cost: number;
}

/** What `previewContext` found: what one role would be given, and the log lines a run would write. */
export interface ContextPreview {
  files: ContextFile[];
  dropped: string[];
  budgetBytes: number;
  /** The part of the prompt the team's knowledge adds, after the role's own instructions. */
  prompt: string;
  uses: string[];
  events: Array<{ type: string; payload: unknown }>;
}

export type VerifyOutcome = { verdict: VerifyVerdict; reason: string; runId: string; evidence?: Evidence };

/** Where a task stands after `runTask` returns: waiting on a person, done, or ended. */
export interface TaskOutcome {
  state: TaskState;
  /** True when the task is ready and the change gate waits on a person. */
  awaitingApproval: boolean;
  pr?: PullRequestRef;
  branch?: string;
  reason?: string;
  evidence?: Evidence;
}

/** Progress reports from `runTask`, for a CLI to print as they happen. */
export type Progress =
  | { kind: 'built'; outcome: BuildOutcome; attempt: number }
  | { kind: 'verified'; outcome: VerifyOutcome; attempt: number }
  | { kind: 'gate'; verdict: 'approved' | 'waiting'; mode: 'human' | 'ai' | 'skipped' }
  | { kind: 'merged'; sha: string }
  /** The approved change conflicts with its base branch; the task goes back to be rebuilt on it. */
  | { kind: 'merge_conflict'; reason: string };

/**
 * Thrown by `mergeTask` when the change conflicts with what has merged into its base since it
 * was built. The task has already been sent back (or escalated, past its rework limit).
 */
/**
 * The whole feature didn't merge: its base had moved, so it is being checked again with the base
 * merged in (`recheck`), or the two conflict and the work item waits for a person.
 */
export class FeatureHeldError extends Error {
  readonly taskId: string;
  readonly recheck: boolean;
  constructor(taskId: string, reason: string, recheck: boolean) {
    super(reason);
    this.name = 'FeatureHeldError';
    this.taskId = taskId;
    this.recheck = recheck;
  }
}

export class MergeConflictError extends Error {
  readonly taskId: string;
  constructor(taskId: string, reason: string) {
    super(reason);
    this.name = 'MergeConflictError';
    this.taskId = taskId;
  }
}

/** What the implementer is told when its change is rebuilt on the current base after a conflict. */
export function rebuildFeedback(base: string, branch: string, reason: string | undefined): string {
  return [
    '## Build it again on the current base',
    '',
    `Your earlier change for this task could not be merged: ${reason ?? `it conflicts with what has merged into ${base} since`}.`,
    `This checkout starts from the current \`${base}\`, without your earlier change. Make the change again on top of it, keeping everything that is now on \`${base}\`: other tasks' work landed there.`,
    `Your earlier change is still on \`origin/${branch}\`; see it with \`git diff origin/${base}...origin/${branch}\` and reuse what still fits.`,
  ].join('\n');
}

export class Orchestrator {
  readonly #deps: OrchestratorDeps;
  readonly #repo: WorkItemRepository;
  readonly #clock: () => string;
  readonly #id: (kind: IdKind) => string;
  readonly #locks = new Map<string, Promise<WorkItem>>();
  readonly #specs: SpecStore;
  readonly #slots = new Map<string, { free: number; waiting: Array<() => void> }>();
  readonly #statusShown = new Map<string, FactoryStatus>();
  readonly #announced = new Set<string>();
  /** What each sandbox's runs may be given, read once per sandbox; and the read-only repos already in it. */
  // Per sandbox handle, not its id: a rework attempt's sandbox reuses the id but starts empty,
  // and must read the base branch again.
  readonly #knowledgeCache = new WeakMap<SandboxHandle, Map<string, Promise<LoadedKnowledge>>>();
  readonly #reposIn = new WeakMap<SandboxHandle, Set<string>>();

  constructor(deps: OrchestratorDeps) {
    this.#deps = deps;
    this.#repo = new WorkItemRepository(deps.store);
    this.#clock = deps.clock ?? (() => new Date().toISOString());
    this.#id = deps.newId ?? newId;
    this.#specs = deps.specStore ?? new EventSpecStore(deps.store, this.#clock);
  }

  getWorkItem(workItemId: string): Promise<WorkItem | undefined> {
    return this.#repo.load(workItemId);
  }

  /**
   * Records a hand-written task as a work item with an approved one-task plan.
   * The submitter wrote the spec, so the spec and plan gates are recorded as skipped.
   */
  async submitTask(input: SubmitTaskInput): Promise<{ workItemId: string; taskId: string }> {
    if (input.title.trim() === '') throw new Error('a task needs a title');
    const workItemId = this.#id('wi');
    const specId = this.#id('spec');
    const taskId = this.#id('task');
    const at = this.#clock();
    const skipped = (gate: 'spec_approval' | 'plan_check', subjectId: string): WorkItemEvent => ({
      type: 'gate_decided',
      at,
      decisionId: this.#id('gate'),
      gate,
      subjectId,
      mode: 'skipped',
      decidedBy: input.requester,
      verdict: 'approved',
      reason: 'Hand-written task submitted directly; the Specify and Plan stations arrive in M3.',
    });

    await this.#repo.append(undefined, [
      {
        type: 'work_item_received',
        at,
        workItemId,
        source: input.source ?? { id: `submitted:${workItemId}`, url: input.project.repo.url },
        requester: input.requester,
        projectId: input.project.config.project,
        title: input.title,
        maxReworkLoops: input.project.config.budgets.maxReworkLoops,
        ...(input.project.baseBranch ? { baseBranch: input.project.baseBranch } : {}),
      },
      { type: 'specifying_started', at },
      { type: 'spec_drafted', at, specId, version: 1 },
      skipped('spec_approval', specId),
      { type: 'tasks_planned', at, tasks: [{ taskId, title: input.title, dependsOn: [], size: 'small', description: input.body }] },
      skipped('plan_check', workItemId),
    ]);
    return { workItemId, taskId };
  }

  /**
   * Moves a task as far as it can go without a person: Build, Verify, back to Build on
   * rework, until it is ready (then the change gate), escalated, failed or merged.
   */
  async runTask(given: Project, workItemId: string, taskId: string, onProgress: (p: Progress) => void = () => undefined): Promise<TaskOutcome> {
    for (;;) {
      const wi = await this.#mustLoad(workItemId);
      const task = findTask(wi, taskId);
      const project = projectFor(given, task);
      const attempt = task.reworkLoops + task.gateReworks + 1;
      switch (task.state) {
        case 'queued':
        case 'rework': {
          const outcome = await this.runBuild(given, workItemId, taskId);
          onProgress({ kind: 'built', outcome, attempt });
          break;
        }
        case 'verifying': {
          const outcome = await this.runVerify(given, workItemId, taskId);
          onProgress({ kind: 'verified', outcome, attempt });
          break;
        }
        case 'ready': {
          if (!task.changeApproved) {
            const mode = gateMode(project, task, wi, given);
            if (mode === 'human') {
              onProgress({ kind: 'gate', verdict: 'waiting', mode });
              return outcomeOf(task, true);
            }
            await this.#decideChange(wi, task, {
              mode,
              verdict: 'approved',
              decidedBy: mode === 'ai' ? `reviewer (${task.evidence?.review?.model ?? 'unknown'})` : 'factory',
              reason: mode === 'ai' ? (task.evidence?.reason ?? 'verify passed') : 'change_approval is "skip" in factory.yaml',
            });
            onProgress({ kind: 'gate', verdict: 'approved', mode });
            continue;
          }
          if (!autoMerges(project, task, wi) || mergesAfterOthers(wi, task)) return outcomeOf(task, false);
          try {
            const sha = await this.mergeTask(given, workItemId, taskId);
            onProgress({ kind: 'merged', sha });
          } catch (error) {
            if (error instanceof FeatureHeldError) {
              onProgress({ kind: 'merge_conflict', reason: error.message });
              if (error.recheck) continue;
              return outcomeOf(findTask(await this.#mustLoad(workItemId), taskId), false);
            }
            if (!(error instanceof MergeConflictError)) throw error;
            onProgress({ kind: 'merge_conflict', reason: error.message });
          }
          continue;
        }
        default:
          return outcomeOf(task, false);
      }
    }
  }

  /**
   * Build station: checkout → sandbox → context pack → agent → commit → push → PR.
   * A task coming back for rework is built on its own branch, with the reasons it came
   * back, and pushed to the same PR. Leaves the task `verifying` on success, `escalated`
   * when the agent declines to change anything, `failed` otherwise.
   */
  async runBuild(given: Project, workItemId: string, taskId: string): Promise<BuildOutcome> {
    let wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    const project = projectFor(given, task);
    const rework = task.state === 'rework';
    // After a merge conflict the task is built again from the current base, not on its old branch.
    const fresh = rework && task.rebuildOnBase === true;
    const onBranch = rework && task.pr !== undefined && !fresh;
    const runId = this.#id('run');
    const branch = task.branch ?? `factory/${shortId(taskId)}`;
    const base = baseFor(project, wi, task);
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile = { role: 'implementer' as const, ...resolveAgent(project.config, 'implementer') };
    const attempt = task.reworkLoops + task.gateReworks + 1;

    wi = await this.#emit(wi.id, [
      { type: 'run_started', at: this.#clock(), runId, subjectId: taskId, station: 'build', agentProfile: profile },
      rework ? { type: 'task_rework_started', at: this.#clock(), taskId } : { type: 'task_started', at: this.#clock(), taskId, branch },
    ]);
    await log.write({ type: 'run_context', workItemId, taskId, station: 'build', attempt });

    // A new folder per run, never a reused or recreated one: some sandboxes' file sharing can
    // keep a stale view of a deleted folder (and everything under it) that a container mounted,
    // so a rework at the old path fails with "bind source path does not exist".
    const checkoutDir = join(this.#deps.workRoot, shortId(workItemId), `${shortId(taskId)}-${shortId(runId)}`);
    let sandbox: SandboxHandle | undefined;
    let step = 'clone';
    try {
      mkdirSync(checkoutDir, { recursive: true });
      const checkout = await this.#deps.sourceControl.clone(project.repo, join(checkoutDir, 'source'), { ref: base });
      await log.write({ type: 'checkout_cloned', path: checkout.path, repo: project.repo.id });

      step = 'sandbox';
      const network = withHosts(project.config.network, this.#deps.runtime.requiredHosts(profile));
      const baseRef = onBranch ? `origin/${branch}` : base;
      sandbox = await this.#deps.sandbox.create({ taskId: shortId(taskId), source: checkout, baseRef, branch, image: project.config.stack.image, network });
      await log.write({ type: 'sandbox_created', sandboxId: sandbox.id, branch, baseRef, network });
      const startSha = (await this.#deps.sandbox.exec(sandbox, ['git', 'rev-parse', 'HEAD'])).stdout.trim();

      step = 'context';
      const pack = await this.#context(project, sandbox, 'implementer', base, log, undefined, { uses: taskUses(task) });
      const contextFiles = pack.readPaths;
      const upstream = await this.#upstream(given, project, wi, task, sandbox, log);

      const spec = await this.#specFor(task);
      let specWritten: { path: string; content: string } | undefined;
      if (spec && (!rework || fresh) && project.config.specs === 'repo' && !task.repo && wi.tasks[0]?.id === task.id) {
        step = 'spec';
        const file = `.factory/specs/${specFileName(wi, spec)}`;
        mkdirSync(join(sandbox.workspacePath, '.factory', 'specs'), { recursive: true });
        specWritten = { path: file, content: specFile(spec, wi.source) };
        writeFileSync(join(sandbox.workspacePath, file), specWritten.content);
        await log.write({ type: 'spec_written', path: file });
      }

      step = 'agent';
      const taskText = `# ${task.title}\n\n${task.description ?? ''}`.trim() + (upstream ? `\n\n${upstream}` : '') + (spec ? `\n\n## The spec this task is part of\n\n${specBody(spec)}\n\nOther tasks may cover the rest of the spec; do only this task.` : '') + personNotesSection(task) + (task.personNotes?.length && task.acceptanceTests ? TESTS_NOTE_HINT : '');
      const humanNote = task.lastReason && task.lastReason !== task.evidence?.reason ? task.lastReason : undefined;
      const input = fresh
        ? `${taskText}\n\n${rebuildFeedback(base, branch, task.lastReason)}`
        : rework
          ? `${taskText}\n\n${reworkFeedback(task.evidence, humanNote, attempt, task.acceptanceTests)}`
          : taskText;
      const limits = { maxWallSeconds: this.#deps.buildWallSeconds ?? 1800, maxSpendUsd: project.config.budgets.perTaskUsd };
      await log.write({ type: 'agent_started', agent: profile.agent, model: profile.model, limits });
      const done = await this.#runAgent(log, {
        runId,
        profile,
        sandbox,
        rolePrompt: withContext(implementerPrompt(project.config, contextFiles), pack),
        input,
        contextFiles,
        tools: { allow: [], deny: [] },
        limits,
      }, { project, workItemId, taskId, skills: pack.opened, knowledge: pack });
      const outcome: AgentOutcome = done?.outcome ?? 'failed';
      const buildStop = done?.error;
      if (outcome !== 'succeeded' && buildStop && isBudgetStop(buildStop)) {
        await log.write({ type: 'step_failed', step: 'agent', error: buildStop });
        const latest = await this.#mustLoad(workItemId);
        await this.#emit(workItemId, [
          { type: 'task_budget_exceeded', at: this.#clock(), taskId, spentUsd: findTask(latest, taskId).spentUsd ?? 0, reason: buildStop },
          { type: 'run_ended', at: this.#clock(), runId, outcome: 'limit_reached' },
        ]);
        return { outcome: 'paused', reason: buildStop, runId };
      }
      if (outcome !== 'succeeded') {
        // A spend or usage limit isn't the task's fault: escalate it, so it can be retried once the limit resets.
        if (done?.error && USAGE_LIMIT.test(done.error)) {
          const reason = `paused: the agent hit a usage or credit limit (${done.error.trim()}). Retry once it resets.`;
          await log.write({ type: 'step_failed', step: 'agent', error: done.error });
          await this.#emit(wi.id, [
            { type: 'task_declined', at: this.#clock(), taskId, reason },
            { type: 'run_ended', at: this.#clock(), runId, outcome: 'stopped' },
          ]);
          return { outcome: 'declined', reason, runId };
        }
        return await this.#fail(wi, log, runId, taskId, 'agent', `agent run ${outcome}${done?.error ? `: ${done.error}` : ''}`, outcome);
      }

      step = 'commit';
      await dropScreenshots(this.#deps.sandbox, project, sandbox);
      const copy = { repo: project.repo, path: sandbox.workspacePath };
      let sha: string;
      try {
        sha = (await this.#deps.sourceControl.commit(copy, commitMessage(task, workItemId, runId, rework ? attempt : undefined))).sha;
      } catch (error) {
        if (error instanceof AdapterError && error.code === 'invalid_input') {
          const reason = done?.summary?.trim() || 'the agent finished without changing any files';
          // Sent back by an acceptance test it says is wrong: the tester reviews its test once,
          // rather than a person being asked to referee.
          const acceptance = task.evidence?.checks.find((c) => c.name === 'acceptance');
          if (rework && spec && task.acceptanceTests && !task.testDisputes && acceptance && (acceptance.outcome === 'failed' || acceptance.outcome === 'timed_out')) {
            step = 'test review';
            const review = await this.#testerRun(project, workItemId, taskId, 'test_review', log, (testerRunId, testerLog) => this.#reviewAcceptanceTests(project, workItemId, task, spec, sandbox!, reason, acceptance.outputTail ?? '', testerRunId, testerLog, base), (r) => (r.ok ? 'succeeded' : 'failed'));
            const latest = await this.#emit(wi.id, [
              { type: 'task_tests_disputed', at: this.#clock(), taskId, runId: review.runId, dispute: reason, verdict: review.verdict, reasons: review.reasons, ...(review.tests ?? {}) },
              { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
            ]);
            if (review.verdict === 'revised') return { outcome: 'tests_revised', reason: review.reasons.join(' '), runId };
            return { outcome: 'declined', reason: findTask(latest, taskId).lastReason ?? reason, runId };
          }
          await log.write({ type: 'task_declined', reason });
          await this.#emit(wi.id, [
            { type: 'task_declined', at: this.#clock(), taskId, reason },
            { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
          ]);
          return { outcome: 'declined', reason, runId };
        }
        throw error;
      }
      await log.write({ type: 'changes_committed', sha });

      // Hard rules: nothing that looks like a secret leaves the sandbox, and changes to CI or
      // factory config are flagged for a person. Only what this run added is scanned.
      step = 'scan';
      const range = `${startSha}..${sha}`;
      const added = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '-U0', '--no-color', '--no-ext-diff', range]);
      if (added.exitCode !== 0) throw new Error(`could not read the change to scan it: ${added.stderr.trim().slice(0, 300)}`);
      const secrets = scanDiffForSecrets(added.stdout, this.#deps.hardRules?.secretPatterns);
      if (secrets.length) {
        const reason = `secret scan: ${describeSecrets(secrets)}`;
        await log.write({ type: 'secrets_found', findings: secrets });
        await log.write({ type: 'task_declined', reason });
        await this.#emit(wi.id, [
          { type: 'task_declined', at: this.#clock(), taskId, reason },
          { type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' },
        ]);
        return { outcome: 'declined', reason, runId };
      }
      const names = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '--name-only', '--no-renames', range]);
      // The approved spec the factory itself wrote isn't a protected change, unless the agent edited it.
      const ownSpec = (path: string) => path === specWritten?.path && readIfPresent(join(sandbox!.workspacePath, path)) === specWritten.content;
      const touched = protectedPathsIn(names.stdout.split('\n').filter((p) => p && !ownSpec(p)), [...(this.#deps.hardRules?.protectedPaths ?? []), ...(project.config.protectedPaths ?? [])]);
      if (touched.length) await log.write({ type: 'protected_paths_changed', paths: touched });

      step = 'push';
      assertFactoryBranch(branch);
      // A rebuild after an interrupted run, with no PR yet, replaces whatever that run pushed; so
      // does a rebuild on the current base after a conflict, which the PR then shows instead.
      await this.#deps.sourceControl.push(copy, branch, { replace: rework && (!task.pr || fresh) });
      await log.write({ type: 'branch_pushed', branch });

      let pr = task.pr;
      const events: WorkItemEvent[] = [];
      if (!pr) {
        step = 'pr';
        pr = await this.#deps.sourceControl.openPR({
          repo: project.repo,
          head: branch,
          base,
          title: task.title,
          body: prBody(task.description ?? '', done?.summary, workItemId, taskId, runId, pack.given.files.map((f) => f.path), fromTracker(wi) ? wi.source.url : undefined),
          labels: [],
        });
        await log.write({ type: 'pr_opened', id: pr.id, url: pr.url });
        events.push({ type: 'task_pr_opened', at: this.#clock(), taskId, pr });
      }

      await this.#emit(wi.id, [
        ...events,
        { type: 'task_built', at: this.#clock(), taskId, ...(touched.length ? { protectedPaths: touched } : {}) },
        { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
      ]);
      if (touched.length && !task.protectedPaths?.length) {
        await this.#deps.sourceControl
          .comment(pr, `This change touches protected files (${touched.join(', ')}). The factory won't approve or merge it on its own: a person has to.`)
          .catch(() => undefined);
      }
      return { outcome: 'pr_opened', pr, runId, branch, reworked: onBranch };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return await this.#fail(wi, log, runId, taskId, step, message, 'failed');
    } finally {
      if (sandbox) {
        await this.#teardown(log, sandbox);
      }
      rmSync(checkoutDir, { recursive: true, force: true });
    }
  }

  /**
   * Verify station: the task's branch in a fresh sandbox (never the implementer's), then
   * the project's checks, CI on the pushed commit, and the reviewer agent. Records the
   * evidence, posts it on the PR, and moves the task to ready, rework or escalated.
   */
  async runVerify(
    given: Project,
    workItemId: string,
    taskId: string,
    /** Scan the whole branch for secrets and protected paths, for commits the factory didn't build. */
    opts: { scanBranch?: boolean } = {},
  ): Promise<VerifyOutcome> {
    let wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    if (task.state !== 'verifying') throw new Error(`task ${taskId} is ${task.state}, not verifying`);
    const project = projectFor(given, task);
    const branch = task.branch ?? `factory/${shortId(taskId)}`;
    const base = baseFor(project, wi, task);
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'reviewer', ...resolveAgent(project.config, 'reviewer') };
    const attempt = task.reworkLoops + task.gateReworks + 1;

    wi = await this.#emit(wi.id, [{ type: 'run_started', at: this.#clock(), runId, subjectId: taskId, station: 'verify', agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId, taskId, station: 'verify', attempt });

    // A new folder per run, never a reused or recreated one: some sandboxes' file sharing can
    // keep a stale view of a deleted folder (and everything under it) that a container mounted,
    // so a rework at the old path fails with "bind source path does not exist".
    const checkoutDir = join(this.#deps.workRoot, shortId(workItemId), `${shortId(taskId)}-${shortId(runId)}`);
    const ciAbort = new AbortController();
    let sandbox: SandboxHandle | undefined;
    let services: StartedServices | undefined;
    let step = 'clone';
    let cost = 0;
    try {
      mkdirSync(checkoutDir, { recursive: true });
      const checkout = await this.#deps.sourceControl.clone(project.repo, join(checkoutDir, 'source'), { ref: base });
      await log.write({ type: 'checkout_cloned', path: checkout.path, repo: project.repo.id });

      step = 'sandbox';
      const network = withHosts(project.config.network, this.#deps.runtime.requiredHosts(profile));
      const baseRef = `origin/${branch}`;
      sandbox = await this.#deps.sandbox.create({ taskId: `${shortId(taskId)}-verify`, source: checkout, baseRef, branch, image: project.config.stack.image, network });
      await log.write({ type: 'sandbox_created', sandboxId: sandbox.id, branch, baseRef, network });
      const head = await this.#deps.sandbox.exec(sandbox, ['git', 'rev-parse', 'HEAD']);
      const sha = head.stdout.trim();
      if (head.exitCode !== 0 || !/^[0-9a-f]{7,64}$/.test(sha)) throw new Error(`cannot read the branch head: ${head.stderr.trim() || sha}`);

      // Commits pushed by hand never went through Build's hard rules, so apply them to the branch.
      let branchProtected: string[] = [];
      if (opts.scanBranch) {
        step = 'scan';
        const range = `origin/${base}...HEAD`;
        const diff = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '-U0', '--no-color', '--no-ext-diff', range]);
        if (diff.exitCode !== 0) throw new Error(`could not read the branch to scan it: ${diff.stderr.trim().slice(0, 300)}`);
        const secrets = scanDiffForSecrets(diff.stdout, this.#deps.hardRules?.secretPatterns);
        if (secrets.length) {
          const reason = `secret scan: ${describeSecrets(secrets)}`;
          await log.write({ type: 'secrets_found', findings: secrets });
          await this.#emit(wi.id, [
            { type: 'task_verified', at: this.#clock(), taskId, verdict: 'escalate', reason },
            { type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' },
          ]);
          return { verdict: 'escalate', reason, runId };
        }
        const names = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '--name-only', '--no-renames', range]);
        branchProtected = protectedPathsIn(names.stdout.split('\n').filter(Boolean), [...(this.#deps.hardRules?.protectedPaths ?? []), ...(project.config.protectedPaths ?? [])]);
        if (branchProtected.length) await log.write({ type: 'protected_paths_changed', paths: branchProtected });
      }

      // Which factory config judges this: the .factory/ tree on the base branch, for stats over time.
      const tree = await this.#deps.sandbox.exec(sandbox, ['git', 'rev-parse', `origin/${base}:.factory`]);
      const factoryConfig = tree.exitCode === 0 && /^[0-9a-f]{7,64}$/.test(tree.stdout.trim()) ? tree.stdout.trim() : undefined;

      // CI runs on its own clock; wait for it while the checks and the review run here.
      const ciPromise = waitForCi(this.#deps.ci, project.repo, sha, { ...this.#deps.ciWait, signal: ciAbort.signal });

      // The project's commands and agent checks, with its packs' after them.
      step = 'context';
      const judged = await this.#withPackChecks(project, sandbox, base, log);

      // Related repositories the tests talk to, each from its own checkout as it is now.
      const wanted = project.config.verify.services ?? [];
      if (wanted.length) {
        step = 'services';
        const known = [given, ...Object.values(given.related ?? {}), project, ...Object.values(project.related ?? {})];
        services = await startServices(
          { sandbox: this.#deps.sandbox, sourceControl: this.#deps.sourceControl },
          sandbox,
          wanted.map((s) => {
            const p = known.find((k) => k.config.project === s.repo) ?? fail(`verify.services: ${s.repo} is not a related repository of ${project.config.project}`);
            return { config: s, repo: p.repo, ref: serviceRef(p, wi) };
          }),
        );
        await log.write({ type: 'services_started', services: services.runs.map(({ outputTail: _, ...r }) => r) });
      }
      const testEnv = project.config.verify.testEnv;

      step = 'checks';
      const restart = services ? () => services!.restart() : undefined;
      const checks = await runChecks(this.#deps.sandbox, sandbox, judged.config, { timeoutSeconds: this.#deps.checkTimeoutSeconds ?? 1200, ...(testEnv ? { env: testEnv } : {}), ...(restart ? { beforeRetry: restart } : {}) });
      for (const c of checks) await log.write({ type: 'check_ran', ...c });
      let checksPassed = checks.every((c) => c.outcome === 'passed' || c.outcome === 'skipped');

      // The tester's acceptance tests: written once per task from the spec, without the diff.
      const spec = await this.#specFor(task);
      let acceptanceTests: { files: string[]; patch: string } | undefined;
      if (checksPassed && spec && project.config.verify.tester) {
        step = 'acceptance';
        let tests = findTask(await this.#mustLoad(workItemId), taskId).acceptanceTests;
        if (!tests) {
          const written = await this.#testerRun(project, workItemId, task.id, 'acceptance_tests', log, (testerRunId, testerLog) => this.#writeAcceptanceTests(project, workItemId, task, spec, checkout, base, testerRunId, testerLog), (r) => (r.tests ? 'succeeded' : 'failed'));
          cost += written.cost;
          tests = written.tests;
        }
        if (tests && tests.files.length > 0) {
          acceptanceTests = tests;
          // A fresh start, so the tester's tests don't see what the project's own tests left behind.
          if (services) await services.restart();
          const result = await runAcceptance(this.#deps.sandbox, sandbox, tests, project.config.stack.commands.test, this.#deps.checkTimeoutSeconds ?? 1200, testEnv, restart);
          checks.push(result);
          await log.write({ type: 'check_ran', ...result });
          checksPassed = result.outcome !== 'failed' && result.outcome !== 'timed_out';
        }
      }

      // Screenshots the tests saved, for the person who approves: kept under a ref of their own,
      // never on the branch. Keeping them never fails Verify.
      if (project.config.verify.screenshots) {
        step = 'screenshots';
        await this.#keepScreenshots(project, workItemId, findTask(await this.#mustLoad(workItemId), taskId), sandbox, runId, attempt, log);
      }
      const servicesRan = services?.runs.map(({ outputTail: _, ...r }) => r);
      if (services) {
        await services.stop();
        await log.write({ type: 'services_stopped', services: services.runs.map((r) => ({ repo: r.repo, outputTail: r.outputTail ?? '' })) });
        services = undefined;
      }

      let review: ReviewResult | undefined;
      let agentChecks: AgentCheckResult[] = [];
      if (checksPassed) {
        step = 'review';
        const upstream = await this.#upstream(given, project, wi, task, sandbox, log);
        const reviewed = await this.#runReviewer(project, log, runId, profile, sandbox, base, reviewInput(task, checks, spec, acceptanceTests) + (upstream ? `\n\n${upstream}` : ''), { project, workItemId, taskId });
        cost += reviewed.cost;
        if (reviewed.stop) {
          const latest = await this.#mustLoad(workItemId);
          await this.#emit(workItemId, [
            { type: 'task_budget_exceeded', at: this.#clock(), taskId, spentUsd: findTask(latest, taskId).spentUsd ?? 0, reason: reviewed.stop },
            { type: 'run_ended', at: this.#clock(), runId, outcome: 'limit_reached' },
          ]);
          return { verdict: 'escalate', reason: reviewed.stop, runId };
        }
        review = reviewed.review;

        if (judged.config.verify.agentChecks?.length) {
          step = 'agent checks';
          const ran = await this.#runAgentChecks(judged, log, runId, sandbox, base, reviewInput(task, checks, spec), { project, workItemId, taskId });
          cost += ran.cost;
          agentChecks = ran.results;
          if (ran.stop) {
            const latest = await this.#mustLoad(workItemId);
            await this.#emit(workItemId, [
              { type: 'task_budget_exceeded', at: this.#clock(), taskId, spentUsd: findTask(latest, taskId).spentUsd ?? 0, reason: ran.stop },
              { type: 'run_ended', at: this.#clock(), runId, outcome: 'limit_reached' },
            ]);
            return { verdict: 'escalate', reason: ran.stop, runId };
          }
        }
      }

      step = 'ci';
      let ci: CiResult;
      if (checksPassed) {
        ci = await ciPromise;
      } else {
        ciAbort.abort();
        ci = { state: 'skipped', runs: [], note: 'not waited for: the checks failed' };
      }
      await log.write({ type: 'ci_checked', ...ci });

      const { verdict, reason } = combine(checks, ci, review, agentChecks);
      // A task in another repository builds on this one: keep the change, so it can see it.
      let change: Evidence['change'];
      if (verdict === 'pass' && hasDependentElsewhere(wi, task)) {
        const diff = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '--no-color', '--no-ext-diff', `origin/${base}...HEAD`]);
        if (diff.exitCode === 0) change = diff.stdout.length > CHANGE_LIMIT ? { patch: diff.stdout.slice(0, CHANGE_LIMIT), truncated: true } : { patch: diff.stdout };
      }
      const evidence: Evidence = { runId, sha, checks, ci, ...(review ? { review } : {}), ...(agentChecks.length ? { agentChecks } : {}), ...(factoryConfig ? { factoryConfig } : {}), ...(change ? { change } : {}), ...(servicesRan?.length ? { services: servicesRan } : {}), verdict, reason, costUsd: cost, verifiedAt: this.#clock() };
      await log.write({ type: 'evidence', verdict, reason, sha });
      wi = await this.#emit(wi.id, [
        { type: 'task_evidence_recorded', at: this.#clock(), taskId, evidence },
        { type: 'task_verified', at: this.#clock(), taskId, verdict, reason, ...(branchProtected.length ? { protectedPaths: branchProtected } : {}) },
        { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
      ]);

      if (task.pr) {
        await this.#deps.sourceControl
          .comment(task.pr, evidenceMarkdown(evidence, attempt))
          .then((c) => log.write({ type: 'evidence_posted', url: c.url }))
          .catch((e: unknown) => log.write({ type: 'evidence_not_posted', error: (e as Error).message }));
      }
      return { verdict, reason, runId, evidence };
    } catch (error) {
      // Verify itself broke: a person decides whether to retry, so the task escalates.
      ciAbort.abort();
      const message = error instanceof Error ? error.message : String(error);
      const reason = `verify could not run (${step}): ${message}`;
      await log.write({ type: 'step_failed', step, error: message });
      await this.#emit(wi.id, [
        { type: 'task_verified', at: this.#clock(), taskId, verdict: 'escalate', reason },
        { type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' },
      ]);
      return { verdict: 'escalate', reason, runId };
    } finally {
      ciAbort.abort();
      await services?.stop().catch(() => undefined);
      if (sandbox) {
        await this.#teardown(log, sandbox);
      }
      rmSync(checkoutDir, { recursive: true, force: true });
    }
  }

  /**
   * Verifies the task's branch as it stands, without building: for commits pushed to it by hand,
   * or to see how the checks judge it now. The whole branch goes through Build's hard rules
   * first. The verdict moves the task as any Verify does; nothing builds after it.
   */
  async verifyOnly(project: Project, workItemId: string, taskId: string, requestedBy: string, reason: string): Promise<VerifyOutcome> {
    await this.#emit(workItemId, [{ type: 'task_reverify_requested', at: this.#clock(), taskId, requestedBy, reason }]);
    return this.runVerify(project, workItemId, taskId, { scanBranch: true });
  }

  // --- the issue flow (M3): intake → Specify → spec gate → Plan → plan check → tasks -----

  /** Work items, newest first, optionally of one project. */
  async listWorkItems(projectId?: string): Promise<WorkItem[]> {
    const out: WorkItem[] = [];
    for (const e of await this.#deps.store.query({ types: ['work_item_received'] })) {
      const wi = await this.#repo.load(e.streamId);
      if (wi && (!projectId || wi.projectId === projectId)) out.push(wi);
    }
    return out.reverse();
  }

  async findWorkItemBySource(sourceId: string): Promise<WorkItem | undefined> {
    for (const e of await this.#deps.store.query({ types: ['work_item_received'] })) {
      if ((e.payload as { source?: { id?: string } }).source?.id === sourceId) return this.#repo.load(e.streamId);
    }
    return undefined;
  }

  /** Records a tracker item as a work item, once: a second call returns the first one. */
  async receiveItem(project: Project, ref: ItemRef): Promise<{ workItemId: string; created: boolean }> {
    const existing = await this.findWorkItemBySource(ref.id);
    if (existing) return { workItemId: existing.id, created: false };
    const tracker = this.#tracker();
    const item = await tracker.getItem(ref);
    const workItemId = this.#id('wi');
    const base = baseDirective(item.body);
    const breakdown = item.labels.includes(BREAKDOWN_LABEL);
    await this.#repo.append(undefined, [
      {
        type: 'work_item_received',
        at: this.#clock(),
        workItemId,
        source: item.ref,
        requester: item.onBehalfOf ?? item.author.handle ?? item.author.name,
        projectId: project.config.project,
        title: item.title,
        maxReworkLoops: project.config.budgets.maxReworkLoops,
        ...(base ? { baseBranch: base } : {}),
        ...(breakdown ? { kind: 'breakdown' as const } : {}),
      },
    ]);
    await this.#say(item.ref, `Picked up as \`${workItemId}\`${base ? `, working from \`${base}\`` : ''}. Next: ${breakdown ? 'a breakdown into smaller requests, each to submit as an issue of its own. Nothing is built from this one.' : 'a spec with acceptance criteria.'}`);
    return { workItemId, created: true };
  }

  /**
   * Takes a work item from an issue as far as it can go without a person: spec, plan,
   * then every task through Build, Verify and the change gate, in dependency order and in
   * parallel up to `concurrency`. Returns when it ends or waits on someone.
   */
  async runWorkItem(project: Project, workItemId: string, onProgress: (p: WorkProgress) => void = () => undefined): Promise<WorkItemOutcome> {
    for (let step = 0; step < 100; step++) {
      const wi = await this.#mustLoad(workItemId);
      await this.#showStatus(wi);
      if (TERMINAL_WORK_ITEM_STATES.has(wi.state)) {
        await this.#announceEnd(wi, project);
        onProgress({ kind: 'done', state: wi.state });
        return { state: wi.state };
      }
      switch (wi.state) {
        case 'blocked': {
          const by = await this.#unblockFromIssue(wi);
          if (!by) return { state: 'blocked', waitingFor: wi.blockedReason ?? 'a person' };
          onProgress({ kind: 'unblocked', by });
          continue;
        }
        case 'received':
        case 'specifying':
          if (wi.kind === 'breakdown') await this.runBreakdown(project, workItemId, onProgress);
          else await this.runSpecify(project, workItemId, onProgress);
          continue;
        case 'awaiting_spec_approval':
          if (wi.kind === 'breakdown') {
            if (!(await this.#breakdownGate(project, wi, onProgress))) return { state: wi.state, waitingFor: 'breakdown approval: /approve or /reject on the issue' };
            continue;
          }
          if (!(await this.#specGate(project, wi, onProgress))) return { state: wi.state, waitingFor: 'spec approval: /approve or /reject on the issue' };
          continue;
        case 'broken_down': {
          await this.#submitFromIssue(project, wi, onProgress);
          if (await this.#finishBreakdown(await this.#mustLoad(workItemId))) continue;
          const after = await this.#mustLoad(workItemId);
          const left = after.breakdown?.items.filter((i) => !i.submitted).length ?? 0;
          return { state: after.state, waitingFor: left ? `${left} request${left > 1 ? 's' : ''} to submit: /submit <n> on the issue` : 'nothing: every request was submitted' };
        }
        case 'planning':
          if (wi.proposedTasks.length === 0) {
            await this.runPlan(project, workItemId, onProgress);
            continue;
          }
          if (!(await this.#planGate(project, wi, onProgress))) return { state: wi.state, waitingFor: 'plan approval: /approve or /reject on the issue' };
          continue;
        default: {
          await this.#retryFromIssue(wi);
          const waitingFor = await this.#runTasks(project, workItemId, onProgress);
          const after = await this.#mustLoad(workItemId);
          if (TERMINAL_WORK_ITEM_STATES.has(after.state)) continue;
          await this.#showStatus(after);
          return { state: after.state, waitingFor };
        }
      }
    }
    throw new Error(`work item ${workItemId} is not making progress`);
  }

  /** Specify station: the spec agent writes a spec from the issue, or asks its one round of questions. */
  async runSpecify(project: Project, workItemId: string, onProgress: (p: WorkProgress) => void = () => undefined): Promise<void> {
    let wi = await this.#mustLoad(workItemId);
    if (wi.state === 'received') wi = await this.#emit(workItemId, [{ type: 'specifying_started', at: this.#clock() }]);
    if (wi.state !== 'specifying') throw new Error(`work item ${workItemId} is ${wi.state}, not specifying`);
    const item = await this.#tracker().getItem(wi.source);
    const previous = wi.spec ? await this.#specs.get(wi.spec.specId) : undefined;
    const rejection = lastRejection(wi, 'spec_approval');
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'specifier', ...resolveAgent(project.config, 'specifier') };
    await this.#emit(workItemId, [{ type: 'run_started', at: this.#clock(), runId, subjectId: workItemId, station: 'specify', agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId, taskId: workItemId, station: 'specify' });

    const done = await this.#inspect(project, wi, runId, log, {
      role: 'specifier',
      station: 'specify',
      rolePrompt: (files) => specifierPrompt(files),
      input: specifierInput(item, { repos: { main: project.config.project, related: Object.keys(project.related ?? {}) }, ...(previous ? { previous } : {}), ...(rejection ? { rejection } : {}), ...(wi.specQuestions ? { questionsAsked: wi.specQuestions } : {}) }),
    });
    const answer = done.ok ? parseSpecAnswer(done.summary, !wi.specQuestions) : { kind: 'unreadable' as const, reason: done.error };
    await log.write({ type: 'spec_answer', kind: answer.kind });

    if (answer.kind === 'questions') {
      await this.#emit(workItemId, [
        { type: 'spec_questions_asked', at: this.#clock(), questions: answer.questions },
        { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
        { type: 'work_item_blocked', at: this.#clock(), reason: `waiting for @${wi.requester} to answer the spec agent's questions on the issue` },
      ]);
      await this.#say(wi.source, questionsComment(answer.questions, wi.requester), true);
      onProgress({ kind: 'questions', questions: answer.questions });
      return;
    }
    if (answer.kind === 'unreadable') {
      await this.#emit(workItemId, [{ type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' }]);
      await this.#block(wi, `the spec agent could not write a spec: ${answer.reason}`, onProgress);
      return;
    }
    const spec = await this.#specs.save({
      id: wi.spec?.specId ?? this.#id('spec'),
      workItemId,
      title: answer.spec.title || wi.title,
      problem: answer.spec.problem,
      acceptanceCriteria: answer.spec.acceptanceCriteria,
      outOfScope: answer.spec.outOfScope,
      assumptions: answer.spec.assumptions,
    });
    const stored = spec;
    await this.#emit(workItemId, [
      { type: 'spec_drafted', at: this.#clock(), specId: stored.id, version: stored.version },
      { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
    ]);
    const mode = this.#gateMode(await this.#mustLoad(workItemId), 'spec_approval', project.config.gates.specApproval);
    await this.#say(wi.source, specComment(stored, mode), true);
    onProgress({ kind: 'spec', version: stored.version, title: stored.title, criteria: stored.acceptanceCriteria.length });
  }

  /** Plan station: the planner splits the approved spec into tasks; the plan must keep the rules. */
  async runPlan(project: Project, workItemId: string, onProgress: (p: WorkProgress) => void = () => undefined): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    if (wi.state !== 'planning' || wi.proposedTasks.length > 0) throw new Error(`work item ${workItemId} is not waiting for a plan`);
    const spec = (await this.#specFor({ specId: wi.spec?.specId ?? '' })) ?? fail(`work item ${workItemId} has no spec`);
    const repos = { main: project.config.project, related: Object.keys(project.related ?? {}) };
    const rejection = lastRejection(wi, 'plan_check');
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'planner', ...resolveAgent(project.config, 'planner') };
    await this.#emit(workItemId, [{ type: 'run_started', at: this.#clock(), runId, subjectId: workItemId, station: 'plan', agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId, taskId: workItemId, station: 'plan' });

    let draft: PlanDraftTask[] | undefined;
    let followUps: FollowUp[] = [];
    let problems: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const done = await this.#inspect(project, wi, runId, log, {
        role: 'planner',
        station: 'plan',
        rolePrompt: (files) => plannerPrompt(files),
        input: plannerInput(spec, repos, { ...(rejection ? { rejection } : {}), ...(problems.length ? { problems } : {}) }),
        ...(attempt > 1 ? { agentRunId: `${runId}-${attempt}` } : {}),
      });
      if (!done.ok) {
        problems = [done.error];
        break;
      }
      draft = parsePlan(done.summary);
      followUps = parseFollowUps(done.summary);
      problems = draft ? checkPlan(draft, spec.acceptanceCriteria.length, repos, followUps, done.offered) : ['the answer had no JSON plan'];
      await log.write({ type: 'plan_checked', attempt, problems });
      if (problems.length === 0) break;
    }
    if (!draft || problems.length > 0) {
      await this.#emit(workItemId, [{ type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' }]);
      // More tasks than a plan may hold: the request is a project, better split into requests.
      const tooBig = problems.some((p) => p.includes(`at most ${MAX_TASKS}`));
      await this.#block(wi, `the planner's plan breaks the rules: ${problems.join('; ')}${tooBig ? `. This looks too big for one request: open it again with the \`${BREAKDOWN_LABEL}\` label as well, and the factory proposes smaller requests to submit one at a time` : ''}`, onProgress);
      return;
    }
    const ids = new Map(draft.map((t) => [t.key, this.#id('task')]));
    const tasks = draft.map((t) => ({
      taskId: ids.get(t.key)!,
      title: t.title,
      dependsOn: t.dependsOn.map((d) => ids.get(d)!),
      size: t.size,
      description: `${t.description}\n\nCovers acceptance criteri${t.criteria.length > 1 ? 'a' : 'on'} ${t.criteria.join(', ')} of the spec.${t.independent ? `\n\nNeeds nothing from the tasks in other repositories: ${t.independent}` : ''}`,
      ...(t.repo && t.repo !== repos.main ? { repo: t.repo } : {}),
      ...(t.uses?.length ? { uses: t.uses } : {}),
    }));
    await this.#emit(workItemId, [
      { type: 'tasks_planned', at: this.#clock(), tasks, ...(followUps.length ? { followUps: followUps.map(followUpText) } : {}) },
      { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
    ]);
    const after = await this.#mustLoad(workItemId);
    const mode = this.#gateMode(after, 'plan_check', project.config.gates.planCheck);
    const attempt = after.gateDecisions.filter((d) => d.gate === 'plan_check').length + 1;
    await this.#say(wi.source, planComment(after.proposedTasks, mode, attempt, after.followUps), true);
    onProgress({ kind: 'planned', tasks: after.proposedTasks.map((t) => ({ id: t.id, title: t.title, dependsOn: t.dependsOn })) });
  }

  /**
   * Breakdown station: the breakdown agent reads the project and splits the request into smaller
   * requests, in order. It writes no code; a person approves the list, then submits each one.
   */
  async runBreakdown(project: Project, workItemId: string, onProgress: (p: WorkProgress) => void = () => undefined): Promise<void> {
    let wi = await this.#mustLoad(workItemId);
    if (wi.kind !== 'breakdown') throw new Error(`work item ${workItemId} is not a breakdown`);
    if (wi.state === 'received') wi = await this.#emit(workItemId, [{ type: 'specifying_started', at: this.#clock() }]);
    if (wi.state !== 'specifying') throw new Error(`work item ${workItemId} is ${wi.state}, not being broken down`);
    const item = await this.#tracker().getItem(wi.source);
    const rejection = lastRejection(wi, 'spec_approval');
    const repos = { main: project.config.project, related: Object.keys(project.related ?? {}) };
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'specifier', ...resolveAgent(project.config, 'specifier') };
    await this.#emit(workItemId, [{ type: 'run_started', at: this.#clock(), runId, subjectId: workItemId, station: 'specify', agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId, taskId: workItemId, station: 'breakdown' });

    let draft: BreakdownDraft | undefined;
    let problems: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const base = breakdownInput(item, { repos, ...(wi.breakdown ? { previous: wi.breakdown } : {}), ...(rejection ? { rejection } : {}) });
      const done = await this.#inspect(project, wi, runId, log, {
        role: 'specifier',
        station: 'specify',
        rolePrompt: (files) => breakdownPrompt(files),
        input: problems.length ? `${base}\n\n## Your last answer broke these rules\n\n${problems.map((p) => `- ${p}`).join('\n')}\n\nAnswer again, keeping them.` : base,
        ...(attempt > 1 ? { agentRunId: `${runId}-${attempt}` } : {}),
      });
      if (!done.ok) {
        problems = [done.error];
        break;
      }
      draft = parseBreakdown(done.summary);
      problems = draft ? checkBreakdown(draft) : ['the answer had no JSON breakdown'];
      await log.write({ type: 'breakdown_checked', attempt, problems });
      if (problems.length === 0) break;
    }
    if (!draft || problems.length > 0) {
      await this.#emit(workItemId, [{ type: 'run_ended', at: this.#clock(), runId, outcome: 'failed' }]);
      await this.#block(wi, `the breakdown agent could not write a breakdown: ${problems.join('; ')}`, onProgress);
      return;
    }
    const version = (wi.breakdown?.version ?? 0) + 1;
    const after = await this.#emit(workItemId, [
      { type: 'breakdown_drafted', at: this.#clock(), version, summary: draft.summary, items: draft.items },
      { type: 'run_ended', at: this.#clock(), runId, outcome: 'succeeded' },
    ]);
    const mode = this.#gateMode(after, 'spec_approval', project.config.gates.specApproval);
    await this.#say(wi.source, breakdownComment(after.breakdown!, mode), true);
    onProgress({ kind: 'breakdown', version, requests: draft.items.length });
  }

  /** The decision on a breakdown follows `spec_approval`: a person, a checker agent, or nobody. */
  async #breakdownGate(project: Project, wi: WorkItem, onProgress: (p: WorkProgress) => void): Promise<boolean> {
    const breakdown = wi.breakdown ?? fail('no breakdown');
    const mode = this.#gateMode(wi, 'spec_approval', project.config.gates.specApproval);
    if (mode === 'skipped') {
      await this.#decideBreakdown(wi, { mode, verdict: 'approved', decidedBy: 'factory', reason: 'spec_approval is "skip" in factory.yaml' }, onProgress);
      return true;
    }
    if (mode === 'ai') {
      const item = await this.#tracker().getItem(wi.source);
      const check = await this.#check(project, wi, 'breakdown', `# Breakdown check\n\n## The request: ${item.title}\n\n${item.body.trim()}\n\n## The breakdown, version ${breakdown.version}\n\n${breakdownMarkdown(breakdown)}`, onProgress);
      if (!check) return false;
      await this.#decideBreakdown(wi, { mode, verdict: check.verdict, decidedBy: check.by, reason: check.reasons.join(' ') || 'the breakdown check passed' }, onProgress);
      await this.#say(wi.source, checkComment('Breakdown', check));
      return true;
    }
    const decision = await this.#commandFromIssue(wi, breakdownTag(breakdown.version));
    if (!decision) return false;
    await this.#decideBreakdown(wi, { mode: 'human', ...decision }, onProgress);
    return true;
  }

  async #decideBreakdown(wi: WorkItem, d: { mode: GateMode; verdict: 'approved' | 'rejected'; decidedBy: string; reason: string }, onProgress?: (p: WorkProgress) => void): Promise<void> {
    const after = await this.#emit(wi.id, [{ type: 'gate_decided', at: this.#clock(), decisionId: this.#id('gate'), gate: 'spec_approval', subjectId: wi.id, ...d }]);
    onProgress?.({ kind: 'decided', gate: 'spec_approval', verdict: d.verdict, mode: d.mode, by: d.decidedBy, reason: d.reason });
    if (d.verdict === 'approved' && fromTracker(after)) await this.#say(after.source, approvedComment(after.breakdown!, after.id), true);
  }

  /**
   * Opens request `n` of an approved breakdown as an item of its own, labelled like the breakdown
   * so the factory takes it up. It waits for the requests it comes after to merge, unless `anyway`.
   */
  async submitBreakdownItem(project: Project, workItemId: string, n: number, input: { by: string; onBehalfOf?: string; anyway?: boolean; answering?: string }): Promise<{ url: string; id: string }> {
    const wi = await this.#mustLoad(workItemId);
    if (wi.kind !== 'breakdown' || !wi.breakdown) throw new Error(`work item ${workItemId} is not a breakdown`);
    if (wi.state !== 'broken_down') throw new Error(`the breakdown is ${wi.state.replace(/_/g, ' ')}; requests can be submitted once it is approved`);
    const item = wi.breakdown.items.find((i) => i.n === n) ?? fail(`the breakdown has no request ${n}; it has 1 to ${wi.breakdown.items.length}`);
    if (item.submitted) throw new Error(`request ${n} was submitted already, as ${item.submitted.item.url}`);
    if (!input.anyway) {
      const waits = waitingOn(wi.breakdown, n, await this.#mergedItems(wi));
      if (waits.length) throw new Error(`request ${n} comes after ${waits.map((w) => `${w.n} ("${w.title}")`).join(' and ')}, which ${waits.length > 1 ? 'have' : 'has'} not merged yet; submit it anyway to start it now`);
    }
    const tracker = this.#tracker();
    if (!tracker.create) throw new Error(`the ${tracker.id} tracker can't open issues, so requests can't be submitted from here`);
    const source = await tracker.getItem(wi.source);
    const created = await tracker.create(project.repo.id, {
      title: item.title,
      body: submittedBody(item, { title: wi.title, url: wi.source.url, count: wi.breakdown.items.length }),
      labels: submittedLabels(source.labels),
      ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
    });
    await this.#emit(workItemId, [{ type: 'breakdown_item_submitted', at: this.#clock(), n, item: created, by: input.by }]);
    const who = input.onBehalfOf && input.onBehalfOf !== input.by ? `${input.onBehalfOf} (through ${input.by})` : input.by;
    await this.#say(wi.source, `${input.answering ? `${input.answering}\n` : ''}Submitted request ${n}, "${item.title}", for ${who}: ${created.url}`);
    return { url: created.url, id: created.id };
  }

  /** Numbers of a breakdown's requests whose own work has merged. */
  async #mergedItems(wi: WorkItem): Promise<Set<number>> {
    const merged = new Set<number>();
    for (const item of wi.breakdown?.items ?? []) {
      if (!item.submitted) continue;
      const work = await this.findWorkItemBySource(item.submitted.item.id);
      if (work?.state === 'merged') merged.add(item.n);
    }
    return merged;
  }

  /** `/submit <n>` on the breakdown's issue, from someone allowed to decide; each answered once. */
  async #submitFromIssue(project: Project, wi: WorkItem, onProgress: (p: WorkProgress) => void): Promise<void> {
    if (!fromTracker(wi)) return;
    const tracker = this.#tracker();
    const issue = await tracker.getItem(wi.source);
    for (const c of submitCommands(issue.comments)) {
      const tag = answeredTag(c.comment.ref.id, c.n);
      if (issue.comments.some((x) => x.byFactory && x.body.includes(tag))) continue;
      if (!(await tracker.canApprove(wi.source, c.by))) {
        await this.#say(wi.source, `${tag}\n@${c.by}: only people with write access can submit requests.`);
        continue;
      }
      try {
        const created = await this.submitBreakdownItem(project, wi.id, c.n, { by: c.by, anyway: c.anyway, answering: tag });
        onProgress({ kind: 'submitted', n: c.n, url: created.url });
      } catch (error) {
        await this.#say(wi.source, `${tag}\n@${c.by}: request ${c.n} was not submitted: ${error instanceof Error ? error.message : String(error)}.`);
      }
    }
  }

  /** A person decides the spec gate, the plan check or a breakdown (with the CLI, or a console that runs it). */
  async decideWorkItemGate(workItemId: string, input: { by: string; verdict: 'approved' | 'rejected'; reason?: string }): Promise<GateName> {
    const wi = await this.#mustLoad(workItemId);
    const reason = input.reason?.trim() || (input.verdict === 'approved' ? 'approved by a person' : '');
    if (input.verdict === 'rejected' && !reason) throw new Error('a rejection needs a reason');
    const said = `**${wi.state === 'awaiting_spec_approval' ? (wi.kind === 'breakdown' ? 'Breakdown' : 'Spec') : 'Plan'} ${input.verdict}** by ${input.by}${input.verdict === 'rejected' ? `: ${reason}` : '.'}`;
    if (wi.state === 'awaiting_spec_approval' && wi.kind === 'breakdown') {
      if (fromTracker(wi)) await this.#say(wi.source, said);
      await this.#decideBreakdown(wi, { mode: 'human', verdict: input.verdict, decidedBy: input.by, reason });
      return 'spec_approval';
    }
    if (wi.state === 'awaiting_spec_approval') {
      await this.#decideSpec(wi, { mode: 'human', verdict: input.verdict, decidedBy: input.by, reason });
      if (fromTracker(wi)) await this.#say(wi.source, said);
      return 'spec_approval';
    }
    if (wi.state === 'planning' && wi.proposedTasks.length > 0) {
      await this.#decidePlan(wi, { mode: 'human', verdict: input.verdict, decidedBy: input.by, reason });
      if (fromTracker(wi)) await this.#say(wi.source, said);
      return 'plan_check';
    }
    throw new Error(`work item ${workItemId} is ${wi.state}; no spec or plan is waiting for a decision`);
  }

  /**
   * Raises a paused task's spend cap by `extraUsd` (0 = resume under the same cap, e.g. after
   * the requester's own cap was raised). A build builds again; a verify carries on.
   */
  async extendTaskBudget(given: Project, workItemId: string, taskId: string, input: { by: string; extraUsd: number }): Promise<number> {
    const wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    const project = projectFor(given, task);
    if (task.state !== 'budget_exceeded') throw new Error(`task ${taskId} is ${task.state}, not paused for budget`);
    if (!Number.isFinite(input.extraUsd) || input.extraUsd < 0) throw new Error('the extension must be zero or more');
    const newLimitUsd = (task.budgetUsd ?? project.config.budgets.perTaskUsd) + input.extraUsd;
    await this.#emit(workItemId, [{ type: 'task_budget_extended', at: this.#clock(), taskId, extendedBy: input.by, newLimitUsd }]);
    if (fromTracker(wi)) await this.#say(wi.source, `**${task.title}**: ${input.by} raised its budget to $${newLimitUsd.toFixed(2)}; carrying on.`);
    return newLimitUsd;
  }

  /** Raises a requester's daily or monthly cap for the current period. */
  async extendUserBudget(input: { requester: string; period: BudgetPeriod; extraUsd: number; by: string }): Promise<void> {
    await extendUserBudget(this.#deps.store, { ...input, at: this.#clock() });
  }

  /** What a requester has spent today and this month, against the project's caps. */
  async spendOf(requester: string): Promise<UserSpend> {
    return userSpend(this.#deps.store, requester, this.#clock());
  }

  /** A person lets a blocked work item continue. */
  async resumeWorkItem(workItemId: string, by: string): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    if (wi.state !== 'blocked') throw new Error(`work item ${workItemId} is ${wi.state}, not blocked`);
    await this.#emit(workItemId, [{ type: 'work_item_unblocked', at: this.#clock() }]);
    if (fromTracker(wi)) await this.#say(wi.source, `Continuing, at @${by}'s request.`);
  }

  /**
   * After the factory was stopped: closes runs that never ended and sends builds that were
   * cut off back to build again. Only for work the caller knows is not running elsewhere.
   */
  async recoverWorkItem(workItemId: string): Promise<string[]> {
    const wi = await this.#mustLoad(workItemId);
    const notes: string[] = [];
    const events: WorkItemEvent[] = [];
    for (const run of wi.runs) {
      if (run.endedAt === undefined) {
        events.push({ type: 'run_ended', at: this.#clock(), runId: run.id, outcome: 'stopped' });
        notes.push(`${run.id} (${run.station}) was cut off`);
      }
    }
    if (!TERMINAL_WORK_ITEM_STATES.has(wi.state) && wi.state !== 'blocked') {
      for (const task of wi.tasks) {
        if (task.state === 'building') {
          events.push({ type: 'task_interrupted', at: this.#clock(), taskId: task.id, reason: 'the factory stopped during the build; building again' });
          notes.push(`${task.id} builds again`);
        }
      }
    }
    if (events.length) await this.#emit(workItemId, events);
    return notes;
  }

  async #specGate(project: Project, wi: WorkItem, onProgress: (p: WorkProgress) => void): Promise<boolean> {
    const spec = wi.spec ?? fail('no spec');
    const mode = this.#gateMode(wi, 'spec_approval', project.config.gates.specApproval);
    if (mode === 'skipped') {
      await this.#decideSpec(wi, { mode, verdict: 'approved', decidedBy: 'factory', reason: 'spec_approval is "skip" in factory.yaml' }, onProgress);
      return true;
    }
    if (mode === 'ai') {
      const doc = (await this.#specs.get(spec.specId, spec.version)) ?? fail('spec not found');
      const item = await this.#tracker().getItem(wi.source);
      const repos = reposSection({ main: project.config.project, related: Object.keys(project.related ?? {}) }).join('\n');
      const check = await this.#check(project, wi, 'spec', `# Spec check\n\n## The request: ${item.title}\n\n${item.body.trim()}${repos ? `\n${repos}` : ''}\n\n## The spec, version ${doc.version}: ${doc.title}\n\n${specBody(doc)}`, onProgress);
      if (!check) return false;
      await this.#decideSpec(wi, { mode, verdict: check.verdict, decidedBy: check.by, reason: check.reasons.join(' ') || 'the spec check passed' }, onProgress);
      await this.#say(wi.source, checkComment('Spec', check));
      return true;
    }
    const decision = await this.#commandFromIssue(wi, gateTag('spec', spec.version));
    if (!decision) return false;
    await this.#decideSpec(wi, { mode: 'human', ...decision }, onProgress);
    return true;
  }

  async #planGate(project: Project, wi: WorkItem, onProgress: (p: WorkProgress) => void): Promise<boolean> {
    const mode = this.#gateMode(wi, 'plan_check', project.config.gates.planCheck);
    if (mode === 'skipped') {
      await this.#decidePlan(wi, { mode, verdict: 'approved', decidedBy: 'factory', reason: 'plan_check is "skip" in factory.yaml' }, onProgress);
      return true;
    }
    if (mode === 'ai') {
      const doc = (await this.#specFor({ specId: wi.spec?.specId ?? '' })) ?? fail('spec not found');
      const name = new Map(wi.proposedTasks.map((t, i) => [t.id, `T${i + 1}`]));
      const plan = wi.proposedTasks
        .map((t) => `### ${name.get(t.id)}: ${t.title} (${t.size}${t.dependsOn.length ? `, after ${t.dependsOn.map((d) => name.get(d)).join(', ')}` : ''}${t.repo ? `, in ${t.repo}` : ''})\n\n${t.description ?? ''}`)
        .join('\n\n');
      const followUps = wi.followUps?.length ? `\n\n## Left for a person after the work merges\n\n${wi.followUps.map((f) => `- ${f}`).join('\n')}` : '';
      const check = await this.#check(project, wi, 'plan', `# Plan check\n\n## The spec: ${doc.title}\n\n${specBody(doc)}\n\n## The plan\n\n${plan}${followUps}`, onProgress);
      if (!check) return false;
      await this.#decidePlan(wi, { mode, verdict: check.verdict, decidedBy: check.by, reason: check.reasons.join(' ') || 'the plan check passed' }, onProgress);
      await this.#say(wi.source, checkComment('Plan', check));
      return true;
    }
    const attempt = wi.gateDecisions.filter((d) => d.gate === 'plan_check').length + 1;
    const decision = await this.#commandFromIssue(wi, gateTag('plan', attempt));
    if (!decision) return false;
    await this.#decidePlan(wi, { mode: 'human', ...decision }, onProgress);
    return true;
  }

  async #decideSpec(wi: WorkItem, d: { mode: GateMode; verdict: 'approved' | 'rejected'; decidedBy: string; reason: string }, onProgress?: (p: WorkProgress) => void): Promise<void> {
    const spec = wi.spec ?? fail('no spec');
    await this.#emit(wi.id, [{ type: 'gate_decided', at: this.#clock(), decisionId: this.#id('gate'), gate: 'spec_approval', subjectId: spec.specId, ...d }]);
    if (d.verdict === 'approved') await this.#specs.approve(spec.specId, spec.version, { by: d.decidedBy, at: this.#clock() });
    onProgress?.({ kind: 'decided', gate: 'spec_approval', verdict: d.verdict, mode: d.mode, by: d.decidedBy, reason: d.reason });
  }

  async #decidePlan(wi: WorkItem, d: { mode: GateMode; verdict: 'approved' | 'rejected'; decidedBy: string; reason: string }, onProgress?: (p: WorkProgress) => void): Promise<void> {
    await this.#emit(wi.id, [{ type: 'gate_decided', at: this.#clock(), decisionId: this.#id('gate'), gate: 'plan_check', subjectId: wi.id, ...d }]);
    onProgress?.({ kind: 'decided', gate: 'plan_check', verdict: d.verdict, mode: d.mode, by: d.decidedBy, reason: d.reason });
  }

  /** `ai` falls back to a person after the checker rejected twice, so a disagreement can't loop. */
  #gateMode(wi: WorkItem, gate: 'spec_approval' | 'plan_check', configured: GateMode): GateMode {
    if (configured !== 'ai') return configured;
    const rejections = wi.gateDecisions.filter((d) => d.gate === gate && d.mode === 'ai' && d.verdict === 'rejected').length;
    return rejections >= 2 ? 'human' : 'ai';
  }

  /** The last /approve or /reject after `tag` from someone allowed to decide. */
  async #commandFromIssue(wi: WorkItem, tag: string): Promise<{ verdict: 'approved' | 'rejected'; decidedBy: string; reason: string } | undefined> {
    if (!fromTracker(wi)) return undefined;
    const tracker = this.#tracker();
    const item = await tracker.getItem(wi.source);
    const commands = commandsAfter(item.comments, tag).filter((c) => c.kind !== 'retry');
    for (const c of commands.reverse()) {
      if (!(await tracker.canApprove(wi.source, c.by))) continue;
      if (c.kind === 'approve') return { verdict: 'approved', decidedBy: c.by, reason: c.note || 'approved on the issue' };
      if (c.kind === 'reject' && c.reason) return { verdict: 'rejected', decidedBy: c.by, reason: c.reason };
    }
    return undefined;
  }

  /** Answers to the spec agent's questions, or a /retry from someone allowed to decide. */
  async #unblockFromIssue(wi: WorkItem): Promise<string | undefined> {
    if (!fromTracker(wi)) return undefined;
    const tracker = this.#tracker();
    const item = await tracker.getItem(wi.source);
    if (wi.specQuestions && wi.blockedFrom === 'specifying' && wi.blockedReason?.startsWith('waiting for')) {
      const replies = repliesAfter(item.comments, gateTag('questions', 1));
      if (replies.length > 0) {
        await this.#emit(wi.id, [{ type: 'work_item_unblocked', at: this.#clock() }]);
        return replies[0]!.author.handle ?? replies[0]!.author.name;
      }
      return undefined;
    }
    for (const c of commandsAfter(item.comments, 'cradleworks:blocked:').reverse()) {
      if (c.kind === 'retry' && (await tracker.canApprove(wi.source, c.by))) {
        await this.#emit(wi.id, [{ type: 'work_item_unblocked', at: this.#clock() }]);
        return c.by;
      }
    }
    return undefined;
  }

  /**
   * `/retry <note>` on the issue, after the comment saying a task needs a person, gives that task
   * another attempt with the note, as `factory retry <task> --note` does.
   */
  async #retryFromIssue(wi: WorkItem): Promise<void> {
    if (!fromTracker(wi) || !wi.tasks.some((t) => t.state === 'escalated')) return;
    const tracker = this.#tracker();
    const item = await tracker.getItem(wi.source);
    for (const task of wi.tasks.filter((t) => t.state === 'escalated')) {
      const c = commandsAfter(item.comments, `factory retry ${task.id}`).findLast((x) => x.kind === 'retry');
      if (!c || !(await tracker.canApprove(wi.source, c.by))) continue;
      const note = retryNote(c.note);
      await this.retryTask(wi.id, task.id, { by: c.by, ...(note ? { note } : {}) });
    }
  }

  async #block(wi: WorkItem, reason: string, onProgress: (p: WorkProgress) => void): Promise<void> {
    await this.#emit(wi.id, [{ type: 'work_item_blocked', at: this.#clock(), reason }]);
    onProgress({ kind: 'blocked', reason });
    await this.#say(wi.source, `${gateTag('blocked', `${wi.id}:${wi.version}`)}\n**Stopped, needs a person:** ${reason}\n\nFix what's needed (edit the issue, or answer below), then reply **\`/retry\`**.`, true);
  }

  /** Runs every task that can move, in parallel up to the project's concurrency; returns what it waits on. */
  async #runTasks(project: Project, workItemId: string, onProgress: (p: WorkProgress) => void): Promise<string> {
    const running = new Map<string, Promise<void>>();
    const started = new Set<string>();
    // The whole feature's check in one repository stops, approved, to wait for the others; it may
    // start again in this pass to merge once they're approved, a bounded number of times.
    const again = new Map<string, number>();
    const release = async (taskId: string) => {
      const t = (await this.#mustLoad(workItemId)).tasks.find((x) => x.id === taskId);
      const n = again.get(taskId) ?? 0;
      if (t?.feature && t.state === 'ready' && t.changeApproved && n < 3) {
        again.set(taskId, n + 1);
        started.delete(taskId);
      }
    };
    for (;;) {
      let wi = await this.#mustLoad(workItemId);
      if (TERMINAL_WORK_ITEM_STATES.has(wi.state) || wi.state === 'blocked') break;
      if (running.size === 0 && wantsFeatureBranch(this.#deps.sourceControl, wi)) wi = await this.#branchWorkItem(project, wi);
      if (running.size === 0 && featureCheckDue(wi)) {
        wi = await this.#startFeatureCheck(project, wi);
        if (wi.state === 'blocked') break;
      }
      for (const task of wi.tasks) {
        if (started.has(task.id) || !canMove(wi, task, projectFor(project, task), project)) continue;
        started.add(task.id);
        const run = this.#withSlot(project.config.project, project.config.concurrency, () => this.#runOneTask(project, wi, task, onProgress))
          .then(() => release(task.id))
          .finally(() => running.delete(task.id));
        running.set(task.id, run);
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }
    return waitingSummary(await this.#mustLoad(workItemId));
  }

  /**
   * Gives a work item of several tasks a branch of its own in every repository they change, made
   * from the base before any task starts: the tasks merge there, and nothing reaches the base
   * until a person approves the whole feature.
   */
  async #branchWorkItem(project: Project, wi: WorkItem): Promise<WorkItem> {
    const name = `factory/${shortId(wi.id)}`;
    const repos = reposInPlanOrder(wi);
    for (const repo of repos) {
      const p = projectNamed(project, repo);
      const base = wi.baseBranch ?? p.baseBranch ?? 'main';
      const dir = join(this.#deps.workRoot, shortId(wi.id), `branch-${repo.replace(/[^A-Za-z0-9._-]/g, '_')}-${shortId(this.#id('run'))}`);
      mkdirSync(dir, { recursive: true });
      try {
        const copy = await this.#deps.sourceControl.clone(p.repo, join(dir, 'source'), { ref: base, depth: 1 });
        await this.#deps.sourceControl.createBranch(copy, name);
        // No task has used it yet: a branch left by an earlier try is started again from the base.
        await this.#deps.sourceControl.push(copy, name, { replace: true });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const after = await this.#emit(wi.id, [{ type: 'work_item_branched', at: this.#clock(), branch: name, repos }]);
    if (fromTracker(wi)) {
      const where = repos.length > 1 ? `in ${repos.map((r) => `\`${r}\``).join(' and ')}` : '';
      await this.#say(wi.source, `The ${wi.tasks.length} tasks merge into the branch \`${name}\`${where ? ` ${where}` : ''}, each once its checks and the reviewer pass. When all have merged, the whole feature is checked together, and you approve it once before anything reaches ${wi.baseBranch ?? project.baseBranch ?? 'main'}.`).catch(() => undefined);
    }
    return after;
  }

  /**
   * Every task has merged into the work item's branch: opens one pull request per repository from
   * there into the base, bringing in what the base gained first, and starts the final check of the
   * whole feature in each. A conflict with the base waits for a person.
   */
  async #startFeatureCheck(project: Project, wi: WorkItem): Promise<WorkItem> {
    const own = wi.featureBranch ?? fail('no branch of its own');
    const done = wi.tasks.filter((t) => t.state === 'merged');
    const features: FeatureTask[] = [];
    for (const repo of reposInPlanOrder(wi).filter((r) => done.some((t) => (t.repo ?? wi.projectId) === r))) {
      const p = projectNamed(project, repo);
      const base = wi.baseBranch ?? p.baseBranch ?? 'main';
      try {
        await this.#deps.sourceControl.updateBranch?.(p.repo, own.name, base);
      } catch (error) {
        if (!(error instanceof AdapterError) || error.code !== 'merge_conflict') throw error;
        await this.#hold(wi, `\`${own.name}\` in ${repo} conflicts with what has merged into ${base} since the work started: merge ${base} into it by hand`);
        return this.#mustLoad(wi.id);
      }
      const tasks = done.filter((t) => (t.repo ?? wi.projectId) === repo);
      const pr = await this.#deps.sourceControl.openPR({ repo: p.repo, head: own.name, base, title: wi.title, body: featurePrBody(wi, tasks, base) });
      const tests = tasks.map((t) => t.acceptanceTests).filter((t): t is NonNullable<Task['acceptanceTests']> => !!t && t.files.length > 0);
      const protectedPaths = [...new Set(tasks.flatMap((t) => t.protectedPaths ?? []))].sort();
      features.push({
        taskId: this.#id('task'),
        title: `The whole feature in ${repo}`,
        description: featureDescription(wi, tasks, own.name, base),
        ...(repo !== wi.projectId ? { repo } : {}),
        branch: own.name,
        pr,
        dependsOn: features.map((f) => f.taskId),
        ...(tests.length ? { acceptanceTests: { runId: tests.map((t) => t.runId).join(','), files: tests.flatMap((t) => t.files), patch: tests.map((t) => t.patch.replace(/\n?$/, '\n')).join('') } } : {}),
        ...(protectedPaths.length ? { protectedPaths } : {}),
      });
    }
    const after = await this.#emit(wi.id, [{ type: 'feature_check_started', at: this.#clock(), tasks: features }]);
    if (fromTracker(wi)) {
      await this.#say(wi.source, `Every task has merged into \`${own.name}\`. Checking the whole feature before it reaches the base branch:\n\n${features.map((f) => `- ${f.title}: ${f.pr.url}`).join('\n')}`).catch(() => undefined);
    }
    return after;
  }

  async #runOneTask(project: Project, wi: WorkItem, task: Task, onProgress: (p: WorkProgress) => void): Promise<void> {
    const target = projectFor(project, task);
    try {
      const outcome = await this.runTask(project, wi.id, task.id, (progress) => {
        onProgress({ kind: 'task', taskId: task.id, title: task.title, progress });
        if (progress.kind === 'built' && progress.outcome.outcome === 'pr_opened' && !progress.outcome.reworked && fromTracker(wi)) {
          void this.#deps.tracker?.link(wi.source, { kind: 'pull_request', url: progress.outcome.pr.url, title: task.title }).catch(() => undefined);
        }
      });
      onProgress({ kind: 'task_stopped', taskId: task.id, title: task.title, outcome });
      if (!fromTracker(wi)) return;
      if (outcome.state === 'budget_exceeded') {
        await this.#say(wi.source, `**${task.title}** is paused: ${(outcome.reason ?? 'its budget is used up').replace(/^budget: /, '')}.\n\nRaise the cap with \`factory budget extend ${task.id} --usd <amount>\` (or the requester's with \`factory budget extend --user <name> --usd <amount>\`, then \`factory budget extend ${task.id}\`).`);
      } else if (outcome.state === 'escalated' || outcome.state === 'failed') {
        const help = outcome.state === 'escalated' ? await this.#stopHelp(wi.id, task.id) : undefined;
        const pr = outcome.pr ? ` ([pull request](${outcome.pr.url}))` : '';
        await this.#say(
          wi.source,
          help
            ? `**${task.title}** needs a person${pr}.\n\n${stopHelpMarkdown(help)}\n\nReply **\`/retry <your note>\`** to give it another go with your note (or \`factory retry ${task.id} --note "…"\`), or stop with \`factory cancel ${wi.id}\`.`
            : `**${task.title}** ${outcome.state === 'failed' ? 'failed' : 'needs a person'}: ${outcome.reason ?? 'see the run log'}${pr}\n\n${outcome.state === 'escalated' ? `Reply **\`/retry <what to do differently>\`** to give it another go (or \`factory retry ${task.id} --note "…"\`), or stop with \`factory cancel ${wi.id}\`.` : `Cancel with \`factory cancel ${wi.id}\`, or file the task again.`}`,
        );
      } else if (outcome.awaitingApproval && outcome.pr && task.feature) {
        // One message once every repository's check has passed: the person decides once.
        const now = await this.#mustLoad(wi.id);
        const features = now.tasks.filter((t) => t.feature && t.state !== 'cancelled');
        if (features.every((t) => (t.state === 'ready' && !t.changeApproved) || t.state === 'merged')) {
          const base = wi.baseBranch ?? project.baseBranch ?? 'main';
          await this.#say(
            wi.source,
            `**The whole feature passed its final check** and is ready for your decision:\n\n${features.map((t) => `- ${t.title}: ${t.pr?.url ?? ''}`).join('\n')}\n\nApprove it once, in the console, with \`factory approve ${task.id}\`, or with an approving review on any of these pull requests: each then merges into ${base} in order. Request changes on one to send it back.`,
          );
        }
      } else if (outcome.awaitingApproval && outcome.pr) {
        await this.#say(wi.source, `**${task.title}** passed verification and is ready for review: ${outcome.pr.url}. Approve it on the pull request (or \`factory approve ${task.id}\`), or request changes to send it back.`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onProgress({ kind: 'task_error', taskId: task.id, title: task.title, error: message });
      if (fromTracker(wi)) await this.#say(wi.source, `**${task.title}** stopped on an error: ${message}`);
    }
  }

  /** Why a task stopped for a person and what they can try, from its history. */
  async #stopHelp(workItemId: string, taskId: string): Promise<StopHelp | undefined> {
    try {
      const wi = await this.#mustLoad(workItemId);
      const task = wi.tasks.find((t) => t.id === taskId);
      if (!task) return undefined;
      return explainStop(task, await this.#deps.store.query({ streamIds: [workItemId] }));
    } catch {
      return undefined;
    }
  }

  async #withSlot<T>(key: string, size: number, fn: () => Promise<T>): Promise<T> {
    let slot = this.#slots.get(key);
    if (!slot) this.#slots.set(key, (slot = { free: size, waiting: [] }));
    if (slot.free > 0) slot.free--;
    else await new Promise<void>((resolve) => slot!.waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = slot.waiting.shift();
      if (next) next();
      else slot.free++;
    }
  }

  /** A read-only agent in a fresh sandbox on the base branch: spec, plan and check agents. */
  /**
   * The reviewer agent on the change checked out in `sandbox`, against `base`. A reviewer whose
   * verdict can't be read, or whose run fails, gets one more run: a lost verdict says nothing
   * about the change, and a second miss escalates. Returns `stop` instead of a review when the
   * run hit a budget cap.
   */
  async #runReviewer(
    project: Project,
    log: RunLog,
    runId: string,
    profile: AgentProfile,
    sandbox: SandboxHandle,
    base: string,
    input: string,
    charge: { project: Project; workItemId?: string; taskId?: string },
    check?: AgentCheckConfig,
  ): Promise<{ review: ReviewResult; lost?: string; stop?: undefined; cost: number; tree: string[] } | { review?: undefined; stop: string; cost: number; tree: string[] }> {
    const task = charge.workItemId && charge.taskId ? (await this.#mustLoad(charge.workItemId)).tasks.find((t) => t.id === charge.taskId) : undefined;
    const names = await this.#deps.sandbox.exec(sandbox, ['git', 'diff', '--name-only', '--no-renames', `origin/${base}...HEAD`]);
    const changedFiles = names.exitCode === 0 ? names.stdout.split('\n').filter(Boolean) : undefined;
    const pack = await this.#context(project, sandbox, 'reviewer', base, log, check, { uses: task ? taskUses(task) : [], ...(changedFiles ? { changedFiles } : {}) });
    const contextFiles = pack.readPaths;
    const who = check ? `the ${check.name} check` : 'the reviewer';
    const limits = { maxWallSeconds: this.#deps.reviewWallSeconds ?? 900, maxSpendUsd: project.config.budgets.perTaskUsd * (check?.maxShare ?? 1) };
    const rolePrompt = check ? agentCheckPrompt(contextFiles, base, check.name, check.skill) : reviewerPrompt(project.config, contextFiles, base);
    const agentRunId = (n: number) => `${runId}${check ? `-check-${check.name}` : ''}${n === 1 ? '' : '-review2'}`;
    let done: Extract<AgentEvent, { type: 'done' }> | undefined;
    let cost = 0;
    for (let reviewAttempt = 1; reviewAttempt <= 2; reviewAttempt++) {
      await log.write({ type: 'agent_started', agent: profile.agent, model: profile.model, limits });
      done = await this.#runAgent(log, {
        runId: agentRunId(reviewAttempt),
        profile,
        sandbox,
        rolePrompt: withContext(rolePrompt, pack),
        input: reviewAttempt === 1 ? input : `${input}\n\n${REVIEW_RETRY_NOTE}`,
        contextFiles,
        tools: { allow: [], deny: ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'] },
        limits,
      }, { ...charge, skills: pack.opened, knowledge: pack });
      cost += done?.total.costUsd ?? 0;
      const lost = done?.outcome === 'failed' && !(done.error && isBudgetStop(done.error));
      const unreadable = done?.outcome === 'succeeded' && isUnreadableReview(parseReview(done.summary, profile.model));
      if (reviewAttempt === 2 || !(lost || unreadable)) break;
      await log.write({ type: 'review_retried', ...(check ? { check: check.name } : {}), reason: unreadable ? 'the verdict could not be read' : `the run failed${done?.error ? `: ${done.error}` : ''}` });
    }
    const stop = done?.error;
    if (stop && isBudgetStop(stop)) {
      if (!check) await log.write({ type: 'step_failed', step: 'review', error: stop });
      return { stop, cost, tree: pack.tree };
    }
    const parsed = done?.outcome === 'succeeded' ? parseReview(done.summary, profile.model) : undefined;
    const lost = !parsed
      ? `${who} run ended ${done?.outcome ?? 'without a result'}${done?.error ? `: ${done.error}` : ''}`
      : isUnreadableReview(parsed)
        ? parsed.reasons[0]!.replace(/\.$/, '')
        : undefined;
    const found: ReviewResult = parsed ?? { verdict: 'escalate', risk: 'high', reasons: [`The reviewer run ended ${done?.outcome ?? 'without a result'}${done?.error ? `: ${done.error}` : ''}.`], model: profile.model };
    // A cited rule, as the reviewer wrote it, becomes the rule's id, or is dropped when it names none.
    const citations = found.citations?.map(({ rule, ...c }) => {
      const id = rule ? citedRule(rule, pack.knowledge, pack.root) : undefined;
      return id ? { ...c, rule: id } : c;
    });
    const review: ReviewResult = citations ? { ...found, citations } : found;
    if (!check) await log.write({ type: 'review_decided', ...review });
    return { review, cost, tree: pack.tree, ...(lost ? { lost } : {}) };
  }

  /**
   * The project's agent checks, one after another in the Verify sandbox, each a reviewer with one
   * focus. A check that reaches its ceiling (`max_share` of the task's budget) couldn't check; a
   * stop from the task's or requester's own caps ends Verify, as for the reviewer.
   */
  async #runAgentChecks(
    project: Project,
    log: RunLog,
    runId: string,
    sandbox: SandboxHandle,
    base: string,
    input: string,
    charge: { project: Project; workItemId?: string; taskId?: string },
    only?: string,
  ): Promise<{ results: AgentCheckResult[]; cost: number; stop?: string }> {
    const results: AgentCheckResult[] = [];
    let cost = 0;
    const reviewer = resolveAgent(project.config, 'reviewer');
    for (const check of (project.config.verify.agentChecks ?? []).filter((c) => !only || c.name === only)) {
      const profile: AgentProfile = { role: 'reviewer', agent: check.agent ?? reviewer.agent, model: check.model ?? reviewer.model };
      const r = await this.#runReviewer(project, log, runId, profile, sandbox, base, input, charge, check);
      cost += r.cost;
      const advisory = advisoryReason(check, [...r.tree, ...(check.drill ?? [])]);
      const base_ = { name: check.name, skill: check.skill, blocking: check.blocks && !advisory, ...(advisory ? { advisoryReason: advisory } : {}), model: profile.model, costUsd: r.cost };
      let result: AgentCheckResult;
      if (!r.review) {
        const taskStop = await this.#budgetStop(charge);
        if (taskStop) {
          await log.write({ type: 'step_failed', step: `agent check ${check.name}`, error: taskStop });
          return { results, cost, stop: taskStop };
        }
        const ceiling = project.config.budgets.perTaskUsd * check.maxShare;
        result = { ...base_, verdict: 'escalate', risk: 'high', reasons: [], couldNotCheck: `it reached its ceiling of $${ceiling.toFixed(2)} (max_share ${check.maxShare} of the task's budget)` };
      } else if (r.lost) {
        result = { ...base_, verdict: 'escalate', risk: 'high', reasons: [], couldNotCheck: r.lost };
      } else {
        result = { ...base_, verdict: r.review.verdict, risk: r.review.risk, reasons: r.review.reasons, ...(r.review.citations ? { citations: r.review.citations } : {}) };
      }
      await log.write({ type: 'agent_check_decided', ...result });
      results.push(result);
    }
    return { results, cost };
  }

  /** Whether the task's or requester's caps now stop further runs. */
  async #budgetStop(charge: { project: Project; workItemId?: string; taskId?: string }): Promise<string | undefined> {
    if (!charge.workItemId) return undefined;
    const wi = await this.#mustLoad(charge.workItemId);
    const task = charge.taskId ? wi.tasks.find((t) => t.id === charge.taskId) : undefined;
    return checkBudget(charge.project.config, task, await userSpend(this.#deps.store, wi.requester, this.#clock())).stop;
  }

  /**
   * Reviews a change the factory did not build: `patch` applied to `base` in a fresh sandbox
   * and judged by the same reviewer, prompt and verdict reading as Verify's. No checks run,
   * nothing is pushed, and no work item is charged; the run is capped at the project's
   * per-task budget. For reviewing a change by hand, and for drills that hand the reviewer a
   * change known to be wrong.
   */
  async reviewChange(project: Project, input: { title: string; description: string; patch: string; base?: string; check?: string }): Promise<ReviewChangeOutcome> {
    // A check from a pack is found once its packs are loaded, in the sandbox below.
    const own = input.check ? project.config.verify.agentChecks?.find((c) => c.name === input.check) : undefined;
    if (input.check && !own && !this.#deps.knowledge) return { runId: '', error: `no agent check "${input.check}" in verify.agent_checks`, cost: 0 };
    const base = input.base ?? project.baseBranch ?? 'main';
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'reviewer', ...resolveAgent(project.config, 'reviewer') };
    await log.write({ type: 'run_context', station: 'review', title: input.title, base, ...(input.check ? { check: input.check } : {}) });
    const checkoutDir = join(this.#deps.workRoot, 'review', shortId(runId));
    let sandbox: SandboxHandle | undefined;
    let step = 'clone';
    try {
      mkdirSync(checkoutDir, { recursive: true });
      const checkout = await this.#deps.sourceControl.clone(project.repo, join(checkoutDir, 'source'), { ref: base });
      await log.write({ type: 'checkout_cloned', path: checkout.path, repo: project.repo.id });
      step = 'sandbox';
      const network = withHosts(project.config.network, this.#deps.runtime.requiredHosts(profile));
      const branch = `factory/${shortId(runId)}-review`;
      sandbox = await this.#deps.sandbox.create({ taskId: `${shortId(runId)}-review`, source: checkout, baseRef: `origin/${base}`, branch, image: project.config.stack.image, network });
      await log.write({ type: 'sandbox_created', sandboxId: sandbox.id, branch, baseRef: `origin/${base}`, network });
      step = 'apply';
      // Files only, as an agent writes them: the checkout's index belongs to the commit below,
      // made from outside the sandbox as Build's is.
      const applied = await this.#deps.sandbox.exec(sandbox, ['git', 'apply', '--whitespace=nowarn', '-'], { stdin: input.patch });
      if (applied.exitCode !== 0) throw new Error(`the patch does not apply to ${base}: ${(applied.stderr || applied.stdout).trim()}`);
      const sha = (await this.#deps.sourceControl.commit({ repo: project.repo, path: sandbox.workspacePath }, `${input.title}\n\nChange under review (run ${runId}).`)).sha;
      await log.write({ type: 'changes_committed', sha });
      step = 'review';
      const input_ = reviewInput({ title: input.title, description: input.description }, []);
      const judged = input.check && !own ? await this.#withPackChecks(project, sandbox, base, log) : project;
      const check = input.check ? judged.config.verify.agentChecks?.find((c) => c.name === input.check) : undefined;
      if (input.check && !check) throw new Error(`no agent check "${input.check}" in verify.agent_checks or the project's packs`);
      if (check) {
        const ran = await this.#runAgentChecks(judged, log, runId, sandbox, base, input_, { project: judged }, check.name);
        const result = ran.results[0];
        if (!result) return { runId, error: `the ${check.name} check did not run`, cost: ran.cost };
        // A check that gave no verdict couldn't review: never a pass, never a send-back.
        if (result.couldNotCheck) return { runId, error: `${check.name}: ${result.couldNotCheck}`, cost: ran.cost };
        return { runId, review: { verdict: result.verdict, risk: result.risk, reasons: result.reasons, model: result.model }, cost: ran.cost };
      }
      const reviewed = await this.#runReviewer(project, log, runId, profile, sandbox, base, input_, { project });
      return reviewed.review ? { runId, review: reviewed.review, cost: reviewed.cost } : { runId, stop: reviewed.stop, cost: reviewed.cost };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await log.write({ type: 'step_failed', step, error: message });
      return { runId, error: `${step}: ${message}`, cost: 0 };
    } finally {
      if (sandbox) await this.#teardown(log, sandbox);
      rmSync(checkoutDir, { recursive: true, force: true });
    }
  }

  /**
   * What `role` would be given on the base branch, for a task if one is named (its planned
   * "uses" and the rules a review cited), without running an agent: a fresh checkout and sandbox,
   * the same loading and budget as a run, nothing kept or logged in the store.
   */
  async previewContext(project: Project, opts: { role: AgentRole; base?: string; workItemId?: string; taskId?: string; changedFiles?: string[] }): Promise<ContextPreview> {
    const wi = opts.workItemId ? await this.#mustLoad(opts.workItemId) : undefined;
    const task = wi && opts.taskId ? wi.tasks.find((t) => t.id === opts.taskId) : undefined;
    if (opts.taskId && !task) throw new Error(`no task ${opts.taskId} in ${opts.workItemId ?? 'that work item'}`);
    const base = opts.base ?? wi?.baseBranch ?? project.baseBranch ?? 'main';
    const events: Array<{ type: string; payload: unknown }> = [];
    const memory = { append: async (_id: string, es: Array<{ type: string; payload: unknown }>) => void events.push(...es.map(({ type, payload }) => ({ type, payload }))) } as unknown as StateStore;
    const runId = this.#id('run');
    const log = new RunLog(memory, runId, this.#clock);
    const checkoutDir = join(this.#deps.workRoot, 'preview', shortId(runId));
    let sandbox: SandboxHandle | undefined;
    try {
      mkdirSync(checkoutDir, { recursive: true });
      const checkout = await this.#deps.sourceControl.clone(project.repo, join(checkoutDir, 'source'), { ref: base });
      const branch = `factory/${shortId(runId)}-preview`;
      sandbox = await this.#deps.sandbox.create({ taskId: `${shortId(runId)}-preview`, source: checkout, baseRef: `origin/${base}`, branch, image: project.config.stack.image, network: { mode: 'none', allow: [] } });
      const uses = task ? taskUses(task) : [];
      const pack = await this.#context(project, sandbox, opts.role, base, log, undefined, { ...(uses.length ? { uses } : {}), ...(opts.changedFiles ? { changedFiles: opts.changedFiles } : {}) });
      return { files: pack.given.files, dropped: pack.given.dropped, budgetBytes: pack.given.budgetBytes, prompt: withKnowledge('', pack.given, pack.root).trim(), uses, events };
    } finally {
      if (sandbox) await this.#deps.sandbox.destroy(sandbox).catch(() => undefined);
      rmSync(checkoutDir, { recursive: true, force: true });
    }
  }

  async #inspect(
    project: Project,
    wi: WorkItem,
    runId: string,
    log: RunLog,
    opts: { role: AgentRole; station: Station; rolePrompt: (contextFiles: string[]) => string; input: string; agentRunId?: string },
  ): Promise<{ ok: true; summary: string | undefined; cost: number; offered: string[] } | { ok: false; error: string; cost: number }> {
    const base = wi.baseBranch ?? project.baseBranch ?? 'main';
    const profile: AgentProfile = { role: opts.role, ...resolveAgent(project.config, opts.role) };
    const tag = `${opts.station}-${shortId(this.#id('run')).slice(4, 12)}`;
    const checkoutDir = join(this.#deps.workRoot, shortId(wi.id), tag);
    let sandbox: SandboxHandle | undefined;
    let step = 'clone';
    try {
      mkdirSync(checkoutDir, { recursive: true });
      const checkout = await this.#deps.sourceControl.clone(project.repo, join(checkoutDir, 'source'), { ref: base });
      await log.write({ type: 'checkout_cloned', path: checkout.path, repo: project.repo.id });
      step = 'sandbox';
      const network = withHosts(project.config.network, this.#deps.runtime.requiredHosts(profile));
      sandbox = await this.#deps.sandbox.create({ taskId: `${shortId(wi.id)}-${tag}`, source: checkout, baseRef: base, branch: `factory/${shortId(wi.id)}-${tag}`, image: project.config.stack.image, network });
      await log.write({ type: 'sandbox_created', sandboxId: sandbox.id, branch: base, baseRef: base, network });
      const pack = await this.#context(project, sandbox, opts.role, base, log);
      const contextFiles = pack.readPaths;
      step = 'agent';
      const limits = { maxWallSeconds: this.#deps.stationWallSeconds ?? 900, maxSpendUsd: project.config.budgets.perTaskUsd };
      await log.write({ type: 'agent_started', agent: profile.agent, model: profile.model, limits });
      const done = await this.#runAgent(log, { runId: opts.agentRunId ?? runId, profile, sandbox, rolePrompt: withContext(opts.rolePrompt(contextFiles), pack), input: opts.input, contextFiles, tools: { allow: [], deny: READ_ONLY }, limits }, { project, workItemId: wi.id, skills: pack.opened, knowledge: pack });
      const cost = done?.total.costUsd ?? 0;
      if (done?.outcome !== 'succeeded') return { ok: false, error: `the ${opts.role} agent run ${done?.outcome ?? 'ended without a result'}${done?.error ? `: ${done.error}` : ''}`, cost };
      const offered = pack.given.catalogue.length ? pack.knowledge.items.flatMap((i) => usesId(i) ?? []) : [];
      return { ok: true, summary: done.summary, cost, offered };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await log.write({ type: 'step_failed', step, error: message });
      return { ok: false, error: `${step}: ${message}`, cost: 0 };
    } finally {
      if (sandbox) {
        await this.#teardown(log, sandbox);
      }
      rmSync(checkoutDir, { recursive: true, force: true });
    }
  }

  /** The ai gate for a spec or plan: a checker agent, in its own run. */
  async #check(project: Project, wi: WorkItem, what: 'spec' | 'plan' | 'breakdown', input: string, onProgress: (p: WorkProgress) => void): Promise<{ verdict: 'approved' | 'rejected'; reasons: string[]; by: string } | undefined> {
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'reviewer', ...resolveAgent(project.config, 'reviewer') };
    const station: Station = what === 'plan' ? 'plan' : 'approve_spec';
    await this.#emit(wi.id, [{ type: 'run_started', at: this.#clock(), runId, subjectId: wi.id, station, agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId: wi.id, taskId: wi.id, station: `${what}_check` });
    const done = await this.#inspect(project, wi, runId, log, { role: 'reviewer', station, rolePrompt: () => checkerPrompt(what), input });
    // Out of budget is not a verdict on the spec or plan: stop and wait for a person.
    const stop = done.ok ? undefined : /budget: .*/.exec(done.error)?.[0];
    if (stop) {
      await this.#emit(wi.id, [{ type: 'run_ended', at: this.#clock(), runId, outcome: 'limit_reached' }]);
      await this.#block(wi, stop, onProgress);
      return undefined;
    }
    const verdict = done.ok ? parseCheck(done.summary) : { verdict: 'rejected' as const, reasons: [`The ${what} check could not run: ${done.error}`] };
    await log.write({ type: 'check_decided', what, ...verdict });
    await this.#emit(wi.id, [{ type: 'run_ended', at: this.#clock(), runId, outcome: done.ok ? 'succeeded' : 'failed' }]);
    return { ...verdict, by: `${what} checker (${profile.model})` };
  }

  /** The tester agent writes acceptance tests on the base branch, from the spec, never seeing the diff. */
  async #writeAcceptanceTests(
    project: Project,
    workItemId: string,
    task: Task,
    spec: SpecDocument,
    checkout: WorkingCopy,
    base: string,
    runId: string,
    log: RunLog,
  ): Promise<{ tests?: { runId: string; files: string[]; patch: string }; cost: number }> {
    const profile: AgentProfile = { role: 'tester', ...resolveAgent(project.config, 'tester') };
    const tag = shortId(runId).slice(4, 12);
    let sandbox: SandboxHandle | undefined;
    try {
      const network = withHosts(project.config.network, this.#deps.runtime.requiredHosts(profile));
      sandbox = await this.#deps.sandbox.create({ taskId: `${shortId(task.id)}-tester-${tag}`, source: checkout, baseRef: base, branch: `factory/${shortId(task.id)}-tests-${tag}`, image: project.config.stack.image, network });
      await log.write({ type: 'sandbox_created', sandboxId: sandbox.id, branch: base, baseRef: base, network });
      const pack = await this.#context(project, sandbox, 'tester', base, log, undefined, { uses: taskUses(task) });
      const contextFiles = pack.readPaths;
      const limits = { maxWallSeconds: this.#deps.stationWallSeconds ?? 900, maxSpendUsd: project.config.budgets.perTaskUsd };
      await log.write({ type: 'agent_started', agent: profile.agent, model: profile.model, limits });
      const done = await this.#runAgent(log, { runId, profile, sandbox, rolePrompt: withContext(testerPrompt(project.config, contextFiles), pack), input: testerInput(spec, task), contextFiles, tools: { allow: [], deny: [] }, limits }, { project, workItemId, taskId: task.id, skills: pack.opened, knowledge: pack });
      const cost = done?.total.costUsd ?? 0;
      if (done?.outcome !== 'succeeded') {
        await log.write({ type: 'acceptance_tests', files: [], note: `the tester run ${done?.outcome ?? 'ended without a result'}` });
        return { cost };
      }
      // Git's own files are read-only in the sandbox, so new files are diffed without the index.
      await dropScreenshots(this.#deps.sandbox, project, sandbox);
      const names = await this.#deps.sandbox.exec(sandbox, ['sh', '-c', 'git diff --name-only; git ls-files --others --exclude-standard']);
      const patch = await this.#deps.sandbox.exec(sandbox, ['sh', '-c', 'git diff --binary; git ls-files --others --exclude-standard -z | xargs -0 -I{} git diff --binary --no-index /dev/null {}; true']);
      const files = [...new Set(names.stdout.split('\n').map((l) => l.trim()).filter(Boolean))];
      const tests = { runId, files, patch: files.length ? patch.stdout : '' };
      await this.#emit(workItemId, [{ type: 'task_acceptance_tests_written', at: this.#clock(), taskId: task.id, ...tests }]);
      await log.write({ type: 'acceptance_tests', files });
      return { tests, cost };
    } finally {
      if (sandbox) {
        await this.#teardown(log, sandbox);
      }
    }
  }

  /**
   * The tester judges its own failing test against the spec, on the implementer's branch with the
   * tests applied. Only its acceptance test files are taken from the result.
   */
  async #reviewAcceptanceTests(
    project: Project,
    workItemId: string,
    task: Task,
    spec: SpecDocument,
    sandbox: SandboxHandle,
    dispute: string,
    failure: string,
    runId: string,
    log: RunLog,
    base: string,
  ): Promise<{ verdict: 'revised' | 'upheld'; reasons: string[]; tests?: { files: string[]; patch: string }; ok?: boolean }> {
    const tests = task.acceptanceTests!;
    const exec = (argv: string[], stdin?: string) => this.#deps.sandbox.exec(sandbox, argv, stdin === undefined ? {} : { stdin });
    const applied = await exec(['git', 'apply', '--whitespace=nowarn', '-'], tests.patch);
    if (applied.exitCode !== 0) return { verdict: 'upheld', reasons: [`The acceptance tests no longer apply to the branch, so they could not be reviewed: ${(applied.stderr || applied.stdout).trim().slice(0, 300)}`] };
    const profile: AgentProfile = { role: 'tester', ...resolveAgent(project.config, 'tester') };
    const pack = await this.#context(project, sandbox, 'tester', base, log, undefined, { uses: taskUses(task) });
    const contextFiles = pack.readPaths;
    const limits = { maxWallSeconds: this.#deps.stationWallSeconds ?? 900, maxSpendUsd: project.config.budgets.perTaskUsd };
    await log.write({ type: 'agent_started', agent: profile.agent, model: profile.model, limits });
    const done = await this.#runAgent(log, {
      runId,
      profile,
      sandbox,
      rolePrompt: withContext(testReviewPrompt(project.config, contextFiles), pack),
      input: testReviewInput(spec, task, tests, failure, dispute),
      contextFiles,
      tools: { allow: [], deny: [] },
      limits,
    }, { project, workItemId, taskId: task.id, skills: pack.opened, knowledge: pack });
    const verdict = done?.outcome === 'succeeded' ? parseTestReview(done.summary) : undefined;
    let result: { verdict: 'revised' | 'upheld'; reasons: string[]; tests?: { files: string[]; patch: string } };
    if (!verdict) {
      result = { verdict: 'upheld', reasons: [`The tester's review ended without a verdict (${done?.outcome ?? 'no result'}${done?.error ? `: ${done.error}` : ''}).`] };
    } else if (verdict.verdict === 'upheld') {
      result = verdict;
    } else {
      // Its own tests are the untracked acceptance files; anything else it touched is dropped.
      const untracked = await exec(['git', 'ls-files', '--others', '--exclude-standard']);
      const files = untracked.stdout.split('\n').map((l) => l.trim()).filter((f) => f && /acceptance/i.test(f));
      let patch = '';
      for (const f of files) patch += (await exec(['git', 'diff', '--binary', '--no-index', '/dev/null', f])).stdout;
      result = !files.length || patch === tests.patch
        ? { verdict: 'upheld', reasons: [...verdict.reasons, 'The tester said it revised its tests but left them unchanged.'] }
        : { verdict: 'revised', reasons: verdict.reasons, tests: { files, patch } };
    }
    await log.write({ type: 'tests_reviewed', verdict: result.verdict, reasons: result.reasons, files: result.tests?.files ?? [] });
    return { ...result, ok: !!verdict };
  }

  /**
   * The tester's work, in a run of its own beside the run that called for it, so it is listed,
   * logged and costed as the tester's. The calling run's log points to it.
   */
  async #testerRun<T extends object>(
    project: Project,
    workItemId: string,
    taskId: string,
    what: 'acceptance_tests' | 'test_review',
    parentLog: RunLog,
    work: (runId: string, log: RunLog) => Promise<T>,
    outcome: (result: T) => RunOutcome,
  ): Promise<T & { runId: string }> {
    const runId = this.#id('run');
    const log = new RunLog(this.#deps.store, runId, this.#clock);
    const profile: AgentProfile = { role: 'tester', ...resolveAgent(project.config, 'tester') };
    await this.#emit(workItemId, [{ type: 'run_started', at: this.#clock(), runId, subjectId: taskId, station: 'verify', agentProfile: profile }]);
    await log.write({ type: 'run_context', workItemId, taskId, station: what });
    await parentLog.write({ type: 'tester_run', what, runId });
    let ended: RunOutcome = 'failed';
    try {
      const result = await work(runId, log);
      ended = outcome(result);
      return { ...result, runId };
    } finally {
      await this.#emit(workItemId, [{ type: 'run_ended', at: this.#clock(), runId, outcome: ended }]);
    }
  }

  async #keepScreenshots(project: Project, workItemId: string, task: Task, sandbox: SandboxHandle, runId: string, attempt: number, log: RunLog): Promise<void> {
    const folder = project.config.verify.screenshots!;
    try {
      const dir = join(sandbox.workspacePath, folder);
      const names = (() => {
        try {
          return readdirSync(dir).filter((n) => /^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/i.test(n)).sort();
        } catch {
          return [];
        }
      })();
      if (!names.length) {
        await log.write({ type: 'screenshots_kept', files: [], note: `no screenshots in ${folder}/` });
        return;
      }
      const publish = this.#deps.sourceControl.publishFiles?.bind(this.#deps.sourceControl);
      if (!publish) {
        await log.write({ type: 'screenshots_kept', files: [], note: `${this.#deps.sourceControl.id} can't keep files outside a branch` });
        return;
      }
      const kept = names.map((n) => ({ name: n, hostPath: join(dir, n), bytes: statSync(join(dir, n)).size })).filter((f) => f.bytes > 0 && f.bytes <= MAX_SCREENSHOT_BYTES).slice(0, MAX_SCREENSHOTS);
      const left = names.length - kept.length;
      const ref = `refs/factory/screenshots/${shortId(task.id)}`;
      const published = await publish(project.repo, ref, kept, `Screenshots from Verify of "${task.title}", attempt ${attempt}`);
      const shots = kept.map((f) => ({ file: f.name, url: published.urls[f.name] ?? '', bytes: f.bytes, ...screenshotLabel(f.name) }));
      await this.#emit(workItemId, [{ type: 'task_screenshots_captured', at: this.#clock(), taskId: task.id, runId, ref, commit: published.commit, shots }]);
      await log.write({ type: 'screenshots_kept', files: kept.map((f) => f.name), ref, commit: published.commit, ...(left ? { note: `${left} left out: over ${MAX_SCREENSHOTS} files, empty, or over ${MAX_SCREENSHOT_BYTES / 1_000_000} MB` } : {}) });
      if (task.pr) {
        const lines = shots.map((x) => `**${x.criterion ? `Criterion ${x.criterion}: ` : ''}${x.caption}**\n\n![${x.caption}](${x.url})`);
        await this.#deps.sourceControl.comment(task.pr, [`### Screenshots from Verify (attempt ${attempt})`, 'Saved by the tests while they ran on this change. They are kept apart from the branch, so merging adds none of them.', ...lines].join('\n\n')).catch(() => undefined);
      }
    } catch (error) {
      await log.write({ type: 'screenshots_kept', files: [], note: `not kept: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  async #specFor(task: { specId: string }): Promise<SpecDocument | undefined> {
    if (!task.specId) return undefined;
    return this.#specs.get(task.specId);
  }

  #tracker(): Tracker {
    return this.#deps.tracker ?? fail('this factory has no tracker configured');
  }

  /** Posts on the work item's issue; reporting never stops the work. */
  async #say(item: ItemRef, body: string, important = false): Promise<void> {
    if (!this.#deps.tracker || item.id.startsWith('submitted:')) return;
    try {
      await this.#deps.tracker.comment(item, body);
    } catch (error) {
      if (important) throw error;
    }
  }

  async #showStatus(wi: WorkItem): Promise<void> {
    if (!this.#deps.tracker || !fromTracker(wi)) return;
    const status = wi.state as FactoryStatus;
    if (this.#statusShown.get(wi.id) === status) return;
    try {
      await this.#deps.tracker.setStatus(wi.source, status);
      this.#statusShown.set(wi.id, status);
    } catch {
      // Labels are a courtesy; the event log is the record.
    }
  }

  /**
   * The closing comment on the issue; with `issues.close_when_done`, a work item whose tasks all
   * merged, with nothing left for a person, also closes it. With steps left for a person, the
   * issue stays open until someone replies `/done` there (or uses the console's button).
   */
  async #announceEnd(wi: WorkItem, project?: Project): Promise<void> {
    if (!this.#deps.tracker || !fromTracker(wi)) return;
    const leftForPerson = wi.state === 'merged' && !!wi.followUps?.length && !wi.followUpsDone;
    if (this.#announced.has(wi.id) && !leftForPerson) return;
    this.#announced.add(wi.id);
    const item = await this.#deps.tracker.getItem(wi.source).catch(() => undefined);
    if (!item) return;
    if (!item.comments.some((c) => c.byFactory && c.body.includes(DONE_TAG))) {
      await this.#say(wi.source, `${DONE_TAG}\n${await this.#endText(wi)}`);
      if (wi.state === 'merged' && !leftForPerson && project?.config.issues?.closeWhenDone && item.state === 'open') {
        await this.#deps.tracker.close(wi.source).catch(() => undefined);
      }
      // The last request of a breakdown to merge finishes the breakdown.
      if (wi.state === 'merged' && wi.kind !== 'breakdown') await this.#finishParentBreakdowns(wi, project);
    }
    if (leftForPerson && item.state === 'open') {
      const by = doneCommandBy(item.comments);
      if (by && (await this.#deps.tracker.canApprove(wi.source, by).catch(() => false))) await this.finishFollowUps(wi.id, { by });
    }
  }

  async #endText(wi: WorkItem): Promise<string> {
    if (wi.state !== 'merged') return `Stopped: ${wi.state}${wi.endReason ? ` (${wi.endReason})` : ''}.`;
    if (wi.kind === 'breakdown') {
      const requests = await this.#breakdownRequests(wi);
      const open = requests.filter((r) => r.work?.followUps?.length && !r.work.followUpsDone);
      return [
        `Done: all ${requests.length} requests merged.`,
        '',
        ...requests.map((r) => `- ${r.n}. ${r.title}: ${r.url}${r.work?.followUps?.length && !r.work.followUpsDone ? ` (steps left for a person)` : ''}`),
        ...(open.length ? ['', `${open.length === 1 ? 'One request has' : `${open.length} requests have`} steps left for a person; each stays open until they are done, with the list on its own issue.`] : []),
      ].join('\n');
    }
    const merged = wi.tasks.filter((t) => t.state === 'merged');
    const list = `Done: ${merged.length} pull request${merged.length > 1 ? 's' : ''} merged.\n\n${merged.map((t) => `- ${t.title}${t.pr ? `: ${t.pr.url}` : ''}`).join('\n')}`;
    if (!wi.followUps?.length) return list;
    return `${list}\n\n${followUpsMarkdown(wi.followUps, 'Still to do, by a person')}\n\nThis issue stays open until these are done. When they are, reply **\`/done\`** here (or close the issue). If one doesn't apply, say so in your reply and \`/done\` all the same.`;
  }

  /**
   * A person says the steps the plan left for them are done: recorded, said on the issue, and the
   * issue closed.
   */
  async finishFollowUps(workItemId: string, input: { by: string; /** Closed on the tracker already: nothing to say or close. */ issueClosed?: boolean }): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    if (wi.state !== 'merged') throw new Error(`${workItemId} is ${wi.state.replace(/_/g, ' ')}; the steps left for a person come once it has merged`);
    if (!wi.followUps?.length) throw new Error(`${workItemId} left nothing for a person`);
    if (wi.followUpsDone) throw new Error(`${wi.followUpsDone.by} marked its steps done already`);
    await this.#emit(workItemId, [{ type: 'follow_ups_done', at: this.#clock(), by: input.by }]);
    if (!this.#deps.tracker || !fromTracker(wi) || input.issueClosed) return;
    await this.#say(wi.source, `@${input.by} marked the steps left for a person as done. Closing this issue.`);
    await this.#deps.tracker.close(wi.source).catch(() => undefined);
  }

  /** A merged work item with steps left for a person: picks up `/done` on its issue. */
  async followUpsFromIssue(project: Project, workItemId: string): Promise<void> {
    await this.#announceEnd(await this.#mustLoad(workItemId), project);
  }

  /** Each request of a breakdown that was submitted, with its own work item once the factory has it. */
  async #breakdownRequests(wi: WorkItem): Promise<Array<{ n: number; title: string; url: string; work?: WorkItem }>> {
    const bySource = new Map<string, string>();
    for (const e of await this.#deps.store.query({ types: ['work_item_received'] })) {
      const id = (e.payload as { source?: { id?: string } }).source?.id;
      if (id) bySource.set(id, e.streamId);
    }
    const out: Array<{ n: number; title: string; url: string; work?: WorkItem }> = [];
    for (const i of wi.breakdown?.items ?? []) {
      if (!i.submitted) continue;
      const stream = bySource.get(i.submitted.item.id);
      const work = stream ? await this.#repo.load(stream) : undefined;
      out.push({ n: i.n, title: i.title, url: i.submitted.item.url ?? i.submitted.item.id, ...(work ? { work } : {}) });
    }
    return out;
  }

  /** Ends an approved breakdown once every request is submitted and its work merged. */
  async #finishBreakdown(wi: WorkItem): Promise<boolean> {
    if (wi.kind !== 'breakdown' || wi.state !== 'broken_down' || !wi.breakdown?.items.length) return false;
    if (wi.breakdown.items.some((i) => !i.submitted)) return false;
    const requests = await this.#breakdownRequests(wi);
    if (requests.length !== wi.breakdown.items.length || requests.some((r) => r.work?.state !== 'merged')) return false;
    await this.#emit(wi.id, [{ type: 'breakdown_finished', at: this.#clock() }]);
    return true;
  }

  /** The breakdowns a request was submitted from: each finishes when this was its last to merge. */
  async #finishParentBreakdowns(wi: WorkItem, project?: Project): Promise<void> {
    for (const e of await this.#deps.store.query({ types: ['breakdown_item_submitted'] })) {
      if ((e.payload as { item?: { id?: string } }).item?.id !== wi.source.id) continue;
      const parent = await this.#repo.load(e.streamId);
      if (parent && (await this.#finishBreakdown(parent).catch(() => false))) await this.#announceEnd((await this.#repo.load(parent.id))!, project);
    }
  }

  /** A person approves a ready task at the change gate; merges when asked or when auto_merge is on. */
  async approveTask(given: Project, workItemId: string, taskId: string, input: { by: string; reason?: string; merge?: boolean }): Promise<{ merged?: string }> {
    const wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    const project = projectFor(given, task);
    if (task.state !== 'ready') throw new Error(`task ${taskId} is ${task.state}; only a ready task can be approved`);
    if (task.feature) return this.#approveFeature(given, workItemId, input);
    if (!task.changeApproved) {
      await this.#decideChange(wi, task, { mode: 'human', verdict: 'approved', decidedBy: input.by, reason: input.reason?.trim() || 'approved by a person' });
    }
    if (input.merge || autoMerges(project, task, wi)) return { merged: await this.mergeTask(given, workItemId, taskId) };
    return {};
  }

  /**
   * A person approves the whole feature at once: every repository's final check, then each
   * merges into its base in plan order. Refused while any of them is still being checked.
   */
  async #approveFeature(given: Project, workItemId: string, input: { by: string; reason?: string; merge?: boolean }): Promise<{ merged?: string }> {
    let wi = await this.#mustLoad(workItemId);
    const features = wi.tasks.filter((t) => t.feature && t.state !== 'cancelled');
    const unready = features.filter((t) => t.state !== 'ready' && t.state !== 'merged');
    if (unready.length) throw new Error(`the whole feature can't be approved yet: ${unready.map((t) => `${t.title} is ${t.state}`).join('; ')}`);
    for (const t of features) {
      if (t.state === 'ready' && !t.changeApproved) {
        await this.#decideChange(wi, t, { mode: 'human', verdict: 'approved', decidedBy: input.by, reason: input.reason?.trim() || 'the whole feature approved by a person' });
      }
    }
    let merged: string | undefined;
    for (const t of features) {
      wi = await this.#mustLoad(workItemId);
      const now = findTask(wi, t.id);
      if (now.state !== 'ready' || !now.changeApproved) continue;
      if (!(input.merge || autoMerges(projectFor(given, now), now, wi))) continue;
      try {
        merged = await this.mergeTask(given, workItemId, now.id);
      } catch (error) {
        // Checked again, or held for a person: the rest wait for it.
        if (error instanceof FeatureHeldError) break;
        throw error;
      }
    }
    return merged ? { merged } : {};
  }

  /** A person sends a ready task back at the change gate; the reason becomes rework feedback. */
  async rejectTask(workItemId: string, taskId: string, input: { by: string; reason: string }): Promise<void> {
    if (input.reason.trim() === '') throw new Error('a rejection needs a reason');
    const wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    if (task.state !== 'ready') throw new Error(`task ${taskId} is ${task.state}; only a ready task can be rejected`);
    await this.#decideChange(wi, task, { mode: 'human', verdict: 'rejected', decidedBy: input.by, reason: input.reason.trim() });
  }

  /** Gives an escalated task more attempts; `note` reaches the implementer as feedback. */
  async retryTask(workItemId: string, taskId: string, input: { by: string; extraLoops?: number; note?: string }): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    if (task.state !== 'escalated') throw new Error(`task ${taskId} is ${task.state}; only an escalated task can be retried`);
    // With no note, say what stopped it: "you changed nothing" only when that is what happened.
    const note = input.note?.trim() || (task.lastReason || task.pr ? `A person granted another attempt after: ${task.lastReason ?? 'an escalation'}` : 'A person read your reason for not changing anything and wants the change made.');
    await this.#emit(wi.id, [{ type: 'task_retry_granted', at: this.#clock(), taskId, grantedBy: input.by, extraLoops: input.extraLoops ?? 1, note, ...(input.note?.trim() ? { byPerson: true } : {}) }]);
  }

  /**
   * Ends a work item. One with a branch of its own also closes its open pull requests and deletes
   * that branch, given `project` to find the repositories: nothing of it reached the base.
   */
  async cancelWorkItem(workItemId: string, reason: string, project?: Project): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    await this.#emit(wi.id, [{ type: 'work_item_cancelled', at: this.#clock(), reason: reason.trim() || 'cancelled by a person' }]);
    if (wi.featureBranch && project) {
      const sc = this.#deps.sourceControl;
      for (const t of wi.tasks) if (t.pr && t.state !== 'merged') await sc.closePR?.(t.pr).catch(() => undefined);
      for (const repo of wi.featureBranch.repos) {
        const p = repo === project.config.project ? project : project.related?.[repo];
        if (p && !wi.tasks.some((t) => t.feature && t.state === 'merged' && (t.repo ?? wi.projectId) === repo)) {
          await sc.deleteBranch?.(p.repo, wi.featureBranch.name).catch(() => undefined);
        }
      }
    }
    await this.#showEnd(wi.id, project);
  }

  /**
   * When a work item from an issue has just ended outside `runWorkItem` (a merge from the CLI,
   * `sync`, a cancel), shows it on the issue now: `watch` doesn't revisit finished work items.
   */
  async #showEnd(workItemId: string, project?: Project): Promise<void> {
    const wi = await this.#mustLoad(workItemId);
    if (!TERMINAL_WORK_ITEM_STATES.has(wi.state)) return;
    await this.#showStatus(wi);
    await this.#announceEnd(wi, project).catch(() => undefined);
  }

  /** Merges an approved task's PR, refusing if its head moved since Verify passed it. */
  async mergeTask(given: Project, workItemId: string, taskId: string): Promise<string> {
    const wi = await this.#mustLoad(workItemId);
    const task = findTask(wi, taskId);
    const project = projectFor(given, task);
    if (task.state !== 'ready' || !task.changeApproved) throw new Error(`task ${taskId} has not passed the change gate`);
    const pr = task.pr ?? fail(`task ${taskId} has no pull request`);
    const verified = task.evidence?.sha ?? fail(`task ${taskId} has no verified commit`);
    const status = await this.#deps.sourceControl.getPRStatus(pr);
    let sha: string;
    if (status.state === 'merged') {
      sha = status.headSha;
    } else {
      if (status.state !== 'open') throw new Error(`pull request ${pr.url} is closed`);
      assertMergeTarget(status.baseBranch, baseFor(project, wi, task));
      if (task.feature) await this.#bringInBase(project, wi, task, status.headSha !== verified);
      if (status.headSha !== verified) {
        throw new Error(`the pull request head moved since it was verified (verified ${verified.slice(0, 12)}, now ${status.headSha.slice(0, 12)}); not merging`);
      }
      // One merge at a time per repository: parallel tasks finish together, and a hosted
      // merge can refuse while the base branch is moving under it.
      const merged = await this.#withSlot(`merge:${project.repo.id}`, 1, async () => {
        for (let attempt = 1; ; attempt++) {
          try {
            // The whole feature keeps each task's commit; a task is one commit on its branch.
            return (await this.#deps.sourceControl.merge(pr, { method: task.feature ? 'merge' : 'squash', expectedHeadSha: verified })).sha;
          } catch (error) {
            if (error instanceof AdapterError && error.code === 'merge_conflict') return undefined;
            if (attempt >= 3 || !(error instanceof AdapterError) || error.code !== 'conflict' || !/base|lock|modified/i.test(error.message)) throw error;
          }
        }
      });
      if (merged === undefined && task.feature) {
        const reason = `the whole feature conflicts with ${baseFor(project, wi, task)}`;
        await this.#hold(wi, `${reason} in ${project.config.project}: merge ${baseFor(project, wi, task)} into \`${task.branch}\` by hand (${pr.url})`);
        throw new FeatureHeldError(taskId, reason, false);
      }
      if (merged === undefined) {
        // Other work merged into the base since this was built, and the two conflict: build it
        // again on the current base rather than stop for a person.
        const base = baseFor(project, wi, task);
        const reason = `the change conflicts with what has merged into ${base} since it was built`;
        await this.#emit(wi.id, [{ type: 'task_merge_conflicted', at: this.#clock(), taskId, base, reason }]);
        throw new MergeConflictError(taskId, reason);
      }
      sha = merged;
    }
    await this.#emit(wi.id, [{ type: 'task_merged', at: this.#clock(), taskId, sha }]);
    // The work item's own branch has served its purpose in this repository.
    if (task.feature && task.branch) await this.#deps.sourceControl.deleteBranch?.(project.repo, task.branch).catch(() => undefined);
    await this.#showEnd(wi.id, given);
    return sha;
  }

  /**
   * Before the whole feature merges: brings in what its base gained since it was checked. If
   * anything came in, the feature is checked again, and a person approves it again.
   */
  async #bringInBase(project: Project, wi: WorkItem, task: Task, moved: boolean): Promise<void> {
    const base = baseFor(project, wi, task);
    const branch = task.branch ?? fail(`task ${task.id} has no branch`);
    let updated: boolean;
    try {
      updated = (await (this.#deps.sourceControl.updateBranch?.(project.repo, branch, base) ?? Promise.resolve({ updated: false, sha: '' }))).updated;
    } catch (error) {
      if (!(error instanceof AdapterError) || error.code !== 'merge_conflict') throw error;
      const reason = `${base} has changed since the whole feature was checked, and the two conflict`;
      await this.#hold(wi, `${reason} in ${project.config.project}: merge ${base} into \`${branch}\` by hand${task.pr ? ` (${task.pr.url})` : ''}`);
      throw new FeatureHeldError(task.id, reason, false);
    }
    if (!updated && !moved) return;
    const reason = updated
      ? `${base} gained commits since the whole feature was checked; merged them into ${branch} to check it again`
      : `${branch} changed since the whole feature was checked; checking it again`;
    await this.#emit(wi.id, [{ type: 'task_reverify_requested', at: this.#clock(), taskId: task.id, requestedBy: 'factory', reason }]);
    throw new FeatureHeldError(task.id, reason, true);
  }

  /** Stops the work item for a person, saying so on the issue. */
  async #hold(wi: WorkItem, reason: string): Promise<void> {
    const now = await this.#mustLoad(wi.id);
    if (now.state === 'blocked' || TERMINAL_WORK_ITEM_STATES.has(now.state)) return;
    await this.#emit(wi.id, [{ type: 'work_item_blocked', at: this.#clock(), reason }]);
    if (fromTracker(wi)) {
      await this.#say(wi.source, `${gateTag('blocked', `${now.id}:${now.version}`)}\n**Stopped, needs a person:** ${reason}\n\nThen reply **\`/retry\`**.`, true).catch(() => undefined);
    }
  }

  /**
   * Brings tasks in line with their pull requests: an approving review after Verify passes
   * the change gate, a requested change sends the task back, a merge or close done by a
   * person on the PR is recorded. Returns one line per change made.
   */
  async syncWorkItem(project: Project, workItemId: string): Promise<string[]> {
    const notes: string[] = [];
    const wi = await this.#mustLoad(workItemId);
    for (const task of wi.tasks) {
      if (!task.pr || ['merged', 'failed', 'cancelled'].includes(task.state)) continue;
      const status = await this.#deps.sourceControl.getPRStatus(task.pr);
      const current = findTask((await this.#mustLoad(workItemId)), task.id);
      if (status.state === 'closed') {
        await this.#emit(workItemId, [{ type: 'task_cancelled', at: this.#clock(), taskId: task.id, reason: 'pull request closed without merging' }]);
        notes.push(`${task.id}: pull request closed; task cancelled`);
        continue;
      }
      if (current.state !== 'ready') {
        if (status.state === 'merged') notes.push(`${task.id}: merged on the pull request while ${current.state}; not recorded`);
        continue;
      }
      const since = current.evidence?.verifiedAt ?? '';
      const latest = new Map<string, (typeof status.reviews)[number]>();
      for (const r of status.reviews) if (r.at > since && r.verdict !== 'commented') latest.set(r.author.handle ?? r.author.name, r);
      const reviews = [...latest.values()];
      const changes = reviews.find((r) => r.verdict === 'changes_requested');
      const approval = reviews.find((r) => r.verdict === 'approved');
      if (!current.changeApproved) {
        if (status.state === 'merged') {
          await this.#decideChange(await this.#mustLoad(workItemId), current, { mode: 'human', verdict: 'approved', decidedBy: approval?.author.handle ?? 'pull request', reason: 'merged on the pull request' });
        } else if (changes && gateMode(projectFor(project, task), task, wi, project) === 'human') {
          await this.#decideChange(await this.#mustLoad(workItemId), current, { mode: 'human', verdict: 'rejected', decidedBy: changes.author.handle ?? changes.author.name, reason: changes.body.trim() || 'changes requested on the pull request' });
          notes.push(`${task.id}: changes requested by ${changes.author.handle ?? changes.author.name}; back to rework`);
          continue;
        } else if (approval && current.feature) {
          // One approval is for the whole feature: every repository's check, merged in order.
          // It merges into every repository at once: only someone who may decide on the issue.
          let by: string | undefined;
          const refused: string[] = [];
          for (const r of reviews.filter((x) => x.verdict === 'approved')) {
            const who = r.author.handle ?? r.author.name;
            if (!fromTracker(wi) || (await this.#tracker().canApprove(wi.source, who))) {
              by = who;
              break;
            }
            refused.push(who);
          }
          for (const who of refused) notes.push(`${task.id}: ${who}'s approving review doesn't count; they can't decide on the issue`);
          if (!by) continue;
          try {
            await this.#approveFeature(project, workItemId, { by, reason: 'approving review on the pull request' });
            notes.push(`${task.id}: the whole feature approved by ${by}`);
          } catch (error) {
            notes.push(`${task.id}: ${error instanceof Error ? error.message : String(error)}`);
          }
          continue;
        } else if (approval && gateMode(projectFor(project, task), task, wi, project) === 'human') {
          await this.#decideChange(await this.#mustLoad(workItemId), current, { mode: 'human', verdict: 'approved', decidedBy: approval.author.handle ?? approval.author.name, reason: 'approving review on the pull request' });
          notes.push(`${task.id}: approved by ${approval.author.handle ?? approval.author.name}`);
        } else {
          continue;
        }
      }
      if (status.state === 'merged') {
        await this.#emit(workItemId, [{ type: 'task_merged', at: this.#clock(), taskId: task.id, sha: status.headSha }]);
        notes.push(`${task.id}: merged on the pull request`);
      } else if (autoMerges(projectFor(project, task), task, wi) && !mergesAfterOthers(await this.#mustLoad(workItemId), current)) {
        try {
          const sha = await this.mergeTask(project, workItemId, task.id);
          notes.push(`${task.id}: merged ${sha.slice(0, 12)}`);
        } catch (error) {
          if (error instanceof FeatureHeldError) {
            notes.push(`${task.id}: ${error.message}`);
            continue;
          }
          if (!(error instanceof MergeConflictError)) throw error;
          notes.push(`${task.id}: ${error.message}; building it again on the current base`);
        }
      }
    }
    await this.#showEnd(workItemId, project);
    return notes;
  }

  async #decideChange(
    wi: WorkItem,
    task: Task,
    d: { mode: 'human' | 'ai' | 'skipped'; verdict: 'approved' | 'rejected'; decidedBy: string; reason: string },
  ): Promise<void> {
    await this.#emit(wi.id, [
      { type: 'gate_decided', at: this.#clock(), decisionId: this.#id('gate'), gate: 'change_approval', subjectId: task.id, mode: d.mode, decidedBy: d.decidedBy, verdict: d.verdict, reason: d.reason },
    ]);
  }

  /** Records what the sandbox's network control allowed and refused, then destroys it. */
  async #teardown(log: RunLog, sandbox: SandboxHandle): Promise<void> {
    const decisions = await this.#deps.sandbox.networkLog?.(sandbox).catch(() => undefined);
    if (decisions?.length) {
      const denied = decisions.filter((d) => d.decision === 'deny').length;
      await log.write({ type: 'network_decisions', allowed: decisions.length - denied, denied, decisions }).catch(() => undefined);
    }
    await this.#deps.sandbox.destroy(sandbox).catch(() => undefined);
    await log.write({ type: 'sandbox_destroyed', sandboxId: sandbox.id }).catch(() => undefined);
  }

  /**
   * Everything this project's agents may be given, from the base branch: the repository's own
   * rules, prompt additions, skills and checks, the packs its packs.lock pins, and the org's pack.
   * Read once per sandbox; a problem that would give agents the wrong knowledge (two layers
   * defining one name, a pack that doesn't match its lock) stops the run.
   */
  #knowledge(project: Project, sandbox: SandboxHandle, base: string, log: RunLog): Promise<LoadedKnowledge> {
    const key = `${project.config.project}\0${base}`;
    const cache = this.#knowledgeCache.get(sandbox) ?? new Map<string, Promise<LoadedKnowledge>>();
    this.#knowledgeCache.set(sandbox, cache);
    let found = cache.get(key);
    if (!found) {
      found = this.#loadKnowledge(project, sandbox, base, log);
      cache.set(key, found);
      found.catch(() => cache.delete(key));
    }
    return found;
  }

  async #loadKnowledge(project: Project, sandbox: SandboxHandle, base: string, log: RunLog): Promise<LoadedKnowledge> {
    const ref = `origin/${base}`;
    const config = project.config;
    const git = (args: string[]) => this.#deps.sandbox.exec(sandbox, ['git', ...args]);
    const listed = await git(['ls-tree', '-r', '-z', '--name-only', ref]);
    if (listed.exitCode !== 0) throw new Error(`could not read the rule files on ${ref}: ${(listed.stderr || listed.stdout).trim()}`);
    const tree = listed.stdout.split('\0').filter(Boolean);
    const show = async (path: string) => {
      const r = await git(['show', `${ref}:${path}`]);
      return r.exitCode === 0 ? r.stdout : undefined;
    };

    const rules: Array<{ path: string; content: string }> = [];
    for (const path of matchRules(tree, config.context.rules)) {
      const content = await show(path);
      if (content !== undefined) rules.push({ path, content });
    }
    const prompts: Array<{ role: AgentRole; path: string; text: string }> = [];
    for (const role of AGENT_ROLES) {
      const path = promptAdditionPath(role);
      if (!tree.includes(path)) continue;
      const text = await show(path);
      if (text?.trim()) prompts.push({ role, path, text });
    }

    // The skills each role's config names, in its order (always-on first), and the checks' skills.
    const named = new Map<string, { roles: AgentRole[]; alwaysFor: AgentRole[]; orderFor: Partial<Record<AgentRole, number>> }>();
    const note = (name: string) => {
      if (!named.has(name)) named.set(name, { roles: [], alwaysFor: [], orderFor: {} });
      return named.get(name)!;
    };
    for (const role of AGENT_ROLES) {
      const rc = config.runtime.roles[role] ?? {};
      const always = rc.alwaysSkills ?? [];
      [...always, ...(rc.skills ?? []).filter((n) => !always.includes(n))].forEach((name, i) => {
        const s = note(name);
        s.roles.push(role);
        if (always.includes(name)) s.alwaysFor.push(role);
        s.orderFor[role] = i;
      });
    }
    for (const c of config.verify.agentChecks ?? []) note(c.skill);
    const skillsLock = named.size ? parseLock(await show(SKILLS_LOCK)) : {};
    const skills: Parameters<typeof repoLayer>[0]['skills'] = [];
    const notInRepo: string[] = [];
    for (const [name, s] of named) {
      const prefix = `${SKILLS_DIR}/${name}/`;
      const files: SkillFile[] = [];
      for (const path of tree.filter((p) => p.startsWith(prefix))) {
        const content = await show(path);
        if (content !== undefined) files.push({ path: path.slice(prefix.length), content });
      }
      if (!parseSkill(files.find((f) => f.path === 'SKILL.md')?.content ?? '')) {
        notInRepo.push(name);
        continue;
      }
      skills.push({ name, files, ...(skillsLock[name] ? { lockHash: skillsLock[name].hash } : {}), ...s });
    }

    // The org's pack, then the packs the repository's packs.lock pins, most general first.
    const layers: LayerContent[] = [];
    if (this.#deps.orgPack) layers.push(...(await this.#orgLayers(this.#deps.orgPack)));
    const subscriptions = config.context.packs ?? [];
    const lock = parsePacksLock(await show(PACKS_LOCK));
    if (subscriptions.length) {
      const source = this.#deps.knowledge;
      if (!source) throw new Error('this project subscribes to knowledge packs, but this factory has no way to fetch them');
      if (!lock) throw new Error(`${PACKS_LOCK} is missing or unreadable on ${ref}: run \`factory packs update\` and merge the result`);
      const roots = new Map<string, string[]>();
      for (const sub of subscriptions) {
        const entry = lock.packs.find((p) => !p.via && sameSource(p, sub) && (p.ref ?? '') === (sub.ref ?? ''));
        if (!entry) throw new Error(`the pack ${refText(sub)} is not in ${PACKS_LOCK} on ${ref}: run \`factory packs update\` and merge the result`);
        roots.set(entry.name, sub.appliesTo ?? []);
      }
      const rootOf = (name: string): string => {
        const e = lock.packs.find((p) => p.name === name);
        return e?.via && e.via !== name ? rootOf(e.via) : name;
      };
      for (const entry of lock.packs) {
        const root = rootOf(entry.name);
        if (!roots.has(root)) continue;
        const pack = await source.loadPack(entry, entry.commit);
        if (packHash(pack.files) !== entry.hash) throw new Error(`the pack "${entry.name}" at ${entry.commit.slice(0, 12)} doesn't match ${PACKS_LOCK}: run \`factory packs update\` and merge the result`);
        layers.push(packLayer(pack, { layer: 'pack', pack: entry.name, commit: entry.commit }, roots.get(root)));
      }
    }
    layers.push(
      repoLayer({ rules, prompts, skills, checks: config.verify.agentChecks ?? [], tree, readOnlyRepos: config.context.readOnlyRepos ?? [] }),
    );
    const knowledge = mergeKnowledge(layers, config.context.overrides ?? [], Object.keys(config.stack.commands).filter((k) => config.stack.commands[k]));

    // A role's config may name a skill that comes from a pack: it gets it as the config says.
    const missing = new Map<string, AgentRole[]>();
    for (const name of notInRepo) {
      const s = named.get(name)!;
      const item = knowledge.items.find((i): i is SkillItem => i.kind === 'skill' && i.name === name);
      if (!item) {
        missing.set(name, s.roles);
        continue;
      }
      if (item.roles) item.roles = [...new Set([...item.roles, ...s.roles])];
      item.alwaysFor = [...new Set([...item.alwaysFor, ...s.alwaysFor])];
    }

    const fromPacks = knowledge.layers.filter((l) => l.origin.layer !== 'repo');
    if (fromPacks.length || knowledge.overridden.length || knowledge.warnings.length || knowledge.errors.length) {
      await log.write({
        type: 'knowledge_loaded',
        base: ref,
        layers: fromPacks.map((l) => ({ layer: l.origin.layer, pack: l.origin.pack ?? '', commit: l.origin.commit ?? '', ...(l.problems.length ? { problems: l.problems } : {}) })),
        ...(knowledge.overridden.length ? { overridden: knowledge.overridden } : {}),
        ...(knowledge.warnings.length ? { warnings: knowledge.warnings } : {}),
        ...(knowledge.errors.length ? { errors: knowledge.errors } : {}),
      });
    }
    if (knowledge.errors.length) throw new Error(`the team's knowledge doesn't combine: ${knowledge.errors.join('; ')}`);
    return { knowledge, tree, missing, ...(lock ? { lock } : {}) };
  }

  /** The org's pack and the packs it extends, each at its newest commit. */
  async #orgLayers(org: KnowledgeRef, depth = 0, seen = new Set<string>()): Promise<LayerContent[]> {
    const source = this.#deps.knowledge;
    if (!source) throw new Error('this factory has an org pack but no way to fetch it');
    if (depth > 8) throw new Error(`the org pack's \`extends\` goes more than 8 packs deep`);
    const commit = await source.resolve(org);
    const pack = await source.loadPack(org, commit);
    if (seen.has(pack.manifest.name)) return [];
    seen.add(pack.manifest.name);
    const parents: LayerContent[] = [];
    for (const parent of pack.manifest.extends) parents.push(...(await this.#orgLayers(parent, depth + 1, seen)));
    return [...parents, packLayer(pack, { layer: 'org', pack: pack.manifest.name, commit })];
  }

  /**
   * What one agent run is given: the part of the project's knowledge for its role and task,
   * copied into the sandbox's reference folder (read-only to the agent) and logged with hashes.
   * `uses` is what the plan chose for the task (and what a reviewer cited); `changedFiles`, when
   * known, decides which pack rules a reviewer reads first.
   */
  async #context(
    project: Project,
    sandbox: SandboxHandle,
    role: AgentRole,
    base: string,
    log: RunLog,
    /** For an agent check: only its skill, whole, and none of the role's own skills or addition. */
    check?: AgentCheckConfig,
    selection: { uses?: string[]; changedFiles?: string[] } = {},
  ): Promise<GivenContext> {
    const { knowledge, tree, missing, lock } = await this.#knowledge(project, sandbox, base, log);
    const root = sandbox.contextSandboxPath;
    const given = selectKnowledge(knowledge, { role, ...(check ? { check } : {}), ...(selection.changedFiles ? {} : { repoFiles: tree }), ...selection }, root, this.#deps.contextBudgetBytes ?? DEFAULT_CONTEXT_BUDGET_BYTES);
    for (const rule of [...given.rules, ...given.ruleIndex]) {
      const target = join(sandbox.contextPath, rule.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, rule.content);
    }
    for (const { item } of given.skills) {
      for (const file of item.files) {
        const target = join(sandbox.contextPath, SKILLS_SUBDIR, item.name, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.content);
      }
    }
    given.repos = await this.#readOnlyRepos(given.repos, lock, sandbox, log);
    const skillsMissing = check ? (given.skills.length ? [] : [check.skill]) : [...missing].filter(([, roles]) => roles.includes(role)).map(([name]) => name);
    await log.write({ type: 'context_pack_built', role, ...(check ? { check: check.name } : {}), base: `origin/${base}`, files: given.files, dropped: given.dropped, budgetBytes: given.budgetBytes, ...(skillsMissing.length ? { skillsMissing } : {}) });
    return {
      given,
      knowledge,
      root,
      tree,
      readPaths: given.rules.map((r) => `${root}/${r.path}`),
      opened: { root: `${root}/${SKILLS_SUBDIR}`, names: given.skills.filter((s) => s.load === 'on-demand').map((s) => s.item.name) },
    };
  }

  /** The project as Verify judges it: its own commands and agent checks, then its packs'. */
  async #withPackChecks(project: Project, sandbox: SandboxHandle, base: string, log: RunLog): Promise<Project> {
    const { knowledge } = await this.#knowledge(project, sandbox, base, log);
    const extra = effectiveVerify(knowledge);
    const packCommands = extra.commands.filter(([name]) => project.config.stack.commands[name] === undefined);
    const own = project.config.verify.agentChecks ?? [];
    const packChecks = extra.checks.filter((c) => c.origin.layer !== 'repo').map(({ origin: _origin, ...c }) => c);
    if (!packCommands.length && !packChecks.length) return project;
    return {
      ...project,
      config: {
        ...project.config,
        stack: { ...project.config.stack, commands: { ...project.config.stack.commands, ...Object.fromEntries(packCommands) } },
        verify: { ...project.config.verify, agentChecks: [...own, ...packChecks] },
      },
    };
  }

  /** Copies the read-only repositories a run is offered into the sandbox, once each; returns the ones that made it. */
  async #readOnlyRepos(repos: GivenKnowledge['repos'], lock: PacksLock | undefined, sandbox: SandboxHandle, log: RunLog): Promise<GivenKnowledge['repos']> {
    if (!repos.length) return repos;
    const done = this.#reposIn.get(sandbox) ?? new Set<string>();
    this.#reposIn.set(sandbox, done);
    const kept: GivenKnowledge['repos'] = [];
    const max = this.#deps.readOnlyRepoMaxBytes ?? READ_ONLY_REPO_MAX_BYTES;
    for (const r of repos) {
      if (!SAFE_NAME.test(r.item.name)) {
        await log.write({ type: 'read_only_repo_missing', name: r.item.name, source: r.item.ref.source, error: 'not a usable name (lowercase letters, digits and dashes)' });
        continue;
      }
      if (done.has(r.item.name)) {
        kept.push(r);
        continue;
      }
      const into = join(sandbox.contextPath, READ_ONLY_SUBDIR, r.item.name);
      try {
        const source = this.#deps.knowledge;
        if (!source) throw new Error('this factory has no way to fetch it');
        const pinned = lock?.readOnlyRepos[r.item.name];
        const commit = pinned && sameSource(pinned, r.item.ref) ? pinned.commit : await source.resolve(r.item.ref);
        rmSync(into, { recursive: true, force: true });
        mkdirSync(dirname(into), { recursive: true });
        await source.materialize(r.item.ref, commit, into);
        const bytes = folderBytes(into, max);
        if (bytes > max) {
          rmSync(into, { recursive: true, force: true });
          throw new Error(`it is larger than ${Math.round(max / 1024 / 1024)} MB`);
        }
        await log.write({ type: 'read_only_repo_given', name: r.item.name, source: r.item.ref.source, commit, bytes });
        done.add(r.item.name);
        kept.push(r);
      } catch (error) {
        await log.write({ type: 'read_only_repo_missing', name: r.item.name, source: r.item.ref.source, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return kept;
  }

  /**
   * What a task gets from the tasks it depends on in other repositories: each one's change, as
   * Verify passed it, and that repository as it is now, both in the sandbox's reference folder
   * (read-only to the agent). A dependency in the same repository needs none of this: the task
   * starts from the branch it merged into. Returns the section for the agent's input, or ''.
   */
  async #upstream(given: Project, project: Project, wi: WorkItem, task: Task, sandbox: SandboxHandle, log: RunLog): Promise<string> {
    const lines: string[] = [];
    const shown: Array<{ taskId: string; repo: string; patch: boolean }> = [];
    const cloned = new Set<string>();
    for (const id of task.dependsOn) {
      const dep = wi.tasks.find((t) => t.id === id);
      const repo = dep?.repo ?? wi.projectId;
      if (!dep || dep.state !== 'merged' || repo === project.config.project) continue;
      const depProject = repo === given.config.project ? given : given.related?.[repo];
      if (!depProject) {
        await log.write({ type: 'upstream_missing', taskId: dep.id, repo });
        continue;
      }
      const where = `${sandbox.contextSandboxPath}/${UPSTREAM_DIR}`;
      if (!cloned.has(repo)) {
        try {
          await this.#deps.sourceControl.clone(depProject.repo, join(sandbox.contextPath, UPSTREAM_DIR, 'repos', repo), { ref: baseFor(depProject, wi, dep), depth: 1 });
        } catch (error) {
          // The work goes on without it; the log says what was missing.
          await log.write({ type: 'upstream_missing', taskId: dep.id, repo, error: error instanceof Error ? error.message : String(error) });
          continue;
        }
        cloned.add(repo);
      }
      const change = dep.evidence?.change;
      let changeAt = '';
      if (change) {
        const file = `${shortId(dep.id)}.patch`;
        mkdirSync(join(sandbox.contextPath, UPSTREAM_DIR, 'changes'), { recursive: true });
        writeFileSync(join(sandbox.contextPath, UPSTREAM_DIR, 'changes', file), change.patch);
        changeAt = `its change is in \`${where}/changes/${file}\`${change.truncated ? ' (cut short: read the files themselves for the rest)' : ''}; `;
      }
      lines.push(`- **${dep.title}**, merged in \`${repo}\`: ${changeAt}\`${repo}\` as it is now, with the change, is in \`${where}/repos/${repo}\`.`);
      shown.push({ taskId: dep.id, repo, patch: Boolean(change) });
    }
    if (!lines.length) return '';
    await log.write({ type: 'upstream_given', tasks: shown });
    return [
      '## Work in other repositories this task builds on',
      '',
      'This task depends on these tasks, already merged in other repositories. Read them before you start, and match what they actually added: names, paths, fields, shapes. They are there to read; change only this repository.',
      '',
      ...lines,
    ].join('\n');
  }

  /**
   * Every agent run goes through here: it gets only what's left under the caps that apply,
   * and what it cost is recorded against the task (or work item) and the requester. With
   * nothing left it doesn't start, and reports a `budget: …` error instead.
   */
  async #runAgent(
    log: RunLog,
    request: Parameters<AgentRuntime['start']>[0],
    charge: { project: Project; workItemId?: string; taskId?: string; skills?: { root: string; names: string[] }; knowledge?: GivenContext },
  ): Promise<Extract<AgentEvent, { type: 'done' }> | undefined> {
    // A run for no work item (a review by hand) is held to its own limit and charged to no one.
    const wi = charge.workItemId ? await this.#mustLoad(charge.workItemId) : undefined;
    const task = wi && charge.taskId ? wi.tasks.find((t) => t.id === charge.taskId) : undefined;
    const budget = wi ? checkBudget(charge.project.config, task, await userSpend(this.#deps.store, wi.requester, this.#clock())) : { stop: undefined, allowedUsd: Infinity };
    if (budget.stop) {
      await log.write({ type: 'budget_stopped', reason: budget.stop });
      return { type: 'done', runId: request.runId, seq: 0, at: this.#clock(), outcome: 'limit_reached', error: budget.stop, total: { ...ZERO_USAGE } };
    }
    const asked = request.limits.maxSpendUsd ?? Infinity;
    const cap = Math.min(asked, budget.allowedUsd);
    // Commands no agent may run: the built-in ones and the project's own, on every run.
    const commands = [...new Set([...(request.tools.commands ?? []), ...(this.#deps.hardRules?.deniedCommands ?? []), ...(charge.project.config.commands?.deny ?? [])])];
    const tools = commands.length ? { ...request.tools, commands } : request.tools;
    const run = await this.#deps.runtime.start({ ...request, tools, limits: { ...request.limits, maxSpendUsd: cap } });
    let done: Extract<AgentEvent, { type: 'done' }> | undefined;
    const toolInputs: unknown[] = [];
    for await (const event of run.events) {
      await log.write({ type: 'agent_event', event });
      if (event.type === 'denied') await log.write({ type: 'command_denied', tool: event.tool, detail: event.detail });
      if (event.type === 'tool_call') toolInputs.push(event.input);
      if (event.type === 'done') done = event;
    }
    // Which on-demand skills the agent read, so a team can see one that is never used.
    if (charge.skills?.names.length) await log.write({ type: 'skills_opened', offered: charge.skills.names, opened: skillsOpened(toolInputs, charge.skills.root, charge.skills.names) });
    // Which pack rules and read-only repositories it read, so a rule broken but never opened shows.
    if (charge.knowledge) {
      const seen = knowledgeOpened(toolInputs, charge.knowledge.root, charge.knowledge.given);
      if (seen.offered.length || seen.given.length) await log.write({ type: 'context_opened', ...seen });
    }
    if (wi) await this.#emit(wi.id, [
      {
        type: 'agent_cost_recorded',
        at: this.#clock(),
        runId: request.runId,
        subjectId: charge.taskId ?? wi.id,
        role: request.profile.role,
        requester: wi.requester,
        costUsd: done?.total.costUsd ?? 0,
      },
    ]);
    // A run stopped at the limit the caps set is a budget stop, not the task's fault.
    if (done && done.outcome === 'limit_reached' && Number.isFinite(cap) && done.total.costUsd >= cap * 0.9) {
      const latest = wi && (await this.#mustLoad(wi.id));
      const after = latest && checkBudget(charge.project.config, latest.tasks.find((t) => t.id === charge.taskId), await userSpend(this.#deps.store, latest.requester, this.#clock()));
      done = { ...done, error: after?.stop ?? `budget: the run used the $${cap.toFixed(2)} left under the caps` };
    }
    return done;
  }

  async #fail(wi: WorkItem, log: RunLog, runId: string, taskId: string, step: string, reason: string, outcome: AgentOutcome): Promise<BuildOutcome> {
    await log.write({ type: 'step_failed', step, error: reason });
    await this.#emit(wi.id, [
      { type: 'task_failed', at: this.#clock(), taskId, reason: `${step}: ${reason}` },
      { type: 'run_ended', at: this.#clock(), runId, outcome: outcome === 'succeeded' ? 'failed' : outcome },
    ]);
    return { outcome: 'failed', reason: `${step}: ${reason}`, runId };
  }

  /**
   * Appends to a work item's stream on top of its latest state. Appends to one work item
   * are serialised, so tasks running in parallel never race; a conflict with another
   * process (a CLI command while \`watch\` runs) is retried on the reloaded state.
   */
  async #emit(workItemId: string, events: WorkItemEvent[]): Promise<WorkItem> {
    const previous = this.#locks.get(workItemId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        for (let attempt = 0; ; attempt++) {
          const current = await this.#mustLoad(workItemId);
          try {
            return await this.#repo.append(current, events);
          } catch (error) {
            if (error instanceof AdapterError && error.code === 'conflict' && attempt < 5) continue;
            throw error;
          }
        }
      });
    this.#locks.set(workItemId, run);
    try {
      return await run;
    } finally {
      if (this.#locks.get(workItemId) === run) this.#locks.delete(workItemId);
    }
  }

  async #mustLoad(workItemId: string): Promise<WorkItem> {
    const wi = await this.#repo.load(workItemId);
    if (!wi) throw new Error(`no work item ${workItemId}`);
    return wi;
  }
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** The change gate for a task: a person, whatever factory.yaml says, when it touches protected files. */
/**
 * Who decides at the change gate. With a branch of its own, the gate decides once, on the whole
 * feature, by the setting of the repository the work came from (`home`), so no repository's
 * part merges before the others are decided; a person, if any part touches protected files.
 * Each task merges into that branch on the reviewer's verdict.
 */
function gateMode(project: Project, task: Task, wi: WorkItem, home: Project): GateMode {
  if (task.feature) return wi.tasks.some((t) => t.feature && t.protectedPaths?.length) ? 'human' : home.config.gates.changeApproval;
  if (wi.featureBranch) return project.config.gates.changeApproval === 'skipped' ? 'skipped' : 'ai';
  return task.protectedPaths?.length ? 'human' : project.config.gates.changeApproval;
}

/**
 * Whether an approved task merges without being asked: never when it touches protected files,
 * which on a work item's own branch means the whole feature waits for a person to merge it.
 */
function autoMerges(project: Project, task: Task, wi: WorkItem): boolean {
  if (wi.featureBranch && !task.feature) return true;
  return project.config.gates.autoMerge && !task.protectedPaths?.length;
}

/**
 * Whether the whole feature in this repository must wait before it merges: until every
 * repository's check has passed and been approved, then one repository at a time, in plan order.
 */
function mergesAfterOthers(wi: WorkItem, task: Task): boolean {
  if (!task.feature) return false;
  const features = wi.tasks.filter((t) => t.feature && t.state !== 'cancelled');
  if (features.some((t) => t.state !== 'merged' && !(t.state === 'ready' && t.changeApproved))) return true;
  return task.dependsOn.some((d) => wi.tasks.find((t) => t.id === d)?.state !== 'merged');
}

function outcomeOf(task: Task, awaitingApproval: boolean): TaskOutcome {
  return {
    state: task.state,
    awaitingApproval,
    ...(task.pr ? { pr: task.pr } : {}),
    ...(task.branch ? { branch: task.branch } : {}),
    ...(task.lastReason ? { reason: task.lastReason } : {}),
    ...(task.evidence ? { evidence: task.evidence } : {}),
  };
}

function fail(message: string): never {
  throw new Error(message);
}

/** The project's network policy plus the hosts the agent itself must reach. */
function withHosts(policy: NetworkPolicy, hosts: string[]): NetworkPolicy {
  if (hosts.length === 0) return policy;
  const base = policy.mode === 'allowlist' ? policy.allow : [];
  return { mode: 'allowlist', allow: [...new Set([...base, ...hosts])] };
}

function findTask(wi: WorkItem, taskId: string): Task {
  const task = wi.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`work item ${wi.id} has no task ${taskId}`);
  return task;
}

/** "task_1b9d6bcd-…" → "task-1b9d6bcd": short enough for branch and folder names. */
function shortId(id: string): string {
  const [kind, rest] = id.split('_', 2);
  return rest ? `${kind}-${rest.slice(0, 8)}` : id;
}

/**
 * What people said about the task since the spec was approved, for the builder and the reviewer
 * alike: so a change made because a person asked for it is not undone or sent back for it.
 */
/** For the builder: instructions about the acceptance tests are the tester's to carry out. */
const TESTS_NOTE_HINT =
  '\n\nYou cannot change the acceptance tests: the tester owns them. Where an instruction above says an acceptance test is wrong, do not change code to satisfy that test; make any other change asked for, and if that leaves nothing to change, finish without changes and say so. The tester then reviews its tests with these instructions.';

export function personNotesSection(task: Pick<Task, 'personNotes'>): string {
  if (!task.personNotes?.length) return '';
  return [
    '',
    '',
    '## What a person decided for this task',
    '',
    'Someone who approves this work gave these instructions after the spec was approved. Where they differ from the task or the spec, they win: follow them, and do not undo or send back a change for following them. The latest comes last.',
    '',
    ...task.personNotes.map((n) => `- ${n.by}: ${n.note.replace(/\s+/g, ' ').trim()}`),
  ].join('\n');
}

/** How much of the acceptance tests the reviewer is shown; the files are named either way. */
const REVIEW_TESTS_CHARS = 40_000;

export function reviewInput(task: Pick<Task, 'title' | 'description' | 'personNotes'>, checks: Evidence['checks'], spec?: SpecDocument, acceptance?: { files: string[]; patch: string }): string {
  const lines = [`# Task: ${task.title}`, '', task.description?.trim() || '_(no description)_'];
  if (spec) lines.push('', `## The spec this task is part of: ${spec.title}`, '', specBody(spec), '', 'Judge this task against the criteria it covers; other tasks cover the rest.');
  const notes = personNotesSection(task);
  if (notes) lines.push(notes.trimStart());
  lines.push('', '## Project checks on this branch');
  if (!checks.length) lines.push('- None were run for this review; run what you need.');
  for (const c of checks) lines.push(`- \`${c.name}\` (\`${c.command}\`): ${c.outcome}${c.flaky ? ' (failed once, passed on a second run)' : ''}`);
  if (acceptance?.files.length) {
    const passed = checks.find((c) => c.name === 'acceptance')?.outcome === 'passed';
    const patch = acceptance.patch.length > REVIEW_TESTS_CHARS ? `${acceptance.patch.slice(0, REVIEW_TESTS_CHARS)}\n… (cut; the rest is not shown)` : acceptance.patch;
    lines.push(
      '',
      '## The acceptance tests',
      '',
      `A tester agent wrote these from the spec, without seeing the change, and Verify ran them${passed ? ': they pass' : ''}. They are not on the branch. Files: ${acceptance.files.map((f) => `\`${f}\``).join(', ')}.`,
      '',
      'Do not ask for a change that would make one of them fail: the builder would have to choose between you and the tests, and the work would go back and forth. Where the spec could be read two ways and these tests settle it one way, accept their reading. If you are sure a test misreads the spec, give the verdict "escalate", naming the test and the criterion, so a person decides.',
      '',
      '```diff',
      patch.trimEnd(),
      '```',
    );
  }
  return lines.join('\n');
}

function commitMessage(task: Task, workItemId: string, runId: string, reworkAttempt?: number): string {
  const subject = reworkAttempt ? `${task.title} (rework ${reworkAttempt - 1})` : task.title;
  return `${subject}\n\nFactory task ${task.id} (work item ${workItemId}), run ${runId}.`;
}

function prBody(taskBody: string, summary: string | undefined, workItemId: string, taskId: string, runId: string, contextFiles: string[], issueUrl?: string): string {
  return [
    ...(issueUrl ? [`Part of ${issueUrl}`, ''] : []),
    '## Task',
    taskBody.trim() || '_(no description)_',
    '',
    '## Agent summary',
    summary?.trim() || '_(the agent gave no summary)_',
    '',
    '## Factory',
    `- Work item: \`${workItemId}\``,
    `- Task: \`${taskId}\``,
    `- Run: \`${runId}\` (replay with \`factory log ${runId}\`)`,
    `- Context files: ${contextFiles.length > 0 ? contextFiles.map((f) => `\`${f}\``).join(', ') : 'none'}`,
    '',
    '_Opened by Cradleworks. Verification results follow as comments._',
  ].join('\n');
}

// --- the issue flow's helpers -------------------------------------------------------

/** Progress reports from `runWorkItem`, for a CLI to print as they happen. */
export type WorkProgress =
  | { kind: 'questions'; questions: string[] }
  | { kind: 'spec'; version: number; title: string; criteria: number }
  | { kind: 'breakdown'; version: number; requests: number }
  | { kind: 'submitted'; n: number; url: string }
  | { kind: 'decided'; gate: GateName; verdict: 'approved' | 'rejected'; mode: GateMode; by: string; reason: string }
  | { kind: 'planned'; tasks: Array<{ id: string; title: string; dependsOn: string[] }> }
  | { kind: 'blocked'; reason: string }
  | { kind: 'unblocked'; by: string }
  | { kind: 'task'; taskId: string; title: string; progress: Progress }
  | { kind: 'task_stopped'; taskId: string; title: string; outcome: TaskOutcome }
  | { kind: 'task_error'; taskId: string; title: string; error: string }
  | { kind: 'done'; state: WorkItemState };

export interface WorkItemOutcome {
  state: WorkItemState;
  /** What the work item waits on, when it hasn't ended. */
  waitingFor?: string;
}

/** Errors that mean the account ran out, not that the task went wrong. */
const USAGE_LIMIT = /hit your .*limit|usage limit|credit balance is too low|rate.?limit|quota/i;

/** Tools a read-only agent may not use. */
const READ_ONLY = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];

/** The branch the issue named, in every repository the work touches; else the project's default. */
/**
 * The branch a task starts from and merges into: the work item's own branch in a repository it
 * has one in, else the base. The final check of the whole feature merges into the base.
 */
function baseFor(project: Project, wi: WorkItem, task: Task): string {
  const base = wi.baseBranch ?? project.baseBranch ?? 'main';
  if (task.feature) return base;
  return wi.featureBranch?.repos.includes(project.config.project) ? wi.featureBranch.name : base;
}

/**
 * The branch a related repository is started from for the tests: the work item's own branch
 * there, holding what the work item changed, until the feature has merged from it.
 */
function serviceRef(p: Project, wi: WorkItem): string {
  const base = wi.baseBranch ?? p.baseBranch ?? 'main';
  const own = wi.featureBranch;
  if (!own?.repos.includes(p.config.project)) return base;
  const merged = wi.tasks.some((t) => t.feature && t.state === 'merged' && (t.repo ?? wi.projectId) === p.config.project);
  return merged ? base : own.name;
}

/** Whether the work item gets a branch of its own: more than one task, and an adapter that can keep one. */
function wantsFeatureBranch(sourceControl: SourceControl, wi: WorkItem): boolean {
  return !wi.featureBranch && wi.tasks.length > 1 && wi.tasks.every((t) => t.state === 'queued') && !!sourceControl.updateBranch && !!sourceControl.deleteBranch;
}

function fromTracker(wi: WorkItem): boolean {
  return !wi.source.id.startsWith('submitted:');
}

/** Where, in the reference folder, a task finds the work it builds on in other repositories. */
const UPSTREAM_DIR = 'upstream';

/** Characters of a change kept for the tasks in other repositories that build on it. */
const CHANGE_LIMIT = 100_000;

/** Whether a task in another repository depends on this one. */
function hasDependentElsewhere(wi: WorkItem, task: Task): boolean {
  const repo = (t: Task) => t.repo ?? wi.projectId;
  return wi.tasks.some((t) => t.dependsOn.includes(task.id) && repo(t) !== repo(task));
}

/**
 * The project a task changes. `project` is the work item's own (the usual case), or already
 * the task's: either way the answer is the task's.
 */
function projectNamed(project: Project, name: string): Project {
  if (name === project.config.project) return project;
  return project.related?.[name] ?? fail(`${name} is not a related repo of ${project.config.project}`);
}

/** The repositories a work item's tasks change, in the order their first task comes in the plan. */
function reposInPlanOrder(wi: WorkItem): string[] {
  return [...new Set(wi.tasks.filter((t) => !t.feature).map((t) => t.repo ?? wi.projectId))];
}

/** Every task has merged into the work item's branch, and the whole feature isn't being checked yet. */
function featureCheckDue(wi: WorkItem): boolean {
  if (!wi.featureBranch || wi.tasks.some((t) => t.feature)) return false;
  const live = wi.tasks.filter((t) => t.state !== 'cancelled');
  return live.length > 0 && live.every((t) => t.state === 'merged');
}

function featureDescription(wi: WorkItem, tasks: Task[], branch: string, base: string): string {
  return [
    `Every task of this work item in this repository, merged together into \`${branch}\`, checked as one change against the whole spec before it merges into \`${base}\`.`,
    '',
    'Tasks it holds:',
    ...tasks.map((t) => `- ${t.title}`),
    '',
    'If a check fails, fix it on this branch: the tasks have already merged into it.',
  ].join('\n');
}

function featurePrBody(wi: WorkItem, tasks: Task[], base: string): string {
  return [
    `The whole feature for [${wi.title}](${wi.source.url}), into \`${base}\`.`,
    '',
    'Each task was built, checked and reviewed on its own, and merged into this branch:',
    ...tasks.map((t) => `- ${t.title}${t.pr ? ` (${t.pr.url})` : ''}`),
    '',
    'The factory checks them together here, with the other repositories this work changes started from their own branches. A person approves the whole feature once; it merges in plan order.',
  ].join('\n');
}

function projectFor(project: Project, task: Task): Project {
  if (!task.repo || task.repo === project.config.project) return project;
  return project.related?.[task.repo] ?? fail(`task ${task.id} is for ${task.repo}, which is not a related repo of ${project.config.project}`);
}

function lastRejection(wi: WorkItem, gate: GateName): string | undefined {
  const last = wi.gateDecisions.filter((d) => d.gate === gate).at(-1);
  return last?.verdict === 'rejected' ? `${last.reason} (${last.decidedBy})` : undefined;
}

function specFileName(wi: WorkItem, spec: SpecDocument): string {
  const issue = /#(\d+)$/.exec(wi.source.id)?.[1];
  return `${issue ? `issue-${issue}` : shortId(spec.id)}-${slug(spec.title)}.md`;
}

/** Whether the scheduler has something to do for this task right now. */
function canMove(wi: WorkItem, task: Task, project: Project, home: Project): boolean {
  switch (task.state) {
    case 'queued':
      return task.dependsOn.every((d) => wi.tasks.find((t) => t.id === d)?.state === 'merged');
    case 'rework':
    case 'verifying':
      return true;
    case 'ready':
      return task.changeApproved ? autoMerges(project, task, wi) && !mergesAfterOthers(wi, task) : gateMode(project, task, wi, home) !== 'human';
    default:
      return false;
  }
}

function waitingSummary(wi: WorkItem): string {
  const count = (pred: (t: Task) => boolean) => wi.tasks.filter(pred).length;
  const parts: string[] = [];
  const review = count((t) => t.state === 'ready' && !t.changeApproved);
  const merge = count((t) => t.state === 'ready' && t.changeApproved);
  const escalated = count((t) => t.state === 'escalated');
  const failed = count((t) => t.state === 'failed');
  const paused = count((t) => t.state === 'budget_exceeded');
  const blocked = count((t) => t.state === 'queued');
  if (review) parts.push(`${review} ready for review`);
  if (merge) parts.push(`${merge} approved, to merge`);
  if (escalated) parts.push(`${escalated} escalated`);
  if (failed) parts.push(`${failed} failed`);
  if (paused) parts.push(`${paused} paused for budget`);
  if (blocked) parts.push(`${blocked} waiting on ${blocked > 1 ? 'their' : 'its'} dependencies`);
  return parts.length ? `tasks: ${parts.join(', ')}` : 'nothing';
}

function checkComment(what: 'Spec' | 'Plan' | 'Breakdown', check: { verdict: 'approved' | 'rejected'; reasons: string[]; by: string }): string {
  const head = check.verdict === 'approved' ? `**${what} check passed** (${check.by}).` : `**${what} check sent it back** (${check.by}); writing a new version.`;
  return [head, ...check.reasons.map((r) => `- ${r}`)].join('\n');
}

/** The project's test command with the tester's tests applied on top of the branch; removed afterwards. */
async function runAcceptance(
  sandboxes: Sandbox,
  sandbox: SandboxHandle,
  tests: { files: string[]; patch: string },
  testCommand: string,
  timeoutSeconds: number,
  env?: Record<string, string>,
  beforeRetry?: () => Promise<void>,
): Promise<CheckResult> {
  const command = `${testCommand} (with the tester's tests: ${tests.files.join(', ')})`;
  const started = Date.now();
  const applied = await sandboxes.exec(sandbox, ['git', 'apply', '--whitespace=nowarn', '-'], { stdin: tests.patch });
  if (applied.exitCode !== 0) {
    return { name: 'acceptance', command, outcome: 'skipped', durationMs: Date.now() - started, outputTail: `The tester's tests did not apply to this branch, so they were not run:\n${tail(applied.stderr || applied.stdout)}` };
  }
  try {
    const run = () => sandboxes.exec(sandbox, ['sh', '-c', testCommand], { timeoutSeconds, ...(env ? { env } : {}) });
    let r = await run();
    let flaky = false;
    if (r.exitCode !== 0 && !r.timedOut) {
      await beforeRetry?.();
      const again = await run();
      if (again.exitCode === 0) flaky = true;
      else r = again;
    }
    const outcome = r.timedOut ? 'timed_out' : r.exitCode === 0 || flaky ? 'passed' : 'failed';
    return {
      name: 'acceptance',
      command,
      outcome,
      exitCode: flaky ? 0 : r.exitCode,
      durationMs: Date.now() - started,
      ...(outcome !== 'passed' ? { outputTail: tail(`${r.stdout}\n${r.stderr}`) } : {}),
      ...(flaky ? { flaky: true } : {}),
    };
  } finally {
    await sandboxes.exec(sandbox, ['git', 'apply', '-R', '--whitespace=nowarn', '-'], { stdin: tests.patch }).catch(() => undefined);
  }
}

/** Screenshots a builder's or tester's own test runs saved: never part of the change or the tests. */
async function dropScreenshots(sandboxes: Sandbox, project: Project, sandbox: SandboxHandle): Promise<void> {
  const folder = project.config.verify.screenshots;
  // In the sandbox, as the user that wrote them.
  if (folder) await sandboxes.exec(sandbox, ['rm', '-rf', '--', folder]).catch(() => undefined);
}

const MAX_SCREENSHOTS = 20;
const MAX_SCREENSHOT_BYTES = 5_000_000;

/** `criterion-2-cancel-disabled.png` as criterion 2, "cancel disabled"; any other name as its words. */
export function screenshotLabel(file: string): { criterion?: number; caption: string } {
  const stem = file.replace(/\.png$/i, '');
  const m = /^criterion-(\d+)(?:[-_](.*))?$/i.exec(stem);
  const words = (t: string) => t.replace(/[-_]+/g, ' ').trim();
  if (m) return { criterion: Number(m[1]), caption: words(m[2] ?? '') || `criterion ${m[1]}` };
  return { caption: words(stem) || file };
}

function tail(text: string): string {
  const lines = text.trimEnd().split('\n').slice(-60).join('\n');
  return lines.length > 6000 ? lines.slice(-6000) : lines;
}

interface LoadedKnowledge {
  knowledge: Knowledge;
  tree: string[];
  /** Skills a role's config names that exist nowhere, with the roles that name them. */
  missing: Map<string, AgentRole[]>;
  lock?: PacksLock;
}

const refText = (r: KnowledgeRef) => `${r.source}${r.path ? ` (${r.path})` : ''}${r.ref ? ` at ${r.ref}` : ''}`;

/** The size of a folder's files, counting no further than `stopAt`. */
function folderBytes(dir: string, stopAt: number): number {
  let total = 0;
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (total > stopAt) return;
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) total += statSync(path).size;
    }
  };
  walk(dir);
  return total;
}

/** What the plan chose for a task, and on a rework the rules the reviewer or a check cited. */
function taskUses(task: Task): string[] {
  const cited = [...(task.evidence?.review?.citations ?? []), ...(task.evidence?.agentChecks ?? []).flatMap((c) => c.citations ?? [])].flatMap((c) => (c.rule ? [c.rule] : []));
  return [...new Set([...(task.uses ?? []), ...cited])];
}
