import { probeTerminalCapabilities } from '../terminalProbe.js'
import { mark } from './mascotData.js'

export type MascotProtocol = 'kitty' | 'iterm'

/** Use only direct terminals with known image support. Always allow a text override. */
export function mascotProtocol(env = process.env): MascotProtocol | undefined {
  if (!process.stdout.isTTY || env['BABEL_TUI_IMAGES'] === '0' || env['NO_COLOR'] !== undefined
    || env['TMUX'] || env['STY'] || /^(screen|tmux)/.test(env['TERM'] ?? '')) return undefined
  const caps = probeTerminalCapabilities()
  return caps.kittyGraphics ? 'kitty' : caps.iterm2Graphics ? 'iterm' : undefined
}

// Only the built-in asset goes through the graphics channel. Transcript bytes
// always travel through the normal sanitized cell renderer.
const id = process.pid
const chunks = mark.match(/.{1,4096}/g) ?? []

/** Draw the packaged mark within the reserved launch cells, without a terminal reply. */
export function displayMark(protocol: MascotProtocol): string {
  if (protocol === 'iterm') return '\x1b]1337;File=inline=1;width=18;height=7;preserveAspectRatio=1:' + mark + '\x07'
  return chunks.map((chunk, i) => {
    const start = i ? '' : 'a=T,f=100,t=d,i=' + id + ',c=18,r=7,C=1,'
    return '\x1b_G' + start + 'q=2,m=' + Number(i < chunks.length - 1) + ';' + chunk + '\x1b\\'
  }).join('')
}

/** Remove only this process's placement. iTerm images are overwritten by cell repaint. */
export const clearKittyMark = '\x1b_Ga=d,d=I,i=' + id + ',q=2;\x1b\\'
