// A project's resolved configuration: what `.factory/factory.yaml` says, merged over the
// factory-wide defaults and validated (Build spec, section 6). Parsing lives outside the
// core; the core only consumes this shape.

import type { AgentRole, KnowledgeRef, NetworkPolicy } from '@cradleworks/interfaces';
import type { GateMode } from '../domain/types.ts';

export interface AgentChoice {
  /** Runtime-specific agent id; opaque to the core. */
  agent: string;
  /** Model id; opaque to the core. */
  model: string;
}

export interface StackCommands {
  build: string;
  test: string;
  lint?: string;
  /** Any further named commands, e.g. a frontend test run. */
  [name: string]: string | undefined;
}

export interface ProjectConfig {
  project: string;
  /** Registry ids of the adapters this project uses. */
  adapters: {
    scm: string;
    ci: string;
    tracker: string;
    sandbox: string;
    runtime: string;
  };
  runtime: AgentChoice & {
    /** Per-role overrides, e.g. a different model for the reviewer. */
    roles: Partial<Record<AgentRole, RoleConfig>>;
  };
  stack: {
    image: string;
    commands: StackCommands;
  };
  context: {
    /** Paths, relative to the repo root, that the repo map covers. */
    include: string[];
    /** Glob patterns for rule files loaded into every agent. */
    rules: string[];
    /** Knowledge packs this repository subscribes to, pinned in `.factory/packs.lock`. */
    packs?: PackSubscription[];
    /** Repositories agents may read but never change, beyond the ones its packs name. */
    readOnlyRepos?: Array<KnowledgeRef & { name: string; description?: string }>;
    /** Items from packs this repository leaves out, by id (`<pack>/rules/x.md`, `<pack>/skills/x`). */
    overrides?: string[];
  };
  gates: {
    specApproval: GateMode;
    planCheck: GateMode;
    changeApproval: GateMode;
    autoMerge: boolean;
  };
  budgets: {
    perTaskUsd: number;
    perUserDailyUsd?: number;
    perUserMonthlyUsd?: number;
    maxReworkLoops: number;
  };
  /** Where approved specs are stored. */
  specs: 'repo' | 'factory';
  /** Tasks run at once for this project. */
  concurrency: number;
  verify: {
    /** Run the tester agent on work items that have a spec (from an issue). */
    tester: boolean;
    /** A folder in the repository where tests save PNG screenshots; Verify keeps them for the person who approves. */
    screenshots?: string;
    /** Related repositories Verify starts from their own checkout while the tests run. */
    services?: ServiceConfig[];
    /** Variables the project's tests run with in Verify. */
    testEnv?: Record<string, string>;
    /** Further reviewers in Verify, each with one focus given by a skill. In file order. */
    agentChecks?: AgentCheckConfig[];
  };
  /** Other repositories, by local path from this one, that the planner may give tasks to. */
  relatedRepos: string[];
  /** Work items from issues: close the issue when every task merged and nothing is left for a person. */
  issues?: { closeWhenDone: boolean };
  /** Paths, beyond the built-in ones, whose changes need a person and are never auto-merged. */
  protectedPaths?: string[];
  /** Commands, beyond the built-in ones, agents may not run in the sandbox. */
  commands?: { deny: string[] };
  /** Sandbox network egress. */
  network: NetworkPolicy;
}

/** One role's overrides, and the skills it is given. */
export interface RoleConfig extends Partial<AgentChoice> {
  /** Skills in `.factory/skills/` the role may open when its task calls for them. */
  skills?: string[];
  /** Skills whose SKILL.md is put into the role's prompt. */
  alwaysSkills?: string[];
}

/** The agent and model for a role: the role's override where set, else the project default. */
export function resolveAgent(config: ProjectConfig, role: AgentRole): AgentChoice {
  const override = config.runtime.roles[role] ?? {};
  return { agent: override.agent ?? config.runtime.agent, model: override.model ?? config.runtime.model };
}

/** `verify.agent_checks.<name>`: a reviewer with one focus, whose verdict counts as one of Verify's checks. */
/** `verify.services[]`: a related repository started, from its own checkout, for the tests. */
export interface ServiceConfig {
  /** The related repository's project name. */
  repo: string;
  setup?: string;
  start: string;
  /** http://127.0.0.1:<port>/<path>: answers once the service is ready. */
  ready: string;
  timeoutSeconds: number;
  env: Record<string, string>;
}

/** One entry of `context.packs`. */
export interface PackSubscription extends KnowledgeRef {
  /** Globs: narrows every item of the pack to these files. */
  appliesTo?: string[];
}

export interface AgentCheckConfig {
  name: string;
  /** A skill in `.factory/skills/`, given to the check whole. */
  skill: string;
  /** Its rework or escalation counts; otherwise it is only reported. Needs drill cases to take effect. */
  blocks: boolean;
  /** Of the task's per-task budget, per Verify run; a check that reaches it couldn't check. */
  maxShare: number;
  agent?: string;
  model?: string;
  /** For a check from a pack: its drill cases' files, as `.factory/drill/<name>/…` paths. */
  drill?: string[];
}
