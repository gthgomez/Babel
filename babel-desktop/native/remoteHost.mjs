import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import {productionNodeCliArgv} from './cli-launch.mjs';
import {environmentForExecutionProfile} from './child.mjs';

// The listen host is configuration-derived (`BABEL_BRIDGE_HOST` may be
// `localhost`, `LocalHost` or `::1`) while the socket itself always binds
// 127.0.0.1, so the announcement is matched on any loopback spelling.
const LISTENING_RE =
  /Babel Remote (?:acceptance bridge )?listening on http:\/\/(?:127\.0\.0\.1|localhost|\[?::1\]?):(\d+)/i;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 2_000;

/** Tree-kill owned children: POSIX process group when pid>0; always signal the direct child handle. */
function terminateChildTree(child) {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const taskkillPath = resolve(windowsRoot, 'System32', 'taskkill.exe');
    try {
      spawnSync(taskkillPath, ['/pid', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore', timeout: 1500});
    } catch {
      /* close handler still reports exit */
    }
  } else if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      /* group may already be gone */
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* group may already be gone */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already exited */
  }
}

/** Build argv for `babel remote serve` without shell interpolation. */
/** Build argv for `babel remote acceptance-bridge` (test-owned deterministic seam). */
export function buildAcceptanceBridgeArgs(entry, projectRoot, {port = 4545, sharedSession = false} = {}) {
  if (typeof entry !== 'string' || !isAbsolute(entry)) throw new TypeError('CLI entry must be an absolute path');
  if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) {
    throw new TypeError('Project root must be an absolute path');
  }
  const listenPort = Number(port);
  if (!Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new TypeError('Invalid remote listen port');
  }
  const args = [entry, 'remote', 'acceptance-bridge', '--port', String(listenPort), '--project', projectRoot];
  if (sharedSession) args.push('--shared-session');
  return args;
}

export function buildRemoteServeArgs(entry, projectRoot, {port = 4545, sharedSession = false, executionProfile = 'safe_repo'} = {}) {
  if (typeof entry !== 'string' || !isAbsolute(entry)) throw new TypeError('CLI entry must be an absolute path');
  if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) {
    throw new TypeError('Project root must be an absolute path');
  }
  const listenPort = Number(port);
  if (!Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new TypeError('Invalid remote listen port');
  }
  if (!['host_native', 'safe_repo'].includes(executionProfile)) throw new TypeError('Invalid remote execution profile');
  const args = [entry, 'remote', 'serve', '--port', String(listenPort), '--project', projectRoot, '--execution-profile', executionProfile];
  if (sharedSession) args.push('--shared-session');
  return args;
}

/** The owned server, rather than a remote caller, fixes execution authority. */
export function sharedBridgeRunBlockReason(bridge, executionProfile, mode = 'chat') {
  if (!bridge || bridge.state === 'stopped' || bridge.state === 'failed') return null;
  if (bridge.state !== 'ready') return 'Wait for the remote bridge to finish starting or stopping before sending a task.';
  if (!bridge.sharedSession) return 'Stop the remote bridge in Settings > Remote access before sending a local task.';
  if (!['host_native', 'safe_repo'].includes(bridge.executionProfile) || bridge.executionProfile !== executionProfile) {
    return 'The remote bridge execution profile does not match this session. Stop the remote bridge in Settings > Remote access, then restart it from this session.';
  }
  if (mode !== 'chat') return 'Shared remote sessions support Chat only. Stop the remote bridge in Settings > Remote access before using Plan or Deep.';
  return null;
}

/** Payload of a Babel bridge /health response, or null when it is not one. */
function bridgeHealthPayload(value) {
  if (!value || typeof value !== 'object') return null;
  return value.ok === true ? value : null;
}

/**
 * Decide whether an observed /health response belongs to the child this host
 * started.
 *
 * The instance label is the strong identity: the host injects it into the
 * child's environment and the bridge echoes it. A peer that predates the label
 * is accepted only when this launch's own child announced a loopback listener
 * — the bridge prints that only after a successful bind — and never from an
 * arbitrary HTTP success on the port.
 */
function healthBelongsToLaunch(payload, instance, announcedPort) {
  if (!payload) return false;
  const echoed = payload.instance;
  if (typeof echoed === 'string' && echoed.length > 0) return echoed === instance;
  return announcedPort !== null;
}

async function waitForOwnedBridgeHealth({port, instance, readAnnouncedPort, timeoutMs}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const announcedPort = readAnnouncedPort();
    const probedPort = announcedPort ?? port;
    try {
      const response = await fetch(`http://127.0.0.1:${probedPort}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        const payload = bridgeHealthPayload(await response.json().catch(() => null));
        if (healthBelongsToLaunch(payload, instance, announcedPort)) return probedPort;
      }
    } catch {
      /* retry until deadline */
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return null;
}

/**
 * Identity-guarded release for a caller-held bridge reference.
 *
 * A start that is superseded while it suspends rejects later; releasing the
 * reference unconditionally would then drop a newer bridge that a successor
 * attempt already owns, orphaning its child and leaving its port bound.
 */
export function releaseBridgeIfCurrent(current, candidate) {
  return current === candidate ? null : current;
}

/**
 * Owns one loopback `babel remote serve` child — the shared protocol host for Desktop + phone.
 */
export class RemoteBridgeChild {
  #child = null;
  #port = null;
  #state = 'stopped';
  #generation = 0;
  #stopTimer = null;
  #desktopClientId = null;
  #desktopProofKey = null;
  #sharedSession = false;
  #executionProfile;
  #workspaceTrustRevision;

  /**
   * @param {object} options
   * @param {typeof spawn} [options.spawnChild] Process factory. Defaults to the
   *   real `spawn`; tests inject a scripted child so ownership rules (state,
   *   port, timers, close wiring) can be exercised deterministically without
   *   racing a real process exit.
   */
  constructor({executable, entry, projectRoot, executionProfile = 'safe_repo', workspaceTrustRevision = null, env = {}, inheritEnv = true, spawnChild = spawn}) {
    if (!['host_native', 'safe_repo'].includes(executionProfile)) throw new TypeError('Invalid remote execution profile');
    this.#executionProfile = executionProfile;
    this.#workspaceTrustRevision = workspaceTrustRevision;
    if (!isAbsolute(executable)) throw new TypeError('The Node executable must be absolute');
    this.executable = executable;
    this.entry = entry;
    this.projectRoot = projectRoot;
    this.env = env;
    this.inheritEnv = inheritEnv;
    this.spawnChild = spawnChild;
  }

  get state() {
    return this.#state;
  }

  get running() {
    return this.#state === 'starting' || this.#state === 'ready';
  }

  get port() {
    return this.#port;
  }

  get sharedSession() {
    return this.#sharedSession;
  }

  get executionProfile() {
    return this.#executionProfile;
  }

  get workspaceTrustRevision() {
    return this.#workspaceTrustRevision;
  }

  get desktopClientId() {
    return this.#desktopClientId;
  }

  get desktopProofKey() {
    return this.#desktopProofKey;
  }

  async start({port = 4545, onLine, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, sharedSession = true, desktopClientId} = {}) {
    if (this.running) throw new Error('Remote bridge is already running');
    const generation = ++this.#generation;
    this.#state = 'starting';
    this.#port = port;

    const instance = randomUUID();
    const useSharedSession = sharedSession === true;
    const controllerId = useSharedSession
      ? (typeof desktopClientId === 'string' && desktopClientId.startsWith('desktop:')
          ? desktopClientId
          : `desktop:${randomUUID().replace(/-/g, '')}`)
      : null;
    const proofKey = useSharedSession ? randomBytes(32).toString('base64url') : null;
    this.#sharedSession = useSharedSession;
    this.#desktopClientId = controllerId;
    this.#desktopProofKey = proofKey;
    const serveCliArgs = buildRemoteServeArgs(this.entry, this.projectRoot, {
      port,
      sharedSession: useSharedSession,
      executionProfile: this.#executionProfile,
    });
    const child = this.spawnChild(
      this.executable,
      productionNodeCliArgv(this.entry, serveCliArgs.slice(1)),
      {
      cwd: this.projectRoot,
      shell: false,
      windowsHide: true,
      // POSIX: own a process group so stop() can tree-kill shim + acceptance-bridge grandchild.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...environmentForExecutionProfile({...(this.inheritEnv ? process.env : {}), ...this.env}, this.#executionProfile),
        BABEL_DESKTOP_IPC: '1',
        ...(this.#workspaceTrustRevision ? { BABEL_DESKTOP_WORKSPACE_TRUST_REVISION: this.#workspaceTrustRevision } : {}),
        // Per-launch identity the bridge echoes on /health. Not a credential.
        BABEL_BRIDGE_INSTANCE: instance,
        ...(controllerId && proofKey
          ? {
              BABEL_BRIDGE_SHARED_SESSION: '1',
              BABEL_BRIDGE_DESKTOP_CLIENT_ID: controllerId,
              BABEL_BRIDGE_DESKTOP_PROOF_KEY: proofKey,
            }
          : {}),
      },
    },
    );
    this.#child = child;

    let announcedPort = null;
    let stdoutBuffer = '';
    let stdoutSeen = false;
    let stderrSeen = false;
    const diagnostic = code => {
      if (typeof onLine === 'function') {
        onLine({
          stream: 'status',
          phase: 'remote_start',
          code,
          diagnosticAvailable: true,
          text: 'Remote bridge startup output is withheld because it may contain sensitive diagnostics.',
        });
      }
    };
    const onStdout = chunk => {
      const text = chunk.toString('utf8');
      if (!stdoutSeen) {
        stdoutSeen = true;
        diagnostic('REMOTE_STDOUT_AVAILABLE');
      }
      stdoutBuffer += text;
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const candidate of [...lines, stdoutBuffer]) {
        const match = candidate.match(LISTENING_RE);
        if (match?.[1]) announcedPort = Number(match[1]);
      }
    };
    const onStderr = () => {
      if (!stderrSeen) {
        stderrSeen = true;
        diagnostic('REMOTE_STDERR_AVAILABLE');
      }
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);

    let childClosed = false;
    const earlyExit = new Promise((_, reject) => {
      child.once('error', () => {
        reject(new Error('Could not start the remote bridge. Check the selected CLI and local execution prerequisites.'));
      });
      child.once('close', (code, signal) => {
        childClosed = true;
        reject(new Error(`Remote bridge exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})`));
      });
    });

    try {
      const readyPort = await Promise.race([
        waitForOwnedBridgeHealth({
          port,
          instance,
          readAnnouncedPort: () => announcedPort,
          timeoutMs: readyTimeoutMs,
        }),
        earlyExit,
      ]);
      if (readyPort === null) {
        throw new Error(
          `Remote bridge did not report readiness for this launch within ${readyTimeoutMs}ms`,
        );
      }
      if (generation !== this.#generation) {
        throw new Error('Remote bridge start was superseded');
      }
      child.removeAllListeners('close');
      child.removeAllListeners('error');
      child.on('close', () => {
        if (generation !== this.#generation) return;
        this.#resetChild();
        this.#state = 'stopped';
      });
      this.#state = 'ready';
      this.#port = readyPort;
      if (typeof onLine === 'function') {
        onLine({
          stream: 'status',
          phase: 'remote_start',
          code: 'REMOTE_READY',
          diagnosticAvailable: stdoutSeen || stderrSeen,
          text: 'Remote bridge is ready on the requested loopback port.',
        });
      }
      return {
        port: readyPort,
        url: `http://127.0.0.1:${readyPort}`,
        uiPath: '/ui',
        sharedSession: useSharedSession,
        desktopClientId: controllerId,
      };
    } catch (error) {
      if (generation === this.#generation) {
        if (childClosed) {
          this.#resetChild();
          this.#state = 'failed';
        } else {
          this.stop();
          const stopGeneration = this.#generation;
          // A signal is not exit evidence. Keep the owned child and stopping
          // state if this wait fails, so native admission cannot reopen.
          await this.waitForOwnedChildExit();
          if (stopGeneration === this.#generation && !this.#child) this.#state = 'failed';
        }
      }
      throw error;
    } finally {
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.stdout.resume();child.stderr.resume();
    }
  }

  /**
   * Wait until the owned bridge child process has exited (close event).
   * Call after stop(); rejects if the PID is still alive past timeoutMs.
   */
  waitForOwnedChildExit(timeoutMs = 8_000) {
    return new Promise((resolve, reject) => {
      const child = this.#child;
      if (!child) {
        if (this.#state === 'stopping') {
          reject(
            new Error(
              'Remote bridge is stopping but owned child handle is missing (orphan risk)',
            ),
          );
          return;
        }
        if (this.#state === 'stopped' || this.#state === 'failed') {
          resolve({ pid: null, exitCode: 0, signal: null });
          return;
        }
        reject(new Error(`Remote bridge has no owned child while state=${this.#state}`));
        return;
      }
      const pid = child.pid;
      const timer = setTimeout(() => {
        reject(
          new Error(
            `owned bridge child pid=${pid} did not close stdio within ${timeoutMs}ms (state=${this.#state})`,
          ),
        );
      }, timeoutMs);
      child.once('close', (exitCode, signal) => {
        clearTimeout(timer);
        resolve({ pid, exitCode, signal });
      });
    });
  }

  stop() {
    if (this.#stopTimer) {
      clearTimeout(this.#stopTimer);
      this.#stopTimer = null;
    }
    const child = this.#child;
    if (!child) {
      this.#state = 'stopped';
      this.#port = null;
      return;
    }
    this.#state = 'stopping';
    this.#generation += 1;
    const timer = setTimeout(() => {
      terminateChildTree(child);
    }, STOP_GRACE_MS);
    this.#stopTimer = timer;
    child.once('close', () => {
      // This child's own escalation timer is always mine to clear; the shared
      // bridge state is not. A successor may already own the bridge, so this
      // late close must not reset its child, port, state or timer.
      clearTimeout(timer);
      if (this.#stopTimer === timer) this.#stopTimer = null;
      if (this.#child !== child) return;
      this.#resetChild();
      this.#state = 'stopped';
    });
    terminateChildTree(child);
  }

  #resetChild() {
    this.#child = null;
    this.#port = null;
    this.#desktopClientId = null;
    this.#desktopProofKey = null;
    this.#sharedSession = false;
  }
}
