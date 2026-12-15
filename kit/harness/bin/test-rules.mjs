// Two gates about tests, both run by verify.mjs. (From the net-werk kit.)
//
// test-edits: one builder writes a task's code and its tests, so nothing but this gate stops it
// from passing by weakening a test that was already there. In a task's worktree it refuses any
// change to, or removal of, a test file (or a file under a test or fixtures folder) that existed
// where the branch left the base. New tests are the builder's own. The planner may list existing
// tests a task changes on purpose in the task's `may_edit_tests:`, read from the base branch so a
// builder cannot grant it to itself.
//
// time-limit-tags: a test that asserts on real elapsed time fails on a busy machine, so it must
// carry [time-limit] in its name. Tagged tests run only in the batch merge's full run, which
// starts at low load; every other run leaves them out. The scan is plain text, so it works for
// any JavaScript or TypeScript without a parser. It flags a test whose body compares a difference
// of two clock readings (Date.now(), performance.now(), process.hrtime), directly or through a
// variable holding one, with <, <=, > or >=. Date.now() does not count in a file that fakes Date
// with mock.timers. Accepted misses: a difference built in a helper outside the test, or in
// another file. It is a guard, not a proof.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from './graph.mjs'
import { walkCode } from './affected-tests.mjs'
import { fields, git, tryGit } from './proc.mjs'

/** The task whose worktree `root` is (its branch is wf/<id>), or null in any other checkout. */
export const taskOfCheckout = (root) => tryGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.match(/^wf\/([a-z0-9-]+)$/)?.[1] ?? null

/** The base branch the gates compare with: HARNESS_BASE (the runner sets it), else main, else master. */
export function baseOf(root) {
  if (process.env.HARNESS_BASE) return process.env.HARNESS_BASE
  return ['main', 'master'].find((b) => tryGit(root, ['rev-parse', '--verify', '--quiet', b])) ?? null
}

/**
 * The existing tests changed or removed since the work left `base`, less the task's
 * `may_edit_tests` on `base`: in the checkout `root`, committed or not, or in `commit` when given.
 * { ok, detail, edited }.
 */
export function editedTests(root, { base, task, tests, commit = null }) {
  const from = tryGit(root, ['merge-base', commit ?? 'HEAD', base])
  if (!from) return { ok: false, detail: `cannot find where this branch left ${base}`, edited: [] }
  const guarded = (p) => tests.pattern.test(p) || tests.protect.test(p)
  const touched = new Set()
  // Without rename detection a moved test is a deleted one, which is what matters here.
  // Both the files on disk and the commit: the commit is what merges, whatever is on disk.
  for (const to of commit ? [[commit]] : [[], ['HEAD']]) {
    const changes = fields(git(root, ['diff', '--name-status', '--no-renames', '-z', from, ...to]))
    for (let i = 0; i + 1 < changes.length; i += 2) if (changes[i] !== 'A') touched.add(changes[i + 1])
  }
  const allowed = new Set(taskOnBase(root, base, task).may_edit_tests ?? [])
  const edited = [...touched].filter((p) => guarded(p) && !allowed.has(p)).sort()
  if (!edited.length) return { ok: true, detail: `no existing test changed${allowed.size ? ` beyond may_edit_tests (${allowed.size})` : ''}`, edited }
  return {
    ok: false,
    edited,
    detail: `existing tests changed or removed on this branch:\n${edited.join('\n')}\n` +
      'a builder adds new tests and leaves existing ones alone; if the behaviour they pin changes on purpose, ' +
      `the planner lists them in the task's may_edit_tests on ${base}`,
  }
}

/** The task's fields as the base branch has them, which its builder cannot change; {} when it is not there. */
export function taskOnBase(root, base, task) {
  const text = tryGit(root, ['show', `${base}:harness/graph/${task}.md`])
  if (!text) return {}
  try { return parseFrontmatter(text, `${task}.md`).data } catch { return {} }
}

/* ---------- time-limit-tags --------------------------------------------------------------- */

const TAG = /\[time-limit\]/
const TEST_CALL = /\b(?:test|it)(?:\.(?:only|skip|todo))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g
const MAX_LINES = 20

/** The index of the bracket closing the one at `open` in `text`, or -1. Skips strings, not comments. */
function closeOf(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { if (--depth === 0) return i }
    else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1
      if (j >= text.length) return -1
      i = j
    }
  }
  return -1
}

/** The tests in `text` that compare an elapsed real time without [time-limit], as { line, name }. */
export function untaggedInText(text) {
  const fakesDate = /\btimers\.enable\(\s*\)/.test(text) || /\btimers\.enable\(\s*\{[^}]*apis\s*:\s*\[[^\]]*['"]Date['"]/.test(text)
  const clock = fakesDate ? String.raw`(?:performance\.now\(\)|process\.hrtime(?:\.bigint)?\([^)]*\))` : String.raw`(?:Date\.now\(\)|performance\.now\(\)|process\.hrtime(?:\.bigint)?\([^)]*\))`
  // Variables that hold a clock reading, anywhere in the file (a test often starts the clock in a beforeEach).
  const clockVars = [...text.matchAll(new RegExp(String.raw`\b(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*${clock}`, 'g'))].map((m) => m[1])
  const read = clockVars.length ? `(?:${clock}|\\b(?:${clockVars.join('|')})\\b)` : clock
  const diff = `${read}\\s*-\\s*${read}`
  const out = []
  for (const m of text.matchAll(TEST_CALL)) {
    const open = text.indexOf('(', m.index)
    const end = closeOf(text, open)
    const body = text.slice(open, end < 0 ? undefined : end)
    const elapsed = [...body.matchAll(new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*=\s*\(?\s*${diff}`, 'g'))].map((x) => x[1])
    const held = [diff, ...elapsed.map((v) => `\\b${v}\\b`)].map((e) => `(?:${e})`).join('|')
    const compared = new RegExp(String.raw`(?:${held})\s*\)?\s*(?:<=?|>=?)(?!=)|(?<![=\-])(?:<=?|>=?)\s*\(?\s*(?:${held})`).test(body)
    if (compared && !TAG.test(m[2])) out.push({ line: text.slice(0, m.index).split('\n').length, name: m[2] })
  }
  return out
}

/** The gate over the test files of the checkout at `root`. { ok, detail, hits }. */
export function untaggedClockTests(root, tests) {
  const files = walkCode(root, tests.dirs).filter((f) => tests.pattern.test(f))
  const hits = []
  for (const f of files) {
    const text = readFileSync(join(root, f), 'utf8')
    if (!/Date\.now\(|performance\.now\(|hrtime/.test(text)) continue
    for (const h of untaggedInText(text)) hits.push({ file: f, ...h })
  }
  if (!hits.length) return { ok: true, detail: `${files.length} test file(s) scanned; every clock assertion is tagged [time-limit]`, hits }
  const lines = hits.slice(0, MAX_LINES).map((h) => `${h.file}:${h.line}  ${h.name}`)
  if (hits.length > MAX_LINES) lines.push(`… and ${hits.length - MAX_LINES} more`)
  return {
    ok: false,
    hits,
    detail: `test(s) assert on real elapsed time without [time-limit] in their name:\n${lines.join('\n')}\n` +
      'add [time-limit] to the name: it then runs only in the batch merge\'s full run, at low load',
  }
}
