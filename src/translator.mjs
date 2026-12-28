// Multi-provider academic translation engine with persistent SHA-256 disk cache:
// - Antigravity CLI (OAuth via local `agy acp --stdio`, zero-tool sandbox)
// - OpenAI-compatible HTTP API (API Key or OAuth 2.0 Bearer token)
// - Local Ollama
// - Google Translate (optional HTTP proxy)
// Automatically injects canonical glossary from `terminology.json`.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import {AgyAcpClient, DEFAULT_AGY_MODEL, probeAntigravity} from './agy-client.mjs';
import {callOpenAiCompatibleChat} from './llm-http-client.mjs';
import {formatGlossaryForPrompt} from './terminology.mjs';

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_PROXY_URL = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const ANTIGRAVITY_ALIASES = new Set(['antigravity', 'gemini-neon-low', 'gemini-4-neon-low', 'agy']);
const OPENAI_ALIASES = new Set(['openai', 'openai-compatible', 'oauth', 'api']);

export function normalizeProviderAlias(provider) {
  const lower = String(provider || '').trim().toLowerCase();
  if (!lower || lower === 'auto') return 'auto';
  if (ANTIGRAVITY_ALIASES.has(lower)) return 'antigravity';
  if (OPENAI_ALIASES.has(lower)) return 'openai';
  if (lower === 'ollama') return 'ollama';
  return 'google';
}

export function cacheKeyFor({provider, model, mode, text, glossaryHash = ''}) {
  const payload = glossaryHash
    ? {provider, model: model || '', mode, text: String(text || '').trim(), glossaryHash}
    : {provider, model: model || '', mode, text: String(text || '').trim()};
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export class TranslationCache {
  constructor(cacheFile) {
    this.cacheFile = cacheFile;
    this.data = this._load();
  }

  _load() {
    if (!fs.existsSync(this.cacheFile)) return {version: 1, entries: {}};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      return {version: 1, entries: parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {}};
    } catch {
      return {version: 1, entries: {}};
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.cacheFile), {recursive: true});
    const tmp = `${this.cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.cacheFile);
  }

  get(key) {
    return this.data.entries[key] || null;
  }

  set(key, record) {
    this.data.entries[key] = {...record, cachedAt: new Date().toISOString()};
    this._save();
  }
}

export async function probeOllama(ollamaUrl = DEFAULT_OLLAMA_URL) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const resp = await fetch(`${String(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '')}/api/tags`, {signal: controller.signal});
    if (!resp.ok) return {available: false, models: []};
    const json = await resp.json();
    const models = Array.isArray(json.models) ? json.models.map(m => m.name).filter(Boolean) : [];
    const preferred = models.includes('qwen2.5:7b')
      ? 'qwen2.5:7b'
      : (models.find(m => !m.includes('vl')) || models[0] || null);
    return {available: models.length > 0, url: ollamaUrl, models, defaultModel: preferred};
  } catch {
    return {available: false, url: ollamaUrl, models: [], defaultModel: null};
  } finally {
    clearTimeout(timer);
  }
}

export function buildLlmPrompt(text, mode, context, {noTools = false, glossaryText = ''} = {}) {
  const safetyLine = noTools ? 'Never call tools, read or write files, or run commands.' : '';
  const glossaryBlock = glossaryText
    ? `\nGlossary (always use these consistent Chinese translations for canonical paper terms):\n${glossaryText}`
    : '';
  if (mode === 'word') {
    const ctxLine = context ? `\nContext sentence: ${context}` : '';
    return [
      'You are an academic research paper reading assistant.',
      ...(safetyLine ? [safetyLine] : []),
      'Explain the selected English term or short phrase concisely in Chinese for a researcher reading the manuscript.',
      'Output format (concise, max 2 short lines, no markdown fences):',
      '1) 中文释义：...',
      '2) 语境含义（如有专业含义再补充，一句话）',
      ...(glossaryBlock ? [glossaryBlock] : []),
      `Selected text: "${text}"${ctxLine}`,
    ].join('\n');
  }
  if (mode === 'selection') {
    const ctxLine = context ? `\nSurrounding sentence: ${context}` : '';
    return [
      'You are an academic research paper reading assistant.',
      ...(safetyLine ? [safetyLine] : []),
      'Translate the selected English excerpt accurately into fluent academic Chinese, preserving technical abbreviations, equations, and citations.',
      'After the translation, optionally add one short line noting any key technical terms.',
      'Output plain Chinese text only (no markdown headings or code fences).',
      ...(glossaryBlock ? [glossaryBlock] : []),
      `Selected excerpt: "${text}"${ctxLine}`,
    ].join('\n');
  }
  return [
    'Translate the following English academic paper sentence into natural, accurate Chinese.',
    ...(safetyLine ? [safetyLine] : []),
    'Rules:',
    '- Preserve technical abbreviations, numbers, units, and citations like [Author, Year], Fig. 1, or Section 3.',
    '- Output ONLY the Chinese translation with no explanation, notes, markdown fences, or surrounding quotes.',
    ...(glossaryBlock ? [glossaryBlock] : []),
    `Text: ${text}`,
  ].join('\n');
}

export function buildBatchPrompt(items, {glossaryText = ''} = {}) {
  const payload = JSON.stringify(items.map(it => ({id: it.id, text: it.text})));
  const glossaryBlock = glossaryText
    ? `\nGlossary (always use these consistent Chinese translations for canonical paper terms):\n${glossaryText}`
    : '';
  return [
    'You are an academic research paper translator.',
    'Never call tools, read or write files, or run commands.',
    'Translate each English academic paper sentence in the JSON array below into natural, accurate academic Chinese.',
    'Rules:',
    '- Preserve technical abbreviations, numbers, units, and rendered citations like [Author, Year], Fig. 1, Section 3.',
    '- Return ONLY a valid raw JSON object of the exact form {"translations": {"<id>": "<Chinese translation>"}} covering every input id.',
    '- Do NOT omit any id, do NOT alter ids, and do NOT include Markdown code fences or explanatory prose.',
    ...(glossaryBlock ? [glossaryBlock] : []),
    `Items: ${payload}`,
  ].join('\n');
}

function cleanTranslationOutput(raw) {
  let out = String(raw || '').trim();
  const fence = out.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n([\s\S]*?)\r?\n?```$/);
  if (fence) {
    out = fence[1].trim();
  }
  return out;
}

export function parseBatchTranslationJson(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    const src = rawText.translations && typeof rawText.translations === 'object' ? rawText.translations : rawText;
    const map = new Map();
    for (const [k, v] of Object.entries(src)) {
      if (typeof v === 'string' && v.trim()) map.set(k, v.trim());
    }
    return map;
  }

  const clean = cleanTranslationOutput(rawText).replace(/^\uFEFF/, '');
  let parsed = null;
  try {
    parsed = JSON.parse(clean);
  } catch {
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(clean.slice(firstBrace, lastBrace + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Batch translation returned invalid JSON');
  }
  const source = parsed.translations && typeof parsed.translations === 'object' && !Array.isArray(parsed.translations)
    ? parsed.translations
    : parsed;

  const result = new Map();
  for (const [id, val] of Object.entries(source)) {
    if (typeof val === 'string' && val.trim()) {
      result.set(id, val.trim());
    }
  }
  return result;
}

async function callOllama({text, mode, context, model = 'qwen2.5:7b', ollamaUrl = DEFAULT_OLLAMA_URL, glossaryText = '', signal}) {
  const resp = await fetch(`${String(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '')}/api/chat`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    signal,
    body: JSON.stringify({
      model,
      stream: false,
      keep_alive: '15m',
      options: {temperature: 0.1},
      messages: [{role: 'user', content: buildLlmPrompt(text, mode, context, {glossaryText})}],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Ollama HTTP ${resp.status}: ${body.slice(0, 200)}`);
  }
  const data = await resp.json();
  const content = cleanTranslationOutput(data?.message?.content || '');
  if (!content) throw new Error('Ollama returned empty response');
  return content;
}

function httpsGetViaProxy(targetUrlStr, proxyUrlStr, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrlStr);
    const proxy = new URL(proxyUrlStr);
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      timeout: timeoutMs,
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Proxy CONNECT timeout')); });
    req.on('error', reject);
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT status ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({socket, servername: target.hostname});
      tlsSocket.setTimeout(timeoutMs, () => { tlsSocket.destroy(); reject(new Error('TLS socket timeout')); });
      tlsSocket.on('error', reject);
      tlsSocket.on('secureConnect', () => {
        const pathWithQuery = `${target.pathname}${target.search}`;
        const rawReq = [
          `GET ${pathWithQuery} HTTP/1.1`,
          `Host: ${target.hostname}`,
          'User-Agent: Mozilla/5.0',
          'Connection: close',
          '',
          '',
        ].join('\r\n');
        tlsSocket.write(rawReq);
      });
      const chunks = [];
      tlsSocket.on('data', chunk => chunks.push(chunk));
      tlsSocket.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const splitIdx = raw.indexOf('\r\n\r\n');
        if (splitIdx < 0) return reject(new Error('Malformed HTTP response over tunnel'));
        const head = raw.slice(0, splitIdx);
        let body = raw.slice(splitIdx + 4);
        const statusMatch = head.match(/^HTTP\/\S+\s+(\d+)/);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          body = decodeChunkedBody(body);
        }
        resolve({status, body});
      });
    });
    req.end();
  });
}

function decodeChunkedBody(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const lineEnd = raw.indexOf('\r\n', i);
    if (lineEnd < 0) break;
    const size = parseInt(raw.slice(i, lineEnd).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    out += raw.slice(start, start + size);
    i = start + size + 2;
  }
  return out;
}

async function callGoogleTranslate({text, proxyUrl = DEFAULT_PROXY_URL}) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
  const parseGoogle = rawJson => {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr) || !Array.isArray(arr[0])) throw new Error('Unexpected Google Translate format');
    return arr[0].map(seg => seg?.[0] || '').join('').trim();
  };

  if (proxyUrl) {
    try {
      const {status, body} = await httpsGetViaProxy(url, proxyUrl, 7000);
      if (status === 200) return parseGoogle(body);
    } catch {
      // fall through to direct
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const resp = await fetch(url, {signal: controller.signal, headers: {'User-Agent': 'Mozilla/5.0'}});
    if (!resp.ok) throw new Error(`Google Translate HTTP ${resp.status}`);
    return parseGoogle(await resp.text());
  } finally {
    clearTimeout(timer);
  }
}

export class PaperTranslator {
  constructor({
    cacheFile,
    ollamaUrl = DEFAULT_OLLAMA_URL,
    proxyUrl = DEFAULT_PROXY_URL,
    customHandlers = null,
    agyBin = null,
    agyClient = null,
    sandboxDir = null,
    terminologyProvider = null,
    settingsStore = null,
  } = {}) {
    this.cache = new TranslationCache(cacheFile);
    this.ollamaUrl = ollamaUrl;
    this.proxyUrl = proxyUrl;
    this.customHandlers = customHandlers;
    this.agyBin = agyBin;
    this.terminologyProvider = terminologyProvider;
    this.settingsStore = settingsStore;
    this.agyClient = agyClient || new AgyAcpClient({
      binPath: agyBin,
      sandboxDir: sandboxDir || path.join(path.dirname(cacheFile), 'agy-sandbox'),
    });
  }

  _getOllamaUrl() {
    return this.settingsStore?.getRaw()?.llm?.ollama?.url || this.ollamaUrl;
  }

  _getProxyUrl() {
    const configured = this.settingsStore?.getRaw()?.llm?.google?.proxyUrl;
    return configured !== undefined ? configured : this.proxyUrl;
  }

  _getAgyBin() {
    return this.settingsStore?.getRaw()?.llm?.agy?.binPath || this.agyBin;
  }

  _getOpenAiAuth() {
    if (this.settingsStore) {
      return this.settingsStore.getEffectiveOpenAiAuth();
    }
    return {
      baseUrl: process.env.PAPER_WORKBENCH_BASE_URL || 'https://api.openai.com/v1',
      token: process.env.PAPER_WORKBENCH_API_KEY || process.env.OPENAI_API_KEY || '',
      model: process.env.PAPER_WORKBENCH_MODEL || 'gpt-4.1',
      authType: 'api_key',
    };
  }

  async close() {
    await this.agyClient?.close?.();
  }

  _getGlossaryContext(provider) {
    if (!this.terminologyProvider || !['antigravity', 'openai', 'ollama'].includes(provider)) {
      return {glossaryText: '', glossaryHash: ''};
    }
    try {
      const loaded = this.terminologyProvider();
      const glossaryText = formatGlossaryForPrompt(loaded?.data);
      const glossaryHash = glossaryText && loaded?.sha256 ? String(loaded.sha256).slice(0, 12) : '';
      return {glossaryText, glossaryHash};
    } catch {
      return {glossaryText: '', glossaryHash: ''};
    }
  }

  async detectProviders() {
    const ollamaUrl = this._getOllamaUrl();
    const ollama = await probeOllama(ollamaUrl);
    const agy = probeAntigravity({agyBin: this._getAgyBin()});
    const openai = this._getOpenAiAuth();
    const openaiAvail = Boolean(openai.token && openai.baseUrl) || Boolean(this.customHandlers?.openai);
    const ollamaModel = this.settingsStore?.getRaw()?.llm?.ollama?.model || ollama.defaultModel || 'qwen2.5:7b';

    return {
      defaultProvider: ollama.available ? 'ollama' : (openaiAvail ? 'openai' : 'google'),
      providers: [
        {
          id: 'antigravity',
          label: 'Antigravity CLI (OAuth · 学术精译)',
          available: agy.available || Boolean(this.customHandlers?.antigravity || this.customHandlers?.antigravityBatch),
          models: agy.models,
          defaultModel: DEFAULT_AGY_MODEL,
        },
        {
          id: 'openai',
          label: `OpenAI / OAuth API (${openai.model || 'gpt-4.1'})`,
          available: openaiAvail,
          models: openai.model ? [openai.model] : [],
          defaultModel: openai.model || 'gpt-4.1',
        },
        {
          id: 'ollama',
          label: `本地 Ollama (${ollamaModel})`,
          available: ollama.available,
          models: ollama.models,
          defaultModel: ollamaModel,
        },
        {
          id: 'google',
          label: 'Google 翻译（极速）',
          available: true,
          models: ['gtx'],
          defaultModel: 'gtx',
        },
      ],
    };
  }

  async _resolveProvider(provider, model) {
    const normalized = normalizeProviderAlias(provider);
    if (normalized !== 'auto') {
      if (normalized === 'antigravity') {
        return {provider: 'antigravity', model: model || DEFAULT_AGY_MODEL};
      }
      if (normalized === 'openai') {
        const auth = this._getOpenAiAuth();
        return {provider: 'openai', model: model || auth.model || 'gpt-4.1'};
      }
      if (normalized === 'ollama') {
        const info = await probeOllama(this._getOllamaUrl());
        const cfgModel = this.settingsStore?.getRaw()?.llm?.ollama?.model || '';
        return {provider: 'ollama', model: model || cfgModel || info.defaultModel || 'qwen2.5:7b'};
      }
      return {provider: 'google', model: model || 'gtx'};
    }
    const info = await probeOllama(this._getOllamaUrl());
    if (info.available) {
      const cfgModel = this.settingsStore?.getRaw()?.llm?.ollama?.model || '';
      return {provider: 'ollama', model: model || cfgModel || info.defaultModel || 'qwen2.5:7b'};
    }
    const auth = this._getOpenAiAuth();
    if (auth.token) {
      return {provider: 'openai', model: model || auth.model || 'gpt-4.1'};
    }
    return {provider: 'google', model: 'gtx'};
  }

  lookupCached(texts, {provider = 'ollama', model = '', mode = 'sentence'} = {}) {
    const normalizedProvider = normalizeProviderAlias(provider);
    const {glossaryHash} = this._getGlossaryContext(normalizedProvider);
    const out = {};
    for (const item of texts) {
      const k = cacheKeyFor({provider: normalizedProvider, model, mode, text: item.text, glossaryHash});
      const hit = this.cache.get(k);
      if (hit) out[item.id] = hit;
    }
    return out;
  }

  async translate({text, mode = 'sentence', provider = 'auto', model = '', force = false, context = '', signal = undefined}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) return {translation: '', provider: 'none', model: '', cached: false};

    const resolved = await this._resolveProvider(provider, model);
    const {glossaryText, glossaryHash} = this._getGlossaryContext(resolved.provider);
    const key = cacheKeyFor({provider: resolved.provider, model: resolved.model, mode, text: cleanText, glossaryHash});
    if (!force) {
      const hit = this.cache.get(key);
      if (hit) return {...hit, cached: true};
    }

    let translation = '';
    let usedProvider = resolved.provider;
    let usedModel = resolved.model;

    if (usedProvider === 'antigravity') {
      if (this.customHandlers?.antigravity) {
        translation = cleanTranslationOutput(
          await this.customHandlers.antigravity({
            text: cleanText,
            mode,
            model: usedModel,
            context,
            glossaryText,
            signal,
          }),
        );
      } else {
        this.agyClient.binPath = this._getAgyBin();
        const prompt = buildLlmPrompt(cleanText, mode, context, {noTools: true, glossaryText});
        const res = await this.agyClient.prompt({text: prompt, model: usedModel, signal});
        translation = cleanTranslationOutput(res.text);
      }
      if (!translation) throw new Error('Antigravity CLI returned an empty translation');
    } else if (usedProvider === 'openai') {
      if (this.customHandlers?.openai) {
        translation = cleanTranslationOutput(
          await this.customHandlers.openai({
            text: cleanText,
            mode,
            model: usedModel,
            context,
            glossaryText,
            signal,
          }),
        );
      } else {
        const auth = this._getOpenAiAuth();
        if (!auth.token) {
          throw new Error('未配置 OpenAI / OAuth Token，请在「设置 → 大模型与 OAuth」中完成配置。');
        }
        const prompt = buildLlmPrompt(cleanText, mode, context, {noTools: true, glossaryText});
        const res = await callOpenAiCompatibleChat({
          baseUrl: auth.baseUrl,
          token: auth.token,
          model: usedModel,
          prompt,
          temperature: 0.1,
          signal,
        });
        translation = cleanTranslationOutput(res.text);
      }
    } else if (this.customHandlers?.[usedProvider]) {
      translation = await this.customHandlers[usedProvider]({
        text: cleanText,
        mode,
        model: usedModel,
        context,
        glossaryText,
        signal,
      });
    } else if (usedProvider === 'ollama') {
      try {
        translation = await callOllama({
          text: cleanText,
          mode,
          context,
          model: usedModel,
          ollamaUrl: this._getOllamaUrl(),
          glossaryText,
          signal,
        });
      } catch (err) {
        if (signal?.aborted || err.name === 'AbortError') throw err;
        translation = await callGoogleTranslate({text: cleanText, proxyUrl: this._getProxyUrl()});
        usedProvider = 'google';
        usedModel = 'gtx';
      }
    } else {
      translation = await callGoogleTranslate({text: cleanText, proxyUrl: this._getProxyUrl()});
    }

    const usedGlossaryHash = usedProvider === resolved.provider ? glossaryHash : '';
    const finalKey = cacheKeyFor({
      provider: usedProvider,
      model: usedModel,
      mode,
      text: cleanText,
      glossaryHash: usedGlossaryHash,
    });
    const record = {translation, provider: usedProvider, model: usedModel, mode};
    this.cache.set(finalKey, record);
    return {...record, cached: false};
  }

  async translateBatch({
    items = [],
    provider = 'auto',
    model = '',
    force = false,
    signal = undefined,
    batchSize = 8,
    maxBatchChars = 3500,
    onItem = () => {},
    onError = () => {},
  } = {}) {
    const resolved = await this._resolveProvider(provider, model);
    const {glossaryText, glossaryHash} = this._getGlossaryContext(resolved.provider);
    const uncached = [];

    for (let index = 0; index < items.length; index++) {
      if (signal?.aborted) break;
      const item = items[index];
      const cleanText = String(item.text || '').trim();
      if (!cleanText) {
        await onItem({item, index, result: {translation: '', provider: 'none', model: '', cached: false}});
        continue;
      }
      if (!force) {
        const key = cacheKeyFor({
          provider: resolved.provider,
          model: resolved.model,
          mode: 'sentence',
          text: cleanText,
          glossaryHash,
        });
        const hit = this.cache.get(key);
        if (hit) {
          await onItem({item, index, result: {...hit, cached: true}});
          continue;
        }
      }
      uncached.push({item, index, cleanText});
    }

    if (signal?.aborted || !uncached.length) return;

    const translateSingleFallback = async entry => {
      if (signal?.aborted) return;
      try {
        const tr = await this.translate({
          text: entry.cleanText,
          mode: 'sentence',
          provider: resolved.provider,
          model: resolved.model,
          force,
          signal,
        });
        await onItem({item: entry.item, index: entry.index, result: tr});
      } catch (err) {
        if (signal?.aborted || err.name === 'AbortError') return;
        await onError({item: entry.item, index: entry.index, error: err});
      }
    };

    if ((resolved.provider === 'antigravity' || resolved.provider === 'openai') && uncached.length > 1) {
      const chunks = [];
      let currentChunk = [];
      let currentChars = 0;

      for (const entry of uncached) {
        const len = entry.cleanText.length;
        if (currentChunk.length >= batchSize || (currentChunk.length > 0 && currentChars + len > maxBatchChars)) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentChars = 0;
        }
        currentChunk.push(entry);
        currentChars += len;
      }
      if (currentChunk.length) chunks.push(currentChunk);

      for (const chunk of chunks) {
        if (signal?.aborted) break;
        const missing = [];
        try {
          const chunkInputs = chunk.map(entry => ({id: entry.item.id, text: entry.cleanText}));
          const prompt = buildBatchPrompt(chunkInputs, {glossaryText});
          let rawBatch;
          if (resolved.provider === 'antigravity') {
            if (this.customHandlers?.antigravityBatch) {
              rawBatch = await this.customHandlers.antigravityBatch({
                items: chunkInputs,
                model: resolved.model,
                glossaryText,
                prompt,
                signal,
              });
            } else if (this.customHandlers?.antigravity) {
              rawBatch = await this.customHandlers.antigravity({
                text: prompt,
                mode: 'batch',
                model: resolved.model,
                items: chunkInputs,
                context: '',
                glossaryText,
                signal,
              });
            } else {
              this.agyClient.binPath = this._getAgyBin();
              const res = await this.agyClient.prompt({text: prompt, model: resolved.model, signal});
              rawBatch = res.text;
            }
          } else {
            if (this.customHandlers?.openai) {
              rawBatch = await this.customHandlers.openai({
                text: prompt,
                mode: 'batch',
                model: resolved.model,
                items: chunkInputs,
                glossaryText,
                signal,
              });
            } else {
              const auth = this._getOpenAiAuth();
              const res = await callOpenAiCompatibleChat({
                baseUrl: auth.baseUrl,
                token: auth.token,
                model: resolved.model,
                prompt,
                temperature: 0.1,
                signal,
              });
              rawBatch = res.text;
            }
          }

          const trMap = parseBatchTranslationJson(rawBatch);
          for (const entry of chunk) {
            const zh = trMap.get(entry.item.id);
            if (typeof zh === 'string' && zh.trim()) {
              const translation = zh.trim();
              const record = {translation, provider: resolved.provider, model: resolved.model, mode: 'sentence'};
              const finalKey = cacheKeyFor({
                provider: resolved.provider,
                model: resolved.model,
                mode: 'sentence',
                text: entry.cleanText,
                glossaryHash,
              });
              this.cache.set(finalKey, record);
              await onItem({item: entry.item, index: entry.index, result: {...record, cached: false}});
            } else {
              missing.push(entry);
            }
          }
        } catch (err) {
          if (signal?.aborted || err.name === 'AbortError') break;
          missing.push(...chunk);
        }

        for (const entry of missing) {
          if (signal?.aborted) break;
          await translateSingleFallback(entry);
        }
      }
      return;
    }

    for (const entry of uncached) {
      if (signal?.aborted) break;
      await translateSingleFallback(entry);
    }
  }
}
