import { assertOfflineEndpointAllowed, assertOfflineProviderAllowed } from '../config/offlineMode.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { availableModels, PlanRunner, resource } from './chatgptPlan.js'

const issuer = 'https://auth.openai.com'
const dynamic = 'dynamic_agent_client'
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const random = (): string => randomBytes(32).toString('base64url')
const hash = (value: string): string => createHash('sha256').update(value).digest('base64url')
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'))

type Registration = { host: string, client?: string, subjectHash?: string }
const validClient = (id: string): boolean => /^oaiapp_[a-zA-Z0-9_-]{1,200}$/.test(id)

/** Only public registration metadata survives process exit. */
async function registration(path: string): Promise<Registration> {
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'))
    if (!/^urn:uuid:[a-f0-9-]{36}$/.test(saved.host) ||
        (saved.client !== undefined && (!validClient(saved.client) || !saved.subjectHash))) throw new Error()
    return saved
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Invalid Babel registration.')
    const fresh = { host: 'urn:uuid:' + randomUUID() }
    await writeFile(path, JSON.stringify(fresh), { flag: 'wx', mode: 0o600 })
    return fresh
  }
}

export function acceptCallback(url: URL, state: string, known?: string): { code: string, client: string } {
  const q = url.searchParams
  const client = q.get('client_id') ?? known ?? ''
  const code = q.get('code')
  if (q.has('error') || q.get('state') !== state || !code || !validClient(client) || (known && client !== known) ||
    ['state', 'code', 'client_id'].some(key => q.getAll(key).length > 1)) throw new Error('Authorization rejected.')
  return { code, client }
}

async function authorize(saved: Registration, show: (url: string) => void) {
  const state = random(), nonce = random(), verifier = random(), start = '/' + random()
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback unavailable.')
  const host = '127.0.0.1:' + address.port
  const origin = 'http://' + host
  const redirect = origin + '/auth/callback'
  const query = new URLSearchParams({
    client_id: saved.client ?? dynamic, ...(!saved.client ? { agent_name_hint: 'Babel' } : {}),
    ext_agent_host_id: saved.host, response_type: 'code', redirect_uri: redirect, scope, resource,
    state, nonce, code_challenge_method: 'S256', code_challenge: hash(verifier),
  })
  try {
    const result = await new Promise<{ code: string, client: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Sign-in timed out.')), 600000)
      server.once('close', () => clearTimeout(timer))
      server.on('request', (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.setHeader('Content-Type', 'text/plain')
        if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith('/')) {
          res.writeHead(400).end()
          return
        }
        if (req.url === start) {
          res.writeHead(302, { Location: issuer + '/api/accounts/authorize?' + query.toString() }).end()
          return
        }
        if (!req.url.startsWith('/auth/callback?')) { res.writeHead(404).end(); return }
        try {
          const url = new URL(req.url, origin)
          if (url.searchParams.get('state') !== state) { res.writeHead(400).end(); return }
          const result = acceptCallback(url, state, saved.client)
          res.end('Return to Babel to check sign-in and available models.')
          resolve(result)
        } catch { res.writeHead(400).end('Sign-in declined.'); reject(new Error('Sign-in declined.')) }
      })
      show(origin + start)
    })
    return { ...result, verifier, nonce, redirect }
  } finally {
    server.close()
    server.closeIdleConnections()
  }
}

export interface ChatGPTSession {
  models: string[]
  connect(model: string, calls: number): PlanRunner
}

/** Direct open-source ChatGPT plan flow. No API key, proxy, token file or fallback. */
export async function signIn(show: (url: string) => void): Promise<ChatGPTSession> {
  assertOfflineProviderAllowed('openai', resource)
  const dir = join(homedir(), '.babel', 'chatgpt-plan')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'registration.json')
  const saved = await registration(file)
  const { code, client, verifier, nonce, redirect } = await authorize(saved, show)
  assertOfflineEndpointAllowed(issuer)
  const grant = await fetch(issuer + '/api/accounts/oauth/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client, code,
      redirect_uri: redirect, code_verifier: verifier, resource }),
  })
  if (!grant.ok) throw new Error('Authorization unsuccessful.')
  const tokens = await grant.json() as Record<string, unknown>
  if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string' || !tokens.access_token ||
      typeof tokens.scope !== 'string' ||
      typeof tokens.expires_in !== 'number' || !(tokens.expires_in > 0) ||
      String(tokens.token_type).toLowerCase() !== 'bearer') throw new Error('No ChatGPT plan grant.')
  const { payload } = await jwtVerify(tokens.id_token, keys, {
    issuer, audience: client, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce', 'iat'],
  })
  if (!payload.sub || payload.nonce !== nonce || (payload.azp && payload.azp !== client) ||
    (saved.client && hash(payload.sub) !== saved.subjectHash)) throw new Error('Identity mismatch.')
  if (!saved.client) await writeFile(file, JSON.stringify({ host: saved.host, client, subjectHash: hash(payload.sub) }), { mode: 0o600 })
  if (!tokens.scope.split(' ').includes('chatgpt.tokens.use.direct')) throw new Error('No ChatGPT plan grant.')
  const expires = Date.now() + tokens.expires_in * 1000
  const authorization = 'Bearer ' + tokens.access_token
  assertOfflineEndpointAllowed(resource)
  const response = await fetch(resource + '/models', {
    headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error('Account model catalog unavailable.')
  const models = availableModels(await response.json())
  return {
    models: [...models],
    connect(model, calls) {
      if (!models.includes(model)) throw new Error('Model not listed for this account.')
      return new PlanRunner(model, async (body, signal) => {
        return fetch(resource + '/responses', {
          method: 'POST', body, signal, redirect: 'error',
          headers: { authorization, 'content-type': 'application/json', accept: 'text/event-stream' },
        })
      }, calls, () => {
        assertOfflineEndpointAllowed(resource)
        return Date.now() < expires - 30000
      })
    },
  }
}
