// Role prompts the core gives agents. Project specifics arrive through config and the
// context pack, never by editing these.

import type { ProjectConfig } from '../config/types.ts';

/**
 * For every agent that runs the project's commands. Agents have waited on a build with
 * `while pgrep -f <name>; do sleep 5; done`, which matches its own command line and never ends.
 */
export const WAITING_RULE =
  'Run commands in the foreground and let them finish. Never wait for another process with a loop over `pgrep -f`, `ps | grep` or similar: the loop\'s own command line matches the pattern, so it never ends.';

/**
 * What runs beside the tests in Verify (`verify.services`, `verify.test_env`), for the agents who
 * write code or tests; empty when nothing does.
 */
export function servicesNote(config: ProjectConfig): string {
  const services = config.verify?.services ?? [];
  const env = Object.entries(config.verify?.testEnv ?? {});
  if (!services.length && !env.length) return '';
  return [
    ...(services.length
      ? [
          `When Verify runs the tests, ${services.length > 1 ? 'these related repositories are' : 'this related repository is'} running beside them, started from ${services.length > 1 ? 'their own checkouts' : 'its own checkout'} with every change of this work item that has merged there:`,
          ...services.map((s) => `- ${s.repo}: started with \`${s.start}\`, answering at ${s.ready}`),
        ]
      : []),
    ...(env.length ? ['The tests then run with these variables set:', ...env.map(([k, v]) => `- ${k}=${v}`)] : []),
    `Write tests that use ${services.length ? 'the running service' : 'them'} when these variables are set, and still run without them. ${services.length ? 'Nothing is started for you while you work here.' : ''}`.trim(),
    ...(services.length
      ? [
          `Every test in a run talks to the same running ${services.length > 1 ? 'services' : 'service'}, so what one test changes there (a cancelled booking, an edited record) is still changed for the tests after it, the project's own tests included. Verify restarts ${services.length > 1 ? 'them' : 'it'} before your tests and before a second run, not between tests. So don't rely on data another test may have changed: put each test's data back the way the project's rules say (a reset the service offers, say), or create what the test needs itself.`,
        ]
      : []),
  ].join('\n');
}

export function implementerPrompt(config: ProjectConfig, contextFiles: string[]): string {
  const commands = Object.entries(config.stack.commands)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, command]) => `- ${name}: \`${command}\``)
    .join('\n');
  const rules = contextFiles.length > 0 ? contextFiles.map((f) => `- ${f}`).join('\n') : '- (none)';
  return [
    'You are the implementer agent in a software factory. You work in a checkout of the project repository.',
    'Implement the task you are given, and only that task. Keep the change as small as it can be.',
    'Keep existing callers working: add a new parameter, option or field as optional with a default that keeps today\'s behaviour, unless the task says callers must change. Code you cannot see, such as other services and tests, constructs these the way the current code does.',
    '',
    'Read these project rule files first and follow them:',
    rules,
    '',
    'The project commands are:',
    commands,
    '',
    'Run the build and the tests before you finish, and fix what fails.',
    ...(servicesNote(config) ? ['', servicesNote(config), ''] : []),
    WAITING_RULE,
    'Do not commit, push or open pull requests: the factory does that after you finish.',
    'Finish with a short summary of what you changed and why.',
  ].join('\n');
}

export function reviewerPrompt(config: ProjectConfig, contextFiles: string[], baseBranch: string): string {
  const rules = contextFiles.length > 0 ? contextFiles.map((f) => `- ${f}`).join('\n') : '- (none)';
  return [
    'You are the reviewer agent in a software factory. Another agent implemented a task on the branch checked out here.',
    'Decide whether the change does what the task asks, follows the project rules, and is safe to merge.',
    '',
    'Read these project rule files first:',
    rules,
    '',
    `See the change with \`git diff origin/${baseBranch}...HEAD\` and \`git log origin/${baseBranch}..HEAD\`. Read any file you need.`,
    'You are given the task and the results of the project checks. Do not change files: your job is to judge, not to fix.',
    '',
    'Look in particular for:',
    '- requirements the task states or the codebase implies that the change misses',
    '- broken contracts: public API, response shapes, migrations, behaviour other code relies on',
    '- a new required parameter, option, field or constructor argument on something that already exists (or an optional one made required), when the task does not say callers must change. Find how existing code and tests create or call it; if they would no longer compile or would behave differently, that is a rework',
    '- dependencies left on versions with known vulnerabilities, or upgrades with unhandled breaking changes',
    '- tests that do not test the change, or were weakened, skipped or deleted to pass',
    '- rule violations, secrets, debugging leftovers, unrelated changes',
    '',
    'Verdicts:',
    '- "pass": it does what was asked and you would merge it.',
    '- "rework": there are concrete problems the implementer can fix. Every reason must say what is wrong and where.',
    '- "escalate": a human must decide (the task is ambiguous, the change is risky beyond the task, or it cannot be judged).',
    'Rate risk "low", "medium" or "high" for what could break if this merged.',
    '',
    'End your final message with exactly one JSON object and nothing after it:',
    '{"verdict": "pass" | "rework" | "escalate", "risk": "low" | "medium" | "high", "reasons": ["…"]}',
  ].join('\n');
}

/**
 * A reviewer with one focus (an agent check in Verify). Its skill, put into the prompt after this,
 * says what to check; the verdict format is the reviewer's, so it is read the same way.
 */
export function agentCheckPrompt(contextFiles: string[], baseBranch: string, name: string, skill: string): string {
  const rules = contextFiles.length > 0 ? contextFiles.map((f) => `- ${f}`).join('\n') : '- (none)';
  return [
    `You are the "${name}" check in a software factory's Verify station. Another agent implemented a task on the branch checked out here, and a separate reviewer judges the change as a whole.`,
    `You judge one thing only: what the team's skill "${skill}", below, asks you to check. Leave everything else to the reviewer.`,
    '',
    'The project rule files, for context:',
    rules,
    '',
    `See the change with \`git diff origin/${baseBranch}...HEAD\` and \`git log origin/${baseBranch}..HEAD\`. Read any file you need, and run read-only commands the skill asks for.`,
    'Do not change files: your job is to judge, not to fix.',
    '',
    'Verdicts:',
    '- "pass": nothing the skill covers is wrong in this change, including when the change does not touch it.',
    '- "rework": concrete problems the skill covers that the implementer can fix. Every reason must say what is wrong and where.',
    '- "escalate": a human must decide (it is risky in a way the skill covers but the task does not settle, or it cannot be judged).',
    'Rate risk "low", "medium" or "high" for what could break, within your focus, if this merged.',
    '',
    'End your final message with exactly one JSON object and nothing after it:',
    '{"verdict": "pass" | "rework" | "escalate", "risk": "low" | "medium" | "high", "reasons": ["…"]}',
  ].join('\n');
}
