# Agent workflows: a planner, builders and a reviewer

Status: **built, first version (2026-10-21).** `kit/harness/bin/workflow.mjs` runs it,
`kit/claude/agents/` holds the agents, and the page shows it (a badge per working task, each task's
own steps in the inspector, and a Graph | Workflow switch). The choices made, against the
decisions listed at the end:

**Changed 2026-12-14 (the fast loop).** A task took 45 to 90 minutes: about six agents in a row and
the checks run about three times. Now research and design run once per feature (`feature_steps`,
notes in `harness/features/<feature>/`); each task gets one builder, which writes its own tests (the
`test-edits` gate refuses edits to existing tests, so the test writer is gone); the checks run once
per task and the reviewer reads their result; a task gets its own reviewer only when it is sensitive
(and then the security reviewer too) or big, and the rest of a feature is reviewed once at converge;
tasks merge in batches after one full suite run. The rest of this page is the first version.

- **Agents:** six, not three. A researcher (background, and the best way to do the task) and a
  test writer (tests from the acceptance lines, before the build) run before the builder, and a
  security reviewer runs after the reviewer, on every task.
- **Designer (added 2026-10-21):** a seventh agent, `designer`, runs between the researcher and
  the test writer, only for tasks whose phase is `ui` or `design` (a step's `phases` list). It
  writes a design note the builder follows and the reviewer checks. Its method follows the
  design skills in Ultimate UI (style-scout, design-system-init, component-sourcing, ui-review).
- **Tasks at once:** every ready task, capped by `max_parallel` (4).
- **Approval:** a task merges itself when both reviewers pass, unless the security reviewer marks
  it sensitive or the merge conflicts; then it waits in `approve`. Settable in `workflow.json`
  (`merge`: `auto-unless-sensitive`, `always`, `never`).
- **Retries:** a failed check goes back to a new builder, up to `attempts` (2), then blocked.
- **Approve:** merges locally; nothing is pushed.
- **Models:** Opus for the planner and both reviewers, Sonnet for the rest.
- **The loop stays:** `build` mode is unchanged; `workflow` is another mode for ▶.

Where this document and the code differ, the code is right. The rest of the text below is the
design as it was proposed.

## Contents

1. [Today net-werk runs one agent at a time](#today-net-werk-runs-one-agent-at-a-time)
2. [The multi-role version splits the work into four jobs](#the-multi-role-version-splits-the-work-into-four-jobs)
3. [Roles hand work to each other through files and git](#roles-hand-work-to-each-other-through-files-and-git)
4. [A run stops at the approval step and waits for a person](#a-run-stops-at-the-approval-step-and-waits-for-a-person)
5. [Worked example: one long task from spec to merge](#worked-example-one-long-task-from-spec-to-merge)
6. [What the sources say](#what-the-sources-say)
7. [What a production system adds](#what-a-production-system-adds)
8. [What to set up in Claude Code](#what-to-set-up-in-claude-code)
9. [How this differs from the current loop](#how-this-differs-from-the-current-loop)
10. [The "Agent workflows" tab](#the-agent-workflows-tab)
11. [Decisions needed before building](#decisions-needed-before-building)
12. [Sources](#sources)

---

## Today net-werk runs one agent at a time

The kit's `harness/bin/loop.sh` is a shell loop. Each iteration:

1. asks `graph.mjs next` for the one ready task (or stops if there is none);
2. starts a fresh `claude -p` with `prompts/build.md`;
3. that one agent reads the task, sets it to `doing`, writes the code, runs the gates
   (`verify.mjs`), sets it to `done` and commits `task(<id>): …` **directly on the current
   branch**;
4. the loop checks that a commit happened, and stops after two iterations without one.

If `specs/` changed since the last `plan:` commit, the same loop first runs a planning pass
(`prompts/plan.md`) that rewrites the task graph.

So one agent plays every part: it plans its own task, builds it, checks its own work and
commits it. `graph.mjs validate` enforces this: at most one task may be `doing`. The person
reads the result afterwards, in git history.

## The multi-role version splits the work into four jobs

Each job is done by a separate, fresh Claude Code session with its own instructions and its own
tool permissions. No session plays two parts.

| Role | Input | Output | Can change code? | How many |
| --- | --- | --- | --- | --- |
| **Planner** | `specs/`, the repo, the current graph | task files in `harness/graph/`: small, with `depends_on`, `acceptance`, `verify`, `spec` | No (writes task files only) | One, and only when the specs changed |
| **Builder** | one task | commits on that task's own branch, in its own git worktree | Yes, inside its worktree only | One per task; several at once |
| **Reviewer** | one task, plus the builder's branch | a verdict (`pass` or `fail`) with findings tied to the task's `acceptance` lines | No (read-only, may run the gates) | One per finished build |
| **You** | tasks the reviewer passed | merge into `main`, or send back with a note | — | — |

A separate script, the **dispatcher**, does the bookkeeping between them. It is plain code, not
an agent: it picks ready tasks, creates worktrees, starts builders, starts the reviewer when a
builder exits, moves tasks between statuses, writes the event log, and decides when the run
stops. Keeping the bookkeeping in code means every state change happens the same way every time,
and the agents spend their context on the task.

Why split the roles at all:

- **A builder grading its own work is weak evidence.** It has seen its own reasoning and tends
  to agree with it. A reviewer starting from nothing, with only the task, the acceptance lines
  and the diff, checks what is actually there.
- **Parallel builders need separate checkouts.** Two agents editing one working tree overwrite
  each other's files. A git worktree per task gives each builder its own directory and branch.
- **Nothing reaches `main` without a person.** Builders commit to task branches. Only the
  approval step merges. This is what lets the run go unattended: the worst a bad run can do is
  leave branches that you decline.

## Roles hand work to each other through files and git

No agent talks to another agent. Each one reads files when it starts and writes files before it
exits; the dispatcher moves the task to the next role.

| Hand-over | Carried by |
| --- | --- |
| Planner → builders | task files in `harness/graph/` (the same format as today), committed as `plan: …` |
| Dispatcher → builder | the task brief (`graph.mjs` prints it), plus the worktree path and branch name |
| Builder → reviewer | commits on branch `wf/<task-id>`; the builder's final message; the gates' output |
| Reviewer → dispatcher | a JSON verdict (returned as the session's structured output) |
| Reviewer → builder, on `fail` | the findings, appended to the task's `notes:`, which the next builder reads |
| Dispatcher → you | the task in status `approve`, its branch, the verdict file, and a line in the event log |
| You → `main` | a merge commit `task(<id>): …` that also sets the task `done` |
| Any role → net-werk | `harness/runs/<run>/events.jsonl` and one log per agent (formats below) |

### Proposed task statuses

Two statuses are added to today's five, and `doing` may be held by more than one task:

```text
todo ──▶ doing ──▶ review ──▶ approve ──▶ done
           ▲          │           │
           └── fail ──┘           └── sent back by you ──▶ todo
           (attempts < limit; else ▶ blocked)
```

| Status | Meaning | Who sets it |
| --- | --- | --- |
| `todo` | not started, or sent back | planner, dispatcher |
| `doing` | a builder holds it; `claimed_by:` names the builder slot | dispatcher |
| `review` | built and committed on its branch; the reviewer is checking it | dispatcher |
| `approve` | the reviewer passed it; waiting for you to merge | dispatcher |
| `done` | merged into `main` | approval step |
| `blocked` | a builder needs something from you, or the reviewer failed it too many times | builder, dispatcher |
| `dropped` | superseded by a spec change | planner |

New optional fields on a task: `claimed_by` (for example `builder-2`), `branch`
(`wf/<id>`) and `attempts` (how many builds have been tried).

**Only the dispatcher writes status fields, and only in the main checkout.** Builders work in
their own worktrees and never edit existing task files there; if a builder finds work that
belongs to another task, it adds a new task file on its branch, and that file enters the graph
when the branch is merged (so you see it as part of what you approve). This removes the merge
conflicts that would come from several branches each editing the same task file.

A task is ready only when every dependency is `done`, that is, merged. A task whose dependency
is waiting in `approve` waits too. (Whether to relax this is one of the decisions at the end.)

## A run stops at the approval step and waits for a person

A run does not stop the moment one task reaches `approve`. It keeps starting builders on any
other ready task. It stops when one of these is true:

| Stop | Log line (proposed) | Shown as |
| --- | --- | --- |
| Nothing is ready for an agent, and some tasks are in `approve` or are yours | `nothing left for the agents — 3 to approve, 1 yours — stopping.` | **Waiting on you** |
| Every task is `done` or `dropped` | `every task is done — stopping.` | All done |
| The run's task budget or spend limit is used up | `── reached the run's limit (8 builds) ──` | Hit its limit |
| Several builds in a row ended with no commit on their branch | `three builds without a commit — stopping.` | Stopped: no progress |
| You pressed ■ | `── stopped from net-werk ──` | Stopped by you |

When it stops for you, you do three things:

1. **Read.** For each task in `approve`: the task, the reviewer's verdict (each acceptance line
   with where it is met), and the diff of `wf/<id>` against `main`.
2. **Decide.** *Approve* merges the branch into `main`, sets the task `done` in the same commit,
   and removes the worktree. *Send back* sets the task to `todo` with your note added to
   `notes:`; the branch is kept so the next builder continues from it.
3. **Start again.** Merging unlocks the tasks that depended on what you approved. ▶ starts the
   next run.

Nothing is pushed. Pushing and opening pull requests stay your decision, outside net-werk.

## Worked example: one long task from spec to merge

The seeded demo project, Larder, has a pantry app. Suppose you want **"import the pantry from a
CSV file"**, which is too large for one session.

**1. You change the spec.** You add a section to `specs/data.md` describing the CSV columns, what
happens to unknown units and duplicate items, and that no row is ever silently dropped. You
commit it.

**2. You start a run with two builders.** The dispatcher sees that `specs/` changed since the
last `plan:` commit and starts the **planner** in the main checkout, alone.

**3. The planner writes four tasks** and commits `plan: CSV import`:

| Task | Depends on | Acceptance (abridged) |
| --- | --- | --- |
| `csv-parse` | — | parses the documented columns; rejects a row with a reason, never drops it; tests for both |
| `csv-units` | — | maps known units through `units-convert`; unknown units become a rejection reason |
| `import-api` | `csv-parse`, `csv-units` | `POST /import` returns imported and rejected counts; duplicates merge by name |
| `import-ui` | `import-api` | upload screen shows the rejected rows and why |

(If you chose to approve plans first, the run stops here and the plan waits in `approve` like
any other branch.)

**4. Two builders start at once.** `csv-parse` and `csv-units` are both ready and touch different
files, so the dispatcher creates two worktrees:

```text
harness/.worktrees/csv-parse   on branch wf/csv-parse   builder-1
harness/.worktrees/csv-units   on branch wf/csv-units   builder-2
```

Each builder is a fresh `claude -p` running the `builder` agent, with that directory as its
working directory. Each writes code and tests, runs the task's `verify:` and `verify.mjs`, and
commits on its branch. `import-api` and `import-ui` are not ready yet.

**5. The reviewer checks `csv-units` first** (it finished first). It reads the task, the diff
`main...wf/csv-units`, and runs the gates. Verdict: **fail**. One acceptance line is not met:
an unknown unit is converted to grams instead of being reported. The dispatcher appends the
finding to the task's `notes:`, sets `attempts: 1`, and puts the task back to `todo`.

**6. A new builder takes `csv-units` again** on the same branch, reads the reviewer's note, adds
the rejection and a test for it, and commits. The reviewer passes it. Status: `approve`.

**7. `csv-parse` passes review on its first attempt.** Status: `approve`.

**8. The run stops.** Nothing else is ready: `import-api` waits for two tasks that are not yet
merged. The log ends with `nothing left for the agents — 2 to approve — stopping.` net-werk
shows **Waiting on you · 2 to approve**.

**9. You read and approve.** In the Agent workflows tab you open each task: the verdict lists
each acceptance line with the file and test that meets it, and the diff is short. You approve
both. Each becomes a merge commit on `main`: `task(csv-parse): Parse pantry CSV rows`.

**10. You start the next run.** `import-api` is now ready. One builder takes it (only one task is
ready, so only one builder runs), the reviewer passes it, it waits for you; you approve it; the
next run does `import-ui`. Four tasks reached `main`, each one checked by a separate reviewer
and approved by you, and one mistake was caught before you saw it.

## What the sources say

**Anthropic, "Building effective agents."** Names the two patterns used here.
*Orchestrator-workers*: a central step splits a task into subtasks it cannot know in advance,
hands them to workers and combines the results (the planner and the dispatcher).
*Evaluator-optimizer*: one model produces, another evaluates and sends feedback, repeated until
it passes; it works best when the criteria are clear (the reviewer checking `acceptance`
lines). The article also advises starting with the simplest arrangement that works.

**Anthropic, "Effective harnesses for long-running agents."** Two prompts, one harness: an
initializer session writes a feature list, a progress file and an init script; every later
coding session reads the progress file and git log, runs a basic test, picks one unfinished
feature, and commits. Failure modes it lists include declaring victory too early and marking a
feature complete without testing it end to end. The feature list is JSON and agents may only
flip its `passes` field. net-werk's graph already follows this; the reviewer is aimed at the
"marked complete without proof" failure.

**Anthropic, "How we built our multi-agent research system."** A lead agent starts 3 to 5
subagents in parallel, each with an objective, an output format and boundaries, and saves its
plan to memory because long contexts get cut. It reports that multi-agent runs use roughly 15
times the tokens of a chat, and that tasks with many dependencies between parts (it names most
coding tasks) fit parallel agents less well. For code, this argues for parallel builders only
on tasks the graph shows to be independent, and for a small number of them.

**Claude Code docs.** The pieces this design uses, all documented:

- *Subagents* are Markdown files in `.claude/agents/<name>.md` (project) or `~/.claude/agents/`
  (user). Only `name` and `description` are required; other fields include `tools`,
  `disallowedTools`, `model`, `permissionMode`, `maxTurns`, `skills`, `background` and
  `isolation: worktree`. The main session starts them with the `Agent` tool; several can run at
  once, and background ones report back when they finish. `claude --agent <name>` runs a whole
  session as that agent.
- *Headless mode*: `claude -p` with `--output-format stream-json --verbose` (what net-werk's
  `stream.mjs` already reads), `--permission-mode`, `--allowedTools`/`--disallowedTools`,
  `--max-turns`, `--max-budget-usd`, and `--json-schema` (the final `result` event then carries
  `structured_output`). The `result` event also carries `subtype`, `num_turns`,
  `total_cost_usd` and `session_id`.
- *Worktrees*: `claude --worktree <name>` creates `.claude/worktrees/<name>/` on branch
  `worktree-<name>`; plain `git worktree add` works too. Under `-p`, Claude Code does not clean
  worktrees up, so the dispatcher must. A subagent with `isolation: worktree` branches from the
  default branch, not from the session's current commit.
- *Hooks*: `SubagentStart`, `SubagentStop`, `Stop`, `SessionEnd`, `PostToolUse` and others
  receive JSON on stdin (`session_id`, `cwd`, `hook_event_name`, and inside a subagent
  `agent_id` and `agent_type`). A `Stop` or `SubagentStop` hook can refuse to let the agent
  stop (exit code 2, or `{"decision":"block","reason":…}`). A hook that appends its stdin to a
  JSONL file is a simple way to record events for a dashboard.
- *Agent teams* (experimental, off by default) run a lead and several teammate sessions with a
  shared task list and file-based mailboxes. They are **not available under `claude -p`**, so
  they cannot be the basis of an unattended loop. This design uses subagents, headless sessions,
  worktrees and hooks instead.

**Practitioner write-ups.** Jesse Vincent's "How I'm using coding agents in September, 2025"
runs a design and planning session, writes the plan to `docs/plans/`, runs an implementer in a
separate session (and a separate worktree per task), and has a second session review each batch
against the plan before a pull request; he relays between sessions by hand. Simon Willison's
"Embracing the parallel coding agent lifestyle" runs several agents at once in separate
checkouts and notes that reviewing their output is the limit on how many are worth running.
Geoffrey Huntley's Ralph technique, which net-werk already uses, is the single-agent loop this
design extends.

## What a production system adds

JC has watched a company's internal tool run five or more agents at once all day. Without
copying anything specific, its shape confirms the design above and adds a few things worth
keeping in mind for later:

- **A workflow is drawn as a flowchart of step kinds**: a start (an event, a schedule or a
  person), an agent task (which ends `done` or `failed`, and can fan out to several copies), a
  decision on an earlier step's output, a person's approval (approved or denied), a for-each
  over a list, and an output (send a person a message, or open a draft pull request).
- **The run view is live.** The step that is running is highlighted, and a question for a person appears
  as a prompt beside the run instead of blocking it.
- **A person approves at fixed points**: the plan before chunks of it are built, and the result
  as a draft pull request.
- **Every run has hard limits**: time, spend, and a stall timer. Before a limit is reached the
  agent is told to wrap up and report what it has, so a run ends with a partial result rather
  than nothing.
- **"Done" is checked by someone else**: a fresh, read-only checker sees only the task, the
  agent's summary and the evidence it cited, and either accepts it or sends it back once.
- **Later, a fourth kind of agent improves the others**: it proposes changes to an agent's
  instructions and tests them against recorded past runs before a person accepts them. This is
  out of scope for a first version.

The first five map directly onto this design: flowchart steps → the fixed planner / builder /
reviewer / approve sequence; live run view → the tab below; approvals → the `approve` status;
limits → `--max-turns`, `--max-budget-usd` and the run's own budget; the read-only checker →
the reviewer.

## What to set up in Claude Code

There are two ways to use the same three agent files. Start with the first; it needs no new
code.

### Stage 1: in your own sessions, by hand (no code)

**1. Add three agent files to a project**, in `.claude/agents/`. These are short; the task brief
and the project's `CLAUDE.md` carry the specifics.

`.claude/agents/planner.md`

```markdown
---
name: planner
description: Turns a change in specs/ into small tasks in harness/graph/. Writes task files only, never product code.
tools: Read, Grep, Glob, Write, Edit, Bash
model: opus
---
Compare specs/ with the repo and make harness/graph/ describe the remaining work, following
harness/prompts/plan.md. Each task must fit one session, list observable acceptance lines, a
verify command and its spec. Finish with `node harness/bin/graph.mjs validate` and commit
`plan: <what changed>`.
```

`.claude/agents/builder.md`

```markdown
---
name: builder
description: Builds exactly one task from harness/graph in the current worktree, proves it with the gates, and commits on the current branch.
tools: Read, Grep, Glob, Write, Edit, Bash
model: sonnet
permissionMode: acceptEdits
maxTurns: 150
---
You are given one task. Do only that task, following harness/prompts/build.md, except: do not
change the status of any existing task file, and do not merge or push. If the task has notes
from a reviewer, fix those first. Run the task's verify command and node harness/bin/verify.mjs
before you commit. If you need something only a person can give, say so in one line and stop.
```

`.claude/agents/reviewer.md`

```markdown
---
name: reviewer
description: Checks one finished task branch against the task's acceptance lines. Read-only. Returns pass or fail with findings.
tools: Read, Grep, Glob, Bash
disallowedTools: Write, Edit
model: opus
---
You did not write this code. Read the task file, then `git diff main...HEAD`. For each
acceptance line, find the code and the test that meet it, or say it is not met. Run the task's
verify command and node harness/bin/verify.mjs. Fail the task if any acceptance line is unmet,
a gate fails, a test was weakened or deleted, or the diff does work outside the task. Report
each finding with a file and line.
```

**2. Use them from one interactive session.** In a Claude Code session on the project, ask for
it in plain words, for example: *"Use the planner on the spec change. Then, for each ready task,
start a builder subagent in its own worktree in the background, at most two at a time. When a
builder finishes, run the reviewer on its branch. Tell me which branches passed."* The main
session acts as the dispatcher; you read the branches it reports and merge the ones you accept
with `git merge`.

Three details from the docs matter here. A subagent with `isolation: worktree` branches from the
default branch, not from your current commit, and by default Claude Code bases new worktrees on
the *remote* default branch (the `worktree.baseRef` setting; `"head"` uses your local commit), so
check that each builder's branch contains the committed plan. Its worktree is removed
automatically only if it made no changes. And in this stage the reviewer's read-only limit is
only `disallowedTools: Write, Edit`; it still has Bash, which can write files. Stage 2 closes
that by setting the reviewer's allowed commands on the command line.

This stage teaches the pattern and tests the three agent files on real tasks before anything is
automated.

### Stage 2: unattended, from a script

**3. A dispatcher script**, `harness/bin/workflow.mjs`, added to the kit. It is Node rather than
bash because it has to run several builders at once and react as each one exits; the bash that
ships with macOS (3.2) has no `wait -n`, and Node's `child_process` handles this with no
dependencies. Outline:

```text
read harness/workflow.json (builders, attempts, limits)
start a run: create harness/runs/<run-id>/, write a run-start event and the .loop.log header
if specs/ changed since the last plan: commit → run the planner alone, validate the graph
loop:
  while a builder slot is free and a task is ready:
    claim it (status doing, claimed_by, branch, attempts+1)
    git worktree add harness/.worktrees/<id> -b wf/<id>   (or reuse the branch)
    spawn: claude -p "<brief>" --agent builder --output-format stream-json --verbose
           --max-turns N --max-budget-usd X   (cwd = the worktree)
           piped through stream.mjs into runs/<run-id>/agents/builder-<n>.log
  when a builder exits:
    no new commit on its branch → back to todo (or blocked if it said so)
    otherwise → status review; spawn the reviewer in the same worktree with
           --permission-mode dontAsk
           --allowedTools "Read,Grep,Glob,Bash(git diff *),Bash(git log *),Bash(node harness/bin/verify.mjs *)"
           --json-schema <verdict schema>
  when a reviewer exits:
    pass → status approve
    fail → findings into notes; todo, or blocked if attempts reached the limit
  stop when nothing is running and nothing is ready, or a limit is reached
write the stop line to .loop.log and a run-end event
```

The reviewer's tool limits are set on the command line by the script, so they hold even if the
agent file is edited. The verdict comes back as `structured_output` in the `result` event, so
the script never parses free text to learn whether a task passed.

**4. An approval script**, `harness/bin/approve.mjs <id>` and `approve.mjs <id> --send-back
"note"`. Approve: check the task is in `approve`, `git merge --no-ff wf/<id>`, set the task
`done` in the merge commit, name the commit `task(<id>): <title>`, remove the worktree and the
branch. Send back: set `todo`, add the note, commit only the task file. net-werk's buttons and
`net-werk approve` call this script, the same way ✓ Mark done calls `graph.mjs` today.

**5. Settings**, `harness/workflow.json`:

```json
{
  "builders": 2,
  "review_attempts": 2,
  "approve_plan": true,
  "limits": { "builds_per_run": 8, "usd_per_run": 20, "turns_per_agent": 150, "usd_per_agent": 4 }
}
```

**6. Ignore the local state**: add `harness/.worktrees/` and `harness/runs/` to `.gitignore`.
The reviewer's verdicts are summarised into the merge commit and the task's notes, so the
history that matters stays in git.

### Later: the same agents for incoming work

This design builds one product from a spec, which is a job that ends. Handling a stream of
incoming work (issues, error reports, feedback) is a different shape: a fixed sequence of steps
that starts again for each new item, triggered by an event rather than by ▶, with many runs side
by side. That is not designed here. To keep it possible later, the planner, builder and reviewer
files stay general: each takes its input from the brief it is given, not from where the brief
came from, so a per-issue workflow can call the same three agents instead of new ones.

## How this differs from the current loop

| | Current loop (`loop.sh build`) | Agent workflow (`workflow.mjs`) |
| --- | --- | --- |
| Agents per task | one, does everything | a builder, then a reviewer |
| At once | one task | up to `builders` tasks, each in its own worktree |
| Who checks the work | the same agent, via the gates | the gates, then a separate read-only reviewer |
| Where commits go | straight onto the current branch | onto `wf/<id>`; `main` only on your approval |
| Who moves task statuses | the agent, via `graph.mjs set` | the dispatcher script only |
| `doing` | at most one task | up to `builders` tasks, each with `claimed_by` |
| A failed check | the agent fixes it in the same session | the reviewer's findings go into `notes:` and a new builder retries |
| Stops for you when | only human tasks are left | nothing is ready for an agent and tasks wait in `approve` or are yours |
| Progress measured by | commits on the branch | commits on task branches, then merges |
| Cost per task | one session | two sessions or more (a builder plus a reviewer per attempt) |
| What you read | git history, after the fact | a short queue of reviewed branches, before they land |

The two can live side by side: `workflow` becomes another mode ▶ offers, next to `build` and
`plan`. Projects that do not add the dispatcher keep working exactly as now.

## The "Agent workflows" tab

### Where it sits

A view switch at the top of the main area: **Graph** (today's view) and **Agent workflows**.
The left rail (loop card, progress, "Waiting on you") stays on both, and its "Waiting on you"
card gains a count of tasks to approve, so the approval queue is visible from either view.

```text
┌ rail ───────────────┐┌ [Graph] [Agent workflows] ──────────────────────────────────┐┌ inspector ───────┐
│ Run 14 · Running    ││ Agents                                                      ││ csv-units        │
│ 2 building · 1 to   ││ ┌ planner ──── idle · last ran 09:02, 4 tasks ───────────┐  ││ attempt 2 · pass │
│ approve · 37m · $6  ││ ┌ builder-1 ── csv-parse · attempt 1 · 12m ─────────────┐  ││                  │
│                     ││ │ ▸ $ npm test -- csv            turns 41  sonnet       │  ││ Acceptance       │
│ Progress  41 / 81   ││ ┌ builder-2 ── idle ────────────────────────────────────┐  ││ ✓ known units …  │
│                     ││ ┌ reviewer ─── csv-units · attempt 2 · 3m ──────────────┐  ││ ✓ unknown unit … │
│ Waiting on you      ││ │ ▸ $ git diff main...HEAD       turns 9   opus         │  ││   src/units.ts:… │
│ ● 1 to approve      ││                                                            ││                  │
│ ● 2 yours           ││ Tasks                                                      ││ History          │
│                     ││ Ready      Building    Review      Approve     Merged      ││ build 1  fail    │
│                     ││ import-api csv-parse   csv-units   —           units-conv  ││ build 2  pass    │
│                     ││                                                            ││                  │
│                     ││ Runs                                                       ││ [Diff] [Approve] │
│                     ││ 14 running · 13 waiting on you · 12 all done               ││ [Send back…]     │
└─────────────────────┘└────────────────────────────────────────────────────────────┘└──────────────────┘
```

### What it shows per agent

One row per slot (`planner`, `builder-1` … `builder-N`, `reviewer`), in a fixed order so a row
does not move when its agent changes task:

| Field | From |
| --- | --- |
| Role, slot name, model | the agent file's frontmatter; the model from the session's `init` event |
| State: working, idle, finished, failed, stalled | events, plus a process check (below) |
| Task id, title and attempt number | the `agent-start` event |
| Elapsed time | the `agent-start` event's time |
| The latest tool call, and a short row of recent ones | the agent's log, in today's `stream.mjs` format |
| Turns and cost when finished | the `agent-end` event (`num_turns`, `total_cost_usd`) |
| Worktree and branch | the `agent-start` event |

**Is the agent really running?** The same rule net-werk uses for the loop today: an event saying
an agent started is not proof it is still alive. The tab checks for a `claude -p` process whose
working directory is that agent's worktree (the existing `ps` + `lsof` lookup, extended to the
worktree directories). An agent with a start event, no end event and no process is shown as
**stalled**, with the last lines of its log.

### What it shows per run

| Field | From |
| --- | --- |
| Run id, start time, settings (builders, attempts, limits) | `run-start` event |
| State and, once ended, why it stopped | `run-end` event and `.loop.log` stop lines (same table as today) |
| Counts: built, reviewed, passed, failed, sent back, merged | events |
| Spend and duration | sum of `agent-end` costs; first and last event times |
| Task board: Ready · Building · Review · Approve · Merged, plus Blocked | task files (status) |
| Per-task history: each build, each verdict, your decision | events filtered by task |

A list of earlier runs sits below the board; selecting one replays its events into the same
view (read-only).

### Where approve and commit appear

- **The Approve column** of the board, and the rail's "Waiting on you" card, list every task in
  `approve`.
- **Selecting one opens it in the inspector** with: the reviewer's verdict (each acceptance line,
  met or not, with file and line), the gates' result, the attempt history, the diff stat of
  `wf/<id>` against `main`, and a **Diff** view of the full diff (read with `git diff`; nothing is
  written).
- **Approve** asks first (*"Merge wf/csv-units into main as task(csv-units): …?"*), then runs
  the project's `harness/bin/approve.mjs <id>`. The new commit appears under Commits and the
  task turns green on the Graph tab.
- **Send back…** asks for an optional note, then runs `approve.mjs <id> --send-back "<note>"`.
- From a terminal: `net-werk approve <path> <id>` and `net-werk send-back <path> <id> --note "…"`.

These follow the existing security rules: `POST` only, the `X-Net-Werk` header and a
same-origin `Origin`; only the project's own script is run; only tasks in `approve` can be
approved or sent back; `--read-only` hides both buttons. Nothing is pushed.

### What data it reads

net-werk stays a reader of files the project writes, with no dependencies.

| Path | Written by | Contents |
| --- | --- | --- |
| `harness/workflow.json` | you | settings (above). Its presence turns the tab on. |
| `.claude/agents/{planner,builder,reviewer}.md` | you | frontmatter: name, description, model, tools. Parsed with the existing YAML-subset reader. |
| `harness/graph/*.md` | planner, dispatcher, approval | as today, plus `review` / `approve` statuses and `claimed_by`, `branch`, `attempts` |
| `harness/runs/<run-id>/events.jsonl` | dispatcher | one JSON object per line (below) |
| `harness/runs/<run-id>/agents/<slot>.log` | `stream.mjs`, one file per agent | the same line format as `.loop.log` |
| `harness/runs/<run-id>/reviews/<task>-<attempt>.json` | dispatcher | the reviewer's `structured_output` |
| `harness/.loop.log` | dispatcher | run headers and stop lines, so the Graph tab's loop card keeps working |
| git | — | `git worktree list --porcelain`, `git diff --stat main...wf/<id>`, `git log main..wf/<id>` |

**Event lines.** Each has `t` (ISO time), `event`, and fields for that event:

```json
{"t":"2026-10-19T09:14:02Z","event":"run-start","run":"14","builders":2,"limits":{"builds_per_run":8}}
{"t":"2026-10-19T09:14:05Z","event":"agent-start","agent":"builder-1","role":"builder","task":"csv-parse","attempt":1,"branch":"wf/csv-parse","worktree":"harness/.worktrees/csv-parse","pid":48211}
{"t":"2026-10-19T09:26:40Z","event":"agent-end","agent":"builder-1","task":"csv-parse","result":"success","turns":88,"cost_usd":1.92,"commits":3}
{"t":"2026-10-19T09:31:12Z","event":"verdict","task":"csv-units","attempt":1,"verdict":"fail","findings":1}
{"t":"2026-10-19T09:31:12Z","event":"status","task":"csv-units","from":"review","to":"todo"}
{"t":"2026-10-19T10:02:55Z","event":"run-end","reason":"waiting-on-you","approve":2,"human":0}
{"t":"2026-10-19T10:20:03Z","event":"approved","task":"csv-parse","commit":"a1b2c3d"}
```

The server adds `events.jsonl`'s modification time to the project signature it already
computes, so the page updates over the existing server-sent events connection with no new
transport.

### What changes in net-werk itself

For a sense of size (not a plan to start yet):

- `lib/project.mjs`: read `workflow.json`, the agent files, the latest run's events and agent
  logs, worktrees and branch diff stats; extend the process check to worktree directories; add
  the new statuses to the counts.
- `bin/net-werk.mjs`: two `POST` routes and two CLI commands that call `approve.mjs`; a `GET`
  for one task's diff.
- `public/`: the view switch, the agent rows, the board, the run list, and the approval panel in
  the inspector.
- `kit/harness/`: `workflow.mjs`, `approve.mjs`, the three agent files, the schema's new
  statuses and fields, `graph.mjs` allowing several `doing` tasks up to `builders`, and a
  `workflow` mode for ▶.
- `lib/demo.mjs`: a simulated workflow run so `net-werk demo` shows the tab without calling a
  model.

### Showing net-werk inside another dashboard

net-werk is a stand-alone, general-purpose harness visualiser. Someone with their own local
dashboard may want it as one section of that dashboard. That works without merging any code:
net-werk stays its own process, and the other dashboard only displays it and reads from it.
Nothing specific to one person's dashboard goes into net-werk; anything added for this must be
useful to every user.

- **Display: frame net-werk's own page.** Its buttons keep talking to net-werk's own server, so
  the `X-Net-Werk` header and same-origin checks still apply unchanged.
- **Read: the existing JSON** (`GET /api/projects` and `GET /api/projects/<slug>`), fetched from
  the other dashboard's server. It gives each project's state, why its loop stopped, and the
  tasks waiting on a person (to approve, the person's own tasks, blocked tasks). If net-werk is
  not running, the request fails, and the dashboard should say so rather than show nothing.
- **One change in net-werk (done):** it used to send no framing header, so any web page could
  frame it and lead a click onto ▶ or Approve. Every response now sends
  `Content-Security-Policy: frame-ancestors 'self'`, plus any origins listed in
  `NET_WERK_FRAME_ANCESTORS` (for example `"http://127.0.0.1:8787 http://localhost:8787"`;
  entries that are not `scheme://host[:port]` are ignored with a warning on start). A user who
  frames nothing changes nothing. See `lib/frame.mjs` and `test/frame.test.mjs`.

## Decisions needed before building

1. **How many builders at once?** Recommendation: **2** to start, at most 3. The limit is how
   many reviewed branches you can read in one sitting, and parallel builders only help when the
   graph has that many independent ready tasks.
2. **Can the reviewer reject and re-queue?** Recommendation: **yes, up to 2 builds per task**,
   then `blocked` with the reviewer's findings, so a task cannot loop without limit.
3. **Approve the plan before building?** Recommendation: **yes when the planner adds tasks for a
   new goal**; a re-plan that only adjusts existing tasks goes straight to building.
4. **May a task build on a dependency that is approved by the reviewer but not yet merged?**
   Recommendation: **no** for the first version. It keeps every branch based on `main`, at the
   cost of more stops for approval in long chains.
5. **What does Approve do?** Recommendation: **merge locally, no push.** Opening a pull request
   instead (with `gh`) can be an option later.
6. **Which model for each role?** Recommendation: the strongest model for planner and reviewer,
   a cheaper one for builders. The reviewer is where a mistake is caught, so it is the last
   place to save money.
7. **Spend limits.** Per agent and per run (the example above uses $4 and $20). These are
   estimates from Claude Code, not a bill.
8. **Keep `build` mode?** Recommendation: **yes**. `workflow` is a new mode; small projects can
   keep the single loop.
9. **Start with Stage 1 by hand, or go straight to the script?** Recommendation: **Stage 1 for a
   few days** on one real project, to tune the three agent files before automating them.

## Sources

- Anthropic, [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
- Anthropic, [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
- Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Claude Code docs: [Subagents](https://code.claude.com/docs/en/sub-agents),
  [Headless mode](https://code.claude.com/docs/en/headless),
  [CLI reference](https://code.claude.com/docs/en/cli-reference),
  [Worktrees](https://code.claude.com/docs/en/worktrees),
  [Hooks](https://code.claude.com/docs/en/hooks),
  [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Jesse Vincent, [How I'm using coding agents in September, 2025](https://blog.fsck.com/2025/10/05/how-im-using-coding-agents-in-september-2025/)
- Simon Willison, [Embracing the parallel coding agent lifestyle](https://simonwillison.net/2025/Oct/5/parallel-coding-agents/)
- Geoffrey Huntley, [how-to-ralph-wiggum](https://github.com/ghuntley/how-to-ralph-wiggum)
