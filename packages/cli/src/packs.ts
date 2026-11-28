// Knowledge packs on this machine: fetching them, reading them, pinning them, and `factory packs`.
//
// A pack is a folder, in a git repository or on this machine, with a `pack.yaml` and any of
// `summary.md`, `rules/`, `skills/`, `prompts/<role>.md`, `checks/<name>.yaml` (with drill cases
// in `drill/<name>/`), `commands.yaml` and `read_only_repos.yaml`. A repository subscribes to
// packs in `context.packs`; `.factory/packs.lock` pins each one, and each pack it extends, to a
// commit and a content hash. Agent runs read the packs at those commits, fetched here on the
// factory's side, never inside the sandbox. Nothing here commits.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, matchesGlob, relative } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { parseYaml } from '@cradleworks/config';
import {
  formatPacksLock,
  mergeKnowledge,
  packHash,
  packLayer,
  PACKS_LOCK,
  parsePacksLock,
  repoLayer,
  sameSource,
  SKILL_NAME,
  type LayerContent,
  type PackLockEntry,
  type PacksLock,
  type ProjectConfig,
  type AgentCheckConfig,
} from '@cradleworks/core';
import { AdapterError, type KnowledgeRef, type KnowledgeSource, type LoadedPack, type PackFile, type PackManifest } from '@cradleworks/interfaces';
import { parseDocument, isMap, isSeq } from 'yaml';

const run = promisify(execFile);

/** A folder on this machine (an absolute path), as opposed to a git URL (`file://` ones included). */
export const isFolder = (source: string) => isAbsolute(source);
const folderOf = (source: string) => source;

const MAX_PACK_BYTES = 8 * 1024 * 1024;

/** A folder inside a source: relative, and never climbing out of it. */
const safePath = (p: string) => !isAbsolute(p) && !p.split(/[\\/]/).includes('..');
/** A source git can be handed without reading it as an option. */
const safeSource = (s: string) => s.trim() !== '' && !s.startsWith('-');
const FULL_SHA = /^[0-9a-f]{40}$/;

/** Every file under `dir`, as text, paths relative to it; no `.git`. */
export function readFolder(dir: string, maxBytes = Infinity): PackFile[] {
  const out: PackFile[] = [];
  let total = 0;
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        total += statSync(full).size;
        if (total > maxBytes) throw new Error(`${dir} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB; a pack holds text for agents, not code or data`);
        out.push({ path: relative(dir, full).split('\\').join('/'), content: readFileSync(full, 'utf8') });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// --- reading a pack ---------------------------------------------------------------------

const asList = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The pack's `pack.yaml` and the files beside it that say what it holds. `self` fills in `extends` entries that name only a folder. */
export function readPack(files: PackFile[], self?: KnowledgeRef & { commit?: string }): LoadedPack {
  const problems: string[] = [];
  const yaml = (path: string): unknown => {
    const f = files.find((x) => x.path === path);
    if (!f) return undefined;
    try {
      return parseYaml(f.content, path);
    } catch (error) {
      problems.push((error as Error).message);
      return undefined;
    }
  };
  const raw = yaml('pack.yaml');
  const head = isMapping(raw) ? raw : {};
  if (!files.some((f) => f.path === 'pack.yaml')) problems.push('there is no pack.yaml');
  const name = typeof head.name === 'string' ? head.name.trim() : '';
  if (!name) problems.push('pack.yaml has no name');
  else if (!SKILL_NAME.test(name)) problems.push(`pack.yaml: "${name}" is not a pack name (lowercase letters, digits and dashes)`);
  const known = ['name', 'version', 'description', 'extends', 'requires', 'applies_to'];
  for (const key of Object.keys(head)) if (!known.includes(key)) problems.push(`pack.yaml: unknown key ${key}`);

  const extendsList: KnowledgeRef[] = [];
  for (const e of Array.isArray(head.extends) ? head.extends : head.extends !== undefined ? [head.extends] : []) {
    const entry = typeof e === 'string' ? { path: e } : isMapping(e) ? e : undefined;
    if (!entry || (typeof entry.source !== 'string' && typeof entry.path !== 'string')) {
      problems.push('pack.yaml: each of extends needs a source, a path, or both');
      continue;
    }
    if (typeof entry.path === 'string' && !safePath(entry.path)) {
      problems.push(`pack.yaml: extends path ${entry.path} must be a folder inside the source`);
      continue;
    }
    if (typeof entry.source === 'string' && (isFolder(entry.source) || !safeSource(entry.source))) {
      problems.push(`pack.yaml: extends source ${entry.source} must be a git URL; a pack can't point at folders on the factory's machine`);
      continue;
    }
    // A folder alone means a pack beside this one, at the same commit.
    const source = typeof entry.source === 'string' ? entry.source : self?.source;
    if (!source) continue;
    const sameRepo = typeof entry.source !== 'string';
    // In git, a sibling is at this pack's commit; a folder's sibling is pinned by its own content.
    const ref = typeof entry.ref === 'string' ? entry.ref : sameRepo && !(self && isFolder(self.source)) ? (self?.commit ?? self?.ref) : undefined;
    extendsList.push({ source, ...(typeof entry.path === 'string' ? { path: entry.path } : {}), ...(ref ? { ref } : {}) });
  }

  const checks: PackManifest['checks'] = [];
  for (const f of files.filter((x) => /^checks\/[^/]+\.ya?ml$/.test(x.path))) {
    const checkName = f.path.replace(/^checks\//, '').replace(/\.ya?ml$/, '');
    if (!SKILL_NAME.test(checkName)) {
      problems.push(`${f.path}: "${checkName}" is not a usable check name (lowercase letters, digits and dashes)`);
      continue;
    }
    const c = yaml(f.path);
    if (!isMapping(c) || typeof c.skill !== 'string') {
      problems.push(`${f.path} needs a skill`);
      continue;
    }
    const share = typeof c.max_share === 'number' ? c.max_share : undefined;
    if (share !== undefined && !(share > 0 && share <= 1)) problems.push(`${f.path}: max_share must be above 0 and at most 1`);
    checks.push({
      name: checkName,
      skill: c.skill,
      ...(typeof c.blocks === 'boolean' ? { blocks: c.blocks } : {}),
      ...(share !== undefined && share > 0 && share <= 1 ? { maxShare: share } : {}),
      ...(typeof c.agent === 'string' ? { agent: c.agent } : {}),
      ...(typeof c.model === 'string' ? { model: c.model } : {}),
      ...(c.required === true ? { required: true } : {}),
    });
  }

  const commands: PackManifest['commands'] = [];
  const rawCommands = yaml('commands.yaml');
  if (rawCommands !== undefined && !isMapping(rawCommands)) problems.push('commands.yaml must map each name to a command');
  for (const [cmd, v] of Object.entries(isMapping(rawCommands) ? rawCommands : {})) {
    const command = typeof v === 'string' ? v : isMapping(v) && typeof v.command === 'string' ? v.command : undefined;
    if (!command?.trim()) problems.push(`commands.yaml: ${cmd} has no command`);
    else commands.push({ name: cmd, command, ...(isMapping(v) && v.required === true ? { required: true } : {}) });
  }

  const readOnlyRepos: PackManifest['readOnlyRepos'] = [];
  const rawRepos = yaml('read_only_repos.yaml');
  for (const r of Array.isArray(rawRepos) ? rawRepos : rawRepos !== undefined ? [rawRepos] : []) {
    if (!isMapping(r) || typeof r.name !== 'string' || typeof r.source !== 'string') {
      problems.push('read_only_repos.yaml: each repository needs a name and a source');
      continue;
    }
    if (!SKILL_NAME.test(r.name)) {
      problems.push(`read_only_repos.yaml: "${r.name}" is not a usable name (lowercase letters, digits and dashes)`);
      continue;
    }
    if (isFolder(r.source) || !safeSource(r.source)) {
      problems.push(`read_only_repos.yaml: ${r.name}'s source must be a git URL; a pack can't point at folders on the factory's machine`);
      continue;
    }
    if (typeof r.path === 'string' && !safePath(r.path)) {
      problems.push(`read_only_repos.yaml: ${r.name}'s path must be a folder inside the repository`);
      continue;
    }
    readOnlyRepos.push({
      name: r.name,
      source: r.source,
      ...(typeof r.path === 'string' ? { path: r.path } : {}),
      ...(typeof r.ref === 'string' ? { ref: r.ref } : {}),
      ...(typeof r.description === 'string' ? { description: r.description } : {}),
    });
  }

  const manifest: PackManifest = {
    name,
    ...(typeof head.version === 'string' || typeof head.version === 'number' ? { version: String(head.version) } : {}),
    ...(typeof head.description === 'string' ? { description: head.description } : {}),
    extends: extendsList,
    requires: asList(head.requires),
    appliesTo: asList(head.applies_to),
    checks,
    commands,
    readOnlyRepos,
  };
  for (const c of checks) if (!files.some((f) => f.path === `skills/${c.skill}/SKILL.md`)) problems.push(`checks/${c.name}.yaml uses the skill "${c.skill}", which the pack doesn't have in skills/${c.skill}/`);
  return { manifest, files, problems };
}

// --- fetching ---------------------------------------------------------------------------

export interface GitKnowledgeSourceOptions {
  /** Where fetched commits are kept, one folder each. */
  cacheDir: string;
  /** Environment for git: tokens for the code host, if any. */
  env?: Record<string, string | undefined>;
}

/** Packs and read-only repositories from git URLs (fetched with this machine's git) and from folders. */
export class GitKnowledgeSource implements KnowledgeSource {
  readonly #options: GitKnowledgeSourceOptions;
  constructor(options: GitKnowledgeSourceOptions) {
    this.#options = options;
  }

  async resolve(ref: KnowledgeRef): Promise<string> {
    checkRef(ref);
    if (isFolder(ref.source)) return packHash(readFolder(this.#folder(ref), MAX_PACK_BYTES * 4));
    if (ref.ref && FULL_SHA.test(ref.ref)) return ref.ref;
    const out = await this.#git(['ls-remote', '--', ref.source, ...(ref.ref ? [ref.ref, `${ref.ref}^{}`] : ['HEAD'])], ref.source);
    const lines = out.split('\n').map((l) => l.split('\t')).filter((p): p is [string, string] => p.length === 2);
    const pick = (name: string) => lines.find(([, n]) => n === name)?.[0];
    const want = ref.ref;
    const sha = !want ? pick('HEAD') : (pick(`refs/tags/${want}^{}`) ?? pick(`refs/tags/${want}`) ?? pick(`refs/heads/${want}`) ?? pick(want));
    if (!sha) throw new AdapterError('not_found', `${ref.source} has no ${want ? `branch or tag ${want}` : 'default branch'}`, { adapter: 'git-knowledge', operation: 'resolve' });
    return sha;
  }

  async loadPack(ref: KnowledgeRef, commit: string): Promise<LoadedPack> {
    checkRef(ref);
    const dir = await this.#checkout(ref, commit);
    const at = join(dir, isFolder(ref.source) ? '' : (ref.path ?? ''));
    if (!existsSync(at) || !statSync(at).isDirectory()) throw new AdapterError('not_found', `${ref.path ?? '.'} is not a folder in ${ref.source}`, { adapter: 'git-knowledge', operation: 'load' });
    return readPack(readFolder(at, MAX_PACK_BYTES), { ...ref, commit });
  }

  async materialize(ref: KnowledgeRef, commit: string, into: string): Promise<void> {
    checkRef(ref);
    if (existsSync(into)) throw new AdapterError('conflict', `${into} already exists`, { adapter: 'git-knowledge', operation: 'materialize' });
    const dir = await this.#checkout(ref, commit);
    const at = join(dir, isFolder(ref.source) ? '' : (ref.path ?? ''));
    if (!existsSync(at)) throw new AdapterError('not_found', `${ref.path ?? '.'} is not in ${ref.source}`, { adapter: 'git-knowledge', operation: 'materialize' });
    cpSync(at, into, { recursive: true, filter: (src) => !src.split(/[\\/]/).includes('.git') });
  }

  #folder(ref: KnowledgeRef): string {
    const dir = join(folderOf(ref.source), ref.path ?? '');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new AdapterError('not_found', `${dir} is not a folder`, { adapter: 'git-knowledge', operation: 'resolve' });
    return dir;
  }

  /** The source's files at `commit`: a folder as it is (if it still has that content), or a cached checkout. */
  async #checkout(ref: KnowledgeRef, commit: string): Promise<string> {
    if (isFolder(ref.source)) {
      const dir = this.#folder(ref);
      if (packHash(readFolder(dir, MAX_PACK_BYTES * 4)) !== commit) throw new AdapterError('conflict', `${dir} has changed since it was pinned; run \`factory packs update\``, { adapter: 'git-knowledge', operation: 'load' });
      return dir;
    }
    if (!FULL_SHA.test(commit)) throw new AdapterError('invalid_input', `"${commit}" is not a commit id`, { adapter: 'git-knowledge', operation: 'load' });
    const key = createHash('sha256').update(ref.source.replace(/\.git$/, '')).digest('hex').slice(0, 16);
    const final = join(this.#options.cacheDir, key, commit);
    if (existsSync(join(final, '.done'))) return final;
    const scratch = join(this.#options.cacheDir, key, `.tmp-${randomBytes(6).toString('hex')}`);
    mkdirSync(scratch, { recursive: true });
    try {
      await this.#git(['init', '--quiet', scratch], ref.source);
      try {
        await this.#git(['-C', scratch, 'fetch', '--quiet', '--depth', '1', '--', ref.source, commit], ref.source);
      } catch {
        // Some servers won't hand out a commit by its id: fetch everything, then pick it.
        await this.#git(['-C', scratch, 'fetch', '--quiet', '--', ref.source, '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'], ref.source);
      }
      await this.#git(['-C', scratch, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit], ref.source);
      writeFileSync(join(scratch, '.done'), commit);
      rmSync(final, { recursive: true, force: true });
      renameSync(scratch, final);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return final;
  }

  async #git(args: string[], url: string): Promise<string> {
    const env: Record<string, string | undefined> = { ...process.env, ...this.#options.env, GIT_TERMINAL_PROMPT: '0' };
    const header = authHeader(url, env);
    if (header) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: header });
    try {
      const { stdout } = await run('git', args, { env, maxBuffer: 64 * 1024 * 1024 });
      return stdout.trim();
    } catch (error) {
      const e = error as { stderr?: string; message: string };
      // Never repeat a header back.
      const detail = (e.stderr || e.message).replace(/Authorization:[^\n]*/gi, 'Authorization: …').trim().split('\n').slice(-3).join(' ');
      throw new AdapterError('unavailable', `git ${args.find((a) => !a.startsWith('-') && a !== '-C') ?? ''} failed for ${url}: ${detail}`, { adapter: 'git-knowledge', operation: 'fetch' });
    }
  }
}

function checkRef(ref: KnowledgeRef): void {
  if (!safeSource(ref.source)) throw new AdapterError('invalid_input', `"${ref.source}" is not a source`, { adapter: 'git-knowledge', operation: 'resolve' });
  if (ref.path && !safePath(ref.path)) throw new AdapterError('invalid_input', `${ref.path} is not a folder inside ${ref.source}`, { adapter: 'git-knowledge', operation: 'resolve' });
  if (ref.ref?.startsWith('-')) throw new AdapterError('invalid_input', `"${ref.ref}" is not a ref`, { adapter: 'git-knowledge', operation: 'resolve' });
}

/** A token the code host gave this factory, as git's HTTP header, for that host's URLs only. */
function authHeader(url: string, env: Record<string, string | undefined>): string | undefined {
  const basic = (user: string, token: string) => `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
  if (/^https:\/\/github\.com\//.test(url) && env.GITHUB_TOKEN) return basic('x-access-token', env.GITHUB_TOKEN);
  const gitlab = env.GITLAB_URL?.replace(/\/$/, '') ?? 'https://gitlab.com';
  if (url.startsWith(`${gitlab}/`) && env.GITLAB_TOKEN) return basic('oauth2', env.GITLAB_TOKEN);
  return undefined;
}

// --- pinning ----------------------------------------------------------------------------

const describeRef = (r: KnowledgeRef) => `${r.source}${r.path ? ` (${r.path})` : ''}${r.ref ? ` at ${r.ref}` : ''}`;

/**
 * Resolves every pack the config subscribes to, and every pack those extend, to a commit and a
 * hash; and every read-only repository to a commit. `keep` names packs to leave at their locked
 * commit, when the lock has them.
 */
export async function resolvePacks(config: ProjectConfig, source: KnowledgeSource, previous?: PacksLock, keep: string[] = []): Promise<{ lock: PacksLock; packs: Map<string, LoadedPack> }> {
  const packs: PackLockEntry[] = [];
  const loaded = new Map<string, LoadedPack>();
  const visit = async (ref: KnowledgeRef, via: string | undefined, depth: number, chain: string[]): Promise<void> => {
    if (depth > 8) throw new Error(`${describeRef(ref)}: extends goes more than 8 packs deep`);
    const old = previous?.packs.find((p) => sameSource(p, ref) && (p.ref ?? '') === (ref.ref ?? ''));
    const commit = old && keep.includes(old.name) ? old.commit : await source.resolve(ref);
    const pack = await source.loadPack(ref, commit);
    if (pack.problems.length) throw new Error(`the pack ${describeRef(ref)} has problems:\n  ${pack.problems.join('\n  ')}`);
    const name = pack.manifest.name;
    if (chain.includes(name)) throw new Error(`the pack "${name}" extends itself (${[...chain, name].join(' → ')})`);
    const same = packs.find((p) => p.name === name);
    if (same) {
      if (same.commit !== commit) throw new Error(`two versions of the pack "${name}" are needed (${same.commit.slice(0, 12)} and ${commit.slice(0, 12)}); subscribe to one version`);
      // Subscribed to directly as well as extended: it's the repository's own subscription.
      if (!via && same.via) {
        delete same.via;
        Object.assign(same, { source: ref.source, ...(ref.path ? { path: ref.path } : {}) });
        if (ref.ref) same.ref = ref.ref;
        else delete same.ref;
      }
      return;
    }
    for (const parent of pack.manifest.extends) await visit(parent, name, depth + 1, [...chain, name]);
    packs.push({ name, source: ref.source, ...(ref.path ? { path: ref.path } : {}), ...(ref.ref ? { ref: ref.ref } : {}), commit, hash: packHash(pack.files), ...(via ? { via } : {}) });
    loaded.set(name, pack);
  };
  for (const sub of config.context.packs ?? []) {
    const { appliesTo: _scope, ...ref } = sub;
    await visit(ref, undefined, 0, []);
  }
  const readOnlyRepos: PacksLock['readOnlyRepos'] = {};
  const wanted = [...(config.context.readOnlyRepos ?? []), ...[...loaded.values()].flatMap((p) => p.manifest.readOnlyRepos)];
  for (const r of wanted) {
    if (readOnlyRepos[r.name]) continue;
    const { name, description: _d, ...ref } = r;
    const old = previous?.readOnlyRepos[name];
    const commit = old && sameSource(old, ref) && (old.ref ?? '') === (ref.ref ?? '') && keep.includes(name) ? old.commit : await source.resolve(ref);
    readOnlyRepos[name] = { ...ref, commit };
  }
  return { lock: { packs, readOnlyRepos }, packs: loaded };
}

export const readPacksLock = (repoRoot: string): PacksLock | undefined => parsePacksLock(existsSync(join(repoRoot, PACKS_LOCK)) ? readFileSync(join(repoRoot, PACKS_LOCK), 'utf8') : undefined);

/** Every file in the repository git knows about (for `applies_to` checks). */
async function trackedFiles(repoRoot: string): Promise<string[]> {
  try {
    const { stdout } = await run('git', ['ls-files', '-z'], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * What `factory validate` reports about packs: the lock against the subscriptions, each pack
 * against its locked hash, the layers combined with the repository's own, and the rest.
 */
export async function checkPacks(repoRoot: string, config: ProjectConfig, source: KnowledgeSource | undefined): Promise<{ problems: string[]; notes: string[]; requires: Array<{ pack: string; command: string }>; count: number; checks: string[] }> {
  const problems: string[] = [];
  const notes: string[] = [];
  const requires: Array<{ pack: string; command: string }> = [];
  const subs = config.context.packs ?? [];
  const related = new Set(config.relatedRepos.map((r) => r.replace(/\/$/, '').split('/').pop()));
  for (const r of config.context.readOnlyRepos ?? []) if (related.has(r.name)) problems.push(`context.read_only_repos: "${r.name}" is also in related_repos; a repository is either one the factory changes or one it only reads`);
  const lockText = existsSync(join(repoRoot, PACKS_LOCK)) ? readFileSync(join(repoRoot, PACKS_LOCK), 'utf8') : undefined;
  const lock = parsePacksLock(lockText);
  if (lockText !== undefined && !lock) problems.push(`${PACKS_LOCK} is not valid JSON`);
  if (!subs.length && !(config.context.readOnlyRepos ?? []).length) {
    if (lock?.packs.length) notes.push(`${PACKS_LOCK} lists packs, but context.packs is empty; remove it or run factory packs update`);
    return { problems, notes, requires, count: 0, checks: [] };
  }
  if (!lock) {
    problems.push(`${PACKS_LOCK} is missing: run factory packs update`);
    return { problems, notes, requires, count: 0, checks: [] };
  }
  for (const sub of subs) if (!lock.packs.some((p) => !p.via && sameSource(p, sub) && (p.ref ?? '') === (sub.ref ?? ''))) problems.push(`the pack ${describeRef(sub)} is not in ${PACKS_LOCK} as asked: run factory packs update`);
  for (const p of lock.packs) if (!p.via && !subs.some((s) => sameSource(p, s))) notes.push(`${PACKS_LOCK} still lists the pack "${p.name}", which context.packs no longer names; run factory packs update`);
  for (const r of config.context.readOnlyRepos ?? []) if (!lock.readOnlyRepos[r.name]) problems.push(`the read-only repository "${r.name}" is not in ${PACKS_LOCK}: run factory packs update`);
  if (!source) {
    notes.push('could not fetch the packs to check them');
    return { problems, notes, requires, count: lock.packs.length, checks: [] };
  }
  const layers: LayerContent[] = [];
  const files = await trackedFiles(repoRoot);
  for (const entry of lock.packs) {
    let pack: LoadedPack;
    try {
      pack = await source.loadPack(entry, entry.commit);
    } catch (error) {
      problems.push(`the pack "${entry.name}" could not be fetched: ${(error as Error).message}`);
      continue;
    }
    if (packHash(pack.files) !== entry.hash) problems.push(`the pack "${entry.name}" at ${entry.commit.slice(0, 12)} doesn't match ${PACKS_LOCK}: run factory packs update`);
    for (const p of pack.problems) problems.push(`the pack "${entry.name}": ${p}`);
    const sub = subs.find((s) => sameSource(s, entry));
    const layer = packLayer(pack, { layer: 'pack', pack: entry.name, commit: entry.commit }, sub?.appliesTo ?? []);
    layers.push(layer);
    for (const command of pack.manifest.requires) requires.push({ pack: entry.name, command });
    if (files.length) {
      for (const item of layer.items) {
        if (item.kind !== 'rule' || !item.scope.length) continue;
        if (!files.some((f) => item.scope.every((globs) => globs.some((g) => matchesGlob(f, g))))) notes.push(`${item.id} applies to ${item.scope.map((g) => g.join(', ')).join(' and ')}, which matches no file in this repository`);
      }
    }
  }
  const merged = mergeKnowledge(
    [...layers, repoLayer({ rules: [], prompts: [], skills: listSkills(repoRoot, config), checks: config.verify.agentChecks ?? [], tree: [], readOnlyRepos: config.context.readOnlyRepos ?? [] })],
    config.context.overrides ?? [],
    Object.keys(config.stack.commands).filter((k) => config.stack.commands[k]),
  );
  problems.push(...merged.errors);
  notes.push(...merged.warnings);
  const checks = merged.items.flatMap((c) => (c.kind === 'check' && c.origin.layer !== 'repo' ? [c.check.name] : []));
  for (const c of merged.items) {
    if (c.kind !== 'check' || c.origin.layer === 'repo' || !c.check.blocks) continue;
    if (!c.drill.length) notes.push(`${c.id} is set to block but its pack has no drill cases in drill/${c.check.name}/, so it runs as advisory`);
  }
  return { problems, notes, requires, count: lock.packs.length, checks };
}

/** The repository's own skills that a role or check names, enough to find a clash with a pack's. */
function listSkills(repoRoot: string, config: ProjectConfig): Parameters<typeof repoLayer>[0]['skills'] {
  const names = new Set([...Object.values(config.runtime.roles).flatMap((r) => [...(r?.skills ?? []), ...(r?.alwaysSkills ?? [])]), ...(config.verify.agentChecks ?? []).map((c) => c.skill)]);
  const out: Parameters<typeof repoLayer>[0]['skills'] = [];
  for (const name of names) {
    const dir = join(repoRoot, '.factory', 'skills', name);
    if (!existsSync(join(dir, 'SKILL.md'))) continue;
    out.push({ name, files: readFolder(dir), roles: [], alwaysFor: [] });
  }
  return out;
}

/** The agent checks the project's pinned packs add, after overrides, with their drill cases. */
export async function packDrill(repoRoot: string, config: ProjectConfig, source: KnowledgeSource, org?: KnowledgeRef): Promise<{ checks: AgentCheckConfig[]; files: Map<string, string> }> {
  const lock = readPacksLock(repoRoot);
  const files = new Map<string, string>();
  if (!lock?.packs.length && !org) return { checks: [], files };
  const layers: LayerContent[] = [];
  const loaded = new Map<string, LoadedPack>();
  // The org's pack first, at its newest commit, with what it extends before it, as runs read it.
  const visitOrg = async (ref: KnowledgeRef, depth: number): Promise<void> => {
    if (depth > 8) throw new Error(`${describeRef(ref)}: extends goes more than 8 packs deep`);
    const commit = await source.resolve(ref);
    const pack = await source.loadPack(ref, commit);
    if (loaded.has(pack.manifest.name)) return;
    for (const parent of pack.manifest.extends) await visitOrg(parent, depth + 1);
    loaded.set(pack.manifest.name, pack);
    layers.push(packLayer(pack, { layer: 'org', pack: pack.manifest.name, commit }));
  };
  if (org) await visitOrg(org, 0);
  for (const entry of lock?.packs ?? []) {
    const pack = await source.loadPack(entry, entry.commit);
    loaded.set(entry.name, pack);
    const sub = (config.context.packs ?? []).find((s) => sameSource(s, entry));
    layers.push(packLayer(pack, { layer: 'pack', pack: entry.name, commit: entry.commit }, sub?.appliesTo ?? []));
  }
  const merged = mergeKnowledge(layers, config.context.overrides ?? []);
  const checks: AgentCheckConfig[] = [];
  for (const item of merged.items) {
    if (item.kind !== 'check' || item.origin.layer === 'repo' || (config.verify.agentChecks ?? []).some((c) => c.name === item.check.name)) continue;
    checks.push(item.check);
    const prefix = `drill/${item.check.name}/`;
    for (const f of loaded.get(item.origin.pack ?? '')?.files ?? []) if (f.path.startsWith(prefix)) files.set(`.factory/drill/${item.check.name}/${f.path.slice(prefix.length)}`, f.content);
  }
  return { checks, files };
}

// --- editing factory.yaml ---------------------------------------------------------------

const FACTORY_YAML_PATH = join('.factory', 'factory.yaml');

/** Adds a subscription to `context.packs`, keeping the file's comments and layout. */
export function addSubscription(text: string, sub: KnowledgeRef & { appliesTo?: string[] }): string {
  const doc = parseDocument(text);
  const entry: Record<string, unknown> = { source: sub.source, ...(sub.path ? { path: sub.path } : {}), ...(sub.ref ? { ref: sub.ref } : {}), ...(sub.appliesTo?.length ? { applies_to: sub.appliesTo } : {}) };
  const packs = doc.getIn(['context', 'packs'], true);
  if (isSeq(packs)) packs.add(doc.createNode(entry));
  else if (isMap(doc.get('context', true))) doc.setIn(['context', 'packs'], doc.createNode([entry]));
  else doc.set('context', doc.createNode({ packs: [entry] }));
  return doc.toString({ lineWidth: 0 });
}

/** Removes subscriptions matching `match` from `context.packs`. */
export function removeSubscription(text: string, match: (p: KnowledgeRef) => boolean): { text: string; removed: number } {
  const doc = parseDocument(text);
  const packs = doc.getIn(['context', 'packs'], true);
  if (!isSeq(packs)) return { text, removed: 0 };
  const before = packs.items.length;
  packs.items = packs.items.filter((item) => {
    const v = (item as { toJSON?: () => unknown }).toJSON?.() as KnowledgeRef | undefined;
    return !(v && typeof v.source === 'string' && match(v));
  });
  return { text: doc.toString({ lineWidth: 0 }), removed: before - packs.items.length };
}

/** Sets the `ref` of matching subscriptions. */
export function setSubscriptionRef(text: string, match: (p: KnowledgeRef) => boolean, ref: string): string {
  const doc = parseDocument(text);
  const packs = doc.getIn(['context', 'packs'], true);
  if (!isSeq(packs)) return text;
  for (const item of packs.items) {
    const v = (item as { toJSON?: () => unknown }).toJSON?.() as KnowledgeRef | undefined;
    if (v && typeof v.source === 'string' && match(v) && isMap(item)) item.set('ref', ref);
  }
  return doc.toString({ lineWidth: 0 });
}

// --- factory packs ----------------------------------------------------------------------

export interface PacksIo {
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const USAGE = `factory packs list
factory packs add <git-url | folder> [--path <dir>] [--ref <tag-or-branch>] [--applies-to <glob>]...
factory packs update [<name>...] [--ref <tag-or-branch>]
factory packs remove <name>
`;

function summarise(io: PacksIo, lock: PacksLock, packs: Map<string, LoadedPack>): void {
  for (const entry of lock.packs) {
    const pack = packs.get(entry.name);
    const count = (prefix: string) => pack?.files.filter((f) => f.path.startsWith(prefix) && (prefix !== 'skills/' || f.path.endsWith('/SKILL.md'))).length ?? 0;
    const parts = [
      `${count('rules/')} rule(s)`,
      `${count('skills/')} skill(s)`,
      `${count('prompts/')} prompt addition(s)`,
      `${pack?.manifest.checks.length ?? 0} check(s)`,
      `${pack?.manifest.commands.length ?? 0} command(s)`,
      `${pack?.manifest.readOnlyRepos.length ?? 0} read-only repo(s)`,
    ];
    io.stdout(`${entry.name}${pack?.manifest.version ? ` ${pack.manifest.version}` : ''} @ ${entry.commit.slice(0, 12)}${entry.via ? ` (extended by ${entry.via})` : ''}: ${parts.join(', ')}\n`);
    const scripts = pack?.files.filter((f) => f.path.startsWith('skills/') && (/\.(sh|py|js|ts|rb|pl)$/.test(f.path) || /^#!/.test(f.content))) ?? [];
    if (scripts.length) io.stdout(`  It has ${scripts.length} script(s) an agent may run inside the sandbox: ${scripts.map((f) => f.path).join(', ')}. Read them before you commit.\n`);
    for (const c of pack?.manifest.commands ?? []) io.stdout(`  Verify will run \`${c.command}\` (${c.name}) on every change.\n`);
  }
  const repos = Object.entries(lock.readOnlyRepos);
  if (repos.length) io.stdout(`Read-only repositories: ${repos.map(([n, r]) => `${n} @ ${r.commit.slice(0, 12)}`).join(', ')}\n`);
}

export async function packsCommand(args: string[], io: PacksIo, repoRoot: string, config: ProjectConfig, source: KnowledgeSource): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { path: { type: 'string' }, ref: { type: 'string' }, 'applies-to': { type: 'string', multiple: true } } });
  const yamlPath = join(repoRoot, FACTORY_YAML_PATH);
  const previous = readPacksLock(repoRoot);
  const save = (lock: PacksLock) => writeFileSync(join(repoRoot, PACKS_LOCK), formatPacksLock(lock));
  const withPacks = (packs: ProjectConfig['context']['packs']): ProjectConfig => {
    const { packs: _old, ...context } = config.context;
    return { ...config, context: { ...context, ...(packs?.length ? { packs } : {}) } };
  };
  try {
    switch (sub) {
      case 'list': {
        if (!previous || (!previous.packs.length && !Object.keys(previous.readOnlyRepos).length)) {
          io.stdout(`No packs: ${PACKS_LOCK} lists none.\n`);
          return 0;
        }
        const packs = new Map<string, LoadedPack>();
        for (const e of previous.packs) packs.set(e.name, await source.loadPack(e, e.commit).catch(() => undefined as unknown as LoadedPack));
        summarise(io, previous, packs);
        return 0;
      }
      case 'add': {
        const where = positionals[0];
        if (!where || positionals.length > 1) throw new Error('add takes one source: a git URL or a folder');
        const folder = !/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/.test(where) && !where.endsWith('.git');
        const sourceText = folder ? (isAbsolute(where) ? where : join(io.cwd, where)) : where;
        const subscription = { source: sourceText, ...(values.path ? { path: values.path } : {}), ...(values.ref ? { ref: values.ref } : {}), ...(values['applies-to']?.length ? { appliesTo: values['applies-to'] } : {}) };
        if ((config.context.packs ?? []).some((p) => sameSource(p, subscription))) throw new Error(`context.packs already has ${describeRef(subscription)}; change its ref with factory packs update --ref`);
        const next = withPacks([...(config.context.packs ?? []), subscription]);
        const { lock, packs } = await resolvePacks(next, source, previous, [...(previous?.packs.map((p) => p.name) ?? []), ...Object.keys(previous?.readOnlyRepos ?? {})]);
        writeFileSync(yamlPath, addSubscription(readFileSync(yamlPath, 'utf8'), subscription));
        save(lock);
        summarise(io, lock, packs);
        if (folder) io.stdout(`\n${sourceText} is a folder on this machine: fine for trying a pack, but a factory elsewhere can't read it. Publish it to a git repository before the team relies on it.\n`);
        io.stdout(`\nAdded to context.packs in ${FACTORY_YAML_PATH} and pinned in ${PACKS_LOCK}. Nothing is committed: run factory validate, review, and commit. It takes effect once merged; changes under .factory/ always wait for a person.\n`);
        return 0;
      }
      case 'update': {
        let text = readFileSync(yamlPath, 'utf8');
        let next = config;
        const names = positionals;
        if (values.ref) {
          if (names.length !== 1) throw new Error('--ref needs exactly one pack name');
          const entry = previous?.packs.find((p) => p.name === names[0] && !p.via);
          if (!entry) throw new Error(`no pack "${names[0]}" that this repository subscribes to in ${PACKS_LOCK}`);
          text = setSubscriptionRef(text, (p) => sameSource(p, entry), values.ref);
          next = withPacks((config.context.packs ?? []).map((p) => (sameSource(p, entry) ? { ...p, ref: values.ref! } : p)));
        }
        // Named packs move to their ref's newest commit; the rest stay where they are.
        const keep = names.length ? [...(previous?.packs.map((p) => p.name) ?? []), ...Object.keys(previous?.readOnlyRepos ?? {})].filter((n) => !names.includes(n)) : [];
        const { lock, packs } = await resolvePacks(next, source, previous, keep);
        for (const n of names) if (!lock.packs.some((p) => p.name === n) && !lock.readOnlyRepos[n]) throw new Error(`no pack or read-only repository "${n}"`);
        const moved = lock.packs.filter((p) => previous?.packs.find((o) => o.name === p.name)?.commit !== p.commit);
        if (values.ref) writeFileSync(yamlPath, text);
        save(lock);
        summarise(io, lock, packs);
        io.stdout(moved.length ? `\nMoved: ${moved.map((p) => `${p.name} → ${p.commit.slice(0, 12)}`).join(', ')}. Review the change (git diff ${PACKS_LOCK}) and commit it.\n` : `\nEvery pack is already at its newest commit for its ref.\n`);
        return 0;
      }
      case 'remove': {
        const name = positionals[0];
        const entry = previous?.packs.find((p) => p.name === name && !p.via);
        if (!name || !entry) throw new Error(`no pack "${name ?? ''}" that this repository subscribes to in ${PACKS_LOCK}`);
        const { text, removed } = removeSubscription(readFileSync(yamlPath, 'utf8'), (p) => sameSource(p, entry));
        if (!removed) throw new Error(`context.packs in ${FACTORY_YAML_PATH} doesn't name ${describeRef(entry)}`);
        writeFileSync(yamlPath, text);
        const next = withPacks((config.context.packs ?? []).filter((p) => !sameSource(p, entry)));
        const { lock } = await resolvePacks(next, source, previous, [...previous!.packs.map((p) => p.name), ...Object.keys(previous!.readOnlyRepos)]);
        save(lock);
        io.stdout(`Removed ${name} from context.packs and ${PACKS_LOCK}. Review and commit.\n`);
        return 0;
      }
      default:
        io.stderr(USAGE);
        return 2;
    }
  } catch (error) {
    io.stderr(`factory packs: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
