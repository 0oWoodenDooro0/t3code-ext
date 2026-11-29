const VALID_STATUSES = new Set([
  'idle',
  'working',
  'waiting_approval',
  'waiting_input',
  'error',
  'completed',
]);

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function clampRatio(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  return Math.max(0, Math.min(1, num));
}

function normalizeStatus(rawStatus) {
  if (typeof rawStatus !== 'string') {
    return 'idle';
  }
  const lowered = rawStatus.trim().toLowerCase();
  if (VALID_STATUSES.has(lowered)) {
    return lowered;
  }
  if (lowered === 'running' || lowered === 'in_progress' || lowered === 'starting' || lowered === 'queued') {
    return 'working';
  }
  if (lowered === 'approval_required' || lowered === 'needs_approval' || lowered === 'pending_approval') {
    return 'waiting_approval';
  }
  if (lowered === 'needs_input' || lowered === 'pending_input' || lowered === 'waiting') {
    return 'waiting_input';
  }
  if (lowered === 'failed' || lowered === 'crashed') {
    return 'error';
  }
  if (lowered === 'done' || lowered === 'succeeded' || lowered === 'finished') {
    return 'completed';
  }
  return 'idle';
}

function formatSubagentName(sub, index) {
  for (const candidate of [sub?.name, sub?.title, sub?.label]) {
    if (typeof candidate !== 'string') {
      continue;
    }
    const trimmed = candidate.trim();
    if (!trimmed || /^(?:node|thread|provider-thread):/i.test(trimmed)) {
      continue;
    }
    return trimmed.length > 42 ? `${trimmed.slice(0, 41)}…` : trimmed;
  }
  return `Subagent #${index + 1}`;
}

function extractModel(snapshot, domSignals) {
  const sessionPayload = parseJsonSafe(snapshot?.session?.payload_json);
  const threadPayload = parseJsonSafe(snapshot?.thread?.payload_json);
  return (
    snapshot?.session?.model ??
    sessionPayload?.model ??
    sessionPayload?.modelSelection?.model ??
    snapshot?.thread?.model ??
    threadPayload?.model ??
    domSignals?.model ??
    null
  );
}

function extractProvider(snapshot, domSignals) {
  const sessionPayload = parseJsonSafe(snapshot?.session?.payload_json);
  return (
    snapshot?.session?.provider_name ??
    snapshot?.session?.provider ??
    sessionPayload?.provider ??
    snapshot?.thread?.provider ??
    domSignals?.provider ??
    null
  );
}

function createEmptyState() {
  return {
    status: 'idle',
    provider: null,
    model: null,
    threadId: null,
    contextUsageRatio: 0,
    compacting: false,
    subagents: [],
  };
}

/**
 * Read-only Agent State Service synthesizing active thread status, provider/model
 * identity, context usage, compacting flag, and subagent states from T3StateReader
 * and browser DOM signals.
 */
export class AgentStateService {
  #stateReader;
  #threadId;
  #logger;
  #domSignals = {};
  #lastSnapshot = null;
  #currentState = createEmptyState();
  #listeners = new Set();

  constructor({ stateReader, threadId = null, logger = console } = {}) {
    this.#stateReader = stateReader ?? null;
    this.#threadId = threadId;
    this.#logger = logger;
  }

  getState() {
    return structuredClone(this.#currentState);
  }

  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new Error('AgentStateService.subscribe requires a listener function');
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  updateDomSignals(signals = {}) {
    if (signals && typeof signals === 'object' && !Array.isArray(signals)) {
      this.#domSignals = { ...this.#domSignals, ...signals };
    }
    return this.#recomputeAndNotify();
  }

  async refresh() {
    if (!this.#stateReader) {
      this.#lastSnapshot = null;
      return this.#recomputeAndNotify();
    }

    try {
      let targetThreadId = this.#threadId ?? this.#domSignals.threadId ?? null;
      if (!targetThreadId && typeof this.#stateReader.listActiveThreads === 'function') {
        const active = this.#stateReader.listActiveThreads({ limit: 1 });
        targetThreadId = active?.[0]?.thread_id ?? null;
      }

      this.#lastSnapshot = targetThreadId
        ? await this.#stateReader.getThreadSnapshot(targetThreadId)
        : null;
    } catch (error) {
      this.#lastSnapshot = null;
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'AgentStateService',
        message: 'Failed reading thread state from T3StateReader',
        error: error.message,
      });
    }

    return this.#recomputeAndNotify();
  }

  #synthesize() {
    const snapshot = this.#lastSnapshot;
    const dom = this.#domSignals;

    const threadId = snapshot?.thread?.thread_id ?? this.#threadId ?? dom.threadId ?? null;
    const provider = extractProvider(snapshot, dom);
    const model = extractModel(snapshot, dom);

    const latestRun = Array.isArray(snapshot?.runs) && snapshot.runs.length > 0
      ? snapshot.runs[snapshot.runs.length - 1]
      : null;

    let status = normalizeStatus(latestRun?.status ?? snapshot?.thread?.status);
    if (dom.waitingApproval) {
      status = 'waiting_approval';
    } else if (dom.waitingInput) {
      status = 'waiting_input';
    } else if (dom.error) {
      status = 'error';
    } else if (dom.isStreaming) {
      status = 'working';
    } else if (typeof dom.statusHint === 'string' && VALID_STATUSES.has(dom.statusHint)) {
      status = dom.statusHint;
    }

    const compacting = Boolean(
      dom.compacting ||
      String(latestRun?.phase ?? latestRun?.status ?? '').toLowerCase().includes('compact'),
    );

    let rawRatio = dom.contextUsageRatio;
    if (rawRatio === undefined && snapshot?.session) {
      const used = Number(snapshot.session.context_tokens ?? snapshot.session.input_tokens);
      const limit = Number(snapshot.session.context_window ?? snapshot.session.max_tokens);
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        rawRatio = used / limit;
      }
    }
    const contextUsageRatio = clampRatio(rawRatio ?? 0);

    const subagents = Array.isArray(snapshot?.subagents)
      ? snapshot.subagents.map((sub, index) => ({
          id: String(sub.subagent_id ?? sub.child_thread_id ?? sub.conversationId ?? `sub-${index + 1}`),
          name: formatSubagentName(sub, index),
          status: normalizeStatus(sub.status),
        }))
      : [];

    return {
      status,
      provider,
      model,
      threadId,
      contextUsageRatio,
      compacting,
      subagents,
    };
  }

  #recomputeAndNotify() {
    this.#currentState = this.#synthesize();
    const copy = this.getState();
    for (const listener of this.#listeners) {
      try {
        listener(copy);
      } catch (error) {
        this.#logger?.warn?.({
          status: 'DEGRADED',
          component: 'AgentStateService',
          message: 'AgentStateService listener threw an error',
          error: error.message,
        });
      }
    }
    return copy;
  }
}
