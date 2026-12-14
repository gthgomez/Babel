import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { ChatEngine } from '../agent/chatEngine.js';
import {
  mintDesktopControllerClientId,
  mintDesktopControllerProofKey,
} from './desktopControllerAuth.js';
import { BridgeServer } from './sessionServer.js';
import { assertResumeRouteCompatible, executeSharedProtocolHostRun } from './sharedProtocolHostRun.js';

const TOKEN = 'resume-route-token';

describe('shared host-run resume route compatibility', () => {
  let server: BridgeServer;
  let tmp: string;
  let port = 0;
  const desktopId = mintDesktopControllerClientId();
  const desktopProofKey = mintDesktopControllerProofKey();

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'babel-resume-route-'));
    server = new BridgeServer({
      executionProfile: 'safe_repo',
      authToken: TOKEN,
      allowedWorkspaceRoot: tmp,
      allowedOrigins: ['http://127.0.0.1:*', 'http://localhost:*'],
      enforceControlLease: true,
      desktopControllerClientId: desktopId,
      desktopControllerProofKey: desktopProofKey,
      engineFactory: (descriptor) => {
        const engine = new ChatEngine({ inferenceOwner: 'external-harness',
          task: 'resume-route',
          projectRoot: descriptor.projectRoot,
          executionProfile: 'chat',
        });
        engine.submitMessageStream = async function* () {
          yield {
            type: 'done',
            answer: 'ok',
            usage: {
              totalCostUSD: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              totalTokens: 0,
              modelBreakdown: {},
            },
          };
        } as ChatEngine['submitMessageStream'];
        return engine;
      },
    });
    await server.start(0);
    port = server.port;
  });

  after(async () => {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('allows production-style second turn when model and provider match the saved thread route', async () => {
    const events: Record<string, unknown>[] = [];
    const route = { provider: 'openrouter', model: 'deepseek/fixture', executionProfile: 'safe_repo' };
    const firstCode = await executeSharedProtocolHostRun(
      {
        port,
        projectRoot: tmp,
        task: 'first',
        runId: 'resume-route-1',
        desktopClientId: desktopId,
        desktopProofKey,
        ...route,
      },
      (event) => events.push(event),
    );
    assert.equal(firstCode, 0);
    const threadId = String(
      (events.find((e) => e.type === 'run_complete') as { result?: { session_id?: string } })
        ?.result?.session_id ?? '',
    );
    assert.ok(threadId);

    const secondEvents: Record<string, unknown>[] = [];
    const secondCode = await executeSharedProtocolHostRun(
      {
        port,
        projectRoot: tmp,
        task: 'second',
        runId: 'resume-route-2',
        resumeThreadId: threadId,
        desktopClientId: desktopId,
        desktopProofKey,
        ...route,
      },
      (event) => secondEvents.push(event),
    );
    assert.equal(secondCode, 0);
    assert.equal(
      (secondEvents.find((e) => e.type === 'run_complete') as { result?: { session_id?: string } })
        ?.result?.session_id,
      threadId,
    );
    const methods: string[] = [];
    const rejectedEvents: Record<string, unknown>[] = [];
    const rejectedCode = await executeSharedProtocolHostRun({
      port, projectRoot: tmp, task: 'third', runId: 'resume-route-profile-mismatch',
      resumeThreadId: threadId, desktopClientId: desktopId, desktopProofKey,
      ...route, executionProfile: 'host_native',
      fetchImpl: async (input, init) => {
        if (typeof init?.body === 'string') {
          const body = JSON.parse(init.body) as { method?: string };
          if (body.method) methods.push(body.method);
        }
        return fetch(input, init);
      },
    }, event => rejectedEvents.push(event));
    assert.notEqual(rejectedCode, 0);
    assert.ok(methods.includes('thread.resume'));
    assert.equal(methods.includes('control.acquire'), false, 'mismatched policy cannot take control');
    assert.equal(methods.includes('turn.submit'), false, 'mismatched policy cannot infer or execute');
    assert.match(JSON.stringify(rejectedEvents), /execution profile differs/);
  });

  it('rejects a genuinely different model on resume before host RPC', () => {
    assert.throws(
      () =>
        assertResumeRouteCompatible(
          { provider: 'openrouter', model: 'saved-model' },
          { provider: 'openrouter', model: 'other-model' },
        ),
      /model does not match/,
    );
  });
});
