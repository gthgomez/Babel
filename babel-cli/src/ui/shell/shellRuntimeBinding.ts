import type { ChatEvent } from '../../agent/chatEngine.js';
import type { InteractiveTurn } from '../../interactive/types.js';
import {
  createAssistantMessageCell,
  createPlainCell,
  createUserMessageCell,
} from '../historyCells/cells.js';
import { stripAnsi, success, error, muted } from '../theme.js'
import { sanitizeUntrustedTerminalBlock } from '../sanitize.js'
import { truncateDisplay } from '../textLayout.js'
import { redactSecrets } from '../../utils/redaction.js'
import { HistoryTranscript } from '../historyCells/transcript.js';
import { HistoryCellViewport } from '../historyCells/viewport.js';
import type { HistoryCellRecord } from '../historyCells/types.js';
import { ShellConversationStore } from './shellConversationStore.js';

export type ShellActivity = 'idle' | 'preparing' | 'running' | 'cancelling';

export interface ShellRuntimeSnapshot {
  readonly activity: ShellActivity;
  readonly lastOutcome: string | null;
  readonly threadId: string | undefined;
  readonly turnId: number | undefined;
  readonly epoch: number;
}

function stableCellId(turnId: number, role: 'user' | 'assistant'): string {
  return `interactive-turn:${turnId}:${role}`;
}

/**
 * Keep the outcome card readable in a short conversation pane.
 *
 * At 44x16 the pane is about nine rows. The full card (coverage, cost and
 * next-action lines) wraps to fill all of them and hides the answer it
 * describes. Short panes get a single truncated headline; medium panes keep a
 * few lines; tall panes keep the complete card.
 *
 * @param text - ANSI-stripped card text.
 * @param viewportHeight - Rows last requested by the frame (0 before first paint).
 * @param maxWidth - Usable conversation width in columns.
 * @returns The card text to render.
 */
export function compactOutcomeNote(text: string, viewportHeight: number, maxWidth = 80): string {
  if (viewportHeight <= 0 || viewportHeight >= 14) return text;
  const lines = text.split('\n');
  const width = Math.max(8, maxWidth - 2);
  const truncate = (line: string): string =>
    line.length <= width ? line : `${line.slice(0, Math.max(0, width - 1))}…`;
  const maxLines = Math.max(2, Math.min(3, viewportHeight - 5));
  if (lines.length <= maxLines && lines.every((line) => line.length <= width)) return text;
  const kept = lines.slice(0, Math.max(1, maxLines - 1)).map(truncate);
  return [...kept, '…'].join('\n');
}

/**
 * Presentation-only bridge from canonical Chat events to the existing
 * history-cell/store/viewport stack. It owns no persistence or authorization
 * decisions; durable records are only supplied to ShellConversationStore
 * after their owning runtime has accepted them.
 */
export class ShellRuntimeBinding {
  readonly store: ShellConversationStore;
  readonly viewport: HistoryCellViewport;

  private readonly transcript = new HistoryTranscript();
  private currentTurnId: number | undefined;
  private currentTurnEpoch: number | undefined;
  private currentUserRecord: HistoryCellRecord | undefined;
  private readonly toolIds = new Map<string, number>();
  private readonly toolIdQueue: number[] = [];
  /** Monotonic per-turn tool ids. Queue position is not an id source. */
  private nextToolId = 1;
  /** Non-tool activity (subagents, file changes) reuses the tool-cell surface. */
  private readonly activityIds = new Map<string, number>();
  private nextActivityId = 1_000_000;
  private nextNoteId = 1;
  private activity: ShellActivity = 'idle';
  // A live excerpt only. Do not serialize patch text into session records.
  private patchExcerpt: string[] = []
  private lastOutcome: string | null = null;
  private readonly onChange: (() => void) | undefined;

  constructor(options: { threadId?: string; width?: number; onChange?: () => void } = {}) {
    this.store = new ShellConversationStore(
      options.threadId !== undefined ? { threadId: options.threadId } : {},
    );
    this.viewport = new HistoryCellViewport(options.width ?? 80);
    this.viewport.setRenderMode('shell');
    this.onChange = options.onChange;
  }

  hydrateTurns(turns: readonly InteractiveTurn[], threadId?: string): void {
    const records: HistoryCellRecord[] = [];
    for (const turn of turns) {
      if (turn.role === 'user') {
        const message = turn.input ?? turn.resolved_task ?? '';
        if (message) {
          records.push(
            createUserMessageCell(message, {
              cell_id: stableCellId(turn.turn_id, 'user'),
              turn_id: turn.turn_id,
              ...(threadId !== undefined ? { thread_id: threadId } : {}),
            }).toRecord(),
          );
        }
      } else if (turn.answer) {
        records.push(
          createAssistantMessageCell(turn.answer, {
            cell_id: stableCellId(turn.turn_id, 'assistant'),
            turn_id: turn.turn_id,
            ...(threadId !== undefined ? { thread_id: threadId } : {}),
          }).toRecord(),
        );
      }
    }
    this.currentTurnId = undefined;
    this.currentTurnEpoch = undefined;
    this.currentUserRecord = undefined;
    this.toolIds.clear();
    this.toolIdQueue.length = 0;
    this.nextToolId = 1;
    this.activityIds.clear();
    this.patchExcerpt = []
    this.lastOutcome = null
    this.activity = 'idle'
    this.store.startSession(threadId, records);
    this.syncViewport();
  }

  beginTurn(turnId: number, input: string, threadId?: string): void {
    if (this.currentTurnId !== undefined) {
      this.transcript.finishTurn();
    }
    if (threadId !== undefined && threadId !== this.store.threadId) {
      this.store.startSession(threadId, this.store.getRecords());
    }
    const epoch = this.store.epoch;
    if (!this.store.beginTurn(turnId, epoch)) return;
    this.transcript.beginTurn({ turn_id: turnId, ...(threadId ? { thread_id: threadId } : {}) });
    this.currentTurnId = turnId;
    this.currentTurnEpoch = epoch;
    this.currentUserRecord = createUserMessageCell(input, {
      cell_id: stableCellId(turnId, 'user'),
      turn_id: turnId,
      ...(threadId !== undefined ? { thread_id: threadId } : {}),
    }).toRecord();
    this.store.observePersistedUserRecord(this.currentUserRecord, epoch);
    this.activity = 'preparing';
    this.lastOutcome = null;
    this.toolIds.clear();
    this.toolIdQueue.length = 0;
    this.nextToolId = 1;
    this.activityIds.clear();
    this.patchExcerpt = []
    this.syncViewport();
  }

  observeInteractiveTurn(
    turn: InteractiveTurn,
    outcome?: string,
    sourceEpoch = this.store.epoch,
  ): void {
    if (turn.role === 'user') {
      this.beginTurn(turn.turn_id, turn.input ?? turn.resolved_task ?? '');
      return;
    }

    if (this.currentTurnId !== undefined) {
      if (sourceEpoch !== this.currentTurnEpoch || this.currentTurnEpoch !== this.store.epoch) return;
      if (turn.turn_id !== this.currentTurnId) return;
      if (this.transcript.getAnswerText().length === 0 && turn.answer) {
        this.transcript.onAnswerChunk(turn.answer);
      }
      this.transcript.finishTurn();
      this.settleTurn(outcome, sourceEpoch);
    } else if (turn.answer) {
      // An assistant record without a matching active shell turn has no safe
      // epoch provenance. Hydration and the active-turn path already cover
      // legitimate records; ignoring this path prevents stale late events
      // from crossing a session boundary.
      return;
    }
    this.activity = 'idle';
    this.syncViewport();
  }

  onChatEvent(event: ChatEvent, sourceEpoch = this.store.epoch): void {
    if (this.currentTurnId === undefined) return;
    if (sourceEpoch !== this.currentTurnEpoch) return;
    if (this.store.epoch !== this.currentTurnEpoch || this.store.turnId !== this.currentTurnId) {
      this.clearActiveTurn();
      return;
    }
    const epoch = this.store.epoch;
    switch (event.type) {
      case 'thinking':
        this.activity = 'running';
        break;
      case 'answer_chunk':
        this.activity = 'running';
        this.transcript.onAnswerChunk(event.text);
        break;
      case 'thought':
      case 'context_compacted':
        this.activity = 'running';
        // Progress already owns the activity row. Never persist per-chunk counters.
        if (event.type === 'thought' && /^Thinking… \(\d+ chars\)$/.test(event.text.trim())) break;
        this.transcript.onThought(event.type === 'thought' ? event.text : event.message);
        break;
      case 'tool_start': {
        this.activity = 'running';
        const numericId = this.nextToolId++;
        if (event.toolCallId) this.toolIds.set(event.toolCallId, numericId);
        this.toolIdQueue.push(numericId);
        this.transcript.beginToolCall(numericId, event.tool, event.target);
        break;
      }
      case 'tool_complete':
      case 'tool_failed': {
        const numericId = event.toolCallId
          ? this.toolIds.get(event.toolCallId)
          : this.toolIdQueue.shift();
        if (numericId !== undefined) {
          this.transcript.completeToolCall(
            numericId,
            event.detail ?? event.error,
            event.type === 'tool_failed',
          );
          const queuedIndex = this.toolIdQueue.indexOf(numericId);
          if (queuedIndex >= 0) this.toolIdQueue.splice(queuedIndex, 1);
          if (event.toolCallId) this.toolIds.delete(event.toolCallId);
        }
        this.activity = 'running';
        break;
      }
      case 'sub_agent_start': {
        this.activity = 'running';
        const activeId = this.nextActivityId++;
        this.activityIds.set(event.id, activeId);
        this.transcript.beginToolCall(activeId, 'sub_agent', event.label);
        break;
      }
      case 'sub_agent_complete': {
        this.activity = 'running';
        const activeId = this.activityIds.get(event.id);
        if (activeId !== undefined) {
          this.transcript.completeToolCall(activeId, event.summary);
          this.activityIds.delete(event.id);
        }
        break;
      }
      case 'sub_agent_failed': {
        this.activity = 'running';
        const activeId = this.activityIds.get(event.id);
        if (activeId !== undefined) {
          this.transcript.completeToolCall(activeId, event.error, true);
          this.activityIds.delete(event.id);
        }
        break;
      }
      case 'file_changed': {
        this.activity = 'running';
        this.patchExcerpt = []
        if (event.content && !/(?:^|[\\/])(?:\.env|credentials|secrets?|id_rsa)|\.(?:key|pem)$/i.test(event.path)) {
          const patch = sanitizeUntrustedTerminalBlock(event.content.slice(0, 8192))
          if (/^(?:@@|diff --git |\*\*\* Begin Patch|--- )/m.test(patch)) {
            this.patchExcerpt = redactSecrets(patch).split('\n')
              .filter(line => /^[+-]/.test(line) && !/^(?:---|\+\+\+)/.test(line))
              .slice(0, 4)
          }
        }
        const changedId = this.nextActivityId++;
        this.transcript.beginToolCall(changedId, 'file_changed', event.path);
        this.transcript.completeToolCall(changedId, `+${event.additions} -${event.deletions}`);
        break;
      }
      case 'progress_recovery':
        this.activity = 'running';
        this.transcript.onThought(event.message ?? `Recovery: ${event.source}`);
        break;
      case 'cancelled':
        this.activity = 'cancelling';
        this.lastOutcome = event.outcome ?? 'CANCELLED';
        break;
      case 'done':
        // The settled answer can correct provisional output or add the
        // completion limits established by the runtime.
        if (typeof event.answer === 'string' && event.answer.trim()) {
          const provisional = this.transcript.getAnswerText().trim();
          if (!provisional) this.transcript.onAnswerChunk(event.answer);
          else if (event.answer.trim() !== provisional) {
            this.transcript.replaceAnswer(event.answer);
          }
        }
        this.activity = 'idle';
        this.lastOutcome = event.outcome ?? event.status ?? 'completed';
        break;
      case 'failed':
        this.activity = 'idle';
        this.lastOutcome = event.outcome ?? event.status ?? 'failed';
        break;
      default:
        break;
    }
    this.store.replaceCurrentTurn(
      [...(this.currentUserRecord ? [this.currentUserRecord] : []), ...this.transcript.getAllRecords()],
      epoch,
    );
    this.syncViewport();
  }

  /**
   * Append an outcome note (completion status, diff summary, cancellation
   * reason) to the active turn instead of writing it directly to stdout.
   * Direct writes scroll the terminal behind the shell's frame cache and
   * produce a partial, duplicated repaint.
   */
  appendNote(text: string): void {
    const cleaned = stripAnsi(text).trim();
    if (!cleaned || this.currentTurnId === undefined) return;
    if (this.store.epoch !== this.currentTurnEpoch || this.store.turnId !== this.currentTurnId) {
      this.clearActiveTurn();
      return;
    }
    const epoch = this.store.epoch;
    const noteRows = compactOutcomeNote(cleaned, this.viewport.renderHeight, this.viewport.terminalWidth).split('\n');
    this.transcript.appendCommitted(createPlainCell(noteRows, {
      cell_id: `interactive-note:${this.currentTurnId}:${this.nextNoteId++}`,
      turn_id: this.currentTurnId,
      ...(this.store.threadId !== undefined ? { thread_id: this.store.threadId } : {}),
    }));
    this.store.replaceCurrentTurn(
      [...(this.currentUserRecord ? [this.currentUserRecord] : []), ...this.transcript.getAllRecords()],
      epoch,
    );
    this.syncViewport();
  }

  /**
   * Append command output as a settled notice cell.
   *
   * Slash commands print outside the shell's frame; routing their captured
   * output here keeps it visible in the conversation pane and lets the next
   * repaint draw a complete frame instead of a partially overwritten one.
   */
  appendNotice(text: string): void {
    const cleaned = stripAnsi(text).replace(/\r/g, '').trim();
    if (!cleaned) return;
    if (this.currentTurnId !== undefined) {
      this.appendNote(cleaned);
      return;
    }
    const epoch = this.store.epoch;
    const record = createPlainCell(cleaned.split('\n'), {
      cell_id: `interactive-notice:${this.nextNoteId++}`,
      ...(this.store.threadId !== undefined ? { thread_id: this.store.threadId } : {}),
    }).toRecord();
    if (!this.store.appendCommittedRecord(record, epoch)) return;
    this.syncViewport();
  }

  setWidth(width: number): void {
    this.viewport.setWidth(width);
    this.syncViewport();
  }

  getVisibleRows(width: number, height: number): string[] {
    // Store mutations already sync the cells. Reflow for this paint without
    // emitting an onChange event that would schedule the next paint.
    this.viewport.setWidth(width);
    const rows = this.viewport.getVisibleRows(height)
    if (this.activity !== 'running' || this.viewport.scrollOffsetRows || height < 12 || !this.patchExcerpt.length) return rows
    const excerpt = this.patchExcerpt.map(line => {
      const tint = line.startsWith('+') ? success : error
      return tint(truncateDisplay('    ' + line, width))
    })
    return [...rows, muted(truncateDisplay('  Latest patch excerpt  ·  /diff for workspace', width)), ...excerpt].slice(-height)
  }

  /** Live event counts exclude settled calls and never estimate remaining work. */
  activeWork(): string {
    return [
      this.activityIds.size ? `Agents: ${this.activityIds.size}` : '',
      this.toolIdQueue.length ? `Tools: ${this.toolIdQueue.length}` : '',
    ].filter(Boolean).join('  ·  ')
  }

  getSnapshot(): ShellRuntimeSnapshot {
    return {
      activity: this.activity,
      lastOutcome: this.lastOutcome,
      threadId: this.store.threadId,
      turnId: this.store.turnId,
      epoch: this.store.epoch,
    };
  }

  /** Settle the active presentation turn and clear its transient identity. */
  settleTurn(outcome?: string, sourceEpoch = this.store.epoch): void {
    if (this.currentTurnId === undefined) return;
    if (sourceEpoch !== this.currentTurnEpoch) return;
    if (this.store.epoch !== this.currentTurnEpoch || this.store.turnId !== this.currentTurnId) {
      // A session epoch change invalidates the old live segment. Do not let a
      // late completion settle records into the replacement session.
      this.clearActiveTurn();
      return;
    }
    this.transcript.finishTurn();
    const settled = this.store.settleTurn(this.transcript.getAllRecords(), this.store.epoch);
    if (!settled) return;
    this.currentTurnId = undefined;
    this.currentTurnEpoch = undefined;
    this.currentUserRecord = undefined;
    this.toolIds.clear();
    this.toolIdQueue.length = 0;
    this.activityIds.clear();
    this.patchExcerpt = []
    this.activity = 'idle';
    this.lastOutcome = outcome ?? this.lastOutcome ?? 'completed';
    this.syncViewport();
  }

  private clearActiveTurn(): void {
    this.currentTurnId = undefined;
    this.currentTurnEpoch = undefined;
    this.currentUserRecord = undefined;
    this.toolIds.clear();
    this.toolIdQueue.length = 0;
    this.activityIds.clear();
    this.patchExcerpt = []
    this.activity = 'idle';
  }

  private syncViewport(): void {
    this.viewport.setCells(this.store.getCells());
    this.onChange?.();
  }
}
