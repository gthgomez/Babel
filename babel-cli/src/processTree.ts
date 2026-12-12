import { spawnSync, type ChildProcess } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { getSafeEnv } from './utils/safeEnv.js'

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ESRCH') return false
    return true
  }
}

/** Poll until `pid` is no longer alive or the timeout elapses. */
export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 10) })
  }
  return !isProcessAlive(pid)
}

type LinuxGroupSnapshot = { fingerprint: string; observedAt: number };
const linuxGroupSnapshots = new Map<number, LinuxGroupSnapshot>();

function processStatFields(path: string): { state: string; processGroup: number } | null {
  try {
    const stat = readFileSync(path, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const processGroup = Number(fields[2]);
    if (!fields[0] || !Number.isSafeInteger(processGroup)) return null;
    return { state: fields[0], processGroup };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'gone', processGroup: -1 };
    return null;
  }
}

// Busy Linux hosts can lose a short-lived PID before a long /proc scan
// reaches it. Inspect likely recent allocations first. PID order is only a
// scheduling heuristic. Every entry and thread must still be accounted for,
// even after PID wraparound, and incomplete observations remain inconclusive.
function linuxProcessIds(procRoot: string): string[] {
  return readdirSync(procRoot).filter(entry => /^\d+$/.test(entry)).sort((a, b) => Number(b) - Number(a))
}

export function isLinuxProcessGroupAliveInProc(groupLeaderPid: number, procRoot = '/proc'): boolean {
  let processIds: string[];
  try {
    processIds = linuxProcessIds(procRoot);
  } catch {
    linuxGroupSnapshots.delete(groupLeaderPid);
    return true;
  }

  const members: string[] = [];
  let uncertain = false;
  for (const pid of processIds) {
    const processStat = processStatFields(join(procRoot, pid, 'stat'));
    if (!processStat) {
      uncertain = true;
      continue;
    }
    if (processStat.state === 'gone') {
      // The pid was present in the directory snapshot but disappeared before
      // stat was read. Treat the observation as incomplete, not an empty slot.
      uncertain = true;
      continue;
    }
    if (processStat.processGroup !== groupLeaderPid) continue;
    let threadIds: string[];
    try {
      threadIds = readdirSync(join(procRoot, pid, 'task')).filter(entry => /^\d+$/.test(entry));
    } catch (error) {
      // A disappearing task group is a race; rescan before treating it as dead.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') uncertain = true;
      else uncertain = true;
      continue;
    }
    if (threadIds.length === 0) {
      uncertain = true;
      continue;
    }
    for (const tid of threadIds) {
      const threadStat = processStatFields(join(procRoot, pid, 'task', tid, 'stat'));
      if (!threadStat || threadStat.state === 'gone' || threadStat.processGroup !== groupLeaderPid) {
        // In particular, do not certify exit from a partial snapshot that
        // lost a thread between readdir and stat.
        uncertain = true;
        continue;
      }
      members.push(`${pid}:${tid}`);
      if (threadStat.state !== 'Z' && threadStat.state !== 'X' && threadStat.state !== 'x') {
        linuxGroupSnapshots.delete(groupLeaderPid);
        return true;
      }
    }
  }

  if (uncertain) {
    linuxGroupSnapshots.delete(groupLeaderPid);
    return true;
  }

  const fingerprint = members.sort().join('|');
  // A single /proc enumeration is not an atomic process-group snapshot. Require
  // the exact same all-dead thread set on a later poll before settling. The
  // wait loop polls at 10ms; a small stability window catches a fork racing the
  // previous directory enumeration. Any live/unreadable thread stays fail-closed.
  const previous = linuxGroupSnapshots.get(groupLeaderPid);
  const now = Date.now();
  if (previous?.fingerprint === fingerprint && now - previous.observedAt >= 20) {
    // Retain settled state so repeated probes of the same complete snapshot
    // remain settled. A live, changed, or incomplete snapshot clears it above.
    return false;
  }
  // Keep the start of this unchanged observation window. Replacing it at each
  // poll would make a 20ms threshold unreachable when polling every 10ms.
  linuxGroupSnapshots.set(groupLeaderPid, {
    fingerprint,
    observedAt: previous?.fingerprint === fingerprint ? previous.observedAt : now,
  });
  return true;
}

interface LinuxGroupObservation {
  /** Every /proc entry was readable; an incomplete census is never settled. */
  complete: boolean;
  /** No thread of any group member is runnable or merely sleeping. */
  groupDead: boolean;
  /** A member other than the owned leader has a non-dead thread. */
  nonLeaderLive: boolean;
  /** The owned leader has a runnable thread (a live worker, not reaping). */
  leaderRunnable: boolean;
  /** Only the owned leader remains, in S/D (kernel reaping/exit window). */
  leaderOnlyLive: boolean;
}

/**
 * Classify the remaining work in a Linux process group. Separates a genuine
 * descendant or runnable leader thread from the direct child's brief /proc
 * exit window, so settlement can absorb scheduler delay without granting a
 * real descendant extra time.
 */
function observeLinuxProcessGroup(groupLeaderPid: number, procRoot = '/proc'): LinuxGroupObservation {
  let processIds: string[];
  try {
    processIds = linuxProcessIds(procRoot);
  } catch {
    return { complete: false, groupDead: false, nonLeaderLive: false, leaderRunnable: false, leaderOnlyLive: false };
  }
  let complete = true;
  let nonLeaderLive = false;
  let leaderRunnable = false;
  let leaderOnlyLive = false;
  const observeState = (pid: string, state: string) => {
    if (state === 'Z' || state === 'X' || state === 'x') return
    if (Number(pid) !== groupLeaderPid) nonLeaderLive = true
    else if (state === 'R') leaderRunnable = true
    else leaderOnlyLive = true
  }
  for (const pid of processIds) {
    const processStat = processStatFields(join(procRoot, pid, 'stat'));
    if (!processStat || processStat.state === 'gone') { complete = false; continue; }
    if (processStat.processGroup !== groupLeaderPid) continue;
    // A live member can disappear before its thread records are read. Keep
    // positive observations and still check every worker of a zombie leader.
    observeState(pid, processStat.state)
    let threadIds: string[];
    try { threadIds = readdirSync(join(procRoot, pid, 'task')).filter(entry => /^\d+$/.test(entry)); }
    catch { complete = false; continue; }
    if (threadIds.length === 0) { complete = false; continue; }
    for (const tid of threadIds) {
      const threadStat = processStatFields(join(procRoot, pid, 'task', tid, 'stat'));
      if (!threadStat || threadStat.state === 'gone' || threadStat.processGroup !== groupLeaderPid) {
        complete = false;
        continue;
      }
      observeState(pid, threadStat.state)
    }
  }
  return {
    complete,
    groupDead: complete && !nonLeaderLive && !leaderRunnable && !leaderOnlyLive,
    nonLeaderLive,
    leaderRunnable,
    leaderOnlyLive,
  };
}

/**
 * Whether runnable work remains in the supervised group. POSIX normally uses
 * `kill(-pgid, 0)` so a dead leader with a live descendant stays visible. Linux
 * additionally inspects every thread because a thread-group leader can be a
 * zombie while workers remain runnable; settlement requires stable complete
 * procfs observations and fails closed when the snapshot is incomplete.
 */
export function isProcessGroupAlive(groupLeaderPid: number): boolean {
  if (process.platform === 'win32') {
    return isProcessAlive(groupLeaderPid)
  }
  if (process.platform === 'linux') {
    return isLinuxProcessGroupAliveInProc(groupLeaderPid)
  }
  try {
    process.kill(-groupLeaderPid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ESRCH') return false
    return true
  }
}

export async function waitForProcessGroupExit(
  groupLeaderPid: number,
  timeoutMs: number,
  options: { leaderOnlyGraceMs?: number } = {},
): Promise<boolean> {
  // Windows has no process-group signal semantics: libuv rejects negative PIDs
  // with EINVAL rather than ESRCH, so group probing would spin the full
  // timeout before the leader-only fallback ever fired. Probe the leader
  // directly there; POSIX keeps the group-wide ESRCH check.
  if (process.platform === 'win32') {
    const windowsDeadline = Date.now() + timeoutMs
    while (Date.now() < windowsDeadline) {
      if (!isProcessAlive(groupLeaderPid)) return true
      await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 10) })
    }
    return !isProcessAlive(groupLeaderPid)
  }
  if (process.platform === 'linux') {
    const grace = options.leaderOnlyGraceMs
    if (grace !== undefined) {
      const deadline = Date.now() + timeoutMs
      let leaderOnlySince: number | undefined
      let lostCensus = false
      while (Date.now() < deadline) {
        const observation = observeLinuxProcessGroup(groupLeaderPid)
        if (observation.groupDead) return true
        // A real descendant or a runnable leader thread is settled by the
        // caller's termination, not by waiting out the reaping window.
        if (observation.nonLeaderLive || observation.leaderRunnable) return false
        lostCensus = !observation.complete && !observation.leaderOnlyLive
        if (!observation.complete) { leaderOnlySince = undefined; }
        else if (observation.leaderOnlyLive) {
          leaderOnlySince ??= Date.now()
          if (Date.now() - leaderOnlySince >= grace) return true
        } else {
          leaderOnlySince = undefined
        }
        await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 10) })
      }
      // A single slow /proc walk can consume the polling window when an
      // unrelated pid vanishes. Before signalling the group, take one fresh
      // observation only if the last scan saw no live threads. As in the
      // polling loop, only a complete all-dead observation proves exit.
      return lostCensus && observeLinuxProcessGroup(groupLeaderPid).groupDead
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!isProcessGroupAlive(groupLeaderPid)) return true
      await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 10) })
    }
    return !isProcessGroupAlive(groupLeaderPid)
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(-groupLeaderPid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH') return true
    }
    await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 10) })
  }
  return !isProcessGroupAlive(groupLeaderPid)
}

/**
 * Kill a spawned process and its descendants.
 *
 * Windows uses the existing synchronous taskkill tree fallback. POSIX callers
 * must spawn the child detached so its PID is also the process-group ID.
 * treeKillAccepted reports a successful helper/signal attempt; it is not proof
 * that every process has physically exited.
 */
export function terminateChildTree(child: ChildProcess): { treeKillAccepted: boolean } {
  if (process.platform === 'win32' && child.pid) {
    let treeKillAccepted = false
    const windowsRoot = process.env['SystemRoot'] || process.env['WINDIR'] || 'C:\\Windows'
    const taskkillPath = resolve(windowsRoot, 'System32', 'taskkill.exe')
    // A failed helper must not immediately sever the root ancestry: another
    // tree-kill attempt still needs that root to locate its descendants.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (child.exitCode != null || child.signalCode != null) break
      try {
        const result = spawnSync(taskkillPath, ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          env: getSafeEnv(),
          timeout: 1_500,
        })
        if (result.status === 0 && !result.error) { treeKillAccepted = true; break }
      } catch {
        // One bounded retry precedes the existing direct-child fallback.
      }
    }
    try {
      child.kill()
    } catch {
      // Best effort: the child may already have exited.
    }
    return { treeKillAccepted }
  }

  if (process.platform !== 'win32' && child.pid) {
    let treeKillAccepted = false
    try {
      process.kill(-child.pid, 'SIGTERM')
      treeKillAccepted = true
    } catch {
      // Fall through when the process group has already exited.
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
      treeKillAccepted = true
    } catch {
      // Group may already be gone after SIGTERM.
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // Best effort.
    }
    return { treeKillAccepted }
  }

  try {
    child.kill()
  } catch {
    // Best effort: the child may already have exited.
  }
  // Without a pid there is no helper-confirmed tree to settle. Windows callers
  // treat the direct-child kill as the whole contract here; synthetic or
  // failed-to-spawn children must not be reported as an unconfirmed tree kill.
  return { treeKillAccepted: process.platform === 'win32' }
}
