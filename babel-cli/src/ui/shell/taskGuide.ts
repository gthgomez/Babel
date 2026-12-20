import type { CommandEntry } from '../palette.js'
import { accent, accentSecondary, bold, muted } from '../theme.js'
import { truncateDisplay } from '../textLayout.js'

const starters = [
  ['Build', 'Start a feature', 'Help me build '],
  ['Fix', 'Investigate a failure', 'Help me diagnose and fix '],
  ['Understand', 'Explore the code', 'Explain how this project handles '],
] as const

/** Offer editable prompts only when the composer has room for a new draft. */
export function guideChoices(draft: string, ready: boolean, repair?: string, proceed = false, details = false): CommandEntry[] {
  const group = draft ? 'Guide · Your draft stays here' : 'Guide'
  const choices: CommandEntry[] = []
  if (repair) choices.push({ group, command: 'Repair provider key', description: 'Open masked entry', value: repair })
  if (proceed) {
    choices.push({ group, command: 'Keep editing', description: 'Leave sending disabled', value: 'back' })
    choices.push({ group, command: 'Continue unverified', description: 'Allow sending this session only', value: 'continue', verb: 'enable sending' })
  }
  const setup = { group, command: 'Provider and model', description: 'Open setup', value: '/setup' }
  choices.push(setup)
  const resume = { group, command: 'Resume', description: 'Open a saved conversation without sending', value: 'resume' }
  if (!ready) {
    if (proceed && !draft) choices.push(resume)
    return choices
  }
  if (details) choices.push({ group, command: 'Task details', description: 'Evidence and usage', value: 'inspection' })
  if (!draft) {
    for (const [command, description, value] of starters) {
      choices.push({ group, command, description, value, verb: 'edit draft' })
    }
  }
  choices.push({ group, command: 'Choose project folder', description: 'Keep your draft', value: 'folder' })
  if (!draft) choices.push(resume)
  choices.push({ group, command: 'Review changes', description: 'Open workspace diff', value: '/diff' })
  return choices
}

/** Fit the welcome into the live conversation rectangle, including narrow split panes. */
export function welcomeRows(width: number, height: number, ready: boolean, message: string): string[] {
  if (height < 1 || width < 1) return []
  const wide = width >= 66 && height >= 9
  const inset = Math.max(0, Math.floor((width - (wide ? 64 : 42)) / 2))
  const fit = (text: string) => truncateDisplay(text, width - inset)
  const title = 'What would you like to work on?'
  const action = ready ? 'F2  Account and model' : 'F2  Connection options'
  const rows = wide ? [
    accent('       ▌▀▀') + '        ' + muted('HELLO, I’M BABEL'),
    accent('     ▄█▀█▄') + '        ' + bold(title),
    accent('    █ ▪ ▪ █'),
    accentSecondary('  ▄█▀▀▀▀▀▀▀█▄') + '     ' + accent(action),
    accentSecondary('  █ ▪ ▐█▌ ▪ █') + '     ' + (ready ? 'Or type your own task below.' : 'Write your task now. Connect when ready.'),
    muted(' ▀▀▀▀▀▀▀▀▀▀▀▀▀'),
    '',
    ready ? '  Build a feature    ·    Fix a bug    ·    Understand code' : truncateDisplay(message, 64),
  ] : [accent(fit(action)), fit(title), fit(ready ? 'Build  ·  Fix  ·  Understand' : message)]
  return [...Array<string>(Math.max(0, Math.floor((height - rows.length) / 2))).fill(''),
    ...rows.slice(0, height).map(line => ' '.repeat(inset) + line)]
}

/** A successful connection check never sends a previously blocked draft. */
export function guideHint(ready: boolean, unsent: boolean, repair = false): string {
  const action = ready ? 'Enter at end to send' : repair ? 'F2  Repair provider key' : 'F2  Connection options'
  return (unsent ? 'Not sent  ·  ' : ready ? 'F2  Account and model  ·  ' : '') + action
}
