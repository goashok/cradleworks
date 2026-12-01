// When a task stops for a person: what went wrong, in plain words, and what the person can try.
// Read from the task's own history (its events), so the issue, the local console and a hosted
// console all say the same thing.

import type { CheckResult, Evidence, Task } from '../domain/types.ts';

export interface StopHelp {
  /** One line: what stopped it. */
  title: string;
  /** A few sentences on why, quoting what the factory saw. */
  why: string[];
  /** The lines of a check's output that show what failed. */
  output?: string[];
  /** Things the person can do, the likeliest first. */
  tryThis: string[];
  /** A retry note that fits the case, to start from. */
  example?: string;
}

interface EventLike {
  type: string;
  payload?: unknown;
}

type Step =
  | { kind: 'verified'; evidence: Evidence }
  | { kind: 'declined'; reason: string }
  | { kind: 'disputed'; verdict: 'revised' | 'upheld'; dispute: string; reasons: string[] }
  | { kind: 'retry'; note?: string; byPerson?: boolean };

const CHECK_WORDS: Record<string, string> = {
  acceptance: 'the acceptance tests (tests a tester agent wrote from the spec, without seeing the code)',
  test: "the project's own tests",
  build: 'the build',
  typecheck: 'the type check',
  lint: 'the lint check',
};

function checkWords(name: string): string {
  return CHECK_WORDS[name] ?? `the \`${name}\` check`;
}

/** The task's history since its last retry, oldest first. */
function stepsOf(taskId: string, events: readonly EventLike[]): { steps: Step[]; all: Step[] } {
  const all: Step[] = [];
  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (p.taskId !== taskId) continue;
    if (e.type === 'task_evidence_recorded' && p.evidence) all.push({ kind: 'verified', evidence: p.evidence as Evidence });
    else if (e.type === 'task_declined') all.push({ kind: 'declined', reason: String(p.reason ?? '') });
    else if (e.type === 'task_tests_disputed') all.push({ kind: 'disputed', verdict: p.verdict === 'revised' ? 'revised' : 'upheld', dispute: String(p.dispute ?? ''), reasons: Array.isArray(p.reasons) ? p.reasons.map(String) : [] });
    else if (e.type === 'task_retry_granted') all.push({ kind: 'retry', ...(typeof p.note === 'string' ? { note: p.note } : {}), ...(p.byPerson ? { byPerson: true } : {}) });
  }
  const lastRetry = all.map((s) => s.kind).lastIndexOf('retry');
  return { steps: all.slice(lastRetry + 1), all };
}

/** Terminal colours, both as escape codes and as the `^[[…m` some logs keep. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\^\[\[[0-9;]*m/g, '');
}

const NOISE = /^\s*$|\bLOG:\s|checkpoint|database system|^\s*(Test Files|Tests|Start at|Duration|Isolate)\b|workers spawned|isolate: false|^[\s⎯─-]+(\[\d+\/\d+\])?[\s⎯─-]*$/;
const BARE_DIFF = /^\s*[-+]\s*(Expected|Received)\s*$/;
const SIGNAL = /\bFAIL\b|✗|×|●|AssertionError|\bError\b|error TS\d+|\bexpected\b|^\s*[-+]\s|ERR!|Cannot find|not found|ECONNREFUSED|timed out/i;

/** The lines of a check's output that say what failed: failing test names and assertions. */
export function failureHighlights(output: string | undefined, max = 10): string[] {
  if (!output) return [];
  const lines = plain(output)
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => !NOISE.test(l));
  const picked: string[] = [];
  for (const l of lines) {
    if (!SIGNAL.test(l) || BARE_DIFF.test(l)) continue;
    const short = l.trim().length > 220 ? `${l.trim().slice(0, 217)}…` : l.trim();
    if (!picked.includes(short)) picked.push(short);
    if (picked.length >= max) break;
  }
  if (picked.length) return picked;
  return lines.slice(-Math.min(max, 6)).map((l) => l.trim());
}

/** The names of failing tests in a check's output (as common test runners print them). */
export function failingTests(output: string | undefined): string[] {
  if (!output) return [];
  const names = new Set<string>();
  for (const raw of plain(output).split('\n')) {
    const l = raw.trim();
    const m = /^(?:FAIL|×|✗|●)\s+(.+?)(?:\s+\d+ms)?$/.exec(l);
    if (m && /[>›]/.test(m[1]!)) names.add(m[1]!.split(/\s+[>›]\s+/).slice(1).join(' › ') || m[1]!);
  }
  return [...names].slice(0, 5);
}

function failed(evidence: Evidence): CheckResult[] {
  return evidence.checks.filter((c) => c.outcome === 'failed' || c.outcome === 'timed_out');
}

function quote(text: string, max = 400): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : t;
}

function list(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const TESTER_NOTE =
  'If the test is what is wrong, say so in the note and what it should check instead, addressed to the tester (for example "Tester: …"). The tester reads your note, reviews its tests again and fixes them; the builder cannot change the acceptance tests.';
const BUILDER_NOTE = 'If the code is what is wrong, say in the note what it should do instead. The builder follows your note, and the reviewer will not send it back for following it.';

/**
 * Why a task stopped for a person and what they can try, or undefined when it isn't waiting on a
 * decision (or nothing in its history explains it).
 */
export function explainStop(task: Pick<Task, 'id' | 'state' | 'lastReason' | 'reworkLoops' | 'feature'>, events: readonly EventLike[]): StopHelp | undefined {
  if (task.state !== 'escalated') return undefined;
  const { steps, all } = stepsOf(task.id, events);
  const last = steps[steps.length - 1];
  // Checks from before a retry still say what the code does now, when the retry changed nothing.
  const verified = all.filter((s): s is Extract<Step, { kind: 'verified' }> => s.kind === 'verified').map((s) => s.evidence);
  const lastEvidence = verified[verified.length - 1];
  const attempts = verified.length;
  const testerReviewed = all.some((s) => s.kind === 'disputed');

  // 1. The builder said the acceptance tests were wrong and the tester kept them.
  if (last?.kind === 'disputed' && last.verdict === 'upheld') {
    return {
      title: 'The builder and the tester disagree about the acceptance tests',
      why: [
        'The acceptance tests failed. The builder changed no code because it says the tests are wrong, and the tester reviewed its tests and kept them.',
        `Builder: ${quote(last.dispute)}`,
        `Tester: ${quote(last.reasons.join(' '))}`,
      ],
      tryThis: ['Read both and decide who is right, then retry with a note saying so.', TESTER_NOTE, BUILDER_NOTE],
      example: 'Tester: the builder is right. Change the test "…" so it expects …; leave the code as it is.',
    };
  }

  // 2a. The agent ran out of its usage or credit allowance: nothing is wrong with the work.
  const limit = [last?.kind === 'declined' ? last.reason : '', task.lastReason ?? ''].find((r) => /usage or credit limit|usage limit|credit balance|rate limit/i.test(r));
  if (limit) {
    const resets = /\bresets ([^.()]*(?:\([^)]*\))?)/i.exec(limit)?.[1];
    return {
      title: 'The agent hit its usage limit',
      why: [`The AI account the factory uses ran out of its allowance${resets ? ` (it resets ${resets.trim()})` : ''}, so the agent stopped part-way. Nothing is wrong with the work itself.`, `Factory: ${quote(limit)}`],
      tryThis: ['Wait until the limit resets, then retry. No note is needed: it carries on with the same task.', "If this happens often, raise the account's plan or limits, or run fewer requests at once."],
    };
  }

  // 2. The builder changed nothing and said why.
  if (last?.kind === 'declined') {
    const acceptanceFailed = lastEvidence ? failed(lastEvidence).some((c) => c.name === 'acceptance') : false;
    if (acceptanceFailed) {
      const names = failingTests(lastEvidence?.checks.find((c) => c.name === 'acceptance')?.outputTail);
      return {
        title: 'The builder says the acceptance tests are wrong, and changed no code',
        why: [
          `The acceptance tests failed${names.length ? ` (${list(names.map((n) => `"${n}"`))})` : ''}. The builder thinks the mistake is in the tests, not the code, so it made no change.`,
          ...(testerReviewed ? ['The tester has already reviewed its tests once on its own, so it needs your note to look again.'] : []),
          `Builder: ${quote(last.reason, 700)}`,
        ],
        tryThis: ["Read the builder's reason. If you agree, retry with a note telling the tester what to fix.", TESTER_NOTE, BUILDER_NOTE],
        example: 'Tester: the builder is right. In "…", …. Builder: change no code.',
      };
    }
    return {
      title: 'The builder stopped without changing anything',
      why: ['The builder finished without a change and explained why. It does this when the task looks wrong, impossible, or already done.', `Builder: ${quote(last.reason, 700)}`],
      tryThis: ['If its reason is right and nothing needs to change, cancel the request or the task.', 'If it misunderstood, retry with a note that says what to do, as plainly as you can.'],
    };
  }

  if (!lastEvidence) {
    return task.lastReason ? { title: 'The factory stopped and needs a person', why: [quote(task.lastReason, 700)], tryThis: ['Retry with a note saying what to do differently, or cancel the task.'] } : undefined;
  }

  const lastFailed = failed(lastEvidence);

  // 3. The reviewer asked for a change, the builder made it, and a check that had passed failed:
  // the reviewer and the tests want different things.
  if (lastFailed.length && verified.length >= 2) {
    for (let i = verified.length - 2; i >= 0; i--) {
      const before = verified[i]!;
      const broke = lastFailed.filter((c) => before.checks.some((b) => b.name === c.name && b.outcome === 'passed'));
      if (!failed(before).length && before.review?.verdict === 'rework' && broke.length) {
        const check = broke[0]!;
        const names = failingTests(check.outputTail);
        const asked = quote(before.review.reasons.join(' '), 500);
        return {
          title: `The reviewer and ${check.name === 'acceptance' ? 'the acceptance tests' : checkWords(check.name)} disagree`,
          why: [
            `On attempt ${i + 1} every check passed, but the reviewer sent it back: "${asked}"`,
            `The builder did what the reviewer asked, and then ${checkWords(check.name)} failed${names.length ? `: ${list(names.map((n) => `"${n}"`))}` : ''}. The two want different things, so the work goes back and forth.`,
          ],
          output: failureHighlights(check.outputTail, 4),
          tryThis: [
            `Decide which is right, and say so in a retry note. The builder and the reviewer both read it${check.name === 'acceptance' ? ', and so does the tester' : ''}.`,
            `To keep the code as it was on attempt ${i + 1} (the tests' side): say what to keep, and tell the reviewer not to ask for that change again.`,
            check.name === 'acceptance' ? `To go with the reviewer: say so, and tell the tester how the test should change.` : `To go with the reviewer: say so, and say how the tests should change.`,
          ],
          example: `Keep … as it was on attempt ${i + 1}, because …. Reviewer: this is my decision, do not ask for that change again.`,
        };
      }
    }
  }

  // 4. A check failed on the last attempt.
  if (lastFailed.length) {
    const check = lastFailed[0]!;
    const names = failingTests(check.outputTail);
    const highlights = failureHighlights(check.outputTail, 6);
    const isAcceptance = check.name === 'acceptance';
    const times = verified.filter((e) => failed(e).some((c) => c.name === check.name)).length;
    return {
      title: `${checkWords(check.name).replace(/^the /, 'The ').replace(/ \(.*\)$/, '')} ${check.outcome === 'timed_out' ? 'timed out' : 'failed'}${times > 1 ? ` on ${times} attempts` : ''}`,
      why: [
        `${checkWords(check.name).replace(/^t/, 'T')} ${check.outcome === 'timed_out' ? 'ran out of time' : 'failed'} after ${attempts} attempt${attempts === 1 ? '' : 's'}${names.length ? `. Failing: ${list(names.map((n) => `"${n}"`))}` : ''}.`,
        ...(lastFailed.length > 1 ? [`Also failed: ${list(lastFailed.slice(1).map((c) => checkWords(c.name)))}.`] : []),
      ],
      ...(highlights.length ? { output: highlights } : {}),
      tryThis: isAcceptance
        ? ['Compare what the test expects with the spec.', BUILDER_NOTE, TESTER_NOTE]
        : [
            BUILDER_NOTE,
            'If it fails for a reason the code cannot fix, such as something missing from the factory\'s environment (a database, a service, a tool, network access), change the project\'s setup: `.factory/factory.yaml` or `.factory/image/`. Then retry.',
            ...(check.outcome === 'timed_out' ? ['If the command is just slow, make it faster or give it more time in `.factory/factory.yaml`.'] : []),
          ],
      ...(isAcceptance ? { example: 'Builder: … Or, if the test is wrong — Tester: the test "…" should expect …' } : {}),
    };
  }

  // 5. Every check passed and the reviewer kept sending it back.
  const review = lastEvidence.review;
  if (review && review.verdict !== 'pass') {
    const escalated = review.verdict === 'escalate';
    return {
      title: escalated ? 'The reviewer asked a person to decide' : `The reviewer sent it back ${attempts} time${attempts === 1 ? '' : 's'}`,
      why: [escalated ? 'Every check passed, but the reviewer thinks a person must decide:' : 'Every check passed, but the reviewer still found problems after the last attempt:', ...review.reasons.slice(0, 4).map((r) => `- ${quote(r, 300)}`)],
      tryThis: [
        "If the reviewer is right, retry with a note that says how to fix it; the builder follows it.",
        'If the reviewer is wrong, or asks for more than the task needs, retry with a note saying so. The reviewer reads your note and will not send the change back for following it.',
      ],
      example: escalated ? 'Go ahead with …; this is my decision.' : 'Reviewer: … is intended, do not send it back for it.',
    };
  }

  return {
    title: 'The factory stopped and needs a person',
    why: [quote(lastEvidence.reason || task.lastReason || 'It gave no reason.', 700)],
    tryThis: ['Retry with a note saying what to do differently, or cancel the task.'],
  };
}

/** The same help as Markdown, for an issue comment. */
export function stopHelpMarkdown(help: StopHelp): string {
  const why = help.why.join('\n\n');
  const output = help.output?.length ? ['', '```text', ...help.output, '```'] : [];
  return [`**${help.title}**`, '', why, ...output, '', '**What you can try**', '', ...help.tryThis.map((t) => `- ${t}`), ...(help.example ? ['', `For example: \`/retry ${help.example}\``] : [])].join('\n');
}
