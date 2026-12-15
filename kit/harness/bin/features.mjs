// Feature notes: research, and design when a feature has screen work, run once per feature
// before its first task is built, not once per task. (From the net-werk kit.)
//
// A feature is the tasks that share a `spec:` (a file, or file#section). The feature_steps of
// workflow.json (researcher, designer) each run at most once per feature per run, in a throwaway
// checkout of the base, and their notes are committed to harness/features/<feature>/. Notes
// already there (from an earlier run, or written by the planner or a person) are used as they
// are. Tasks of a feature whose notes are being written wait for them; a failed step leaves its
// tasks without that note.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseFrontmatter } from './graph.mjs'
import { clip, run } from './proc.mjs'

// The feature a task belongs to: its `spec:` as written (a file, or file#section); null when none.
export const specOf = (task) => (task.spec ? String(task.spec).trim() || null : null)

// A task's spec: as { file, anchor }: anchor is null when the feature is the whole file.
export const splitSpec = (spec) => {
  const [file, anchor] = String(spec).split('#')
  return { file, anchor: anchor || null }
}

/** The feature a task belongs to: its spec: and a folder-safe name for its notes. Null without a spec. */
export function featureOf(task) {
  const spec = specOf(task)
  if (!spec) return null
  const { file, anchor } = splitSpec(spec)
  const slug = [basename(file).replace(/\.md$/, ''), anchor].filter(Boolean).join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'feature'
  return { spec, slug }
}

const kindOf = (step) => step.note ?? step.id

/** Where the notes of feature `slug` are in the checkout `root`: one per feature step, written or not. */
export const notesOf = (root, slug, steps) => steps.map((s) => ({ kind: kindOf(s), path: join(root, 'harness', 'features', slug, `${kindOf(s)}.md`) }))

/**
 * The feature notes for a run. `notesFor(task)` resolves to the task's feature notes in the main
 * checkout `root`, once they are written; the first ask for a feature writes them. The agents run
 * through `runAgent(step, ctx, { addDirs })`; `serial` queues git work in the main checkout;
 * `halted()` says the run takes no new agent work.
 */
export function featureNotes({ root, base, runDir, steps, runAgent, serial, emit, say, halted }) {
  const runs = new Map()
  const git = (args) => run('git', args, { cwd: root })

  async function write(f) {
    const tasks = readdirSync(join(root, 'harness', 'graph')).filter((x) => x.endsWith('.md') && x !== 'README.md')
      .map((x) => { try { return parseFrontmatter(readFileSync(join(root, 'harness', 'graph', x), 'utf8'), x).data } catch { return null } })
      .filter((t) => t && specOf(t) === f.spec && t.status !== 'dropped')
    const todo = steps.filter((s) => !existsSync(join(root, 'harness', 'features', f.slug, `${kindOf(s)}.md`)))
      .filter((s) => !Array.isArray(s.phases) || tasks.some((t) => s.phases.includes(t.phase)))
    if (!todo.length || halted()) return
    const id = `feature-${f.slug}`
    const wt = join(root, 'harness', '.worktrees', id)
    await serial(() => git(['worktree', 'add', '--detach', '--force', wt, base]))
    const brief = [`FEATURE \`${f.spec}\`: plan it once for all its tasks, so no builder has to look it up again.`, '',
      `Its ${tasks.length} task(s), with their acceptance lines:`,
      ...tasks.map((t) => `- \`${t.id}\` (${t.phase}): ${t.title}${(t.acceptance ?? []).map((a) => `\n  - ${a}`).join('')}`)].join('\n')
    const written = []
    try {
      for (const step of todo) {
        const kind = kindOf(step)
        // The notes so far, the ones written by an earlier step of this round included.
        const ctx = { id, branch: base, wt, attempt: 1, brief, writeNote: join(runDir, 'notes', `${id}-${kind}.md`), featureNotes: notesOf(wt, f.slug, steps).filter((n) => existsSync(n.path)) }
        emit('feature-step-start', { feature: f.spec, slug: f.slug, step: step.id, agent: step.agent, model: step.model })
        say(`» feature ${f.spec}: ${step.agent} started (once for its ${tasks.length} task(s))`)
        // The note is written to the run's notes folder, the one place outside its checkout it may write.
        const res = await runAgent(step, ctx, { addDirs: [join(runDir, 'notes')] })
        // Only a plain file is taken: a link could bring in any file the agent can name.
        const ok = res.ok && existsSync(ctx.writeNote) && lstatSync(ctx.writeNote).isFile()
        if (ok) {
          // Into the main checkout, to be committed, and into this checkout, for the next step.
          for (const top of [root, wt]) {
            const dest = join(top, 'harness', 'features', f.slug, `${kind}.md`)
            mkdirSync(dirname(dest), { recursive: true })
            copyFileSync(ctx.writeNote, dest)
          }
          written.push(join(root, 'harness', 'features', f.slug, `${kind}.md`))
        }
        emit('feature-step-end', { feature: f.spec, slug: f.slug, step: step.id, agent: step.agent, result: ok ? 'done' : 'failed', note: ok ? null : res.ok ? `no note written: ${clip(res.text, 160)}` : clip(res.text, 200), cost_usd: res.cost })
        say(`» feature ${f.spec}: ${step.agent} ${ok ? 'finished' : 'failed; its tasks go ahead without this note'}`)
        if (res.usage || res.stopped) break
      }
    } finally {
      await serial(() => git(['worktree', 'remove', '--force', wt]))
    }
    if (written.length) {
      await serial(async () => {
        await git(['add', '--', ...written])
        await git(['commit', '-qm', `feature(${f.slug}): ${written.map((w) => basename(w, '.md')).join(' and ')} note(s)`, '--', ...written])
      })
    }
  }

  return function notesFor(task) {
    const f = featureOf(task)
    if (!f || !steps.length) return Promise.resolve([])
    if (!runs.has(f.spec)) runs.set(f.spec, write(f))
    return runs.get(f.spec).then(() => notesOf(root, f.slug, steps).filter((n) => existsSync(n.path)))
  }
}
