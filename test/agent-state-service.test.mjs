import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentStateService } from '../src/agent/agent-state-service.mjs';

test('AgentStateService synthesizes normalized state from T3StateReader snapshot', async () => {
  const fakeReader = {
    listActiveThreads: () => [{ thread_id: 'thread-1' }],
    getThreadSnapshot: async (threadId) => ({
      thread: { thread_id: threadId, title: 'Main Task' },
      session: {
        provider_name: 'antigravity',
        payload_json: JSON.stringify({ model: 'gemini-2.5-pro' }),
      },
      runs: [{ run_id: 'run-1', status: 'running' }],
      subagents: [
        { subagent_id: 'sub-1', title: 'Codebase Explorer', status: 'running' },
        { child_thread_id: 'sub-2', label: 'node:internal-noise', status: 'completed' },
      ],
    }),
  };

  const service = new AgentStateService({ stateReader: fakeReader });
  const state = await service.refresh();

  assert.equal(state.threadId, 'thread-1');
  assert.equal(state.status, 'working');
  assert.equal(state.provider, 'antigravity');
  assert.equal(state.model, 'gemini-2.5-pro');
  assert.equal(state.contextUsageRatio, 0);
  assert.equal(state.compacting, false);
  assert.deepEqual(state.subagents, [
    { id: 'sub-1', name: 'Codebase Explorer', status: 'working' },
    { id: 'sub-2', name: 'Subagent #2', status: 'completed' },
  ]);
});

test('AgentStateService merges DOM signals, clamps contextUsageRatio, and notifies subscribers', async () => {
  const fakeReader = {
    listActiveThreads: () => [{ thread_id: 'thread-2' }],
    getThreadSnapshot: async () => ({
      thread: { thread_id: 'thread-2' },
      session: { provider_name: 'claude', model: 'claude-sonnet-4' },
      runs: [{ run_id: 'run-1', status: 'completed' }],
      subagents: [],
    }),
  };

  const service = new AgentStateService({ stateReader: fakeReader });
  const received = [];
  const unsubscribe = service.subscribe((snapshot) => {
    received.push(snapshot);
  });

  await service.refresh();
  assert.equal(received.at(-1).status, 'completed');

  const updated = service.updateDomSignals({
    waitingApproval: true,
    contextUsageRatio: 1.4,
    compacting: true,
  });

  assert.equal(updated.status, 'waiting_approval');
  assert.equal(updated.contextUsageRatio, 1);
  assert.equal(updated.compacting, true);
  assert.equal(received.length, 2);

  unsubscribe();
  service.updateDomSignals({ waitingApproval: false, waitingInput: true });
  assert.equal(received.length, 2);
});

test('AgentStateService degrades cleanly when stateReader throws or returns null', async () => {
  const warnings = [];
  const fakeReader = {
    listActiveThreads: () => {
      throw new Error('SQLite busy');
    },
    getThreadSnapshot: async () => null,
  };

  const service = new AgentStateService({
    stateReader: fakeReader,
    logger: { warn: (entry) => warnings.push(entry) },
  });

  const state = await service.refresh();
  assert.equal(state.status, 'idle');
  assert.equal(state.provider, null);
  assert.equal(state.model, null);
  assert.equal(state.threadId, null);
  assert.equal(state.contextUsageRatio, 0);
  assert.equal(state.compacting, false);
  assert.deepEqual(state.subagents, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].status, 'DEGRADED');
});
