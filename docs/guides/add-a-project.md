# Add your own project

To put the factory to work on a repository, you add a `.factory/` folder to it. This guide builds
that folder step by step, then switches from a local remote to GitHub.

You'll write three things:

```text
your-repo/
  .factory/
    factory.yaml          what the factory needs to know about the project
    rules/*.md            what every agent run is told to follow
    image/Dockerfile      the sandbox image (any path works; this is the convention)
```

## The quick way: `factory init`

In the repository, with Docker running:

```sh
factory init
```

It writes all three for you and checks them:

1. It drafts them from the repository's own files. The language and package manager come from
   manifests and lockfiles, and the commands from its scripts and the commands its CI runs.
   Node, Python, Go, Rust, Maven and Gradle are recognised.
2. An agent reads the repository in a sandbox, corrects the draft, and writes rules for this
   project. It can change files only under `.factory/`.
3. The factory builds the image and runs `build`, `test` and the other commands in it. If one
   fails, the agent gets the output and tries again, up to `--rounds` (3) and within `--budget`
   ($2).

It writes the files even when a check still fails, and says which one and why. It needs
credentials for the agent, as `submit` does. With `--no-agent`, it checks the draft without
one, for free.

The checks build the image under a temporary name and remove it afterwards, so build it once
yourself with the `docker build` line at the top of the Dockerfile. Then read the files, commit
them, and go to [5. Validate and run](#5-validate-and-run). The sections below explain each file,
for when you'd rather write them by hand or change what `init` wrote.

## 1. Write `factory.yaml`

Start from this and change the `stack` section to your project's commands. Anything you leave
out comes from [`defaults/factory.yaml`](../../defaults/factory.yaml).

```yaml
project: my-service              # a name for logs and status

adapters:
  scm: github                    # or local-git to try it without GitHub
  ci: github-actions             # Verify waits for workflow runs on each pushed commit
  tracker: github-issues         # for factory watch; none to use submit only
  sandbox: local-docker
  runtime: cli-agent

runtime:
  agent: claude-code
  model: claude-sonnet-5-5

stack:
  image: my-org/my-service-dev:1 # the sandbox image, built in step 2
  build: npm ci && npm run build # required
  test: npm test                 # required
  lint: npm run lint             # optional
  e2e_test: npm run test:e2e     # any other named command is passed on too

context:
  include: [src/, test/, README.md]
  rules: [.factory/rules/*.md]

budgets:
  per_task_usd: 5                # the agent stops when a run reaches this

sandbox:
  network:
    mode: allowlist
    allow:
      - registry.npmjs.org       # whatever your build downloads from
```

The agent sees every `stack` command by name, and it's told to run the build and tests before it
finishes. Name your commands so their purpose is obvious (`contract_test`, `frontend_typecheck`):
those names are all the agent knows about them.

Every key is described in the [configuration reference](../reference/configuration.md). A few
keys are accepted and checked but don't take effect yet; the reference marks them.

## 2. Build a sandbox image

The agent runs **inside** the sandbox, so the image needs:

- **your toolchain**: whatever `stack.build` and `stack.test` need (JDK, Node, Python, …)
- **git**
- **the agent**: a `claude` command on `PATH` (`npm install -g @anthropic-ai/claude-code`)

A Node example:

```dockerfile
FROM node:22.23.4-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code@2.1.319 \
 && npm cache clean --force
WORKDIR /workspace
```

```sh
docker build -t my-org/my-service-dev:1 .factory/image
```

Things that help in practice:

- **Bake slow downloads into the image, or allow them.** The sandbox can reach only the hosts in
  `sandbox.network.allow`. Either pre-fetch dependencies in the image, or list the registry. Maven
  is given a proxy settings file automatically, and Java tools get `JAVA_TOOL_OPTIONS`.
- **Include the small tools agents reach for.** In our runs, agents often tried `python3` for
  quick file edits. When it's missing they fall back to other tools, but that costs a little time
  on each run.
- **Keep your code out of the image.** For every step, the factory mounts the task's own copy of
  the code at `/workspace`, so code copied into the image is never what the agent works on. It only
  goes stale, and it makes the image change with every commit, so a built image can't be reused.
  Copy in only what installs dependencies, such as `package.json` and `package-lock.json`.
  `factory validate` notes a `COPY` or `ADD` of the whole repository.
- **Pin versions** and bump the image tag when you change the image (`:1` → `:2`), so runs are
  reproducible.
- The container runs as **your user id**, with every capability dropped and no privilege
  escalation. Don't rely on root inside it.

A project with two toolchains can combine official images. For a Spring Boot + React service:

```dockerfile
FROM node:22.23.4-bookworm-slim AS node

FROM eclipse-temurin:21.0.13_9-jdk-noble
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code@2.1.319 \
 && npm cache clean --force
WORKDIR /workspace
```

With the Maven wrapper (`./mvnw`), allow `repo.maven.apache.org` so it can fetch Maven, plugins
and dependencies.

**For a project with a user interface**, decide now whether the person approving changes should
see screenshots. They are off unless you set `verify.screenshots`, and they need a browser in this
image and a way to start the app inside the sandbox. See
[Screenshots of UI changes](issues.md#screenshots-of-ui-changes).

## 3. Write rules

Rules are short Markdown files the agent is told to read and follow before it starts. They're the
best place to put what an experienced teammate would tell a newcomer:

```markdown
# Conventions

- SQL lives in `src/store.ts`. Schema changes are new entries at the end of `MIGRATIONS`;
  never edit an existing entry.
- Time comes from the injected `Clock`; never call `Date.now()` directly.
- Dependencies are pinned to exact versions.
```

```markdown
# API v1

- `api/v1.openapi.json` is a contract with every caller. Within v1, changes are additive only.
  Anything else goes in a new `/v2`.
```

Good rules are:

- **specific and checkable** ("never edit an existing migration"), not aspirational ("write clean
  code")
- **about this codebase**: the things a smart newcomer would get wrong
- **short**: all matched rule files share a 256 KB context budget. Files that don't fit are
  dropped, and the log lists what was dropped.

Rules live in git, so changing what agents do is a reviewed pull request, not a prompt edit
somewhere. Agents always read the rules as they are on the base branch, so a new or edited rule
takes effect once it's merged, and a change can't loosen the rules it's judged by.

### Prompt additions for one role

Rules are for every agent. When one role should work differently on this codebase, write a prompt
addition for it: `.factory/prompts/<role>.md`, where the role is `specifier`, `planner`,
`implementer`, `tester` or `reviewer`.

```markdown
Check that every new migration can be rolled back, and say so in your reasons.
```

The file's text is added to that role's built-in prompt, after it, and the built-in instructions
win where the two conflict: an addition can't change the reviewer's verdict format, or stop the
implementer running the tests. The reviewer's addition also applies to the `ai` spec and plan
checks, which the reviewer role runs.

Like rules, additions are read from the base branch, so a new or edited addition takes effect
once it's merged. It shares the rules' 256 KB budget and is loaded first. Each run's log,
and the run page in `factory console`, lists every rule file and addition the agent was given,
with a content hash, so you can tell exactly which version a run used.

### Skills

A skill is a folder of instructions an agent follows for one kind of work: a `SKILL.md` that
starts with a `name` and `description`, then the steps, plus any checklists or scripts it points
to. Skills from marketplaces and other teams use this format, and you can write your own.

Vendor one into the repository, pinned to a version:

```sh
factory skills add https://github.com/<owner>/<skills-repo>.git --path <folder> --ref <tag-or-commit>
factory skills add ./my-skill          # a folder of your own
```

This copies the folder to `.factory/skills/<name>/`, records where it came from, the commit and
a content hash in `.factory/skills.lock`, and prints the whole `SKILL.md` and any scripts so you
can read them first. Nothing is committed. Then give it to the roles that should have it:

```yaml
runtime:
  roles:
    reviewer:
      skills: [migrations]         # listed; the agent opens it when the task calls for it
    implementer:
      always_skills: [house-style] # its SKILL.md goes into the agent's prompt
```

On-demand skills cost almost nothing until used; the run log records which ones the agent
opened, so you can see a skill that is never used and make it `always`, or drop it. Always
skills share the 256 KB context budget with rules.

Like rules, skills are read from the base branch, copied into the sandbox's read-only reference
folder, and logged with a hash per run. `factory skills update <name>` fetches a newer version
and shows the change; `factory skills lock <name>` records a hand edit, and a changed copy of
someone else's skill becomes your own. `factory skills list` shows each one, where it came from,
and which roles use it. `factory validate` fails when a vendored skill doesn't match the lock, so
an edit is never silent.

A skill can't widen the sandbox. If its scripts need a tool, add it to your image; if they need a
host, add it to `sandbox.network.allow`. So that a missing tool shows up before a run, not as a skill
the agent never manages to use, each skill can list commands that must succeed in the image.
`factory skills add` guesses them from the skill's scripts (Python scripts need `python3`; ones
that import Playwright need it and a browser that launches) and records them in the lock;
`factory skills require <name> <command>...` replaces them, and with no commands drops them.
`factory validate` runs each one in a throwaway container of `stack.image`, with no network, and
fails on any that doesn't succeed. For `webapp-testing`, for example, that means adding Python,
`pip install playwright==<version>` and `python3 -m playwright install --with-deps chromium` to
`.factory/image/Dockerfile`, building it under a new tag, and pointing `stack.image` at it. Treat a marketplace skill like a new dependency: read it
before you merge it. It lives under `.factory/`, so merging it always needs a person.

## 4. Switch to GitHub

With `scm: github`, the factory pushes branches and opens real pull requests on the repository
behind your `origin` remote (`https://github.com/owner/repo`, or the `git@github.com:` form).

It signs in with `GITHUB_TOKEN` if that's set, otherwise with your GitHub CLI login
(`gh auth login`). The token needs to be able to push branches and open pull requests on the repo.

The token stays on your machine: cloning, committing, pushing and opening the PR all happen on the
host, after the agent's container has finished. **The agent never has GitHub credentials**, and
`github.com` isn't on the sandbox allow-list unless you add it.

## 5. Validate and run

```console
$ factory validate
.: project my-service, 2 rule file(s), image my-org/my-service-dev:1
ok

$ factory submit task.md
```

`validate` reports YAML mistakes with line numbers, unknown adapters, rule patterns that match
nothing, `context.include` paths that don't exist, and an image that isn't built yet. It runs
nothing and needs no network.

When you're not sure what a key does, `factory config explain <key>` gives its type, its default,
your value, and what it means: for example `factory config explain gates.change_approval`. The
guides are at the terminal too: `factory docs`, or `factory docs --search <words>`.

Then [write a good task](writing-tasks.md), and [follow the run](runs-and-logs.md).

## Checklist

- [ ] `.factory/factory.yaml` with your `stack.build` and `stack.test`
- [ ] an image with your toolchain, git and `claude`, built and tagged as `stack.image`
- [ ] the hosts your build downloads from in `sandbox.network.allow`
- [ ] one to three rule files about what's unusual in this codebase
- [ ] optional: a prompt addition for a role that should work differently here
- [ ] optional: skills for the roles that need them, vendored with `factory skills add`
- [ ] for a user interface: `verify.screenshots`, a browser in the image, and browser tests in
      `stack.test` that start the app in the sandbox
- [ ] `factory validate` says `ok`
- [ ] a GitHub token (`GITHUB_TOKEN` or `gh auth login`) and a Claude credential
