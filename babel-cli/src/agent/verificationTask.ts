import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { decodeCommand } from '../authority/commandDecoder.js'
import { parseSingleProcessArgv } from '../utils/commandArgv.js'
import { physicalWorkspacePath, resolveSandboxProjectPath } from '../utils/projectPath.js'

/** Proposed checks still need the ordinary executor's trust, profile and capability grant. */
export function isLocalVerificationCommand(command: string): boolean {
  return parseSingleProcessArgv(command) !== null &&
    decodeCommand(command).semantic === 'test_local'
}

/** Conventional verification assets, never production/configuration path guesses. */
export function isVerificationAssetPath(path: string): boolean {
  const name = path.replaceAll('\\', '/')
  if (!name || name.startsWith('/') || name.split('/').some(part =>
    !part || part === '..' || ['.git', '.babel', 'node_modules'].includes(part))) return false
  return /(?:^|\/)(?:tests?|__tests__|specs?|verification|checks?)\/[^/]/i.test(name) ||
    /(?:^|\/)[^/]+\.(?:test|spec)\.[^/.]+$/i.test(name) ||
    /(?:^|\/)(?:test_[^/]+\.py|(?:verify|check)(?:[_-][^/]+)?\.(?:[cm]?js|[cm]?ts|py))$/i.test(name)
}

/** Inspect only; the actual write must also carry the executor's atomic createOnly flag. */
export function canCreateVerificationAsset(root: string, path: string): boolean {
  if (!isVerificationAssetPath(path) || isAbsolute(path)) return false
  try {
    const absolute = resolveSandboxProjectPath(root, path, true)
    const name = relative(resolve(root), absolute)
    if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) return false
    if (physicalWorkspacePath(root, absolute) !== resolve(physicalWorkspacePath(root, root), name)) return false
    return lstatSync(absolute, { throwIfNoEntry: false }) === undefined
  } catch {
    return false
  }
}
