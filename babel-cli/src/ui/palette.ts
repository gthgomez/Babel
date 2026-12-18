/**
 * Full-screen command palette overlay for Babel TUI.
 *
 * Triggered by `/palette` or Ctrl+P. Shows a searchable, categorized list of
 * all interactive commands from INTERACTIVE_COMMAND_GROUPS. The user filters
 * by typing, navigates with arrow keys, and presses Enter to inject the
 * selected command into the readline input.
 *
 * Extends Component for lifecycle (mount/unmount), dirty tracking, and
 * focus management. Routes all output through OutputBuffer for DEC 2026
 * synchronized update support.
 *
 * Architecture follows the PagerOverlay pattern: alternate-screen buffer,
 * raw-mode stdin, parsed key events, OutputBuffer-positioned rendering.
 *
 * @module palette
 */

import process from 'node:process';
import { terminalCapsCompat } from './terminalProbe.js'
import { isA11yMode } from './a11y.js'
import { Component } from './component.js';
import { INTERACTIVE_COMMAND_GROUPS } from '../interactive/types.js';
import { installKeyHandler, type KeyEvent } from './keyInput.js';
import { padRight, truncate, headerBg, bgPanel } from './theme.js';
import { OutputBuffer } from './outputBuffer.js';
import type { ReplContext } from '../interactive/context.js';
import { fuzzyScore } from '../utils/fuzzy.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface PickerOptions {
  requireSelection?: boolean
  footer?: string
  compactGroup?: string
  prompt?: string
}

export interface CommandEntry {
  command: string;
  description: string;
  compactDescription?: string
  verb?: string
  shortcut?: string
  value?: string
  group: string;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const MIN_ROWS = 6;

// ─── Fuzzy Scoring ──────────────────────────────────────────────────────────

// Re-exported for backward compatibility — canonical source is ../utils/fuzzy.js
export { fuzzyScore } from '../utils/fuzzy.js';

// ─── CommandPalette ─────────────────────────────────────────────────────────

type Listen = (handler: (event: KeyEvent) => void) => () => void

export class CommandPalette extends Component {
  /**
   * Open the command palette overlay.
   * Returns when the user selects a command or dismisses (Esc / Ctrl+C).
   * Restores terminal state exactly on exit.
   */
  static async show(ctx: ReplContext, action?: CommandEntry, listen?: Listen): Promise<string | null> {
    const palette = new CommandPalette(ctx, undefined, action);
    await palette.run(listen);
    return palette.choice;
  }

  /** Reuse the palette's terminal ownership and search for a bounded set of choices. */
  static async choose(ctx: ReplContext | undefined, choices: CommandEntry[], options?: PickerOptions, listen?: Listen): Promise<string | null> {
    if (choices.length === 0) return null;
    const palette = new CommandPalette(ctx, choices, undefined, options);
    await palette.run(listen);
    return palette.choice;
  }

  private query = '';
  private selectedIdx = 0;
  private allCommands: CommandEntry[];
  private mouse = false
  private pressed: string | undefined
  private painted: string[] = []
  private flatFiltered: CommandEntry[] = [];
  private rowCount = 24;
  private colCount = 80;
  private cleanupFns: Array<() => void> = [];
  private wasRaw = false;
  private wasFlowing = false;
  private choice: string | null = null;

  /** Fulfilled when the user selects a command or dismisses the palette. */
  private resolve!: () => void;

  constructor(private ctx: ReplContext | undefined, private choices?: CommandEntry[], private action?: CommandEntry, private options: PickerOptions = {}) {
    super();
    // Build a flat command list from the grouped constant
    this.allCommands = choices ?? INTERACTIVE_COMMAND_GROUPS.flatMap((g) =>
      g.commands.map(([cmd, desc]) => ({
        command: cmd,
        description: desc,
        group: g.title,
      })),
    );
    if (action) this.allCommands.unshift(action);
    this.updateDimensions();
    this.filter();
  }

  /** Refresh terminal dimensions. Called on init and resize. */
  private updateDimensions(): void {
    this.rowCount = process.stdout.rows ?? 24;
    this.colCount = process.stdout.columns ?? 80;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  override onMount(): void {
    const stdin = process.stdin;
    this.wasRaw = stdin.isRaw ?? false;
    this.wasFlowing = stdin.readableFlowing === true;

    const buf = OutputBuffer.getInstance();
    buf.write('\x1b[?1049h\x1b[?25l');

    const caps = terminalCapsCompat()
    this.mouse = Boolean(stdin.isTTY && process.stdout.isTTY && !isA11yMode() && caps.sgrMouse &&
      (!caps.isTmux || caps.tmuxMouse) && process.env['TERM'] !== 'dumb')
    if (this.mouse) buf.write('\x1b[?1006h\x1b[?1000h')

    const onResize = (): void => {
      this.pressed = undefined
      this.painted = []
      this.updateDimensions();
      this.markDirty();
      this.renderToScreen();
    };
    process.stdout.on('resize', onResize);
    this.cleanupFns.push(() => process.stdout.off('resize', onResize));
  }

  override onUnmount(): void {
    for (const fn of this.cleanupFns) fn();
    this.cleanupFns = [];

    const buf = OutputBuffer.getInstance();
    if (this.mouse) buf.write('\x1b[?1000l\x1b[?1006l')
    buf.write('\x1b[?25h\x1b[?1049l');

    const stdin = process.stdin;
    if (stdin.isTTY) {
      try {
        if (stdin.isRaw !== this.wasRaw) {
          stdin.setRawMode(this.wasRaw);
        }
      } catch {
        /* ignore */
      }
    }
    if (!this.wasFlowing) stdin.pause();
  }

  // ── Component overrides ────────────────────────────────────────────────────

  override render(): string {
    return `[CommandPalette: query="${this.query}" ${this.flatFiltered.length} results]`;
  }

  override handleKey(_event: KeyEvent): boolean {
    return false; // handled via raw-mode Buffer listener
  }

  // ── Run loop ───────────────────────────────────────────────────────────────

  private async run(listen: Listen = handler => installKeyHandler(process.stdin, handler, undefined, () => this.mouse), input: NodeJS.ReadableStream = process.stdin): Promise<void> {

    this.mounted = true;
    try {
      this.onMount();
      await new Promise<void>((resolve, reject) => {
        let settled = false
        this.resolve = () => {
          settled = true
          resolve()
        }
        const closed = () => this.resolve()
        const failed = () => {
          settled = true
          reject(new Error('Terminal input closed unexpectedly.'))
        }
        input.on('end', closed).on('close', closed).on('error', failed)
        this.cleanupFns.push(() => {
          input.off('end', closed).off('close', closed).off('error', failed)
        })
        if (!input.readable) return closed()
        this.cleanupFns.push(listen(event => {
          if (settled) return
          try {
            this.handleKeyEvent(event)
          } catch (error) {
            settled = true
            reject(error)
          }
        }))
        this.renderToScreen();
      });
    } finally {
      this.mounted = false;
      this.onUnmount();
    }
  }

  // ── Filtering ────────────────────────────────────────────────────────────

  /**
   * Recompute the filtered command list based on the current query.
   *
   * - Empty query: show all commands in their original group order.
   * - Non-empty query: fuzzy-score each command (checks both the command
   *   string and the description), sort by score descending.
   */
  private filter(): void {
    if (!this.query.trim()) {
      if (this.options.requireSelection) this.selectedIdx = -1
      this.flatFiltered = [...this.allCommands];
      return;
    }

    if (this.choices) {
      const query = this.query.trim().toLowerCase()
      const numbered = this.choices.some(entry => entry.shortcut && /^#?\d+$/.test(entry.shortcut))
      if (numbered && /^#?\d+$/.test(query)) {
        this.flatFiltered = this.choices.filter(entry => entry.shortcut === query || entry.shortcut === '#' + query)
        return
      }
      const exact = this.choices.find(entry => entry.value === this.query.trim())
        ?? this.choices.find(entry => entry.shortcut === query || entry.value?.toLowerCase() === query || entry.command.toLowerCase() === query)
      if (exact) {
        this.flatFiltered = [exact]
        return
      }
    }
    const scored: Array<{ entry: CommandEntry; score: number }> = [];

    for (const entry of this.allCommands) {
      const cmdScore = fuzzyScore(this.query, entry.command);
      const descScore = fuzzyScore(this.query, entry.description);
      const combined = Math.max(cmdScore, descScore);
      if (combined > 0) {
        scored.push({ entry, score: combined });
      }
    }

    scored.sort((a, b) => b.score - a.score);

    this.flatFiltered = scored.map((s) => s.entry);
  }

  // ── Data Handling ────────────────────────────────────────────────────────

  private bounds() {
    const centered = this.choices && this.rowCount >= 16 && this.colCount >= 76
    const rows = centered ? Math.min(this.rowCount, Math.max(8, this.allCommands.length + 3)) : this.rowCount
    // Credential choices include the source and replacement options in the group heading.
    const cols = centered ? Math.min(this.colCount, 120) : this.colCount
    return { rows, cols, top: Math.floor((this.rowCount - rows) / 2), left: Math.floor((this.colCount - cols) / 2) }
  }

  private firstVisible(): number {
    const count = this.bounds().rows - 3
    return Math.max(0, Math.min(this.selectedIdx - Math.floor(count / 2), this.flatFiltered.length - count))
  }

  private handleMouse(sequence: string): void {
    const pressed = this.pressed
    this.pressed = undefined
    const match = /^\x1b\[<(0|64|65);(\d+);(\d+)([Mm])$/.exec(sequence)
    if (!this.mouse || !match) return
    const [, button, x, y, phase] = match
    const { rows, cols, top, left } = this.bounds()
    const row = Number(y) - top
    if (row < 3 || row >= rows || Number(x) <= left || Number(x) > left + cols) return
    if (button !== '0') {
      if (phase === 'M') this.handleKeyEvent({
        name: button === '64' ? 'up' : 'down', ctrl: false, meta: false, shift: false, sequence: '',
      })
      return
    }
    const index = this.firstVisible() + row - 3
    if (!this.flatFiltered[index]) return
    const point = x + ',' + y
    if (phase === 'M') this.pressed = point
    else if (pressed === point) {
      this.selectedIdx = index
      this.selectAndExit()
    }
  }

  private tooSmall(): boolean {
    return this.rowCount < MIN_ROWS || this.colCount < (this.choices ? 44 : 24)
  }

  private handleKeyEvent(event: KeyEvent): void {
    if (this.tooSmall() && event.name !== 'escape' && !(event.ctrl && event.name === 'c')) return
    if (event.name === 'mouse') return this.handleMouse(event.sequence)
    this.pressed = undefined
    const { name, ctrl, meta, sequence } = event;

    // Ctrl+C: cancel
    if (name === 'c' && ctrl) {
      this.resolve();
      return;
    }

    // Escape: cancel
    if (name === 'escape') {
      this.resolve();
      return;
    }

    // Enter: select the currently highlighted command
    if (name === 'enter') {
      if (this.choices?.some(entry => entry.shortcut) && /^\/(?:search(?: .*)?|back|cancel)$/.test(this.query)) {
        this.choice = this.query
        this.resolve()
        return
      }
      if (this.selectedIdx < 0) {
        this.choice = ''
        this.resolve()
        return
      }
      if (this.flatFiltered.length > 0) {
        this.selectAndExit();
      }
      return;
    }

    // Arrow navigation
    if (name === 'up' && !ctrl && !meta) {
      if (this.flatFiltered.length > 0) {
        this.selectedIdx = Math.max(0, this.selectedIdx - 1);
      }
      this.renderToScreen();
      return;
    }

    if (name === 'down' && !ctrl && !meta) {
      if (this.flatFiltered.length > 0) {
        this.selectedIdx = Math.min(this.flatFiltered.length - 1, this.selectedIdx + 1);
      }
      this.renderToScreen();
      return;
    }

    // Backspace: remove last character
    if (name === 'backspace') {
      if (this.query.length > 0) {
        this.query = Array.from(this.query).slice(0, -1).join('');
        this.selectedIdx = 0;
        this.filter();
      }
      this.renderToScreen();
      return;
    }

    // Ctrl+U: clear the entire query
    if (name === 'u' && ctrl) {
      if (this.query.length > 0) {
        this.query = '';
        this.selectedIdx = 0;
        this.filter();
        this.renderToScreen();
      }
      return;
    }

    // Printable characters
    if (name === 'paste' || (sequence && Array.from(sequence).length === 1 && sequence >= ' ' && !ctrl && !meta)) {
      this.query += sequence.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      this.selectedIdx = 0;
      this.filter();
      this.renderToScreen();
      return;
    }

    // Ignore all other keys (Ctrl combos besides C/U, mouse sequences, etc.)
  }

  // ── Selection & Execution ────────────────────────────────────────────────

  /**
   * Inject the currently selected command into the readline input and exit.
   *
   * Keep literal subcommands, stop before usage syntax, and append
   * a space so the user can type arguments. The terminal is restored by the
   * `finally` block in `run()` after the promise resolves.
   */
  private selectAndExit(): void {
    const selected = this.flatFiltered[this.selectedIdx];
    if (!selected) {
      this.resolve();
      return;
    }

    if (this.choices || selected === this.action) {
      this.choice = selected.value ?? selected.command;
      this.resolve();
      return;
    }

    const literal = []
    for (const token of selected.command.split(/\s+/)) {
      if (!/^[a-z0-9/-]+$/i.test(token)) break
      literal.push(token)
    }
    if (literal.length) this.ctx?.rl.write(literal.join(' ') + ' ')

    this.resolve();
  }

  // ── Rendering ────────────────────────────────────────────────────────────

  /** Paint only changed rows, in the same order used by Enter. */
  renderToScreen(): void {
    const { rows, cols, top, left } = this.bounds()

    const buf = OutputBuffer.getInstance();
    const useSync = OutputBuffer.supportsSyncUpdate();
    if (useSync) buf.beginFrame();
    try {
      const frame: string[] = []
      const fit = (text: string): string => padRight(truncate(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ''), cols), cols)
      if (this.tooSmall()) {
        this.painted = []
        if (rows > 0 && cols > 0) {
          buf.writeLine(1, 1, fit('Resize or Esc to cancel'))
          for (let i = 2; i <= rows; i++) buf.writeLine(i, 1, '')
        }
        return
      }
      const compact = cols < 96
      const prompt = this.options.prompt ?? (this.choices ? 'type to filter choices' : 'type to filter commands')
      frame.push(headerBg(fit('  › ' + (this.query || prompt) + '█')))

      const current = this.flatFiltered[this.selectedIdx]
      const first = current ?? this.flatFiltered[0]
      if (!first) {
        frame.push('  No matches')
      } else {
        const count = rows - 3
        const start = this.firstVisible()
        const group = compact ? this.options.compactGroup ?? first.group : first.group
        frame.push(fit('  ' + group + (current ? '  ' + (this.selectedIdx + 1) + '/' + this.flatFiltered.length : '')))
        for (const [offset, entry] of this.flatFiltered.slice(start, start + count).entries()) {
          const selected = start + offset === this.selectedIdx
          const prefix = entry.shortcut ? entry.shortcut + (entry.shortcut.startsWith('#') ? '. ' : '  ') : ''
          const detail = compact ? entry.compactDescription ?? entry.description : entry.description
          const label = fit((selected ? '  > ' : '    ') + prefix + entry.command + '  ' + detail)
          frame.push(selected ? bgPanel(label) : label)
        }
      }

      while (frame.length < rows - 1) frame.push('')
      const verb = this.choices ? current?.verb ?? 'select' : current === this.action ? 'repair' : 'edit'
      const hint = current ? ' Enter: ' + verb + '  ↑↓: navigate  ' : first ? ' ↑↓: select or type to search  ' : ' Backspace: refine  '
      const footer = cols < 52
        ? (current ? ' Enter: ' + verb : ' ↑↓: select') + '  Esc: cancel'
        : hint + 'Esc: cancel' + (!compact && this.options.footer ? '  ·  ' + this.options.footer : '')
      frame.push(headerBg(fit(footer)))
      if (left) frame.forEach((line, i) => { frame[i] = ' '.repeat(left) + line })
      frame.unshift(...Array<string>(top).fill(''))
      while (frame.length < this.rowCount) frame.push('')
      frame.forEach((line, i) => {
        if (line !== this.painted[i]) buf.writeLine(i + 1, 1, line)
      })
      this.painted = frame
    } finally {
      if (useSync) buf.endFrame();
    }
  }
}
