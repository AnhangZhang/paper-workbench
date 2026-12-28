// Local Antigravity CLI (agy acp --stdio) client for Paper Bilingual Workbench.
// Runs in a locked-down sandbox directory with all tool/permission requests rejected.

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_AGY_MODEL = 'gemini-4-neon-low';

const EFFORT_LABELS = {
  low: 'Low（快速）',
  medium: 'Medium（均衡）',
  high: 'High（深度推理）',
  xhigh: 'XHigh（极高推理）',
  max: 'Max（最大推理）',
  default: '内置编排（自适应）',
};

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];

/**
 * Parses `session/new` metadata from `agy acp` into structured model families and reasoning levels.
 */
export function parseAcpModelCatalog(sessRes = {}) {
  const rawModels = Array.isArray(sessRes?.models?.availableModels) ? sessRes.models.availableModels : [];
  const availableModels = rawModels
    .map(m => ({
      modelId: String(m?.modelId || '').trim(),
      name: String(m?.name || m?.modelId || '').trim(),
    }))
    .filter(m => m.modelId);

  const byId = new Map(availableModels.map(m => [m.modelId, m]));
  const configOpts = Array.isArray(sessRes?.configOptions) ? sessRes.configOptions : [];
  const modelOpt = configOpts.find(o => o?.id === 'model');

  const coveredIds = new Set();
  const families = [];

  const registerFamily = (familyId, familyName) => {
    const efforts = [];
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const candidateId = `${familyId}-${effort}`;
      const hit = byId.get(candidateId);
      if (hit) {
        coveredIds.add(candidateId);
        efforts.push({
          effort,
          label: EFFORT_LABELS[effort] || effort,
          modelId: hit.modelId,
          modelName: hit.name,
        });
      }
    }
    const exactHit = byId.get(familyId);
    if (exactHit && !coveredIds.has(familyId)) {
      coveredIds.add(familyId);
      efforts.push({
        effort: 'default',
        label: EFFORT_LABELS.default,
        modelId: exactHit.modelId,
        modelName: exactHit.name,
      });
    }
    if (efforts.length > 0) {
      efforts.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
      const defaultEffort = efforts.find(e => e.effort === 'high')?.effort
        || efforts.find(e => e.effort === 'medium')?.effort
        || efforts[0].effort;
      families.push({
        familyId,
        familyName,
        defaultEffort,
        efforts,
      });
    }
  };

  if (Array.isArray(modelOpt?.options)) {
    for (const opt of modelOpt.options) {
      const val = String(opt?.value || '').trim();
      const name = String(opt?.name || val).trim();
      if (val) registerFamily(val, name);
    }
  }

  // Group any remaining models returned in availableModels so zero catalog models are hidden.
  const extraGroups = new Map();
  for (const m of availableModels) {
    if (coveredIds.has(m.modelId)) continue;
    const match = m.modelId.match(/^(.*)-(low|medium|high|xhigh|max)$/);
    if (match) {
      const famId = match[1];
      const baseName = m.name.replace(/\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim() || famId;
      if (!extraGroups.has(famId)) extraGroups.set(famId, baseName);
    } else {
      extraGroups.set(m.modelId, m.name);
    }
  }
  for (const [famId, famName] of extraGroups.entries()) {
    registerFamily(famId, famName);
  }

  const defaultFamily = families.find(f => f.familyId === 'gemini-4-neon') || families[0] || null;
  const defaultEffort = defaultFamily?.defaultEffort || '';
  const defaultModelId = defaultFamily?.efforts.find(e => e.effort === defaultEffort)?.modelId
    || sessRes?.models?.currentModelId
    || availableModels[0]?.modelId
    || '';

  return {
    availableModels,
    families,
    defaultFamilyId: defaultFamily?.familyId || '',
    defaultReasoningEffort: defaultEffort,
    defaultModelId,
    tier: sessRes?._meta?.antigravity?.tier?.name || '',
  };
}

/**
 * Validates and resolves user-selected (familyId, reasoningEffort) or explicit modelId against the live catalog.
 * Never silently falls back to an unrequested model.
 */
export function resolveCatalogModelSelection(catalog, {familyId = '', reasoningEffort = '', modelId = ''} = {}) {
  const models = Array.isArray(catalog?.availableModels) ? catalog.availableModels : [];
  const families = Array.isArray(catalog?.families) ? catalog.families : [];
  if (models.length === 0) {
    throw new Error('当前未读取到可用模型目录，请检查本机 agy 登录状态后刷新目录。');
  }

  if (modelId && String(modelId).trim()) {
    const cleanId = String(modelId).trim();
    const hit = models.find(m => m.modelId === cleanId);
    if (!hit) {
      throw new Error(`所选模型 "${cleanId}" 不在当前可用模型目录中（可选：${models.map(m => m.modelId).join(', ')}）`);
    }
    let matchedFam = null;
    let matchedEff = null;
    for (const fam of families) {
      const eff = fam.efforts.find(e => e.modelId === cleanId);
      if (eff) {
        matchedFam = fam;
        matchedEff = eff;
        break;
      }
    }
    return {
      modelId: hit.modelId,
      modelName: hit.name,
      familyId: matchedFam?.familyId || hit.modelId,
      familyName: matchedFam?.familyName || hit.name,
      reasoningEffort: matchedEff?.effort || reasoningEffort || 'default',
    };
  }

  const targetFamId = String(familyId || catalog.defaultFamilyId || '').trim();
  const fam = families.find(f => f.familyId === targetFamId);
  if (!fam) {
    throw new Error(`未知或不可用的模型系列 "${targetFamId}"（可选：${families.map(f => f.familyId).join(', ')}）`);
  }

  const reqEffort = String(reasoningEffort || fam.defaultEffort || '').trim().toLowerCase();
  const effEntry = fam.efforts.find(e => e.effort === reqEffort)
    || (fam.efforts.length === 1 && fam.efforts[0].effort === 'default' ? fam.efforts[0] : null);
  if (!effEntry) {
    throw new Error(
      `模型 "${fam.familyName}" 不支持推理等级 "${reqEffort}"（支持：${fam.efforts.map(e => e.effort).join(', ')}）`,
    );
  }

  return {
    modelId: effEntry.modelId,
    modelName: effEntry.modelName,
    familyId: fam.familyId,
    familyName: fam.familyName,
    reasoningEffort: effEntry.effort,
  };
}

function makeAbortError(message = 'Translation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Resolves the local Antigravity CLI (`agy`) binary path synchronously without spawning processes.
 */
export function resolveAgyBinary({
  agyBin = null,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy';
  const candidates = [
    agyBin,
    env.PAPER_WORKBENCH_AGY_BIN,
    env.AGY_BIN,
    path.join(homedir, '.gemini', 'bin', exeName),
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Reports whether the local Antigravity CLI is present for Gemini Neon (Low) translation.
 */
export function probeAntigravity({agyBin = null, env = process.env, platform = process.platform, homedir = os.homedir()} = {}) {
  const binPath = resolveAgyBinary({agyBin, env, platform, homedir});
  return {
    available: Boolean(binPath),
    binPath,
    models: [DEFAULT_AGY_MODEL],
    defaultModel: DEFAULT_AGY_MODEL,
    label: 'Gemini Neon (Low)',
  };
}

/**
 * Persistent queued JSON-RPC client over `agy acp --stdio` with strict no-tool isolation.
 */
export class AgyAcpClient {
  constructor({
    binPath = null,
    sandboxDir = path.join(os.tmpdir(), 'paper-workbench-agy-sandbox'),
    spawnImpl = spawn,
    idleTimeoutMs = 300000,
    defaultTimeoutMs = 60000,
    allowInTest = false,
  } = {}) {
    this.binPath = binPath;
    this.sandboxDir = path.resolve(sandboxDir);
    this.spawnImpl = spawnImpl;
    this.idleTimeoutMs = idleTimeoutMs;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.allowInTest = allowInTest;

    this._child = null;
    this._closed = false;
    this._initPromise = null;
    this._idleTimer = null;
    this._seq = 0;
    this._stdoutBuf = '';
    this._stderrTail = '';
    this._pending = new Map();
    this._activePrompt = null;
    this._cachedCatalog = null;
    this._queue = Promise.resolve();
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _scheduleIdleTimer() {
    this._clearIdleTimer();
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0) return;
    this._idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTimeoutMs);
    this._idleTimer.unref?.();
  }

  _sendLine(payload) {
    const child = this._child;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('Antigravity ACP stdin is not writable');
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _sendNotification(method, params) {
    try {
      this._sendLine({jsonrpc: '2.0', method, params});
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  _rejectAllPending(error) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener?.('abort', entry.onAbort);
      entry.reject(error);
      this._pending.delete(id);
    }
  }

  _handleStdoutLine(line) {
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null) {
      const pending = this._pending.get(msg.id);
      if (pending) {
        this._pending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.signal?.removeEventListener?.('abort', pending.onAbort);
        if (msg.error) {
          const message = msg.error.message || JSON.stringify(msg.error);
          pending.reject(new Error(`Antigravity ACP error: ${message}`));
        } else {
          pending.resolve(msg.result ?? msg);
        }
        return;
      }

      // Reject any server-initiated RPC call (tools/permissions/filesystem) immediately.
      if (typeof msg.method === 'string') {
        try {
          this._sendLine({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32601,
              message: 'Tools and permissions are disabled in Paper Workbench translation mode',
            },
          });
        } catch {
          // Ignore if pipe already closed.
        }
      }
      return;
    }

    const upd = msg.params?.update;
    const active = this._activePrompt;
    if (active && (!msg.params?.sessionId || msg.params.sessionId === active.sessionId)) {
      if (upd?.sessionUpdate === 'agent_message_chunk') {
        const chunkText = upd.content?.text;
        if (typeof chunkText === 'string') {
          active.chunks.push(chunkText);
          try {
            active.onChunk?.(chunkText);
          } catch {
            // Ignore observer callback errors.
          }
        }
      } else if (upd?.sessionUpdate === 'agent_thought_chunk' || upd?.sessionUpdate === 'thought') {
        const thoughtText = upd.content?.text;
        if (typeof thoughtText === 'string') {
          try {
            active.onThought?.(thoughtText);
          } catch {
            // Ignore observer callback errors.
          }
        }
      }
    }
  }

  _rpc(method, params, {timeoutMs = this.defaultTimeoutMs, signal = undefined, onTimeout = null, onAbort = null} = {}) {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', abortHandler);
      };

      const abortHandler = () => {
        this._pending.delete(id);
        cleanup();
        try {
          onAbort?.();
        } catch {
          // Best-effort cancel notification.
        }
        reject(makeAbortError());
      };

      const timer = setTimeout(() => {
        this._pending.delete(id);
        cleanup();
        try {
          onTimeout?.();
        } catch {
          // Ignore cleanup errors on timeout.
        }
        const tail = this._stderrTail.trim();
        reject(new Error(`Antigravity ACP timed out on ${method}${tail ? `: ${tail.slice(-240)}` : ''}`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        signal.addEventListener('abort', abortHandler, {once: true});
      }

      this._pending.set(id, {resolve, reject, timer, signal, onAbort: abortHandler});
      try {
        this._sendLine({jsonrpc: '2.0', id, method, params});
      } catch (err) {
        this._pending.delete(id);
        cleanup();
        reject(err);
      }
    });
  }

  async _ensureProcess() {
    if (this._initPromise && this._child && this._child.exitCode === null && !this._closed) {
      return this._initPromise;
    }

    if (process.env.PAPER_WORKBENCH_TEST_RUN === '1' && !this.allowInTest && this.spawnImpl === spawn) {
      throw new Error('Software tests must inject a mock Antigravity client; real inference is blocked');
    }

    const resolvedBin = resolveAgyBinary({agyBin: this.binPath});
    if (!resolvedBin) {
      throw new Error('Antigravity CLI (agy) not found on this machine');
    }

    fs.mkdirSync(this.sandboxDir, {recursive: true});
    this._closed = false;
    this._stdoutBuf = '';
    this._stderrTail = '';

    const child = this.spawnImpl(
      resolvedBin,
      ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'],
      {cwd: this.sandboxDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']},
    );
    this._child = child;

    child.stdout?.on('data', chunk => {
      this._stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = this._stdoutBuf.indexOf('\n')) >= 0) {
        const line = this._stdoutBuf.slice(0, nl).trim();
        this._stdoutBuf = this._stdoutBuf.slice(nl + 1);
        this._handleStdoutLine(line);
      }
    });

    child.stderr?.on('data', chunk => {
      this._stderrTail = (this._stderrTail + chunk.toString('utf8')).slice(-8192);
    });

    child.stdin?.on('error', () => {
      // Handled via close / pending rejections.
    });

    child.once('error', err => {
      this._clearIdleTimer();
      this._initPromise = null;
      if (this._child === child) this._child = null;
      this._rejectAllPending(new Error(`Antigravity ACP process error: ${err.message}`));
    });

    child.once('close', code => {
      this._clearIdleTimer();
      this._initPromise = null;
      if (this._child === child) this._child = null;
      const tail = this._stderrTail.trim();
      this._rejectAllPending(
        new Error(`Antigravity ACP exited (${code ?? 'closed'})${tail ? `: ${tail.slice(-240)}` : ''}`),
      );
    });

    this._initPromise = this._rpc(
      'initialize',
      {protocolVersion: 1, clientCapabilities: {}},
      {
        timeoutMs: 15000,
        onTimeout: () => {
          void this.close();
        },
      },
    ).catch(err => {
      this._initPromise = null;
      void this.close();
      throw err;
    });

    return this._initPromise;
  }

  /**
   * Queries the live model catalog via ACP `initialize` + `session/new` WITHOUT performing any LLM inference.
   */
  async listModels({refresh = false, timeoutMs = 20000, signal = undefined} = {}) {
    if (this._cachedCatalog && !refresh) {
      return this._cachedCatalog;
    }
    if (signal?.aborted) throw makeAbortError();
    this._clearIdleTimer();
    try {
      await this._ensureProcess();
      const sessRes = await this._rpc(
        'session/new',
        {cwd: this.sandboxDir, mcpServers: []},
        {timeoutMs, signal},
      );
      if (sessRes?.sessionId) {
        this._sendNotification('session/close', {sessionId: sessRes.sessionId});
      }
      const parsed = parseAcpModelCatalog(sessRes);
      this._cachedCatalog = parsed;
      return parsed;
    } finally {
      this._scheduleIdleTimer();
    }
  }

  /**
   * Sends a single prompt over a fresh clean ACP session and returns the assembled text.
   */
  async prompt({
    text,
    model = DEFAULT_AGY_MODEL,
    timeoutMs = this.defaultTimeoutMs,
    signal = undefined,
    onChunk = null,
    onThought = null,
  }) {
    const run = async () => {
      if (signal?.aborted) throw makeAbortError();
      this._clearIdleTimer();

      try {
        await this._ensureProcess();
        const sessRes = await this._rpc(
          'session/new',
          {cwd: this.sandboxDir, mcpServers: []},
          {timeoutMs: Math.min(timeoutMs, 20000), signal},
        );
        if (sessRes?.models?.availableModels && !this._cachedCatalog) {
          this._cachedCatalog = parseAcpModelCatalog(sessRes);
        }
        const sessionId = sessRes?.sessionId;
        if (!sessionId) {
          throw new Error('Antigravity ACP session/new did not return a sessionId');
        }

        await this._rpc(
          'session/set_model',
          {sessionId, modelId: model},
          {timeoutMs: Math.min(timeoutMs, 15000), signal},
        );

        const active = {sessionId, chunks: [], onChunk, onThought};
        this._activePrompt = active;
        let promptRes;
        try {
          promptRes = await this._rpc(
            'session/prompt',
            {sessionId, prompt: [{type: 'text', text: String(text || '')}]},
            {
              timeoutMs,
              signal,
              onAbort: () => this._sendNotification('session/cancel', {sessionId}),
              onTimeout: () => {
                void this.close();
              },
            },
          );
        } finally {
          if (this._activePrompt === active) {
            this._activePrompt = null;
          }
          this._sendNotification('session/close', {sessionId});
        }

        const joined = active.chunks.join('').trim();
        if (!joined) {
          throw new Error('Antigravity ACP returned an empty response');
        }
        return {
          text: joined,
          sessionId,
          usage: promptRes?.usage || null,
        };
      } finally {
        this._scheduleIdleTimer();
      }
    };

    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  /**
   * Cleanly shuts down the underlying `agy acp` child process and waits for exit.
   */
  async close() {
    this._closed = true;
    this._clearIdleTimer();
    this._initPromise = null;
    this._activePrompt = null;

    const child = this._child;
    if (!child) return;

    this._rejectAllPending(new Error('Antigravity ACP client closed'));

    const waitExit = new Promise(resolve => {
      if (child.exitCode !== null || child.killed) {
        // Still wait briefly for 'close' if stdio hasn't drained unless already exited.
        if (child.exitCode !== null) return resolve();
      }
      const done = () => {
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        resolve();
      }, 2000);
      killTimer.unref?.();
      child.once('close', done);
    });

    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // Ignore.
    }
    try {
      if (child.exitCode === null) child.kill();
    } catch {
      // Ignore.
    }

    await waitExit;
    if (this._child === child) this._child = null;
  }
}
