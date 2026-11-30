// A breakdown's pure parts: the breakdown agent's prompt and input, reading its answer, the
// rules a breakdown keeps, the comments on the issue, the body of each submitted item, and the
// `/submit <n>` commands people write back. The orchestrator wires them to the agent, the
// tracker and the event log.

import type { TrackerComment, TrackerItem } from '@cradleworks/interfaces';
import type { Breakdown, BreakdownItem, TaskSize } from '../domain/types.ts';
import { reposSection } from './issue-flow.ts';
import { extractJson } from './verify.ts';

/** The label that asks for a breakdown instead of a build, next to the factory's own label. */
export const BREAKDOWN_LABEL = 'factory-breakdown';
export const MAX_BREAKDOWN_ITEMS = 20;

export interface BreakdownDraft {
  summary: string;
  items: Array<{ title: string; body: string; dependsOn: number[]; size: TaskSize }>;
}

export function breakdownPrompt(contextFiles: string[]): string {
  return [
    'You are the breakdown agent in a software factory. Someone filed a request too large for one change: a rewrite, a migration, a feature that spans the whole app. You split it into smaller requests, each of which the factory will later take through its own spec, plan and pull requests.',
    'You work in a read-only checkout of the project. Read as much of the code as you need to understand what exists today; do not change files. You write no code and no specs.',
    '',
    'Project rule files (read them):',
    ...(contextFiles.length ? contextFiles.map((f) => `- ${f}`) : ['- (none)']),
    '',
    'Good requests:',
    '- each delivers one thing a person can check when it merges, and leaves the project working: build and tests pass',
    '- each is the size of one feature: a spec of a handful to a dozen acceptance criteria, and at most a few pull requests. Split anything bigger',
    '- are in the order they should be done: each comes after the ones it builds on, and names them in "depends_on" by number. Groundwork (a new project skeleton, sign-in that other pages need) comes first',
    '- name the existing code each one changes or replaces (files, routes, models), so the spec agent reads it, and say what must behave as it does today',
    '- together cover everything the request asks for, and nothing it does not; the last one removes what the request replaces, if it replaces something',
    '- leave choices the requester has not made (which database, which provider) to the first request they matter to, saying the choice is open',
    '',
    `Propose at most ${MAX_BREAKDOWN_ITEMS} requests. Write each body as the requester would write the issue: a short title, then what it should do and why, in plain words.`,
    '',
    'End your final message with exactly one JSON object and nothing after it:',
    '{"summary": "what the project is today and how the requests fit together, in a short paragraph", "requests": [{"title": "…", "body": "…", "size": "small" | "medium" | "large", "depends_on": [1]}]}',
    'Number the requests from 1 in the order given; "depends_on" may only name earlier ones.',
  ].join('\n');
}

export function breakdownInput(item: TrackerItem, context: { previous?: Breakdown; rejection?: string; repos?: { main: string; related: string[] } }): string {
  const lines = [`# Request to break down: ${item.title}`, '', `Filed by @${item.onBehalfOf ?? item.author.handle ?? item.author.name}.`, '', item.body.trim() || '_(no description)_'];
  if (context.repos) lines.push(...reposSection(context.repos));
  const people = item.comments.filter((c) => !c.byFactory);
  if (people.length) {
    lines.push('', '## Discussion on the issue');
    for (const c of people) lines.push('', `**@${c.author.handle ?? c.author.name}:**`, c.body.trim());
  }
  if (context.previous) lines.push('', `## Your previous breakdown (version ${context.previous.version})`, breakdownMarkdown(context.previous));
  if (context.rejection) lines.push('', '## Why the previous breakdown was sent back', context.rejection, '', 'Write a new version that addresses this.');
  return lines.join('\n');
}

const SIZES = new Set(['small', 'medium', 'large']);

/** The agent's answer, or undefined when it has no readable breakdown. */
export function parseBreakdown(text: string | undefined): BreakdownDraft | undefined {
  return extractJson<BreakdownDraft>(text, (v) => {
    if (!Array.isArray(v.requests)) return undefined;
    const items = v.requests
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
      .map((r) => ({
        title: typeof r.title === 'string' ? r.title.trim() : '',
        body: typeof r.body === 'string' ? r.body.trim() : '',
        size: (typeof r.size === 'string' && SIZES.has(r.size) ? r.size : 'medium') as TaskSize,
        dependsOn: Array.isArray(r.depends_on) ? r.depends_on.filter((d): d is number => typeof d === 'number') : [],
      }));
    return { summary: typeof v.summary === 'string' ? v.summary.trim() : '', items };
  });
}

/** What breaks the rules, for the agent to fix; empty when the breakdown is good to show. */
export function checkBreakdown(draft: BreakdownDraft): string[] {
  const problems: string[] = [];
  if (draft.items.length === 0) problems.push('the breakdown has no requests');
  if (draft.items.length > MAX_BREAKDOWN_ITEMS) problems.push(`the breakdown has ${draft.items.length} requests; at most ${MAX_BREAKDOWN_ITEMS}`);
  if (!draft.summary) problems.push('the summary is empty');
  draft.items.forEach((item, i) => {
    const n = i + 1;
    if (!item.title) problems.push(`request ${n} has no title`);
    if (!item.body) problems.push(`request ${n} has no body`);
    for (const d of item.dependsOn) if (!Number.isInteger(d) || d < 1 || d >= n) problems.push(`request ${n} depends on ${d}; it may only depend on requests before it`);
  });
  return problems;
}

/** The breakdown as Markdown: on the issue and in the agent's next input. */
export function breakdownMarkdown(b: Pick<Breakdown, 'summary' | 'items'>): string {
  const lines = [b.summary, '', '| | Request | Size | After |', '| --- | --- | --- | --- |'];
  for (const item of b.items) lines.push(`| ${item.n} | ${cell(item.title)} | ${item.size} | ${item.dependsOn.join(', ') || '—'} |`);
  for (const item of b.items) lines.push('', `#### ${item.n}. ${item.title}`, '', item.body);
  return lines.join('\n');
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function breakdownComment(b: Breakdown, mode: 'human' | 'ai' | 'skipped'): string {
  const how =
    mode === 'human'
      ? 'Reply **`/approve`** to accept it, or **`/reject <what to change>`** for a new version. Nothing is built from a breakdown: once it is approved, each request is submitted as an issue of its own, when you choose. Only people with write access can decide.'
      : mode === 'ai'
        ? 'A checker agent reviews it next.'
        : 'Spec approval is skipped for this project, so the breakdown is approved now.';
  return [breakdownTag(b.version), `## Breakdown, version ${b.version}: ${b.items.length} request${b.items.length > 1 ? 's' : ''}`, '', breakdownMarkdown(b), '', `_${how}_`].join('\n');
}

export function breakdownTag(version: number | string): string {
  return `<!-- cradleworks:breakdown:${version} -->`;
}

export function approvedComment(b: Breakdown, workItemId: string): string {
  const first = b.items.find((i) => i.dependsOn.length === 0) ?? b.items[0]!;
  return [
    breakdownTag('approved'),
    `**Breakdown approved.** Submit the requests one at a time, in order: each becomes an issue of its own, with its own spec and pull requests.`,
    '',
    `Reply **\`/submit ${first.n}\`** here to open "${first.title}", or use \`factory breakdown submit ${workItemId} ${first.n}\`, or the console. A request waits for the ones it comes after to merge; \`/submit <n> anyway\` opens it before they have.`,
  ].join('\n');
}

/** The issue opened for one item: its body, and where it came from. */
export function submittedBody(item: BreakdownItem, from: { title: string; url: string; count: number }): string {
  return [item.body.trim(), '', '---', `Request ${item.n} of ${from.count} of the breakdown "${from.title}": ${from.url}`].join('\n');
}

/** The labels a submitted item gets: the breakdown issue's, without the breakdown label or the factory's status labels. */
export function submittedLabels(labels: string[]): string[] {
  return labels.filter((l) => l !== BREAKDOWN_LABEL && !l.startsWith('factory:'));
}

export interface SubmitCommand {
  n: number;
  anyway: boolean;
  by: string;
  comment: TrackerComment;
}

/** `/submit <n>` (or `/submit <n> anyway`) lines in people's comments after the breakdown was approved. */
export function submitCommands(comments: TrackerComment[]): SubmitCommand[] {
  const start = comments.findLastIndex((c) => c.byFactory && c.body.includes(breakdownTag('approved')));
  if (start < 0) return [];
  const out: SubmitCommand[] = [];
  for (const c of comments.slice(start + 1)) {
    if (c.byFactory) continue;
    for (const m of c.body.matchAll(/^\s*\/submit\s+(\d+)(\s+anyway)?\b/gim)) {
      out.push({ n: Number(m[1]), anyway: !!m[2], by: c.author.handle ?? c.author.name, comment: c });
    }
  }
  return out;
}

/** A hidden tag on the factory's answer to one `/submit` comment, so it is answered once. */
export function answeredTag(commentId: string, n: number): string {
  return `<!-- cradleworks:submitted:${commentId}:${n} -->`;
}

/** Items an item waits on that have not merged, by their state; empty when it can be submitted. */
export function waitingOn(b: Breakdown, n: number, mergedItems: ReadonlySet<number>): BreakdownItem[] {
  const item = b.items.find((i) => i.n === n);
  if (!item) return [];
  return item.dependsOn.filter((d) => !mergedItems.has(d)).map((d) => b.items.find((i) => i.n === d)!);
}
