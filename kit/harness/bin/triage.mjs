// What a task's branch changed, and who has to look at it before it merges. (From the net-werk kit.)
//
// A builder has a shell on the same machine, so this is a guard against a builder that cuts a
// corner, not a sandbox against hostile code.

import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { HARNESS_OWN, LOCKFILES, MACHINERY, MAKEFILE, PYTHON_SETUP, TOOL_SETUP } from './settings.mjs'
import { fields, git, run, tryGit } from './proc.mjs'

/**
 * Does a checked task get its own reviewer, and the security reviewer? `files` are the branch's
 * changed files against the base, each with its changed line count, and `added` its added lines.
 * `settings` are filled in (settingsOf).
 *   - It changes what checks the work (MACHINERY, settings.machinery, a file branchChanges marked
 *     `machinery`, or an existing task file): both reviewers, and a person approves it, because it
 *     could loosen the checks for itself and every later task. A task file the branch adds
 *     (`newTask`: work the builder found) is allowed.
 *   - Sensitive (sign-in, personal data, money, keys: by path or by an added line): both.
 *   - Big (more than big_task.lines changed lines or big_task.files files): the reviewer.
 *   - Marked `review: task` by the planner, or allowed to change an existing test: the reviewer.
 * Everything else is reviewed with its feature at converge. The harness's own files and lockfiles
 * do not count toward its size; a source file git cannot read as text makes it big. Returns the
 * flags stepApplies reads (`harness` is the file that changes the checks, or null), and one line
 * saying why.
 */
export function reviewNeeded({ task = {}, files = [], added = '', settings }) {
  const paths = new RegExp(settings.sensitive.paths, 'i')
  const words = new RegExp(settings.sensitive.words, 'i')
  const own = settings.machinery.map((r) => new RegExp(r))
  const machinery = files.find((f) => f.machinery || MACHINERY.test(f.path) || own.some((re) => re.test(f.path)) || (f.path.startsWith('harness/graph/') && !f.newTask))?.path ?? null
  const unread = files.find((f) => f.unread)?.path
  const counted = files.filter((f) => !HARNESS_OWN.test(f.path) && !LOCKFILES.test(f.path))
  const lines = counted.reduce((n, f) => n + f.lines, 0)
  const path = counted.find((f) => paths.test(f.path))?.path
  const word = String(added).match(words)?.[0]
  const sensitive = machinery ? `it changes what checks the work (${machinery})` : path ? `it changes ${path}` : word ? `an added line mentions "${word}"` : null
  const { lines: maxLines, files: maxFiles } = settings.big_task
  const big = unread ? `${unread} cannot be read as text` : lines > maxLines ? `${lines} changed lines (over ${maxLines})` : counted.length > maxFiles ? `${counted.length} files (over ${maxFiles})` : null
  const forced = task.review === 'task' ? 'the planner asked for its own review' : task.may_edit_tests?.length ? 'its may_edit_tests lets it change an existing test' : null
  const every = settings.review === 'every-task'
  const security = !!machinery || settings.security === 'every-task' || (!!sensitive && settings.security !== 'off')
  const flags = { sensitive: !!sensitive, harness: machinery, big: !!big, forced: !!forced, every, security }
  const why = sensitive ? `sensitive: ${sensitive}` : big ? `big: ${big}` : forced ?? (every ? 'this project reviews every task' : `small and not sensitive (${lines} lines, ${counted.length} files): reviewed with its feature at converge`)
  return { ...flags, reviewed: sensitive || big || forced || every ? 'task' : 'feature', why }
}

const MEDIA = /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|woff2?|ttf|otf|eot|mp[34]|m4[av]|wav|ogg|mov|webm|pdf|zip|gz)$/i
const parsed = (text) => { try { return JSON.parse(text) } catch { return null } }

/** The files the checks run by name: in the gates, the tests settings, the setup commands, and the
 *  package scripts with a checking name. Read from the main checkout `main`. */
function filesTheChecksName(main, settings) {
  const read = (p) => (existsSync(join(main, p)) ? readFileSync(join(main, p), 'utf8') : '')
  const scripts = Object.entries(parsed(read('package.json'))?.scripts ?? {}).filter(([k]) => /test|check|lint|type|verify/.test(k)).map(([, v]) => v)
  const text = [read('harness/bin/verify.mjs'), settings.tests?.run, settings.tests?.full, settings.worktree_setup, settings.packages?.install, ...scripts].join(' ')
  const named = new Set(text.split(/[^\w.@/-]+/).map((w) => w.replace(/^\.\//, '')))
  named.delete('package.json') // judged by its parts, below
  return named
}

/** The parts of a package.json that decide what a check runs. */
const checkParts = (pkg) => JSON.stringify(['scripts', 'jest', 'vitest', 'eslintConfig', 'babel', 'mocha', 'ava', 'c8', 'nyc'].map((k) => pkg[k] ?? null))

const addedLines = (diff) => diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n')

// The sections of a pyproject.toml with no say in what a check runs: the package and its dependencies.
const TOML_PLAIN = /^(project(?!\.entry-points\.pytest)|build-system|dependency-groups|tool\.(poetry(?!\.plugins\.pytest)|uv|setuptools|pdm\.dev-dependencies|hatch\.(build|version|metadata)))(\.|$)/

/** A pyproject.toml without those sections: what is left decides what pytest and the linters run. A
 *  line it cannot place stays in, so a doubt goes to a person. */
function tomlChecks(text) {
  let plain = false
  return (text ?? '').split('\n').map((l) => l.trim()).filter((l) => {
    const section = l.match(/^\[{1,2}([^\[\],={}]+)\]{1,2}\s*(#.*)?$/)?.[1]
    if (section) plain = TOML_PLAIN.test(section.replace(/["'\s]/g, ''))
    return !plain && l && !l.startsWith('#')
  }).join('\n')
}

/**
 * The changes of the commit `commit` against where it left `base`, for reviewNeeded: { files, added }.
 * Read from the commits, never from the files on disk. `cwd` is any checkout of the repo, `main` the
 * main one.
 */
export async function branchChanges({ cwd, base, commit, main, settings }) {
  const range = `${base}...${commit}`
  // Nothing read is not nothing changed: a diff that fails stops the task.
  const diff = async (...args) => {
    const r = await run('git', ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', ...args, range], { cwd })
    if (!r.ok) throw new Error(`git diff ${range} failed: ${r.stderr.trim().slice(0, 200) || r.code}`)
    return r.stdout
  }
  const from = tryGit(cwd, ['merge-base', base, commit])
  const at = (ref, path) => tryGit(cwd, ['show', `${ref}:${path}`])
  const isNew = new Set(fields(await diff('-z', '--name-only', '--diff-filter=A')))
  const named = filesTheChecksName(main, settings)
  const changesAPackageCheck = (path) => {
    if (isNew.has(path)) return false // there was no such check before it
    const [before, after] = [parsed(at(from, path)), parsed(at(commit, path))]
    return !before || !after || checkParts(before) !== checkParts(after)
  }
  // Python that was already in or under the folder of `path`: its tests ran with the setup they had.
  const hadPython = (path) => fields(tryGit(cwd, ['ls-tree', '-r', '--name-only', '-z', from, '--', `${posix.dirname(path)}/`]) ?? '').some((p) => p.endsWith('.py') && !/^(\.claude|harness)\//.test(p))
  const newNode = (path) => isNew.has(posix.join(posix.dirname(path), 'package.json'))
  // May this branch write the setup file `path`, as the one that starts the package? Judged by the
  // file's own language: a frontend added to a Python project does not excuse a new pytest.ini.
  const startsWith = (path) => isNew.has(path) && (PYTHON_SETUP.test(path) ? !hadPython(path) : newNode(path) && !(MAKEFILE.test(path) && hadPython(path)))
  const changesSetup = (path) => {
    if (TOOL_SETUP.test(path)) return !startsWith(path)
    switch (posix.basename(path)) {
      case 'package.json': return changesAPackageCheck(path)
      case 'pyproject.toml': return tomlChecks(at(from, path)) !== tomlChecks(at(commit, path)) && !(isNew.has(path) && !hadPython(path))
      // It runs for every test below it, and its pytest hooks for every test of the run, so a new
      // one can skip tests that were there.
      case 'conftest.py': return !isNew.has(path) || hadPython(path) || (hadPython('conftest.py') && /pytest_/.test(at(commit, path) ?? 'pytest_'))
      default: return false
    }
  }
  const files = fields(await diff('-z', '--numstat')).map((l) => {
    const [a, d, ...name] = l.split('\t')
    const path = name.join('\t')
    return {
      path,
      lines: (Number(a) || 0) + (Number(d) || 0),
      unread: a === '-' && !MEDIA.test(path),
      machinery: (named.has(path) && !LOCKFILES.test(path)) || changesSetup(path),
      newTask: isNew.has(path) && /^harness\/graph\/[^/]+\.md$/.test(path) && !/^['"]?may_edit_tests/m.test(at(commit, path) ?? 'may_edit_tests'),
    }
  })
  return { files, added: addedLines(await diff('-U0')) }
}

/**
 * Of the branch's changes at `commit` against `base`, those made since the commit `checked` (all of
 * them when it is null or gone), for reviewNeeded. What came in with a merge of `base` is not the
 * branch's change, so it does not count.
 */
export async function lateChanges({ cwd, base, checked, commit, main, settings }) {
  const all = await branchChanges({ cwd, base, commit, main, settings })
  if (!checked || tryGit(cwd, ['cat-file', '-e', `${checked}^{commit}`]) === null) return all
  const diff = (...args) => git(cwd, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', ...args])
  const since = new Set(fields(diff('-z', '--name-only', checked, commit)))
  const files = all.files.filter((f) => since.has(f.path))
  const added = files.length ? addedLines(diff('-U0', checked, commit, '--', ...files.map((f) => `:(literal)${f.path}`))) : ''
  return { files, added }
}
