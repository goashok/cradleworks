// End to end on the fakes: a repository that subscribes to a knowledge pack, built, verified and
// sent back with a cited rule; and the ways a pack can be wrong, which stop the run.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBareRepo,
  InMemoryKnowledgeSource,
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
import { Orchestrator, type OrchestratorDeps, type Project } from './index.ts';
import { formatPacksLock, packHash } from './knowledge.ts';

const PACKS = 'https://example.com/packs.git';
const SAMPLE = 'https://example.com/sample.git';

const packFiles: Record<string, string> = {
  'svc/pack.json': JSON.stringify({
    name: 'svc',
    commands: [{ name: 'archtest', command: '! grep -q raw fixed.txt' }],
    readOnlyRepos: [{ name: 'sample', source: SAMPLE, description: 'a sample service' }],
  }),
  'svc/summary.md': 'The service starter.',
  'svc/rules/http.md': '---\ndescription: Endpoints go through the HTTP starter\n---\n- No raw HTTP clients.\n',
  'svc/rules/web.md': '---\napplies_to: [web/**]\n---\nWeb components come from the design system.\n',
  'svc/skills/add-endpoint/SKILL.md': '---\nname: add-endpoint\ndescription: Add an endpoint the house way\n---\nRun the scaffold.\n',
  'svc/prompts/reviewer.md': 'Cite the pack rule behind every objection.\n',
};
const packAt = (files: Record<string, string>) => Object.entries(files).filter(([p]) => p.startsWith('svc/')).map(([path, content]) => ({ path: path.slice(4), content }));

const config: ProjectConfig = {
  project: 'demo',
  adapters: { scm: 'local-git', ci: 'none', tracker: 'none', sandbox: 'process', runtime: 'scripted' },
  runtime: { agent: 'scripted', model: 'impl-model', roles: {} },
  stack: { image: 'unused', commands: { build: 'test -f README.md', test: 'test -f fixed.txt' } },
  context: { include: ['.'], rules: ['.factory/rules/*.md'], packs: [{ source: PACKS, path: 'svc', ref: 'v1' }] },
  gates: { specApproval: 'human', planCheck: 'ai', changeApproval: 'human', autoMerge: false },
  budgets: { perTaskUsd: 5, maxReworkLoops: 2 },
  specs: 'repo',
  concurrency: 1,
  verify: { tester: false },
  relatedRepos: [],
  network: { mode: 'none', allow: [] },
};

const PASS = '{"verdict": "pass", "risk": "low", "reasons": []}';
const say = (text: string): ScriptStep => ({ kind: 'message', text });
const write = (path: string): ScriptStep => ({ kind: 'write', path, content: `${path}\n` });

let root: string;
let requests: AgentRunRequest[];
let store: InMemoryStateStore;
let ids: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cw-packs-'));
  requests = [];
  store = new InMemoryStateStore();
  ids = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const source = () =>
  new InMemoryKnowledgeSource({
    [PACKS]: { commits: { c1: packFiles }, refs: { v1: 'c1', HEAD: 'c1' } },
    [SAMPLE]: { commits: { s1: { 'src/Controller.java': 'class Controller {}\n' } }, refs: { HEAD: 's1' } },
  });

async function repoWith(files: Record<string, string>): Promise<Project> {
  const bare = join(root, `repo-${++ids}.git`);
  await createBareRepo(bare, { 'README.md': '# Demo\n', '.factory/rules/style.md': 'Keep it short.\n', ...files });
  return { repo: localRepoRef(bare), config };
}

const lockFor = (files: Record<string, string>) => formatPacksLock({ packs: [{ name: 'svc', source: PACKS, path: 'svc', ref: 'v1', commit: 'c1', hash: packHash(packAt(files)) }], readOnlyRepos: { sample: { source: SAMPLE, commit: 's1' } } });

function orchestrator(implement: (req: AgentRunRequest, n: number) => ScriptStep[], review: (req: AgentRunRequest, n: number) => ScriptStep[], overrides: Partial<OrchestratorDeps> = {}) {
  let builds = 0;
  let reviews = 0;
  let tick = 0;
  return new Orchestrator({
    store,
    sourceControl: new LocalGitSourceControl(),
    sandbox: new ProcessSandbox(join(root, 'sandboxes')),
    runtime: new ScriptedAgentRuntime((req) => {
      requests.push(req);
      return req.profile.role === 'reviewer' ? review(req, ++reviews) : implement(req, ++builds);
    }),
    workRoot: join(root, 'work'),
    clock: () => new Date(Date.UTC(2026, 10, 28, 12, 0, tick++)).toISOString(),
    newId: (kind) => `${kind}_${String(++ids).padStart(8, '0')}`,
    ciWait: { appearSeconds: 0, finishSeconds: 1, pollSeconds: 0 },
    knowledge: source(),
    ...overrides,
  });
}

async function events(o: Orchestrator, workItemId: string) {
  const wi = (await o.getWorkItem(workItemId))!;
  const out = [];
  for (const run of wi.runs) out.push(...(await store.readStream(run.id)));
  return out;
}

describe('a repository that subscribes to a pack', () => {
  it("gives each station the pack's part for it, runs the pack's command, and gives a cited rule back on rework", async () => {
    const p = await repoWith({ '.factory/packs.lock': lockFor(packFiles) });
    let sampleSeen = '';
    // Each attempt's sandbox is new, though its id repeats: the sample must be there every time.
    const samplePresent: boolean[] = [];
    const o = orchestrator(
      (req, n) => {
        samplePresent.push(existsSync(join(/in (\/\S+\/read-only-repos\/sample)/.exec(req.rolePrompt)![1]!, 'src/Controller.java')));
        if (n === 1) {
          sampleSeen = readFileSync(join(/in (\/\S+\/read-only-repos\/sample)/.exec(req.rolePrompt)![1]!, 'src/Controller.java'), 'utf8');
          return [{ kind: 'tool', tool: 'Read', input: { file_path: /(\/\S+\/packs\/svc\/rules\/web\.md)/.exec(req.rolePrompt)![1] }, output: '' }, say('Done.'), { kind: 'write', path: 'fixed.txt', content: 'raw client\n' }];
        }
        return [say('Fixed.'), { kind: 'write', path: 'fixed.txt', content: `clean ${n}\n` }];
      },
      (_req, n) =>
        n === 1
          ? [say('{"verdict": "rework", "risk": "low", "reasons": [{"reason": "a raw HTTP client", "rule": "svc/rules/http.md", "file": "raw-client.txt"}]}')]
          : [say(`Fine.\n${PASS}`)],
    );
    const { workItemId, taskId } = await o.submitTask({ project: p, title: 'Add fixed.txt', body: 'Create `fixed.txt`.', requester: 'alex' });
    await o.runTask(p, workItemId, taskId);

    const builds = requests.filter((r) => r.profile.role === 'implementer');
    const reviews = requests.filter((r) => r.profile.role === 'reviewer');
    // Build: the pack's rules about everything to read first, the scoped one in the index, the skill offered, the sample repo to read.
    expect(builds[0]!.contextFiles.map((f) => f.split('/').slice(-3).join('/'))).toEqual(['svc/rules/http.md', '.factory/rules/style.md']);
    expect(builds[0]!.rolePrompt).toMatch(/packs\/svc\/rules\/web\.md: Web components come from the design system\. \(for web\/\*\*\)/);
    expect(builds[0]!.rolePrompt).toContain('- add-endpoint: Add an endpoint the house way');
    expect(builds[0]!.rolePrompt).not.toContain('Cite the pack rule');
    expect(sampleSeen).toBe('class Controller {}\n');
    expect(samplePresent).toEqual([true, true, true]);
    // The reviewer gets the pack's prompt addition.
    expect(reviews[0]!.rolePrompt).toContain('The team\'s pack "svc" adds these instructions for your role (from svc/prompts/reviewer.md)');
    // The rework: the cited rule read first, and the reason given back.
    expect(builds[1]!.input).toContain('Check `archtest` failed');
    expect(builds[2]!.input).toContain('a raw HTTP client (raw-client.txt) [rule: svc/rules/http.md]');
    expect(builds[2]!.contextFiles.filter((f) => f.endsWith('svc/rules/http.md'))).toHaveLength(1);

    const all = await events(o, workItemId);
    const loaded = all.find((e) => e.type === 'knowledge_loaded')!.payload as { layers: unknown[] };
    expect(loaded.layers).toEqual([{ layer: 'pack', pack: 'svc', commit: 'c1' }]);
    const checks = all.filter((e) => e.type === 'check_ran').map((e) => e.payload as { name: string; outcome: string });
    expect(checks.filter((c) => c.name === 'archtest').map((c) => c.outcome)).toEqual(['failed', 'passed', 'passed']);
    const review = all.find((e) => e.type === 'review_decided')!.payload as { citations?: unknown };
    expect(review.citations).toEqual([{ rule: 'rule:svc/rules/http.md', file: 'raw-client.txt', reason: 'a raw HTTP client' }]);
    const built = all.filter((e) => e.type === 'context_pack_built').map((e) => e.payload as { role: string; files: Array<{ path: string; origin?: string; listed?: string }> });
    expect(built[0]!.files.find((f) => f.path === 'svc/rules/web.md')).toMatchObject({ origin: 'pack:svc@c1', listed: 'index' });
    expect(all.find((e) => e.type === 'context_opened')!.payload).toEqual({ given: ['rule:svc/rules/http.md'], offered: ['rule:svc/rules/web.md', 'repo:sample'], opened: ['rule:svc/rules/web.md'] });
    expect(all.find((e) => e.type === 'read_only_repo_given')!.payload).toMatchObject({ name: 'sample', commit: 's1' });
    expect((await o.getWorkItem(workItemId))!.tasks[0]!.state).toBe('ready');
  });

  it('stops before any agent runs when the lock is missing, out of date, or the layers clash', async () => {
    const cases: Array<[Record<string, string>, Partial<ProjectConfig['context']>, RegExp]> = [
      [{}, {}, /packs\.lock is missing or unreadable/],
      [{ '.factory/packs.lock': lockFor({ ...packFiles, 'svc/rules/extra.md': 'x' }) }, {}, /doesn't match \.factory\/packs\.lock/],
      [{ '.factory/packs.lock': lockFor(packFiles) }, { packs: [{ source: 'https://example.com/other.git' }] }, /is not in \.factory\/packs\.lock/],
      [{ '.factory/packs.lock': lockFor(packFiles), '.factory/skills/add-endpoint/SKILL.md': '---\nname: add-endpoint\ndescription: ours\n---\n' }, {}, /skill "add-endpoint" is defined by both/],
    ];
    for (const [files, context, error] of cases) {
      requests = [];
      const p0 = await repoWith(files);
      const p: Project = { ...p0, config: { ...config, context: { ...config.context, ...context }, ...(files['.factory/skills/add-endpoint/SKILL.md'] ? { runtime: { ...config.runtime, roles: { implementer: { skills: ['add-endpoint'] } } } } : {}) } };
      const o = orchestrator(() => [say('Done.'), write('fixed.txt')], () => [say(PASS)]);
      const { workItemId, taskId } = await o.submitTask({ project: p, title: 'T', body: 'B', requester: 'alex' });
      await o.runTask(p, workItemId, taskId);
      const failed = (await events(o, workItemId)).find((e) => e.type === 'step_failed')!.payload as { step: string; error: string };
      expect(failed.step).toBe('context');
      expect(failed.error).toMatch(error);
      expect(requests).toEqual([]);
    }
  });

  it("puts the org's pack first, read at its newest commit, without any repository change", async () => {
    const org = 'https://example.com/acme-factory.git';
    const knowledge = new InMemoryKnowledgeSource({
      [org]: { commits: { o1: { 'pack.yaml': 'name: acme\n', 'rules/security.md': 'Never log tokens.\n' } }, refs: { HEAD: 'o1' } },
    });
    const p0 = await repoWith({});
    const p: Project = { ...p0, config: { ...config, context: { include: ['.'], rules: ['.factory/rules/*.md'] } } };
    const o = orchestrator(() => [say('Done.'), write('fixed.txt')], () => [say(PASS)], { knowledge, orgPack: { source: org } });
    const { workItemId, taskId } = await o.submitTask({ project: p, title: 'T', body: 'B', requester: 'alex' });
    await o.runTask(p, workItemId, taskId);
    const build = requests.find((r) => r.profile.role === 'implementer')!;
    expect(build.contextFiles.some((f) => f.endsWith('/packs/acme/rules/security.md'))).toBe(true);
    const loaded = (await events(o, workItemId)).find((e) => e.type === 'knowledge_loaded')!.payload as { layers: unknown[] };
    expect(loaded.layers).toEqual([{ layer: 'org', pack: 'acme', commit: 'o1' }]);
  });
});
