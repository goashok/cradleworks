// The issue flow end to end on the fakes: a tracker item becomes a spec (with a question
// round), passes the spec gate, is planned into dependent tasks that run in parallel, is
// verified with the tester's acceptance tests, and merges.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBareRepo,
  FakeTracker,
  git,
  InMemoryStateStore,
  LocalGitSourceControl,
  localRepoRef,
  ProcessSandbox,
  ScriptedAgentRuntime,
  type ScriptStep,
} from '@cradleworks/contracts/fakes';
import type { AgentRunRequest } from '@cradleworks/interfaces';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from '../config/types.ts';
import { BREAKDOWN_LABEL, checkBreakdown, MAX_BREAKDOWN_ITEMS, parseBreakdown } from './breakdown.ts';
import { checkPlan, commandsAfter, parseFollowUps, parsePlan, parseSpecAnswer, retryNote, testerPrompt } from './issue-flow.ts';
import { Orchestrator, WorkItemRepository, type Project, type WorkProgress } from './index.ts';

// Tests are the `*acceptance*.sh` scripts plus the checks in `checks/`; each must exit 0.
const TEST = 'for f in $(ls *acceptance*.sh checks/*.sh 2>/dev/null); do sh "$f" || exit 1; done';

const baseConfig: ProjectConfig = {
  project: 'shop',
  adapters: { scm: 'local-git', ci: 'none', tracker: 'fake', sandbox: 'process', runtime: 'scripted' },
  runtime: { agent: 'scripted', model: 'm', roles: {} },
  stack: { image: 'unused', commands: { build: 'test -f README.md', test: TEST } },
  context: { include: ['.'], rules: ['.factory/rules/*.md'] },
  gates: { specApproval: 'human', planCheck: 'ai', changeApproval: 'ai', autoMerge: true },
  budgets: { perTaskUsd: 5, maxReworkLoops: 2 },
  specs: 'repo',
  concurrency: 2,
  verify: { tester: true },
  relatedRepos: [],
  network: { mode: 'none', allow: [] },
};

const SPEC = {
  title: 'Export orders',
  problem: 'Shop owners want their orders as a file.',
  acceptance_criteria: ['An export file exists', 'A summary file exists', 'The README mentions the export'],
  out_of_scope: ['Scheduling'],
  assumptions: ['CSV is fine'],
};
const PLAN = {
  tasks: [
    { key: 't1', title: 'Write export', description: 'Add export.txt and a check for it.', size: 'small', depends_on: [], criteria: [1] },
    { key: 't2', title: 'Write summary', description: 'Add summary.txt.', size: 'small', depends_on: [], criteria: [2] },
    { key: 't3', title: 'Document export', description: 'Add docs.txt.', size: 'small', depends_on: ['t1', 't2'], criteria: [3] },
  ],
};
const json = (v: unknown): ScriptStep => ({ kind: 'message', text: `Here it is.\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\`` });
const write = (path: string, content = `${path}\n`): ScriptStep => ({ kind: 'write', path, content });
const APPROVED = json({ verdict: 'approved', reasons: [] });
const PASS = json({ verdict: 'pass', risk: 'low', reasons: [] });
const FILE: Record<string, string> = { 'Write export': 'export.txt', 'Write summary': 'summary.txt', 'Document export': 'docs.txt' };

let root: string;
let bare: string;
let tracker: FakeTracker;
let project: Project;
let requests: AgentRunRequest[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cw-issue-'));
  bare = join(root, 'shop.git');
  await createBareRepo(bare, { 'README.md': '# Shop\n', '.factory/rules/style.md': 'Keep it short.\n' });
  tracker = new FakeTracker();
  tracker.allowApprover('sam');
  project = { repo: localRepoRef(bare), config: baseConfig };
  requests = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Role = AgentRunRequest['profile']['role'];
type Scripts = Partial<Record<Role | 'spec_check' | 'plan_check' | 'breakdown_check', (req: AgentRunRequest, n: number) => ScriptStep[]>>;

/**
 * `direct`: source control that can't keep a branch per work item, so every task merges into the
 * base as it passes, as before work items had branches of their own.
 */
function orchestrator(scripts: Scripts = {}, store = new InMemoryStateStore(), options: { direct?: boolean } = {}) {
  const counts = new Map<string, number>();
  const defaults: Required<Scripts> = {
    specifier: () => [json(SPEC)],
    planner: () => [json(PLAN)],
    spec_check: () => [APPROVED],
    plan_check: () => [APPROVED],
    breakdown_check: () => [APPROVED],
    reviewer: () => [PASS],
    tester: (req) => {
      const file = Object.entries(FILE).find(([title]) => req.input.includes(`# Task: ${title}`))?.[1] ?? 'none.txt';
      return [{ kind: 'message', text: 'Tests written.' }, write(`${file.replace('.txt', '')}.acceptance.sh`, `test -f ${file}\n`)];
    },
    implementer: (req) => {
      const title = /^# (.*)$/m.exec(req.input)?.[1] ?? '';
      return [{ kind: 'message', text: `Did ${title}.` }, write(FILE[title] ?? 'other.txt')];
    },
  };
  const runtime = new ScriptedAgentRuntime((req) => {
    requests.push(req);
    const check = req.profile.role === 'reviewer' ? /^# (Spec|Plan|Breakdown) check/.exec(req.input)?.[1] : undefined;
    const key: keyof Scripts = check ? (`${check.toLowerCase()}_check` as keyof Scripts) : req.profile.role;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return (scripts[key] ?? defaults[key])(req, n);
  });
  let tick = 0;
  let ids = 0;
  return new Orchestrator({
    store,
    sourceControl: options.direct ? Object.assign(new LocalGitSourceControl(), { updateBranch: undefined, deleteBranch: undefined }) : new LocalGitSourceControl(),
    sandbox: new ProcessSandbox(join(root, 'sandboxes')),
    runtime,
    tracker,
    workRoot: join(root, 'work'),
    clock: () => new Date(Date.UTC(2026, 10, 22, 12, 0, 0, tick++)).toISOString(),
    newId: (kind) => `${kind}_${String(++ids).padStart(8, '0')}`,
    ciWait: { appearSeconds: 0, finishSeconds: 1, pollSeconds: 0 },
  });
}

const file = async (repo: string, ref: string, path: string) => (await git(['--git-dir', repo, 'show', `${ref}:${path}`])).stdout;
const issue = (body = 'Please let me export my orders.') => tracker.addItem({ project: 'acme/shop', title: 'Export orders', body, author: 'alex', labels: ['factory'] });
const roles = () => requests.map((r) => (r.profile.role === 'reviewer' && /^# (Spec|Plan) check/.test(r.input) ? `${r.input.startsWith('# Spec') ? 'spec' : 'plan'}_check` : r.profile.role));

describe('issue flow', () => {
  it("doesn't hold the factory's own spec for a person after a rework of the task that carries it", async () => {
    const rework = json({ verdict: 'rework', risk: 'low', reasons: ['Add a line to the export.'] });
    let sentBack = false;
    const o = orchestrator({
      reviewer: (req) => {
        if (sentBack || !req.input.includes('Write export')) return [PASS];
        sentBack = true;
        return [rework];
      },
      implementer: (req, n) => {
        const title = /^# (.*?)(?: \(rework \d+\))?$/m.exec(req.input)?.[1] ?? '';
        return [{ kind: 'message', text: `Did ${title}.` }, write(FILE[title] ?? 'other.txt', `${FILE[title]} v${n}\n`)];
      },
    }, undefined, { direct: true });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    expect((await o.runWorkItem(project, workItemId)).state).toBe('merged');
    const first = (await o.getWorkItem(workItemId))!.tasks[0]!;
    expect(first.reworkLoops).toBe(1);
    expect(first.protectedPaths ?? []).toEqual([]);
    expect(await file(bare, 'main', '.factory/specs/issue-1-export-orders.md')).toContain('Approved by sam');
  });

  it('builds a task again on the current base when its change conflicts with one merged before it', async () => {
    const both = { tasks: [
      { key: 't1', title: 'Write export', description: 'Put the export in shared.txt.', size: 'small', depends_on: [], criteria: [1, 3] },
      { key: 't2', title: 'Write summary', description: 'Put the summary in shared.txt.', size: 'small', depends_on: [], criteria: [2] },
    ] };
    const REBUILD = '## Build it again on the current base';
    const o = orchestrator({
      planner: () => [json(both)],
      tester: (req) => {
        const key = req.input.includes('# Task: Write export') ? 'export' : 'summary';
        return [{ kind: 'message', text: 'Tests written.' }, write(`${key}.acceptance.sh`, 'test -f shared.txt\n')];
      },
      implementer: (req) => {
        const title = /^# (.*)$/m.exec(req.input)?.[1] ?? '';
        // Both tasks write the same file differently, so whichever merges second conflicts.
        return [{ kind: 'message', text: `Did ${title}.` }, write('shared.txt', req.input.includes(REBUILD) ? 'export\nsummary\n' : `${title}\n`)];
      },
    }, undefined, { direct: true });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    const progress: WorkProgress[] = [];
    expect((await o.runWorkItem(project, workItemId, (p) => progress.push(p))).state).toBe('merged');

    const wi = (await o.getWorkItem(workItemId))!;
    expect(wi.tasks.map((t) => t.state)).toEqual(['merged', 'merged']);
    const rebuilt = wi.tasks.find((t) => t.reworkLoops === 1)!;
    expect(rebuilt).toBeDefined();
    expect(rebuilt.rebuildOnBase).toBeUndefined();
    expect(progress.some((p) => p.kind === 'task' && p.progress.kind === 'merge_conflict')).toBe(true);
    // The rebuild started from main as it now is, and was told where its earlier change is.
    const input = requests.filter((r) => r.profile.role === 'implementer').map((r) => r.input).find((i) => i.includes(REBUILD))!;
    expect(input).toContain(`git diff origin/main...origin/${rebuilt.branch}`);
    expect(await file(bare, 'main', 'shared.txt')).toBe('export\nsummary\n');
    expect(await file(bare, 'main', '.factory/specs/issue-1-export-orders.md')).toContain('Approved by sam');
  });

  it('goes from an issue to merged pull requests, waiting for the spec approval', async () => {
    // A person at the change gate, deciding once for the whole feature.
    project = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, changeApproval: 'human' } } };
    const o = orchestrator();
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    expect((await o.receiveItem(project, ref)).created).toBe(false);

    const progress: WorkProgress[] = [];
    const first = await o.runWorkItem(project, workItemId, (p) => progress.push(p));
    expect(first).toMatchObject({ state: 'awaiting_spec_approval', waitingFor: expect.stringContaining('/approve') });
    expect(tracker.factoryComments(ref).at(-1)).toContain('## Spec, version 1: Export orders');

    // Only someone with write access decides; a stranger's /approve is ignored.
    tracker.addComment(ref, 'mallory', '/approve');
    expect((await o.runWorkItem(project, workItemId)).state).toBe('awaiting_spec_approval');
    tracker.addComment(ref, 'sam', 'Looks good.\n/approve');

    // The tasks merge into the work item's own branch; main is untouched until a person decides.
    const checked = await o.runWorkItem(project, workItemId, (p) => progress.push(p));
    expect(checked.state).toBe('awaiting_change_approval');
    let wi = (await o.getWorkItem(workItemId))!;
    const branch = wi.featureBranch!.name;
    expect(wi.featureBranch).toEqual({ name: expect.stringMatching(/^factory\/wi-/), repos: ['shop'] });
    expect(wi.tasks.map((t) => [t.title, t.state])).toEqual([
      ['Write export', 'merged'],
      ['Write summary', 'merged'],
      ['Document export', 'merged'],
      ['The whole feature in shop', 'ready'],
    ]);
    for (const f of ['export.txt', 'summary.txt', 'docs.txt']) {
      expect(await file(bare, branch, f)).toBe(`${f}\n`);
      await expect(file(bare, 'main', f)).rejects.toThrow();
    }
    // Each task's pull request went into that branch, approved by the reviewer, not a person.
    const tasks = wi.tasks.filter((t) => !t.feature);
    expect(wi.gateDecisions.map((d) => [d.gate, d.mode, d.decidedBy])).toEqual([
      ['spec_approval', 'human', 'sam'],
      ['plan_check', 'ai', 'plan checker (m)'],
      ['change_approval', 'ai', 'reviewer (m)'],
      ['change_approval', 'ai', 'reviewer (m)'],
      ['change_approval', 'ai', 'reviewer (m)'],
    ]);
    // The whole feature was checked once more, every task's acceptance tests together.
    const feature = wi.tasks.find((t) => t.feature)!;
    expect(feature).toMatchObject({ branch, changeApproved: false });
    expect(feature.acceptanceTests?.files.sort()).toEqual(['docs.acceptance.sh', 'export.acceptance.sh', 'summary.acceptance.sh']);
    expect(feature.evidence?.checks.find((c) => c.name === 'acceptance')).toMatchObject({ outcome: 'passed' });
    expect(roles().filter((r) => r === 'tester')).toHaveLength(3);
    expect(requests.filter((r) => r.profile.role === 'reviewer' && r.input.includes('# Task: The whole feature in shop'))).toHaveLength(1);
    expect(tracker.factoryComments(ref).some((c) => c.includes('**The whole feature passed its final check**'))).toBe(true);

    // One approval merges it, keeping each task's commit, and the branch goes.
    expect((await o.approveTask(project, workItemId, feature.id, { by: 'sam' })).merged).toBeTruthy();
    wi = (await o.getWorkItem(workItemId))!;
    expect(wi.state).toBe('merged');
    expect(wi.gateDecisions.at(-1)).toMatchObject({ gate: 'change_approval', mode: 'human', decidedBy: 'sam', subjectId: feature.id });
    for (const f of ['export.txt', 'summary.txt', 'docs.txt']) expect(await file(bare, 'main', f)).toBe(`${f}\n`);
    const log = (await git(['--git-dir', bare, 'log', '--format=%s', 'main'])).stdout;
    for (const t of tasks) expect(log).toContain(t.title);
    await expect(git(['--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${branch}`])).rejects.toThrow();
    const spec = await file(bare, 'main', '.factory/specs/issue-1-export-orders.md');
    expect(spec).toContain('Approved by sam');
    expect(spec).toContain('1. An export file exists');

    // The dependent task was built only after both of its dependencies merged.
    const builds = requests.filter((r) => r.profile.role === 'implementer').map((r) => /^# (.*)$/m.exec(r.input)![1]);
    expect(builds.at(-1)).toBe('Document export');
    expect(tasks.every((t) => t.evidence?.checks.some((c) => c.name === 'acceptance' && c.outcome === 'passed'))).toBe(true);
    // The implementer saw the spec.
    expect(requests.find((r) => r.profile.role === 'implementer')!.input).toContain('## The spec this task is part of');

    // The issue tells the story: statuses, links to each PR, and a closing note.
    expect(tracker.statusesOf(ref)).toEqual(['received', 'awaiting_spec_approval', 'planning', 'in_progress', 'awaiting_change_approval', 'merged']);
    const links = tracker.linksOf(ref).map((l) => l.title);
    expect(links.slice(0, 2).sort()).toEqual(['Write export', 'Write summary']);
    expect(links[2]).toBe('Document export');
    expect(tracker.factoryComments(ref).at(-1)).toMatch(/^<!-- cradleworks:done:done -->\nDone:/);
    expect(progress.some((p) => p.kind === 'planned' && p.tasks.length === 3)).toBe(true);
  });

  it('checks the whole feature again when main moves before it merges, and sends it back when asked', async () => {
    const o = orchestrator();
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const, changeApproval: 'human' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('awaiting_change_approval');
    let feature = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.feature)!;
    const verified = feature.evidence!.sha;

    // Someone merges into main meanwhile: approving brings it in and checks again first.
    const other = mkdtempSync(join(tmpdir(), 'cw-other-'));
    await git(['clone', '--quiet', bare, other]);
    await git(['-C', other, 'commit', '--quiet', '--allow-empty', '-m', 'Unrelated change']);
    await git(['-C', other, 'push', '--quiet', 'origin', 'HEAD:main']);
    rmSync(other, { recursive: true, force: true });
    expect(await o.approveTask(skip, workItemId, feature.id, { by: 'sam' })).toEqual({});
    feature = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.feature)!;
    expect(feature).toMatchObject({ state: 'verifying', changeApproved: false });

    expect((await o.runWorkItem(skip, workItemId)).state).toBe('awaiting_change_approval');
    feature = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.feature)!;
    expect(feature.evidence!.sha).not.toBe(verified);
    expect((await git(['--git-dir', bare, 'log', '--format=%s', feature.evidence!.sha])).stdout).toContain('Unrelated change');

    // Sent back: the builder fixes it on the work item's branch, and it is checked again.
    await o.rejectTask(workItemId, feature.id, { by: 'sam', reason: 'Add a changelog line.' });
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('awaiting_change_approval');
    const fix = requests.filter((r) => r.profile.role === 'implementer').at(-1)!;
    expect(fix.input).toContain('The whole feature in shop');
    expect(fix.input).toContain('Add a changelog line.');
    expect((await o.approveTask(skip, workItemId, feature.id, { by: 'sam' })).merged).toBeTruthy();
    expect((await o.getWorkItem(workItemId))!.state).toBe('merged');
  });

  it('takes an approving review on the feature pull request only from someone who may decide on the issue', async () => {
    const sc = new LocalGitSourceControl();
    const o = orchestrator();
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const, changeApproval: 'human' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('awaiting_change_approval');
    const feature = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.feature)!;
    const review = (who: string) => ({ author: { name: who, handle: who }, verdict: 'approved' as const, body: '', at: '2030-01-01T00:00:00.000Z' });

    sc.addReview(feature.pr!, review('mallory'));
    expect(await o.syncWorkItem(skip, workItemId)).toEqual([`${feature.id}: mallory's approving review doesn't count; they can't decide on the issue`]);
    expect((await o.getWorkItem(workItemId))!.state).toBe('awaiting_change_approval');

    sc.addReview(feature.pr!, review('sam'));
    expect(await o.syncWorkItem(skip, workItemId)).toEqual([
      `${feature.id}: mallory's approving review doesn't count; they can't decide on the issue`,
      `${feature.id}: the whole feature approved by sam`,
    ]);
    expect((await o.getWorkItem(workItemId))!.state).toBe('merged');
    expect(await file(bare, 'main', 'docs.txt')).toBe('docs.txt\n');
  });

  it('merges the whole feature on its own when the change gate is the reviewer', async () => {
    const o = orchestrator();
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('merged');
    const wi = (await o.getWorkItem(workItemId))!;
    const feature = wi.tasks.find((t) => t.feature)!;
    expect(feature.state).toBe('merged');
    expect(wi.gateDecisions.at(-1)).toMatchObject({ gate: 'change_approval', mode: 'ai', subjectId: feature.id });
    for (const f of ['export.txt', 'summary.txt', 'docs.txt']) expect(await file(bare, 'main', f)).toBe(`${f}\n`);
  });

  it('closes what is open and deletes its branch when the work is cancelled', async () => {
    const o = orchestrator();
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const, changeApproval: 'human' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('awaiting_change_approval');
    const wi = (await o.getWorkItem(workItemId))!;
    await o.cancelWorkItem(workItemId, 'not needed', skip);
    const feature = wi.tasks.find((t) => t.feature)!;
    expect((await new LocalGitSourceControl().getPRStatus(feature.pr!)).state).toBe('closed');
    await expect(git(['--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${wi.featureBranch!.name}`])).rejects.toThrow();
    await expect(file(bare, 'main', 'export.txt')).rejects.toThrow();
  });

  it('asks its questions once, waits for the answer, then writes the spec', async () => {
    const o = orchestrator({ specifier: (_r, n) => (n === 1 ? [json({ questions: ['CSV or JSON?', 'All orders or one month?'] })] : [json(SPEC)]) });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    const asked = await o.runWorkItem(project, workItemId);
    expect(asked).toMatchObject({ state: 'blocked', waitingFor: expect.stringContaining('@alex') });
    expect(tracker.factoryComments(ref).at(-1)).toContain('1. CSV or JSON?');
    expect((await o.runWorkItem(project, workItemId)).state).toBe('blocked');

    tracker.addComment(ref, 'alex', 'CSV, and all orders.');
    expect((await o.runWorkItem(project, workItemId)).state).toBe('awaiting_spec_approval');
    const second = requests.filter((r) => r.profile.role === 'specifier')[1]!;
    expect(second.input).toContain('CSV, and all orders.');
    expect(second.input).toContain('## You already asked');
  });

  it('writes a new version when a person rejects the spec', async () => {
    const o = orchestrator({ specifier: (_r, n) => [json({ ...SPEC, title: `Export orders v${n}` })] });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/reject Exports must include refunds.');
    const out = await o.runWorkItem(project, workItemId);
    expect(out.state).toBe('awaiting_spec_approval');
    expect(requests.filter((r) => r.profile.role === 'specifier')[1]!.input).toContain('Exports must include refunds. (sam)');
    expect(tracker.factoryComments(ref).at(-1)).toContain('## Spec, version 2: Export orders v2');
    expect((await o.getWorkItem(workItemId))!.spec).toMatchObject({ version: 2, approved: false });
  });

  it('sends a plan that breaks the rules back to the planner once, then accepts the fixed one', async () => {
    const big = { tasks: [{ ...PLAN.tasks[0], size: 'large', criteria: [1, 2] }] };
    const o = orchestrator({ planner: (_r, n) => [json(n === 1 ? big : PLAN)] }, undefined, { direct: true });
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    await o.runWorkItem(skip, workItemId);
    const second = requests.filter((r) => r.profile.role === 'planner')[1]!;
    expect(second.input).toContain('task t1 is large; split it');
    expect(second.input).toContain('no task covers criterion 3');
    expect((await o.getWorkItem(workItemId))!.tasks).toHaveLength(3);
  });

  it('fails a change against the tester\'s acceptance tests and passes the fix', async () => {
    const o = orchestrator({
      planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }] })],
      implementer: (_r, n) => (n === 1 ? [{ kind: 'message', text: 'Wrote it elsewhere.' }, write('exports/out.txt')] : [{ kind: 'message', text: 'Fixed.' }, write('export.txt')]),
    });
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue());
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('merged');
    const task = (await o.getWorkItem(workItemId))!.tasks[0]!;
    expect(task.reworkLoops).toBe(1);
    expect(task.acceptanceTests?.files).toEqual(['export.acceptance.sh']);
    const second = requests.filter((r) => r.profile.role === 'implementer')[1]!;
    expect(second.input).toContain('### Check `acceptance` failed');
    expect(second.input).toContain('### The acceptance tests');
    expect(second.input).toContain('+test -f export.txt');
    expect(roles().filter((r) => r === 'tester')).toHaveLength(1);
    // The tester works in a run of its own, listed beside the verify run that called for it.
    const wi = (await o.getWorkItem(workItemId))!;
    const testerRuns = wi.runs.filter((r) => r.agentProfile?.role === 'tester');
    expect(testerRuns).toMatchObject([{ station: 'verify', subjectId: task.id, outcome: 'succeeded' }]);
    expect(task.acceptanceTests?.runId).toBe(testerRuns[0]!.id);
  });

  it('keeps the screenshots the tests save under a ref of their own, never on the branch', async () => {
    const o = orchestrator({
      planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }] })],
      tester: () => [{ kind: 'message', text: 'Tests written.' }, write('export.acceptance.sh', 'mkdir -p shots && printf PNG > shots/criterion-1-export-file.png && test -f export.txt\n')],
      // The builder's own run of the tests leaves a screenshot behind: it must not be committed.
      implementer: () => [{ kind: 'message', text: 'Did it.' }, write('export.txt'), write('shots/stray.png', 'PNG')],
    });
    const config = { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const }, verify: { tester: true, screenshots: 'shots' } };
    const shots = { ...project, config };
    const { workItemId } = await o.receiveItem(shots, issue());
    expect((await o.runWorkItem(shots, workItemId)).state).toBe('merged');
    const task = (await o.getWorkItem(workItemId))!.tasks[0]!;
    expect(task.screenshots).toMatchObject({ ref: expect.stringMatching(/^refs\/factory\/screenshots\//), shots: [{ file: 'criterion-1-export-file.png', criterion: 1, caption: 'export file', bytes: 3 }] });
    expect(await file(bare, task.screenshots!.ref, 'criterion-1-export-file.png')).toBe('PNG');
    await expect(file(bare, 'main', 'shots/stray.png')).rejects.toThrow();
    await expect(file(bare, 'main', 'shots/criterion-1-export-file.png')).rejects.toThrow();
    expect(testerPrompt(config, [])).toContain('`shots/criterion-<number>-<a-few-words>.png`');
  });

  it('gives a task to a related repository', async () => {
    const clientBare = join(root, 'client.git');
    await createBareRepo(clientBare, { 'README.md': '# Client\n' });
    const client: Project = { repo: localRepoRef(clientBare), config: { ...baseConfig, project: 'client' } };
    const withClient = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } }, related: { client } };
    const o = orchestrator({
      specifier: (req) => {
        expect(req.input).toContain('## Repositories this work can change');
        expect(req.input).toContain('`client`: a related repository the factory can also change');
        return [json(SPEC)];
      },
      planner: (req) => {
        expect(req.input).toContain('`client`: a related repository');
        return [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2] }, { ...PLAN.tasks[1], key: 't2', repo: 'client', criteria: [3], independent: 'The summary is unrelated to the export.' }] })];
      },
    }, undefined, { direct: true });
    const { workItemId } = await o.receiveItem(withClient, issue());
    expect((await o.runWorkItem(withClient, workItemId)).state).toBe('merged');
    expect(await file(bare, 'main', 'export.txt')).toBe('export.txt\n');
    expect(await file(clientBare, 'main', 'summary.txt')).toBe('summary.txt\n');
  });

  it('gives a task the change it builds on in another repository, and keeps each task in its own', async () => {
    const clientBare = join(root, 'client.git');
    await createBareRepo(clientBare, { 'README.md': '# Client\n' });
    const client: Project = { repo: localRepoRef(clientBare), config: { ...baseConfig, project: 'client', gates: { ...baseConfig.gates, changeApproval: 'human' } } };
    const withClient = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } }, related: { client } };
    let seen: { input: string; patch: string; checkout: string[] } | undefined;
    const o = orchestrator({
      planner: (req) => {
        expect(req.input).toContain('list that task in its depends_on');
        return [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2] }, { ...PLAN.tasks[1], key: 't2', repo: 'client', depends_on: ['t1'], criteria: [3] }] })];
      },
      implementer: (req) => {
        const title = /^# (.*)$/m.exec(req.input)?.[1] ?? '';
        if (title === 'Write summary') {
          const up = join(req.sandbox.contextPath, 'upstream');
          const [patch] = readdirSync(join(up, 'changes'));
          seen = { input: req.input, patch: readFileSync(join(up, 'changes', patch!), 'utf8'), checkout: readdirSync(join(up, 'repos', 'shop')) };
        }
        return [{ kind: 'message', text: `Did ${title}.` }, write(FILE[title] ?? 'other.txt')];
      },
    }, undefined, { direct: true });
    const { workItemId } = await o.receiveItem(withClient, issue());
    // The client's change gate waits for a person; the shop's task has merged by then.
    await o.runWorkItem(withClient, workItemId);
    const wi = (await o.getWorkItem(workItemId))!;
    const [shopTask, clientTask] = wi.tasks;
    expect(shopTask).toMatchObject({ state: 'merged' });
    expect(shopTask!.evidence?.change?.patch).toContain('+export.txt');
    expect(clientTask).toMatchObject({ state: 'ready', repo: 'client' });

    expect(seen?.input).toContain('## Work in other repositories this task builds on');
    expect(seen?.input).toContain('**Write export**, merged in `shop`');
    expect(seen?.patch).toContain('+export.txt');
    expect(seen?.checkout).toContain('export.txt');
    // The reviewer of the client's change is shown it too.
    const review = requests.filter((r) => r.profile.role === 'reviewer' && r.input.includes('Write summary')).at(-1);
    expect(review?.input).toContain('## Work in other repositories this task builds on');

    // Approved through the work item's own project, it merges in the client's repository.
    expect((await o.approveTask(withClient, workItemId, clientTask!.id, { by: 'sam' })).merged).toBeTruthy();
    expect(await file(clientBare, 'main', 'summary.txt')).toBe('summary.txt\n');
    await expect(file(bare, 'main', 'summary.txt')).rejects.toThrow();
  });

  describe('with a related repository started for the tests', () => {
    // The "api" answers whether its export has merged; the shop's tests ask it over HTTP.
    const SERVER = "import { createServer } from 'node:http';\nimport { existsSync } from 'node:fs';\ncreateServer((q, r) => r.end(existsSync('export.txt') ? 'has export' : 'no export')).listen(Number(process.env.PORT), '127.0.0.1');\n";
    const port = 41000 + Math.floor(Math.random() * 2000);
    const answers = async () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => 'closed');

    async function setup(start: string, changeApproval: 'human' | 'ai' = 'human') {
      const apiBare = join(root, 'api.git');
      await createBareRepo(apiBare, { 'README.md': '# API\n', 'server.mjs': SERVER });
      const api: Project = { repo: localRepoRef(apiBare), config: { ...baseConfig, project: 'api' } };
      const config: ProjectConfig = {
        ...baseConfig,
        gates: { ...baseConfig.gates, specApproval: 'skipped', changeApproval },
        verify: { tester: true, services: [{ repo: 'api', start, ready: `http://127.0.0.1:${port}/`, timeoutSeconds: 15, env: { PORT: String(port) } }], testEnv: { API_URL: `http://127.0.0.1:${port}` } },
      };
      const shop: Project = { ...project, config, related: { api } };
      const o = orchestrator({
        planner: () => [json({ tasks: [{ ...PLAN.tasks[0], repo: 'api', criteria: [1, 2] }, { ...PLAN.tasks[1], key: 't2', depends_on: ['t1'], criteria: [3] }] })],
        tester: (req) =>
          req.input.includes('# Task: Write summary')
            ? [{ kind: 'message', text: 'Tests written.' }, write('summary.acceptance.sh', 'test -f summary.txt && curl -s "$API_URL/" | grep -q "has export"\n')]
            : [{ kind: 'message', text: 'Tests written.' }, write('export.acceptance.sh', 'test -f export.txt\n')],
      });
      return { o, shop, apiBare };
    }

    it("runs the tests against the API's change on the work item's branch, before either reaches main", async () => {
      const { o, shop, apiBare } = await setup('node server.mjs');
      const { workItemId } = await o.receiveItem(shop, issue());
      expect((await o.runWorkItem(shop, workItemId)).state).toBe('awaiting_change_approval');
      let wi = (await o.getWorkItem(workItemId))!;
      const branch = wi.featureBranch!.name;
      expect(wi.featureBranch!.repos).toEqual(['api', 'shop']);
      const summary = wi.tasks.find((t) => t.title === 'Write summary')!;
      const apiBranch = (await git(['--git-dir', apiBare, 'rev-parse', branch])).stdout.trim();
      expect(summary.evidence?.checks.find((c) => c.name === 'acceptance')).toMatchObject({ outcome: 'passed' });
      expect(summary.evidence?.services).toEqual([{ repo: 'api', ref: branch, commit: apiBranch, readyMs: expect.any(Number) }]);
      await expect(file(apiBare, 'main', 'export.txt')).rejects.toThrow();

      // The whole feature, in each repository, with the API started from its branch.
      const [apiFeature, shopFeature] = wi.tasks.filter((t) => t.feature);
      expect(apiFeature).toMatchObject({ repo: 'api', state: 'ready', dependsOn: [] });
      expect(shopFeature).toMatchObject({ state: 'ready', dependsOn: [apiFeature!.id] });
      expect(shopFeature!.evidence?.services).toEqual([{ repo: 'api', ref: branch, commit: apiBranch, readyMs: expect.any(Number) }]);
      expect(shopFeature!.evidence?.checks.find((c) => c.name === 'acceptance')).toMatchObject({ outcome: 'passed' });

      // Approving either approves both; the API merges first.
      expect((await o.approveTask(shop, workItemId, shopFeature!.id, { by: 'sam' })).merged).toBeTruthy();
      wi = (await o.getWorkItem(workItemId))!;
      expect(wi.state).toBe('merged');
      expect(await file(apiBare, 'main', 'export.txt')).toBe('export.txt\n');
      expect(await file(bare, 'main', 'summary.txt')).toBe('summary.txt\n');
      // Stopped once the tests were done.
      expect(await answers()).toBe('closed');
      // The agents who write the code and the tests are told it runs beside the tests.
      const builder = requests.find((r) => r.profile.role === 'implementer' && r.input.includes('# Write summary'))!;
      expect(builder.rolePrompt).toContain(`- api: started with \`node server.mjs\`, answering at http://127.0.0.1:${port}/`);
      expect(requests.find((r) => r.profile.role === 'tester' && r.input.includes('# Task: Write summary'))!.rolePrompt).toContain(`- API_URL=http://127.0.0.1:${port}`);
    });

    it('merges both repositories in one pass when the reviewer decides, the API first', async () => {
      const { o, shop, apiBare } = await setup('node server.mjs', 'ai');
      const { workItemId } = await o.receiveItem(shop, issue());
      expect((await o.runWorkItem(shop, workItemId)).state).toBe('merged');
      const wi = (await o.getWorkItem(workItemId))!;
      const [apiFeature, shopFeature] = wi.tasks.filter((t) => t.feature);
      expect(apiFeature).toMatchObject({ state: 'merged', repo: 'api' });
      expect(shopFeature).toMatchObject({ state: 'merged', dependsOn: [apiFeature!.id] });
      expect(wi.gateDecisions.filter((d) => d.subjectId === apiFeature!.id || d.subjectId === shopFeature!.id).map((d) => d.mode)).toEqual(['ai', 'ai']);
      expect(await file(apiBare, 'main', 'export.txt')).toBe('export.txt\n');
      expect(await file(bare, 'main', 'summary.txt')).toBe('summary.txt\n');
    });

    it("hands the task to a person, with the service's output, when it can't be started", async () => {
      const { o, shop } = await setup('echo "missing DATABASE_URL" && exit 3');
      const { workItemId } = await o.receiveItem(shop, issue());
      await o.runWorkItem(shop, workItemId);
      const summary = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.title === 'Write summary')!;
      expect(summary.state).toBe('escalated');
      expect(summary.lastReason).toContain('verify could not run (services): api stopped before it was ready');
      expect(summary.lastReason).toContain('missing DATABASE_URL');
    });
  });

  it('leaves steps only a person can do as follow-ups, shown on the plan and when the work is done', async () => {
    const follow = 'Release client 0.2.0, then add its compatibility test';
    const o = orchestrator({
      planner: (req) => {
        expect(req.rolePrompt).toContain('A merged change is not a release.');
        // Criterion 3 only a person can make true: its follow-up covers it, not a task.
        return [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2] }], follow_ups: [{ step: follow, criteria: [3] }, '', 42] })];
      },
      plan_check: (req) => {
        expect(req.input).toContain(`## Left for a person after the work merges\n\n- ${follow} (acceptance criterion 3)`);
        expect(req.rolePrompt).toContain('such steps belong in the follow-ups for a person');
        return [APPROVED];
      },
    });
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const ref = issue();
    const { workItemId } = await o.receiveItem(skip, ref);
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('merged');
    expect((await o.getWorkItem(workItemId))!.followUps).toEqual([`${follow} (acceptance criterion 3)`]);
    const bodies = (await tracker.getItem(ref)).comments.map((c) => c.body);
    expect(bodies.find((b) => b.includes('## Plan:'))).toContain(`**After this merges, a person needs to:**\n\n- ${follow}`);
    expect(bodies.find((b) => b.includes('Done:'))).toContain(`**Still to do, by a person:**\n\n- ${follow}`);
  });

  it('shows the end on the issue when a person merges the last task outside watch', async () => {
    const o = orchestrator({ planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }] })] });
    const human = { ...project, config: { ...baseConfig, issues: { closeWhenDone: true }, gates: { ...baseConfig.gates, specApproval: 'skipped' as const, changeApproval: 'human' as const } } };
    const ref = issue();
    const { workItemId } = await o.receiveItem(human, ref);
    expect((await o.runWorkItem(human, workItemId)).state).toBe('awaiting_change_approval');
    const [task] = (await o.getWorkItem(workItemId))!.tasks;
    // As `factory approve --merge` does: no runWorkItem afterwards, and watch skips finished work.
    await o.approveTask(human, workItemId, task!.id, { by: 'sam', merge: true });
    expect((await o.getWorkItem(workItemId))!.state).toBe('merged');
    expect(tracker.statusesOf(ref).at(-1)).toBe('merged');
    const done = (await tracker.getItem(ref)).comments.filter((c) => c.body.includes('Done: 1 pull request merged'));
    expect(done).toHaveLength(1);
    expect((await tracker.getItem(ref)).state).toBe('closed');
    // A later pass that does reach it says nothing twice.
    await o.runWorkItem(human, workItemId);
    expect((await tracker.getItem(ref)).comments.filter((c) => c.body.includes('Done:'))).toHaveLength(1);
  });

  it.each([
    { closeWhenDone: true, followUps: [], state: 'closed' },
    { closeWhenDone: false, followUps: [], state: 'open' },
    { closeWhenDone: true, followUps: ['Publish the release'], state: 'open' },
  ])('when everything merged, close_when_done $closeWhenDone and follow-ups $followUps leave the issue $state', async ({ closeWhenDone, followUps, state }) => {
    const o = orchestrator({ planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }], follow_ups: followUps })] });
    const p = { ...project, config: { ...baseConfig, issues: { closeWhenDone }, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const ref = issue();
    const { workItemId } = await o.receiveItem(p, ref);
    expect((await o.runWorkItem(p, workItemId)).state).toBe('merged');
    const item = await tracker.getItem(ref);
    expect(item.comments.some((c) => c.body.includes('Done: 1 pull request merged'))).toBe(true);
    expect(item.state).toBe(state);
  });

  it('keeps an issue with steps left for a person open until someone with write access replies /done', async () => {
    const o = orchestrator({ planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }], follow_ups: ['Publish the release'] })] });
    const p = { ...project, config: { ...baseConfig, issues: { closeWhenDone: true }, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const ref = issue();
    const { workItemId } = await o.receiveItem(p, ref);
    expect((await o.runWorkItem(p, workItemId)).state).toBe('merged');
    const done = (await tracker.getItem(ref)).comments.find((c) => c.body.includes('Done:'))!;
    expect(done.body).toContain('This issue stays open until these are done. When they are, reply **`/done`** here');

    tracker.addComment(ref, 'mallory', '/done');
    await o.followUpsFromIssue(p, workItemId);
    expect((await tracker.getItem(ref)).state).toBe('open');

    tracker.addComment(ref, 'sam', 'Released.\n/done');
    await o.followUpsFromIssue(p, workItemId);
    expect((await o.getWorkItem(workItemId))!.followUpsDone?.by).toBe('sam');
    const item = await tracker.getItem(ref);
    expect(item.state).toBe('closed');
    expect(item.comments.at(-1)!.body).toContain('@sam marked the steps left for a person as done. Closing this issue.');
    await expect(o.finishFollowUps(workItemId, { by: 'sam' })).rejects.toThrow('sam marked its steps done already');
  });

  it('builds on the branch the issue names', async () => {
    await git(['--git-dir', bare, 'branch', 'release/2', 'main']);
    const o = orchestrator({ planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }] })] });
    const skip = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const { workItemId } = await o.receiveItem(skip, issue('Export, please.\n<!-- cradleworks: base=release/2 -->'));
    expect((await o.runWorkItem(skip, workItemId)).state).toBe('merged');
    expect(await file(bare, 'release/2', 'export.txt')).toBe('export.txt\n');
    await expect(file(bare, 'main', 'export.txt')).rejects.toThrow();
  });

  it('builds again after the factory stopped mid-build, replacing what that build pushed', async () => {
    const store = new InMemoryStateStore();
    const o = orchestrator({}, store);
    const { workItemId, taskId } = await o.submitTask({ project, title: 'Write export', body: 'Add export.txt.', requester: 'alex' });
    const branch = `factory/task-${taskId.slice(5)}`;
    // A build that was cut off: started, pushed half its work, and never ended.
    const repo = new WorkItemRepository(store);
    await repo.append((await repo.load(workItemId))!, [
      { type: 'task_started', at: '2026-11-22T11:00:00.000Z', taskId, branch },
      { type: 'run_started', at: '2026-11-22T11:00:00.000Z', runId: 'run_cutoff', subjectId: taskId, station: 'build' },
    ]);
    const half = join(root, 'half');
    await git(['clone', '--quiet', bare, half]);
    await git(['-C', half, 'checkout', '-q', '-b', branch]);
    await git(['-C', half, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '--allow-empty', '-qm', 'half done']);
    await git(['-C', half, 'push', '-q', 'origin', 'HEAD']);

    expect(await o.recoverWorkItem(workItemId)).toEqual(['run_cutoff (build) was cut off', `${taskId} builds again`]);
    const wi = (await o.getWorkItem(workItemId))!;
    expect(wi.tasks[0]).toMatchObject({ state: 'rework', reworkLoops: 0 });
    expect(wi.runs.find((r) => r.id === 'run_cutoff')).toMatchObject({ outcome: 'stopped' });

    expect((await o.runTask(project, workItemId, taskId)).state).toBe('merged');
    expect(await file(bare, 'main', 'export.txt')).toBe('export.txt\n');
    expect(await o.recoverWorkItem(workItemId)).toEqual([]);
  });
});

describe('usage limits', () => {
  it('escalates a task whose agent hit a usage limit, and builds it on retry', async () => {
    const o = orchestrator({
      implementer: (_r, n) => (n === 1 ? [{ kind: 'fail', error: "You've hit your 5-hour limit · resets 7pm (UTC)" }] : [{ kind: 'message', text: 'Done.' }, write('export.txt')]),
    });
    const { workItemId, taskId } = await o.submitTask({ project, title: 'Write export', body: 'Add export.txt.', requester: 'alex' });
    const first = await o.runTask(project, workItemId, taskId);
    expect(first.state).toBe('escalated');
    expect(first.reason).toMatch(/^paused: the agent hit a usage or credit limit/);
    await o.retryTask(workItemId, taskId, { by: 'alex' });
    expect((await o.runTask(project, workItemId, taskId)).state).toBe('merged');
  });
});

describe('/retry on the issue', () => {
  it('gives a task that needs a person another go, with the note from the comment', async () => {
    const inputs: string[] = [];
    const reviews: string[] = [];
    let tries = 0;
    const o = orchestrator({
      reviewer: (req) => {
        if (req.input.includes('# Task: Write export')) reviews.push(req.input);
        return [PASS];
      },
      implementer: (req) => {
        const title = /^# (.*?)(?: \(rework \d+\))?$/m.exec(req.input)?.[1] ?? '';
        if (title === 'Write export') {
          inputs.push(req.input);
          if (++tries === 1) return [{ kind: 'fail', error: "You've hit your 5-hour limit · resets 7pm (UTC)" }];
        }
        return [{ kind: 'message', text: `Did ${title}.` }, write(FILE[title] ?? 'other.txt')];
      },
    });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    await o.runWorkItem(project, workItemId);
    const stuck = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.title === 'Write export')!;
    expect(stuck.state).toBe('escalated');
    expect((await tracker.getItem(ref)).comments.some((c) => c.body.includes('/retry <your note>'))).toBe(true);

    // A pass with no reply leaves it; a reply typed on a phone ("—note" and curly quotes) moves it.
    await o.runWorkItem(project, workItemId);
    expect((await o.getWorkItem(workItemId))!.tasks.find((t) => t.id === stuck.id)!.state).toBe('escalated');
    tracker.addComment(ref, 'sam', '/retry \u2014note \u201c Write the file in plain text.\u201d');
    await o.runWorkItem(project, workItemId);
    expect((await o.getWorkItem(workItemId))!.tasks.find((t) => t.id === stuck.id)!.state).toBe('merged');
    expect(inputs.at(-1)).toContain('Write the file in plain text.');
    expect(inputs.at(-1)).not.toContain('note \u201c');
    // The reviewer reads what the person decided, so it does not send the change back for it.
    expect(reviews.at(-1)).toContain('## What a person decided for this task');
    expect(reviews.at(-1)).toContain('sam: Write the file in plain text.');
    expect((await o.getWorkItem(workItemId))!.tasks.find((t) => t.id === stuck.id)!.personNotes).toMatchObject([{ by: 'sam', note: 'Write the file in plain text.' }]);
  });

  it('reads the note people type after /retry', () => {
    expect(retryNote('--note "use a placeholder"')).toBe('use a placeholder');
    expect(retryNote('\u2014note \u201c Remove it.\u201d')).toBe('Remove it.');
    expect(retryNote('use port 5433')).toBe('use port 5433');
    expect(retryNote('')).toBe('');
  });
});

describe('disputed acceptance tests', () => {
  // The tester asks for something the spec never said (CSV content); the implementer won't fake it.
  const disputed = (review: 'revised' | 'upheld') =>
    orchestrator({
      tester: (req) => {
        const export_ = req.input.includes('# Task: Write export');
        if (req.rolePrompt.includes('declined to change the code')) {
          if (review === 'upheld') return [json({ verdict: 'upheld', reasons: ['Criterion 1 needs the export to be CSV.'] })];
          return [write('export.acceptance.sh', 'test -f export.txt\n'), json({ verdict: 'revised', reasons: ['The spec only asks that an export file exists; CSV content was my addition.'] })];
        }
        const file = Object.entries(FILE).find(([title]) => req.input.includes(`# Task: ${title}`))?.[1] ?? 'none.txt';
        return [{ kind: 'message', text: 'Tests written.' }, write(`${file.replace('.txt', '')}.acceptance.sh`, export_ ? 'grep -q CSV export.txt\n' : `test -f ${file}\n`)];
      },
      implementer: (req) => {
        const title = /^# (.*?)(?: \(rework \d+\))?$/m.exec(req.input)?.[1] ?? '';
        const rework = req.input.includes('## Rework (attempt');
        return [{ kind: 'message', text: rework ? 'I changed nothing: the failing acceptance test asks for CSV, which the spec never says.' : `Did ${title}.` }, write(FILE[title] ?? 'other.txt')];
      },
    });

  const run = async (review: 'revised' | 'upheld') => {
    const o = disputed(review);
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    await o.runWorkItem(project, workItemId);
    const wi = (await o.getWorkItem(workItemId))!;
    return Object.assign(wi.tasks.find((t) => t.title === 'Write export')!, { runs: wi.runs });
  };

  it('lets the tester fix a test the spec does not support, then verifies again', async () => {
    const task = await run('revised');
    expect(task.state).toBe('merged');
    expect(task.testDisputes).toBe(1);
    expect(task.acceptanceTests?.patch).toContain('+test -f export.txt');
    expect(task.evidence?.checks.find((c) => c.name === 'acceptance')?.outcome).toBe('passed');
    expect(roles().filter((r) => r === 'tester')).toHaveLength(4);
    // Writing the tests and reviewing the disputed one are each a tester run of the export task.
    const testerRuns = task.runs.filter((r) => r.agentProfile?.role === 'tester' && r.subjectId === task.id);
    expect(testerRuns.map((r) => r.outcome)).toEqual(['succeeded', 'succeeded']);
  });

  it('escalates with both sides when the tester stands by its test', async () => {
    const task = await run('upheld');
    expect(task.state).toBe('escalated');
    expect(task.lastReason).toContain('Implementer: I changed nothing');
    expect(task.lastReason).toContain('Tester: Criterion 1 needs the export to be CSV.');
  });

  it("gives the tester another review with a person's note, after it stood by its test", async () => {
    const reviewInputs: string[] = [];
    const o = orchestrator({
      tester: (req) => {
        if (req.rolePrompt.includes('declined to change the code')) {
          reviewInputs.push(req.input);
          if (!req.input.includes('# What a person decided')) return [json({ verdict: 'upheld', reasons: ['Criterion 1 needs the export to be CSV.'] })];
          return [write('export.acceptance.sh', 'test -f export.txt\n'), json({ verdict: 'revised', reasons: ['As the person said, only the file must exist.'] })];
        }
        const file = Object.entries(FILE).find(([title]) => req.input.includes(`# Task: ${title}`))?.[1] ?? 'none.txt';
        return [{ kind: 'message', text: 'Tests written.' }, write(`${file.replace('.txt', '')}.acceptance.sh`, req.input.includes('# Task: Write export') ? 'grep -q CSV export.txt\n' : `test -f ${file}\n`)];
      },
      implementer: (req) => {
        const title = /^# (.*?)(?: \(rework \d+\))?$/m.exec(req.input)?.[1] ?? '';
        const rework = req.input.includes('## Rework (attempt');
        return [{ kind: 'message', text: rework ? 'I changed nothing: the failing acceptance test asks for CSV, which the spec never says.' : `Did ${title}.` }, write(FILE[title] ?? 'other.txt')];
      },
    });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    await o.runWorkItem(project, workItemId);
    const stuck = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.title === 'Write export')!;
    expect(stuck.state).toBe('escalated');
    // The issue says, in plain words, who disagrees and what a person can do.
    const said = (await tracker.getItem(ref)).comments.map((c) => c.body).join('\n');
    expect(said).toContain('The builder and the tester disagree about the acceptance tests');
    expect(said).toContain('**What you can try**');

    tracker.addComment(ref, 'sam', '/retry Tester: the spec never asks for CSV; check only that export.txt exists.');
    await o.runWorkItem(project, workItemId);
    const task = (await o.getWorkItem(workItemId))!.tasks.find((t) => t.id === stuck.id)!;
    expect(task.state).toBe('merged');
    expect(task.acceptanceTests?.patch).toContain('+test -f export.txt');
    expect(reviewInputs).toHaveLength(2);
    expect(reviewInputs[1]).toContain('sam: Tester: the spec never asks for CSV');
  });
});

describe('issue flow parsing', () => {
  it('reads specs and questions, and refuses a second round of questions', () => {
    expect(parseSpecAnswer('```json\n{"questions":["a","b","c","d","e","f"]}\n```', true)).toEqual({ kind: 'questions', questions: ['a', 'b', 'c', 'd', 'e'] });
    expect(parseSpecAnswer('{"questions":["a"]}', false).kind).toBe('unreadable');
    expect(parseSpecAnswer(JSON.stringify(SPEC), false)).toMatchObject({ kind: 'spec', spec: { acceptanceCriteria: SPEC.acceptance_criteria, assumptions: ['CSV is fine'] } });
    expect(parseSpecAnswer('{"problem":"x","acceptance_criteria":[]}', true).kind).toBe('unreadable');
  });

  it('checks plans against the rules', () => {
    const plan = parsePlan(JSON.stringify(PLAN))!;
    expect(checkPlan(plan, 3, { main: 'shop', related: [] })).toEqual([]);
    const cyclic = plan.map((t) => (t.key === 't1' ? { ...t, dependsOn: ['t3'] } : t));
    expect(checkPlan(cyclic, 3, { main: 'shop', related: [] })).toContain('the dependencies form a cycle');
    expect(checkPlan([{ ...plan[0]!, repo: 'nope' }], 1, { main: 'shop', related: [] })).toContain('task t1 names repo "nope", which is not offered');
  });

  it('counts a criterion a follow-up leaves for a person as covered', () => {
    const plan = parsePlan(JSON.stringify(PLAN))!.map((t) => ({ ...t, criteria: t.criteria.filter((c) => c !== 3) }));
    const repos = { main: 'shop', related: [] };
    expect(checkPlan(plan, 3, repos)).toEqual(['no task covers criterion 3']);
    expect(checkPlan(plan, 3, repos, parseFollowUps(JSON.stringify({ tasks: [], follow_ups: [{ step: 'Publish the release', criteria: [3] }] })))).toEqual([]);
    expect(checkPlan(plan, 3, repos, [{ step: 'x', criteria: [3, 9] }])).toEqual(['a follow-up covers criterion 9, which does not exist']);
    expect(parseFollowUps('{"tasks": [], "follow_ups": ["Deploy it", {"step": " Tag it ", "criteria": [2, "x"]}, {"criteria": [1]}]}')).toEqual([
      { step: 'Deploy it', criteria: [] },
      { step: 'Tag it', criteria: [2] },
    ]);
  });

  it('wants tasks in different repositories ordered, or a reason they need nothing from each other', () => {
    const plan = parsePlan(JSON.stringify(PLAN))!;
    const repos = { main: 'shop', related: ['client'] };
    // t2 in the client, unordered with t1: flagged. t3 depends on both, so it's fine.
    const split = plan.map((t) => (t.key === 't2' ? { ...t, repo: 'client' } : t));
    expect(checkPlan(split, 3, repos)).toEqual([
      'tasks t1 (shop) and t2 (client) are in different repositories and neither depends on the other: add the dependency, or say in "independent" why they need nothing from each other',
    ]);
    expect(checkPlan(split.map((t) => (t.key === 't2' ? { ...t, dependsOn: ['t1'] } : t)), 3, repos)).toEqual([]);
    const reasoned = parsePlan(JSON.stringify({ tasks: PLAN.tasks.map((t) => (t.key === 't2' ? { ...t, repo: 'client', independent: 'Only touches the client docs.' } : t)) }))!;
    expect(reasoned.find((t) => t.key === 't2')?.independent).toBe('Only touches the client docs.');
    expect(checkPlan(reasoned, 3, repos)).toEqual([]);
    // Ordered through another task counts: t3 (client) after t1 and t2, both in the shop.
    expect(checkPlan(plan.map((t) => (t.key === 't3' ? { ...t, repo: 'client' } : t)), 3, repos)).toEqual([]);
  });

  it('finds gate commands after the factory\'s prompt only', () => {
    const c = (body: string, byFactory = false, who = 'sam') => ({ ref: { id: body, url: '' }, author: { name: who, handle: who }, body, at: '', ...(byFactory ? { byFactory } : {}) });
    const comments = [c('/approve'), c('<!-- cradleworks:spec:2 --> spec v2', true), c('nice'), c('/reject\nAdd refunds.'), c('/approve ship it', false, 'kim')];
    expect(commandsAfter(comments, '<!-- cradleworks:spec:2 -->')).toEqual([
      { kind: 'reject', by: 'sam', reason: 'Add refunds.' },
      { kind: 'approve', by: 'kim', note: 'ship it' },
    ]);
    expect(commandsAfter(comments, '<!-- cradleworks:spec:3 -->')).toEqual([]);
  });
});

describe('breakdown', () => {
  const BREAKDOWN = {
    summary: 'A shop with orders today. Exports come first, then the summary built on them.',
    requests: [
      { title: 'Export orders as a file', body: 'Add an export of orders, as `export.txt`.', size: 'small', depends_on: [] },
      { title: 'Summarise the export', body: 'Add a summary of the export, as `summary.txt`.', size: 'small', depends_on: [1] },
    ],
  };
  const bigIssue = (labels = ['factory', BREAKDOWN_LABEL], onBehalfOf?: string) =>
    tracker.addItem({ project: 'acme/shop', title: 'Rework the shop', body: 'Move the shop to the new way of doing things.', author: 'alex', labels, ...(onBehalfOf ? { onBehalfOf } : {}) });
  const comments = async (ref: { id: string; url: string }) => (await tracker.getItem(ref)).comments.filter((c) => c.byFactory).map((c) => c.body);

  it('proposes requests instead of building, takes a note for a new version, and submits each one when asked', async () => {
    let inputs: string[] = [];
    const o = orchestrator({
      specifier: (req) => {
        if (!req.input.startsWith('# Request to break down')) return [json(SPEC)];
        inputs = [...inputs, req.input];
        return [json(BREAKDOWN)];
      },
    });
    const ref = bigIssue(['factory', BREAKDOWN_LABEL], 'Jordan Lee');
    const { workItemId } = await o.receiveItem(project, ref);
    expect((await o.getWorkItem(workItemId))!).toMatchObject({ kind: 'breakdown', requester: 'Jordan Lee' });

    expect(await o.runWorkItem(project, workItemId)).toMatchObject({ state: 'awaiting_spec_approval', waitingFor: expect.stringContaining('breakdown approval') });
    expect((await comments(ref)).at(-1)).toContain('## Breakdown, version 1: 2 requests');
    expect((await comments(ref)).at(-1)).toContain('#### 2. Summarise the export');
    // Nothing is planned or built from a breakdown.
    expect(roles()).toEqual(['specifier']);
    expect(requests[0]!.input).toContain('# Request to break down: Rework the shop');

    tracker.addComment(ref, 'sam', '/reject Name the files each request adds.');
    await o.runWorkItem(project, workItemId);
    expect(inputs[1]).toContain('Name the files each request adds.');
    expect(inputs[1]).toContain('## Your previous breakdown (version 1)');
    expect((await o.getWorkItem(workItemId))!.breakdown).toMatchObject({ version: 2, approved: false });

    tracker.addComment(ref, 'sam', '/approve');
    expect(await o.runWorkItem(project, workItemId)).toMatchObject({ state: 'broken_down', waitingFor: '2 requests to submit: /submit <n> on the issue' });
    expect((await comments(ref)).at(-1)).toContain('**Breakdown approved.**');

    // Request 2 comes after 1, which hasn't merged; someone without write access is refused.
    tracker.addComment(ref, 'sam', '/submit 2');
    tracker.addComment(ref, 'mallory', '/submit 1');
    await o.runWorkItem(project, workItemId);
    const said = await comments(ref);
    expect(said.at(-2)).toContain('request 2 was not submitted: request 2 comes after 1 ("Export orders as a file"), which has not merged yet');
    expect(said.at(-1)).toContain('@mallory: only people with write access can submit requests.');

    tracker.addComment(ref, 'sam', '/submit 1');
    await o.runWorkItem(project, workItemId);
    await o.runWorkItem(project, workItemId); // answered once, not again
    const wi = (await o.getWorkItem(workItemId))!;
    const opened = wi.breakdown!.items[0]!.submitted!;
    expect(opened.by).toBe('sam');
    expect((await comments(ref)).filter((c) => c.includes('Submitted request 1, "Export orders as a file", for sam: '))).toHaveLength(1);
    const first = await tracker.getItem(opened.item);
    expect(first).toMatchObject({ title: 'Export orders as a file', labels: ['factory'] });
    expect(first.body).toContain('Add an export of orders, as `export.txt`.');
    expect(first.body).toContain(`Request 1 of 2 of the breakdown "Rework the shop": ${ref.url}`);

    // The submitted request is an ordinary one: built, and once it merges, request 2 can follow.
    const { workItemId: firstId } = await o.receiveItem(project, opened.item);
    await o.runWorkItem(project, firstId);
    tracker.addComment(opened.item, 'sam', '/approve');
    expect((await o.runWorkItem(project, firstId)).state).toBe('merged');
    const second = await o.submitBreakdownItem(project, workItemId, 2, { by: 'sam', onBehalfOf: 'Jordan Lee' });
    expect((await tracker.getItem({ id: second.id, url: second.url })).onBehalfOf).toBe('Jordan Lee');
    expect((await comments(ref)).at(-1)).toBe(`Submitted request 2, "Summarise the export", for Jordan Lee (through sam): ${second.url}`);
    expect(await o.runWorkItem(project, workItemId)).toMatchObject({ state: 'broken_down', waitingFor: 'nothing: every request was submitted' });
    await expect(o.submitBreakdownItem(project, workItemId, 2, { by: 'sam' })).rejects.toThrow('request 2 was submitted already');
  });

  it('finishes and closes the breakdown once every request it submitted has merged', async () => {
    const o = orchestrator({
      specifier: (req) => [json(req.input.startsWith('# Request to break down') ? BREAKDOWN : SPEC)],
      planner: () => [json({ tasks: [{ ...PLAN.tasks[0], criteria: [1, 2, 3] }] })],
    });
    const closing = { ...project, config: { ...baseConfig, issues: { closeWhenDone: true }, gates: { ...baseConfig.gates, specApproval: 'skipped' as const } } };
    const ref = bigIssue();
    const { workItemId } = await o.receiveItem(closing, ref);
    expect((await o.runWorkItem(closing, workItemId)).state).toBe('broken_down');
    const children = [];
    for (const n of [1, 2]) {
      const sent = await o.submitBreakdownItem(closing, workItemId, n, { by: 'sam', anyway: true });
      children.push((await o.receiveItem(closing, { id: sent.id, url: sent.url })).workItemId);
    }
    expect((await o.runWorkItem(closing, children[0]!)).state).toBe('merged');
    expect(await o.runWorkItem(closing, workItemId)).toMatchObject({ state: 'broken_down', waitingFor: 'nothing: every request was submitted' });
    expect((await tracker.getItem(ref)).state).toBe('open');

    // The last one to merge finishes the breakdown, with no pass over it needed.
    expect(await o.runWorkItem(closing, children[1]!)).toMatchObject({ state: 'merged' });
    expect((await o.getWorkItem(workItemId))!.state).toBe('merged');
    const parent = await tracker.getItem(ref);
    expect(parent.state).toBe('closed');
    expect(parent.comments.at(-1)!.body).toContain('Done: all 2 requests merged.');
    expect(parent.comments.at(-1)!.body).toContain('- 2. Summarise the export: ');
  });

  it('submits a request before the ones it comes after when asked to, and refuses before approval', async () => {
    const o = orchestrator({ specifier: () => [json(BREAKDOWN)] });
    const ref = bigIssue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    await expect(o.submitBreakdownItem(project, workItemId, 1, { by: 'sam' })).rejects.toThrow('requests can be submitted once it is approved');
    await o.decideWorkItemGate(workItemId, { by: 'Jordan Lee', verdict: 'approved' });
    expect((await comments(ref)).slice(-2)).toEqual([expect.stringContaining('**Breakdown approved** by Jordan Lee.'), expect.stringContaining('/submit 1')]);
    tracker.addComment(ref, 'sam', '/submit 2 anyway');
    await o.runWorkItem(project, workItemId);
    expect((await o.getWorkItem(workItemId))!.breakdown!.items[1]!.submitted?.by).toBe('sam');
    await expect(o.submitBreakdownItem(project, workItemId, 3, { by: 'sam' })).rejects.toThrow('the breakdown has no request 3; it has 1 to 2');
  });

  it('lets a checker agent decide when spec approval is ai, and asks again when the answer breaks the rules', async () => {
    project = { ...project, config: { ...baseConfig, gates: { ...baseConfig.gates, specApproval: 'ai' } } };
    const bad = { summary: 'x', requests: [{ title: 'Second first', body: 'b', size: 'small', depends_on: [2] }, { title: 'First', body: 'b', size: 'small', depends_on: [] }] };
    const o = orchestrator({ specifier: (_req, n) => [json(n === 1 ? bad : BREAKDOWN)] });
    const ref = bigIssue();
    const { workItemId } = await o.receiveItem(project, ref);
    expect((await o.runWorkItem(project, workItemId)).state).toBe('broken_down');
    expect(requests[1]!.input).toContain('request 1 depends on 2; it may only depend on requests before it');
    expect(roles()).toEqual(['specifier', 'specifier', 'reviewer']);
    expect(requests[2]!.input).toContain('# Breakdown check');
    expect((await comments(ref)).some((c) => c.includes('**Breakdown check passed**'))).toBe(true);
  });

  it('says a request whose plan has too many tasks is better broken down', async () => {
    const tasks = Array.from({ length: 9 }, (_, i) => ({ key: `t${i}`, title: `Task ${i}`, description: 'd', size: 'small', depends_on: [], criteria: [1] }));
    const o = orchestrator({ planner: () => [json({ tasks })] });
    const ref = issue();
    const { workItemId } = await o.receiveItem(project, ref);
    await o.runWorkItem(project, workItemId);
    tracker.addComment(ref, 'sam', '/approve');
    expect(await o.runWorkItem(project, workItemId)).toMatchObject({ state: 'blocked', waitingFor: expect.stringContaining(`open it again with the \`${BREAKDOWN_LABEL}\` label as well`) });
  });

  it('checks a breakdown: numbered in order, titled, at most the limit', () => {
    const item = { title: 't', body: 'b', size: 'small' as const, dependsOn: [] as number[] };
    expect(checkBreakdown({ summary: 's', items: [item, { ...item, dependsOn: [1] }] })).toEqual([]);
    expect(checkBreakdown({ summary: '', items: [{ ...item, title: '', dependsOn: [1] }] })).toEqual(['the summary is empty', 'request 1 has no title', 'request 1 depends on 1; it may only depend on requests before it']);
    expect(checkBreakdown({ summary: 's', items: Array.from({ length: MAX_BREAKDOWN_ITEMS + 1 }, () => item) })[0]).toBe(`the breakdown has ${MAX_BREAKDOWN_ITEMS + 1} requests; at most ${MAX_BREAKDOWN_ITEMS}`);
    expect(parseBreakdown('```json\n{"summary": "s", "requests": [{"title": "t", "body": "b", "size": "huge", "depends_on": [1, "x"]}]}\n```')).toEqual({ summary: 's', items: [{ title: 't', body: 'b', size: 'medium', dependsOn: [1] }] });
    expect(parseBreakdown('no json here')).toBeUndefined();
  });
});
