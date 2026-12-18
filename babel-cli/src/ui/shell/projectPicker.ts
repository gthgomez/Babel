import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isPathInside } from '../../services/targetResolver.js'
import { sanitizeUntrustedTerminalField } from '../sanitize.js'
import type { CommandEntry } from '../palette.js'

/** Browse one level at a time. A row opens a folder, never changes the target. */
export async function chooseProjectFolder(root: string, pick: (rows: CommandEntry[]) => Promise<string | null>, selected = root) {
  const base = await fs.realpath(root)
  const initial = await fs.realpath(selected)
  let current = initial
  for (;;) {
    if (await fs.realpath(current) !== current || !isPathInside(base, current)) throw new Error('Folder changed')
    const group = 'Project · ' + sanitizeUntrustedTerminalField(basename(current) || current)
    const children = (await fs.readdir(current, { withFileTypes: true }))
      .filter(item => item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules' &&
        sanitizeUntrustedTerminalField(item.name) === item.name)
      .map(item => item.name).sort()
    const rows: CommandEntry[] = [
      { group, command: 'Use this folder', description: 'Set project for this session', value: 'use' },
      ...(current === base ? [] : [{ group, command: 'Back', description: 'Parent folder', value: 'parent' }]),
      ...children.map((name, i) => ({ group, command: sanitizeUntrustedTerminalField(name),
        description: 'Open folder', value: 'dir:' + i, verb: 'open' })),
    ]
    const choice = await pick(rows)
    if (!choice) return undefined
    if (choice === 'use') {
      if (await fs.realpath(current) !== current || !(await fs.stat(current)).isDirectory()) throw new Error('Folder changed')
      return initial === current ? undefined : current
    }
    if (choice === 'parent' && current !== base) current = dirname(current)
    else {
      const index = children.findIndex((_, i) => choice === 'dir:' + i)
      if (index < 0) return undefined
      current = join(current, children[index]!)
    }
  }
}
