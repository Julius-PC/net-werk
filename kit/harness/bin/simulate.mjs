// The demo's agents: the same steps, events and logs as real ones, with no model call. They make
// real commits on the task branch, so the checks and the merge are real too. (From the net-werk kit.)
//
// workflow.json "simulate": { step_ms, fail_review: [ids], sensitive: [ids], converge_gaps: [specs] }

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clock, run, sleep } from './proc.mjs'

const json = (v) => '```json\n' + JSON.stringify(v) + '\n```'

/** One simulated session of `step` for `ctx`, logged to `logPath`. */
export async function simulateAgent(step, ctx, logPath, { sim = {}, base }) {
  const line = (t) => appendFileSync(logPath, `${clock()}  ${t}\n`)
  line(`agent started (simulated ${step.agent})`)
  const lines = {
    researcher: ['▸ read the spec and every task of the feature', '▸ WebSearch best way to do this', '» found an official API and a maintained library'],
    designer: ['▸ read DESIGN.md and the tokens', '▸ read the screens this feature touches', '» layout, states and accessibility decided'],
    builder: ['▸ subagent: read the code this task touches', `▸ write test/${ctx.id}.test.txt`, `▸ write src/${ctx.id}.txt`, '▸ $ node harness/bin/verify.mjs tests', '▸ $ git commit'],
    reviewer: [`▸ $ git diff ${base}...HEAD`, '▸ read the checks result', '» checking each acceptance line'],
    'security-reviewer': ['▸ read CLAUDE.md', `▸ $ git diff ${base}...HEAD`, '» checking secrets, private data, access, money'],
    'spec-reviewer': [`▸ read ${ctx.spec}`, '▸ grep for each requirement', '» checking the feature against the whole spec'],
  }[step.agent] ?? []
  for (const l of lines) { await sleep(500 + Math.random() * (sim.step_ms ?? 1500)); line(l) }
  let text = 'done'
  if (ctx.writeNote) writeFileSync(ctx.writeNote, `# ${ctx.id}: ${step.agent} note (simulated)\n\n${step.agent === 'designer' ? '**Layout:** one column on a phone, two from 900px.' : '**Recommendation:** use the documented API.'}\n`)
  if (step.agent === 'builder') {
    // A sensitive task's simulated work sits under src/auth/, so the checks step finds it sensitive.
    const dir = (sim.sensitive ?? []).includes(ctx.id) ? 'src/auth' : 'src'
    for (const [file, body] of [[`test/${ctx.id}.test.txt`, 'its tests'], [`${dir}/${ctx.id}.txt`, 'built']]) {
      mkdirSync(join(ctx.wt, dirname(file)), { recursive: true })
      writeFileSync(join(ctx.wt, file), `${body}\nattempt ${ctx.attempt}\n`)
    }
    await run('git', ['add', '-A', 'src', 'test'], { cwd: ctx.wt })
    await run('git', ['commit', '-qm', `build(${ctx.id}): simulated build with its tests`], { cwd: ctx.wt })
  }
  if (step.agent === 'reviewer') {
    const fail = (sim.fail_review ?? []).includes(ctx.id) && ctx.attempt === 1
    text = json(fail
      ? { verdict: 'fail', findings: [{ line: 'acceptance 2', where: `src/${ctx.id}.txt:1`, problem: 'the empty case is not handled' }] }
      : { verdict: 'pass', findings: [] })
  }
  if (step.agent === 'spec-reviewer') {
    text = json((sim.converge_gaps ?? []).includes(ctx.spec)
      ? { converged: false, gaps: [{ spec_line: 'Lists show an empty state', missing: 'no empty state', task: { id: 'empty-state', title: 'Show a message when the list is empty', acceptance: ['An empty list shows a one-line message'] } }] }
      : { converged: true, gaps: [] })
  }
  if (step.agent === 'security-reviewer') {
    const sensitive = (sim.sensitive ?? []).includes(ctx.id)
    text = json({ verdict: 'pass', sensitive, reasons: sensitive ? ['it changes who can sign in'] : [], findings: [] })
  }
  line(`agent finished: success in 3s, ${4 + lines.length} turns`)
  return { ok: true, text, cost: 0, turns: 4 + lines.length, usage: false }
}
