// Everything net-werk changes in a project lives here, and only happens when you press a button:
// it runs the project's own harness/bin/loop.sh (or harness/bin/workflow.mjs), signals that loop's processes (appending one line
// to harness/.loop.log so the log says why the run ended), and marks a human's task done or
// unblocks a blocked one (through the project's graph.mjs, committing just that task file).

import { existsSync, readdirSync, appendFileSync, openSync, readFileSync, mkdirSync } from 'node:fs'
import { join, dirname, delimiter } from 'node:path'
import { homedir } from 'node:os'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { loopProcesses, real, parseTask } from './project.mjs'

export const STOP_LINE = '── stopped from net-werk ──'
const LOOP = join('harness', 'bin', 'loop.sh')
const WORKFLOW = join('harness', 'bin', 'workflow.mjs')
const NAME = /^[a-z0-9][a-z0-9-]*$/

// Does this project run tasks through a workflow of agents? It needs both the runner and its
// harness/workflow.json.
export const hasWorkflow = (root) => existsSync(join(root, WORKFLOW)) && existsSync(join(root, 'harness', 'workflow.json'))

// What the play button may offer: one mode per harness/prompts/<mode>.md, which is exactly
// what loop.sh accepts, plus `workflow` when the project has one.
export function controls(root) {
  const loop = existsSync(join(root, LOOP))
  const dir = join(root, 'harness', 'prompts')
  const modes = loop && existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).filter((m) => NAME.test(m) && m !== 'workflow')
    : []
  modes.sort((a, b) => (a === 'build' ? -1 : b === 'build' ? 1 : a.localeCompare(b)))
  if (hasWorkflow(root)) modes.splice(modes.indexOf('build') + 1, 0, 'workflow')
  return { script: loop || hasWorkflow(root), modes }
}

// A server started by launchd or from the Dock gets a thin PATH; the loop needs claude and node.
function loopEnv() {
  const extra = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local')]
  const PATH = [...new Set([...(process.env.PATH ?? '').split(delimiter), ...extra])].filter(Boolean).join(delimiter)
  return { ...process.env, PATH }
}

export async function startLoop(root, { mode, iterations }, outDir) {
  const { script, modes } = controls(root)
  if (!script) throw httpError(409, `no ${LOOP} or ${WORKFLOW} in this project`)
  if (!modes.includes(mode)) throw httpError(400, `unknown mode '${mode}' — expected one of ${modes.join(', ')}`)
  // 'all' = until nothing is left for an agent. The workflow runner then has no task count and
  // stops on its own (nothing ready, the spend limit, a usage limit); loop.sh gets its maximum.
  const all = iterations === 'all'
  const n = all ? 200 : Number(iterations)
  if (!all && (!Number.isInteger(n) || n < 1 || n > 200)) throw httpError(400, "iterations must be a whole number from 1 to 200, or 'all'")
  if (loopProcesses()?.get(real(root))?.length) throw httpError(409, 'a loop is already running here')
  const env = loopEnv()

  // loop.sh tees its own output into harness/.loop.log. Its stdout goes to a file of ours rather
  // than a pipe, so the loop survives this server exiting; the file also catches anything loop.sh
  // prints before that tee starts (a missing prompt, a missing CLI).
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, `loop-${real(root).replace(/[^a-zA-Z0-9]+/g, '_')}.out`)
  const out = openSync(outFile, 'w')
  // In workflow mode the number is how many tasks the run may start, not iterations.
  const [cmd, args] = mode === 'workflow' ? [process.execPath, [WORKFLOW, all ? 'all' : String(n)]] : ['bash', [LOOP, mode, String(n)]]
  const child = spawn(cmd, args, { cwd: root, env, detached: true, stdio: ['ignore', out, out] })
  child.unref()

  // If it dies in the first moments (no claude on PATH, say), report what loop.sh printed
  // instead of leaving a silent "idle".
  const early = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 1500)
    child.once('exit', (code) => { clearTimeout(t); resolve(code) })
    child.once('error', (err) => { clearTimeout(t); resolve(err.message) })
  })
  if (early !== null && early !== 0) {
    const said = readFileSync(outFile, 'utf8').trim().split('\n').slice(-3).join(' · ')
    throw httpError(500, `${mode === 'workflow' ? 'workflow.mjs' : 'loop.sh'} exited straight away (${early})${said ? `: ${said}` : ''}`)
  }
  return { pid: child.pid, mode, iterations: all && mode === 'workflow' ? 'all' : n }
}

export async function stopLoop(root) {
  const procs = loopProcesses({ fresh: true })?.get(real(root)) ?? []
  if (!procs.length) throw httpError(409, 'no loop is running here')

  // Signal the whole tree, not just loop.sh: bash dies on SIGTERM but its `claude -p` child
  // would carry on as an orphan, still editing files and spending tokens.
  const children = new Map()
  for (const line of execFileSync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid && ppid) (children.get(ppid) ?? children.set(ppid, []).get(ppid)).push(pid)
  }
  const tree = new Set()
  const walk = (pid) => { if (tree.has(pid) || pid === process.pid) return; tree.add(pid); (children.get(pid) ?? []).forEach(walk) }
  procs.forEach((p) => walk(Number(p.pid)))
  const signal = (sig) => tree.forEach((pid) => { try { process.kill(pid, sig) } catch {} })
  signal('SIGTERM')
  await new Promise((r) => setTimeout(r, 2500))
  signal('SIGKILL') // anything that ignored the polite request

  // The tee died with the loop, so write the ending ourselves; the dashboard reads it as the reason.
  const log = join(root, 'harness', '.loop.log')
  if (existsSync(log)) appendFileSync(log, `\n${STOP_LINE}\n`)
  return { stopped: [...tree].length }
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

// Marking a human's task done, or unblocking a blocked task, from the page. The status change
// goes through the project's own harness/bin/graph.mjs (so its rules apply, and the file is
// written the way the loop writes it), then gets committed — only that task file — so it's in
// the history like any finished task. Agent tasks can't be marked done here: they have to pass
// their gates, and a button would skip them.
const TASK_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

export function markTask(root, id, { to, note } = {}) {
  if (!TASK_ID.test(String(id))) throw httpError(400, 'bad task id')
  if (to !== 'done' && to !== 'todo') throw httpError(400, "status must be 'done' or 'todo' (unblock)")
  const rel = join('harness', 'graph', `${id}.md`)
  const file = join(root, rel)
  if (!existsSync(file)) throw httpError(404, `no task '${id}'`)
  const graph = join(root, 'harness', 'bin', 'graph.mjs')
  if (!existsSync(graph)) throw httpError(409, 'this project has no harness/bin/graph.mjs to change tasks with')
  const task = parseTask(readFileSync(file, 'utf8'), `${id}.md`)
  if (to === 'done' && task.owner !== 'human') throw httpError(409, `${id} is the agent's — it's done when it passes its gates, not from a button`)
  if (to === 'done' && (task.status === 'done' || task.status === 'dropped')) throw httpError(409, `${id} is already ${task.status}`)
  if (to === 'todo' && task.status !== 'blocked') throw httpError(409, `${id} isn't blocked`)
  const clean = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)

  const args = [graph, 'set', id, to]
  if (to === 'todo' && clean) args.push('--notes', `Unblocked: ${clean}${task.notes ? ` (was: ${task.notes})` : ''}`)
  try {
    execFileSync(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
  } catch (err) {
    throw httpError(409, String(err.stderr || err.message).replace(/^✗\s*/, '').trim())
  }

  let committed = false
  let warning = null
  try {
    execFileSync('git', ['-C', root, 'rev-parse', '--git-dir'], { stdio: 'ignore' })
    const subject = to === 'done' ? `task(${id}): ${task.title}` : `unblock(${id}): ${task.title}`
    const body = to === 'done' ? 'Marked done from net-werk.' : `Unblocked from net-werk.${clean ? `\n\n${clean}` : ''}`
    execFileSync('git', ['-C', root, 'add', '--', rel], { stdio: 'ignore' })
    // `-- <path>` commits just this file, whatever else is staged or dirty in the repo.
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', subject, '-m', body, '--', rel], { stdio: ['ignore', 'pipe', 'pipe'] })
    committed = true
  } catch (err) {
    warning = `status changed, but not committed: ${String(err.stderr || err.message).trim().split('\n')[0]}`
  }
  return { id, status: to, committed, warning }
}

// Deciding on a task the workflow left waiting for you: Approve merges its branch, Send back
// returns it to a builder with your note. Both go through the project's own harness/bin/approve.mjs,
// which commits and records the decision in the run's events.
const deciding = new Set() // project and task, while its approve.mjs runs
export async function decideTask(root, id, { decision, note } = {}) {
  if (!TASK_ID.test(String(id))) throw httpError(400, 'bad task id')
  if (decision !== 'approve' && decision !== 'send-back') throw httpError(400, "decision must be 'approve' or 'send-back'")
  const script = join(root, 'harness', 'bin', 'approve.mjs')
  if (!existsSync(script)) throw httpError(409, 'this project has no harness/bin/approve.mjs')
  const file = join(root, 'harness', 'graph', `${id}.md`)
  if (!existsSync(file)) throw httpError(404, `no task '${id}'`)
  const task = parseTask(readFileSync(file, 'utf8'), `${id}.md`)
  if (task.status !== 'approve') throw httpError(409, `${id} is '${task.status}', not waiting for approval`)
  const clean = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)
  const args = [script, id, ...(decision === 'send-back' ? ['--send-back', clean] : [])]
  // Approving runs the full suite (up to the checks time limit), so it runs beside the server,
  // never blocking it while it waits.
  const key = `${root}\0${id}`
  if (deciding.has(key)) throw httpError(409, `${id} is already being decided`)
  deciding.add(key)
  const r = await new Promise((res) => execFile(process.execPath, args, { cwd: root, env: loopEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    (err, stdout, stderr) => res({ err, stdout, stderr }))).finally(() => deciding.delete(key))
  if (r.err) throw httpError(409, String(r.stderr || r.err.message).replace(/^✗\s*/, '').trim())
  return { id, decision, said: r.stdout.trim() }
}
