// The workflow's settings (harness/workflow.json "settings"), with the kit's defaults filled in
// and the numbers checked, for the runner, the gates and the batch merge alike.
// (From the net-werk kit: https://github.com/Julius-PC/net-werk)

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// What makes a task sensitive: it gets its own reviewer and the security reviewer, whatever its
// size. A changed path or an added line that matches is enough; a false alarm costs one review.
export const SENSITIVE_PATHS = String.raw`(^|[/._-])(auth|login|logout|sign-?in|sign-?up|session|passwords?|oauth|tokens?|secrets?|credentials?|api-?keys?|keys|payments?|billing|checkout|stripe|invoices?|refunds?|wallet|money|privacy|personal|pii|gdpr|consent)([/._-]|$)|(^|/)\.env`
export const SENSITIVE_WORDS = String.raw`\b(password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|session[_-]?id|stripe|charge|refund|payout|card[_-]?number|iban|ssn|date[_ ]of[_ ]birth)\b|process\.env\.\w*(KEY|SECRET|TOKEN|PASSWORD)`

// How a test file is named, and where test helpers and fixtures live, when the project does not
// say. The test-edits gate guards both; only test files are run.
export const TEST_FILE = String.raw`\.(test|spec)\.[cm]?[jt]sx?$`
export const TEST_DIRS = String.raw`(^|/)(test|tests|__tests__|fixtures)/`

// Files the harness writes for itself; they change no test and do not count toward a task's size.
export const HARNESS_OWN = /^harness\/(graph|runs|features)\/|^harness\/converge\.json$/
// Lockfiles: they change with any added package and do not count toward a task's size.
export const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/
// The harness's own machinery: its gates and scripts, settings, schema, prompts and agents, the
// feature notes every builder reads, and the converge record. A builder that changes any of these
// could loosen the checks for itself and every later task, so a branch that does always gets a
// reviewer, the security reviewer, and a person's approval (as does one that changes another
// task's file; its own is ignored).
export const MACHINERY = /^harness\/(bin|schema|prompts|features)\/|^harness\/(workflow|converge)\.json$|^\.claude\//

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
  for (const k of ['check_commands', 'allowed_tools', 'claude_args']) if (!Array.isArray(s[k])) bad(`${k} must be a list`)
  if (s.parallel !== 'auto' && !(Number(s.parallel) > 0)) bad('parallel must be "auto" or a number')
  if (!(Number.isInteger(s.max_parallel) && s.max_parallel > 0)) bad('max_parallel must be a whole number above 0')
  if (!positive(s.max_tasks_per_run)) bad('max_tasks_per_run must be a positive number')
  if (!positive(s.max_load_per_core)) bad('max_load_per_core must be a positive number')
  if (!positive(s.checks_timeout_minutes)) bad('checks_timeout_minutes must be a positive number')
  if (!(Number.isInteger(s.batch.size) && s.batch.size > 0 && positive(s.batch.every_minutes))) bad('batch must be like {"size": 4, "every_minutes": 60}')
  if (!positive(s.big_task.lines) || !positive(s.big_task.files)) bad('big_task must be like {"lines": 400, "files": 12}')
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
    protect: new RegExp(t.protect ?? TEST_DIRS),
    dirs: t.dirs ?? ['.'],
    full_triggers: (t.full_triggers ?? []).map((r) => new RegExp(r)),
  }
}
