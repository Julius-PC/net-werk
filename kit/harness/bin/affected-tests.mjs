// Which test files a task's branch needs at its checks step: the tests among the files it changed
// against the base, and every test that imports a changed file, directly or through other files.
// The full suite runs once per merge batch (batch-merge.mjs), on the batch merged with the base,
// so what this leaves out is still caught before it reaches the base. (From the net-werk kit.)
//
// "Imports" are read as text, for JavaScript and TypeScript alike: import/export ... from,
// import(), require(), and new URL('./x', import.meta.url). Relative paths resolve with the usual
// extensions and index files (and './x.js' to './x.ts'); bare names resolve through the
// "paths" of tsconfig.json or jsconfig.json at the root (for example "@/*": ["src/*"]).
//
// It is never empty by mistake, and when unsure it runs everything. The full suite runs when the
// base cannot be found, nothing changed, a package, lock, config or harness/bin file changed, or a
// changed file is neither a test nor something a test imports (a deleted file, a data file, a
// script a test only starts). Nothing is picked by guessing at names: a file that is only read
// at run time from a name built in code is caught by the batch's full run.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.nuxt', '.svelte-kit', 'dist', 'build', 'coverage', '.turbo', '.cache'])
const SKIP_PATHS = new Set(['harness/runs', 'harness/.worktrees', 'harness/.packages', '.claude/worktrees'])
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']
/** A change to any of these runs the full suite. */
const FULL_TRIGGERS = [
  /(^|\/)package(-lock)?\.json$/, /(^|\/)(pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/, /(^|\/)[tj]sconfig[\w.-]*\.json$/,
  /(^|\/)\.(nvmrc|node-version|npmrc)$/, /^harness\/bin\//, /^harness\/workflow\.json$/,
  /(^|\/)(vitest|jest|playwright|babel|vite|next|svelte|astro)\.config\./,
]
/** Files the harness writes for itself; they change no test. */
const IGNORED = [/^harness\/graph\//, /^harness\/runs\//, /^harness\/features\//, /^harness\/converge\.json$/]

const toRel = (root, abs) => relative(root, abs).split(sep).join('/')
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** Every code file under `dirs` of `root` (repo-relative, '/'-separated), past build output and packages. */
export function walkCode(root, dirs = ['.']) {
  const out = new Set()
  const walk = (abs) => {
    let entries
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !SKIP_PATHS.has(toRel(root, join(abs, e.name)))) walk(join(abs, e.name)) }
      else if (e.isFile() && CODE.test(e.name)) out.add(toRel(root, join(abs, e.name)))
    }
  }
  for (const d of dirs) walk(resolve(root, d))
  return [...out].sort()
}

/** Every file that differs from where the branch left `base` (committed, uncommitted and new), or null if `base` is unknown. */
export function changedFiles(root, base) {
  let from
  try { from = git(root, ['merge-base', 'HEAD', base]) } catch { return null }
  const diff = git(root, ['diff', '--name-only', from])
  const added = git(root, ['ls-files', '--others', '--exclude-standard'])
  return [...new Set(`${diff}\n${added}`.split('\n').filter(Boolean))]
}

/** The "paths" aliases of tsconfig.json or jsconfig.json at `root`: [[prefix, [target dirs]]]. */
function aliases(root) {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const p = join(root, name)
    if (!existsSync(p)) continue
    try {
      const text = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:"])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1')
      const o = JSON.parse(text).compilerOptions ?? {}
      const base = resolve(root, o.baseUrl ?? '.')
      return Object.entries(o.paths ?? {}).map(([k, v]) => [k.replace(/\*$/, ''), [].concat(v).map((t) => resolve(base, t.replace(/\*$/, '')))])
    } catch { return [] }
  }
  return []
}

/** The specifiers a file's text imports, starts or reads by a fixed path. */
export function importsOf(text) {
  const out = []
  const res = [
    /(?:^|[\s;}])(?:import|export)\s[^'"`;]*?\sfrom\s*(['"])([^'"]+)\1/g,
    /(?:^|[\s;])import\s*(['"])([^'"]+)\1/g,
    /\b(?:import|require)\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bnew URL\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g,
  ]
  for (const re of res) for (const m of text.matchAll(re)) out.push(m[2])
  return out
}

/** The file a specifier names from `from` (absolute), or null for a package or a file not found. */
function resolveSpec(spec, from, alias) {
  let bases = []
  if (spec.startsWith('.') || spec.startsWith('/')) bases = [resolve(dirname(from), spec)]
  else for (const [prefix, dirs] of alias) if (spec.startsWith(prefix)) bases.push(...dirs.map((d) => join(d, spec.slice(prefix.length))))
  for (const b of bases) {
    const tries = [b, ...EXTS.map((e) => b + e), ...EXTS.map((e) => join(b, 'index' + e))]
    if (/\.[cm]?js$/.test(b)) tries.push(...['.ts', '.tsx', '.mts', '.cts'].map((e) => b.replace(/\.[cm]?js$/, e)))
    for (const t of tries) if (existsSync(t) && statSync(t).isFile()) return t
  }
  return null
}

/** The code under `tests.dirs`: its test files and, for each file, the files that import it. */
export function buildGraph(root, tests) {
  const files = walkCode(root, tests.dirs)
  const alias = aliases(root)
  const importers = new Map()
  for (const rel of files) {
    const abs = join(root, rel)
    let text
    try { text = readFileSync(abs, 'utf8') } catch { continue }
    for (const spec of importsOf(text)) {
      const dep = resolveSpec(spec, abs, alias)
      if (!dep) continue
      const d = toRel(root, dep)
      if (d.startsWith('..') || d === rel) continue
      if (!importers.has(d)) importers.set(d, new Set())
      importers.get(d).add(rel)
    }
  }
  return { tests: files.filter((f) => tests.pattern.test(f)), importers }
}

/** `{ full: true, reason }`, or `{ full: false, files }`: the test files to run, sorted. */
export function selectTests({ changed, graph, tests }) {
  if (!changed) return { full: true, reason: 'the base branch was not found' }
  const counted = changed.filter((f) => !IGNORED.some((re) => re.test(f)))
  if (!counted.length) return { full: true, reason: 'no changes against the base' }
  const trigger = counted.find((f) => [...FULL_TRIGGERS, ...(tests.full_triggers ?? [])].some((re) => re.test(f)))
  if (trigger) return { full: true, reason: `${trigger} changed` }
  const known = new Set(graph.tests)
  const selected = new Set()
  for (const f of counted) {
    const reached = reachedTests(f, graph.importers, known)
    if (!reached.size) return { full: true, reason: `${f} changed and no test imports it` }
    for (const t of reached) selected.add(t)
  }
  return { full: false, files: [...selected].sort() }
}

/** The test files among `file` and every file that reaches it through a chain of imports. */
function reachedTests(file, importers, known) {
  const seen = new Set([file])
  const queue = [file]
  const found = new Set()
  while (queue.length) {
    const f = queue.shift()
    if (known.has(f)) found.add(f)
    for (const by of importers.get(f) ?? []) if (!seen.has(by)) { seen.add(by); queue.push(by) }
  }
  return found
}

/** The selection for the checkout at `root` against `base`. */
export const affectedTests = (root, base, tests) =>
  selectTests({ changed: base ? changedFiles(root, base) : null, graph: buildGraph(root, tests), tests })

/** The index of the bracket closing the one at `open` in `text`, or -1. Skips strings, not comments. */
export function closeOf(text, open) {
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
