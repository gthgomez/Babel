import { AsyncLocalStorage } from 'node:async_hooks';
import { traceSubmission } from '../../utils/turnDiagnostics.js';
import type * as readline from 'node:readline/promises';

import { dim, muted } from '../../ui/theme.js';
import { saveHistory } from '../../services/history.js';
import { InputCoordinator } from '../../ui/inputCoordinator.js';
import { DEFAULT_COMPOSER_QUEUE_MAX, dequeueComposerMessage, enqueueComposerMessage } from '../../ui/composerQueue.js';
import {
  handleInteractiveInterrupt,
  registerInterruptHost,
  unregisterInterruptHost,
} from '../../ui/interruptHost.js';
import { OutputBuffer } from '../../ui/outputBuffer.js';
import { openEditor } from '../openEditor.js';
import { handleCancelTurn } from '../commands/review.js';
import { handleCommand } from '../commands.js';
import { beginShellOutputCapture } from '../../ui/shell/shellOutputCapture.js';
import {
  capturesShellCommandOutput,
  publishShellCommandOutput,
} from '../../ui/shell/shellCommandOutput.js';
import type { ReplContext } from '../context.js';
import { printIdleHeader, renderTurnStatusBar } from './replSessionUi.js';

interface ReadlineWithHistory extends readline.Interface {
  history: string[];
}

export interface ReplLoopDeps {
  executeTask: (input: string) => Promise<void>;
}

function hasUnclosedBraces(line: string): boolean {
  let depth = 0;
  for (const ch of line) {
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    if (ch === '}' || ch === ')' || ch === ']') depth--;
  }
  return depth > 0;
}

/** Run a task, then drain Tab-queued follow-ups (C2). */
export async function executeTaskAndDrainQueue(
  ctx: ReplContext,
  deps: ReplLoopDeps,
  input: string,
  submittedAt = performance.now(),
): Promise<void> {
  // Ordinary Chat/Plan/Deep work stays hosted in the root shell. Exclusive
  // terminal ownership is reserved for intentional foreign surfaces such as
  // the pager or external editor; wrapping the whole task would hide the
  // very activity the shell is responsible for presenting.
  await traceSubmission(submittedAt, 'line', () => deps.executeTask(input));
  await drainQueuedTasks(ctx, deps);
}

export async function drainQueuedTasks(ctx: ReplContext, deps: ReplLoopDeps): Promise<void> {
  while (!ctx.isRunning && !ctx.preparingRun) {
    const next = dequeueComposerMessage();
    if (!next) break;
    await traceSubmission(performance.now(), 'dequeued', () => deps.executeTask(next));
  }
}

async function finishReplTurn(
  ctx: ReplContext,
  coordinator: InputCoordinator,
  release: (() => void) | null,
): Promise<(() => void) | null> {
  if (!ctx.isRunning && !ctx.preparingRun) {
    renderTurnStatusBar(ctx);
    const nextRelease = await coordinator.acquire('repl');
    ctx.rl.prompt();
    return nextRelease;
  }
  // Agent still running — keep composer active for Tab-to-queue (C2).
  ctx.rl.prompt();
  return release;
}

function getAdapterDraft(ctx: ReplContext): string {
  const adapter = ctx.rl as unknown as {
    getInputText?: () => string;
    setInputText?: (text: string) => void;
  };
  return adapter.getInputText?.() ?? '';
}

function setAdapterDraft(ctx: ReplContext, text: string): void {
  const adapter = ctx.rl as unknown as {
    setInputText?: (text: string) => void;
  };
  adapter.setInputText?.(text);
}

export async function runReplLoop(ctx: ReplContext, deps: ReplLoopDeps): Promise<void> {
  if (!ctx.shellHost) printIdleHeader(ctx);
  const coordinator = InputCoordinator.getInstance();
  let release: (() => void) | null = await coordinator.acquire('repl');

  registerInterruptHost(
    {
      cancelTurn: () => {
        if (ctx.cancelActiveRun) ctx.cancelActiveRun();
        else ctx.chatEngine?.abortTurn();
      },
      clearComposer: () => {
        setAdapterDraft(ctx, '');
        ctx.rl.setPrompt(ctx.connectionReadiness?.prompt ?? 'Input › ');
      },
      cancelPaste: () => {
        ctx.inPaste = false;
        ctx.pasteBuffer = [];
        ctx.rl.setPrompt(ctx.connectionReadiness?.prompt ?? 'Input › ');
        OutputBuffer.getInstance().write(muted('\n  Paste cancelled.\n'));
      },
      declineOverlay: () => {
        /* overlay components close themselves; restore draft if any */
      },
      restorePrompt: () => {
        try {
          ctx.rl.prompt();
        } catch {
          /* ignore */
        }
      },
      hintExit: (message) => {
        OutputBuffer.getInstance().write(muted(`\n  ${message}\n`));
      },
      requestExit: () => {
        unregisterInterruptHost();
        ctx.exit();
      },
    },
    () => ({
      composerEmpty: getAdapterDraft(ctx).trim() === '',
      inPaste: ctx.inPaste,
      overlayActive: false,
    }),
  );

  const consumeRelease = (): void => {
    const token = release;
    release = null;
    if (!token) return;
    try {
      token();
    } catch {
      /* already released by an overlapping line event */
    }
  };

  // Readline emits every buffered line, so a fast second line can arrive
  // before the first task has set `isRunning`. Track the admission window so
  // that line is queued instead of being silently dropped (UX-08/UX-11).
  let lineInFlight = false;

  const onLine = async (line: string): Promise<void> => {
    const submittedAt = performance.now();
    consumeRelease();
    ctx.currentStageIdx = 0;
    const input = line.trim();

    if (!ctx.inPaste && startsPaste(line)) {
      ctx.inPaste = true;
      ctx.pasteBuffer = line.startsWith('```') ? [] : [line];
      ctx.rl.setPrompt(dim(`(paste: ${ctx.pasteBuffer.length} lines, Ctrl+C to cancel) ... `));
      ctx.rl.prompt();
      return;
    }

    if (ctx.inPaste) {
      if (line.trim() === '```') {
        ctx.inPaste = false;
        ctx.rl.setPrompt(ctx.connectionReadiness?.prompt ?? 'Input › ');
        const fullInput = ctx.pasteBuffer.join('\n');
        ctx.pasteBuffer = [];
        if (!fullInput.trim()) {
          release = await coordinator.acquire('repl');
          ctx.rl.prompt();
          return;
        }
        saveHistory((ctx.rl as ReadlineWithHistory).history);
        lineInFlight = true;
        try {
          await executeTaskAndDrainQueue(ctx, deps, fullInput);
        } finally {
          lineInFlight = false;
        }
        release = await finishReplTurn(ctx, coordinator, release);
        return;
      }
      ctx.pasteBuffer.push(line);
      ctx.rl.setPrompt(dim(`(paste: ${ctx.pasteBuffer.length} lines, Ctrl+C to cancel) ... `));
      ctx.rl.prompt();
      return;
    }

    if (input === '.editor') {
      const runEditor = () => openEditor({ rl: ctx.rl });
      const edited = ctx.withExclusiveTerminal
        ? await ctx.withExclusiveTerminal('external-editor', runEditor)
        : await runEditor();
      if (edited) {
        saveHistory((ctx.rl as ReadlineWithHistory).history);
        lineInFlight = true;
        try {
          await executeTaskAndDrainQueue(ctx, deps, edited.trim());
        } finally {
          lineInFlight = false;
        }
        release = await finishReplTurn(ctx, coordinator, release);
      } else {
        release = await coordinator.acquire('repl');
        ctx.rl.prompt();
      }
      return;
    }

    if (!input) {
      release = await coordinator.acquire('repl');
      ctx.rl.prompt();
      return;
    }

    // Agent busy: queue follow-up instead of parallel execution (C2).
    if ((lineInFlight || ctx.isRunning || ctx.preparingRun) && !input.startsWith('/')) {
      if (!enqueueComposerMessage(line)) {
        setAdapterDraft(ctx, line);
        OutputBuffer.getInstance().write(muted('\n  Follow-up queue is full.\n'));
      }
      ctx.rl.prompt();
      return;
    }

    saveHistory((ctx.rl as ReadlineWithHistory).history);

    if (input.startsWith('/')) {
      if (ctx.shellHost) {
        const [name, subcommand] = input.slice(1).split(/\s+/);
        const command = name?.toLowerCase() ?? '';
        if (capturesShellCommandOutput(command, subcommand)) {
          // Print-only commands write with console.log at the composer's
          // cursor position, which overwrote the fixed shell frame (UX-11).
          // Capture that text and show it in the conversation pane instead.
          ctx.shellHost.holdRepaint();
          const capture = beginShellOutputCapture();
          try {
            await handleCommand(ctx, input);
          } finally {
            publishShellCommandOutput(ctx.shellRuntime, ctx.shellHost, capture.stop());
          }
        } else {
          await handleCommand(ctx, input);
          // A command such as /exit may tear the hosted shell down while it runs.
          // Setup and masked key entry already return through the terminal
          // lease. Let the asynchronous readiness result repaint immediately.
          if (!(command === 'setup' || command === 'palette' || (command === 'provider' && subcommand === 'key'))) ctx.shellHost?.holdRepaint();
        }
      } else if (ctx.withExclusiveTerminal) {
        await ctx.withExclusiveTerminal('command', () => handleCommand(ctx, input));
      } else {
        await handleCommand(ctx, input);
      }
      await drainQueuedTasks(ctx, deps);
      release = await finishReplTurn(ctx, coordinator, release);
    } else {
      lineInFlight = true;
      try {
        await executeTaskAndDrainQueue(ctx, deps, line, submittedAt);
      } finally {
        lineInFlight = false;
      }
      release = await finishReplTurn(ctx, coordinator, release);
    }
  };

  const listener = process.stdin.isTTY ? onLine : orderedPipeInput(onLine, {
    active: () => ctx.isRunning || ctx.preparingRun === true,
    cancel: () => handleCancelTurn(ctx),
    overflow: () => {
      console.error('Piped input queue full. Remaining input was refused.');
      process.exitCode = 1;
      ctx.rl.close();
    },
  });
  // stdin can emit from outside the CLI invocation. Keep the registering
  // session's context, never the emitter's. Each task still checks current
  // workspace trust and its own permissions at dispatch.
  ctx.rl.on('line', AsyncLocalStorage.bind(listener));

  ctx.rl.on('SIGINT', () => {
    handleInteractiveInterrupt({
      composerEmpty: getAdapterDraft(ctx).trim() === '',
      inPaste: ctx.inPaste,
    });
  });

  // Install input listeners before advertising an interactive prompt. This
  // prevents commands written immediately after startup from being lost in
  // the gap between prompt output and readline listener registration.
  ctx.rl.prompt();
}

/**
 * Readline delivers a whole pipe chunk synchronously. Keep mode changes, tasks
 * and exit ordered even when a command needs to load its implementation.
 * Count a multiline paste once and never interpret its text as cancellation.
 */
export function orderedPipeInput(
  consume: (line: string) => Promise<void>,
  controls: { active(): boolean; cancel(): void; overflow(): void },
): (line: string) => Promise<void> {
  let tail: Promise<void> | undefined;
  let pending = 0;
  let paste = false;
  let refused = false;
  return async line => {
    if (refused) return;
    if (!paste && /^\s*\/cancel\s*$/i.test(line) && controls.active()) {
      controls.cancel();
      return;
    }
    if (!paste && pending >= DEFAULT_COMPOSER_QUEUE_MAX + 1) {
      refused = true;
      controls.overflow();
      return;
    }
    if (!paste) pending++;
    paste = paste ? line.trim() !== '```' : startsPaste(line);
    const complete = !paste;
    const next = tail ? tail.then(() => consume(line)) : consume(line);
    tail = next;
    await next;
    if (complete) pending--;
    if (tail === next) tail = undefined;
  };
}

function startsPaste(line: string): boolean {
  return line.startsWith('```') || hasUnclosedBraces(line.trim());
}
