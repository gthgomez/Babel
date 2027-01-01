import { FrameScheduler } from '../frameScheduler.js'
import { OutputBuffer } from '../outputBuffer.js'
import { suspendActiveRendererForExclusiveSurface } from '../rendererFence.js'
import { DEC_2026_END } from '../terminalEscapeSequences.js'
import { createShellFrameRenderer, type ShellFrameRenderer } from './shellFrameRenderer.js'
import { acquireShellInputLease } from './shellInputRouter.js'
import type { ShellFrameInput, ShellOutputPort } from './shellTypes.js'

export interface ShellHostScheduler {
  register(id: string, callback: () => void): () => void
  request(id: string, interactive?: boolean): void
}

export interface ShellHostOptions {
  frameSource: () => ShellFrameInput
  frameRenderer?: ShellFrameRenderer
  output?: ShellOutputPort
  scheduler?: ShellHostScheduler
  componentId?: string
}

export interface ShellHost {
  readonly componentId: string
  readonly mounted: boolean
  readonly exclusiveDepth: number
  mount(): void
  invalidate(reason: string): void
  renderNow(): void
  /** Keep the next repaints from covering command output until the next key. */
  holdRepaint(): void
  /** Clear a repaint hold. Returns whether a hold was active. */
  releaseRepaintHold(): boolean
  withExclusiveTerminal<T>(reason: string, work: () => Promise<T>): Promise<T>
  dispose(): void
}

function defaultOutput(): ShellOutputPort {
  const output = OutputBuffer.getInstance()
  return {
    beginFrame: () => output.beginFrame(),
    endFrame: () => output.endFrame(),
    write: (text) => output.write(text),
    writeControl: (text) => output.writeControl(text),
    moveCursor: (row, col) => output.moveCursor(row, col),
    setCursorVisibility: (visible) => {
      if (visible) output.showCursor()
      else output.hideCursor()
    },
  }
}

function defaultScheduler(): ShellHostScheduler {
  const scheduler = FrameScheduler.getInstance()
  return {
    register: (id, callback) => scheduler.scheduleComponent(id, callback, { priority: 1, label: id }),
    request: (id, interactive) => scheduler.markComponentDirty(id, interactive),
  }
}

let nextHostId = 0
const resetPromptModes = `${DEC_2026_END}\x1b[r\x1b[0m\x1b[?25h`

/**
 * Create the single root-owned North Star presentation host.
 *
 * Rendering is fed by an immutable frame source. Filesystem, provider, Git
 * and runtime mutations stay outside this host; exclusive leases suspend only
 * presentation/input ownership and never pause the engine's task clock.
 */
export function createShellHost(options: ShellHostOptions): ShellHost {
  const componentId = options.componentId ?? `north-star-shell-${++nextHostId}`
  const scheduler = options.scheduler ?? defaultScheduler()
  const output = options.output ?? defaultOutput()
  const frameRenderer = options.frameRenderer ?? createShellFrameRenderer(output)
  let mounted = false
  let disposed = false
  let exclusiveDepth = 0
  let dirty = false
  let retryPending = false
  let repaintHeld = false
  let unregister: (() => void) | null = null

  const host: ShellHost = {
    componentId,
    get mounted() {
      return mounted
    },
    get exclusiveDepth() {
      return exclusiveDepth
    },
    mount() {
      if (mounted || disposed) return
      mounted = true
      unregister = scheduler.register(componentId, () => {
        if (!mounted || disposed || exclusiveDepth > 0 || repaintHeld || !dirty) return
        dirty = false
        const retry = retryPending
        retryPending = false
        try {
          host.renderNow()
        } catch (error) {
          // A quiet composer no longer repaints on each blink. Request one
          // fresh frame through the normal scheduler, then wait for input.
          if (!retry && !dirty) {
            retryPending = true
            host.invalidate('render-retry')
          }
          throw error
        }
      })
      host.invalidate('mount')
    },
    holdRepaint() {
      repaintHeld = true
      dirty = false
    },
    releaseRepaintHold() {
      const held = repaintHeld
      repaintHeld = false
      return held
    },
    invalidate(reason) {
      if (repaintHeld) return
      if (!mounted || disposed || exclusiveDepth > 0) return
      if (reason !== 'render-retry') retryPending = false
      const interactive = reason === 'prompt-render'
      if (dirty && !interactive) return
      dirty = true
      scheduler.request(componentId, interactive)
    },
    renderNow() {
      if (!mounted || disposed || exclusiveDepth > 0) return
      try {
        frameRenderer.render(options.frameSource())
      } catch {
        // A failed write/source must not commit a stale frame. The renderer
        // itself only commits after endFrame succeeds; invalidate the cache
        // so the next valid frame is complete.
        frameRenderer.invalidate('render-failure')
        throw new Error('North Star shell frame render failed')
      }
    },
    async withExclusiveTerminal<T>(reason: string, work: () => Promise<T>): Promise<T> {
      if (disposed) throw new Error('North Star shell host is disposed')
      const setupPrompt = mounted && exclusiveDepth === 0 && reason === 'provider-setup'
      const control = output.writeControl ?? output.write
      exclusiveDepth += 1
      const releaseInputLease = acquireShellInputLease()
      let releaseRendererFence: (() => void) | undefined
      try {
        releaseRendererFence = suspendActiveRendererForExclusiveSurface()
        // A foreground image placement must not cover a picker or approval.
        if (exclusiveDepth === 1) frameRenderer.invalidate('exclusive-start')
        // Setup uses a line-oriented prompt on stderr. Start it on a clean
        // viewport with a visible cursor, leaving existing scrollback intact.
        if (setupPrompt) control(`${resetPromptModes}\x1b[2J\x1b[H`)
        return await work()
      } finally {
        try {
          exclusiveDepth -= 1
          if (exclusiveDepth === 0 && mounted && !disposed) {
            frameRenderer.invalidate('exclusive-return')
            if (setupPrompt) {
              // The result belongs to the conversation. Repaint at the current
              // size without scrolling an entire viewport into terminal history.
              dirty = false
              try {
                const frame = options.frameSource()
                control(resetPromptModes)
                frameRenderer.render(frame)
              } catch {
                // Retry through the normal paint path. A transient render
                // failure must preserve the setup result or its original error.
                frameRenderer.invalidate('exclusive-return-render-failure')
                host.invalidate('exclusive-return-render-failure')
              }
            } else {
              dirty = true
              scheduler.request(componentId)
            }
          }
        } finally {
          try {
            releaseRendererFence?.()
          } finally {
            releaseInputLease()
          }
        }
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      mounted = false
      unregister?.()
      unregister = null
      dirty = false
      frameRenderer.invalidate('dispose')
    },
  }

  return host
}
