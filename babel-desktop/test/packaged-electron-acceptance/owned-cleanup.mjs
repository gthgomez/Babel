// License: Apache-2.0
/** Release the loopback provider only after the owned application tree is gone. */

import {execFile, spawnSync} from 'node:child_process';
import {join, win32} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const system32 = join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32');

async function windowsProcessTree(pid) {
  // Only process relationships are needed. Never read command lines or match image names.
  const {stdout} = await promisify(execFile)(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"],
    {timeout: 10_000, windowsHide: true});
  const processes = JSON.parse(stdout);
  if (!processes.some(row => row.ProcessId === pid)) throw new Error('Launcher is unavailable');
  const tree = new Set([pid]);
  for (const parent of tree) {
    for (const row of processes) if (row.ParentProcessId === parent && row.ProcessId > 0) tree.add(row.ProcessId);
  }
  return tree;
}

function processGone(pid) {
  try { process.kill(pid, 0); return false; } // Existence check only. Never signal a recorded descendant.
  catch (error) { return error.code === 'ESRCH'; }
}

function forceWindowsTree(pid) {
  return spawnSync(join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
    {windowsHide: true, stdio: 'ignore', timeout: 10_000}).status === 0;
}

async function completesWithin(promise, timeout) {
  let timer;
  try {
    return await Promise.race([promise.then(() => true, () => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); })]);
  } finally { clearTimeout(timer); }
}

/**
 * On Windows Playwright's launcher can be cmd.exe. Its exit does not prove the
 * Electron processes or the resident worker (cwd inside the fixture) exited.
 */
export async function closeOwnedWindowsApp(app, {
  captureTree = windowsProcessTree, forceTree = forceWindowsTree, gone = processGone, timeout = 10_000,
} = {}) {
  const launcher = app.process();
  const live = () => launcher?.pid > 0 && launcher.exitCode === null && launcher.signalCode === null;
  if (!live()) return false;
  const closed = new Promise(resolve => launcher.once('close', resolve));
  // Still request shutdown if the snapshot fails; never treat that as proof.
  let tree;
  try { tree = await captureTree(launcher.pid); } catch { /* unverified below */ }
  if (!live()) return false;

  // Let Electron flush its profile and run Desktop's before-quit worker shutdown.
  // A hung close may only be forced while we still own the live launcher.
  if (!await completesWithin(Promise.all([Promise.resolve().then(() => app.close()), closed]), timeout)) {
    if (live() && !forceTree(launcher.pid)) return false;
    if (!await completesWithin(closed, timeout)) return false;
  }
  if (!tree?.has(launcher.pid)) return false;
  const deadline = performance.now() + timeout;
  while (![...tree].every(gone)) {
    if (performance.now() >= deadline) return false;
    await delay(50);
  }
  return true;
}

const retryableProfileRemovalCodes = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);
const profileRemovalAttempts = 4;

function failureArea(profile, path) {
  if (!profile || typeof path !== 'string') return {};
  const relative = win32.relative(win32.toNamespacedPath(profile), win32.toNamespacedPath(path));
  const first = relative.split('\\')[0].toLowerCase();
  if (!relative) return {area: 'root'};
  if (first === 'acceptance-project') return {area: 'project'};
  if (first === 'engine') return {area: 'engine'};
  if (['launch-state', 'launch-config', 'launch-temp'].includes(first)) return {area: 'launch'};
  return {area: 'other'};
}

async function removeOwnedProfile({profile, removeProfile, profileAbsent}) {
  for (let attempts = 1; attempts <= profileRemovalAttempts; attempts += 1) {
    let failure;
    try { await removeProfile(); } catch (error) { failure = error; }

    try {
      if (await profileAbsent()) return {state: 'removed', attempts};
      failure ??= {code: 'PROFILE_REMAINS'};
    } catch (error) {
      failure ??= error;
    }

    const code = typeof failure?.code === 'string' ? failure.code : '';
    if (attempts === profileRemovalAttempts || !retryableProfileRemovalCodes.has(code)) {
      return {state: 'failed', code: retryableProfileRemovalCodes.has(code) ? code : 'OTHER', attempts,
        ...failureArea(profile, failure?.path)};
    }
    await new Promise(resolve => setTimeout(resolve, attempts * 100));
  }
  return {state: 'failed', code: 'OTHER', attempts: profileRemovalAttempts};
}

export async function cleanupOwnedFixture({settleTurn, terminateTree, releaseProvider, retainProvider, profile, removeProfile, profileAbsent, startupFailure}) {
  let turnSettled = true;
  try { await settleTurn(); } catch { turnSettled = false; }
  let terminated = false;
  try { terminated = await terminateTree(); } catch { /* Preserve the provider when ownership is uncertain. */ }
  if (startupFailure?.diagnostic?.cleanup === 'unresolved') terminated = false;
  if (!terminated) {
    retainProvider();
    return {state: 'unresolved', turnSettled};
  }
  const errors = [];
  try { await releaseProvider(); } catch { errors.push('provider'); }
  const profileCleanup = await removeOwnedProfile({profile, removeProfile, profileAbsent});
  if (profileCleanup.state !== 'removed') errors.push('profile');
  return {state: 'terminated', turnSettled, errors, profileCleanup};
}
