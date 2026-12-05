# Configuration reference

A project is configured by `.factory/factory.yaml` at the root of its repository. Keys the file
leaves out come from [`defaults/factory.yaml`](../../defaults/factory.yaml). Maps merge key by
key, while lists and single values are replaced whole.

Every key is validated when the file loads. Unknown keys, wrong types and bad values are reported
together, each with its line number. `factory validate` runs the same checks without running
anything.

**Status:** ✅ means the key takes effect today. ⏳ means it's validated and stored now, and takes
effect in the milestone shown.

## `project` (required)

| Key | Type | Status | Meaning |
| --- | --- | --- | --- |
| `project` | string | ✅ | The project's name in status output and logs. |

## `adapters` (required)

| Key | Values | Status | Meaning |
| --- | --- | --- | --- |
| `scm` | `github`, `gitlab`, `local-git` | ✅ | Where the repo lives and PRs are opened. The repo is read from the `origin` remote. `gitlab` means gitlab.com, or the instance at `CRADLEWORKS_GITLAB_URL`, with a token in `CRADLEWORKS_GITLAB_TOKEN` (scopes `api`, `write_repository`). |
| `sandbox` | `local-docker` (`process` for tests only) | ✅ | Where the agent runs. `process` isn't isolated, and the CLI warns if you use it. |
| `runtime` | `cli-agent` | ✅ | How the agent is driven: a CLI agent, headless, inside the sandbox. |
| `ci` | `github-actions`, `gitlab-ci`, `none` | ✅ | CI to wait on in the Verify station. `github-actions` needs `scm: github`; `gitlab-ci` needs `scm: gitlab`. |
| `tracker` | `github-issues`, `gitlab-issues`, `none` | ✅ | Where `factory watch` takes requests from. `github-issues` needs `scm: github`; `gitlab-issues` needs `scm: gitlab`, and a person may decide gates with the Developer role or above. With `none`, only `factory submit` works. See [From an issue to merged PRs](../guides/issues.md). |

## `runtime` (required)

| Key | Type | Status | Meaning |
| --- | --- | --- | --- |
| `agent` | string | ✅ | The agent to run: `claude-code`, or `codex` (the Codex CLI, with an OpenAI key in `OPENAI_API_KEY` or the Keychain item `cradleworks-openai-api-key`). See [Codex](#codex) for how it differs. |
| `model` | string | ✅ | The model id passed to the agent, e.g. `claude-sonnet-5-5`. |
| `roles.<role>.skills` / `.always_skills` | list of skill names | ✅ | Skills in `.factory/skills/` the role is given: listed for the agent to open when the task calls for it, or (always) with its `SKILL.md` in the prompt. Vendor them with `factory skills add`. See [Skills](../guides/add-a-project.md#skills). |
| `roles.<role>.agent` / `.model` | string | ✅ | Override the agent or model for one role: `specifier` (Specify), `planner` (Plan), `implementer` (Build), `tester` (acceptance tests in Verify), and `reviewer` (Verify, and the ai spec and plan checks). Roles can use different agents, e.g. Codex reviewing what Claude Code built. Every agent the config names is set up when a command starts, so a missing credential is reported then. |

### Codex

The `codex` agent runs `codex exec --json` in the sandbox, with Codex's own sandbox and approval prompts off because the factory's sandbox isolates it. It differs from `claude-code` in three ways:

- **Spend is an estimate.** Codex reports tokens, not dollars, and only when the run ends. The factory prices the tokens from a built-in table. An unknown model is priced high on purpose, so caps trip early. A run over its spend cap ends `limit_reached` when it finishes. The wall-clock limit is what stops a long run part way.
- **Refused commands stop the run.** Codex has no per-command deny list, so the factory checks each command as it starts. A refused one, such as `git push`, stops the run with a `denied` event. The sandbox holds no credentials to push with either way.
- **The image needs the `codex` command** as well as the toolchain.

## `stack` (required)

| Key | Type | Status | Meaning |
| --- | --- | --- | --- |
| `image` | string | ✅ | The Docker image every sandbox is created from. It needs the toolchain, git and the agent's command. |
| `build` | string | ✅ | Builds the project. |
| `test` | string | ✅ | Runs the tests. |
| `lint` | string | ✅ optional | Checks style. |
| any other key | string | ✅ optional | A further named command, e.g. `frontend_test`, `contract_test`. |

Today, every command is listed by name in the agent's instructions, and the agent is told to run
the build and tests before finishing. The Verify station runs them again itself, in a fresh sandbox: `build` first, then `lint`,
`test` and the others in file order.

## `context` (required)

| Key | Type | Default | Status | Meaning |
| --- | --- | --- | --- | --- |
| `rules` | glob or list of globs | `[.factory/rules/*.md]` | ✅ | Rule files every agent is told to read and follow. They're matched on the base branch (never the branch under work), copied into the sandbox's read-only reference folder, and share a 256 KB budget, and any file over budget is dropped and listed in the log. Each pattern must match at least one file. |
| `include` | path or list | `[.]` | ⏳ later | The parts of the repo the repo map will cover. Today it's checked to exist; the agent can read the whole checkout either way. |
| `packs` | list | none | ✅ | Knowledge packs this repository subscribes to: rules, skills, prompt additions, checks, commands and read-only repositories that a team or the organization keeps in one place. Each one is pinned in `.factory/packs.lock`; add, move and remove them with `factory packs`. See [Knowledge packs](../guides/knowledge-packs.md). |
| `packs[].source` | git URL or absolute folder | — | ✅ | Where the pack lives. A folder on this machine is fine for trying a pack; a factory elsewhere can't read it. |
| `packs[].path` | path | the repository's root | ✅ | The pack's folder inside the source, the one holding `pack.yaml`. |
| `packs[].ref` | branch or tag | the default branch | ✅ | What `factory packs update` follows. Runs always use the commit in `.factory/packs.lock`, never the newest one. |
| `packs[].applies_to` | glob or list of globs | none | ✅ | Narrows the pack's rules to these files. While the change isn't known yet, they are given in full if a file in the repository matches, and otherwise listed for agents to read when the work gets there; the reviewer gets them when the change touches a match. Combined with each rule's own `applies_to`, so both must match. Skills, checks and commands are not narrowed. |
| `read_only_repos` | list | none | ✅ | Other repositories agents may read but never change, such as a sample service or a shared library, cloned at their pinned commit into `read-only-repos/<name>` next to the checkout. Not the same as `related_repos`, which the factory changes: a repository may be in only one of the two. |
| `read_only_repos[].name` | name | — | ✅ | How agents and the planner refer to it (`repo:<name>`); lowercase letters, digits and dashes. |
| `read_only_repos[].source` | git URL or absolute folder | — | ✅ | Where it lives. |
| `read_only_repos[].path` | path | the whole repository | ✅ | Just this folder of it. |
| `read_only_repos[].ref` | branch or tag | the default branch | ✅ | What `factory packs update` follows; runs use the commit in `.factory/packs.lock`. |
| `read_only_repos[].description` | text | none | ✅ | One line shown to agents, so they know when it's worth opening. |
| `overrides` | list of item ids | none | ✅ | Pack items this repository leaves out, such as `java-service/skills/add-endpoint` or `java-service/commands/archtest`, usually to use its own of the same name. An item the pack marks `required` can't be left out; an id that matches nothing is a warning in `factory validate`. |

**Prompt additions** need no config: a file `.factory/prompts/<role>.md` (`specifier`, `planner`,
`implementer`, `tester` or `reviewer`) is added to that role's prompt. Like rules, it is read from the
base branch, loaded before the rules in the same 256 KB budget, and logged with a content hash. See
[Prompt additions for one role](../guides/add-a-project.md#prompt-additions-for-one-role).

## `gates` (required, defaults provided)

Each gate is `human`, `ai` or `skip`.

| Key | Default | Status | Meaning |
| --- | --- | --- | --- |
| `spec_approval` | `human` | ✅ | Who approves the spec before planning: `human` (`/approve` on the issue, or `factory approve <wi>`), `ai` (a checker agent) or `skip`. |
| `plan_check` | `ai` | ✅ | Who checks the task breakdown, with the same choices. |
| `change_approval` | `human` | ✅ | Who approves a PR that passed Verify: `human` (`factory approve`), `ai` (the reviewer's pass) or `skip`. |
| `auto_merge` | `false` | ✅ | Squash-merge automatically once the change gate approves. |

An `ai` spec or plan check that sends the same work item back twice turns into `human` for that
work item. Hand-written tasks from `factory submit` record the spec and plan gates as skipped,
because you wrote the spec. See [From an issue to merged PRs](../guides/issues.md#gates) and
[Verify, rework and approve](../guides/verify-and-approve.md).

## `budgets` (required, defaults provided)

| Key | Type | Default | Status | Meaning |
| --- | --- | --- | --- | --- |
| `per_task_usd` | number > 0 | `5` | ✅ | The spend limit for one task over all its attempts: builds, reworks, reviewer and tester together. Each spec, plan and check run for a work item gets the same cap. At the cap the task pauses; `factory budget extend` raises it. |
| `max_rework_loops` | integer ≥ 0 | `3` | ✅ | Verify → Build loops (and gate rejections) before a task escalates to a human. Recorded on each work item. |
| `per_user_daily_usd` | number > 0 | none | ✅ | Spend cap per requester per UTC day, over everything they asked for. |
| `per_user_monthly_usd` | number > 0 | none | ✅ | Spend cap per requester per calendar month (UTC). |

Each agent run gets only what's left under every cap that applies. Each Build run also has a fixed
30-minute wall-clock limit, and each spec, plan, check and tester run a 15-minute one. The
requester is whoever opened the issue, or the git user for `factory submit`.

## `sandbox.network` (required, defaults provided)

| Key | Values | Default | Status | Meaning |
| --- | --- | --- | --- | --- |
| `mode` | `allowlist`, `none` | `allowlist` | ✅ | `none`: no outside network except the model API. `allowlist`: only the listed hosts, plus the model API. |
| `allow` | list of entries | `[]` | ✅ | `host` (ports 80 and 443), `host:port`, or `*.domain`. Names that resolve to private or loopback addresses are always refused. |

The agent runtime's own hosts, such as `api.anthropic.com`, are added for each run automatically.
Don't list them yourself.

## `sandbox.commands` (required, defaults provided)

| Key | Values | Default | Status | Meaning |
| --- | --- | --- | --- | --- |
| `deny` | list of commands | `[]` | ✅ | More commands agents may not run, by leading words (`curl` refuses `curl https://…`). Always denied as well: `git push`, `git remote`, `git config credential`, `git credential`, `gh`, `ssh`, `scp`, `sftp`, `rsync`. |

## Other keys

| Key | Values | Default | Status | Meaning |
| --- | --- | --- | --- | --- |
| `specs` | `repo`, `factory` | `repo` | ✅ | Where approved specs are kept. Every version is always in the factory's store. With `repo`, the approved one is also committed to `.factory/specs/` in the first task's PR. |
| `concurrency` | integer ≥ 1 | `2` | ✅ | How many of a work item's tasks may build and verify at once, and how many work items `factory watch` moves at once. `submit` builds its one task. |
| `verify.tester` | boolean | `true` | ✅ | For work from issues: a tester agent writes acceptance tests from the spec, and Verify runs them as the `acceptance` check. |
| `verify.screenshots` | folder in the repository | none | ✅ | Where tests save PNG screenshots for the person who approves the change, such as `.factory-screenshots`. When set, the tester is asked to save one per acceptance criterion a person can see (`criterion-<n>-<words>.png`), and after the checks Verify keeps every PNG in the folder (up to 20, 5 MB each) in a commit of its own under `refs/factory/screenshots/<task>`, outside every branch, and posts them on the pull request. The folder is cleared before the builder's commit and the tester's tests are taken, so screenshots never become part of the change. Off when not set, so no screenshots are taken even for a web app. Needs a browser in the sandbox image, tests in `stack.test` that start the app in the sandbox, and a source control adapter that can keep such files (GitHub can). See [Screenshots of UI changes](../guides/issues.md#screenshots-of-ui-changes). |
| `verify.services` | list | none | ✅ | Related repositories Verify starts while this repository's tests run, such as the API a web front end calls. Each is cloned from its default branch as it is when Verify runs, so it includes every change of the work item that has merged there, never code from the image. It is started again before the acceptance tests, and stopped when the tests are done. If one can't be started, the task goes to a person with the service's output. The PR's evidence and the console say which commit was tested. See [Testing against a related repository](../guides/issues.md#testing-against-a-related-repository). |
| `verify.services[].repo` | project name | — | ✅ | The project name of one of `related_repos`, as its own `factory.yaml` gives it. |
| `verify.services[].setup` | command | none | ✅ | Run once in its checkout before it starts, such as `npm ci --prefer-offline`. |
| `verify.services[].start` | command | — | ✅ | Run in its checkout; keeps running until Verify stops it. Its output is in the run log. |
| `verify.services[].ready` | address | — | ✅ | An `http://127.0.0.1:<port>/<path>` (or `localhost`) address that answers, with anything short of a server error, once it is up. |
| `verify.services[].timeout_seconds` | whole number | `180` | ✅ | How long the setup may take, and how long to wait for `ready` to answer. |
| `verify.services[].env.<name>` | string | none | ✅ | A variable for its setup and start, such as `PORT: "3000"`. |
| `verify.test_env.<name>` | string | none | ✅ | Variables the project's checks and the acceptance tests run with in Verify, such as `VITE_API_URL: http://127.0.0.1:3000` for a started service. |
| `verify.agent_checks.<name>` | mapping | none | ✅ | A further reviewer in Verify with one focus: `skill` (required, in `.factory/skills/`), `blocks` (default `false`), `max_share` (of `per_task_usd` per Verify run, above 0 and at most 1; default `0.25`), and optional `agent` and `model`. A blocking check runs as advisory until `.factory/drill/<name>/` has a known-bad case. See [Agent checks](../guides/verify-and-approve.md#agent-checks). |
| `related_repos` | list of paths | `[]` | ✅ | Other checkouts, as paths from this repo, that the planner may give tasks to. Each needs its own `.factory/factory.yaml` and the same `scm`. Issues that span them are opened in this repo. See [More than one repository](../guides/issues.md#more-than-one-repository). |
| `issues.close_when_done` | boolean | `true` | ✅ | For work from issues: when every task has merged and nothing is left for a person, close the issue after the `Done` comment. Work that stopped leaves the issue open; work with steps left for a person leaves it open until someone replies `/done` there (or uses `factory done`). A breakdown closes once every request it submitted has merged. Set `false` if your team closes issues itself, for example after a release. |
| `protected_paths` | list of paths | `[]` | ✅ | More paths whose changes need a person at the change gate and are never merged automatically. A trailing `/` means everything under it. CI config, `.factory/` and `CODEOWNERS` are always protected; this can't remove them. |

## Environment variables

| Variable | Meaning |
| --- | --- |
| `CRADLEWORKS_HOME` | Where state lives. Default `~/.cradleworks`. |
| `CRADLEWORKS_DATABASE_URL` | A `postgres://` URL. When set, the event log lives in that PostgreSQL database instead of `state.db`, so several machines share one factory's state. See [Where state lives](../guides/runs-and-logs.md#where-state-lives). |
| `CRADLEWORKS_DATABASE_SCHEMA`, `CRADLEWORKS_TENANT` | Optional, with the database: the schema the tables go in (default `cradleworks`, created if missing), and whose work this factory sees (default `default`). Factories with different tenants on one database don't see each other's work. |
| `CRADLEWORKS_ACTOR` | Optional: the name recorded as who approved, rejected or otherwise acted, instead of the git user. For a service that runs the factory's commands on behalf of a signed-in person. |
| `GITHUB_TOKEN` | The GitHub token. If unset, the `gh` CLI login is used. |
| `ANTHROPIC_API_KEY` | The API key for Claude Code. Keychain fallback: service `cradleworks-anthropic-api-key`. |
| `CLAUDE_CODE_OAUTH_TOKEN` | The subscription token from `claude setup-token`. Keychain fallback: service `cradleworks-claude-oauth-token`. |
| `CRADLEWORKS_CLAUDE_AUTH` | Set to `subscription` to prefer the subscription token when both are present. |
| `CRADLEWORKS_GITHUB_APP_ID`, `CRADLEWORKS_GITHUB_APP_PRIVATE_KEY_FILE` | Use a GitHub App's short-lived tokens instead of `GITHUB_TOKEN`. See [GitHub App tokens](../guides/github-app.md). |
| `CRADLEWORKS_GITHUB_APP_PRIVATE_KEY` | The app's key itself instead of a file, for hosts that keep secrets in environment variables. Newlines may be written as `\n`. Set this or the file, not both. |
| `CRADLEWORKS_GITHUB_APP_INSTALLATION_ID`, `CRADLEWORKS_GITHUB_APP_REPOSITORIES` | Optional, with the app: which installation, and which repositories (comma-separated names) tokens may see. |

## A complete example

```yaml
project: ref-orders-service

adapters:
  scm: github
  ci: github-actions
  tracker: github-issues
  sandbox: local-docker
  runtime: cli-agent

runtime:
  agent: claude-code
  model: claude-sonnet-5-5

stack:
  image: cradleworks/ref-orders-service-dev:1
  build: ./mvnw -B -q -DskipTests package
  test: ./mvnw -B test
  lint: ./mvnw -B -q spotless:check
  frontend_test: npm --prefix web ci && npm --prefix web test
  frontend_typecheck: npm --prefix web run typecheck

context:
  include: [src/, web/src/, docs/adr/, README.md, pom.xml, compose.yaml]
  rules: [.factory/rules/*.md]

gates:
  spec_approval: human
  plan_check: ai
  change_approval: human
  auto_merge: false

verify:
  tester: true

budgets:
  per_task_usd: 5
  max_rework_loops: 3

sandbox:
  network:
    mode: allowlist
    allow:
      - repo.maven.apache.org   # Maven wrapper, plugins, dependencies
      - registry.npmjs.org      # web/ packages
```
