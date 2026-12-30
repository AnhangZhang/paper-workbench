// Persistent sentence annotations + AI Revision Console engine for Paper Workbench.
// Supports Antigravity CLI (OAuth), OpenAI-compatible API / OAuth 2.0 Bearer, and local Ollama.
// Applies validated pure-ASCII edits strictly inside the configured paper directory
// with balanced-brace, terminology, and 1-click undo safeguards.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgyAcpClient,
  probeAntigravity,
  resolveCatalogModelSelection,
} from './agy-client.mjs';
import {resolveWorkbenchConfig} from './config.mjs';
import {
  commitPaperChanges,
  listPaperFiles,
  normalizePaperRelPath,
} from './git-ops.mjs';
import {callOpenAiCompatibleChat, listOpenAiCompatibleModels} from './llm-http-client.mjs';
import {checkTextAgainstTerminology, loadTerminology} from './terminology.mjs';
import {computeLineDiff, computeWordDiff} from './tex-parser.mjs';
import {probeOllama} from './translator.mjs';

function readJsonOrDefault(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Normalizes accidental Unicode typographic punctuation into pure ASCII LaTeX equivalents.
 */
export function sanitizeLatexAscii(text) {
  return String(text ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u201c/g, '``')
    .replace(/\u201d/g, "''")
    .replace(/\u2014/g, '---')
    .replace(/\u2013/g, '--')
    .replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ');
}

/**
 * Verifies pure ASCII (<= 127) and balanced curly braces (ignoring unescaped `%` comments).
 */
export function validateLatexContent(content, fileLabel = 'TeX file') {
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code > 127) {
      const snippet = content.slice(Math.max(0, i - 18), Math.min(content.length, i + 18)).replace(/\s+/g, ' ');
      throw new Error(
        `${fileLabel} 出现非 ASCII 字符 "${content[i]}" (U+${code.toString(16).toUpperCase().padStart(4, '0')})，附近文本: "${snippet}"`,
      );
    }
  }

  if (fileLabel.endsWith('.tex')) {
    const clean = content.replace(/(?<!\\)%.*$/gm, '');
    let depth = 0;
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] === '{' && clean[i - 1] !== '\\') depth++;
      else if (clean[i] === '}' && clean[i - 1] !== '\\') depth--;
      if (depth < 0) {
        throw new Error(`${fileLabel} 存在多余的右花括号 "}"（LaTeX 花括号未配平），已拦截写入。`);
      }
    }
    if (depth !== 0) {
      throw new Error(`${fileLabel} 花括号未闭合（未闭合层数 ${depth}），已拦截写入。`);
    }
  }
}

/**
 * Parses `<summary>...</summary>` and `<<<EDIT file="..." [target="..."] [reason="..."]>>> ... <<<SEARCH>>> ... <<<REPLACE>>> ... <<<END_EDIT>>>` blocks.
 */
export function parseRevisionBlocks(rawText, config = null) {
  const text = String(rawText || '');
  const summaryMatch = text.match(/<summary>([\s\S]*?)<\/summary>/i);

  const edits = [];
  const blockRe = /<<<EDIT\s+([^>]+?)\s*>>>\s*<<<SEARCH>>>\r?\n?([\s\S]*?)\r?\n?<<<REPLACE>>>\r?\n?([\s\S]*?)\r?\n?<<<END_EDIT>>>/g;
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m;
  while ((m = blockRe.exec(text)) !== null) {
    const attrs = {};
    let am;
    while ((am = attrRe.exec(m[1])) !== null) {
      attrs[am[1].toLowerCase()] = am[2].trim();
    }
    if (!attrs.file) continue;
    edits.push({
      file: normalizePaperRelPath(attrs.file, config),
      target: attrs.target || attrs.source || '',
      reason: attrs.reason || '',
      search: m[2],
      replace: sanitizeLatexAscii(m[3]),
    });
  }

  let summary = summaryMatch ? summaryMatch[1].trim() : '';
  if (!summary) {
    summary = text
      .replace(blockRe, '')
      .replace(/<\/?summary>/gi, '')
      .trim();
  }

  return {summary, edits};
}

function normalizeMatchText(raw) {
  return String(raw || '')
    .replace(/\\[a-zA-Z]+\*?\{([^}]*)\}/g, ' $1 ')
    .replace(/\\[a-zA-Z]+\*?/g, ' ')
    .replace(/[{}~`^$%]/g, ' ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .trim();
}

function resolveEditAttribution(edit, selectedAnnotations, macroPrompt) {
  const rawTarget = String(edit.target || '').trim();
  const sameFileAnns = selectedAnnotations.filter(a => a.file === edit.file);

  if (rawTarget && rawTarget.toLowerCase() !== 'macro') {
    const exact = selectedAnnotations.find(
      a => a.id === rawTarget || (a.file === edit.file && a.sentId === rawTarget),
    );
    if (exact) {
      return {
        targetKind: 'annotation',
        annotationId: exact.id,
        sentId: exact.sentId,
        targetLabel: `句级批注 · ${exact.sentId}`,
        sourceNote: exact.note || '',
      };
    }
  }

  if (rawTarget.toLowerCase() !== 'macro' && sameFileAnns.length > 0) {
    const searchNorm = normalizeMatchText(edit.search);
    const searchWords = new Set(searchNorm.split(' ').filter(w => w.length >= 3));
    let best = null;
    let bestScore = 0;
    for (const ann of sameFileAnns) {
      const qNorm = normalizeMatchText(ann.quote);
      if (!qNorm) continue;
      if (searchNorm.includes(qNorm) || qNorm.includes(searchNorm)) {
        best = ann;
        bestScore = 1;
        break;
      }
      const qWords = qNorm.split(' ').filter(w => w.length >= 3);
      if (!qWords.length) continue;
      let hit = 0;
      for (const w of qWords) if (searchWords.has(w)) hit++;
      const score = hit / qWords.length;
      if (score > bestScore && score >= 0.45) {
        best = ann;
        bestScore = score;
      }
    }
    if (best) {
      return {
        targetKind: 'annotation',
        annotationId: best.id,
        sentId: best.sentId,
        targetLabel: `句级批注 · ${best.sentId}`,
        sourceNote: best.note || '',
      };
    }
  }

  if (!macroPrompt && sameFileAnns.length === 1) {
    const only = sameFileAnns[0];
    return {
      targetKind: 'annotation',
      annotationId: only.id,
      sentId: only.sentId,
      targetLabel: `句级批注 · ${only.sentId}`,
      sourceNote: only.note || '',
    };
  }

  return {
    targetKind: 'macro',
    annotationId: null,
    sentId: null,
    targetLabel: '宏观修改意见',
    sourceNote: macroPrompt || '',
  };
}

function applySingleSearchReplace(content, searchRaw, replaceRaw, fileLabel, editIdx) {
  const hasCrlf = content.includes('\r\n');
  const normContent = content.replace(/\r\n/g, '\n');
  const normSearch = String(searchRaw || '').replace(/\r\n/g, '\n');
  const normReplace = String(replaceRaw || '').replace(/\r\n/g, '\n');

  const candidates = [normSearch];
  const trimmedSearch = normSearch.replace(/^\n+|\n+$/g, '');
  if (trimmedSearch && trimmedSearch !== normSearch) {
    candidates.push(trimmedSearch);
  }

  for (const needle of candidates) {
    if (!needle) continue;
    const firstIdx = normContent.indexOf(needle);
    if (firstIdx < 0) continue;
    const secondIdx = normContent.indexOf(needle, firstIdx + needle.length);
    if (secondIdx >= 0) {
      throw new Error(`${fileLabel} 第 ${editIdx + 1} 处修改的 SEARCH 片段在文件中出现多次，存在歧义，已安全拦截。`);
    }
    const effectiveReplace = needle === trimmedSearch ? normReplace.replace(/^\n+|\n+$/g, '') : normReplace;
    const updated = normContent.slice(0, firstIdx) + effectiveReplace + normContent.slice(firstIdx + needle.length);
    return hasCrlf ? updated.replace(/\n/g, '\r\n') : updated;
  }

  const preview = trimmedSearch.slice(0, 80).replace(/\s+/g, ' ');
  throw new Error(`${fileLabel} 第 ${editIdx + 1} 处修改未能精确匹配原文片段: "${preview}"`);
}

function formatTerminologyPromptBlock(termData) {
  const terms = Array.isArray(termData?.terms) ? termData.terms : [];
  if (!terms.length) return '(no locked terms)';
  return terms.map(t => {
    const parts = [`- ${t.zh}: canonical="${t.canonical}"`];
    if (t.allowedVariants?.length) parts.push(`allowed=[${t.allowedVariants.join(', ')}]`);
    const banned = [...(t.prohibited || []), ...(t.prohibitedCaseSensitive || [])];
    if (banned.length) parts.push(`FORBIDDEN=[${banned.join(', ')}]`);
    if (t.forbiddenInFiles?.length) parts.push(`FORBIDDEN_IN_FILES=[${t.forbiddenInFiles.join(', ')}]`);
    if (t.notes) parts.push(`note="${t.notes}"`);
    return parts.join(' | ');
  }).join('\n');
}

function countDiffStats(oldText, newText) {
  const lineChunks = computeLineDiff(oldText, newText);
  let addedLines = 0;
  let removedLines = 0;
  for (const c of lineChunks) {
    const n = String(c.value || '').split('\n').filter(Boolean).length;
    if (c.type === 'add') addedLines += n;
    else if (c.type === 'del') removedLines += n;
  }
  return {addedLines, removedLines, wordChunks: computeWordDiff(oldText, newText)};
}

export class PaperReviser {
  constructor({
    config = null,
    repoRoot = null,
    annotationsFile = null,
    revisionsFile = null,
    lockedFilesPath = null,
    agyClient = null,
    agyBin = null,
    settingsStore = null,
    openaiCallImpl = null,
    timeoutMs = 300000,
  } = {}) {
    this.config = config || resolveWorkbenchConfig({repoRoot: repoRoot || process.cwd()});
    this.repoRoot = this.config.repoRoot;
    this.annotationsFile = annotationsFile || this.config.annotationsFile;
    this.revisionsFile = revisionsFile || this.config.revisionsFile;
    this.lockedFilesPath = lockedFilesPath || this.config.lockedFilesFile || path.join(this.config.cacheDir, 'locked-files.json');
    this.timeoutMs = timeoutMs;
    this.agyBin = agyBin;
    this.settingsStore = settingsStore;
    this.openaiCallImpl = openaiCallImpl;
    this._customAgyClient = Boolean(agyClient);
    this.agyClient = agyClient || new AgyAcpClient({binPath: agyBin, defaultTimeoutMs: timeoutMs});
  }

  // -------------------- Persistent Locked Files Guard --------------------

  _readLockedFilesStore() {
    const raw = readJsonOrDefault(this.lockedFilesPath, {version: 1, lockedFiles: []});
    const list = Array.isArray(raw?.lockedFiles) ? raw.lockedFiles : [];
    const seen = new Set();
    const normalized = [];
    for (const entry of list) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      try {
        const rel = normalizePaperRelPath(entry, this.config);
        if (!seen.has(rel)) {
          seen.add(rel);
          normalized.push(rel);
        }
      } catch {
        // Ignore malformed entries.
      }
    }
    return normalized.sort();
  }

  _writeLockedFilesStore(lockedFiles) {
    const unique = [...new Set(lockedFiles.map(f => normalizePaperRelPath(f, this.config)))].sort();
    writeJsonAtomic(this.lockedFilesPath, {
      version: 1,
      description: 'Locked manuscript chapters (AI revisions, undo, and history restore are blocked on locked files until unlocked).',
      lockedFiles: unique,
    });
    return unique;
  }

  listLockedFiles() {
    return this._readLockedFilesStore();
  }

  isFileLocked(file) {
    const rel = normalizePaperRelPath(file, this.config);
    return this._readLockedFilesStore().includes(rel);
  }

  setFileLocked(file, locked) {
    const rel = normalizePaperRelPath(file, this.config);
    const current = new Set(this._readLockedFilesStore());
    if (locked) current.add(rel);
    else current.delete(rel);
    const lockedFiles = this._writeLockedFilesStore([...current]);
    return {file: rel, locked: Boolean(locked), lockedFiles};
  }

  toggleFileLocked(file) {
    const rel = normalizePaperRelPath(file, this.config);
    return this.setFileLocked(rel, !this.isFileLocked(rel));
  }

  _getAgyBin() {
    return this.settingsStore?.getRaw()?.llm?.agy?.binPath || this.agyBin;
  }

  _getActiveBackend() {
    return this.settingsStore?.getRaw()?.llm?.activeBackend || 'auto';
  }

  _getOpenAiAuth() {
    if (this.settingsStore) return this.settingsStore.getEffectiveOpenAiAuth();
    return {
      baseUrl: process.env.PAPER_WORKBENCH_BASE_URL || 'https://api.openai.com/v1',
      token: process.env.PAPER_WORKBENCH_API_KEY || process.env.OPENAI_API_KEY || '',
      model: process.env.PAPER_WORKBENCH_MODEL || 'gpt-4.1',
      authType: 'api_key',
    };
  }

  // -------------------- Persistent Multi-File Annotations --------------------

  _readAnnotationsStore() {
    const raw = readJsonOrDefault(this.annotationsFile, {version: 1, items: []});
    const items = Array.isArray(raw?.items) ? raw.items : [];
    return items.filter(it => it && typeof it.file === 'string' && typeof it.sentId === 'string');
  }

  _writeAnnotationsStore(items) {
    writeJsonAtomic(this.annotationsFile, {version: 1, items});
  }

  listAnnotations() {
    const items = this._readAnnotationsStore();
    const countsByFile = {};
    for (const it of items) {
      countsByFile[it.file] = (countsByFile[it.file] || 0) + 1;
    }
    return {items, total: items.length, countsByFile};
  }

  upsertAnnotation({file, sentId, line = null, quote = '', note = ''}) {
    const rel = normalizePaperRelPath(file, this.config);
    const cleanSentId = String(sentId || '').trim();
    if (!cleanSentId) throw new Error('sentId is required for annotation');
    const id = `${rel}::${cleanSentId}`;
    const trimmedNote = String(note ?? '').trim();
    const items = this._readAnnotationsStore();
    const idx = items.findIndex(it => it.id === id);

    if (!trimmedNote) {
      if (idx >= 0) {
        items.splice(idx, 1);
        this._writeAnnotationsStore(items);
      }
      return this.listAnnotations();
    }

    const entry = {
      id,
      file: rel,
      sentId: cleanSentId,
      line: Number.isFinite(Number(line)) && Number(line) > 0 ? Number(line) : (items[idx]?.line || null),
      quote: String(quote || items[idx]?.quote || '').trim(),
      note: trimmedNote,
      updatedAt: new Date().toISOString(),
    };

    if (idx >= 0) items[idx] = entry;
    else items.push(entry);
    this._writeAnnotationsStore(items);
    return this.listAnnotations();
  }

  deleteAnnotation({id = '', file = '', sentId = ''} = {}) {
    const targetId = id ? String(id).trim() : `${normalizePaperRelPath(file, this.config)}::${String(sentId).trim()}`;
    const items = this._readAnnotationsStore().filter(it => it.id !== targetId);
    this._writeAnnotationsStore(items);
    return this.listAnnotations();
  }

  clearAnnotations({file = null, ids = null} = {}) {
    let items = this._readAnnotationsStore();
    if (Array.isArray(ids) && ids.length > 0) {
      const drop = new Set(ids.map(String));
      items = items.filter(it => !drop.has(it.id));
    } else if (file) {
      const rel = normalizePaperRelPath(file, this.config);
      items = items.filter(it => it.file !== rel);
    } else {
      items = [];
    }
    this._writeAnnotationsStore(items);
    return this.listAnnotations();
  }

  // -------------------- Live Model Catalog (Zero Inference) --------------------

  async getModelCatalog({refresh = false} = {}) {
    const preferred = this._getActiveBackend();
    const agyProbe = probeAntigravity({agyBin: this._getAgyBin()});
    const openaiAuth = this._getOpenAiAuth();
    const hasOpenAi = Boolean(openaiAuth.token && openaiAuth.baseUrl) || Boolean(this.openaiCallImpl);

    const tryAgy = async () => {
      if (!agyProbe.available && !this._customAgyClient) return null;
      this.agyClient.binPath = this._getAgyBin();
      const catalog = await this.agyClient.listModels({refresh});
      return {
        available: catalog.availableModels.length > 0,
        backend: 'agy',
        ...catalog,
      };
    };

    const tryOpenAi = async () => {
      if (!hasOpenAi) return null;
      let modelIds = [];
      if (openaiAuth.token && openaiAuth.baseUrl) {
        try {
          const res = await listOpenAiCompatibleModels({baseUrl: openaiAuth.baseUrl, token: openaiAuth.token});
          modelIds = res.models.slice(0, 60);
        } catch {
          modelIds = [];
        }
      }
      if (openaiAuth.model && !modelIds.includes(openaiAuth.model)) {
        modelIds.unshift(openaiAuth.model);
      }
      if (modelIds.length === 0) modelIds = ['gpt-4.1'];
      const families = modelIds.map(id => ({
        familyId: `openai:${id}`,
        familyName: `${id} (${openaiAuth.authType === 'oauth_bearer' ? 'OAuth' : 'API'})`,
        defaultEffort: 'default',
        efforts: [{effort: 'default', label: 'Default', modelId: `openai:${id}`, modelName: id}],
      }));
      return {
        available: true,
        backend: 'openai',
        availableModels: families.map(f => ({modelId: f.familyId, name: f.familyName})),
        families,
        defaultFamilyId: families[0].familyId,
        defaultReasoningEffort: 'default',
        defaultModelId: families[0].familyId,
      };
    };

    const tryOllama = async () => {
      const ollamaUrl = this.settingsStore?.getRaw()?.llm?.ollama?.url || 'http://127.0.0.1:11434';
      const ollama = await probeOllama(ollamaUrl);
      if (!ollama.available || !ollama.models.length) return null;
      const families = ollama.models.map(id => ({
        familyId: `ollama:${id}`,
        familyName: `${id} (Ollama)`,
        defaultEffort: 'default',
        efforts: [{effort: 'default', label: 'Local', modelId: `ollama:${id}`, modelName: id}],
      }));
      const defModel = this.settingsStore?.getRaw()?.llm?.ollama?.model || ollama.defaultModel || ollama.models[0];
      const defId = `ollama:${defModel}`;
      return {
        available: true,
        backend: 'ollama',
        availableModels: families.map(f => ({modelId: f.familyId, name: f.familyName})),
        families,
        defaultFamilyId: families.some(f => f.familyId === defId) ? defId : families[0].familyId,
        defaultReasoningEffort: 'default',
        defaultModelId: families.some(f => f.familyId === defId) ? defId : families[0].familyId,
      };
    };

    if (preferred === 'agy') {
      const r = await tryAgy();
      if (r) return r;
    } else if (preferred === 'openai') {
      const r = await tryOpenAi();
      if (r) return r;
    } else if (preferred === 'ollama') {
      const r = await tryOllama();
      if (r) return r;
    } else {
      // auto: agy -> openai -> ollama
      const rAgy = await tryAgy();
      if (rAgy && rAgy.available) return rAgy;
      const rOpenAi = await tryOpenAi();
      if (rOpenAi && rOpenAi.available) return rOpenAi;
      const rOllama = await tryOllama();
      if (rOllama && rOllama.available) return rOllama;
    }

    return {
      available: false,
      backend: 'none',
      error: '尚未配置可用大模型后端。请点击顶部「设置」配置 OpenAI / OAuth 2.0、本地 Ollama 或安装 Antigravity CLI (agy)。',
      availableModels: [],
      families: [],
      defaultFamilyId: '',
      defaultReasoningEffort: '',
      defaultModelId: '',
    };
  }

  // -------------------- Revision History & 1-Click Undo --------------------

  _readRevisionsStore() {
    const raw = readJsonOrDefault(this.revisionsFile, {version: 1, turns: []});
    return Array.isArray(raw?.turns) ? raw.turns : [];
  }

  _writeRevisionsStore(turns) {
    writeJsonAtomic(this.revisionsFile, {version: 1, turns: turns.slice(-40)});
  }

  listRevisions() {
    const turns = this._readRevisionsStore();
    return turns.map(({snapshots, ...publicTurn}) => ({
      ...publicTurn,
      canUndo: Boolean(!publicTurn.undoneAt && snapshots && Object.keys(snapshots.before || {}).length > 0),
    }));
  }

  clearRevisionHistory() {
    this._writeRevisionsStore([]);
    return [];
  }

  undoRevision(turnId, {restoreAnnotations = true, autoCommit = false} = {}) {
    const turns = this._readRevisionsStore();
    const idx = turns.findIndex(t => t.id === turnId);
    if (idx < 0) throw new Error(`未找到改稿记录: ${turnId}`);
    const turn = turns[idx];
    if (turn.undoneAt) throw new Error('该次改稿已经回退过了。');
    const beforeMap = turn.snapshots?.before || {};
    const files = Object.keys(beforeMap);
    if (files.length === 0) throw new Error('该次对话未修改任何论文文件，无需回退。');

    const lockedSet = new Set(this.listLockedFiles());
    const lockedTargets = files.map(f => normalizePaperRelPath(f, this.config)).filter(f => lockedSet.has(f));
    if (lockedTargets.length > 0) {
      throw new Error(`无法回退：章节 ${lockedTargets.join(', ')} 当前已锁定，请先点击「解锁」后再回退。`);
    }

    for (const rel of files) {
      const safeRel = normalizePaperRelPath(rel, this.config);
      const absPath = path.join(this.config.paperAbsDir, safeRel);
      fs.writeFileSync(absPath, beforeMap[rel], 'utf8');
    }

    if (restoreAnnotations && Array.isArray(turn.annotationsUsed) && turn.annotationsUsed.length > 0) {
      const existing = this._readAnnotationsStore();
      const seen = new Set(existing.map(a => a.id));
      for (const ann of turn.annotationsUsed) {
        if (ann?.id && !seen.has(ann.id)) {
          existing.push(ann);
          seen.add(ann.id);
        }
      }
      this._writeAnnotationsStore(existing);
    }

    let commitResult = null;
    if (autoCommit || turn.commit?.committed) {
      commitResult = commitPaperChanges(this.config, {
        message: `docs(paper): undo workbench revision ${turn.id.slice(0, 8)}`,
        files,
      });
    }

    turn.undoneAt = new Date().toISOString();
    turn.undoCommit = commitResult;
    this._writeRevisionsStore(turns);
    return {
      undoneTurnId: turn.id,
      restoredFiles: files,
      annotations: this.listAnnotations(),
      commit: commitResult,
    };
  }

  undoRevisionItems(
    turnId,
    {editIds = null, targetKind = null, annotationId = null, restoreAnnotations = true, autoCommit = false} = {},
  ) {
    const turns = this._readRevisionsStore();
    const idx = turns.findIndex(t => t.id === turnId);
    if (idx < 0) throw new Error(`未找到改稿记录: ${turnId}`);
    const turn = turns[idx];
    if (turn.undoneAt) throw new Error('该次改稿已整轮回退。');
    const allItems = Array.isArray(turn.editItems) ? turn.editItems : [];
    if (allItems.length === 0) {
      throw new Error('该条旧记录不包含逐项修改元数据，请使用「整轮回退」还原。');
    }

    const idSet = Array.isArray(editIds) && editIds.length > 0 ? new Set(editIds.map(String)) : null;
    const selected = allItems.filter(item => {
      if (item.undoneAt) return false;
      if (idSet && !idSet.has(item.id)) return false;
      if (targetKind && item.targetKind !== targetKind) return false;
      if (annotationId && item.annotationId !== annotationId) return false;
      return Boolean(idSet || targetKind || annotationId);
    });

    if (selected.length === 0) {
      throw new Error('没有可撤销的对应修改项（可能已经撤销过）。');
    }

    const lockedSet = new Set(this.listLockedFiles());
    const lockedTargets = [...new Set(selected.map(it => normalizePaperRelPath(it.file, this.config)).filter(f => lockedSet.has(f)))];
    if (lockedTargets.length > 0) {
      throw new Error(`无法撤销：章节 ${lockedTargets.join(', ')} 当前已锁定，请先点击「解锁」后再撤销。`);
    }

    const fileMap = new Map();
    for (const item of [...selected].reverse()) {
      const safeRel = normalizePaperRelPath(item.file, this.config);
      const absPath = path.join(this.config.paperAbsDir, safeRel);
      if (!fs.existsSync(absPath)) {
        throw new Error(`目标论文文件不存在: ${safeRel}`);
      }
      const cur = fileMap.has(safeRel) ? fileMap.get(safeRel) : fs.readFileSync(absPath, 'utf8');
      let reverted;
      try {
        reverted = applySingleSearchReplace(cur, item.replace, item.search, safeRel, 0);
      } catch {
        throw new Error(
          `无法单独撤销 ${item.targetLabel}（${safeRel}）：该处文本在后续轮次已被再次修改。请改用「整轮回退」或先撤销更新的修改。`,
        );
      }
      validateLatexContent(reverted, safeRel);
      fileMap.set(safeRel, reverted);
    }

    const restoredFiles = [...fileMap.keys()];
    for (const [safeRel, content] of fileMap.entries()) {
      const absPath = path.join(this.config.paperAbsDir, safeRel);
      fs.writeFileSync(absPath, content, 'utf8');
    }

    const nowIso = new Date().toISOString();
    const undoneAnnIds = new Set();
    for (const item of selected) {
      item.undoneAt = nowIso;
      if (item.annotationId) undoneAnnIds.add(item.annotationId);
    }

    if (restoreAnnotations && undoneAnnIds.size > 0 && Array.isArray(turn.annotationsUsed)) {
      const existing = this._readAnnotationsStore();
      const seen = new Set(existing.map(a => a.id));
      for (const ann of turn.annotationsUsed) {
        if (ann?.id && undoneAnnIds.has(ann.id) && !seen.has(ann.id)) {
          existing.push(ann);
          seen.add(ann.id);
        }
      }
      this._writeAnnotationsStore(existing);
    }

    const allUndone = allItems.every(it => Boolean(it.undoneAt));
    if (allUndone) {
      turn.undoneAt = nowIso;
    }

    let commitResult = null;
    if (autoCommit || turn.commit?.committed) {
      commitResult = commitPaperChanges(this.config, {
        message: `docs(paper): undo ${selected.length} edit(s) from revision ${turn.id.slice(0, 8)}`,
        files: restoredFiles,
      });
    }

    this._writeRevisionsStore(turns);
    const {snapshots, ...publicTurn} = turn;
    return {
      undoneTurnId: turn.id,
      undoneEditIds: selected.map(it => it.id),
      restoredFiles,
      allUndone,
      turn: {
        ...publicTurn,
        canUndo: Boolean(!publicTurn.undoneAt && snapshots && Object.keys(snapshots.before || {}).length > 0),
      },
      annotations: this.listAnnotations(),
      commit: commitResult,
    };
  }

  // -------------------- Prompt Assembly & Safe Revision Execution --------------------

  _listTextFilesOnDisk() {
    const all = listPaperFiles(this.config);
    const sections = all.filter(f => f.kind === 'section').map(f => f.file);
    if (sections.length > 0) return sections;
    return all.filter(f => f.file.endsWith('.tex')).map(f => f.file);
  }

  _resolveTargetFiles({scope, activeFile, annotations}) {
    const annotatedFiles = [...new Set(annotations.map(a => normalizePaperRelPath(a.file, this.config)))];
    const textFiles = this._listTextFilesOnDisk();
    const safeActive = activeFile ? normalizePaperRelPath(activeFile, this.config) : (textFiles[0] || this.config.mainTex);

    if (scope === 'annotated') {
      return annotatedFiles.length > 0 ? annotatedFiles : [safeActive];
    }
    if (scope === 'all_text') {
      return [...new Set([...textFiles, ...annotatedFiles])];
    }
    if (scope === 'active_plus_annotated') {
      return [...new Set([safeActive, ...annotatedFiles])];
    }
    return annotatedFiles.length > 0 ? annotatedFiles : [safeActive];
  }

  _buildRevisionPrompt({macroPrompt, annotations, targetFiles, lockedFiles = [], fileContents, recentTurns}) {
    const rulesText = this.config.rulesFile && fs.existsSync(this.config.rulesFile)
      ? fs.readFileSync(this.config.rulesFile, 'utf8')
      : '';
    const termLoaded = loadTerminology(this.config);
    const termBlock = formatTerminologyPromptBlock(termLoaded.data);

    const historyContext = recentTurns.length > 0
      ? recentTurns.map((t, i) => (
          `Turn -${recentTurns.length - i} (${t.modelName}):\n` +
          `  User macro: ${t.macroPrompt || '(annotations only)'}\n` +
          `  Result summary: ${t.summary}`
        )).join('\n\n')
      : '(none)';

    const annotationsBlock = annotations.length > 0
      ? annotations.map((a, idx) => (
          `${idx + 1}. target="${a.id}" [${a.file} :: ${a.sentId}${a.line ? ` (around line ${a.line})` : ''}]\n` +
          `   Annotated sentence: "${a.quote || '(see file)'}"\n` +
          `   Author's revision note: ${a.note}`
        )).join('\n\n')
      : '(No sentence-level annotations attached for this turn.)';

    const lockedBlock = lockedFiles.length > 0
      ? lockedFiles.map(f => `- ${f} (LOCKED BY AUTHOR — DO NOT EMIT ANY <<<EDIT>>> FOR THIS FILE)`).join('\n')
      : '(none)';

    const filesBlock = targetFiles.map(rel => (
      `=== FILE: ${rel} ===\n${fileContents.get(rel)}\n=== END FILE: ${rel} ===`
    )).join('\n\n');

    const lines = [
      'You are an academic manuscript co-author and LaTeX editor.',
      'Follow these mandatory editing rules:',
      '- Keep every sentence concise, clear, and logically connected (Given-to-New flow).',
      '- Use pure ASCII ONLY (`<= 127`) inside `.tex` and `.bib` files (`---`, `--`, `` ``...\'\' ``; NEVER Unicode smart quotes, dashes, or non-ASCII characters in `.tex`).',
      '- Preserve balanced LaTeX braces, `% TODO` placeholders, `\\label{...}`, `\\ref{...}`, and citation keys unless explicitly asked to change them.',
      '- Strictly respect the terminology glossary and any project writing rules provided below.',
      '- NEVER modify any file listed in LOCKED FILES below.',
      '',
    ];

    if (rulesText.trim()) {
      lines.push(`--- AUTHORITATIVE WRITING RULES (${this.config.rulesRelPath}) ---`, rulesText.trim(), '');
    }

    lines.push(
      `--- AUTHORITATIVE TERMINOLOGY (${this.config.terminologyRelPath}) ---`,
      termBlock,
      '',
      '--- LOCKED FILES (READ-ONLY, DO NOT MODIFY) ---',
      lockedBlock,
      '',
      '--- RECENT WORKBENCH CONVERSATION CONTEXT ---',
      historyContext,
      '',
      '--- AUTHOR MACRO INSTRUCTION (OPTIONAL) ---',
      macroPrompt.trim() || '(None provided — execute strictly based on the sentence-level annotations below while maintaining smooth flow with neighboring sentences.)',
      '',
      '--- AUTHOR SENTENCE-LEVEL ANNOTATIONS ---',
      annotationsBlock,
      '',
      '--- TARGET PAPER FILES ---',
      filesBlock,
      '',
      '--- OUTPUT FORMAT CONTRACT (MANDATORY) ---',
      '1. First, output `<summary>` ... `</summary>` in concise Chinese summarizing how you addressed the macro instruction and each annotation (or answering the author if they asked a question without requesting edits).',
      '2. Next, for every modification to a target file, output a SEPARATE search-and-replace block for EACH distinct annotation or macro edit (so the author can inspect and undo each one independently!). Include `target="<exact annotation target id from above, or macro>"` and a brief Chinese `reason="..."` attribute (do NOT wrap blocks in markdown triple backticks, and do NOT escape LaTeX backslashes):',
      `<<<EDIT file="${targetFiles[0] || this.config.mainTex}" target="${targetFiles[0] || this.config.mainTex}::P1-S1" reason="简述这处改动的目的">>>`,
      '<<<SEARCH>>>',
      'exact existing lines copied verbatim from the file above (include enough context to be unique)',
      '<<<REPLACE>>>',
      'revised pure-ASCII LaTeX lines',
      '<<<END_EDIT>>>',
    );

    return lines.join('\n');
  }

  async _invokeRevisionModel({resolvedModel, prompt, signal, emit}) {
    if (resolvedModel.modelId.startsWith('openai:')) {
      const rawModel = resolvedModel.modelId.slice('openai:'.length);
      if (this.openaiCallImpl) {
        return this.openaiCallImpl({prompt, model: rawModel, signal});
      }
      const auth = this._getOpenAiAuth();
      const res = await callOpenAiCompatibleChat({
        baseUrl: auth.baseUrl,
        token: auth.token,
        model: rawModel,
        prompt,
        temperature: 0.2,
        timeoutMs: this.timeoutMs,
        signal,
      });
      emit('chunk', {text: res.text});
      return res;
    }

    if (resolvedModel.modelId.startsWith('ollama:')) {
      const rawModel = resolvedModel.modelId.slice('ollama:'.length);
      const ollamaUrl = this.settingsStore?.getRaw()?.llm?.ollama?.url || 'http://127.0.0.1:11434';
      const resp = await fetch(`${String(ollamaUrl).replace(/\/+$/, '')}/api/chat`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal,
        body: JSON.stringify({
          model: rawModel,
          stream: false,
          options: {temperature: 0.2},
          messages: [{role: 'user', content: prompt}],
        }),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`Ollama HTTP ${resp.status}: ${body.slice(0, 200)}`);
      }
      const data = await resp.json();
      const text = String(data?.message?.content || '').trim();
      if (!text) throw new Error('Ollama returned an empty revision response');
      emit('chunk', {text});
      return {text, usage: null};
    }

    // Default: Antigravity CLI (`agy acp --stdio`)
    let thoughtChars = 0;
    this.agyClient.binPath = this._getAgyBin();
    return this.agyClient.prompt({
      text: prompt,
      model: resolvedModel.modelId,
      timeoutMs: this.timeoutMs,
      signal,
      onThought: chunk => {
        thoughtChars += chunk.length;
        emit('thought', {chars: thoughtChars});
      },
      onChunk: chunk => {
        emit('chunk', {text: chunk});
      },
    });
  }

  async revise({
    macroPrompt = '',
    annotationIds = null,
    scope = 'smart',
    activeFile = '',
    familyId = '',
    reasoningEffort = '',
    modelId = '',
    autoCommit = false,
    clearAppliedAnnotations = true,
    signal = undefined,
    onEvent = null,
  } = {}) {
    const startedAt = Date.now();
    const emit = (type, payload) => {
      try {
        onEvent?.(type, payload);
      } catch {
        // Ignore SSE observer errors.
      }
    };

    const allAnnotations = this._readAnnotationsStore();
    const selectedAnnotations = Array.isArray(annotationIds)
      ? allAnnotations.filter(a => annotationIds.includes(a.id))
      : allAnnotations;

    const cleanMacro = String(macroPrompt || '').trim();
    if (!cleanMacro && selectedAnnotations.length === 0) {
      throw new Error('请至少输入宏观修改意见，或在句子右侧添加至少一条批注后再发送。');
    }

    emit('stage', {stage: 'validating_model', message: '正在校验模型与推理等级目录...'});
    const catalog = await this.getModelCatalog({refresh: false});
    const resolvedModel = resolveCatalogModelSelection(catalog, {familyId, reasoningEffort, modelId});

    const lockedFiles = this.listLockedFiles();
    const lockedSet = new Set(lockedFiles);
    const lockedAnnotated = [...new Set(
      selectedAnnotations
        .map(a => normalizePaperRelPath(a.file, this.config))
        .filter(f => lockedSet.has(f)),
    )];
    if (lockedAnnotated.length > 0) {
      throw new Error(`以下章节已锁定，禁止 AI 修改：${lockedAnnotated.join(', ')}。如需修改请先点击「解锁」。`);
    }

    const effectiveScope = (scope === 'smart' && cleanMacro)
      ? 'active_plus_annotated'
      : scope;
    const rawTargetFiles = this._resolveTargetFiles({
      scope: effectiveScope,
      activeFile: activeFile || this.config.mainTex,
      annotations: selectedAnnotations,
    });
    const targetFiles = rawTargetFiles.filter(f => !lockedSet.has(f));
    if (targetFiles.length === 0) {
      throw new Error(`当前目标章节（${rawTargetFiles.join(', ')}）均已锁定，已阻止 AI 修改。如需修改请先点击「解锁」。`);
    }

    const fileContents = new Map();
    for (const rel of targetFiles) {
      const abs = path.join(this.config.paperAbsDir, rel);
      if (!fs.existsSync(abs)) {
        throw new Error(`目标论文文件不存在: ${rel}`);
      }
      fileContents.set(rel, fs.readFileSync(abs, 'utf8'));
    }

    const priorTurns = this._readRevisionsStore().filter(t => !t.undoneAt).slice(-3);
    const prompt = this._buildRevisionPrompt({
      macroPrompt: cleanMacro,
      annotations: selectedAnnotations,
      targetFiles,
      lockedFiles,
      fileContents,
      recentTurns: priorTurns,
    });

    emit('stage', {
      stage: 'generating',
      message: `正在调用 ${resolvedModel.modelName} 推理改稿...`,
      model: resolvedModel,
      targetFiles,
      annotationCount: selectedAnnotations.length,
    });

    const llmRes = await this._invokeRevisionModel({resolvedModel, prompt, signal, emit});

    emit('stage', {stage: 'applying', message: '正在校验 ASCII、LaTeX 花括号与术语表并写入文件...'});
    const {summary, edits} = parseRevisionBlocks(llmRes.text, this.config);

    const nextContents = new Map(fileContents);
    const editCounts = new Map();
    const editItems = [];
    for (let i = 0; i < edits.length; i++) {
      const ed = edits[i];
      if (lockedSet.has(ed.file)) {
        throw new Error(`安全拦截：章节 ${ed.file} 当前已锁定，已拒绝写入模型的修改。`);
      }
      if (!nextContents.has(ed.file)) {
        const abs = path.join(this.config.paperAbsDir, ed.file);
        if (!fs.existsSync(abs)) {
          throw new Error(`模型尝试修改不存在的论文文件: ${ed.file}`);
        }
        const orig = fs.readFileSync(abs, 'utf8');
        fileContents.set(ed.file, orig);
        nextContents.set(ed.file, orig);
      }
      const beforeEdit = nextContents.get(ed.file);
      const updated = applySingleSearchReplace(beforeEdit, ed.search, ed.replace, ed.file, i);
      nextContents.set(ed.file, updated);
      editCounts.set(ed.file, (editCounts.get(ed.file) || 0) + 1);
      if (updated !== beforeEdit) {
        const attr = resolveEditAttribution(ed, selectedAnnotations, cleanMacro);
        const localStats = countDiffStats(ed.search, ed.replace);
        editItems.push({
          id: `edit-${i + 1}`,
          file: ed.file,
          targetKind: attr.targetKind,
          annotationId: attr.annotationId,
          sentId: attr.sentId,
          targetLabel: attr.targetLabel,
          sourceNote: attr.sourceNote,
          reason: ed.reason || '',
          search: ed.search,
          replace: ed.replace,
          addedLines: localStats.addedLines,
          removedLines: localStats.removedLines,
          wordChunks: localStats.wordChunks.slice(0, 600),
          undoneAt: null,
        });
      }
    }

    const termLoaded = loadTerminology(this.config);
    const changes = [];
    const beforeSnapshot = {};
    const afterSnapshot = {};

    for (const [rel, updated] of nextContents.entries()) {
      const original = fileContents.get(rel);
      if (updated === original) continue;
      validateLatexContent(updated, rel);
      const termCheck = checkTextAgainstTerminology(updated, rel, termLoaded.data, {
        subtreePrefix: this.config.paperSubtreePrefix,
      });
      const diffStats = countDiffStats(original, updated);
      beforeSnapshot[rel] = original;
      afterSnapshot[rel] = updated;
      changes.push({
        file: rel,
        editCount: editCounts.get(rel) || 1,
        addedLines: diffStats.addedLines,
        removedLines: diffStats.removedLines,
        wordChunks: diffStats.wordChunks,
        terminologyFindings: termCheck.findings,
      });
    }

    for (const ch of changes) {
      const abs = path.join(this.config.paperAbsDir, ch.file);
      fs.writeFileSync(abs, afterSnapshot[ch.file], 'utf8');
    }

    let commitResult = null;
    if (autoCommit && changes.length > 0) {
      emit('stage', {stage: 'committing', message: '正在创建论文 Git 提交快照...'});
      commitResult = commitPaperChanges(this.config, {
        message: `docs(paper): revise ${changes.map(c => path.posix.basename(c.file)).join(', ')} via workbench (${resolvedModel.modelId})`,
        files: changes.map(c => c.file),
      });
    }

    if (clearAppliedAnnotations && changes.length > 0 && selectedAnnotations.length > 0) {
      this.clearAnnotations({ids: selectedAnnotations.map(a => a.id)});
    }

    const turnRecord = {
      id: `rev-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      createdAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      modelId: resolvedModel.modelId,
      modelName: resolvedModel.modelName,
      familyId: resolvedModel.familyId,
      familyName: resolvedModel.familyName,
      reasoningEffort: resolvedModel.reasoningEffort,
      scope,
      targetFiles,
      macroPrompt: cleanMacro,
      annotationsUsed: selectedAnnotations,
      summary: summary || (changes.length > 0 ? `已完成 ${changes.length} 个文件的修改。` : '未生成文件修改。'),
      changes: changes.map(({wordChunks, ...rest}) => ({
        ...rest,
        wordChunks: wordChunks.slice(0, 1200),
      })),
      editItems,
      commit: commitResult,
      usage: llmRes.usage || null,
      snapshots: {
        before: beforeSnapshot,
        after: afterSnapshot,
      },
    };

    const turns = this._readRevisionsStore();
    turns.push(turnRecord);
    this._writeRevisionsStore(turns);

    const {snapshots, ...publicTurn} = turnRecord;
    return {
      turn: {
        ...publicTurn,
        canUndo: changes.length > 0,
      },
      annotations: this.listAnnotations(),
    };
  }

  async close() {
    await this.agyClient?.close?.();
  }
}
