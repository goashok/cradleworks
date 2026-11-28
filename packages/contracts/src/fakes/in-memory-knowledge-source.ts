import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AdapterError, type KnowledgeRef, type KnowledgeSource, type LoadedPack, type PackManifest } from '@cradleworks/interfaces';

/** One source's history: its commits' files, and which commit each ref points at. */
export interface FakeKnowledgeRepo {
  commits: Record<string, Record<string, string>>;
  /** `HEAD` is the default branch. */
  refs: Record<string, string>;
}

/**
 * Knowledge packs and read-only repositories held in memory. It reads a pack's manifest from a
 * `pack.json` beside the files (the same fields `pack.yaml`, `checks/`, `commands.yaml` and
 * `read_only_repos.yaml` give the real adapter), or just the name from `pack.yaml`.
 */
export class InMemoryKnowledgeSource implements KnowledgeSource {
  readonly loads: Array<{ source: string; path?: string; commit: string }> = [];
  readonly repos: Record<string, FakeKnowledgeRepo>;
  constructor(repos: Record<string, FakeKnowledgeRepo>) {
    this.repos = repos;
  }

  async resolve(ref: KnowledgeRef): Promise<string> {
    const repo = this.#repo(ref);
    const want = ref.ref ?? 'HEAD';
    if (repo.commits[want]) return want;
    const commit = repo.refs[want];
    if (!commit) throw new AdapterError('not_found', `${ref.source} has no ref ${want}`, { adapter: 'in-memory-knowledge', operation: 'resolve' });
    return commit;
  }

  async loadPack(ref: KnowledgeRef, commit: string): Promise<LoadedPack> {
    this.loads.push({ source: ref.source, ...(ref.path ? { path: ref.path } : {}), commit });
    const files = this.#files(ref, commit);
    const json = files.find((f) => f.path === 'pack.json');
    const yaml = files.find((f) => f.path === 'pack.yaml')?.content ?? '';
    const empty: PackManifest = { name: /^name:\s*(\S+)/m.exec(yaml)?.[1] ?? '', extends: [], requires: [], appliesTo: [], checks: [], commands: [], readOnlyRepos: [] };
    const manifest = json ? { ...empty, ...(JSON.parse(json.content) as Partial<PackManifest>) } : empty;
    return { manifest, files, problems: manifest.name ? [] : ['pack.yaml has no name'] };
  }

  async materialize(ref: KnowledgeRef, commit: string, into: string): Promise<void> {
    if (existsSync(into)) throw new AdapterError('conflict', `${into} already exists`, { adapter: 'in-memory-knowledge', operation: 'materialize' });
    mkdirSync(into, { recursive: true });
    for (const f of this.#files(ref, commit)) {
      mkdirSync(dirname(join(into, f.path)), { recursive: true });
      writeFileSync(join(into, f.path), f.content);
    }
  }

  #repo(ref: KnowledgeRef): FakeKnowledgeRepo {
    const repo = this.repos[ref.source];
    if (!repo) throw new AdapterError('not_found', `no such source ${ref.source}`, { adapter: 'in-memory-knowledge', operation: 'resolve' });
    return repo;
  }

  #files(ref: KnowledgeRef, commit: string): Array<{ path: string; content: string }> {
    const all = this.#repo(ref).commits[commit];
    if (!all) throw new AdapterError('not_found', `${ref.source} has no commit ${commit}`, { adapter: 'in-memory-knowledge', operation: 'load' });
    const prefix = ref.path ? `${ref.path.replace(/\/$/, '')}/` : '';
    return Object.entries(all)
      .filter(([p]) => p.startsWith(prefix))
      .map(([p, content]) => ({ path: p.slice(prefix.length), content }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }
}
