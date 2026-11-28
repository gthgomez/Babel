import { createInterface } from 'node:readline/promises';
import { stdin as input, stderr as output } from 'node:process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util'
import { parse as parseDotenv } from 'dotenv'
import { listProviderSpecs } from '../runners/providerRegistry.js';
import { resolvePrivateCredentialEnvPath } from './envBootstrap.js';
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

function safeApiKey(key: string): boolean {
  return key.length >= 8 && key.length <= 4096 && /^[A-Za-z0-9_./:+==-]+$/.test(key);
}

/** Read one masked credential while holding terminal input through completion or cancellation. */
export async function readMaskedLine(
  inStream: CredentialInput = input,
  outStream: NodeJS.WritableStream & { isTTY?: boolean } = output,
): Promise<string> {
  if (!inStream.isTTY) return ''
  const wasRaw = Boolean(inStream.isRaw)
  const wasPaused = inStream.isPaused()
  let detach = (): void => {}
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      let settled = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        reject(error)
      }
      const cancel = (): void => fail(new Error('Credential setup cancelled. Run setup again to retry.'))
      const onData = (chunk: Buffer | string): void => {
        if (settled) return
        for (const char of chunk.toString()) {
          if (char === '\r' || char === '\n') {
            settled = true
            outStream.write('\n')
            resolve(value)
            return
          }
          if (char === '\x03' || char === '\x04') {
            outStream.write('\n')
            cancel()
            return
          }
          value = char === '\x7f' || char === '\b' ? value.slice(0, -1) : value + char
        }
      }
      detach = () => {
        inStream.removeListener('data', onData)
        inStream.removeListener('end', cancel)
        inStream.removeListener('close', cancel)
        inStream.removeListener('error', fail)
      }
      if (inStream.readableEnded || inStream.destroyed) {
        cancel()
        return
      }
      inStream.setRawMode?.(true)
      inStream.on('end', cancel).on('close', cancel).on('error', fail).on('data', onData)
      outStream.write('Ctrl+C or Ctrl+D cancels key entry.\nPaste API key (masked): ')
      inStream.resume()
    })
  } finally {
    detach()
    if (wasPaused) inStream.pause()
    try {
      inStream.setRawMode?.(wasRaw)
    } catch {
      // The terminal may have closed before its original mode could be restored.
    }
  }
}

function updateCredentialText(existing: string, name: string, key: string, replace: boolean): string {
  const before = parseDotenv(existing)
  const assignment = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*(?:=|:[ \\t]+)[^\\r\\n]*`, 'gm')
  const prefix = existing.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = existing.slice(prefix.length)
  const matches = [...body.matchAll(assignment)]
  const stored = Object.hasOwn(before, name)
  if (stored && !replace) {
    if (before[name] === key) return existing
    throw new Error('A key already exists in your private Babel profile. Use provider key to replace it.')
  }
  if (matches.length !== (stored ? 1 : 0)) {
    throw new Error('The private profile contains an ambiguous credential assignment.')
  }
  const newline = existing.includes('\r\n') ? '\r\n' : '\n'
  const separator = body && !/[\r\n]$/.test(body) ? newline : ''
  const candidate = stored
    ? prefix + body.replace(assignment, `${name}=${key}`)
    : `${existing}${separator}${name}=${key}${newline}`
  // A physical line can belong to another dotenv value. Check the effective
  // result before writing and reject multiline credentials to remove the old value fully.
  if ((stored && /[\r\n]/.test(before[name]!)) || !isDeepStrictEqual(parseDotenv(candidate), { ...before, [name]: key })) {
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
    // Preserve all original UTF-8 bytes, including a UTF-8 BOM if present.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd))
  } finally {
    closeSync(fd)
  }
}

async function saveCredential(envFile: string, name: string, key: string, replace: boolean): Promise<void> {
  const { acquireProfileWriteLease } = await import('./profileWriteLease.js')
  mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 })
  const release = acquireProfileWriteLease(envFile)
  try {
    const existing = readPrivateCredentialFile(envFile)
    const next = updateCredentialText(existing, name, key, replace)
    if (next === existing) return
    const temp = `${envFile}.${randomUUID()}.tmp`
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, next)
      } finally {
        closeSync(fd)
      }
      renameSync(temp, envFile)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  } finally {
    release()
  }
}

/** Prompt only for the explicitly selected connection's credential. */
export async function promptForProviderCredential(name: string, env: NodeJS.ProcessEnv = process.env,
  options: InteractiveCredentialOptions & { replace?: boolean } = {}): Promise<boolean> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error('Invalid credential environment variable name.')
  if (!options.replace && env[name]?.trim()) return true
  const inStream = options.input ?? input
  const outStream = options.output ?? output
  if (usesDesktopResolvedCredentials(env) || !isInteractive(inStream, outStream, env)) return false
  const key = (await readMaskedLine(inStream, outStream)).trim()
  if (!safeApiKey(key)) throw new Error('Credential was not saved: invalid token format.')
  await saveCredential(resolvePrivateCredentialEnvPath(env), name, key, options.replace === true)
  env[name] = key
  outStream.write('Credential saved to your private Babel profile.\n')
  return true
}

/**
 * When a human runs an interactive CLI command and a certified provider credential
 * is missing, offer a masked setup flow. Noninteractive invocations fail closed.
 */
export async function maybePromptForMissingProviderCredential(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  options?: InteractiveCredentialOptions,
): Promise<void> {
  const inStream = options?.input ?? input;
  const outStream = options?.output ?? output;
  if (usesDesktopResolvedCredentials(env) || !isInteractive(inStream, outStream, env) || isMachineOutput(argv)) return;
  const missing = listProviderSpecs()
    .filter(spec => spec.authorityConformance === 'certified' && spec.credentialEnvVar)
    .map(spec => spec.credentialEnvVar!)
    .filter(name => !env[name]);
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
  const key = (await readMaskedLine(inStream, outStream)).trim();
  if (!safeApiKey(key)) {
    outStream.write('Credential was not saved: invalid token format.\n');
    return;
  }
  await saveCredential(target, name, key, false)
  env[name] = key
  outStream.write('Credential saved to your private Babel profile.\n')
}
