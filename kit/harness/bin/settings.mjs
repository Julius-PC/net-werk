// The workflow's settings (harness/workflow.json "settings"), with the kit's defaults filled in
// and the numbers checked, for the runner, the gates and the batch merge alike.
// (From the net-werk kit: https://github.com/Julius-PC/net-werk)

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// What makes a task sensitive: it gets its own reviewer and the security reviewer, whatever its
// size. A changed path or an added line that matches is enough; a false alarm costs one review.
export const SENSITIVE_PATHS = String.raw`(^|[/._-])(auth|login|logout|sign-?in|sign-?up|session|passwords?|oauth|tokens?|secrets?|credentials?|api-?keys?|keys|payments?|billing|checkout|stripe|invoices?|refunds?|wallet|money|privacy|personal|pii|gdpr|consent)([/._-]|$)|(^|/)\.env`
export const SENSITIVE_WORDS = String.raw`\b(password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|session[_-]?id|stripe|charge|refund|payout|card[_-]?number|iban|ssn|date[_ ]of[_ ]birth)\b|process\.env\.\w*(KEY|SECRET|TOKEN|PASSWORD)`

// How a test file that tests.run can run is named, when the project does not say.
export const TEST_FILE = String.raw`\.(test|spec)\.[cm]?[jt]sx?$`
// What else the test-edits gate guards, when the project does not say: tests of other tools and
// languages, test helpers, fixtures, and expected results (snapshots, golden files, screenshots).
// A false alarm costs a line in may_edit_tests; a miss lets broken code through.
export const TEST_GUARD = [
  String.raw`(^|/)([Tt]ests?|[Ss]pec|[Ee]2[Ee]|cypress|[Tt]est[-_]?[Dd]ata|[Ff]ixtures|[Gg]oldens?|cassettes|[\w.]*Tests|(unit|integration|functional|acceptance|smoke|api|ui|e2e|js|web|playwright)[-_]tests?)/`,
  String.raw`(^|/)__\w*([Tt]ests?|[Ss]napshots?|[Ss]creenshots?|[Mm]ocks?|[Ff]ixtures?)__/`,
  String.raw`\.[cm]?[jt]sx?-snapshots/`, String.raw`\.(snap|snapshot|storyshot|golden|approved\.\w+)$`,
  String.raw`\.(test|spec|cy|e2e|e2e-spec)\.([cm]?[jt]sx?|vue|svelte)$`, String.raw`(^|/)test([-_][^/]*)?\.[cm]?[jt]sx?$`, String.raw`(-test\.[cm]?[jt]s|_test\.[cm]?[jt]sx?)$`,
  String.raw`(^|/)(conftest|tests?|test_[^/]*|[^/]*_tests?)\.py$`, String.raw`(^|/)tests?\.rs$`, String.raw`_(test|spec)\.(go|rb|exs|dart|rs|cc|cpp)$`,
  String.raw`Tests\.swift$`, String.raw`Tests?\.(java|kts?|cs|scala|php)$`,
].join('|')

// Files the harness writes for itself; they change no test and do not count toward a task's size.
export const HARNESS_OWN = /^harness\/(graph|runs|features)\/|^harness\/converge\.json$/
// Lockfiles: they change with any added package and do not count toward a task's size.
export const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|(uv|poetry|pdm)\.lock)$/
// The harness's own machinery: its gates and scripts, settings, schema, prompts and agents, the
// feature notes every builder reads, and the converge record. A builder that changes any of these
// could loosen the checks for itself and every later task, so a branch that does always gets a
// reviewer, the security reviewer, and a person's approval (as does one that changes any existing
// or its own task file). settings.machinery adds a project's own paths; triage.mjs adds the
// files its checks name, TOOL_SETUP, and the parts of package.json that decide what a check runs.
export const MACHINERY = new RegExp([
  String.raw`^harness\/(bin|schema|prompts|features)\/`, String.raw`^harness\/(workflow|converge)\.json$`, String.raw`^\.claude\/`,
  // What agents are told, and what a feature is checked against.
  String.raw`^specs\/`, String.raw`(^|\/)(CLAUDE|AGENTS)(\.local)?\.md$`, String.raw`(^|\/)\.mcp\.json$`,
  // What npm and git themselves do.
  String.raw`(^|\/)\.(npmrc|gitattributes|gitmodules)$`,
].join('|'))

// The setup of the test, type and lint tools. Machinery too, except a new file in the branch that
// starts the package: that one has to write them. package.json and pyproject.toml hold such setup
// beside the dependencies: triage.mjs compares those parts.
export const PYTHON_SETUP = /(^|\/)(\.?(pytest|tox|mypy)\.(ini|toml)|setup\.cfg|\.?ruff\.toml|\.coveragerc|\.flake8|pyrightconfig\.json)$/
export const MAKEFILE = /(^|\/)(GNU)?[Mm]akefile$/
export const TOOL_SETUP = new RegExp([
  PYTHON_SETUP.source, MAKEFILE.source,
  String.raw`(^|\/)((vitest|jest|playwright|cypress|vite|babel|eslint)[\w.-]*|ava)\.config\.`, String.raw`(^|\/)\.(eslintrc|oxlintrc|mocharc|babelrc|swcrc)`,
  String.raw`(^|\/)[tj]sconfig[\w.-]*\.json$`, String.raw`(^|\/)(biome\.jsonc?|bunfig\.toml)$`,
  String.raw`(^|\/)((vitest|jest)[.-](setup|workspace)|setupTests|(karma|wdio)\.conf)\.`,
].join('|'))

// How packages are installed when settings.packages does not say.
export const PACKAGES_INSTALL = 'npm ci --prefer-offline --no-audit --no-fund --loglevel=error'

const DEFAULTS = {
  parallel: 'auto',
  max_parallel: 3,
  max_load_per_core: 2,
  attempts: 2,
  merge: 'auto-unless-sensitive',
  review: 'sensitive-or-big',
  security: 'sensitive',
  big_task: { lines: 400, files: 12 },
  checks_timeout_minutes: 30,
  batch: { size: 4, every_minutes: 60 },
  tests: null,
  packages: null,
  worktree_setup: null,
  max_tasks_per_run: 12,
  max_cost_usd_per_run: null,
  max_cost_usd_per_agent: null,
  sensitive: { paths: SENSITIVE_PATHS, words: SENSITIVE_WORDS },
  machinery: [],
  check_commands: [],
  allowed_tools: [],
  claude_args: [],
  converge: { when: 'off', agent: 'spec-reviewer', max_rounds: 3 },
}
const NESTED = ['big_task', 'batch', 'sensitive', 'converge']
const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)

const positive = (v) => typeof v === 'number' && v > 0

/** The settings object of `workflow` with defaults filled in. Throws on a value that cannot work. */
export function settingsOf(workflow) {
  const given = workflow?.settings ?? {}
  const bad = (what) => { throw new Error(`workflow.json settings.${what}`) }
  for (const k of NESTED) if (given[k] != null && !isObject(given[k])) bad(`${k} must be an object like ${JSON.stringify(DEFAULTS[k])}`)
  const s = { ...DEFAULTS, ...given }
  for (const k of NESTED) s[k] = { ...DEFAULTS[k], ...(given[k] ?? {}) }
  for (const k of ['machinery', 'check_commands', 'allowed_tools', 'claude_args']) if (!Array.isArray(s[k])) bad(`${k} must be a list`)
  const isRegExp = (r) => { try { return !!new RegExp(r) } catch { return false } }
  for (const [k, r] of [['sensitive.paths', s.sensitive.paths], ['sensitive.words', s.sensitive.words], ...s.machinery.map((m) => ['machinery', m])]) if (!isRegExp(r)) bad(`${k} has a pattern that is not a regular expression: ${r}`)
  if (s.parallel !== 'auto' && !(Number(s.parallel) > 0)) bad('parallel must be "auto" or a number')
  if (!(Number.isInteger(s.max_parallel) && s.max_parallel > 0)) bad('max_parallel must be a whole number above 0')
  if (!positive(s.max_tasks_per_run)) bad('max_tasks_per_run must be a positive number')
  if (!positive(s.max_load_per_core)) bad('max_load_per_core must be a positive number')
  if (!positive(s.checks_timeout_minutes)) bad('checks_timeout_minutes must be a positive number')
  if (!(Number.isInteger(s.batch.size) && s.batch.size > 0 && positive(s.batch.every_minutes))) bad('batch must be like {"size": 4, "every_minutes": 60}')
  if (!positive(s.big_task.lines) || !positive(s.big_task.files)) bad('big_task must be like {"lines": 400, "files": 12}')
  if (!(Number.isInteger(s.attempts) && s.attempts > 0)) bad('attempts must be a whole number above 0')
  for (const k of ['max_cost_usd_per_run', 'max_cost_usd_per_agent']) if (s[k] != null && !positive(s[k])) bad(`${k} must be a positive number`)
  if (!['auto-unless-sensitive', 'always', 'never'].includes(s.merge)) bad('merge must be "auto-unless-sensitive", "always" or "never"')
  if (!['off', 'on-feature-done'].includes(s.converge.when)) bad('converge.when must be "off" or "on-feature-done"')
  if (!(Number.isInteger(s.converge.max_rounds) && s.converge.max_rounds > 0)) bad('converge.max_rounds must be a whole number above 0')
  if (!['sensitive-or-big', 'every-task'].includes(s.review)) bad('review must be "sensitive-or-big" or "every-task"')
  if (!['sensitive', 'every-task', 'off'].includes(s.security)) bad('security must be "sensitive", "every-task" or "off"')
  if (s.tests != null && typeof s.tests?.run !== 'string') bad('tests must be like {"run": "node --test", "full": "npm test"}')
  return s
}

/** The settings of the project at `root` (its harness/workflow.json), or the defaults without one. */
export function projectSettings(root) {
  const p = join(root, 'harness', 'workflow.json')
  return settingsOf(existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {})
}

/** The tests settings with their defaults: how to run some files (`run`, null when the project set
 *  none) and the whole suite, what a test file is, and which existing files the test-edits gate guards. */
export function testsOf(settings) {
  const t = settings.tests ?? {}
  return {
    run: t.run ?? null,
    full: t.full ?? t.run ?? null,
    pattern: new RegExp(t.pattern ?? TEST_FILE),
    protect: new RegExp(t.protect ?? TEST_GUARD),
    dirs: t.dirs ?? ['.'],
    full_triggers: (t.full_triggers ?? []).map((r) => new RegExp(r)),
  }
}
