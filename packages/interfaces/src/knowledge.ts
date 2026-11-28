// Where knowledge packs and read-only repositories come from. A pack is a folder of rules, skills,
// prompt additions, checks and commands that a team writes once and many repositories subscribe
// to; a read-only repository is code agents may read but never change (a framework's source, a
// sample service). The factory fetches both on its own side, at a pinned commit, before an agent
// starts: the sandbox never gets the credentials to fetch them itself.

/** A pack or read-only repository: where it lives, which folder of it, and which version. */
export interface KnowledgeRef {
  /** A git URL, or an absolute path to a folder on the factory's machine. */
  source: string;
  /** A folder inside the source; default its root. */
  path?: string;
  /** A tag, branch or commit; default the source's default branch. A folder has none. */
  ref?: string;
}

/** A pack's `pack.yaml` and the files beside it that say what it holds, already read. */
export interface PackManifest {
  name: string;
  version?: string;
  description?: string;
  /** Packs this one builds on; they load before it. */
  extends: KnowledgeRef[];
  /** Commands that must succeed in the project's image for the pack to work. */
  requires: string[];
  /** Globs: the files every item in the pack is about, unless the item narrows them. */
  appliesTo: string[];
  /** `checks/<name>.yaml`: agent checks for Verify. */
  checks: Array<{ name: string; skill: string; blocks?: boolean; maxShare?: number; agent?: string; model?: string; required?: boolean }>;
  /** `commands.yaml`: conformance commands Verify runs with the project's own. */
  commands: Array<{ name: string; command: string; required?: boolean }>;
  /** `read_only_repos.yaml`: repositories agents may read, never change. */
  readOnlyRepos: Array<KnowledgeRef & { name: string; description?: string }>;
}

export interface PackFile {
  /** Path inside the pack's folder. */
  path: string;
  content: string;
}

export interface LoadedPack {
  manifest: PackManifest;
  files: PackFile[];
  /** What is wrong with the pack's own files, e.g. a malformed `checks/x.yaml`. */
  problems: string[];
}

export interface KnowledgeSource {
  /** The commit `ref` points at now (for a folder: a hash of its content). */
  resolve(ref: KnowledgeRef): Promise<string>;
  /** The pack in `ref.path` at `commit`, read. */
  loadPack(ref: KnowledgeRef, commit: string): Promise<LoadedPack>;
  /** Copies `ref.path` (or the whole source) at `commit` into `into`, which must not exist yet. */
  materialize(ref: KnowledgeRef, commit: string, into: string): Promise<void>;
}
