# From an issue to merged pull requests

`factory submit` builds a task you wrote yourself. `factory watch` goes one step earlier. It
reads GitHub issues, writes a spec with acceptance criteria, gets it approved, splits it into
tasks, builds and verifies each one as a pull request, and merges them in dependency order. The
issue thread is where you see what happened and where you decide.

```text
 issue labelled "factory"
   │
   ▼
 Specify ─── spec agent (read-only) ─── may ask one round of questions on the issue
   │
   ▼
 spec gate ─ you: /approve or /reject <why>   (or an ai checker, or skip)
   │
   ▼
 Plan ────── planner agent: up to 8 tasks, each small or medium, with dependencies,
   │         every acceptance criterion covered; the factory checks those rules itself
   ▼
 plan check ─ an ai checker by default (or you, or skip)
   │
   ▼
 for each task, in parallel up to `concurrency`, a task starting only once the tasks it
 depends on have merged:
     Build → Verify (checks, CI, reviewer, and the tester's acceptance tests) → change gate → merge
     (with several tasks: the reviewer decides, and they merge into the work item's own branch)
   │
   ▼
 with several tasks: the whole feature checked together, then decided once at the change
 gate (by you, by default), and merged into the base branch, one repository at a time
   │
   ▼
 "Done" on the issue
```

## Set it up

1. **The project uses GitHub.** Set `scm: github` and `tracker: github-issues` in
   `.factory/factory.yaml`. `factory validate` checks that the two go together.
2. **The factory can read and write issues.** It uses the same GitHub sign-in as for pull
   requests (`GITHUB_TOKEN`, or your `gh` login). The token needs to read and write issues and
   labels, and to read collaborators, which is how it tells who may approve.
3. **Pick the gates.** The defaults are `spec_approval: human`, `plan_check: ai` and
   `change_approval: human`. To let the factory go from issue to merge on its own, use
   `change_approval: ai` with `auto_merge: true`. See [Gates](#gates).

Then, inside the repository:

```console
$ factory watch
Watching you/your-repo for open issues labelled "factory", every 60s
```

`watch` runs in the foreground. It checks for issues every 60 seconds (`--interval <s>`), and
moves every open work item as far as it can go each time. `--once` makes a single pass and exits,
which is handy for scripts and for trying it out. Give it several project folders to watch them
all: `factory watch ../orders ../web`.

The first Ctrl-C lets the steps in progress finish. A second Ctrl-C stops at once. Either way,
everything is in the event log, so the next `factory watch` carries on. It closes runs that were
cut off, and a build that was cut off is built again from the start. Only one `watch` may run per
factory home (`~/.cradleworks`).

## What happens on the issue

Open an issue and add the **`factory`** label (or the label you give `--label`). Issues without
the label are left alone.

**Picked up.** The factory comments `Picked up as wi_…` and labels the issue `factory:received`.
While it works, one `factory:<state>` label always shows where the issue stands:
`factory:awaiting_spec_approval`, `factory:planning`, `factory:in_progress`, `factory:merged`,
`factory:blocked`, and so on. An approved breakdown shows `factory:broken_down`.

**Questions (sometimes).** If the issue leaves something important open, the spec agent asks up
to five questions in one comment, addressed to whoever opened the issue. Answer in a normal
comment, in your own words. On its next pass the factory writes the spec, with your answers in
it. There is only one round of questions. Anything still unclear after that becomes a stated
assumption in the spec, which you can correct when you review it.

**The spec.** The factory posts the spec as a comment:

```markdown
## Spec, version 1: Export orders as CSV

### Problem
Shop owners want their orders in a spreadsheet.

### Acceptance criteria
1. GET /orders/export returns text/csv with one row per order
2. …

### Out of scope
- Scheduled exports

### Assumptions
- Prices are exported in the order's currency, without conversion

_Reply **`/approve`** to start planning, or **`/reject <what to change>`** for a new version. Only people with write access can decide._
```

Reply `/approve`, or `/reject Exports must include refunds` to get version 2. The spec agent sees
your reason and its previous version. Only people with **write access** to the repository can
decide. Commands from anyone else are ignored, and so are commands written before the spec
version they would apply to.

**The plan.** Next the planner proposes the tasks, as a table on the issue: each task's title,
size, the tasks it waits for, and the repository it goes to. The factory itself checks the plan
first:

- at most 8 tasks, each `small` or `medium`, never `large`
- every acceptance criterion covered by at least one task, or by a step left for a person (below)
- dependencies that exist and don't form a cycle
- only repositories the project offers (see [More than one repository](#more-than-one-repository))
- tasks in different repositories ordered, or a reason they need nothing from each other

A plan that breaks these rules goes back to the planner once, with the problems listed. If the
second plan breaks them too, the work item stops as blocked. After that the plan check gate
decides, by default an ai checker.

The factory only changes code and merges it. Steps that need a person or a system outside the
repositories, such as publishing a release, deploying, or creating a secret or an account, are
never tasks. The planner lists them under **After this merges, a person needs to** on the plan,
and the ai plan checker sends back a plan that makes a task wait on one. When an acceptance
criterion can only be met that way, for example "the compatibility test runs the released
client", the step names that criterion, and the ai plan checker judges whether it really needs a
person. They're repeated in the
`Done` comment, and `factory status <wi>` shows them under `Left for a person`. If a repository's
own instructions say "release first, then add the test", the test is listed there too, for after
the release.

**The tasks.** Each task is built and verified exactly as in
[Verify, rework and approve](verify-and-approve.md), and becomes its own pull request. The PR
says `Part of <issue>`, and the issue gets a link to it. Tasks that wait for nothing start
straight away, up to `concurrency` at a time. A task that depends on others starts only after
they have **merged**, from the updated base branch, so it builds on their work.

When a task passes Verify and the change gate is `human`, the issue says so with the PR link.
Approve it on the PR (or `factory approve <task>`), and merge it yourself or with
`factory approve <task> --merge`. The next pass of `watch` sees the merge and starts the tasks
that were waiting for it.

That is how a plan of **one task** goes. A plan of several works on a branch of its own, so
nothing reaches the base branch half done; see the next section.

### Work of several tasks: a branch of its own

When the plan has more than one task, the factory makes a branch for the work item,
`factory/wi-<id>`, from the base branch in every repository the tasks change, before the first
task starts. Then:

1. **Each task's pull request goes into that branch**, not the base. It merges there as soon as
   Verify passes, the reviewer's verdict standing in for a person; a task that depends on it
   starts from the branch with it merged. Nothing is in the base branch yet.
2. **When every task has merged, the whole feature is checked.** The factory merges in whatever
   the base branch gained meanwhile, opens one pull request per repository from the work item's
   branch into the base, and verifies each: the project's checks, every task's acceptance tests
   run together, screenshots, and the reviewer reading the whole change against the spec. If it
   fails, the implementer fixes it on the work item's branch, and it's checked again.
3. **The change gate decides once, for the whole feature**, by the `change_approval` of the
   repository the issue is in. With `human`, the default, you approve it: in the console, with
   `factory approve <task>` on any of those pull requests' tasks, or with an approving review on
   any of them from someone with write access to the issue's repository. Requesting changes on
   one sends it back to be fixed. With `ai`, the reviewer's verdict on each counts, and the work
   goes from issue to merge on its own.
4. **It merges once every repository's check has passed and been approved, one repository at a
   time, in plan order** (a service before the client that uses it), as a merge commit, so each
   task's commit stays in the history. The work item's branch is
   then deleted. If the base branch moved since the check, its new commits are merged in and the
   feature is checked again first, then waits for your approval again. If they conflict, the work
   item stops for a person: merge the base into the branch by hand, then reply `/retry`.

Cancelling the work item (`factory cancel`, or closing the issue) closes its open pull requests
and deletes its branch; the base branch never had any of it.

If any task changed files the gates always keep for a person, such as `.factory/` or
`CODEOWNERS`, a person decides on the whole feature, whatever `change_approval` says, and merges
that repository's pull request themselves.

This needs a source control the factory can keep such a branch with, which GitHub and the local
git used for tests are. With another, every task merges into the base branch as it passes.

**Done.** When every task has merged, the factory comments `Done: 3 pull requests merged` with
the list, and anything left for a person, and labels the issue `factory:merged`. That happens
whichever way the last merge was made: by `watch`, by `factory approve --merge`, or on the pull
request followed by `factory sync`.

Then, if nothing is left for a person, the factory closes the issue, as GitHub does for a pull
request that says `Closes #12`. If the plan left steps for a person, such as setting a secret in
the deployment, the issue stays open, the console shows it under **Needs you** with the list, and
the `Done` comment says what to do next. When the steps are done (or one doesn't apply), reply
**`/done`** on the issue, press **Mark done and close the issue** in the console, or run
`factory done <wi>`: the factory records who said so and closes the issue. Closing the issue
yourself counts the same. Teams that close issues only after a release or a check of
their own can turn this off with `issues.close_when_done: false`. A closed issue is reopened like
any other; the factory doesn't pick finished work up again.

## A request too big for one: break it down

Some requests are projects, not changes: "move the app to a new stack", "add accounts and roles
across the app", "replace the payment provider". One spec can't describe them well, a plan holds
at most 8 tasks, and none of it would reach the base branch until all of it was done. Ask the
factory to break such a request down instead of building it: label the issue **`factory`** and
**`factory-breakdown`**.

```text
 issue labelled "factory" and "factory-breakdown"
   │
   ▼
 Breakdown ─ breakdown agent (read-only): reads the project, proposes smaller requests, in order
   │
   ▼
 decision ── you: /approve or /reject <why>   (follows spec_approval: or an ai checker, or skip)
   │
   ▼
 you submit them, one at a time: /submit <n>
   │
   ▼
 each becomes an issue labelled "factory" of its own: spec, plan, pull requests, merged
```

Nothing is built from the breakdown itself. The agent answers on the issue with a short account
of what the project is today and a numbered list of requests. Each request has a title, a body
written as you'd write the issue (naming the code it changes or replaces), a size, and the
requests it comes after. Requests can only come after ones earlier in the list, so the list is
also the order to do them in.

Check the breakdown the way you'd check a spec: is every part of what you asked for in some
request, is each one a single feature you could check when it merges, and is the order right?
`/reject` with what to change gets a new version.

Once it's approved, submit the requests when you're ready for each, on the breakdown's issue:

| Command | Does |
| --- | --- |
| `/submit <n>` | Opens request `<n>` as a new issue, labelled like the breakdown (without `factory-breakdown`), linked back to it. The factory takes it up at its next pass. |
| `/submit <n> anyway` | The same, before the requests it comes after have merged. |

Only people with write access can submit. A request waits until the work of every request it
comes after has **merged**, not just been submitted, so its spec is written against code that's
there. The factory answers each `/submit` once, on the issue: with the new issue's link, or with
why it didn't open it. `factory status <wi>` lists each request and the issue it became.

Once every request has been submitted and its work has merged, the breakdown is done: the factory
comments `Done: all 15 requests merged` on its issue, with each request and whether it still has
steps left for a person, and closes it (unless `issues.close_when_done` is `false`). Requests with
steps left stay open on their own issues.

**When to use which label:** use `factory` alone when you can describe one change you'd approve in
one go: a feature or a fix whose spec would have a handful to a dozen acceptance criteria. Add
`factory-breakdown` when you're describing a goal that needs several such changes and you'd like
the factory to work out what they are. A breakdown of something small costs a little time: you
get a list of one or two to submit. The other way round, a plain request whose plan needs more
than 8 tasks stops, and says on the issue that it's better broken down;
`factory request --breakdown --instead-of <wi>` (or **Break it down instead** in the console)
opens a breakdown with the same title and description and cancels the original.

You can also open requests from the CLI: `factory request "<title>" --body "<text>"` opens an
issue labelled `factory`, and `--breakdown` adds `factory-breakdown`. This needs a tracker that can
open issues (GitHub can; with others, open the issue there).

## Write an issue, review a spec

The spec agent works from the issue and the code, so it does better when the issue says:

- **who has the problem, and what they're trying to do.** "Shop owners need their orders in a
  spreadsheet" beats "add CSV export".
- **what done looks like**, with any limits you already know: status codes, sizes, which callers
  must keep working.
- **what is out of scope**, if someone might reasonably assume it isn't.

It doesn't need to say how to build it. The agent reads the code for that.

Before you `/approve` a spec, check three things:

1. **Each acceptance criterion is something you could check yourself**: an input, an output, a
   status code, a message. These criteria are what the tester writes tests for and what the
   reviewer judges against.
2. **Nothing you asked for is missing, and nothing extra slipped in.** Extras belong under
   "Out of scope".
3. **The assumptions are ones you agree with.** Anything the issue left open is listed there.
   This is the cheapest place to correct it: a `/reject` with one sentence costs a new spec
   version, not a rebuilt pull request.

## Commands

| Where | Command | Who | Does |
| --- | --- | --- | --- |
| issue | `/approve [note]` | write access | Approves the spec or plan that's waiting |
| issue | `/reject <reason>` | write access | Sends it back; the reason goes to the agent. A reject without a reason is ignored. |
| issue | `/retry` | write access | Continues a work item that's blocked |
| issue | `/retry <note>` | write access | After a task needs a person: gives it another attempt, and the note (what to do differently) goes to the builder, the reviewer and the tester |
| issue | `/submit <n> [anyway]` | write access | Opens request `<n>` of an approved breakdown as an issue of its own |
| issue | any reply | the requester (or anyone) | Answers the spec agent's questions |
| CLI | `factory approve <wi>` | you | Same as `/approve` |
| CLI | `factory reject <wi> --reason <text>` | you | Same as `/reject` |
| CLI | `factory resume <wi>` | you | Same as `/retry` |
| CLI | `factory breakdown submit <wi> <n> [--anyway]` | you | Same as `/submit` |
| CLI | `factory request "<title>" [--breakdown]` | you | Opens a new issue for the factory |
| CLI | `factory status <wi>` | you | Spec version, questions, proposed plan, tasks, runs and gates |

A command must start its own line. When several are waiting, the last one counts.

**Closing the issue** cancels the work item. Its open pull requests stay open, so close them on
GitHub if you want to. **Removing the label** pauses the work: `watch` stops moving it until the
label is back.

## Gates

`spec_approval` and `plan_check` each take `human`, `ai` or `skip`:

- `human`: you decide on the issue (or from the CLI).
- `ai`: a checker agent reads the issue and the spec (or the spec and the plan), approves or
  sends it back with reasons, and posts its verdict on the issue. If it sends the same work item
  back **twice**, the gate turns into `human` for that work item, so an argument between two
  agents can't loop.
- `skip`: approved on the spot, and recorded as skipped.

Every decision is recorded with who made it and why, and shows in `factory status` and
`factory log`.

## The spec in the repository

Drafts and every version live in the factory's event log. With `specs: repo` (the default), the
**approved** spec is also committed to `.factory/specs/issue-<n>-<title>.md` as part of the first
task's pull request, so it's reviewed and merged with the code. Each implementer and reviewer
sees the spec along with its own task. With `specs: factory` nothing is written to the
repository.

## The tester

With `verify.tester: true` (the default), Verify gets one more check for work from issues. A
tester agent writes acceptance tests for the criteria its task covers. It writes them from the
spec, on the base branch, **without seeing the implementer's change**. The tests are new files
named `*acceptance*`. They're written once per task and kept in the event log, not in the pull
request.

On every Verify, after the project's own checks pass, the tests are applied to the branch and the
project's `test` command runs as the `acceptance` check. If it fails, the task goes back for
rework, and the implementer sees the failing output and the tests themselves. If the tests don't
apply to the branch, the check is marked skipped and the reviewer decides as usual.

A test can be wrong too: it may not compile, or may ask for something the spec never said. The
implementer won't bend sound code to such a test. If, on rework, it changes nothing and says why,
the tester reviews its own test once. It sees the branch, the failure and the implementer's
reason, and judges the test against the spec:

- **revised**: it fixes the test, and Verify runs again with the new version.
- **upheld**: the code misses the spec. The task escalates, and the reason gives both sides.

Only the tester can change its tests. If you side with the implementer, retry with a note that
says what the test should check (for example `/retry Tester: give the second classified another
title`). The note reaches the tester too, and a person's note gives it another review, so it can
fix the test even after it has used its own.

The reviewer is shown the acceptance tests and asked not to request a change that would make one
of them fail. Where it thinks a test misreads the spec, it asks a person instead, so the work does
not go back and forth between the two.

`factory log <run>` shows the review as a `tests` line.

Set `verify.tester: false` to leave it out. Hand-written tasks from `factory submit` have no spec,
so there is nothing for the tester to work from.

## Screenshots of UI changes

For a change to a user interface, the person at the change gate needs to see it, not only read the
diff. Screenshots are **off until you turn them on**: without `verify.screenshots`, no agent is
asked for any, and nothing is kept, even for a web app.

### Turn them on

Four things are needed. Each is a change to your repository, and the last three are what most often
goes missing.

1. **A folder for them**, in `.factory/factory.yaml`:

   ```yaml
   verify:
     tester: true
     screenshots: .factory-screenshots
   ```

   Add the folder to `.gitignore` too, so screenshots from runs on your own machine stay out of
   commits.

2. **A browser in the sandbox image.** The tests run inside the sandbox, which can reach only the
   hosts in `sandbox.network.allow`, so install the browser when you build the image. With
   Playwright, install your project's packages and Chromium together, so the browser matches the
   Playwright version in your lock file:

   ```dockerfile
   ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
   COPY --from=project package.json package-lock.json /tmp/deps/
   RUN cd /tmp/deps \
    && npm ci --cache /opt/npm-cache --no-audit --no-fund \
    && npx playwright install --with-deps chromium \
    && cd / && rm -rf /tmp/deps /var/lib/apt/lists/* \
    && chmod -R a+rwX /opt/npm-cache /opt/ms-playwright
   ENV npm_config_cache=/opt/npm-cache
   ```

   Build it with `docker build --build-context project=. -t <image>:<next tag> .factory/image`,
   and set the new tag as `stack.image`.

3. **A way to run the app in the sandbox, with no outside services.** The browser tests start
   the app themselves, for example through Playwright's `webServer`, and it must come up with
   nothing but what is in the sandbox. For a front end, a mode that serves sample data is enough.
   An app that needs a database needs one that starts inside the sandbox too, such as an embedded
   or in-memory database loaded with sample data, or [a related repository started by
   Verify](#testing-against-a-related-repository) for an API.

4. **Browser tests in the `test` command.** Verify runs `stack.test`, so the browser tests must
   be part of it (for example `"test": "vitest run && playwright test"`). A small helper the tests
   share, such as `shot(page, name)` saving `.factory-screenshots/<name>.png`, keeps the names
   right.

Then check it once by hand: build the image, run the `test` command in it, and look for PNGs in
the folder. `factory validate` checks the image exists, but not that a browser runs in it.

A skill that shows agents how to start the app and use the browser tool, given to the tester and
implementer, makes the screenshots dependable. See [Skills](add-a-project.md#skills).

### What you get

The tester is asked to make its tests save a PNG for each acceptance criterion a person can
see, named after it: `.factory-screenshots/criterion-2-cancel-button-disabled.png`. Any test the
project's `test` command runs may save screenshots there too. After the checks, Verify keeps every
PNG in the folder:

- in a commit of its own under `refs/factory/screenshots/<task>`, outside every branch, so merging
  the change adds none of them;
- in a comment on the pull request, each under its criterion;
- on the task, for consoles to show beside the change gate.

The folder is cleared before the builder's commit and before the tester's tests are taken, so a
screenshot never becomes part of the change. Up to 20 are kept per Verify, at most 5 MB each; each
Verify replaces the last one's. Hand-written tasks from `factory submit` have no tester, so they
get screenshots only from tests the project already has.

### When there are none

Keeping screenshots never fails Verify, so a change can pass with none. Find out why:

- **No `screenshots` line in `factory log <verify-run>`**: `verify.screenshots` isn't set for
  this repository.
- **`no screenshots in .factory-screenshots/`**: the tests didn't save any. Usually the image has
  no browser, the browser tests aren't in the `test` command, or the app couldn't start in the
  sandbox. The `test` check's output in `factory log <verify-run> --full` shows which.
- **`can't keep files outside a branch`** or **`not kept: …`**: the source control adapter
  couldn't store them. GitHub can.

## More than one repository

A change sometimes spans a service and its client. List the other repositories in
`related_repos`, as paths from this one:

```yaml
related_repos: [../ref-notifications-client]
```

Each must be a checkout with its own `.factory/factory.yaml` and the same `scm`. The planner is
told about them by project name and may give a task to one. That task is built, verified and
merged in its own repository, with that repository's image, commands, rules and gates. It still
appears in this issue's plan and progress.

### Where to open the issue

Open it in the repository whose `related_repos` lists the others, and run `factory watch` there.
The issue is only ever watched in the repository where it was opened, so the spec, its approval
and the progress all stay on that one issue. `/approve` on the spec counts from people with write
access to that repository. With a single task, its pull request is approved under its own
repository's change gate, by that repository's people. With several, you approve the whole
feature once, across every repository, as above.

`related_repos` works one way: if the service lists the client, an issue in the service can give
tasks to the client, not the other way round. Two common setups:

- **One home repository.** Usually the one that owns the contract, such as the service. It lists
  the others, and every issue that spans them is opened there.
- **Either repository.** Each lists the other, and `factory watch ../service ../client` watches
  both. Open the issue wherever it starts.

### Tasks that build on each other

When a task uses what a task in another repository adds (an endpoint, a field, a message), the
planner makes it depend on that task. It then starts only after that change merges, and its
implementer and reviewer are given, to read:

- the change itself, as Verify passed it;
- the other repository as it is after the merge.

So the client's implementer sees the endpoint the service actually added, not only the plan's
description of it. `factory log` shows this as a `builds on` line.

Tasks in different repositories that don't depend on each other run in parallel. The plan check
refuses such a pair unless the planner says why they need nothing from each other; the reason is
in the task's description, where the plan check and you can judge it.

### Testing against a related repository

A web front end's tests can talk to the real API, as a developer runs both on their machine. In
the front end's `.factory/factory.yaml`, list the API as a service Verify starts, and give the
tests its address:

```yaml
related_repos: [../bookings-api]
verify:
  services:
    - repo: bookings-api              # its project name
      setup: npm ci --prefer-offline --no-audit --no-fund
      start: npm run dev:local        # keeps running; needs no outside database
      ready: http://127.0.0.1:3000/health
  test_env:
    VITE_API_URL: http://127.0.0.1:3000
```

When the front end's task is verified, Verify clones the API from the work item's branch there
(or, with no such branch, from its default branch) as it is then, starts it beside the front end in the same sandbox, waits until `ready` answers, and runs
the front end's checks and the tester's acceptance tests with `test_env` set. The API is started
again before the acceptance tests and before any second run of a failed check, so each starts
from a fresh one, and stopped when the tests are done.

Every test in one run shares that running API: what one test changes there, such as a cancelled
booking, is still changed for the tests after it. Give the service a way to put its sample data
back (a reset endpoint that only its local mode has, say), and have the project's tests call it
before each test. The implementer and tester are told about this.

So the API under test always has this work item's change to it: a front-end task that uses a new
endpoint depends on the API task, starts only after that merges into the work item's branch, and
is tested against that branch. The whole feature's final check starts the API from there too, so
both sides are tested together before either reaches the base branch. The API's code never comes from the sandbox image. The image may hold the API's
dependencies, to save downloading them; a dependency the change added is downloaded by the
`setup` command, if `sandbox.network.allow` lists the package registry.

The evidence on the pull request and in the console says which commit of each service the tests
ran against. If a service can't be started, the task goes to a person with the service's output,
since building the front end again can't fix it. The implementer and tester are told what runs
beside the tests and which variables are set, but nothing is started while they work.

The service needs a way to run without outside systems, such as an in-memory or embedded
database with a little sample data. Its addresses are on `127.0.0.1`, which a sandbox can always
reach, whatever `sandbox.network` says.

### What it doesn't do yet

- A repository's Verify runs only its own build and tests, plus the services it lists in
  `verify.services`.
- A plan of one task, or a source control that can't keep a branch per work item, merges each
  task into the base branch as it passes, with nothing rolled back if a later task escalates.
- Every repository must be a checkout on the machine that runs the factory.

## Working from another branch

To have the work start from a branch other than the default and merge back into it, put this
line in the issue body:

```markdown
<!-- cradleworks: base=release/2 -->
```

It's an HTML comment, so it doesn't show on GitHub. It applies to every repository the work
touches, so with `related_repos` the branch must exist in each of them.

## When it stops

`watch` prints one line whenever a work item's situation changes:

```text
#14 picked up as wi_8c2…
#14 spec v1: Export orders as CSV (4 acceptance criteria)
#14 awaiting_spec_approval, waiting for spec approval: /approve or /reject on the issue
#14 spec_approval approved (human) by sam
#14 plan_check approved (ai) by plan checker (claude-sonnet-5-5)
#14 [Add the CSV writer] Opened https://github.com/you/shop/pull/31
#14 [Add the CSV writer] ready, ready for review: https://github.com/you/shop/pull/31
#14 in_progress, waiting for tasks: 1 ready for review, 2 waiting on their dependencies
```

A work item that is **blocked** says why, both on the issue and in `factory status <wi>`. That
happens when the spec agent couldn't produce a spec, or the planner's plan broke the rules twice.
Fix what's needed, for example by making the issue clearer, then reply `/retry` (or
`factory resume <wi>`, or **Try again** in the console). A task that
**escalates** (needs a person) says why on the issue and in the console, in plain words: what
went wrong (a check that kept failing and the failing tests, a reviewer that kept sending it back,
the reviewer and the tests asking for opposite things, or an implementer that thinks a test is
wrong), and what you can try, with an example note. Reply `/retry <your note>`
to give it another attempt. The note reaches the builder, the reviewer and the tester on every later attempt, and where it
differs from the spec, the note wins for that task (so you can settle something the spec got wrong). **Retry** in the console, with its note
field, and `factory retry <task> --note "…"` do the same. A task that **fails** is final:
`factory cancel <wi>`, or file the task again. See
[Verify, rework and approve](verify-and-approve.md).

Every agent run, including the spec, plan, check and tester runs, has its own event log:
`factory log <wi>` replays them all.
