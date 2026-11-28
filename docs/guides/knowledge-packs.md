# Knowledge packs

A knowledge pack is your team's way of building things (a service framework, a UI kit, a security
policy) written once and shared by every repository that uses it. It can hold rules, skills,
prompt additions, agent checks, Verify commands, and read-only repositories for agents to learn
from. A repository subscribes to the packs it needs; its own `.factory/` folder still adds to them
and can leave out what doesn't fit.

Use a pack when the same rules or skills would otherwise be copied into many repositories. For
one repository's own conventions, keep using [rules, skills and prompt additions](customizing.md)
in its `.factory/` folder.

## What a pack looks like

A pack is a folder, in a git repository or on this machine:

```text
java-service/
  pack.yaml                 name, version, what it extends and needs
  summary.md                a few lines: what the pack gives, for the specifier and planner
  rules/*.md                conventions, each with optional front matter
  skills/<name>/SKILL.md    procedures, the same format as a repository's skills
  prompts/<role>.md         an addition to one role's instructions
  checks/<name>.yaml        an agent check for Verify, using one of the pack's skills
  drill/<name>/             changes with a known verdict for that check
  commands.yaml             commands Verify runs on every change
  read_only_repos.yaml      repositories agents may read for examples
```

Every file but `pack.yaml` is optional. `pack.yaml`:

```yaml
name: java-service               # lowercase letters, digits and dashes
version: 3.2                     # shown in logs; the commit is what's pinned
description: How we build Spring services
extends: [base]                  # another pack: a folder beside this one, or { source, path, ref }
requires: [java -version]        # commands that must succeed in the project's image
applies_to: [services/**]        # optional: the pack's rules cover only these files
```

A rule, or a skill's `SKILL.md`, can start with front matter that says who gets it:

```markdown
---
description: How HTTP endpoints are declared
roles: [implementer, reviewer]   # default: every role
applies_to: [src/main/**/web/**] # rules only: the files it is about
required: true                   # always read first, and a repository can't leave it out
---
Declare endpoints with the shared starter's annotations...
```

A skill can also say `always: true` to be given in full, rather than on demand.

A check, `checks/conventions.yaml`:

```yaml
skill: conventions        # one of the pack's skills
blocks: true              # its findings can fail Verify; needs drill cases, or it stays advisory
max_share: 0.1            # at most this share of the task's budget
```

`commands.yaml` maps names to commands, and `read_only_repos.yaml` lists repositories with
`name`, `source`, optional `path`, `ref` and `description`:

```yaml
# commands.yaml
archtest: ./gradlew -q archTest
```

```yaml
# read_only_repos.yaml
- name: sample-service
  source: https://github.com/<owner>/sample-service.git
  ref: main
  description: A small service built the way this pack describes
```

## Subscribe a repository

```sh
factory packs add https://github.com/<owner>/<packs-repo>.git --path java-service --ref v3
factory validate
```

`add` writes the subscription to `context.packs` in `.factory/factory.yaml` and pins the pack, each
pack it extends, and each read-only repository in `.factory/packs.lock`, with a commit and a
content hash. It prints what the pack holds, any scripts its skills carry, and every command Verify
will now run. Nothing is committed: review it and commit it like any change to `.factory/`, which
always waits for a person.

| Command | Does |
| --- | --- |
| `factory packs list` | Each pinned pack and read-only repository, at its commit, with what it holds |
| `factory packs update [<name>...]` | Moves the named packs (or all) to the newest commit of their `ref`; `--ref <tag>` with one name changes what it follows |
| `factory packs remove <name>` | Drops the subscription and its lock entries |

Runs always use the commits in `.factory/packs.lock` on the base branch. A new pack version reaches
a repository only through a reviewed `factory packs update`.

## How agents use it

The factory fetches packs itself, on its own side; nothing in the sandbox can reach the pack's
source. For each run:

- **Rules** that are required, chosen for the task, or not limited by `applies_to` are given in
  full. The rest are listed by path, description and the files they cover, for the agent to open
  when its work gets there. The reviewer also gets in full the rules that cover the files the
  change touched.
- **Skills** are offered on demand, the same as a repository's own, or given in full when they are
  required, `always`, or chosen for the task.
- **Summaries** go to the specifier and the planner, so a spec builds on what the pack provides
  rather than reinventing it.
- **The planner chooses.** It sees a list of the packs' skills, rules and read-only repositories
  and names the ones each task should use (`skill:add-endpoint`, `repo:sample-service`). The
  implementer, tester and reviewer of that task get those in full.
- **Read-only repositories** are cloned at the commit pinned in `.factory/packs.lock` (the
  organization's pack's at their newest) into `read-only-repos/<name>` next to
  the checkout. Agents can read and copy from them; changes there are never kept. Unlike
  [`related_repos`](../reference/configuration.md), which the factory changes, they are only for reading.
- **Checks and commands** join Verify's, on every change: the pack's commands run with the
  repository's own (a pack command named `build`, `lint` or `test` takes that place when the
  repository has none), and its checks after the repository's checks.
- **Citations.** The reviewer and agent checks can name the rule a finding breaks. On rework, that
  rule is given to the implementer in full.

All of it shares the same 256 KB context budget, filled in this order: the repository's own prompt
addition, then pack prompt additions and chosen or required items, the repository's skills, pack
skills and summaries, the repository's rules, pack rules, and the lists. Anything that doesn't fit
is left out and logged; a required item that doesn't fit stops the run.

## Layers, and when two of them clash

Knowledge comes in layers, each adding to the one before: the organization's pack (if the factory
has one), then the subscribed packs in lock order, then the repository's own `.factory/`.

- Rules and prompt additions always add up.
- Skills, checks, commands and read-only repositories each have one name space. If two layers
  define the same name, the run stops with an error naming both, until the repository lists the
  one it doesn't want under `context.overrides`, by its id:

  ```yaml
  context:
    overrides:
      - java-service/skills/add-endpoint     # we keep our own add-endpoint
      - java-service/commands/archtest
  ```

- A pack item marked `required` can't be overridden.
- A pack command can't reuse the name of a `stack` command.

Item ids: `<pack>/rules/<file>.md`, `<pack>/skills/<name>`, `<pack>/checks/<name>`,
`<pack>/commands/<name>`, `<pack>/read_only_repos/<name>` and `<pack>/prompts/<role>.md`.

## The organization's pack

A factory can carry one pack for every repository it works on, set with the environment variable
`CRADLEWORKS_ORG_PACK` on the machine that runs it:

```sh
export CRADLEWORKS_ORG_PACK='https://github.com/<org>/.factory'           # the repository's root
export CRADLEWORKS_ORG_PACK='https://github.com/<org>/standards#org@v2'   # a folder in it, at a ref
```

Unlike subscribed packs, the organization's pack is read at the newest commit of its ref on every
run and isn't pinned in any repository's lock: a change to it reaches every repository at once, so
review changes to it as carefully as changes to the factory itself.

## Check and watch it

- `factory validate` checks the lock against `context.packs`, each pack against its pinned hash,
  clashes between layers, overrides that match nothing, scopes that match no file in the
  repository, commands a pack needs in the image, a blocking check with no drill cases, and a
  repository listed in both `read_only_repos` and `related_repos`.
- `factory context <role>` shows what that role would be given, before any run:
  `factory context implementer --task <id> --prompt` for a planned task, or
  `factory context reviewer --files <path>` for a change touching that file.
- The run log (`factory log`) and the run page in `factory console` show which packs were loaded
  at which commits, every rule and skill given with where it came from, which listed rules and
  repositories the agent opened, and what was left out.
- To see whether a pack version helped, run your [eval suite](measuring.md) before and after
  `factory packs update`.
