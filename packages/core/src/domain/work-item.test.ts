import type { StoredEvent } from '@cradleworks/interfaces';
import { describe, expect, it } from 'vitest';
import {
  IllegalTransitionError,
  applyEvent,
  fromStoredEvent,
  replay,
  toNewEvent,
  type WorkItem,
  type WorkItemEvent,
} from './index.ts';

// --- helpers ---------------------------------------------------------------

let clock = 0;
const at = () => new Date(Date.UTC(2026, 10, 21, 12, 0, clock++)).toISOString();

type EventInput = WorkItemEvent extends infer E ? (E extends WorkItemEvent ? Omit<E, 'at'> : never) : never;
const ev = (e: EventInput): WorkItemEvent => ({ ...e, at: at() }) as WorkItemEvent;

const received = (maxReworkLoops = 2) =>
  ev({
    type: 'work_item_received',
    workItemId: 'wi_1',
    source: { id: 'issue-42', url: 'https://tracker.example/issues/42' },
    requester: 'alex',
    projectId: 'proj_1',
    title: 'Add order export',
    maxReworkLoops,
  });

const gate = (
  g: 'spec_approval' | 'plan_check' | 'change_approval',
  subjectId: string,
  verdict: 'approved' | 'rejected' = 'approved',
  reason = verdict === 'approved' ? 'looks right' : 'missing edge cases',
) => ev({ type: 'gate_decided', decisionId: `gate_${clock}`, gate: g, subjectId, mode: 'human', decidedBy: 'sam', verdict, reason });

/** A work item with an approved spec and plan: task t1, and t2 depending on t1. */
function planned(maxReworkLoops = 2): WorkItemEvent[] {
  return [
    received(maxReworkLoops),
    ev({ type: 'specifying_started' }),
    ev({ type: 'spec_drafted', specId: 'spec_1', version: 1 }),
    gate('spec_approval', 'spec_1'),
    ev({
      type: 'tasks_planned',
      tasks: [
        { taskId: 't1', title: 'API endpoint', dependsOn: [], size: 'small' },
        { taskId: 't2', title: 'Export button', dependsOn: ['t1'], size: 'small' },
      ],
    }),
    gate('plan_check', 'wi_1'),
  ];
}

/** Drives a task from queued to ready with a PR. */
const toReady = (taskId: string): WorkItemEvent[] => [
  ev({ type: 'task_started', taskId, branch: `factory/${taskId}` }),
  ev({ type: 'task_pr_opened', taskId, pr: { id: `pr-${taskId}`, url: `https://scm.example/pr/${taskId}` } }),
  ev({ type: 'task_built', taskId }),
  ev({ type: 'task_verified', taskId, verdict: 'pass', reason: 'all checks green' }),
];

const build = (events: WorkItemEvent[]): WorkItem => {
  const state = replay(events);
  if (!state) throw new Error('no state');
  return state;
};

const task = (wi: WorkItem, id: string) => wi.tasks.find((t) => t.id === id)!;

function expectIllegal(state: WorkItem | undefined, event: WorkItemEvent, message?: RegExp) {
  let error: unknown;
  try {
    applyEvent(state, event);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(IllegalTransitionError);
  if (message) expect((error as Error).message).toMatch(message);
}

// --- tests -----------------------------------------------------------------

describe('work item happy path', () => {
  it('goes from issue to merged through every station', () => {
    let wi = build(planned());
    expect(wi.state).toBe('in_progress');
    expect(wi.spec).toEqual({ specId: 'spec_1', version: 1, approved: true });
    expect(wi.tasks.map((t) => t.state)).toEqual(['queued', 'queued']);

    wi = build([...planned(), ...toReady('t1')]);
    expect(wi.state).toBe('in_progress'); // t2 is still queued

    wi = build([...planned(), ...toReady('t1'), gate('change_approval', 't1'), ev({ type: 'task_merged', taskId: 't1', sha: 'abc' })]);
    expect(task(wi, 't1').state).toBe('merged');

    wi = build([
      ...planned(),
      ...toReady('t1'),
      gate('change_approval', 't1'),
      ev({ type: 'task_merged', taskId: 't1', sha: 'abc' }),
      ...toReady('t2'),
    ]);
    expect(wi.state).toBe('awaiting_change_approval');

    wi = build([
      ...planned(),
      ...toReady('t1'),
      gate('change_approval', 't1'),
      ev({ type: 'task_merged', taskId: 't1', sha: 'abc' }),
      ...toReady('t2'),
      gate('change_approval', 't2'),
      ev({ type: 'task_merged', taskId: 't2', sha: 'def' }),
    ]);
    expect(wi.state).toBe('merged');
    expect(wi.gateDecisions.map((g) => g.gate)).toEqual(['spec_approval', 'plan_check', 'change_approval', 'change_approval']);
  });

  it('counts versions and timestamps from the log', () => {
    const events = planned();
    const wi = build(events);
    expect(wi.version).toBe(events.length);
    expect(wi.createdAt).toBe(events[0]!.at);
    expect(wi.updatedAt).toBe(events.at(-1)!.at);
  });
});

describe('illegal transitions are rejected', () => {
  it('needs work_item_received first, exactly once', () => {
    expectIllegal(undefined, ev({ type: 'specifying_started' }), /first event/);
    expectIllegal(build([received()]), received(), /already exists/);
  });

  it('cannot skip stations', () => {
    const wi = build([received()]);
    expectIllegal(wi, ev({ type: 'spec_drafted', specId: 'spec_1', version: 1 }), /expected specifying/);
    expectIllegal(wi, gate('spec_approval', 'spec_1'));
    expectIllegal(wi, ev({ type: 'tasks_planned', tasks: [{ taskId: 't1', title: 'x', dependsOn: [], size: 'small' }] }));
  });

  it('cannot plan before the spec is approved', () => {
    const wi = build(planned().slice(0, 3)); // spec drafted, not approved
    expectIllegal(wi, ev({ type: 'tasks_planned', tasks: [{ taskId: 't1', title: 'x', dependsOn: [], size: 'small' }] }));
  });

  it('rejects a gate decision for the wrong subject', () => {
    const wi = build(planned().slice(0, 3));
    expectIllegal(wi, gate('spec_approval', 'spec_other'), /not spec_1/);
  });

  it('rejects a rejection without a reason', () => {
    const wi = build(planned().slice(0, 3));
    expectIllegal(wi, gate('spec_approval', 'spec_1', 'rejected', '  '), /needs a reason/);
  });

  it('rejects bad plans', () => {
    const wi = build(planned().slice(0, 4));
    const plan = (tasks: Array<{ taskId: string; dependsOn: string[] }>) =>
      ev({ type: 'tasks_planned', tasks: tasks.map((t) => ({ ...t, title: t.taskId, size: 'small' as const })) });
    expectIllegal(wi, plan([]), /at least one task/);
    expectIllegal(wi, plan([{ taskId: 'a', dependsOn: [] }, { taskId: 'a', dependsOn: [] }]), /unique/);
    expectIllegal(wi, plan([{ taskId: 'a', dependsOn: ['zzz'] }]), /unknown task zzz/);
    expectIllegal(wi, plan([{ taskId: 'a', dependsOn: ['b'] }, { taskId: 'b', dependsOn: ['a'] }]), /cycle/);
  });

  it('will not start a task before its dependencies merge', () => {
    const wi = build(planned());
    expectIllegal(wi, ev({ type: 'task_started', taskId: 't2', branch: 'b' }), /unmerged dependencies: t1/);
  });

  it('will not merge without the change gate', () => {
    const wi = build([...planned(), ...toReady('t1')]);
    expectIllegal(wi, ev({ type: 'task_merged', taskId: 't1', sha: 'abc' }), /change gate/);
  });

  it('will not pass verification without a pull request', () => {
    const wi = build([
      ...planned(),
      ev({ type: 'task_started', taskId: 't1', branch: 'b' }),
      ev({ type: 'task_built', taskId: 't1' }),
    ]);
    expectIllegal(wi, ev({ type: 'task_verified', taskId: 't1', verdict: 'pass', reason: 'ok' }), /no pull request/);
  });

  it('accepts nothing but unblock, fail or cancel while blocked', () => {
    const wi = build([...planned(), ev({ type: 'work_item_blocked', reason: 'waiting on credentials' })]);
    expectIllegal(wi, ev({ type: 'task_started', taskId: 't1', branch: 'b' }), /blocked/);
    expect(applyEvent(wi, ev({ type: 'work_item_unblocked' })).state).toBe('in_progress');
  });

  it('accepts nothing after the work item ends, except a run finishing', () => {
    const wi = build([
      ...planned(),
      ev({ type: 'run_started', runId: 'run_1', subjectId: 't1', station: 'build' }),
      ev({ type: 'work_item_cancelled', reason: 'no longer needed' }),
    ]);
    expectIllegal(wi, ev({ type: 'work_item_unblocked' }), /ended/);
    expectIllegal(wi, ev({ type: 'task_started', taskId: 't1', branch: 'b' }), /ended/);
    const after = applyEvent(wi, ev({ type: 'run_ended', runId: 'run_1', outcome: 'stopped' }));
    expect(after.runs[0]?.outcome).toBe('stopped');
  });

  it('leaves the state untouched when it throws', () => {
    const wi = build(planned());
    const before = structuredClone(wi);
    expectIllegal(wi, ev({ type: 'task_merged', taskId: 't1', sha: 'x' }));
    expect(wi).toEqual(before);
  });
});

describe('rework and escalation', () => {
  const failVerify = (taskId: string) => [
    ev({ type: 'task_verified', taskId, verdict: 'rework', reason: 'test failed' }),
  ];
  const rebuild = (taskId: string) => [ev({ type: 'task_rework_started', taskId }), ev({ type: 'task_built', taskId })];

  it('loops at most maxReworkLoops times, then escalates', () => {
    const start = [...planned(2), ev({ type: 'task_started', taskId: 't1', branch: 'b' }), ev({ type: 'task_built', taskId: 't1' })];
    const once = build([...start, ...failVerify('t1')]);
    expect(task(once, 't1')).toMatchObject({ state: 'rework', reworkLoops: 1 });

    const twice = build([...start, ...failVerify('t1'), ...rebuild('t1'), ...failVerify('t1')]);
    expect(task(twice, 't1')).toMatchObject({ state: 'rework', reworkLoops: 2 });

    const third = build([...start, ...failVerify('t1'), ...rebuild('t1'), ...failVerify('t1'), ...rebuild('t1'), ...failVerify('t1')]);
    expect(task(third, 't1')).toMatchObject({ state: 'escalated', reworkLoops: 2 });

    // A human grants one more loop.
    const granted = applyEvent(third, ev({ type: 'task_retry_granted', taskId: 't1', grantedBy: 'sam', extraLoops: 1 }));
    expect(task(granted, 't1').state).toBe('rework');
  });

  it('sends a ready task that conflicts with its base back to be built on it, as a rework loop', () => {
    const conflicted = ev({ type: 'task_merge_conflicted', taskId: 't1', base: 'main', reason: 'conflicts with main' });
    const approved = [...planned(1), ...toReady('t1'), gate('change_approval', 't1')];
    const once = build([...approved, conflicted]);
    expect(task(once, 't1')).toMatchObject({ state: 'rework', reworkLoops: 1, rebuildOnBase: true, changeApproved: false, lastReason: 'conflicts with main' });
    expect(once.state).toBe('in_progress');

    // The rebuild clears the flag; a second conflict past the limit goes to a person.
    const rebuilt = build([...approved, conflicted, ...rebuild('t1'), ev({ type: 'task_verified', taskId: 't1', verdict: 'pass', reason: 'ok' })]);
    expect(task(rebuilt, 't1').state).toBe('ready');
    expect(task(rebuilt, 't1')).not.toHaveProperty('rebuildOnBase');
    const again = applyEvent(rebuilt, ev({ type: 'task_merge_conflicted', taskId: 't1', base: 'main', reason: 'conflicts again' }));
    expect(task(again, 't1')).toMatchObject({ state: 'escalated', reworkLoops: 1 });
    expect(task(again, 't1').rebuildOnBase).toBeUndefined();

    expectIllegal(build(planned()), ev({ type: 'task_merge_conflicted', taskId: 't1', base: 'main', reason: 'x' }), /task_merge_conflicted/);
  });

  it('escalates at once when the reviewer says so', () => {
    const wi = build([
      ...planned(),
      ev({ type: 'task_started', taskId: 't1', branch: 'b' }),
      ev({ type: 'task_built', taskId: 't1' }),
      ev({ type: 'task_verified', taskId: 't1', verdict: 'escalate', reason: 'touches auth' }),
    ]);
    expect(task(wi, 't1').state).toBe('escalated');
  });

  it('sends a rejected change back to rework without using up loops', () => {
    const wi = build([...planned(0), ...toReady('t1'), gate('change_approval', 't1', 'rejected', 'wrong file format')]);
    expect(task(wi, 't1')).toMatchObject({ state: 'rework', gateReworks: 1, reworkLoops: 0, lastReason: 'wrong file format' });
    expect(wi.state).toBe('in_progress');
  });

  it('needs a fresh approval after rework', () => {
    const wi = build([
      ...planned(),
      ...toReady('t1'),
      gate('change_approval', 't1', 'rejected', 'rename the column'),
      ev({ type: 'task_rework_started', taskId: 't1' }),
      ev({ type: 'task_built', taskId: 't1' }),
      ev({ type: 'task_verified', taskId: 't1', verdict: 'pass', reason: 'ok' }),
    ]);
    expect(task(wi, 't1').changeApproved).toBe(false);
    expectIllegal(wi, ev({ type: 'task_merged', taskId: 't1', sha: 'x' }), /change gate/);
  });

  it('returns to specifying when the spec is rejected, and needs a newer version', () => {
    const wi = build([...planned().slice(0, 3), gate('spec_approval', 'spec_1', 'rejected', 'scope too wide')]);
    expect(wi.state).toBe('specifying');
    expectIllegal(wi, ev({ type: 'spec_drafted', specId: 'spec_1', version: 1 }), /version must increase/);
    expect(applyEvent(wi, ev({ type: 'spec_drafted', specId: 'spec_1', version: 2 })).spec?.version).toBe(2);
  });

  it('discards a rejected plan', () => {
    const events = planned();
    events[events.length - 1] = gate('plan_check', 'wi_1', 'rejected', 'tasks too large');
    const wi = build(events);
    expect(wi.state).toBe('planning');
    expect(wi.tasks).toEqual([]);
    expect(wi.proposedTasks).toEqual([]);
  });
});

describe("a work item's own branch", () => {
  const branched = ev({ type: 'work_item_branched', branch: 'factory/wi-1', repos: ['proj_1'] });
  const bothMerged = (): WorkItemEvent[] => [
    ...planned(),
    branched,
    ...toReady('t1'),
    gate('change_approval', 't1'),
    ev({ type: 'task_merged', taskId: 't1', sha: 'abc' }),
    ...toReady('t2'),
    gate('change_approval', 't2'),
    ev({ type: 'task_merged', taskId: 't2', sha: 'def' }),
  ];
  const featureCheck = ev({
    type: 'feature_check_started',
    tasks: [{ taskId: 'f1', title: 'The whole feature in proj_1', description: 'All of it.', branch: 'factory/wi-1', pr: { id: 'pr-f1', url: 'https://scm.example/pr/f1' }, dependsOn: [] }],
  });

  it('is made only before any task starts', () => {
    expect(build([...planned(), branched]).featureBranch).toEqual({ name: 'factory/wi-1', repos: ['proj_1'] });
    expectIllegal(build([...planned(), ...toReady('t1')]), branched, /before any task starts/);
  });

  it('is not done when every task has merged, but once the whole feature has', () => {
    let wi = build(bothMerged());
    expect(wi.state).toBe('in_progress');
    wi = build([...bothMerged(), featureCheck]);
    expect(task(wi, 'f1')).toMatchObject({ state: 'verifying', feature: true, branch: 'factory/wi-1' });
    wi = build([...bothMerged(), featureCheck, ev({ type: 'task_verified', taskId: 'f1', verdict: 'pass', reason: 'ok' })]);
    expect(wi.state).toBe('awaiting_change_approval');
    wi = build([...bothMerged(), featureCheck, ev({ type: 'task_verified', taskId: 'f1', verdict: 'pass', reason: 'ok' }), gate('change_approval', 'f1'), ev({ type: 'task_merged', taskId: 'f1', sha: 'fff' })]);
    expect(wi.state).toBe('merged');
  });

  it('starts the feature check only once, after every task has merged', () => {
    expectIllegal(build([...planned(), branched, ...toReady('t1')]), featureCheck, /tasks still open/);
    expectIllegal(build([...bothMerged(), featureCheck]), featureCheck, /already started/);
    expectIllegal(build([...planned(), ...toReady('t1'), gate('change_approval', 't1'), ev({ type: 'task_merged', taskId: 't1', sha: 'abc' })]), featureCheck, /own branch/);
  });
});

describe('budgets', () => {
  it('stops a task and resumes it where it was when extended', () => {
    const wi = build([
      ...planned(),
      ev({ type: 'task_started', taskId: 't1', branch: 'b' }),
      ev({ type: 'task_built', taskId: 't1' }),
      ev({ type: 'task_budget_exceeded', taskId: 't1', spentUsd: 5.02 }),
    ]);
    expect(task(wi, 't1')).toMatchObject({ state: 'budget_exceeded', resumeState: 'verifying' });
    expectIllegal(wi, ev({ type: 'task_built', taskId: 't1' }));
    const resumed = applyEvent(wi, ev({ type: 'task_budget_extended', taskId: 't1', extendedBy: 'sam', newLimitUsd: 10 }));
    expect(task(resumed, 't1').state).toBe('verifying');
  });
});

describe('cancellation', () => {
  it('cancels every open task with the work item', () => {
    const wi = build([
      ...planned(),
      ...toReady('t1'),
      gate('change_approval', 't1'),
      ev({ type: 'task_merged', taskId: 't1', sha: 'abc' }),
      ev({ type: 'work_item_cancelled', reason: 'superseded' }),
    ]);
    expect(wi.tasks.map((t) => t.state)).toEqual(['merged', 'cancelled']);
  });
});

describe('event codec', () => {
  it('round-trips through the store format and replays to the same state', () => {
    const events = [...planned(), ...toReady('t1')];
    const stored: StoredEvent[] = events.map((e, i) => ({ ...toNewEvent(e), streamId: 'wi_1', seq: i + 1, position: i + 1 }));
    expect(stored[0]!.payload).not.toHaveProperty('type');
    expect(replay(stored.map(fromStoredEvent))).toEqual(replay(events));
  });

  it('refuses unknown event types', () => {
    const bad: StoredEvent = { type: 'task_teleported', payload: {}, at: at(), streamId: 'wi_1', seq: 1, position: 1 };
    expect(() => fromStoredEvent(bad)).toThrow(/unknown event type/);
  });
});

describe('M3: questions, repos, acceptance tests, interruptions', () => {
  it('asks one round of questions, blocks, and redrafts after the answer', () => {
    let wi = replay([received(), ev({ type: 'specifying_started' }), ev({ type: 'spec_questions_asked', questions: ['CSV or JSON?'] })])!;
    expect(wi).toMatchObject({ state: 'specifying', specQuestions: ['CSV or JSON?'] });
    wi = applyEvent(wi, ev({ type: 'work_item_blocked', reason: 'waiting for answers' }));
    expect(() => applyEvent(wi, ev({ type: 'spec_drafted', specId: 'spec_1', version: 1 }))).toThrow(IllegalTransitionError);
    wi = applyEvent(wi, ev({ type: 'work_item_unblocked' }));
    expect(() => applyEvent(wi, ev({ type: 'spec_questions_asked', questions: ['Again?'] }))).toThrow(/already asked/);
    expect(applyEvent(wi, ev({ type: 'spec_drafted', specId: 'spec_1', version: 1 })).state).toBe('awaiting_spec_approval');
  });

  it('keeps the base branch and each task repo', () => {
    const events = planned();
    (events[0] as Extract<WorkItemEvent, { type: 'work_item_received' }>).baseBranch = 'release/2';
    (events[4] as Extract<WorkItemEvent, { type: 'tasks_planned' }>).tasks[1]!.repo = 'client';
    const wi = replay(events)!;
    expect(wi.baseBranch).toBe('release/2');
    expect(wi.tasks.map((t) => t.repo)).toEqual([undefined, 'client']);
  });

  it('records acceptance tests once, while verifying', () => {
    const tests = ev({ type: 'task_acceptance_tests_written', taskId: 't1', runId: 'run_1', files: ['test/a.test.ts'], patch: 'diff' });
    const verifying = replay([...planned(), ev({ type: 'task_started', taskId: 't1', branch: 'b' }), ev({ type: 'task_built', taskId: 't1' })])!;
    const wi = applyEvent(verifying, tests);
    expect(wi.tasks[0]!.acceptanceTests).toEqual({ runId: 'run_1', files: ['test/a.test.ts'], patch: 'diff' });
    expect(() => applyEvent(wi, tests)).toThrow(/already has acceptance tests/);
  });

  it('sends an interrupted build back to build again, without using a rework loop', () => {
    const wi = replay([...planned(), ev({ type: 'task_started', taskId: 't1', branch: 'b' }), ev({ type: 'task_interrupted', taskId: 't1', reason: 'factory stopped' })])!;
    expect(wi.tasks[0]).toMatchObject({ state: 'rework', reworkLoops: 0, lastReason: 'factory stopped' });
    expect(applyEvent(wi, ev({ type: 'task_rework_started', taskId: 't1' })).tasks[0]!.state).toBe('building');
  });
});

describe('breakdown', () => {
  const asBreakdown = () => ({ ...received(), kind: 'breakdown' as const }) as WorkItemEvent;
  const item = (title: string, dependsOn: number[] = []) => ({ title, body: `${title}.`, dependsOn, size: 'small' as const });
  const drafted = (version: number, items = [item('Skeleton'), item('Sign-in', [1])]) => ev({ type: 'breakdown_drafted', version, summary: 'The app today.', items });
  const submitted = (n: number) => ev({ type: 'breakdown_item_submitted', n, item: { id: `issue-${50 + n}`, url: `https://tracker.example/issues/${50 + n}` }, by: 'sam' });

  it('drafts, is sent back for a new version, is approved, and records each submitted request once', () => {
    const wi = replay([asBreakdown(), ev({ type: 'specifying_started' }), drafted(1), gate('spec_approval', 'wi_1', 'rejected'), drafted(2), gate('spec_approval', 'wi_1'), submitted(2)])!;
    expect(wi).toMatchObject({ kind: 'breakdown', state: 'broken_down', breakdown: { version: 2, approved: true } });
    expect(wi.breakdown!.items.map((i) => [i.n, i.dependsOn, i.submitted?.item.id])).toEqual([[1, [], undefined], [2, [1], 'issue-52']]);
    expect(() => applyEvent(wi, submitted(2))).toThrow('item 2 was submitted already');
    expect(() => applyEvent(wi, submitted(3))).toThrow('the breakdown has no item 3');
  });

  it('refuses a breakdown for a request to build, an item after one that comes later, and a submission before approval', () => {
    expect(() => replay([received(), ev({ type: 'specifying_started' }), drafted(1)])).toThrow('only a breakdown request is broken down');
    expect(() => replay([asBreakdown(), ev({ type: 'specifying_started' }), drafted(1, [item('Sign-in', [2]), item('Skeleton')])])).toThrow('item 1 can only come after items before it, not 2');
    expect(() => replay([asBreakdown(), ev({ type: 'specifying_started' }), drafted(1), submitted(1)])).toThrow(IllegalTransitionError);
    expect(() => replay([asBreakdown(), ev({ type: 'specifying_started' }), drafted(1), gate('spec_approval', 'spec_1')])).toThrow('gate is for spec_1, not work item wi_1');
  });
});
