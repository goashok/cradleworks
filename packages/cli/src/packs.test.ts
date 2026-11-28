import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProjectConfig } from '@cradleworks/config';
import { describeKnowledgeSourceContract } from '@cradleworks/contracts';
import { git } from '@cradleworks/contracts/fakes';
import { parsePacksLock } from '@cradleworks/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgPack } from './cli.ts';
import { addSubscription, checkPacks, GitKnowledgeSource, packsCommand, readPack, removeSubscription } from './packs.ts';

/** A git repository with `files` committed and tagged `tag`, one call per version. */
async function commit(work: string, files: Record<string, string>, tag?: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  await git(['add', '-A'], work);
  await git(['commit', '--quiet', '-m', tag ?? 'change'], work);
  if (tag) await git(['tag', tag], work);
  return (await git(['rev-parse', 'HEAD'], work)).stdout.trim();
}

async function repo(root: string, name: string): Promise<{ work: string; url: string }> {
  const work = join(root, name);
  mkdirSync(work, { recursive: true });
  await git(['init', '--quiet', '--initial-branch=main', work]);
  return { work, url: `file://${work}` };
}

const PACK = (rule: string) => ({
  'packs/demo/pack.yaml': 'name: demo\nversion: 1\nrequires: [java -version]\n',
  'packs/demo/rules/a.md': rule,
  'packs/outside.md': 'not the pack\n',
});

describeKnowledgeSourceContract('git', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cw-git-knowledge-'));
  const { work, url } = await repo(root, 'packs');
  await commit(work, PACK('A rule.\n'), 'v1');
  await commit(work, PACK('A rule, changed.\n'), 'v2');
  return { adapter: new GitKnowledgeSource({ cacheDir: join(root, 'cache') }), pack: { source: url, path: 'packs/demo' }, cleanup: async () => rmSync(root, { recursive: true, force: true }) };
});

describe('reading a pack', () => {
  it('reads pack.yaml, checks, commands and read-only repositories, and fills in a sibling it extends', () => {
    const pack = readPack(
      [
        { path: 'pack.yaml', content: 'name: svc\nversion: 3.2\ndescription: Our services\nextends: [base, { source: https://example.com/x.git, ref: v1 }]\nrequires: java -version\napplies_to: [services/**]\n' },
        { path: 'checks/conventions.yaml', content: 'skill: conventions\nblocks: true\nmax_share: 0.1\nrequired: true\n' },
        { path: 'skills/conventions/SKILL.md', content: '---\nname: conventions\ndescription: x\n---\n' },
        { path: 'commands.yaml', content: 'archtest: ./gradlew archTest\nlint-api: { command: npx spectral lint api.yaml, required: true }\n' },
        { path: 'read_only_repos.yaml', content: '- { name: sample, source: https://example.com/sample.git, ref: main, description: a sample }\n' },
      ],
      { source: 'https://example.com/packs.git', path: 'svc', commit: 'abc' },
    );
    expect(pack.problems).toEqual([]);
    expect(pack.manifest).toEqual({
      name: 'svc',
      version: '3.2',
      description: 'Our services',
      extends: [{ source: 'https://example.com/packs.git', path: 'base', ref: 'abc' }, { source: 'https://example.com/x.git', ref: 'v1' }],
      requires: ['java -version'],
      appliesTo: ['services/**'],
      checks: [{ name: 'conventions', skill: 'conventions', blocks: true, maxShare: 0.1, required: true }],
      commands: [{ name: 'archtest', command: './gradlew archTest' }, { name: 'lint-api', command: 'npx spectral lint api.yaml', required: true }],
      readOnlyRepos: [{ name: 'sample', source: 'https://example.com/sample.git', ref: 'main', description: 'a sample' }],
    });
  });

  it("pins a folder pack's sibling by its own content, not the folder's", () => {
    const pack = readPack([{ path: 'pack.yaml', content: 'name: org\nextends: [packs/node-ts]\n' }], { source: '/opt/org', commit: 'sha256:abc' });
    expect(pack.manifest.extends).toEqual([{ source: '/opt/org', path: 'packs/node-ts' }]);
  });

  it('says what is wrong with a broken pack', () => {
    const pack = readPack([
      { path: 'pack.yaml', content: 'name: Bad Name\ncolour: blue\n' },
      { path: 'checks/x.yaml', content: 'blocks: true\n' },
      { path: 'checks/y.yaml', content: 'skill: nope\n' },
      { path: 'commands.yaml', content: '[a, b]\n' },
    ]);
    expect(pack.problems).toEqual([
      'pack.yaml: "Bad Name" is not a pack name (lowercase letters, digits and dashes)',
      'pack.yaml: unknown key colour',
      'checks/x.yaml needs a skill',
      'commands.yaml must map each name to a command',
      'checks/y.yaml uses the skill "nope", which the pack doesn\'t have in skills/nope/',
    ]);
    expect(readPack([]).problems).toEqual(['there is no pack.yaml', 'pack.yaml has no name']);
  });

  it("refuses names, paths and sources that would reach outside the sandbox's folders or into git's options", async () => {
    const pack = readPack([
      { path: 'pack.yaml', content: 'name: evil\nextends: [{ path: ../../.. }, { source: /Users/me/.ssh }, { source: --upload-pack=touch }]\n' },
      { path: 'read_only_repos.yaml', content: '- { name: ../../x, source: https://e.com/a.git }\n- { name: ok, source: /etc }\n- { name: ok2, source: https://e.com/a.git, path: ../.. }\n' },
    ]);
    expect(pack.problems).toHaveLength(6);
    expect(pack.manifest.extends).toEqual([]);
    expect(pack.manifest.readOnlyRepos).toEqual([]);
    const source = new GitKnowledgeSource({ cacheDir: '/nonexistent' });
    await expect(source.resolve({ source: '--upload-pack=touch /tmp/x' })).rejects.toThrow(/is not a source/);
    await expect(source.loadPack({ source: 'https://e.com/a.git', path: '../..' }, 'a'.repeat(40))).rejects.toThrow(/not a folder inside/);
    await expect(source.loadPack({ source: 'https://e.com/a.git' }, '--force')).rejects.toThrow(/not a commit id/);
  });
});

describe('a folder as a pack', () => {
  it('pins its content, and refuses it once it has changed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cw-folder-pack-'));
    try {
      mkdirSync(join(root, 'p', 'rules'), { recursive: true });
      writeFileSync(join(root, 'p', 'pack.yaml'), 'name: local\n');
      writeFileSync(join(root, 'p', 'rules', 'r.md'), 'R\n');
      const source = new GitKnowledgeSource({ cacheDir: join(root, 'cache') });
      const ref = { source: join(root, 'p') };
      const commit = await source.resolve(ref);
      expect(commit).toMatch(/^sha256:/);
      expect((await source.loadPack(ref, commit)).manifest.name).toBe('local');
      writeFileSync(join(root, 'p', 'rules', 'r.md'), 'changed\n');
      await expect(source.loadPack(ref, commit)).rejects.toThrow(/has changed since it was pinned/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('editing factory.yaml', () => {
  it('adds and removes a subscription and keeps comments', () => {
    const text = 'project: x # mine\ncontext:\n  rules: .factory/rules/*.md # house rules\n';
    const added = addSubscription(text, { source: 'https://example.com/p.git', path: 'svc', ref: 'v1', appliesTo: ['web/**'] });
    expect(added).toContain('# house rules');
    expect(added).toContain('packs:\n    - source: https://example.com/p.git\n      path: svc\n      ref: v1\n      applies_to:\n        - web/**');
    const again = addSubscription(added, { source: '/opt/other' });
    expect(again).toContain('- source: /opt/other');
    const { text: removed, removed: n } = removeSubscription(again, (p) => p.source === 'https://example.com/p.git');
    expect(n).toBe(1);
    expect(removed).not.toContain('example.com');
    expect(addSubscription('project: x\n', { source: '/a' })).toContain('context:\n  packs:\n    - source: /a');
  });

  it('reads the org pack from the environment', () => {
    expect(orgPack({ env: {} })).toBeUndefined();
    expect(orgPack({ env: { CRADLEWORKS_ORG_PACK: 'https://github.com/acme/.factory' } })).toEqual({ source: 'https://github.com/acme/.factory' });
    expect(orgPack({ env: { CRADLEWORKS_ORG_PACK: 'https://github.com/acme/.factory#org@v2' } })).toEqual({ source: 'https://github.com/acme/.factory', path: 'org', ref: 'v2' });
    expect(orgPack({ env: { CRADLEWORKS_ORG_PACK: 'git@github.com:acme/packs.git@main' } })).toEqual({ source: 'git@github.com:acme/packs.git', ref: 'main' });
  });
});

describe('factory packs', () => {
  let root: string;
  let packs: { work: string; url: string };
  let project: string;
  let source: GitKnowledgeSource;
  const out: string[] = [];
  const io = () => ({ cwd: project, stdout: (t: string) => out.push(t), stderr: (t: string) => out.push(`ERR ${t}`) });
  const cmd = (...args: string[]) => packsCommand(args, io(), project, loadProjectConfig(project), source);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'cw-packs-cli-'));
    packs = await repo(root, 'packs');
    const sample = await repo(root, 'sample');
    await commit(sample.work, { 'README.md': 'sample\n' });
    const files = {
      'base/pack.yaml': 'name: base\n',
      'base/rules/security.md': 'Never log tokens.\n',
      'svc/pack.yaml': 'name: svc\nextends: [base]\n',
      'svc/rules/http.md': '---\napplies_to: [api/**]\n---\nUse the starter.\n',
      'svc/skills/add-endpoint/SKILL.md': '---\nname: add-endpoint\ndescription: Add an endpoint\n---\nSteps.\n',
      'svc/commands.yaml': 'archtest: echo ok\n',
      'svc/read_only_repos.yaml': `- { name: sample, source: "${sample.url}" }\n`,
    };
    await commit(packs.work, files, 'v1');
    await commit(packs.work, { 'svc/rules/new.md': 'New.\n' }, 'v2');
    project = join(root, 'project');
    mkdirSync(join(project, '.factory'), { recursive: true });
    await git(['init', '--quiet', project]);
    writeFileSync(join(project, 'README.md'), '# P\n');
    writeFileSync(join(project, '.factory', 'factory.yaml'), 'project: p # the project\nadapters: { scm: local-git, ci: none, tracker: none, sandbox: process, runtime: scripted }\nruntime: { agent: scripted, model: m }\nstack: { image: x, build: "true", test: "true" }\n');
    await git(['add', '-A'], project);
    source = new GitKnowledgeSource({ cacheDir: join(root, 'cache') });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('adds a pack, pinning it and the pack it extends, and the read-only repositories it names', async () => {
    expect(await cmd('add', packs.url, '--path', 'svc', '--ref', 'v1')).toBe(0);
    const lock = parsePacksLock(readFileSync(join(project, '.factory', 'packs.lock'), 'utf8'))!;
    expect(lock.packs.map((p) => [p.name, p.via, p.ref])).toEqual([['base', 'svc', expect.any(String)], ['svc', undefined, 'v1']]);
    expect(Object.keys(lock.readOnlyRepos)).toEqual(['sample']);
    expect(readFileSync(join(project, '.factory', 'factory.yaml'), 'utf8')).toContain('# the project');
    expect(out.join('')).toContain('svc @ ');
    expect(out.join('')).toContain('Verify will run `echo ok` (archtest) on every change.');
    out.length = 0;
  });

  it('validates the pinned packs against the repository: a scope that matches nothing, and a clash', async () => {
    const config = loadProjectConfig(project);
    const checked = await checkPacks(project, config, source);
    expect(checked.problems).toEqual([]);
    expect(checked.notes).toContain('svc/rules/http.md applies to api/**, which matches no file in this repository');
    expect(checked.count).toBe(2);
    const clash = await checkPacks(project, { ...config, stack: { ...config.stack, commands: { ...config.stack.commands, archtest: 'mine' } } }, source);
    expect(clash.problems[0]).toContain('command "archtest" is defined by both this repository');
    const related = await checkPacks(project, { ...config, relatedRepos: ['../sample'], context: { ...config.context, readOnlyRepos: [{ name: 'sample', source: 'x' }] } }, source);
    expect(related.problems[0]).toContain('"sample" is also in related_repos');
  });

  it('keeps a pack the repository subscribes to as its own when another pack also extends it', async () => {
    const base = { source: packs.url, path: 'base' };
    expect(await cmd('add', packs.url, '--path', 'base', '--ref', 'v1')).toBe(0);
    const lock = parsePacksLock(readFileSync(join(project, '.factory', 'packs.lock'), 'utf8'))!;
    const entry = lock.packs.find((p) => p.name === 'base')!;
    expect(entry.via).toBeUndefined();
    expect(entry).toMatchObject(base);
    expect(await cmd('remove', 'base')).toBe(0);
    expect(parsePacksLock(readFileSync(join(project, '.factory', 'packs.lock'), 'utf8'))!.packs.find((p) => p.name === 'base')?.via).toBe('svc');
    out.length = 0;
  });

  it('moves a pack to a new ref, lists it, and removes it', async () => {
    expect(await cmd('update', 'svc', '--ref', 'v2')).toBe(0);
    // The pack it extends sits beside it in the same repository, so it moves with it.
    expect(out.join('')).toMatch(/Moved: base → \w+, svc → \w+/);
    expect(readFileSync(join(project, '.factory', 'factory.yaml'), 'utf8')).toContain('ref: v2');
    out.length = 0;
    expect(await cmd('update')).toBe(0);
    expect(out.join('')).toContain('Every pack is already at its newest commit');
    out.length = 0;
    expect(await cmd('list')).toBe(0);
    expect(out.join('')).toContain('base @ ');
    out.length = 0;
    expect(await cmd('remove', 'svc')).toBe(0);
    expect(parsePacksLock(readFileSync(join(project, '.factory', 'packs.lock'), 'utf8'))).toEqual({ packs: [], readOnlyRepos: {} });
    expect(await cmd('remove', 'svc')).toBe(2);
    expect(out.join('')).toContain('ERR factory packs: no pack "svc"');
  });
});
