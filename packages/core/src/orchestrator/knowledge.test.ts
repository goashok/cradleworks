import { describe, expect, it } from 'vitest';
import type { LoadedPack, PackManifest } from '@cradleworks/interfaces';
import { sha256 } from './context-pack.ts';
import { checkPlan, parsePlan, type PlanDraftTask } from './issue-flow.ts';
import {
  citedRule,
  effectiveVerify,
  formatPacksLock,
  knowledgeOpened,
  mergeKnowledge,
  packLayer,
  parseFrontMatter,
  parsePacksLock,
  repoLayer,
  scopeMatches,
  selectKnowledge,
  withKnowledge,
  type LayerContent,
} from './knowledge.ts';
import { parseReview } from './verify.ts';

const ROOT = '/ctx';

const manifest = (over: Partial<PackManifest> = {}): PackManifest => ({ name: 'svc', extends: [], requires: [], appliesTo: [], checks: [], commands: [], readOnlyRepos: [], ...over });
const pack = (files: Record<string, string>, over: Partial<PackManifest> = {}): LoadedPack => ({ manifest: manifest(over), files: Object.entries(files).map(([path, content]) => ({ path, content })), problems: [] });
const skillMd = (name: string, description: string, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\nSteps for ${name}.`;

const repo = (over: Partial<Parameters<typeof repoLayer>[0]> = {}): LayerContent =>
  repoLayer({ rules: [], prompts: [], skills: [], checks: [], tree: [], readOnlyRepos: [], ...over });

const svcPack = () =>
  packLayer(
    pack({
      'summary.md': 'The service starter: HTTP, events, config.',
      'rules/http.md': '---\ndescription: Endpoints go through the HTTP starter\n---\n- Use the starter.',
      'rules/web.md': '---\napplies_to: [web/**]\nroles: [implementer, reviewer]\n---\n# Web components come from the design system',
      'rules/always.md': '---\nrequired: true\n---\nNever log secrets.',
      'skills/add-endpoint/SKILL.md': skillMd('add-endpoint', 'Add an HTTP endpoint the house way'),
      'skills/add-endpoint/scaffold.sh': 'echo scaffold',
      'prompts/reviewer.md': 'Check every endpoint is documented.',
    }, { checks: [{ name: 'conventions', skill: 'add-endpoint', blocks: true }], commands: [{ name: 'archtest', command: 'make archtest' }], readOnlyRepos: [{ name: 'sample', source: 'https://example.com/sample.git', ref: 'main', description: 'a sample service' }] }),
    { layer: 'pack', pack: 'svc', commit: 'abc123def4567890' },
  );

describe('front matter', () => {
  it('reads roles, applies_to, required, always and description, and leaves the body', () => {
    expect(parseFrontMatter('---\nroles: [implementer, nobody]\napplies_to: [web/**, "api/*.ts"]\nrequired: true\nalways: true\ndescription: "Be kind"\n---\nBody')).toEqual({
      roles: ['implementer'],
      appliesTo: ['web/**', 'api/*.ts'],
      required: true,
      always: true,
      description: 'Be kind',
      body: 'Body',
    });
    expect(parseFrontMatter('No front matter')).toEqual({ body: 'No front matter' });
  });
});

describe('the repository on its own', () => {
  const rules = [
    { path: '.factory/rules/a.md', content: 'aaaa' },
    { path: '.factory/rules/b.md', content: 'bbbbbbbb' },
  ];

  it('gives every rule to read first, with size and hash, in order, as before packs', () => {
    const given = selectKnowledge(mergeKnowledge([repo({ rules })]), { role: 'implementer' }, ROOT);
    expect(given.files).toEqual([
      { path: '.factory/rules/a.md', bytes: 4, sha256: sha256('aaaa'), kind: 'rule' },
      { path: '.factory/rules/b.md', bytes: 8, sha256: sha256('bbbbbbbb'), kind: 'rule' },
    ]);
    expect(given.rules.map((r) => `${ROOT}/${r.path}`)).toEqual(['/ctx/rules/.factory/rules/a.md', '/ctx/rules/.factory/rules/b.md']);
    expect(given.ruleIndex).toEqual([]);
    expect(given.catalogue).toEqual([]);
  });

  it('puts the prompt addition first in the same budget, and drops what no longer fits', () => {
    const k = mergeKnowledge([repo({ rules, prompts: [{ role: 'reviewer', path: '.factory/prompts/reviewer.md', text: 'cccccc' }] })]);
    const given = selectKnowledge(k, { role: 'reviewer' }, ROOT, 12);
    expect(given.files.map((f) => [f.path, f.kind])).toEqual([
      ['.factory/prompts/reviewer.md', 'prompt'],
      ['.factory/rules/a.md', 'rule'],
    ]);
    expect(given.dropped).toEqual(['.factory/rules/b.md']);
    expect(selectKnowledge(k, { role: 'reviewer' }, ROOT, 3)).toMatchObject({ files: [], dropped: ['.factory/prompts/reviewer.md', '.factory/rules/a.md', '.factory/rules/b.md'] });
    expect(selectKnowledge(k, { role: 'implementer' }, ROOT).prompts).toEqual([]);
  });

  it('adds the addition after the role prompt, saying where it came from and that the role prompt wins', () => {
    const k = mergeKnowledge([repo({ prompts: [{ role: 'tester', path: '.factory/prompts/tester.md', text: 'Use fixtures.\n' }] })]);
    expect(withKnowledge('Role.', selectKnowledge(k, { role: 'reviewer' }, ROOT), ROOT)).toBe('Role.');
    const out = withKnowledge('Role.', selectKnowledge(k, { role: 'tester' }, ROOT), ROOT);
    expect(out).toBe("Role.\n\nThis project's team adds these instructions for your role (from .factory/prompts/tester.md). Follow them, unless they conflict with the instructions above; those come first:\n\nUse fixtures.");
  });

  it("gives each role the skills its config names, in the config's order, and a check only its own skill", () => {
    const files = (n: string) => [{ path: 'SKILL.md', content: skillMd(n, `does ${n}`) }];
    const k = mergeKnowledge([
      repo({
        skills: [
          { name: 'b', files: files('b'), roles: ['implementer', 'reviewer'], alwaysFor: [], orderFor: { implementer: 1, reviewer: 0 } },
          { name: 'a', files: files('a'), roles: ['implementer', 'reviewer'], alwaysFor: ['implementer'], orderFor: { implementer: 0, reviewer: 1 } },
          { name: 'sec', files: files('sec'), roles: [], alwaysFor: [] },
        ],
      }),
    ]);
    expect(selectKnowledge(k, { role: 'implementer' }, ROOT).skills.map((s) => [s.item.name, s.load])).toEqual([['a', 'always'], ['b', 'on-demand']]);
    expect(selectKnowledge(k, { role: 'reviewer' }, ROOT).skills.map((s) => [s.item.name, s.load])).toEqual([['b', 'on-demand'], ['a', 'on-demand']]);
    expect(selectKnowledge(k, { role: 'tester' }, ROOT).skills).toEqual([]);
    const check = { name: 'security', skill: 'sec', blocks: true, maxShare: 0.25 };
    expect(selectKnowledge(k, { role: 'reviewer', check }, ROOT).skills.map((s) => [s.item.name, s.load])).toEqual([['sec', 'always']]);
  });
});

describe('packs', () => {
  it('reads a pack into items with ids, paths, scopes and what it requires', () => {
    const layer = svcPack();
    expect(layer.summary).toBe('The service starter: HTTP, events, config.');
    expect(layer.items.map((i) => `${i.kind} ${i.id}`)).toEqual([
      'rule svc/rules/always.md',
      'rule svc/rules/http.md',
      'rule svc/rules/web.md',
      'skill svc/skills/add-endpoint',
      'prompt svc/prompts/reviewer.md',
      'check svc/checks/conventions',
      'command svc/commands/archtest',
      'repo svc/read_only_repos/sample',
    ]);
    const web = layer.items.find((i) => i.id === 'svc/rules/web.md')!;
    expect(web).toMatchObject({ path: 'packs/svc/rules/web.md', roles: ['implementer', 'reviewer'], scope: [['web/**']], description: 'Web components come from the design system' });
    expect(layer.items.find((i) => i.id === 'svc/rules/always.md')).toMatchObject({ required: true });
    const check = layer.items.find((i) => i.kind === 'check')!;
    expect(check).toMatchObject({ check: { name: 'conventions', skill: 'add-endpoint', blocks: true, maxShare: 0.25 } });
  });

  it('narrows every item by the subscription and the pack, then by the item: all must match', () => {
    const layer = packLayer(pack({ 'rules/x.md': '---\napplies_to: [**/*.tsx]\n---\nx', 'rules/y.md': 'y' }, { appliesTo: ['**/src/**'] }), { layer: 'pack', pack: 'svc' }, ['web/**']);
    const x = layer.items.find((i) => i.id === 'svc/rules/x.md')!;
    expect(x.scope).toEqual([['web/**'], ['**/src/**'], ['**/*.tsx']]);
    expect(scopeMatches(x.scope, ['web/src/a.tsx'])).toBe(true);
    expect(scopeMatches(x.scope, ['web/src/a.ts', 'api/src/b.tsx', 'web/b.tsx'])).toBe(false);
  });

  it('reports a skill without a SKILL.md and a prompt for no role', () => {
    const layer = packLayer(pack({ 'skills/broken/notes.md': 'x', 'prompts/boss.md': 'x' }), { layer: 'pack', pack: 'svc' });
    expect(layer.problems).toEqual(['skill "broken" has no SKILL.md with a name and description', 'prompts/boss.md is not for a role (specifier, planner, implementer, tester, reviewer)']);
  });
});

describe('combining layers', () => {
  it('keeps every rule and prompt addition from every layer', () => {
    const other = packLayer(pack({ 'rules/http.md': 'other http', 'prompts/reviewer.md': 'Also this.' }, { name: 'other' }), { layer: 'pack', pack: 'other' });
    const k = mergeKnowledge([svcPack(), other, repo({ rules: [{ path: '.factory/rules/http.md', content: 'ours' }] })]);
    expect(k.errors).toEqual([]);
    expect(k.items.filter((i) => i.kind === 'rule').map((i) => i.id)).toEqual(['svc/rules/always.md', 'svc/rules/http.md', 'svc/rules/web.md', 'other/rules/http.md', '.factory/rules/http.md']);
    const prompt = withKnowledge('Role.', selectKnowledge(k, { role: 'reviewer' }, ROOT), ROOT);
    expect(prompt).toContain('The team\'s pack "svc" adds these instructions for your role (from svc/prompts/reviewer.md)');
    expect(prompt.indexOf('Check every endpoint')).toBeLessThan(prompt.indexOf('Also this.'));
  });

  it('refuses two layers defining one skill, check, command or repository, until one is overridden', () => {
    const own = repo({ skills: [{ name: 'add-endpoint', files: [{ path: 'SKILL.md', content: skillMd('add-endpoint', 'ours') }], roles: ['implementer'], alwaysFor: [] }] });
    const k = mergeKnowledge([svcPack(), own]);
    expect(k.errors).toEqual(['skill "add-endpoint" is defined by both pack "svc" (svc/skills/add-endpoint) and this repository (.factory/skills/add-endpoint); list the one you don\'t want under context.overrides']);
    const settled = mergeKnowledge([svcPack(), own], ['svc/skills/add-endpoint', 'svc/rules/http.md']);
    expect(settled.errors).toEqual([]);
    expect(settled.overridden).toEqual(['svc/rules/http.md', 'svc/skills/add-endpoint']);
    expect(settled.items.find((i) => i.kind === 'skill')).toMatchObject({ id: '.factory/skills/add-endpoint' });
    expect(mergeKnowledge([svcPack()], [], ['build', 'archtest']).errors[0]).toContain('command "archtest" is defined by both this repository (stack.archtest) and pack "svc"');
  });

  it("can't override a required item, and warns about an override that matches nothing", () => {
    const k = mergeKnowledge([svcPack()], ['svc/rules/always.md', 'svc/rules/nope.md']);
    expect(k.errors).toEqual(['svc/rules/always.md is required by pack "svc" and can\'t be overridden']);
    expect(k.warnings).toEqual(['context.overrides: "svc/rules/nope.md" matches no item from a pack']);
  });

  it("adds a pack's commands and checks to Verify", () => {
    const v = effectiveVerify(mergeKnowledge([svcPack()]));
    expect(v.commands).toEqual([['archtest', 'make archtest']]);
    expect(v.checks).toMatchObject([{ name: 'conventions', skill: 'add-endpoint', blocks: true, drill: [] }]);
  });
});

describe('what each run is given', () => {
  const k = () => mergeKnowledge([svcPack(), repo({ rules: [{ path: '.factory/rules/ours.md', content: 'ours' }] })]);

  it('gives the implementer rules about everything to read first, and rules about some files as an index', () => {
    const g = selectKnowledge(k(), { role: 'implementer' }, ROOT);
    expect(g.rules.map((r) => r.id)).toEqual(['svc/rules/always.md', 'svc/rules/http.md', '.factory/rules/ours.md']);
    expect(g.ruleIndex.map((r) => r.id)).toEqual(['svc/rules/web.md']);
    expect(g.skills.map((s) => [s.item.name, s.load])).toEqual([['add-endpoint', 'on-demand']]);
    expect(g.repos).toEqual([{ item: expect.objectContaining({ name: 'sample' }), selected: false }]);
    expect(g.files.find((f) => f.path === 'svc/rules/web.md')).toMatchObject({ listed: 'index', origin: 'pack:svc@abc123def456' });
    const prompt = withKnowledge('Role.', g, ROOT);
    expect(prompt).toContain("More rules from the team's packs. Read one before you change, review or test files it covers:\n- /ctx/packs/svc/rules/web.md: Web components come from the design system (for web/**)");
    expect(prompt).toContain('- sample: a sample service, in /ctx/read-only-repos/sample');
    expect(prompt).not.toContain('Check every endpoint');
  });

  it("gives in full what the plan chose for the task", () => {
    const g = selectKnowledge(k(), { role: 'implementer', uses: ['rule:svc/rules/web.md', 'skill:add-endpoint', 'repo:sample'] }, ROOT);
    expect(g.rules.map((r) => r.id)).toContain('svc/rules/web.md');
    expect(g.ruleIndex).toEqual([]);
    expect(g.skills.map((s) => s.load)).toEqual(['always']);
    expect(g.repos[0]!.selected).toBe(true);
    expect(withKnowledge('Role.', g, ROOT)).toContain('- sample (chosen for this task: read it before you start)');
  });

  it("gives the reviewer the rules about the files the change touches first, and leaves out roles' other rules", () => {
    expect(selectKnowledge(k(), { role: 'reviewer', changedFiles: ['web/a.tsx'] }, ROOT).rules.map((r) => r.id)).toContain('svc/rules/web.md');
    expect(selectKnowledge(k(), { role: 'reviewer', changedFiles: ['api/a.ts'] }, ROOT).ruleIndex.map((r) => r.id)).toEqual(['svc/rules/web.md']);
    expect(selectKnowledge(k(), { role: 'tester' }, ROOT).ruleIndex).toEqual([]);
  });

  it('gives the specifier and planner what the packs provide, and the planner a list to choose from', () => {
    const planner = selectKnowledge(k(), { role: 'planner' }, ROOT);
    expect(planner.summaries.map((s) => s.pack)).toEqual(['svc']);
    expect(planner.catalogue).toEqual([
      '- rule:svc/rules/always.md: Never log secrets.',
      '- rule:svc/rules/http.md: Endpoints go through the HTTP starter',
      '- rule:svc/rules/web.md: Web components come from the design system [implementer, reviewer] (for web/**)',
      '- skill:add-endpoint: Add an HTTP endpoint the house way',
      '- repo:sample: a sample service',
    ]);
    expect(withKnowledge('Role.', planner, ROOT)).toContain('Give each task a "uses" list');
    expect(selectKnowledge(k(), { role: 'specifier' }, ROOT).catalogue).toEqual([]);
    expect(selectKnowledge(k(), { role: 'implementer' }, ROOT).summaries).toEqual([]);
  });

  it("stops when a required item doesn't fit the budget", () => {
    expect(() => selectKnowledge(k(), { role: 'implementer' }, ROOT, 10)).toThrow(/required context doesn't fit the 10-byte budget: svc\/rules\/always.md/);
  });

  it('sees which pack rules and repositories the agent read, from its tool calls', () => {
    const g = selectKnowledge(k(), { role: 'implementer' }, ROOT);
    const seen = knowledgeOpened([{ file_path: '/ctx/packs/svc/rules/web.md' }, 'ls /ctx/read-only-repos/sample/src'], ROOT, g);
    expect(seen).toEqual({ given: ['rule:svc/rules/always.md', 'rule:svc/rules/http.md'], offered: ['rule:svc/rules/web.md', 'repo:sample'], opened: ['rule:svc/rules/web.md', 'repo:sample'] });
  });

  it("reads first the rules of a pack whose applies_to fits the repository, but not a rule's own scope", () => {
    const node = packLayer(
      pack({ 'rules/ts.md': '# No any', 'rules/deps.md': '---\napplies_to: ["**/package.json"]\n---\n# Pin versions' }, { name: 'node', appliesTo: ['**/*.ts', '**/*.js'] }),
      { layer: 'org', pack: 'node', commit: 'c1' },
    );
    const k = mergeKnowledge([node, repo()]);
    const js = selectKnowledge(k, { role: 'implementer', repoFiles: ['src/app.js', 'package.json'] }, ROOT);
    expect(js.rules.map((r) => r.id)).toEqual(['node/rules/ts.md']);
    expect(js.ruleIndex.map((r) => r.id)).toEqual(['node/rules/deps.md']);
    const java = selectKnowledge(k, { role: 'implementer', repoFiles: ['src/main/App.java', 'pom.xml'] }, ROOT);
    expect(java.rules).toEqual([]);
    expect(java.ruleIndex.map((r) => r.id)).toEqual(['node/rules/deps.md', 'node/rules/ts.md']);
    // Once the change is known, it decides, not the repository.
    const review = selectKnowledge(k, { role: 'reviewer', changedFiles: ['README.md'], repoFiles: ['src/app.js'] }, ROOT);
    expect(review.rules).toEqual([]);
  });

  it('turns a rule a reviewer cited, by path or id, into its id', () => {
    expect(citedRule('/ctx/packs/svc/rules/web.md', k(), ROOT)).toBe('rule:svc/rules/web.md');
    expect(citedRule('svc/rules/http.md', k(), ROOT)).toBe('rule:svc/rules/http.md');
    expect(citedRule('rule:.factory/rules/ours.md', k(), ROOT)).toBe('rule:.factory/rules/ours.md');
    expect(citedRule('made-up.md', k(), ROOT)).toBeUndefined();
  });
});

describe('packs.lock', () => {
  it('reads what it writes, and nothing from a broken file', () => {
    const lock = { packs: [{ name: 'svc', source: 'https://example.com/packs.git', path: 'svc', ref: 'v1', commit: 'abc', hash: 'sha256:x' }], readOnlyRepos: { sample: { source: 'https://example.com/s.git', commit: 'def' } } };
    expect(parsePacksLock(formatPacksLock(lock))).toEqual(lock);
    expect(parsePacksLock('{')).toBeUndefined();
    expect(parsePacksLock(undefined)).toBeUndefined();
  });
});

describe('reviews and plans that name knowledge', () => {
  it('reads reasons that cite a rule', () => {
    const r = parseReview('{"verdict": "rework", "risk": "low", "reasons": ["plain", {"reason": "uses a raw client", "rule": "svc/rules/http.md", "file": "src/a.ts"}]}', 'm');
    expect(r.reasons).toEqual(['plain', 'uses a raw client (src/a.ts) [rule: svc/rules/http.md]']);
    expect(r.citations).toEqual([{ rule: 'svc/rules/http.md', file: 'src/a.ts', reason: 'uses a raw client' }]);
    expect(parseReview('{"verdict": "pass", "risk": "low", "reasons": []}', 'm').citations).toBeUndefined();
  });

  it("reads a task's uses, and sends back a plan that names knowledge it wasn't offered", () => {
    const plan = parsePlan('{"tasks": [{"key": "t1", "title": "T", "description": "D", "size": "small", "criteria": [1], "uses": ["skill:add-endpoint", "skill:add-endpoint", "repo:nope", 3]}]}')!;
    expect(plan[0]!.uses).toEqual(['skill:add-endpoint', 'repo:nope']);
    const repos = { main: 'm', related: [] };
    expect(checkPlan(plan, 1, repos, [], ['skill:add-endpoint'])).toEqual(['task t1 uses "repo:nope", which is not in the list of the team\'s knowledge you were given']);
    const { uses: _uses, ...rest } = plan[0]!;
    const plain: PlanDraftTask[] = [rest];
    expect(checkPlan(plain, 1, repos)).toEqual([]);
  });

  it('tells a reviewer given pack rules that it may cite them, and nobody else', () => {
    const k = mergeKnowledge([packLayer(pack({ 'rules/http.md': 'Use the starter.' }), { layer: 'pack', pack: 'svc' }), repo()]);
    expect(withKnowledge('Role.', selectKnowledge(k, { role: 'reviewer' }, ROOT), ROOT)).toContain('{"reason": "…", "rule"');
    expect(withKnowledge('Role.', selectKnowledge(k, { role: 'implementer' }, ROOT), ROOT)).not.toContain('"rule"');
    const own = mergeKnowledge([repo({ rules: [{ path: 'a.md', content: 'a' }] })]);
    expect(selectKnowledge(own, { role: 'reviewer' }, ROOT).cite).toBeUndefined();
  });
});
