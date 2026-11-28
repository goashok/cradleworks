// What an agent is shown before it starts, as the run log records it: each rule, prompt addition,
// skill and read-only repository, with its size and a content hash, so anyone can see exactly what
// the agent was given. `knowledge.ts` decides what that is.
//
// Everything comes from the base branch (and the commits its packs.lock pins), never from the
// branch under work, so a change can't rewrite the rules or instructions of the agents that build
// or judge it. Rules are copied into the sandbox's reference folder (outside the checkout,
// read-only to the agent) and listed by that path; additions are put into the role's prompt.

import { createHash } from 'node:crypto';
import { matchesGlob } from 'node:path';

export const DEFAULT_CONTEXT_BUDGET_BYTES = 256 * 1024;

/** Where a role's prompt addition lives in the repository. */
export const promptAdditionPath = (role: string) => `.factory/prompts/${role}.md`;

export interface ContextFile {
  /** Path in the repository. */
  path: string;
  bytes: number;
  /** `sha256:<hex>` of the content the agent was given. */
  sha256: string;
  /**
   * `rule`: copied for the agent to read; `prompt`: put into the role's prompt; `skill`: a skill
   * folder; `repo`: a read-only repository offered by name; `summary`: a pack's summary.
   */
  kind: 'rule' | 'prompt' | 'skill' | 'repo' | 'summary';
  /** Where it came from when not the repository itself: `pack:<name>@<commit>` or `org:<name>@<commit>`. */
  origin?: string;
  /** For a rule: listed by what it covers, to read when the work touches it, rather than read first. */
  listed?: 'index';
  /** For a skill: offered for the agent to open, or put into the prompt. */
  load?: 'on-demand' | 'always';
  /** For a skill: whether its folder matches `.factory/skills.lock`. */
  lock?: 'ok' | 'mismatch' | 'unlocked';
}

export const sha256 = (content: string | Buffer) => `sha256:${createHash('sha256').update(content).digest('hex')}`;

/** The files of `tree` that the rule patterns match: in pattern order, sorted within each, each once. */
export function matchRules(tree: string[], patterns: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    for (const path of tree.filter((p) => matchesGlob(p, pattern)).sort()) {
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}
