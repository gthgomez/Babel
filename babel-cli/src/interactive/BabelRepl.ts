import * as readline from 'node:readline/promises';
import * as rl from 'node:readline';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { InteractiveRunBusyError } from './context.js';

interface ReadlineWithHistory extends readline.Interface {
  history: string[];
}
import { dim } from '../ui/theme.js';
import { sanitizeUntrustedTerminalField } from '../ui/sanitize.js';
import { chooseProjectFolder } from '../ui/shell/projectPicker.js';
import {
  drainStdinResiduals,
  registerReadlineInterface,
  registerExclusiveTerminalRunner,
  withExclusiveStdin,
} from '../ui/inputCoordinator.js';
import { FocusTracker } from '../ui/focusTracker.js';
import { loadHistory } from '../services/history.js';
import { BABEL_RUNS_DIR } from '../cli/constants.js';
import { createPromptInputAdapter, shouldUsePromptInputV2 } from '../ui/promptInputAdapter.js';
import { resolveAgentTarget, type AgentTargetContext } from '../services/targetResolver.js';
import { ScreenManager } from '../ui/screenManager.js';
import { PaneManager } from '../ui/paneManager.js';
import { mascotProtocol } from '../ui/shell/mascot.js'
import { guideChoices, guideHint, welcomeRows } from '../ui/shell/taskGuide.js';
import { CommandPalette } from '../ui/palette.js';
import { alert } from '../ui/dialog.js';
import { SessionPicker } from '../ui/sessionPicker.js';
import { preserveComposerAcrossResize } from '../ui/interruptHost.js';
import { openEditor } from './openEditor.js';
import {
  bootstrapReplSession,
  detectInitialProject,
  exitRepl,
  maybeShowResumePicker,
} from './repl/replLifecycle.js';
import { runReplLoop } from './repl/replLoop.js';
import { InteractiveConnectionReadiness } from './repl/replConnection.js';
import { connectionSession } from '../commands/connectionCommands.js';
import { buildReplCompleter } from './repl/replCompleter.js';
import {
  printIdleHeader as renderIdleHeader,
  renderTurnStatusBar as renderReplStatusBar,
} from './repl/replSessionUi.js';


// ─── Local interactive/ modules (created during R6 decomposition) ────────────

import { type SessionState, type InteractiveTurn } from './types.js';
import * as Session from './session.js';
import * as Turn from './turns.js';
import { handleCommand } from './commands.js';
import { executeTask } from './execution/dispatch.js';
import { printRunSummary as printRunSummaryModule } from './execution/summary.js';
import { ChatEngine } from '../agent/chatEngine.js';
import { VoiceStreamManager } from '../voice/voice-stream-manager.js';
import type { PromptInputAdapter } from '../ui/promptInputAdapter.js';
import { OutputBuffer } from '../ui/outputBuffer.js';
import { installKeyHandler, type KeyEvent } from '../ui/keyInput.js';
import { canHostResponsiveShell, planShellLayout } from '../ui/shell/shellLayout.js';
import { buildShellFrameInput } from '../ui/shell/shellPanels.js';
import { createShellHost, type ShellHost } from '../ui/shell/shellHost.js';
import { selectShellHost } from '../ui/shell/selectShellHost.js';
import {
  acquireShellInputLease,
  routeShellInput,
  shellInputLeaseActive,
  onShellSurfaceRelease,
  notifyShellSurfaceReleased,
  type ShellFocus,
  type ShellInputState,
} from '../ui/shell/shellInputRouter.js';
import { ShellRuntimeBinding } from '../ui/shell/shellRuntimeBinding.js';
import { projectShellPresentation } from '../ui/shell/shellPresentation.js';
import { ShellNavigator, type ShellCommand } from '../ui/shell/shellNavigation.js';
import { ShellSources } from '../ui/shell/shellSources.js';
import { ShellInspectorStore } from '../ui/shell/shellInspector.js';
import { getAvailableModels } from '../modelPolicy.js';
import {
  createShellCommandOperations,
  resetHostedConversation,
  runShellCommand,
  type ShellCommandOperations,
} from '../ui/shell/shellOperations.js';
import { getActiveRenderer } from '../ui/waterfall.js';
import {
  isRendererPresentationSuspended,
  onRendererPresentationResume,
} from '../ui/rendererFence.js';

// ─── REPL Class ───────────────────────────────────────────────────────────────

export class BabelRepl {
  // Fields are public to satisfy the ReplContext interface used by extracted
  // modules. Previously private; test compatibility is preserved because
  // tests already set these directly via Object.create(BabelRepl.prototype).
  rl: readline.Interface;
  state: SessionState;
  isRunning: boolean = false;
  preparingRun: boolean = false;
  logBuffer: string[] = [];
  currentStageIdx: number = 0;
  verboseMode: boolean = false;
  lastRunDir: string | null = null;
  lastRunTranscript: string | null = null;
  readonly interactiveSessionId: string;
  readonly interactiveSessionDir: string;
  readonly interactiveTranscriptPath: string;
  turnCounter = 0;
  turns: InteractiveTurn[] = [];
  lastAssistantAnswer: string | null = null;
  lastAssistantNext: string | null = null;
  lastAssistantStatus: string | null = null;
  lastResolvedTask: string | null = null;
  lastSessionRunDir: string | null = null;
  sessionIdentity: string | null = null;
  sessionIdentityRoot: string | null = null;
  lastTargetRoot: string | null = null;
  lastWorkspaceRoot: string | null = null;
  targetOverrideRoot: string | null = null;
  pasteBuffer: string[] = [];
  inPaste = false;
  projectSettingsApplied: boolean = false;
  screenManager: ScreenManager | undefined;
  chatEngine: ChatEngine | undefined = undefined;
  lastRoutingLabel: string | null = null;
  voiceManager: VoiceStreamManager | null = null;
  shellHost: ShellHost | undefined;
  shellRuntime: ShellRuntimeBinding | undefined;
  connectionReadiness?: InteractiveConnectionReadiness;
  /** Epoch captured when the current executable shell turn was accepted. */
  private activeShellTurnEpoch: number | undefined;
  activeContext?: {
    tokens: number;
    modelId: string;
    source: 'provider_prompt_tokens' | 'estimated' | 'unknown';
  } | null;
  private shellOverlayKey: ((event: KeyEvent) => void) | undefined;
  private shellKeyCleanup: ReturnType<typeof installKeyHandler> | null = null;
  private shellKeyHost: ShellHost | null = null;
  private shellKeyAdapter: PromptInputAdapter | null = null;
  private shellExclusiveKeyDepth = 0;
  private legacyKeypressHandler: ((str: string, key: rl.Key) => void) | null = null;
  private shellExclusiveRunnerCleanup: (() => void) | null = null;
  private legacyExclusiveDepth = 0;
  private pendingResponsiveResize: { rows: number; cols: number } | null = null;
  private unregisterResponsiveLeaseRelease: (() => void) | null = null;
  private unregisterResponsiveRendererResume: (() => void) | null = null;
  private startupHydrationComplete = false;
  private shellInputState: ShellInputState = {
    focus: 'composer',
    leftDrawerOpen: false,
    rightDrawerOpen: false,
  };
  /** Row cursor for the hosted shell; never the active-thread authority. */
  private readonly shellNavigator = new ShellNavigator();
  /** Cached real source projections (sessions/project/actions). */
  private readonly shellSources = new ShellSources();
  private shellModelChoices: { id: string; label: string }[] = [];
  /** Request-scoped inspector built from canonical session events. */
  private readonly shellInspector = new ShellInspectorStore();
  private shellInspectorCleanup: (() => void) | null = null;
  private shellCommandOperations: ShellCommandOperations | undefined;
  /** Cached target root so the frame path never probes the filesystem (U02). */
  private cachedTargetRoot: string | null = null;
  private folderSelection?: { base: string; current: string };

  constructor(initialState?: Partial<SessionState>) {
    // Load saved history before creating the input interface
    const savedHistory = loadHistory();

    // Create input interface — uses PromptInput V2 by default on TTY.
    // Opt-out: set BABEL_PROMPT_V2=0 to force standard readline.
    // (Cast: createPromptInputAdapter returns node:readline.Interface,
    //  but BabelRepl uses node:readline/promises.Interface; both are
    //  compatible at runtime — the adapter supports callback + Promise paths.)
    this.rl = createPromptInputAdapter({
      input: process.stdin,
      output: process.stdout,
      prompt: 'Input › ',
      historySize: 100,
      completer: (line: string) => buildReplCompleter(this)(line),
      history: savedHistory,
      onCommandPalette: () => {
        void this.openCommandPalette().catch(() => {});
      },
      onExternalEditor: () => this.handleExternalEditor(),
      isTaskRunning: () => this.isRunning || this.preparingRun,
      onVoiceToggle: () => this.toggleVoice(),
      getMentionRoot: () => this.resolveCurrentTarget().targetRoot,
    }) as unknown as readline.Interface;
    registerReadlineInterface(this.rl);

    // Ctrl+R reverse history search
    this.legacyKeypressHandler = (_str: string, key: rl.Key) => {
      // The hosted shell has the sole live key-routing path. This listener is
      // retained only for legacy readline mode and must never double-deliver.
      if (this.shellHost || this.legacyExclusiveDepth > 0 || shellInputLeaseActive()) return;
      if ((key.name ?? '') === 'r' && key.ctrl) {
        void this.handleReverseSearch().catch(() => {});
      }
      if (shouldUsePromptInputV2() ? key.name === 'p' && key.ctrl : key.name === 'f2') {
        void this.openCommandPalette().catch(() => {});
      }
    };
    process.stdin.on('keypress', this.legacyKeypressHandler);

    // Start focus tracking so the render loop throttles when the terminal
    // Window loses focus. Keypress events are emitted by readline
    // after createPromptInputAdapter above calls emitKeypressEvents internally.
    FocusTracker.getInstance().start();

    // Inject persistent history for the standard readline fallback path.
    // (The PromptInput adapter receives history via the config above.)
    if (savedHistory.length > 0 && !shouldUsePromptInputV2()) {
      (this.rl as ReadlineWithHistory).history = savedHistory;
    }

    const detectedProject = initialState?.project ?? detectInitialProject();
    this.state = {
      mode: initialState?.mode ?? 'chat',
      modeExplicit: initialState?.modeExplicit ?? initialState?.mode !== undefined,
      ...(initialState?.connectionId ? { connectionId: initialState.connectionId } : {}),
      ...(detectedProject !== undefined ? { project: detectedProject } : {}),
      router: 'v9',
      ...(initialState?.model !== undefined ? { model: initialState.model } : {}),
      lastRunUserStatus: initialState?.lastRunUserStatus ?? 'ready',
      lastRunTargetRoot: initialState?.lastRunTargetRoot ?? null,
      costTotals: initialState?.costTotals ?? {
        totalCostUSD: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalTokens: 0,
      },
      turnCount: initialState?.turnCount ?? 0,
      ...(initialState?.lastAnswer !== undefined ? { lastAnswer: initialState.lastAnswer } : {}),
      ...(initialState?.lastTask !== undefined ? { lastTask: initialState.lastTask } : {}),
      ...(initialState?.lastRunDir !== undefined ? { lastRunDir: initialState.lastRunDir } : {}),
      ...(initialState?.timestamp !== undefined ? { timestamp: initialState.timestamp } : {}),
      ...(initialState?.projectRoot !== undefined ? { projectRoot: initialState.projectRoot } : {}),
    };

    if (this.state.model) {
      this.resolveSessionModel();
    }

    this.interactiveSessionId = `interactive_${new Date().toISOString().replace(/[:.]/g, '').replace('T', '_').slice(0, 17)}`;
    this.interactiveSessionDir = path.join(
      BABEL_RUNS_DIR,
      'interactive-sessions',
      this.interactiveSessionId,
    );
    this.interactiveTranscriptPath = path.join(this.interactiveSessionDir, 'transcript.jsonl');
    fs.mkdirSync(this.interactiveSessionDir, { recursive: true });

    this.setupEventListeners();
  }

  private lastIdleHeaderResizeAt = 0;

  private setupEventListeners(): void {
    process.stdout.on('resize', () => {
      const rows = process.stdout.rows || 24;
      const cols = process.stdout.columns || 80;
      PaneManager.instance.onTerminalResize(rows, cols);
      const resizedLayout = planShellLayout({ cols, rows });
      const foreignSurfaceActive =
        SessionPicker.isActive() ||
        this.legacyExclusiveDepth > 0 ||
        shellInputLeaseActive();
      // A resize may arrive while a picker/editor/pager/approval owns stdin.
      // Defer host transitions until that lease has released.
      if (foreignSurfaceActive) {
        this.deferResponsiveResize(rows, cols);
        return;
      }
      if (this.shellHost && resizedLayout.mode === 'linear') {
        this.leaveNorthStarShell();
        const activeRenderer = getActiveRenderer() as unknown as {
          isRawModeActive?: () => boolean;
        } | null;
        // While a turn is running, the demoted renderer is the only legacy
        // stdin owner. Prompting here would install a second key handler.
        if (!this.isRunning || !activeRenderer?.isRawModeActive?.()) {
          try {
            this.rl.prompt();
          } catch {
            // The terminal may be tearing down; preserve the original resize path.
          }
        }
        return;
      }
      if (!this.shellHost && resizedLayout.mode !== 'linear') {
        this.startNorthStarShell();
        if (this.shellHost) return;
      }
      // Skip idle header while a task is running OR the resume picker owns the TTY.
      // isRunning alone is wrong here: during bootstrap/picker it is always false,
      // so Windows Terminal init resize events would inject the BABEL banner mid-picker.
      if (!this.isRunning && !SessionPicker.isActive()) {
        if (this.shellHost) {
          this.shellHost.invalidate('resize');
          return;
        }
        const now = Date.now();
        if (now - this.lastIdleHeaderResizeAt < 400) {
          return;
        }
        this.lastIdleHeaderResizeAt = now;
        const adapter = this.rl as unknown as {
          getInputText?: () => string;
          setInputText?: (text: string) => void;
        };
        preserveComposerAcrossResize(
          () => adapter.getInputText?.() ?? '',
          (text) => adapter.setInputText?.(text),
        );
        this.printIdleHeader();
      }
    });
    this.unregisterResponsiveLeaseRelease = onShellSurfaceRelease(() => {
      this.replayResponsiveResize();
    });
  }

  /**
   * Wire a ScreenManager instance so the /scrollback command can
   * access the scrollback buffer. Called by the Bootstrap or session
   * setup code that creates the ScreenManager.
   */
  setScreenManager(sm: ScreenManager): void {
    this.screenManager = sm;
  }

  public async start(): Promise<void> {
    await bootstrapReplSession(this, () => BabelRepl.loadSessionState(), {
      composeFirst: this.canMountShell(),
    });
    await maybeShowResumePicker(this);
    if (process.stdin.isTTY && process.stdout.isTTY) {
      this.connectionReadiness = new InteractiveConnectionReadiness(
        () => ({ session: connectionSession(this), root: this.resolveCurrentTarget().targetRoot, activeModel: this.state.model }),
        () => this.updateConnectionPresentation(),
        this.canMountShell() ? 'F2' : shouldUsePromptInputV2() ? 'Ctrl+P' : 'F2',
      );
      this.connectionReadiness.refresh();
      this.rl.setPrompt(this.connectionReadiness.prompt);
    }
    this.startupHydrationComplete = true;
    this.startNorthStarShell();
    this.replayResponsiveResize();
    await runReplLoop(this, { executeTask: (input) => this.executeTask(input) });
  }

  private unsentDraft: string | undefined;
  private restoringDraft = false;

  private needsProject = false;

  /** Replace repeated transcript warnings with one recoverable composer hint. */
  showUnsentDraft(input: string, action?: 'project'): void {
    this.needsProject = action === 'project';
    this.restoringDraft = true;
    this.unsentDraft = input;
    this.shellHost?.invalidate('unsent-draft');
  }

  private updateConnectionPresentation(): void {
    const readiness = this.connectionReadiness;
    if (!readiness) return;
    this.rl.setPrompt(readiness.prompt);
    if (!this.shellRuntime && this.startupHydrationComplete && this.legacyExclusiveDepth === 0 && !shellInputLeaseActive()) {
      OutputBuffer.getInstance().write(`\n  ${readiness.message}\n`);
      if (!shouldUsePromptInputV2()) this.rl.prompt(true);
    }
    this.shellHost?.invalidate('connection-readiness');
  }

  private canMountShell(): boolean {
    const adapter = this.rl as unknown as PromptInputAdapter;
    return canHostResponsiveShell(OutputBuffer.getTerminalSize()) &&
      selectShellHost().host === 'north_star' &&
      typeof adapter.setPresentationTarget === 'function' &&
      typeof adapter.getView === 'function' && typeof adapter.processKey === 'function';
  }

  private startNorthStarShell(): void {
    // Startup resume-picker release notifications can replay a resize before
    // start() reaches its normal host initialization call. Treat promotion as
    // idempotent so that path cannot install a second stdin handler or replace
    // the cleanup handles for the already-mounted host.
    if (this.shellHost) return;
    // Below the shell's minimum grid the responsive layout collapses to a
    // null-rect linear fallback. Mounting the host there paints an empty frame
    // over the terminal (blank 44x16 viewport) and never shows the composer;
    // the legacy line editor below is the supported narrow-terminal path.
    if (!this.canMountShell()) return;
    const adapter = this.rl as unknown as PromptInputAdapter;

    // A resize can promote a running legacy turn into North Star after Chat
    // already installed ConversationalRenderer raw input. Transfer ownership
    // before the hosted prompt is activated so the shell has one stdin path.
    const activeRenderer = getActiveRenderer() as unknown as {
      setInputOwnership?: (ownsInput: boolean) => void;
    } | null;
    activeRenderer?.setInputOwnership?.(false);

    let host: ShellHost | undefined;
    const threadId = this.chatEngine?.getEngineRunId();
    this.shellRuntime = new ShellRuntimeBinding({
      ...(threadId !== undefined ? { threadId } : {}),
      width: Math.max(1, OutputBuffer.getTerminalSize().cols),
      onChange: () => {
        host?.invalidate('runtime-event');
      },
    });
    this.shellRuntime.hydrateTurns(this.turns, threadId);
    this.shellInspector.setActiveSession(threadId);
    this.cachedTargetRoot = this.resolveCurrentTarget().targetRoot;
    this.shellSources.ensureProjectRoot(this.cachedTargetRoot);
    try {
      this.shellModelChoices = getAvailableModels()
        .slice(0, 8)
        .map((model) => ({ id: model.key, label: model.key }));
    } catch {
      this.shellModelChoices = [];
    }
    const frameSource = () => {
      const dimensions = OutputBuffer.getTerminalSize();
      const layout = planShellLayout(dimensions, this.shellInputState.leftDrawerOpen);
      const promptRect = layout.composer ?? {
        x: 0,
        y: Math.max(0, layout.rows - 3),
        width: layout.effectiveCols,
        height: 3,
      };
      const prompt = adapter.getView(promptRect);
      const conversation = this.shellRuntime
        ? this.shellRuntime.getVisibleRows(
            Math.max(1, layout.conversationText?.width ?? layout.center?.width ?? 1),
            Math.max(0, layout.conversationText?.height ?? layout.conversation?.height ?? 0),
          )
        : [];
      const runtime = this.shellRuntime?.getSnapshot();
      if (runtime?.threadId !== this.shellInspector.getActiveSessionId()) {
        this.shellInspector.setActiveSession(runtime?.threadId);
      }
      const sources = this.shellSources.snapshot();
      this.shellNavigator.setRows('sessions', sources.sessions);
      this.shellNavigator.setRows('project', sources.projectRows);
      this.shellNavigator.setRows('actions', sources.actions);
      const modeRows = (['chat', 'plan', 'deep'] as const).map((mode) => ({
        id: mode,
        label: mode,
        command: { kind: 'mode.set' as const, mode },
      }));
      const modelRows = this.shellModelChoices.map((choice) => ({
        id: choice.id,
        label: choice.label,
        command: { kind: 'model.set' as const, model: choice.id },
      }));
      this.shellNavigator.setRows('inspector', [...modeRows, ...modelRows]);
      // Row replacement clamps selection. Paint the same item Enter will use.
      const presentation = projectShellPresentation(
        layout,
        this.shellInputState,
        this.shellNavigator.getSelection(),
      );
      this.shellInputState = presentation.inputState;
      const inspector = this.shellInspector.build({
        selectedModel: this.state.resolvedModelId ?? this.state.model ?? 'auto',
        sessionTokens: this.activeContext
          ? { tokens: this.activeContext.tokens, source: this.activeContext.source }
          : null,
      });
      const activity = runtime?.activity ?? (this.isRunning || this.preparingRun ? 'running' : 'idle');
      const sessionLabels =
        sources.sessionStatus === 'error'
          ? ['Session list unavailable']
          : sources.sessionStatus === 'loading'
            ? ['Loading sessions…']
            : sources.sessions.map((row) => sanitizeUntrustedTerminalField(row.label));
      const ready = this.connectionReadiness?.canSend ?? true
      const work = this.shellRuntime?.activeWork()
      if (this.unsentDraft && adapter.getPromptInput()?.getState().text !== this.unsentDraft) {
        this.unsentDraft = undefined
        this.needsProject = false
      }
      const composerHint = activity !== 'idle' ? work || 'Working…'
        : this.needsProject && ready ? 'Not sent  ·  F2  Choose project folder'
        : guideHint(ready, !!this.unsentDraft, !!this.connectionReadiness?.repairCommand)
      const welcome = conversation.length === 0 && activity === 'idle'
      const welcomeWidth = layout.conversationText?.width ?? layout.center?.width ?? 1
      const welcomeHeight = layout.conversationText?.height ?? layout.conversation?.height ?? 0
      const hero = welcome && welcomeWidth >= 60 && welcomeHeight >= 9 && presentation.focus !== 'sessions'
      const artwork = hero && presentation.focus === 'composer'
        ? mascotProtocol() : undefined
      return buildShellFrameInput(layout, {
        ...(artwork ? { artwork } : {}),
        activity, hero,
        sessionIds: sources.sessions.map(row => sanitizeUntrustedTerminalField(row.id)),
        composerHint,
        account: sanitizeUntrustedTerminalField(this.connectionReadiness?.accountLabel),
        mode: this.state.mode,
        model: this.state.resolvedModelId ?? this.state.model ?? 'auto',
        project: sanitizeUntrustedTerminalField(path.basename(this.targetOverrideRoot ?? this.cachedTargetRoot ?? '') || this.state.project || 'Current folder'),
        conversation: welcome ? welcomeRows(
          welcomeWidth, welcomeHeight, ready, this.connectionReadiness?.guideSummary ?? '',
          sources.sessionStatus === 'ready' && !layout.left ? sessionLabels : [],
          !!artwork,
        ) : conversation,
        sessions: sessionLabels,
        projectRows:
          sources.projectRows.length > 0
            ? sources.projectRows.map((row) => row.label)
            : [sources.projectRoot || this.cachedTargetRoot || 'unknown target'],
        actions: sources.actions.map((row) => row.label),
        modelChoices: this.shellModelChoices,
        clock: new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
        tools: inspector.tools,
        toolStates: inspector.toolStates,
        context: inspector.context,
        meter: inspector.meter,
        status: [
          activity === 'idle' ? this.connectionReadiness?.label ?? 'Ready' : activity,
          ...(runtime?.lastOutcome ? [`Last outcome: ${runtime.lastOutcome}`] : []),
        ],
        ...(prompt ? { prompt } : {}),
        presentation,
      });
    };

    host = createShellHost({ frameSource, componentId: 'babel-north-star-shell' });
    this.shellCommandOperations = createShellCommandOperations(this, {
      invalidate: (reason) => host?.invalidate(reason),
      onSessionChanged: (changedThreadId) => this.rebindShellRuntime(changedThreadId),
      onProjectToggle: (root) => this.shellSources.toggleDirectory(root),
    });
    this.shellInspectorCleanup = this.shellInspector.attach(() =>
      host?.invalidate('session-event'),
    );
    void this.shellSources
      .refreshSessions()
      .then(() => host?.invalidate('sessions-loaded'))
      .catch(() => {});
    adapter.setPresentationTarget({
      getRect: () => {
        const layout = planShellLayout(OutputBuffer.getTerminalSize(), this.shellInputState.leftDrawerOpen);
        return layout.composer ?? {
          x: 0,
          y: Math.max(0, layout.rows - 3),
          width: layout.effectiveCols,
          height: 3,
        };
      },
      invalidate: (reason) => host?.invalidate(reason),
    });
    this.shellHost = host;
    this.shellExclusiveRunnerCleanup = registerExclusiveTerminalRunner((reason, work) =>
      this.withExclusiveTerminal(reason, work),
    );
    this.shellKeyHost = host;
    this.shellKeyAdapter = adapter;
    this.attachShellKeys();
    host.mount();
    // Responsive promotion may happen while the legacy prompt is inactive
    // because the current renderer owns raw input. Re-activate the hosted
    // editor without installing another stdin reader.
    adapter.prompt();
  }

  private leaveNorthStarShell(): void {
    const adapter = this.rl as unknown as PromptInputAdapter & {
      setPresentationTarget?: (target: null) => void;
    };
    const activeRenderer = getActiveRenderer() as unknown as {
      setInputOwnership?: (ownsInput: boolean) => void;
      isRawModeActive?: () => boolean;
    } | null;
    const promptInput = adapter.getPromptInput?.();
    const rendererWillOwnInput = Boolean(
      activeRenderer?.setInputOwnership &&
      (this.isRunning || activeRenderer.isRawModeActive?.()),
    );
    // setPresentationTarget(null) restores PromptInput's standalone reader.
    // During a running responsive demotion that reader must stay inactive until
    // renderer ownership is restored, otherwise both receive the same bytes.
    if (rendererWillOwnInput && promptInput?.getState().active) {
      promptInput.deactivate();
    }
    // Restore shell modes before the standalone reader captures its initial
    // state. Detaching afterwards can pause the reader we just installed.
    this.detachShellKeys();
    adapter.setPresentationTarget?.(null);
    this.shellKeyHost = null;
    this.shellKeyAdapter = null;
    this.shellExclusiveKeyDepth = 0;
    this.shellHost?.dispose();
    this.shellHost = undefined;
    this.shellExclusiveRunnerCleanup?.();
    this.shellExclusiveRunnerCleanup = null;
    this.shellRuntime = undefined;
    this.activeShellTurnEpoch = undefined;
    this.shellInspectorCleanup?.();
    this.shellInspectorCleanup = null;
    this.shellCommandOperations = undefined;
    this.cachedTargetRoot = null;
    if (rendererWillOwnInput) activeRenderer?.setInputOwnership?.(true);
  }

  /**
   * Route one key through the hosted shell and apply the resulting action.
   *
   * Kept as an explicit method (rather than an inline closure) so the
   * move/activate invariant is testable against this exact handler path.
   */
  private attachShellKeys(): void {
    if (this.shellKeyCleanup || !this.shellKeyHost || !this.shellKeyAdapter) return;
    const host = this.shellKeyHost;
    const adapter = this.shellKeyAdapter;
    this.shellKeyCleanup = installKeyHandler(process.stdin, (event: KeyEvent) => {
      if (this.shellOverlayKey) this.shellOverlayKey(event);
      else this.dispatchShellKey(event, host, adapter);
    }, undefined, () => Boolean(this.shellOverlayKey));
  }

  private detachShellKeys(): void {
    this.shellKeyCleanup?.();
    this.shellKeyCleanup = null;
  }

  private dispatchShellKey(
    event: KeyEvent,
    host: ShellHost | undefined,
    adapter: PromptInputAdapter,
    layout: ReturnType<typeof planShellLayout> = planShellLayout(OutputBuffer.getTerminalSize()),
  ): void {
    // A second Enter in the same input chunk must not queue the restored
    // draft while the blocked submission transfers ownership to setup.
    if (this.restoringDraft && event.name === 'enter') return;
    if (host?.releaseRepaintHold()) host.invalidate('repaint-hold');
    if (event.name === 'f2' && this.shellInputState.focus === 'composer' &&
        !this.isRunning && !this.preparingRun && !shellInputLeaseActive() &&
        adapter.getPromptInput?.()?.getState().mode === 'insert') {
      void this.openCommandPalette(true, this.needsProject && !!this.connectionReadiness?.canSend).catch(() => this.shellRuntime?.appendNotice('Could not open guide action.'));
      return;
    }
    if (event.name === 'f6' && !shellInputLeaseActive() && layout.left && !this.shellInputState.leftDrawerOpen) {
      this.shellInputState = { focus: 'composer', leftDrawerOpen: true, rightDrawerOpen: Boolean(layout.right) }
    }
    this.shellInputState = projectShellPresentation(layout, this.shellInputState).inputState;
    const routed = routeShellInput(event, this.shellInputState);
    this.shellInputState = routed.state;
    this.shellNavigator.setFocus(routed.state.focus);
    if (routed.action === 'interrupt') {
      adapter.processKey(event);
      return;
    }
    if (routed.action === 'scroll-conversation') {
      this.scrollShellConversation(event.name, layout);
      host?.invalidate('scroll');
      return;
    }
    if (routed.action === 'composer-escape') {
      const prompt = adapter.getPromptInput?.();
      if (prompt?.consumesEscape()) adapter.processKey(event);
      return;
    }
    if (routed.action === 'move-selection') {
      // Cursor-only: never changes the active thread.
      this.shellNavigator.move(routed.state.focus, event.name);
      host?.invalidate('move-selection');
      return;
    }
    if (routed.action === 'activate-selection') {
      void this.activateShellSelection(routed.state.focus, host).catch(() => {});
      return;
    }
    if (routed.action === 'open-palette') {
      void this.openCommandPalette().catch(() => {});
    }
    if (routed.action === 'open-reverse-search') {
      void this.handleReverseSearch().catch(() => {});
    }
    if (routed.action === 'focus-changed' || routed.action === 'close-overlay') {
      host?.invalidate(routed.action);
    }
    if (!routed.handled && routed.state.focus === 'composer') adapter.processKey(event);
  }

  /**
   * Rebind the presentation runtime to a new active thread after a real
   * session operation. The navigator's row cursor is intentionally untouched:
   * the active thread and the selected row are separate state.
   */
  private scrollShellConversation(
    keyName: string,
    layout: ReturnType<typeof planShellLayout>,
  ): void {
    const viewport = this.shellRuntime?.viewport;
    if (!viewport) return;
    const page = Math.max(1, (layout.conversationText?.height ?? layout.conversation?.height ?? 10) - 1);
    if (keyName === 'up') viewport.scrollBy(1);
    else if (keyName === 'down') viewport.scrollBy(-1);
    else if (keyName === 'pageup') viewport.scrollBy(page);
    else if (keyName === 'pagedown') viewport.scrollBy(-page);
    else if (keyName === 'home') viewport.setScrollOffset(viewport.maxScrollOffset);
    else viewport.scrollToBottom();
  }

  clearHostedShell(): void {
    resetHostedConversation(this);
    this.rebindShellRuntime(undefined);
  }

  private rebindShellRuntime(threadId: string | undefined): void {
    if (this.shellRuntime) this.shellRuntime.hydrateTurns(this.turns, threadId);
    // The inspector is request-scoped: on a session/target transition it must
    // drop any buffered prior-session facts and scope to the new active session.
    this.shellInspector.setActiveSession(threadId);
    this.shellInspector.reset();
    this.shellHost?.invalidate('session-changed');
  }

  /** Resolve and execute the selected row's real operation. */
  private async activateShellSelection(
    surface: ShellFocus,
    host: ShellHost | undefined,
  ): Promise<void> {
    await this.runSelectedOperation(this.shellNavigator.activate(surface), host);
  }

  private async runSelectedOperation(command: ShellCommand, host: ShellHost | undefined): Promise<void> {
    if (command.kind === 'action.run' && command.command === '/project') {
      await this.openCommandPalette(true, true);
      return;
    }
    const operations = this.shellCommandOperations;
    if (command.kind === 'none' || !operations) {
      host?.invalidate('activate-noop');
      return;
    }
    const outcome = await runShellCommand(command, operations);
    this.connectionReadiness?.refresh();
    if (!outcome.handled) {
      if (outcome.message) console.log(outcome.message);
      host?.holdRepaint();
      return;
    }
    if (
      command.kind === 'session.resume' ||
      command.kind === 'session.new' ||
      command.kind === 'target.set'
    ) {
      const root = this.targetOverrideRoot ?? this.resolveCurrentTarget().targetRoot;
      this.cachedTargetRoot = root;
      this.needsProject = false;
      this.shellSources.ensureProjectRoot(root);
      await this.shellSources.refreshSessions().catch(() => {});
    }
    const prints =
      command.kind === 'action.run' ||
      command.kind === 'mode.set' ||
      command.kind === 'model.set';
    if (prints) host?.holdRepaint();
    else host?.invalidate('shell-activation');
  }

  // ── Session Persistence ──────────────────────────────────────────────────

  saveSessionState(): void {
    Session.saveSessionState(this);
  }
  static loadSessionState(): SessionState | null {
    return Session.loadSessionState();
  }

  printIdleHeader(): void {
    if (this.shellHost) {
      this.shellHost.invalidate('idle-header');
      return;
    }
    renderIdleHeader(this);
  }

  renderTurnStatusBar(): void {
    if (this.shellHost) {
      this.shellHost.invalidate('status-bar');
      return;
    }
    renderReplStatusBar(this);
  }

  // ── Command router ────────────────────────────────────────────────────────

  private async handleCommand(input: string): Promise<void> {
    return handleCommand(this, input);
  }

  // ── Turn tracking ────────────────────────────────────────────────────────

  appendTurn(
    turn: Omit<InteractiveTurn, 'schema_version' | 'turn_id' | 'ts'>,
    shellOutcome?: string,
  ): InteractiveTurn {
    const record = Turn.appendTurn(this, turn);
    if (record.role === 'assistant') {
      this.shellRuntime?.observeInteractiveTurn(
        record,
        shellOutcome,
        this.activeShellTurnEpoch ?? this.shellRuntime.store.epoch,
      );
    }
    return record;
  }

  beginShellTurn(turnId: number, input: string): void {
    this.shellRuntime?.beginTurn(turnId, input, this.chatEngine?.getEngineRunId());
    this.activeShellTurnEpoch = this.shellRuntime?.store.epoch;
  }

  // ── Test-only wrappers (accessed via Object.create(BabelRepl.prototype) in interactive.test.ts) ──

  /** @test-only — accessed via prototype in interactive.test.ts */
  private resolveInteractiveTask(input: string): string {
    return Turn.resolveInteractiveTask(this, input);
  }

  /** @test-only — accessed via prototype in interactive.test.ts */
  private classifyInteractiveLane(input: string): ReturnType<typeof Turn.classifyInteractiveLane> {
    return Turn.classifyInteractiveLane(this, input);
  }

  // ── Target resolution ────────────────────────────────────────────────────

  onTargetChanged(): void {
    this.lastTargetRoot = null;
    this.lastWorkspaceRoot = null;
    delete this.folderSelection;
    if (!this.shellHost) return;
    this.rebindShellRuntime(undefined);
    this.cachedTargetRoot = this.resolveCurrentTarget().targetRoot;
    this.shellSources.ensureProjectRoot(this.cachedTargetRoot);
    this.connectionReadiness?.refresh();
    this.shellHost.invalidate('target-changed');
  }

  resolveCurrentTarget(): AgentTargetContext {
    return resolveAgentTarget({
      ...(this.state.project !== undefined ? { project: this.state.project } : {}),
      ...(this.targetOverrideRoot ? { projectRoot: this.targetOverrideRoot } : {}),
    });
  }

  // ── Session Model Resolution ──────────────────────────────────────────────

  resolveSessionModel(): void {
    Session.resolveSessionModel(this);
  }

  // ── Task Execution ────────────────────────────────────────────────────────

  private async executeTask(input: string): Promise<void> {
    this.unsentDraft = undefined;
    this.needsProject = false;
    try {
      await executeTask(this, input);
      // The blocked turn has restored the editor and released admission.
      // Setup can now borrow the terminal. Sending needs another explicit Enter.
      if (this.shellHost && this.unsentDraft === input && this.connectionReadiness?.needsSetup) {
        await this.handleCommand('/setup');
        this.connectionReadiness.refresh();
      }
    } catch (err: any) {
      if (!(err instanceof InteractiveRunBusyError)) this.isRunning = false;
      // Skip if an inner boundary (governed/plan/chat) already showed a dialog
      if (err[Symbol.for('babel.error.alerted')]) return;
      const message = err instanceof Error ? err.message : String(err);
      if (process.stdout.isTTY && !process.env['CI']) {
        try {
          await this.withExclusiveTerminal('error-alert', () =>
            alert({
              title: 'Execution Error',
              message: `A fatal error occurred during execution:\n\n${message}`,
            }),
          );
        } catch {
          // alert() itself failed — fall back to console
          console.error(`\nExecution Error: ${message}\n`);
        }
      } else {
        console.error(`\nExecution Error: ${message}\n`);
      }
    } finally {
      this.restoringDraft = false;
    }
  }

  // ── Run Summary (test-only wrapper) ───────────────────────────────────────

  /** @test-only — accessed via prototype in interactive.test.ts */
  private printRunSummary(
    result: any,
    context: { input?: string; task: string; projectRoot?: string; transcript?: string },
  ): void {
    printRunSummaryModule(this, result, context);
  }

  // ── External editor (Ctrl+G) ───────────────────────────────────────────────

  private async handleExternalEditor(): Promise<void> {
    const adapter = this.rl as readline.Interface & {
      getInputText?: () => string;
      setInputText?: (text: string) => void;
    };
    const seed = adapter.getInputText?.() ?? '';
    const edited = await this.withExclusiveTerminal('external-editor', () =>
      openEditor({
        rl: this.rl,
        ...(seed ? { seed } : {}),
      }),
    );
    if (edited != null) {
      adapter.setInputText?.(edited);
    }
  }

  // ── Voice Dictation ──────────────────────────────────────────────────────

  /** Toggle voice dictation on/off (Ctrl+Shift+V hotkey).
   *  @returns true if the hotkey was consumed, false to pass through. */
  private toggleVoice(): boolean {
    // Lazily initialise voice system on first use
    if (process.env['BABEL_VOICE_ENABLED'] !== '1') {
      console.debug('[BabelRepl] Voice dictation disabled — set BABEL_VOICE_ENABLED=1 to enable');
      return false;
    }

    if (!this.voiceManager) {
      this.voiceManager = new VoiceStreamManager();
    }

    if (this.voiceManager.isActive()) {
      this.voiceManager.stopCapture().catch((err: unknown) => {
        console.error('[BabelRepl] Voice stop error:', err);
      });
    } else {
      // Access the underlying PromptInput via the adapter interface
      const adapter = this.rl as unknown as PromptInputAdapter;
      const promptInput = adapter.getPromptInput?.() ?? null;
      if (promptInput) {
        this.voiceManager.startCapture(promptInput).catch((err: unknown) => {
          console.error('[BabelRepl] Voice start error:', err);
        });
      } else {
        console.warn('[BabelRepl] Voice dictation unavailable — PromptInput adapter not found');
        return false;
      }
    }
    return true;
  }

  // ── Command Palette ──────────────────────────────────────────────────────

  private commandPaletteOpen = false;

  async openCommandPalette(guide = false, folderOnly = false): Promise<void> {
    if (this.commandPaletteOpen) return;
    this.commandPaletteOpen = true;
    try {
      if (guide && (!this.shellHost || !this.shellKeyCleanup || this.shellExclusiveKeyDepth)) return;
      this.connectionReadiness?.refresh();
      const proceed = guide ? this.connectionReadiness?.continuation() : undefined
      const command = this.connectionReadiness?.repairCommand;
      const inspection = this.shellRuntime?.store.inspectionDetails
      const action = command ? { command, description: 'Repair provider key (keeps your draft)', group: 'Connection' } : undefined;
      const adapter = this.rl as unknown as PromptInputAdapter
      const editor = adapter.getPromptInput?.()
      let selected: string | null
      let resume: ShellCommand | undefined
      let folder: string | undefined
      let origin: string | undefined
      let base: string | undefined
      const borrowEditor = !this.shellHost && editor?.getState().active && !this.legacyExclusiveDepth
      if (this.shellHost && this.shellKeyCleanup && !this.shellExclusiveKeyDepth) {
        // Keep the hosted reader active too. Reopening Windows console input
        // between overlays can strand the next read even after a clean paint.
        const restore = adapter.suspendInput()
        try {
          const listen = (handler: (event: KeyEvent) => void) => {
            this.shellOverlayKey = handler
            return () => { this.shellOverlayKey = undefined }
          }
          const direct = guide && (this.connectionReadiness?.needsSetup ? '/setup' : command)
          selected = folderOnly ? 'folder' : direct || await this.shellHost.withExclusiveTerminal('command-palette', () => guide
            ? CommandPalette.choose(this,
              guideChoices(editor?.getState().text ?? '', this.connectionReadiness?.canSend ?? true, command, !!proceed, !!inspection),
              { prompt: proceed ? 'Connection · sending may use your allowance' : 'Guide · search actions' }, listen)
            : CommandPalette.show(this, action, listen))
          if (guide && selected === 'folder') {
            selected = null
            origin = this.resolveCurrentTarget().targetRoot
            base = this.folderSelection?.current === origin ? this.folderSelection.base : origin
            const host = this.shellHost
            folder = await chooseProjectFolder(base, rows => host.withExclusiveTerminal('command-palette', () =>
              CommandPalette.choose(this, rows, { prompt: 'Search folders' }, listen)), origin)
          }
          if (guide && selected === 'resume') {
            const { sessions, sessionStatus } = this.shellSources.snapshot()
            selected = null
            if (sessionStatus !== 'ready') {
              this.shellRuntime?.appendNotice(sessionStatus === 'loading' ? 'Still loading conversations. Try again shortly.'
                : sessionStatus === 'empty' ? 'No saved conversations yet.' : 'Could not load conversations.')
            } else {
              const id = await this.shellHost.withExclusiveTerminal('command-palette', () =>
                CommandPalette.choose(this, sessions.map(row => ({
                  group: 'Resume conversation', command: row.label, description: '', value: row.id, verb: 'resume',
                })), { prompt: 'Search conversations' }, listen))
              resume = sessions.find(row => row.id === id)?.command
            }
          }
        } finally {
          restore()
        }
      } else if (borrowEditor) {
        // Keep the live console reader in raw mode until the composer itself exits.
        const release = acquireShellInputLease()
        try {
          const restore = adapter.suspendInput()
          try {
            selected = await withExclusiveStdin(
              () => CommandPalette.show(this, action, handler => editor.captureOverlay(handler)), null,
            )
          } finally {
            restore()
          }
        } finally {
          release()
        }
      } else {
        selected = await this.withExclusiveTerminal('command-palette', () => CommandPalette.show(this, action))
      }
      this.connectionReadiness?.refresh();
      if (folder && origin && base) {
        const { connectionStatus } = await import('../services/connectionSettings.js')
        const session = connectionSession(this)
        const before = connectionStatus(session, origin)
        const next = connectionStatus(session, folder)
        if (this.isRunning || this.preparingRun || origin !== this.resolveCurrentTarget().targetRoot ||
            before.connection !== next.connection || before.provider !== next.provider ||
            before.resolvedModel !== next.resolvedModel || before.model !== next.model ||
            before.endpoint !== next.endpoint || before.credential.variable !== next.credential.variable ||
            before.credential.required !== next.credential.required || before.credential.source !== next.credential.source ||
            before.budgetUsd.value !== next.budgetUsd.value || before.autoApply.value !== next.autoApply.value) {
          this.shellRuntime?.appendNotice('Project unchanged. Finish active work and check the folder’s account, model, budget and edit settings.')
          return
        }
        await this.runSelectedOperation({ kind: 'target.set', root: folder }, this.shellHost)
        this.folderSelection = { base, current: folder }
      } else if (resume) {
        await this.runSelectedOperation(resume, this.shellHost)
      } else if (guide && selected && selected !== 'back' && selected !== command) {
        if (selected === 'inspection') {
          if (inspection && this.shellRuntime?.store.inspectionDetails === inspection) {
            this.shellRuntime.appendNotice(inspection.body)
          }
        } else if (selected === 'continue') {
          if (!proceed?.()) this.shellRuntime?.appendNotice('Connection changed. Open the guide again.')
        } else if (selected.startsWith('/')) {
          await handleCommand(this, selected)
          this.connectionReadiness?.refresh()
        } else if (editor && !editor.getState().text) {
          editor.setText(selected)
        }
      } else if (selected && selected === this.connectionReadiness?.repairCommand) {
        // Run the normal masked credential command outside the palette lease.
        // Neither surface replaces or submits the composer draft.
        await handleCommand(this, selected);
        this.connectionReadiness?.refresh();
      }
      if (this.shellHost) this.shellHost.invalidate('command-palette-return');
      else if (borrowEditor && !selected) editor.repaint()
      else {
        this.printIdleHeader();
        this.rl.prompt(true);
      }
    } finally {
      this.commandPaletteOpen = false;
    }
  }

  // ── Exit ─────────────────────────────────────────────────────────────────

  private async handleReverseSearch(): Promise<void> {
    const history = (this.rl as ReadlineWithHistory).history;
    await this.withExclusiveTerminal('reverse-history', async () =>
      (await import('./commands/service.js')).reverseHistorySearch(this.rl, history),
    );
  }

  settleShellTurn(outcome?: string, sourceEpoch?: number): void {
    this.shellRuntime?.settleTurn(outcome, sourceEpoch);
    if (this.shellRuntime?.store.turnId === undefined) this.activeShellTurnEpoch = undefined;
  }

  async withExclusiveTerminal<T>(reason: string, work: () => Promise<T>): Promise<T> {
    if (!this.shellHost) {
      this.legacyExclusiveDepth += 1;
      try {
        return await withExclusiveStdin(work, this.rl);
      } finally {
        this.legacyExclusiveDepth = Math.max(0, this.legacyExclusiveDepth - 1);
        notifyShellSurfaceReleased();
      }
    }
    const adapter = this.rl as unknown as PromptInputAdapter;
    const outer = this.shellExclusiveKeyDepth === 0;
    const resumeKeys = outer && reason === 'provider-setup' && process.platform === 'win32'
      ? this.shellKeyCleanup?.suspend() : undefined;
    if (outer && !resumeKeys) this.detachShellKeys();
    this.shellExclusiveKeyDepth += 1;
    let resumeInput: (() => void) | undefined;
    try {
      if (outer) resumeInput = adapter.suspendInput?.();
      return await this.shellHost.withExclusiveTerminal(reason, async () => {
        try {
          return await work();
        } finally {
          if (outer && reason === 'provider-setup') {
            // Keep the Windows reader raw through the return trip as well.
            drainStdinResiduals({ preserveRaw: Boolean(resumeKeys) });
          }
        }
      });
    } finally {
      try {
        resumeInput?.();
      } finally {
        this.shellExclusiveKeyDepth = Math.max(0, this.shellExclusiveKeyDepth - 1);
        if (this.shellExclusiveKeyDepth === 0 && this.shellHost) {
          resumeKeys?.();
          this.attachShellKeys();
        }
      }
    }
  }

  private deferResponsiveResize(rows: number, cols: number): void {
    this.pendingResponsiveResize = { rows, cols };
    if (!this.unregisterResponsiveRendererResume && isRendererPresentationSuspended()) {
      this.unregisterResponsiveRendererResume = onRendererPresentationResume(() => {
        this.unregisterResponsiveRendererResume = null;
        this.replayResponsiveResize();
      });
    }
  }

  private replayResponsiveResize(): void {
    const pending = this.pendingResponsiveResize;
    if (!pending) return;
    if (!this.startupHydrationComplete) return;
    if (
      SessionPicker.isActive() ||
      this.legacyExclusiveDepth > 0 ||
      shellInputLeaseActive() ||
      isRendererPresentationSuspended()
    ) {
      return;
    }

    this.pendingResponsiveResize = null;
    this.unregisterResponsiveRendererResume?.();
    this.unregisterResponsiveRendererResume = null;

    const resizedLayout = planShellLayout({ cols: pending.cols, rows: pending.rows });
    if (this.shellHost && resizedLayout.mode === 'linear') {
      this.leaveNorthStarShell();
      const activeRenderer = getActiveRenderer() as unknown as {
        isRawModeActive?: () => boolean;
      } | null;
      if (!this.isRunning || !activeRenderer?.isRawModeActive?.()) {
        try {
          this.rl.prompt();
        } catch {
          // The terminal may be tearing down.
        }
      }
      return;
    }
    if (!this.shellHost && resizedLayout.mode !== 'linear') {
      this.startNorthStarShell();
      return;
    }
    this.shellHost?.invalidate('responsive-resize');
  }

  exit(): void {
    this.unregisterResponsiveLeaseRelease?.();
    this.unregisterResponsiveLeaseRelease = null;
    if (this.legacyKeypressHandler) {
      process.stdin.off('keypress', this.legacyKeypressHandler);
      this.legacyKeypressHandler = null;
    }
    this.detachShellKeys();
    this.shellKeyHost = null;
    this.shellKeyAdapter = null;
    this.shellExclusiveKeyDepth = 0;
    this.shellHost?.dispose();
    this.shellHost = undefined;
    this.shellExclusiveRunnerCleanup?.();
    this.shellExclusiveRunnerCleanup = null;
    this.shellRuntime = undefined;
    this.activeShellTurnEpoch = undefined;
    this.shellInspectorCleanup?.();
    this.shellInspectorCleanup = null;
    this.shellCommandOperations = undefined;
    this.cachedTargetRoot = null;
    exitRepl();
  }
}

// ─── Entrypoint ───────────────────────────────────────────────────────────────

export async function startInteractiveSession(initialState?: Partial<SessionState>): Promise<void> {
  const { startTuiObservation, writeTuiSessionRef, stopTuiObservation } = await import(
    '../ui/observe/observeSession.js'
  );
  const sessionDir = startTuiObservation();
  const repl = new BabelRepl(initialState);
  if (sessionDir) writeTuiSessionRef(repl.interactiveSessionDir, sessionDir);
  try {
    await repl.start();
  } finally {
    stopTuiObservation();
  }
}
