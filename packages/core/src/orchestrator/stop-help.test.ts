import { describe, expect, it } from 'vitest';
import type { Evidence } from '../domain/types.ts';
import { explainStop, failingTests, failureHighlights, stopHelpMarkdown } from './stop-help.ts';
import { reviewInput } from './orchestrator.ts';
import { testReviewInput } from './issue-flow.ts';

const TASK = 'task_1';
const ALPHA_FAIL = [
  '\u001b[32m✓\u001b[39m tests/env.test.ts (2 tests) 135ms',
  ' Test Files  1 failed | 58 passed (59)',
  '2026-12-01 20:25:58.394 UTC [1535] LOG:  received fast shutdown request',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '^[[41m^[[1m FAIL ^[[22m^[[49m tests/yp.acceptance.test.ts > GET /api/yp/businesses > filters alpha ranges case-insensitively',
  "AssertionError: expected [ 'Bravo', 'Charlie', 'alpha' ] to deeply equal [ 'alpha', 'Bravo', 'Charlie' ]",
].join('\n');

function evidence(checks: Array<[string, 'passed' | 'failed', string?]>, review?: { verdict: 'pass' | 'rework' | 'escalate'; reasons: string[] }): Evidence {
  return {
    runId: 'run_x',
    sha: 'abc',
    checks: checks.map(([name, outcome, outputTail]) => ({ name, command: `npm run ${name}`, outcome, durationMs: 1, ...(outputTail ? { outputTail } : {}) })),
    ci: { state: 'not_configured' },
    ...(review ? { review: { ...review, risk: 'low', model: 'm' } } : {}),
    verdict: 'rework',
    reason: 'r',
    costUsd: 0,
    verifiedAt: '2026-12-01T00:00:00Z',
  } as Evidence;
}
const recorded = (e: Evidence) => ({ type: 'task_evidence_recorded', payload: { taskId: TASK, evidence: e } });
const task = { id: TASK, state: 'escalated' as const, reworkLoops: 3, lastReason: 'check failed: acceptance' };

describe('explainStop', () => {
  it('says when the reviewer and the acceptance tests pull opposite ways', () => {
    const reviewer = { verdict: 'rework' as const, reasons: ['Use ORDER BY b.name, b.id: criterion 5 says name ascending.'] };
    const pass = evidence([['test', 'passed'], ['acceptance', 'passed']], reviewer);
    const fail = evidence([['test', 'passed'], ['acceptance', 'failed', ALPHA_FAIL]]);
    const help = explainStop(task, [recorded(pass), recorded(fail), recorded(pass), recorded(fail)])!;
    expect(help.title).toBe('The reviewer and the acceptance tests disagree');
    expect(help.why.join('\n')).toContain('On attempt 3 every check passed');
    expect(help.why.join('\n')).toContain('ORDER BY b.name, b.id');
    expect(help.why.join('\n')).toContain('"GET /api/yp/businesses › filters alpha ranges case-insensitively"');
    expect(help.tryThis.join(' ')).toMatch(/Decide which is right/);
    expect(stopHelpMarkdown(help)).toContain('**What you can try**');
  });

  it('points a person at the tester when the builder says the acceptance tests are wrong', () => {
    const fail = evidence([['acceptance', 'failed', ' FAIL  tests/reply.acceptance.test.ts > POST reply > answers 404 for entity_state 0']]);
    const events = [
      recorded(fail),
      { type: 'task_tests_disputed', payload: { taskId: TASK, verdict: 'revised', dispute: 'tests wrong', reasons: ['fixed auth'] } },
      recorded(fail),
      { type: 'task_declined', payload: { taskId: TASK, reason: 'The second insert breaks the unique key.' } },
      { type: 'task_retry_granted', payload: { taskId: TASK, note: 'fix it', byPerson: true } },
      { type: 'task_declined', payload: { taskId: TASK, reason: 'The tester needs to fix its file.' } },
    ];
    const help = explainStop(task, events)!;
    expect(help.title).toBe('The builder says the acceptance tests are wrong, and changed no code');
    expect(help.why.join(' ')).toContain('"POST reply › answers 404 for entity_state 0"');
    expect(help.why.join(' ')).toContain('The tester needs to fix its file.');
    expect(help.tryThis.join(' ')).toContain('The tester reads your note');
  });

  it('explains a project check that failed, and the environment as a cause', () => {
    const help = explainStop(task, [recorded(evidence([['test', 'failed', 'Error: connect ECONNREFUSED 127.0.0.1:5432']])), recorded(evidence([['test', 'failed', 'Error: connect ECONNREFUSED 127.0.0.1:5432']]))])!;
    expect(help.title).toBe("The project's own tests failed on 2 attempts");
    expect(help.output).toContain('Error: connect ECONNREFUSED 127.0.0.1:5432');
    expect(help.tryThis.join(' ')).toContain('.factory/factory.yaml');
  });

  it('explains a reviewer that kept sending it back', () => {
    const help = explainStop(task, [recorded(evidence([['test', 'passed']], { verdict: 'rework', reasons: ['Missing a test for the 429.'] }))])!;
    expect(help.title).toBe('The reviewer sent it back 1 time');
    expect(help.why).toContain('- Missing a test for the 429.');
  });

  it('says a usage limit is not a problem with the work', () => {
    const reason = "paused: the agent hit a usage or credit limit (You've hit your 5-hour limit · resets 7pm (UTC)). Retry once it resets.";
    const help = explainStop({ ...task, lastReason: reason }, [{ type: 'task_declined', payload: { taskId: TASK, reason } }])!;
    expect(help.title).toBe('The agent hit its usage limit');
    expect(help.why[0]).toContain('it resets 7pm (UTC)');
    expect(help.tryThis[0]).toMatch(/^Wait until the limit resets/);
  });

  it('has nothing to say about a task that is not waiting on a person', () => {
    expect(explainStop({ ...task, state: 'ready' }, [])).toBeUndefined();
  });
});

describe('failure output', () => {
  it('keeps the failing test and the assertion, and drops colours and noise', () => {
    expect(failingTests(ALPHA_FAIL)).toEqual(['GET /api/yp/businesses › filters alpha ranges case-insensitively']);
    const lines = failureHighlights(ALPHA_FAIL);
    expect(lines[0]).toMatch(/^FAIL {2}tests\/yp/);
    expect(lines.some((l) => l.startsWith('AssertionError'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/LOG:|\u001b|\^\[\[/);
  });
});

describe('what agents are told', () => {
  it('shows the reviewer the acceptance tests and asks it not to break them', () => {
    const text = reviewInput({ title: 'T' }, [{ name: 'acceptance', command: 'npm test', outcome: 'passed', durationMs: 1 }], undefined, { files: ['tests/a.acceptance.test.ts'], patch: '+it("sorts", …)' });
    expect(text).toContain('## The acceptance tests');
    expect(text).toContain('they pass');
    expect(text).toContain('+it("sorts", …)');
    expect(text).toContain('Do not ask for a change that would make one of them fail');
  });

  it("gives the tester a person's notes when it reviews its tests", () => {
    const spec = { title: 'S', problem: 'p', acceptanceCriteria: ['c'], outOfScope: [] } as never;
    const text = testReviewInput(spec, { title: 'T', personNotes: [{ by: 'ana', note: 'Tester: give the second ad another title.' }] }, { files: ['t.ts'] }, 'fail', 'tests wrong');
    expect(text).toContain('# What a person decided');
    expect(text).toContain('ana: Tester: give the second ad another title.');
  });
});
