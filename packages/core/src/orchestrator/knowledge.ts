// Knowledge from more than one place: the repository's own `.factory/`, the packs it subscribes to,
// and the org's layer. Each source becomes a layer of items (rules, skills, prompt additions,
// checks, commands, read-only repositories, a summary); the layers are combined, and each agent
// run is given the part that fits its role and its task.
//
// Combining is additive. Rules and prompt additions from every layer are all kept. Skills, checks,
// commands and read-only repositories share one name space each, so two layers defining the same
// name is an error, never one silently replacing the other: the repository settles it by listing
// the item it doesn't want under `context.overrides`. An item a pack marks `required` can't be
// overridden.
//
// Pure: no I/O. The orchestrator reads the files and writes what is given into the sandbox.

import { matchesGlob } from 'node:path';
import { AGENT_ROLES, type AgentRole, type KnowledgeRef, type LoadedPack } from '@cradleworks/interfaces';
import type { AgentCheckConfig } from '../config/types.ts';
import { DEFAULT_CONTEXT_BUDGET_BYTES, sha256, type ContextFile } from './context-pack.ts';
import { parseSkill, skillHash, skillsPrompt, type GivenSkill, type SkillFile, type SkillManifest } from './skills.ts';

export const PACKS_LOCK = '.factory/packs.lock';
/** Under the sandbox's reference folder. */
export const PACKS_SUBDIR = 'packs';
export const READ_ONLY_SUBDIR = 'read-only-repos';
export const RULES_SUBDIR = 'rules';
export const SKILLS_SUBDIR = 'skills';

export type Layer = 'org' | 'pack' | 'repo';

export interface Origin {
  layer: Layer;
  /** The pack's name, for org and pack layers. */
  pack?: string;
  commit?: string;
}

/** Globs a file must match, one list per level that set some (subscription, pack, item): every list must match. */
export type Scope = string[][];

interface ItemBase {
  /** Where it came from, as people name it in `overrides`: `java-service/rules/http.md`, `.factory/rules/x.md`. */
  id: string;
  origin: Origin;
  /** The roles it is for; undefined = every role. */
  roles?: AgentRole[];
  scope: Scope;
  required: boolean;
}

export interface RuleItem extends ItemBase {
  kind: 'rule';
  /** The levels of `scope` set by the subscription or the pack, not by the rule itself: whether the pack fits the repository. */
  packScope?: Scope;
  /** Under the reference folder. */
  path: string;
  content: string;
  description?: string;
}

export interface SkillItem extends ItemBase {
  kind: 'skill';
  name: string;
  files: SkillFile[];
  manifest: SkillManifest;
  hash: string;
  lock: 'ok' | 'mismatch' | 'unlocked';
  /** Roles whose prompt gets its SKILL.md whole. */
  alwaysFor: AgentRole[];
  /** For the repository's skills: where each role's config lists it, to keep that order. */
  orderFor?: Partial<Record<AgentRole, number>>;
}

export interface PromptItem extends ItemBase {
  kind: 'prompt';
  role: AgentRole;
  path: string;
  text: string;
}

export interface CheckItem extends ItemBase {
  kind: 'check';
  check: AgentCheckConfig;
  /** Its drill cases' files, as `.factory/drill/<name>/…` paths. */
  drill: string[];
}

export interface CommandItem extends ItemBase {
  kind: 'command';
  name: string;
  command: string;
}

export interface RepoItem extends ItemBase {
  kind: 'repo';
  name: string;
  ref: KnowledgeRef;
  description?: string;
}

export type KnowledgeItem = RuleItem | SkillItem | PromptItem | CheckItem | CommandItem | RepoItem;

export interface LayerContent {
  origin: Origin;
  items: KnowledgeItem[];
  /** A pack's `summary.md`. */
  summary?: string;
  /** Commands the pack needs in the image. */
  requires?: string[];
  problems?: string[];
}

export interface Knowledge {
  items: KnowledgeItem[];
  summaries: Array<{ pack: string; origin: Origin; text: string }>;
  layers: Array<{ origin: Origin; requires: string[]; problems: string[] }>;
  /** Inherited items left out because the repository listed them under `overrides`. */
  overridden: string[];
  /** Problems that stop the run: two layers defining one name, an override of a required item. */
  errors: string[];
  /** Overrides that matched nothing. */
  warnings: string[];
}

// --- front matter -----------------------------------------------------------------------

export interface FrontMatter {
  roles?: AgentRole[];
  appliesTo?: string[];
  required?: boolean;
  always?: boolean;
  description?: string;
  body: string;
}

/** A Markdown file's optional front matter: `roles`, `applies_to`, `required`, `always`, `description`. */
export function parseFrontMatter(text: string): FrontMatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { body: text };
  const out: FrontMatter = { body: m[2]! };
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const raw = kv[2]!.trim();
    const list = () => raw.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);
    if (key === 'roles') out.roles = list().filter((r): r is AgentRole => (AGENT_ROLES as readonly string[]).includes(r));
    else if (key === 'applies_to') out.appliesTo = list();
    else if (key === 'required') out.required = raw === 'true';
    else if (key === 'always') out.always = raw === 'true';
    else if (key === 'description') out.description = raw.replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** One line saying what a rule is about: its description, else its first heading or line. */
function describeRule(content: string, given?: string): string {
  if (given) return given;
  const body = parseFrontMatter(content).body;
  const line = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
  const text = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '');
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

// --- layers -----------------------------------------------------------------------------

export const originLabel = (o: Origin): string | undefined =>
  o.layer === 'repo' ? undefined : `${o.layer}:${o.pack ?? '?'}${o.commit ? `@${o.commit.replace(/^[a-z0-9]+:/, '').slice(0, 12)}` : ''}`;

/** The repository's own `.factory/`: what the factory gave agents before packs. */
export function repoLayer(input: {
  rules: Array<{ path: string; content: string }>;
  prompts: Array<{ role: AgentRole; path: string; text: string }>;
  skills: Array<{ name: string; files: SkillFile[]; lockHash?: string; roles: AgentRole[]; alwaysFor: AgentRole[]; orderFor?: Partial<Record<AgentRole, number>> }>;
  checks: AgentCheckConfig[];
  /** The base tree, to find each check's drill cases. */
  tree: string[];
  readOnlyRepos: Array<KnowledgeRef & { name: string; description?: string }>;
}): LayerContent {
  const origin: Origin = { layer: 'repo' };
  const items: KnowledgeItem[] = [];
  for (const r of input.rules) items.push({ kind: 'rule', id: r.path, origin, scope: [], required: false, path: `${RULES_SUBDIR}/${r.path}`, content: r.content });
  for (const p of input.prompts) items.push({ kind: 'prompt', id: p.path, origin, roles: [p.role], scope: [], required: false, role: p.role, path: p.path, text: p.text });
  const problems: string[] = [];
  for (const s of input.skills) {
    const manifest = parseSkill(s.files.find((f) => f.path === 'SKILL.md')?.content ?? '');
    if (!manifest) {
      problems.push(`skill "${s.name}" has no readable SKILL.md`);
      continue;
    }
    const hash = skillHash(s.files);
    items.push({ kind: 'skill', id: `.factory/skills/${s.name}`, origin, roles: s.roles, scope: [], required: false, name: s.name, files: s.files, manifest, hash, lock: s.lockHash === undefined ? 'unlocked' : s.lockHash === hash ? 'ok' : 'mismatch', alwaysFor: s.alwaysFor, ...(s.orderFor ? { orderFor: s.orderFor } : {}) });
  }
  for (const c of input.checks) {
    const prefix = `.factory/drill/${c.name}/`;
    items.push({ kind: 'check', id: `checks/${c.name}`, origin, scope: [], required: false, check: c, drill: input.tree.filter((p) => p.startsWith(prefix)) });
  }
  for (const r of input.readOnlyRepos) {
    const { name, description, ...ref } = r;
    items.push({ kind: 'repo', id: `read_only_repos/${name}`, origin, scope: [], required: false, name, ref, ...(description ? { description } : {}) });
  }
  return { origin, items, problems };
}

/** A loaded pack as a layer. `scope` is the subscription's `applies_to`, if it set one. */
export function packLayer(pack: LoadedPack, origin: Origin, scope: string[] = []): LayerContent {
  const name = pack.manifest.name;
  const base: Scope = [scope, pack.manifest.appliesTo].filter((g) => g.length > 0);
  const items: KnowledgeItem[] = [];
  const problems = [...pack.problems];
  const files = [...pack.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of files.filter((f) => f.path.startsWith('rules/') && f.path.endsWith('.md'))) {
    const fm = parseFrontMatter(f.content);
    items.push({
      kind: 'rule',
      id: `${name}/${f.path}`,
      origin,
      ...(fm.roles?.length ? { roles: fm.roles } : {}),
      scope: fm.appliesTo?.length ? [...base, fm.appliesTo] : base,
      ...(fm.appliesTo?.length ? {} : { packScope: base }),
      required: fm.required === true,
      path: `${PACKS_SUBDIR}/${name}/${f.path}`,
      content: f.content,
      description: describeRule(f.content, fm.description),
    });
  }
  const skillNames = [...new Set(files.filter((f) => /^skills\/[^/]+\//.test(f.path)).map((f) => f.path.split('/')[1]!))];
  for (const skill of skillNames) {
    const prefix = `skills/${skill}/`;
    const skillFiles = files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ path: f.path.slice(prefix.length), content: f.content }));
    const text = skillFiles.find((f) => f.path === 'SKILL.md')?.content ?? '';
    const manifest = parseSkill(text);
    if (!manifest) {
      problems.push(`skill "${skill}" has no SKILL.md with a name and description`);
      continue;
    }
    const fm = parseFrontMatter(text);
    const roles = fm.roles?.length ? fm.roles : undefined;
    items.push({
      kind: 'skill',
      id: `${name}/skills/${skill}`,
      origin,
      ...(roles ? { roles } : {}),
      scope: fm.appliesTo?.length ? [...base, fm.appliesTo] : base,
      required: fm.required === true,
      name: skill,
      files: skillFiles,
      manifest,
      hash: skillHash(skillFiles),
      lock: 'ok',
      alwaysFor: fm.always || fm.required ? [...(roles ?? AGENT_ROLES)] : [],
    });
  }
  for (const f of files.filter((f) => /^prompts\/[^/]+\.md$/.test(f.path))) {
    const role = f.path.slice('prompts/'.length, -'.md'.length);
    if (!(AGENT_ROLES as readonly string[]).includes(role)) {
      problems.push(`${f.path} is not for a role (${AGENT_ROLES.join(', ')})`);
      continue;
    }
    if (!f.content.trim()) continue;
    items.push({ kind: 'prompt', id: `${name}/${f.path}`, origin, roles: [role as AgentRole], scope: base, required: false, role: role as AgentRole, path: `${name}/${f.path}`, text: f.content });
  }
  for (const c of pack.manifest.checks) {
    const prefix = `drill/${c.name}/`;
    items.push({
      kind: 'check',
      id: `${name}/checks/${c.name}`,
      origin,
      scope: base,
      required: c.required === true,
      check: { name: c.name, skill: c.skill, blocks: c.blocks ?? false, maxShare: c.maxShare ?? 0.25, ...(c.agent ? { agent: c.agent } : {}), ...(c.model ? { model: c.model } : {}) },
      drill: files.filter((f) => f.path.startsWith(prefix)).map((f) => `.factory/drill/${c.name}/${f.path.slice(prefix.length)}`),
    });
  }
  for (const c of pack.manifest.commands) items.push({ kind: 'command', id: `${name}/commands/${c.name}`, origin, scope: base, required: c.required === true, name: c.name, command: c.command });
  for (const r of pack.manifest.readOnlyRepos) {
    const { name: repo, description, ...ref } = r;
    items.push({ kind: 'repo', id: `${name}/read_only_repos/${repo}`, origin, scope: base, required: false, name: repo, ref, ...(description ? { description } : {}) });
  }
  const summary = files.find((f) => f.path === 'summary.md')?.content.trim();
  return { origin, items, ...(summary ? { summary } : {}), requires: pack.manifest.requires, problems };
}

// --- combining --------------------------------------------------------------------------

/** The name an item holds in its kind's one name space; undefined for kinds that only add. */
function slot(item: KnowledgeItem): string | undefined {
  switch (item.kind) {
    case 'skill':
      return `skill "${item.name}"`;
    case 'check':
      return `check "${item.check.name}"`;
    case 'command':
      return `command "${item.name}"`;
    case 'repo':
      return `read-only repo "${item.name}"`;
    default:
      return undefined;
  }
}

const layerName = (o: Origin) => (o.layer === 'repo' ? 'this repository' : `${o.layer === 'org' ? 'the org pack' : 'pack'} "${o.pack}"`);

/**
 * Combines the layers, most general first (org, then packs in lock order, then the repository).
 * `stackCommands` are the project's own command names, which a pack's command may not reuse.
 */
export function mergeKnowledge(layers: LayerContent[], overrides: string[] = [], stackCommands: string[] = []): Knowledge {
  const wanted = new Set(overrides);
  const used = new Set<string>();
  const errors: string[] = [];
  const overridden: string[] = [];
  const items: KnowledgeItem[] = [];
  const holders = new Map<string, KnowledgeItem>();
  for (const name of stackCommands) holders.set(`command "${name}"`, { kind: 'command', id: `stack.${name}`, origin: { layer: 'repo' }, scope: [], required: false, name, command: '' });
  for (const layer of layers) {
    for (const item of layer.items) {
      if (item.origin.layer !== 'repo' && wanted.has(item.id)) {
        used.add(item.id);
        if (item.required) errors.push(`${item.id} is required by ${layerName(item.origin)} and can't be overridden`);
        else {
          overridden.push(item.id);
          continue;
        }
      }
      const key = slot(item);
      if (key) {
        const holder = holders.get(key);
        if (holder) {
          errors.push(`${key} is defined by both ${layerName(holder.origin)} (${holder.id}) and ${layerName(item.origin)} (${item.id}); list the one you don't want under context.overrides`);
          continue;
        }
        holders.set(key, item);
      }
      items.push(item);
    }
  }
  const warnings = overrides.filter((o) => !used.has(o)).map((o) => `context.overrides: "${o}" matches no item from a pack`);
  return {
    items,
    summaries: layers.flatMap((l) => (l.summary && l.origin.pack ? [{ pack: l.origin.pack, origin: l.origin, text: l.summary }] : [])),
    layers: layers.map((l) => ({ origin: l.origin, requires: l.requires ?? [], problems: l.problems ?? [] })),
    overridden,
    errors,
    warnings,
  };
}

/** Pack commands, after the project's own; pack checks, after the project's own. */
export function effectiveVerify(knowledge: Knowledge): { commands: Array<[string, string]>; checks: Array<AgentCheckConfig & { drill: string[]; origin: Origin }> } {
  return {
    commands: knowledge.items.filter((i): i is CommandItem => i.kind === 'command').map((c) => [c.name, c.command]),
    checks: knowledge.items.filter((i): i is CheckItem => i.kind === 'check').map((c) => ({ ...c.check, drill: c.drill, origin: c.origin })),
  };
}

// --- what one run is given --------------------------------------------------------------

export interface Selection {
  role: AgentRole;
  /** An agent check: only its skill, whole, and none of the role's own skills or additions. */
  check?: AgentCheckConfig;
  /** What the plan chose for this task, and what a reviewer or check cited: `skill:x`, `rule:<id>`, `repo:x`. */
  uses?: string[];
  /** Files the change touches, when known (Verify): rules about other files go to the index. */
  changedFiles?: string[];
  /**
   * The repository's files, when the change isn't known yet: a pack whose `applies_to` matches one
   * of them fits the repository, and its rules with no `applies_to` of their own are read first.
   */
  repoFiles?: string[];
}

/** What a run is given, ready to write into the sandbox and the prompt. */
export interface GivenKnowledge {
  files: ContextFile[];
  dropped: string[];
  budgetBytes: number;
  /** Rules to read before starting, with their content, to copy into the reference folder. */
  rules: RuleItem[];
  /** Rules copied too, but listed only by what they cover. */
  ruleIndex: RuleItem[];
  skills: Array<{ item: SkillItem; load: 'on-demand' | 'always' }>;
  prompts: PromptItem[];
  repos: Array<{ item: RepoItem; selected: boolean }>;
  summaries: Knowledge['summaries'];
  /** For the planner: every item it may name in a task's `uses`. */
  catalogue: string[];
  /** A reviewer or check given pack rules: told it may name the rule a finding breaks. */
  cite?: boolean;
}

/** Whether one of `files` matches every level of the scope. */
export function scopeMatches(scope: Scope, files: string[]): boolean {
  return files.some((f) => scope.every((globs) => globs.some((g) => matchesGlob(f, g))));
}

const forRole = (item: KnowledgeItem, role: AgentRole) => !item.roles || item.roles.includes(role);
const scopeText = (scope: Scope) => scope.map((g) => g.join(', ')).join(' and ');

export const usesId = (item: KnowledgeItem): string | undefined =>
  item.kind === 'skill' ? `skill:${item.name}` : item.kind === 'repo' ? `repo:${item.name}` : item.kind === 'rule' ? `rule:${item.id}` : undefined;

/** The line the planner sees for an item it may choose. */
function catalogueLine(item: KnowledgeItem): string | undefined {
  const id = usesId(item);
  if (!id) return undefined;
  const what = item.kind === 'skill' ? item.manifest.description : item.kind === 'repo' ? (item.description ?? 'a repository to read') : item.kind === 'rule' ? (item.description ?? describeRule(item.content)) : '';
  const roles = item.roles ? ` [${item.roles.join(', ')}]` : '';
  const scope = item.scope.length ? ` (for ${scopeText(item.scope)})` : '';
  return `- ${id}: ${what}${roles}${scope}`;
}

export function selectKnowledge(knowledge: Knowledge, sel: Selection, sandboxRoot: string, budgetBytes = DEFAULT_CONTEXT_BUDGET_BYTES): GivenKnowledge {
  const uses = new Set(sel.uses ?? []);
  const role = sel.role;
  const all = knowledge.items;

  type Candidate = { rank: number; bytes: number; required: boolean; file: ContextFile; apply: () => void };
  const out: GivenKnowledge = { files: [], dropped: [], budgetBytes, rules: [], ruleIndex: [], skills: [], prompts: [], repos: [], summaries: [], catalogue: [] };
  const candidates: Candidate[] = [];
  const label = (o: Origin) => originLabel(o);
  const fileOf = (path: string, bytes: number, hash: string, kind: ContextFile['kind'], o: Origin, extra: Partial<ContextFile> = {}): ContextFile => ({
    path,
    bytes,
    sha256: hash,
    kind,
    ...extra,
    ...(label(o) ? { origin: label(o)! } : {}),
  });

  // Prompt additions: the repository's first (a team that wrote one means it), then the rest in layer order.
  if (!sel.check) {
    const prompts = all.filter((i): i is PromptItem => i.kind === 'prompt' && i.role === role);
    const ordered = [...prompts.filter((p) => p.origin.layer === 'repo'), ...prompts.filter((p) => p.origin.layer !== 'repo')];
    for (const p of ordered) {
      const bytes = Buffer.byteLength(p.text);
      candidates.push({ rank: p.origin.layer === 'repo' ? 0 : 1, bytes, required: false, file: fileOf(p.path, bytes, sha256(p.text), 'prompt', p.origin), apply: () => out.prompts.push(p) });
    }
  }

  // Skills.
  const skills = sel.check
    ? all.filter((i): i is SkillItem => i.kind === 'skill' && i.name === sel.check!.skill).map((item) => ({ item, load: 'always' as const }))
    : all
        .filter((i): i is SkillItem => i.kind === 'skill' && forRole(i, role))
        .map((item) => ({ item, load: item.alwaysFor.includes(role) || item.required || uses.has(`skill:${item.name}`) ? ('always' as const) : ('on-demand' as const) }));
  // The repository's own skills fill the budget in the order this role lists them.
  const roleOrder = (i: SkillItem) => (i.origin.layer === 'repo' ? (i.orderFor?.[role] ?? 0) : 0);
  skills.sort((a, b) => roleOrder(a.item) - roleOrder(b.item));
  for (const s of skills) {
    const given: GivenSkill = { name: s.item.name, description: s.item.manifest.description, load: s.load, readAt: `${sandboxRoot}/${SKILLS_SUBDIR}/${s.item.name}`, body: s.item.manifest.body };
    const bytes = Buffer.byteLength(skillsPrompt([given]));
    const chosen = uses.has(`skill:${s.item.name}`) || s.item.required || !!sel.check;
    candidates.push({
      rank: chosen ? 1 : s.item.origin.layer === 'repo' ? 2 : 3,
      bytes,
      required: s.item.required,
      file: fileOf(s.item.origin.layer === 'repo' ? `.factory/skills/${s.item.name}` : s.item.id, bytes, s.item.hash, 'skill', s.item.origin, { load: s.load, lock: s.item.lock }),
      apply: () => out.skills.push(s),
    });
  }

  // Rules: read first when they are the repository's own, required, chosen for the task, or about
  // everything (or, when the changed files are known, about one of them; before that, from a pack
  // that fits the repository and with no scope of their own). The rest go in an index.
  for (const r of all.filter((i): i is RuleItem => i.kind === 'rule' && forRole(i, role))) {
    const chosen = uses.has(`rule:${r.id}`) || r.required;
    const fitsRepo = sel.changedFiles === undefined && sel.repoFiles !== undefined && !!r.packScope?.length && scopeMatches(r.packScope, sel.repoFiles);
    const relevant = r.scope.length === 0 || fitsRepo || (sel.changedFiles !== undefined && scopeMatches(r.scope, sel.changedFiles));
    if (r.origin.layer === 'repo' || chosen || relevant) {
      const bytes = Buffer.byteLength(r.content);
      candidates.push({ rank: chosen ? 1 : r.origin.layer === 'repo' ? 4 : 5, bytes, required: r.required, file: fileOf(r.id, bytes, sha256(r.content), 'rule', r.origin), apply: () => out.rules.push(r) });
    } else {
      const bytes = Buffer.byteLength(indexLine(r, sandboxRoot));
      candidates.push({ rank: 6, bytes, required: false, file: fileOf(r.id, bytes, sha256(r.content), 'rule', r.origin, { listed: 'index' }), apply: () => out.ruleIndex.push(r) });
    }
  }

  // Read-only repositories: always offered by name; the task's chosen ones are said to be for it.
  for (const r of all.filter((i): i is RepoItem => i.kind === 'repo' && forRole(i, role))) {
    const selected = uses.has(`repo:${r.name}`);
    const bytes = Buffer.byteLength(repoLine({ item: r, selected }, sandboxRoot));
    candidates.push({ rank: selected ? 1 : 6, bytes, required: false, file: fileOf(r.id, bytes, sha256(JSON.stringify(r.ref)), 'repo', r.origin), apply: () => out.repos.push({ item: r, selected }) });
  }

  // What the packs give, for the roles that shape the work.
  if (role === 'specifier' || role === 'planner') {
    for (const s of knowledge.summaries) {
      const bytes = Buffer.byteLength(s.text);
      candidates.push({ rank: 3, bytes, required: false, file: fileOf(`${s.pack}/summary.md`, bytes, sha256(s.text), 'summary', s.origin), apply: () => out.summaries.push(s) });
    }
  }
  // Only with packs: a repository's own items are already given to the roles its config names.
  if (role === 'planner' && knowledge.layers.some((l) => l.origin.layer !== 'repo')) {
    for (const item of all.filter((i) => !(i.kind === 'rule' && i.origin.layer === 'repo'))) {
      const line = catalogueLine(item);
      if (line) out.catalogue.push(line);
    }
  }

  // Fill the budget in rank order (stable within a rank); a required item that doesn't fit is an error.
  let used = 0;
  const sorted = candidates.map((c, i) => ({ c, i })).sort((a, b) => a.c.rank - b.c.rank || a.i - b.i).map(({ c }) => c);
  const missing: string[] = [];
  for (const c of sorted) {
    if (used + c.bytes > budgetBytes) {
      if (c.required) missing.push(c.file.path);
      out.dropped.push(c.file.path);
      continue;
    }
    used += c.bytes;
    out.files.push(c.file);
    c.apply();
  }
  if (missing.length) throw new Error(`required context doesn't fit the ${budgetBytes}-byte budget: ${missing.join(', ')}`);
  // Keep each list in the order the layers gave it, not the budget's.
  const order = new Map(all.map((item, i) => [item, i]));
  const byLayer = <T extends KnowledgeItem>(a: T, b: T) => order.get(a)! - order.get(b)!;
  out.rules.sort(byLayer);
  out.ruleIndex.sort(byLayer);
  const skillOrder = (s: SkillItem) => (s.origin.layer === 'repo' ? (s.orderFor?.[role] ?? 0) : 1e6 + order.get(s)!);
  out.skills.sort((a, b) => skillOrder(a.item) - skillOrder(b.item));
  out.repos.sort((a, b) => byLayer(a.item, b.item));
  if ((role === 'reviewer' || sel.check) && [...out.rules, ...out.ruleIndex].some((r) => r.origin.layer !== 'repo')) out.cite = true;
  return out;
}

// --- the prompt -------------------------------------------------------------------------

function indexLine(r: RuleItem, root: string): string {
  return `- ${root}/${r.path}: ${r.description ?? describeRule(r.content)}${r.scope.length ? ` (for ${scopeText(r.scope)})` : ''}`;
}

function repoLine(r: { item: RepoItem; selected: boolean }, root: string): string {
  return `- ${r.item.name}${r.selected ? ' (chosen for this task: read it before you start)' : ''}: ${r.item.description ?? 'a repository to read'}, in ${root}/${READ_ONLY_SUBDIR}/${r.item.name}`;
}

/** The parts of the prompt packs add after the role prompt and before the skills. */
export function knowledgePrompt(given: GivenKnowledge, root: string): string {
  const parts: string[] = [];
  if (given.ruleIndex.length) {
    parts.push(['More rules from the team\'s packs. Read one before you change, review or test files it covers:', ...given.ruleIndex.map((r) => indexLine(r, root))].join('\n'));
  }
  if (given.repos.length) {
    parts.push(['Repositories to read, never change: copy their patterns, names and usage rather than guessing them.', ...given.repos.map((r) => repoLine(r, root))].join('\n'));
  }
  if (given.summaries.length) {
    parts.push(['## What the team\'s packs provide', '', 'Prefer what these give you over building your own.', ...given.summaries.map((s) => `\n### ${s.pack}\n\n${s.text}`)].join('\n'));
  }
  if (given.catalogue.length) {
    parts.push(
      [
        "## The team's knowledge you can choose from",
        '',
        'Give each task a "uses" list naming the items below that its implementer, tester and reviewer should follow: a skill for the kind of work, a rule for the files it changes, a repository to copy patterns from, e.g. "uses": ["skill:add-endpoint", "repo:sample-service"]. Name only items from this list, by the id before the colon-separated description; leave "uses" empty when none apply.',
        ...given.catalogue,
      ].join('\n'),
    );
  }
  if (given.cite) {
    parts.push(
      'When a reason comes from one of the rules above, you may give it as an object instead of a string, so the implementer is pointed at that rule: {"reason": "…", "rule": "<the rule\'s path>", "file": "<the file it concerns>"}. Plain strings still work.',
    );
  }
  return parts.join('\n\n');
}

/** The role prompt, then what packs add, then the skills, then the prompt additions. */
export function withKnowledge(rolePrompt: string, given: GivenKnowledge, root: string): string {
  const skills = skillsPrompt(given.skills.map((s) => ({ name: s.item.name, description: s.item.manifest.description, load: s.load, readAt: `${root}/${SKILLS_SUBDIR}/${s.item.name}`, body: s.item.manifest.body })));
  let out = [rolePrompt, knowledgePrompt(given, root), skills].filter(Boolean).join('\n\n');
  for (const p of given.prompts) {
    const who = p.origin.layer === 'repo' ? "This project's team adds" : `The team's pack "${p.origin.pack}" adds`;
    out = `${out}\n\n${who} these instructions for your role (from ${p.path}). Follow them, unless they conflict with the instructions above; those come first:\n\n${p.text.trim()}`;
  }
  return out;
}

/** Which of the given rules, skills and repositories the agent's tool calls read, by their paths. */
/**
 * Which listed pack rules and read-only repositories the agent opened, from its tool calls.
 * Pack rules given in full are named apart: their text is in the instructions, so there was
 * nothing to open.
 */
export function knowledgeOpened(toolInputs: unknown[], root: string, given: GivenKnowledge): { given: string[]; offered: string[]; opened: string[] } {
  const text = toolInputs.map((i) => (typeof i === 'string' ? i : JSON.stringify(i ?? ''))).join('\n');
  const offered: Array<{ id: string; path: string }> = [
    ...given.ruleIndex.map((r) => ({ id: `rule:${r.id}`, path: `${root}/${r.path}` })),
    ...given.repos.map((r) => ({ id: `repo:${r.item.name}`, path: `${root}/${READ_ONLY_SUBDIR}/${r.item.name}` })),
  ];
  return {
    given: given.rules.filter((r) => r.origin.layer !== 'repo').map((r) => `rule:${r.id}`),
    offered: offered.map((o) => o.id),
    opened: offered.filter((o) => text.includes(o.path)).map((o) => o.id),
  };
}

/** A cited rule, as the reviewer wrote it (a path in the reference folder, or an id), as a `uses` id. */
export function citedRule(cited: string, knowledge: Knowledge, root: string): string | undefined {
  const c = cited.trim().replace(/^rule:/, '');
  const rule = knowledge.items.find((i): i is RuleItem => i.kind === 'rule' && (i.id === c || `${root}/${i.path}` === c || i.path === c || c.endsWith(`/${i.path}`)));
  return rule ? `rule:${rule.id}` : undefined;
}

// --- packs.lock -------------------------------------------------------------------------

/** One pack in `.factory/packs.lock`: what was asked for, and what it resolved to. */
export interface PackLockEntry extends KnowledgeRef {
  name: string;
  commit: string;
  /** {@link packHash} of the pack's files at that commit. */
  hash: string;
  /** The pack whose `extends` brought it in; absent for one the repository subscribes to. */
  via?: string;
}

export interface PacksLock {
  /** In load order: a pack after the packs it extends. */
  packs: PackLockEntry[];
  /** Read-only repositories, by name, pinned to a commit. */
  readOnlyRepos: Record<string, KnowledgeRef & { commit: string }>;
}

/** A content hash of a pack: every file's path and content, in path order. */
export const packHash = (files: Array<{ path: string; content: string }>): string => skillHash(files);

/** Parses `.factory/packs.lock`; undefined when it is missing or unreadable. */
export function parsePacksLock(text: string | undefined): PacksLock | undefined {
  if (!text?.trim()) return undefined;
  try {
    const v = JSON.parse(text) as { packs?: unknown; read_only_repos?: unknown };
    const packs = Array.isArray(v.packs) ? (v.packs as PackLockEntry[]).filter((p) => p && typeof p.name === 'string' && typeof p.source === 'string' && typeof p.commit === 'string') : [];
    const repos = v.read_only_repos && typeof v.read_only_repos === 'object' ? (v.read_only_repos as PacksLock['readOnlyRepos']) : {};
    return { packs, readOnlyRepos: repos };
  } catch {
    return undefined;
  }
}

export function formatPacksLock(lock: PacksLock): string {
  const repos = Object.fromEntries(Object.entries(lock.readOnlyRepos).sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify({ packs: lock.packs, read_only_repos: repos }, null, 2)}\n`;
}

/** The same pack, by where it comes from (a ref can move; the source and folder can't). */
export const sameSource = (a: KnowledgeRef, b: KnowledgeRef) => a.source.replace(/\.git$/, '').replace(/\/$/, '') === b.source.replace(/\.git$/, '').replace(/\/$/, '') && (a.path ?? '') === (b.path ?? '');
