// License: Apache-2.0 — see LICENSE
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const packageName = 'babel-harness'
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const retryDelaysMs = [5_000, 10_000, 20_000, 40_000, 60_000]
const requestTimeoutMs = 5_000

function isSha512Integrity(value) {
  if (typeof value !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) return false
  const encoded = value.slice('sha512-'.length)
  return Buffer.from(encoded, 'base64').toString('base64') === encoded
}

function releaseIdentity({ version, integrity }) {
  if (typeof version !== 'string' || version !== version.trim() || !stableVersion.test(version)) {
    throw new Error('Supply the exact stable release version, without a tag prefix.')
  }
  if (!isSha512Integrity(integrity)) {
    throw new Error('Supply the promoted archive’s canonical SHA-512 integrity.')
  }
  return { package: packageName, version, expectedIntegrity: integrity }
}

function readFirstAttemptReceipt(path, { runId, tag }) {
  const receipt = JSON.parse(readFileSync(path, 'utf8'))
  if (!receipt || typeof receipt !== 'object') throw new Error('Candidate receipt is not a JSON object.')
  const { version, integrity, sourceSha, tagObjectSha, archive, sha256 } = receipt
  releaseIdentity({ version, integrity })
  if (typeof runId !== 'string' || runId.trim() !== runId || !/^[1-9]\d*$/.test(runId) ||
      receipt.runId !== runId || receipt.runAttempt !== '1') {
    throw new Error('Candidate receipt does not belong to this workflow’s first attempt.')
  }
  if (tag !== `v${version}` || receipt.tag !== tag || archive !== `${packageName}-${version}.tgz` ||
      typeof sourceSha !== 'string' || sourceSha.length !== 40 || !/^[a-f0-9]+$/.test(sourceSha) ||
      typeof tagObjectSha !== 'string' || tagObjectSha.length !== 40 || !/^[a-f0-9]+$/.test(tagObjectSha) ||
      typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/.test(sha256)) {
    throw new Error('Candidate receipt does not record the exact frozen tag and archive.')
  }
  return {
    input: { version, integrity },
    provenance: { runId, tag, tagObjectSha, sourceSha, archive, archiveSha256: sha256 },
  }
}

async function readRegistryVersion(version, fetchVersion) {
  const url = `https://registry.npmjs.org/${packageName}/${version}`
  try {
    const response = await fetchVersion(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      return { reason: response.status === 404 ? 'version_not_visible' : 'registry_unavailable' }
    }
    const metadata = await response.json()
    if (metadata?.name !== packageName || metadata.version !== version || !isSha512Integrity(metadata.dist?.integrity)) {
      return { reason: 'metadata_incomplete' }
    }
    return { integrity: metadata.dist.integrity }
  } catch {
    return { reason: 'registry_unavailable' }
  }
}

/** Reconcile the exact immutable version using bounded public registry reads. */
export async function reconcileNpmPublication(input, { fetchVersion = globalThis.fetch, sleep = delay } = {}) {
  const identity = releaseIdentity(input)
  let lastObservation
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) await sleep(retryDelaysMs[attempt - 1])
    const observation = await readRegistryVersion(identity.version, fetchVersion)
    if ('integrity' in observation) {
      return {
        ...identity,
        status: observation.integrity === identity.expectedIntegrity ? 'verified_available' : 'integrity_conflict',
        observedIntegrity: observation.integrity,
        attempts: attempt + 1,
      }
    }
    lastObservation = observation.reason
  }
  return { ...identity, status: 'visibility_pending', lastObservation, attempts: retryDelaysMs.length + 1 }
}

function report(record) {
  console.log(JSON.stringify(record))
  const { status, version, expectedIntegrity } = record
  const resume = `node tools/reconcile-npm-publication.mjs --version ${version} --integrity ${expectedIntegrity}`
  const summary = {
    submission_accepted: 'npm accepted the upload. Registry visibility and integrity are awaiting verification.',
    visibility_pending: 'Registry visibility remains pending after bounded reads. Resume with the read-only observer.',
    verified_available: 'The exact version is visible and its registry integrity matches the promoted archive.',
    integrity_conflict: 'The exact published version reports different immutable integrity. Investigate the conflict.',
  }[status]
  if (status === 'visibility_pending') console.warn(`::warning::${summary}\n${resume}`)
  if (status === 'integrity_conflict') console.error(`::error::${summary}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    const details = record.observedIntegrity ? `\nObserved integrity: \u0060${record.observedIntegrity}\u0060\n` : ''
    const recovery = status === 'submission_accepted' || status === 'visibility_pending' ? `\nRead-only recheck: \u0060${resume}\u0060\n` : ''
    const provenance = record.runId ? `\nFirst-attempt candidate from run ${record.runId}: \u0060${record.archive}\u0060, SHA-256 \u0060${record.archiveSha256}\u0060, source \u0060${record.sourceSha}\u0060\n` : ''
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### npm ${packageName}@${version} — ${status}\n\n${summary}\n\nExpected integrity: \u0060${expectedIntegrity}\u0060\n${provenance}${details}${recovery}`)
    } catch {
      console.warn('::warning::Could not write the npm observation summary. The exact result is recorded in the step log.')
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      version: { type: 'string' },
      integrity: { type: 'string' },
      receipt: { type: 'string' },
      'run-id': { type: 'string' },
      tag: { type: 'string' },
      'submission-accepted': { type: 'boolean' },
    } })
    if ((values.receipt !== undefined && (values.version !== undefined || values.integrity !== undefined)) ||
        (values.receipt === undefined && (values.tag !== undefined || values['run-id'] !== undefined))) {
      throw new Error('Supply either the first-attempt receipt with run ID and tag or the exact version and integrity.')
    }
    const { input, provenance } = values.receipt === undefined
      ? { input: values }
      : readFirstAttemptReceipt(values.receipt, { runId: values['run-id'], tag: values.tag })
    if (values['submission-accepted']) report({ ...releaseIdentity(input), ...provenance, status: 'submission_accepted' })
    const result = await reconcileNpmPublication(input)
    report({ ...result, ...provenance })
    if (result.status === 'integrity_conflict') process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
