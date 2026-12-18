import { createInterface } from 'node:readline/promises';
import { stdin as input, stderr as output } from 'node:process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util'
import { parse as parseDotenv } from 'dotenv'
import { listProviderSpecs } from '../runners/providerRegistry.js';
import { captureCredentialGeneration, getCredentialSource, recordCredentialSource, resolvePrivateCredentialEnvPath, type CredentialSource } from './envBootstrap.js';
import { credentialAccountIds, readUserSettings, withUserSettingsWriteLease } from './userSettings.js'
import { FOCUS_IN_SEQUENCE, FOCUS_OUT_SEQUENCE } from '../ui/terminalEscapeSequences.js'
import { usesDesktopResolvedCredentials } from './desktopCredentialScope.js'

type CredentialInput = NodeJS.ReadableStream & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => void
  readableEnded?: boolean
  destroyed?: boolean
}

export interface InteractiveCredentialOptions {
  input?: CredentialInput;
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Setup can retain raw mode after its picker has disabled bracketed paste. */
  managePasteMode?: boolean;
}

function isInteractive(
  inStream: { isTTY?: boolean } = input,
  outStream: { isTTY?: boolean } = output,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(inStream.isTTY && outStream.isTTY && env['CI'] !== 'true' && env['CI'] !== '1');
}

function isMachineOutput(argv: string[]): boolean {
  return argv.includes('--json') || argv.some(arg => /^--output-format=(?:json|stream-json|jsonl|ndjson)$/.test(arg));
}

class CredentialEntryCancelledError extends Error {}

const pasteStart = '\x1b[200~'
const pasteEnd = '\x1b[201~'

function safeApiKey(key: string): boolean {
  return key.length >= 8 && key.length <= 4096 && /^[A-Za-z0-9_./:+==-]+$/.test(key);
}

/** Read one masked credential while holding terminal input through completion or cancellation. */
export async function readMaskedLine(
  inStream: CredentialInput = input,
  outStream: NodeJS.WritableStream & { isTTY?: boolean } = output,
  managePasteMode = !inStream.isRaw,
): Promise<string> {
  if (!inStream.isTTY) return ''
  const wasRaw = Boolean(inStream.isRaw)
  // The interactive shell manages paste mode around its own raw input lease.
  const ownsPasteMode = managePasteMode && outStream.isTTY && process.env.TERM !== 'dumb'
  let requestedPaste = false
  const wasPaused = inStream.isPaused()
  let detach = (): void => {}
  let escapeTimer: ReturnType<typeof setTimeout> | undefined
  let escapeSequence = ''
  const label = 'Paste API key (masked): '
  const columns = (outStream as { columns?: number }).columns ?? 80
  const narrow = columns <= label.length + 8
  const limit = Math.max(1, Math.min(24, columns - (narrow ? 0 : label.length) - 1))
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      let paste: string | undefined
      let invalidPaste = false
      let settled = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(escapeTimer)
        reject(error)
      }
      const cancel = (): void => fail(new CredentialEntryCancelledError('Credential setup cancelled. Run setup again to retry.'))
      const outputFailed = (): void => fail(new Error('Could not display masked input.'))
      const display = (text: string): boolean => {
        try {
          outStream.write(text)
          return true
        } catch {
          outputFailed()
          return false
        }
      }
      const onData = (chunk: Buffer | string): void => {
        if (settled) return
        for (const char of chunk.toString()) {
          if (char === '\x03' || char === '\x04') {
            display('\n')
            cancel()
            return
          }
          // Keep ownership through the closing marker, even for a malformed
          // paste. A copied newline must never submit the key or the next form.
          if (paste !== undefined) {
            paste += char
            if (paste.endsWith(pasteEnd)) {
              const text = paste.slice(0, -pasteEnd.length).replace(/\r?\n$|\r$/, '')
              paste = undefined
              if (value.length + text.length > 4096 || /[^ -~]/.test(text)) invalidPaste = true
              if (!invalidPaste) {
                const before = Math.min(value.length, limit)
                value += text
                const added = Math.min(value.length, limit) - before
                if (added && !display('*'.repeat(added))) return
              }
            } else if (paste.length > 4096 + 2 + pasteEnd.length) {
              invalidPaste = true
              paste = paste.slice(-pasteEnd.length)
            }
            continue
          }
          if (escapeSequence) {
            escapeSequence += char
            // Only a standalone Esc is ambiguous. A CSI prefix may arrive
            // well before the rest of a paste marker over a slow connection.
            if (escapeSequence === '\x1b[') clearTimeout(escapeTimer)
            if (escapeSequence === pasteStart || escapeSequence === FOCUS_IN_SEQUENCE || escapeSequence === FOCUS_OUT_SEQUENCE) {
              if (escapeSequence === pasteStart) paste = ''
              clearTimeout(escapeTimer)
              escapeSequence = ''
            } else if (![FOCUS_IN_SEQUENCE, FOCUS_OUT_SEQUENCE, pasteStart].some(seq => seq.startsWith(escapeSequence))) {
              display('\n')
              cancel()
              return
            }
            continue
          }
          if (char === '\x1b') {
            escapeSequence = char
            escapeTimer = setTimeout(() => {
              display('\n')
              cancel()
            }, 50)
            continue
          }
          if (char === '\r' || char === '\n') {
            if (!display('\n')) return
            settled = true
            resolve(invalidPaste ? '' : value)
            return
          }
          const before = Math.min(value.length, limit)
          value = char === '\x7f' || char === '\b' ? value.slice(0, -1) : value + char
          const delta = Math.min(value.length, limit) - before
          if (delta && !display(delta > 0 ? '*'.repeat(delta) : '\b \b'.repeat(-delta))) return
        }
      }
      detach = () => {
        outStream.removeListener('error', outputFailed)
        inStream.removeListener('data', onData)
        inStream.removeListener('end', cancel)
        inStream.removeListener('close', cancel)
        inStream.removeListener('error', fail)
      }
      if (inStream.readableEnded || inStream.destroyed) {
        cancel()
        return
      }
      outStream.on('error', outputFailed)
      inStream.setRawMode?.(true)
      inStream.on('end', cancel).on('close', cancel).on('error', fail).on('data', onData)
      if (ownsPasteMode) {
        requestedPaste = true
        if (!display('\x1b[?2004h')) return
      }
      if (!display('Esc, Ctrl+C or Ctrl+D cancels key entry.\n' + label + (narrow ? '\n' : ''))) return
      inStream.resume()
    })
  } finally {
    clearTimeout(escapeTimer)
    if (requestedPaste && outStream.writable) {
      try { outStream.write('\x1b[?2004l') } catch { /* terminal already closed */ }
    }
    detach()
    if (wasPaused) inStream.pause()
    try {
      inStream.setRawMode?.(wasRaw)
    } catch {
      // The terminal may have closed before its original mode could be restored.
    }
  }
}

function updateCredentialText(existing: string, name: string, key: string | undefined, replace: boolean): string {
  const before = parseDotenv(existing)
  if (process.platform === 'win32' && Object.keys(before).some(other => other !== name && other.toUpperCase() === name)) {
    throw new Error(`Use only the canonical credential variable name ${name} in the private Babel profile.`)
  }
  const assignment = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*(?:=|:[ \\t]+)[^\\r\\n]*`, 'gm')
  const prefix = existing.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = existing.slice(prefix.length)
  const matches = [...body.matchAll(assignment)]
  const stored = Object.hasOwn(before, name)
  if (matches.length !== (stored ? 1 : 0)) {
    throw new Error('The private profile contains an ambiguous credential assignment.')
  }
  if (key === undefined && !stored) return existing
  if (before[name]?.trim() && !replace) {
    if (before[name] === key) return existing
    throw new Error('A key already exists in your private Babel profile. Use provider key to replace it.')
  }
  const newline = existing.includes('\r\n') ? '\r\n' : '\n'
  const separator = body && !/[\r\n]$/.test(body) ? newline : ''
  const expected = { ...before }
  if (key === undefined) delete expected[name]
  else expected[name] = key
  const candidate = stored
    ? prefix + body.replace(assignment, key === undefined ? '' : `${name}=${key}`)
    : `${existing}${separator}${name}=${key}${newline}`
  // A physical line can belong to another dotenv value. Check the effective
  // result before writing and reject multiline credentials to remove the old value fully.
  if ((stored && /[\r\n]/.test(before[name]!)) || !isDeepStrictEqual(parseDotenv(candidate), expected)) {
    throw new Error('Could not safely update the selected credential assignment.')
  }
  return candidate
}

function readPrivateCredentialFile(envFile: string): string {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(envFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
  const uid = process.getuid?.()
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 256 * 1024 ||
      (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) {
    throw new Error('Existing credential file is unsafe.')
  }
  const fd = openSync(envFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const open = fstatSync(fd)
    if (!open.isFile() || open.dev !== info.dev || open.ino !== info.ino || open.nlink !== info.nlink ||
        open.size !== info.size || open.mode !== info.mode || open.uid !== info.uid) {
      throw new Error('Credential file changed while opening it. Run credential setup again.')
    }
    const bytes = Buffer.alloc(open.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (count === 0) break
      offset += count
    }
    const after = fstatSync(fd)
    if (offset !== bytes.length || after.size !== open.size || after.mtimeMs !== open.mtimeMs || after.ctimeMs !== open.ctimeMs) {
      throw new Error('Credential file changed while reading it. Run credential setup again.')
    }
    // Preserve all original UTF-8 bytes, including a UTF-8 BOM if present.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    closeSync(fd)
  }
}

function saveCredential(envFile: string, name: string, key: string | undefined, replace: boolean,
  acquireProfileWriteLease: typeof import('./profileWriteLease.js').acquireProfileWriteLease,
): boolean {
  const directory = dirname(envFile)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const physicalDirectory = realpathSync.native(directory)
  const sameDirectory = process.platform === 'win32' ? physicalDirectory.toLowerCase() === directory.toLowerCase() : physicalDirectory === directory
  if (!sameDirectory) throw new Error('The private Babel profile must use a directory path without symbolic links.')
  const release = acquireProfileWriteLease(envFile)
  try {
    const existing = readPrivateCredentialFile(envFile)
    const next = updateCredentialText(existing, name, key, replace)
    if (next === existing) return false
    if (Buffer.byteLength(next) > 256 * 1024) throw new Error('Private credential file would exceed its size limit.')
    const temp = `${envFile}.${randomUUID()}.tmp`
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, next)
      } finally {
        closeSync(fd)
      }
      if (readPrivateCredentialFile(envFile) !== existing) {
        throw new Error('Credential file changed before saving. Run credential setup again.')
      }
      renameSync(temp, envFile)
      return true
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  } finally {
    release()
  }
}

export type CredentialEditResult =
  | { kind: 'saved' | 'removed'; source: CredentialSource; destination: 'private_profile' | 'session'; activeChanged: boolean; profileChanged: boolean }
  | { kind: 'cancelled' | 'invalid' | 'unavailable' }
  | { kind: 'scope_changed'; accounts: string[] }

/** Editable provider references must never double as Babel or process control variables. */
export function isEditableCredentialName(name: string): boolean {
  return listProviderSpecs().some(spec => spec.credentialEnvVar === name) ||
    /^BABEL_ACCOUNT_[A-F0-9]{32}_API_KEY$/.test(name) ||
    /^(?!BABEL_|NODE_|NPM_)[A-Z][A-Z0-9_]*_(?:API_?KEY|KEY)$/.test(name)
}

/** Edit a single credential in one explicitly named destination, without probing a provider. */
export async function editProviderCredential(name: string, env: NodeJS.ProcessEnv,
  options: InteractiveCredentialOptions & { destination: 'private_profile' | 'session'; remove?: boolean; replace?: boolean; approvedAccounts?: readonly string[]; confirmBeforeSaving?: () => Promise<boolean> },
): Promise<CredentialEditResult> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error('Invalid credential environment variable name.')
  if (!isEditableCredentialName(name)) return { kind: 'unavailable' }
  const inStream = options.input ?? input
  const outStream = options.output ?? output
  if (usesDesktopResolvedCredentials(env) || !isInteractive(inStream, outStream, env)) return { kind: 'unavailable' }
  if (options.remove && options.destination !== 'private_profile') throw new Error('Select the private profile to remove a stored key.')
  const initialAccounts = credentialAccountIds(readUserSettings({ env }), name)
  const approved = options.approvedAccounts ?? initialAccounts
  if ((initialAccounts.length > 1 && !options.approvedAccounts) || !isDeepStrictEqual(initialAccounts, approved)) {
    return { kind: 'scope_changed', accounts: initialAccounts }
  }
  const credential = options.confirmBeforeSaving ? captureCredentialGeneration(env, name) : undefined
  let key: string | undefined
  if (!options.remove) {
    try {
      key = (await readMaskedLine(inStream, outStream, options.managePasteMode)).trim()
    } catch (error) {
      if (error instanceof CredentialEntryCancelledError) return { kind: 'cancelled' }
      throw error
    }
    if (!safeApiKey(key)) return { kind: 'invalid' }
    if (options.confirmBeforeSaving && !await options.confirmBeforeSaving()) return { kind: 'cancelled' }
  }
  const { acquireProfileWriteLease } = await import('./profileWriteLease.js')
  return withUserSettingsWriteLease(() => {
    if (credential?.isCurrent() === false) return { kind: 'unavailable' }
    const accounts = credentialAccountIds(readUserSettings({ env }), name)
    if (!isDeepStrictEqual(accounts, approved)) return { kind: 'scope_changed', accounts }
    const before = env[name]
    const source = getCredentialSource(env, name)
    if (options.destination === 'session') {
      env[name] = key
      recordCredentialSource(env, name, 'session')
      return { kind: 'saved', source: 'session', destination: 'session', activeChanged: before !== key, profileChanged: false }
    }
    const file = resolvePrivateCredentialEnvPath(env)
    const profileChanged = saveCredential(file, name, key, options.replace === true || options.remove === true, acquireProfileWriteLease)
    // A profile write must never replace an inherited or explicitly opted-in key.
    if (source === 'private_profile' || (source === 'missing' && key !== undefined)) {
      if (key === undefined) delete env[name]
      else env[name] = key
      recordCredentialSource(env, name, 'private_profile', file)
    }
    return { kind: options.remove ? 'removed' : 'saved', source: getCredentialSource(env, name), destination: 'private_profile', activeChanged: before !== env[name], profileChanged }
  }, { env })
}

/** Describe the effective destination and verification limits without revealing credentials. */
export function describeCredentialEdit(name: string, result: Extract<CredentialEditResult, { source: CredentialSource }>): string {
  if (result.kind === 'removed') {
    const edit = result.profileChanged ? 'Credential removed from your private Babel profile.' : 'No credential was stored in your private Babel profile.'
    return `${edit} Effective source for ${name}: ${result.source}. No request was sent.`
  }
  if (result.destination === 'session') {
    return `Credential selected for ${name} in this session. Authentication and inference are unverified.`
  }
  if (result.source === 'private_profile') {
    return 'Credential saved to your private Babel profile. Authentication and inference are unverified.'
  }
  return `Credential saved to your private Babel profile. ${name} still uses ${result.source}. Use /provider key --session for an explicit session-only replacement, or update the higher-precedence source before relaunching.`
}

/** Prompt only for the explicitly selected connection's private-profile credential. */
export async function promptForProviderCredential(name: string, env: NodeJS.ProcessEnv = process.env,
  options: InteractiveCredentialOptions & { replace?: boolean; approvedAccounts?: readonly string[] } = {}): Promise<boolean> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error('Invalid credential environment variable name.')
  if (!options.replace && env[name]?.trim()) return true
  const result = await editProviderCredential(name, env, { ...options, destination: 'private_profile' })
  if (result.kind === 'invalid') throw new Error('Credential was not saved: invalid token format.')
  if (result.kind === 'scope_changed') throw new Error('Credential account scope changed. Review the affected accounts and retry.')
  if (!('source' in result)) return false
  const outStream = options.output ?? output
  outStream.write(`${describeCredentialEdit(name, result)}\n`)
  return true
}

/**
 * When a human runs an interactive CLI command and a certified provider credential
 * is missing, offer a masked setup flow. Noninteractive invocations fail closed.
 */
export async function maybePromptForMissingProviderCredential(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  options?: InteractiveCredentialOptions & { credentialEnvVar?: string },
): Promise<void> {
  const inStream = options?.input ?? input;
  const outStream = options?.output ?? output;
  if (usesDesktopResolvedCredentials(env) || !isInteractive(inStream, outStream, env) || isMachineOutput(argv)) return;
  // Callers must resolve the selected route before asking for its credential.
  // An unused provider is never a reason to interrupt an otherwise valid run.
  const selected = options?.credentialEnvVar;
  const missing = selected && isEditableCredentialName(selected) && !env[selected]?.trim() ? [selected] : [];
  if (missing.length === 0) return;
  const target = resolvePrivateCredentialEnvPath(env);
  outStream.write('\nBabel needs a provider credential for live model calls.\n');
  outStream.write(`Supported variables: ${missing.join(', ')}\n`);
  outStream.write(`Credentials are saved to your private profile: ${target}\n`);
  let name = '';
  const rl = createInterface({ input: inStream, output: outStream, terminal: true });
  try {
    outStream.write('Provider env variable to set (blank to skip): ');
    name = (await rl.question('')).trim();
  } finally {
    rl.close();
  }
  if (!name || !missing.includes(name)) {
    outStream.write('Credential setup skipped.\n');
    return;
  }
  const result = await editProviderCredential(name, env, { input: inStream, output: outStream, destination: 'private_profile' })
  if (result.kind === 'invalid') outStream.write('Credential was not saved: invalid token format.\n')
  if (result.kind === 'scope_changed') outStream.write(`Shared credential for ${result.accounts.join(', ')}. Use provider key to authorize the affected accounts.\n`)
  if ('source' in result) outStream.write(`${describeCredentialEdit(name, result)}\n`)
}
