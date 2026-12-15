// A lock across processes: a folder made whole in one step (the rename of a folder that already
// holds its owner), so a second taker finds it there and waits. A lock whose owner process has
// died is taken over, so a crashed run never leaves the next one waiting for good.
// (From the net-werk kit.)

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sleep } from './proc.mjs'

const owner = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) } catch { return null } }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

function tryTake(dir, task) {
  mkdirSync(dirname(dir), { recursive: true })
  const tmp = mkdtempSync(`${dir}.new-`)
  writeFileSync(join(tmp, 'owner.json'), JSON.stringify({ pid: process.pid, task, at: new Date().toISOString() }))
  try { renameSync(tmp, dir); return true } catch { rmSync(tmp, { recursive: true, force: true }) }
  const held = owner(dir)
  if (held && !alive(held.pid)) {
    // Move the dead owner's lock aside, then check it was that one: a waiter that got here first
    // may already have put a live one in its place, which goes back.
    const aside = `${dir}.dead-${process.pid}-${Date.now()}`
    try { renameSync(dir, aside) } catch { return false }
    const moved = owner(aside)
    if (moved && alive(moved.pid)) { try { renameSync(aside, dir) } catch { /* taken meanwhile */ } return false }
    rmSync(aside, { recursive: true, force: true })
    return tryTake(dir, task)
  }
  return false
}

/** Runs `fn` while holding the lock folder `dir`, waiting for any other holder to finish. While it
 *  waits, `ready()` is asked after each poll: once it says true, the wait ends without `fn`. */
export async function withLock(dir, fn, { task = '', pollMs = 5000, say = () => {}, ready = () => false } = {}) {
  let told = false
  while (!tryTake(dir, task)) {
    if (!told) { say(`» ${task}: waiting for ${owner(dir)?.task || 'another holder'} to finish`); told = true }
    await sleep(pollMs)
    if (ready()) return undefined
  }
  try { return await fn() } finally { rmSync(dir, { recursive: true, force: true }) }
}
