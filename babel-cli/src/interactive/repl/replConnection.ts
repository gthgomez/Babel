import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveRuntimeUserStateRoot } from '../../config/runtimePaths.js'
import { captureCredentialGeneration } from '../../config/envBootstrap.js'
import { connectionModelSelector } from '../../config/connectionModelPolicy.js'
import { checkSelectedConnection, connectionStatus, type SelectionSession } from '../../services/connectionSettings.js'
import { hasAuthenticatedSetupMetadata, setupMetadataEndpoint } from '../../services/providerSetupCatalog.js'
import { isProviderId } from '../../runners/providerRegistry.js'
import { featuredServices } from '../../services/providerLabels.js'

type ConnectionStatus = ReturnType<typeof connectionStatus>
type CheckResult = Awaited<ReturnType<typeof checkSelectedConnection>>
type Readiness = 'setup' | 'missing' | 'blocked' | 'offline' | 'checking' | 'rejected' | 'unknown' | 'accepted' | 'local' | 'unverified'

interface Selection {
  session: SelectionSession
  root: string
  status: ConnectionStatus
  modelMatches: boolean
  credential?: ReturnType<typeof captureCredentialGeneration>
}

// Historical evidence about a named route only. Never persist a key, a key
// fingerprint, a request, or permission to send. File contents are never read.
function replyHistory(selected: Selection, event?: 'reply' | 'reject'): string | undefined {
  const { status } = selected
  if (status.provider !== 'command-code' || !status.connection ||
      (status.endpoint !== 'provider default' && status.endpoint !== setupMetadataEndpoint(status.provider))) return
  try {
    const id = createHash('sha256').update(JSON.stringify([status.provider, status.connection, status.endpoint,
      status.resolvedModel ?? status.model, status.credential.source, status.credential.variable])).digest('hex')
    const file = join(resolveRuntimeUserStateRoot(), 'route-' + id + '.stamp')
    if (event) {
      const tmp = file + '.' + randomUUID()
      writeFileSync(tmp, event === 'reply' ? '1' : '', { flag: 'wx', mode: 0o600 })
      renameSync(tmp, file)
    }
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size !== 1 || stat.mtimeMs > Date.now() + 1000) return
    return stat.mtime.toISOString().slice(0, 10)
  } catch {
    // A missing or read-only state directory must never block the conversation.
    return
  }
}

function matchesRoute(previous: Selection, next: Selection): boolean {
  return previous.status.connection === next.status.connection &&
    previous.status.provider === next.status.provider &&
    previous.status.endpoint === next.status.endpoint &&
    previous.status.credential.required === next.status.credential.required &&
    previous.status.credential.variable === next.status.credential.variable &&
    previous.credential?.isCurrent() !== false
}

function matchesSelection(previous: Selection, next: Selection): boolean {
  return matchesRoute(previous, next) && previous.root === next.root &&
    previous.status.model === next.status.model && previous.status.resolvedModel === next.status.resolvedModel &&
    previous.status.reason === next.status.reason && previous.modelMatches === next.modelMatches
}

/** In-memory readiness for the selected terminal route. Presence alone never validates a hosted key. */
export class InteractiveConnectionReadiness {
  private selection: Selection | undefined
  private state: Readiness = 'setup'
  private previousReply: string | undefined
  private lastReply?: Selection
  private repair: string | undefined
  private readonly rejections = new Map<string | null, { selection: Selection; command: string; inference: boolean }>()

  constructor(
    private readonly getSelection: () => { session: SelectionSession; root: string; activeModel: string | undefined },
    private readonly onChange: () => void,
    private readonly repairShortcut = 'Ctrl+P',
  ) {}

  get needsSetup(): boolean { return this.state === 'setup' }

  get accountLabel(): string {
    const status = this.selection?.status
    if (!status?.connection || !status.provider || !isProviderId(status.provider)) return ''
    const service = featuredServices.get(status.provider) ?? status.provider
    return status.connection === status.provider ? service : service + ' · ' + status.connection
  }

  get canSend(): boolean {
    return this.state === 'accepted' || this.state === 'local' || this.state === 'unverified'
  }

  /** A delayed guide choice cannot authorize a different selection. */
  continuation(): (() => boolean) | undefined {
    const selected = this.selection
    if (!selected || this.state !== 'unknown') return undefined
    return () => this.isCurrent(selected) && this.continueUnverified()
  }

  /** Exact existing credential command for the blocked selection. */
  get repairCommand(): string | undefined {
    return this.state === 'missing' ? '/provider key' : this.state === 'rejected' ? this.repair : undefined
  }

  get prompt(): string {
    if (this.canSend) return 'Input › '
    if (this.state === 'setup') return 'Setup › '
    return this.state === 'checking' ? 'Checking connection › ' : 'Connection › '
  }

  get label(): string {
    switch (this.state) {
      case 'setup': return 'Setup required'
      case 'missing': return 'Credential missing'
      case 'blocked': return 'Connection blocked'
      case 'offline': return 'Offline'
      case 'checking': return 'Checking authentication'
      case 'rejected': return 'Authentication rejected'
      case 'unknown': return this.previousReply ? 'Last reply ' + this.previousReply + ' · Key unchecked' : 'Authentication unverified'
      case 'unverified': return this.lastReply && this.lastReply === this.selection
        ? 'Connected this session' : 'Authentication unverified'
      case 'accepted': return 'Authentication accepted'
      case 'local': return 'Local route selected'
    }
  }

  /** One actionable line for the hosted welcome, without command syntax. */
  get guideSummary(): string {
    switch (this.state) {
      case 'unknown': return this.previousReply
        ? 'Last reply ' + this.previousReply + ' UTC. Confirm before sending.'
        : 'Key not checked. Choose whether to send this session.'
      case 'missing': return 'Add a key for this connection.'
      case 'blocked': return 'Choose a different model or account.'
      case 'offline': return 'Offline. Choose a local provider.'
      case 'setup': return 'Press Enter to connect. Your request stays here.'
      case 'rejected': return this.message.split('. ')[0] ?? this.label
      default: return this.label
    }
  }

  get message(): string {
    switch (this.state) {
      case 'setup': return 'Choose a provider and default model with /setup or select a saved account with /provider use. /help and /exit are available.'
      case 'missing': return `The selected connection needs a credential. Press ${this.repairShortcut} to open masked entry and keep your draft, or use /provider key or /setup.`
      case 'blocked': return 'Choose a usable model on the selected account with /model use or /setup. See /provider status.'
      case 'offline': return 'Offline mode blocks the selected hosted connection. Use /provider use to choose a local route.'
      case 'checking': return 'Checking provider authentication using metadata only. /help and /exit are available.'
      case 'rejected': {
        const inference = this.rejections.get(this.selection?.status.connection ?? null)?.inference
        const reason = inference ? 'The provider rejected the authentication of a sent request.' : 'Provider authentication was rejected.'
        return `${reason} Press ${this.repairShortcut} to open masked entry and keep your draft, or use ${this.repair ?? '/provider key'} or /setup.`
      }
      case 'unknown': return 'Authentication is unverified. Use /provider check to check again, /provider continue to proceed unverified, or /setup.'
      case 'unverified': return 'Proceeding with authentication unverified.'
      case 'accepted': return 'Authentication accepted by the metadata endpoint. Model access and inference remain unverified.'
      case 'local': return 'Local route selected. Babel has not contacted the local server.'
    }
  }

  private read(): Selection | undefined {
    try {
      const { session, root, activeModel } = this.getSelection()
      const status = connectionStatus(session, root)
      const variable = status.credential.variable
      const account = status.connection
      const modelMatches = Boolean(account && activeModel && [status.model, status.resolvedModel]
        .some(model => model !== null && connectionModelSelector(account, model) === activeModel))
      return { session, root, status, modelMatches, ...(status.credential.required && variable
        ? { credential: captureCredentialGeneration(process.env, variable) } : {}) }
    } catch {
      // An unavailable configured selection must keep setup and recovery usable.
      return undefined
    }
  }

  private show(state: Readiness): void {
    if (state === this.state) return
    this.state = state
    this.onChange()
  }

  /** Refresh local prerequisites and start at most one bounded probe per effective selection. */
  refresh(): void {
    const next = this.read()
    if (next && this.selection && matchesSelection(this.selection, next)) return
    this.selection = next
    this.previousReply = undefined
    const status = next?.status
    if (!next || !status || status.reason === 'setup_required') return this.show('setup')
    if (status.reason === 'offline_blocked') return this.show('offline')
    if (status.reason === 'credential_missing') return this.show('missing')
    if (status.reason !== 'ready_unverified' || !next.modelMatches) return this.show('blocked')
    const rejected = this.rejections.get(status.connection)
    if (rejected && matchesRoute(rejected.selection, next)) {
      this.repair = rejected.command
      return this.show('rejected')
    }
    if (status.offline.provider_local && !status.credential.required) return this.show('local')
    const provider = status.provider
    if (!provider || !isProviderId(provider) || status.authorityConformance !== 'certified' ||
        !hasAuthenticatedSetupMetadata(provider) || !status.credential.required ||
        (status.endpoint !== 'provider default' && status.endpoint !== setupMetadataEndpoint(provider))) {
      this.previousReply = replyHistory(next)
      return this.show('unknown')
    }

    this.show('checking')
    void checkSelectedConnection(next.session, next.root, process.env, () => this.isCurrent(next))
      .then(result => {
        if (!this.isCurrent(next)) return
        if (result.status === 'superseded' && this.state === 'checking') this.show('unknown')
        else this.recordCheck(result)
      },
        () => { if (this.isCurrent(next)) this.show('unknown') })
  }

  private isCurrent(selection: Selection): boolean {
    const next = this.read()
    return selection === this.selection && next !== undefined && matchesSelection(selection, next)
  }

  /** Adopt an explicit metadata check only for the current route and credential. */
  recordCheck(result: CheckResult): void {
    const selected = this.selection
    if (!selected || !this.isCurrent(selected) || result.status === 'superseded' ||
        result.connection !== selected.status.connection || result.provider !== selected.status.provider ||
        selected.status.reason !== 'ready_unverified' || !selected.modelMatches || this.state === 'local') return
    if (result.status === 'authenticated') {
      const rejection = this.rejections.get(selected.status.connection)
      if (rejection?.inference && matchesRoute(rejection.selection, selected)) return
      this.rejections.delete(selected.status.connection)
      this.repair = undefined
      this.show('accepted')
    } else if (result.status === 'rejected') {
      this.reject(selected)
    } else if (result.status === 'public_catalog' && this.canSend) {
      // A public list neither verifies a key nor revokes the same route's consent.
      return
    } else if (this.state !== 'rejected') {
      this.show(result.status === 'offline' ? 'offline' : 'unknown')
    }
  }

  private reject(selection: Selection, inference = false): void {
    delete this.lastReply
    this.previousReply = undefined
    replyHistory(selection, 'reject')
    const source = selection.credential?.source
    const session = source === 'environment' || source === 'opted_in_project' || source === 'legacy_profile' || source === 'session'
    this.repair = session ? '/provider key --session' : '/provider key'
    const previous = this.rejections.get(selection.status.connection)
    this.rejections.set(selection.status.connection, {
      selection, command: this.repair,
      inference: inference || Boolean(previous?.inference && matchesRoute(previous.selection, selection)),
    })
    this.show('rejected')
  }

  /** Display evidence only. Never enable a route or clear a rejection here. */
  captureReply() {
    const selected = this.selection
    if (!selected || this.state !== 'unverified') return undefined
    return (route: { connection: string | null; provider: string | null; sentModel: string | null; observedModel: string | null; offline: boolean }) => {
      if (this.state !== 'unverified' || !this.isCurrent(selected) || route.offline ||
          route.connection !== selected.status.connection || route.provider !== selected.status.provider ||
          !route.sentModel || route.sentModel !== route.observedModel ||
          route.sentModel !== (selected.status.resolvedModel ?? selected.status.model)) return
      this.previousReply = replyHistory(selected, 'reply')
      this.lastReply = selected
      this.onChange()
    }
  }

  /** Bind a runtime 401 to the selected credential that was admitted for this turn. */
  captureRejection(): (route: { connection: string | null; provider: string | null }) => void {
    const selected = this.selection
    return route => {
      if (selected && this.isCurrent(selected) && selected.status.credential.required &&
          route.connection === selected.status.connection && route.provider === selected.status.provider) {
        this.reject(selected, true)
      }
    }
  }

  /** Explicitly opt into the current unknown route. A known rejection cannot be bypassed. */
  continueUnverified(): boolean {
    this.refresh()
    if (this.state !== 'unknown') return false
    this.show('unverified')
    return true
  }
}
