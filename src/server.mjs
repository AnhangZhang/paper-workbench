// Local HTTP server for Paper Workbench (default port 58340).
// Pure Node.js ES module with zero external npm dependencies.
// Supports multi-project hot switching, GitHub & Overleaf Git config, OAuth / API LLM config,
// bilingual reading, terminology auditing, PDF preview, and AI-assisted revision.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {probeAntigravity} from './agy-client.mjs';
import {resolveWorkbenchConfig} from './config.mjs';
import {
  commitPaperChanges,
  configureGitRemote,
  getFileDiff,
  getGitHubStatus,
  getHistory,
  getOverleafStatus,
  getPaperWorkingStatus,
  initGitRepo,
  isGitRepository,
  listGitRemotes,
  listPaperAssets,
  listPaperFiles,
  normalizePaperRelPath,
  pushToGitHub,
  readFileAtRef,
  resolvePaperAssetAtRef,
  restorePaperVersion,
  syncOverleaf,
  testGitRemote,
} from './git-ops.mjs';
import {
  listOpenAiCompatibleModels,
  pollOAuthDeviceToken,
  startOAuthDeviceFlow,
} from './llm-http-client.mjs';
import {PaperPdfCompiler} from './pdf-compiler.mjs';
import {PaperReviser} from './reviser.mjs';
import {SettingsStore} from './settings-store.mjs';
import {
  auditPaperTerminology,
  checkTextAgainstTerminology,
  loadTerminology,
  saveTerminology,
} from './terminology.mjs';
import {parseBibTeX, parseLatexDocument} from './tex-parser.mjs';
import {PaperTranslator, normalizeProviderAlias, probeOllama} from './translator.mjs';

const WORKBENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_HTML = path.join(WORKBENCH_DIR, 'public/index.html');

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body exceeds limit');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function createPaperWorkbenchServer({
  config = null,
  repoRoot = null,
  paperDir = undefined,
  cacheFile = null,
  annotationsFile = null,
  revisionsFile = null,
  lockedFilesPath = null,
  settingsFile = undefined,
  settingsStore = null,
  htmlPath = DEFAULT_PUBLIC_HTML,
  translator = null,
  pdfCompiler = null,
  reviser = null,
} = {}) {
  const initialConfig = config || resolveWorkbenchConfig({
    repoRoot: repoRoot || process.cwd(),
    paperDir,
  });

  const store = settingsStore || new SettingsStore({
    settingsFile,
    initialConfig,
  });

  let activeConfig = {
    ...initialConfig,
    projectId: store.getActiveProject()?.id || '',
    githubRemote: store.getActiveProject()?.githubRemote || 'origin',
    githubBranch: store.getActiveProject()?.githubBranch || '',
  };

  const buildRuntime = cfg => ({
    translator: translator || new PaperTranslator({
      cacheFile: cacheFile || cfg.translationsCacheFile,
      terminologyProvider: () => loadTerminology(cfg),
      settingsStore: store,
    }),
    pdfCompiler: pdfCompiler || new PaperPdfCompiler({config: cfg}),
    reviser: reviser || new PaperReviser({
      config: cfg,
      annotationsFile: annotationsFile || cfg.annotationsFile,
      revisionsFile: revisionsFile || cfg.revisionsFile,
      lockedFilesPath: lockedFilesPath || cfg.lockedFilesFile,
      settingsStore: store,
    }),
  });

  let runtime = buildRuntime(activeConfig);

  const switchRuntime = async nextConfig => {
    const prev = runtime;
    activeConfig = nextConfig;
    runtime = buildRuntime(nextConfig);
    if (!translator) await prev.translator.close?.();
    if (!reviser) await prev.reviser.close?.();
  };

  const defaultFileFor = files => (
    files.find(f => /01_intro|introduction/i.test(f.file))?.file
    || files.find(f => f.kind === 'section')?.file
    || files.find(f => f.file === activeConfig.mainTex)?.file
    || files[0]?.file
    || activeConfig.mainTex
  );

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(htmlPath, 'utf8');
        sendHtml(res, 200, html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'paper-workbench',
          projectName: activeConfig.projectName,
          repoRoot: activeConfig.repoRoot,
          paperDir: activeConfig.paperDirDisplay,
          pid: process.pid,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/meta') {
        const files = listPaperFiles(activeConfig);
        const assets = listPaperAssets(activeConfig);
        const workingStatus = getPaperWorkingStatus(activeConfig);
        const translationProviders = await runtime.translator.detectProviders();
        const pdfStatus = runtime.pdfCompiler.getStatus();
        const annotations = runtime.reviser.listAnnotations();
        const lockedFiles = runtime.reviser.listLockedFiles();
        const gitRemotes = listGitRemotes(activeConfig);
        sendJson(res, 200, {
          ok: true,
          projectId: activeConfig.projectId || '',
          projectName: activeConfig.projectName,
          repoRoot: activeConfig.repoRoot,
          paperDir: activeConfig.paperDirDisplay,
          mainTex: activeConfig.mainTex,
          terminologyRelPath: activeConfig.terminologyRelPath,
          rulesRelPath: activeConfig.rulesRelPath,
          isGitRepo: gitRemotes.isGitRepo,
          gitBranch: gitRemotes.branch,
          overleafRemote: activeConfig.overleafRemote,
          githubRemote: activeConfig.githubRemote || 'origin',
          defaultFile: defaultFileFor(files),
          files,
          assets,
          workingStatus,
          translationProviders,
          pdfStatus,
          annotations,
          lockedFiles,
          settings: store.getPublicSettings(),
        });
        return;
      }

      // ==================== Settings, Projects, GitHub/Overleaf Remotes & OAuth ====================

      if (req.method === 'GET' && pathname === '/api/settings') {
        const remotes = listGitRemotes(activeConfig);
        const agy = probeAntigravity({agyBin: store.getRaw().llm.agy.binPath});
        sendJson(res, 200, {
          ok: true,
          settings: store.getPublicSettings(),
          activeConfig: {
            projectId: activeConfig.projectId || '',
            projectName: activeConfig.projectName,
            repoRoot: activeConfig.repoRoot,
            paperDir: activeConfig.paperDirDisplay,
            mainTex: activeConfig.mainTex,
            terminologyRelPath: activeConfig.terminologyRelPath,
            rulesRelPath: activeConfig.rulesRelPath,
            overleafRemote: activeConfig.overleafRemote,
            overleafBranch: activeConfig.overleafBranch,
            githubRemote: activeConfig.githubRemote || 'origin',
            githubBranch: activeConfig.githubBranch || remotes.branch || 'main',
          },
          git: remotes,
          agyAvailable: agy.available,
          agyBinPath: agy.binPath || '',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/llm') {
        const body = await readJsonBody(req);
        const settings = store.updateLlmSettings(body);
        sendJson(res, 200, {ok: true, settings});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/llm/test') {
        const body = await readJsonBody(req);
        const target = body.backend || store.getRaw().llm.activeBackend || 'openai';
        if (target === 'agy') {
          const agy = probeAntigravity({agyBin: body.binPath || store.getRaw().llm.agy.binPath});
          if (!agy.available) {
            sendJson(res, 200, {ok: true, connected: false, error: '未在本机找到 agy 可执行文件。'});
            return;
          }
          const catalog = await runtime.reviser.getModelCatalog({refresh: true});
          sendJson(res, 200, {
            ok: true,
            connected: catalog.available,
            modelCount: catalog.availableModels.length,
            models: catalog.availableModels.map(m => m.modelId).slice(0, 20),
          });
          return;
        }
        if (target === 'ollama') {
          const ollamaUrl = body.url || store.getRaw().llm.ollama.url || 'http://127.0.0.1:11434';
          const info = await probeOllama(ollamaUrl);
          sendJson(res, 200, {
            ok: true,
            connected: info.available,
            models: info.models,
            defaultModel: info.defaultModel,
            error: info.available ? '' : `无法连接 Ollama (${ollamaUrl})`,
          });
          return;
        }
        const auth = store.getEffectiveOpenAiAuth();
        const baseUrl = body.baseUrl || auth.baseUrl;
        const token = body.apiKey || auth.token;
        try {
          const resModels = await listOpenAiCompatibleModels({baseUrl, token});
          sendJson(res, 200, {
            ok: true,
            connected: true,
            modelCount: resModels.models.length,
            models: resModels.models.slice(0, 40),
          });
        } catch (err) {
          sendJson(res, 200, {ok: true, connected: false, error: err?.message || String(err)});
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/oauth/device/start') {
        const body = await readJsonBody(req);
        const rawOAuth = store.getRaw().llm.oauth;
        const deviceAuthUrl = String(body.deviceAuthUrl || rawOAuth.deviceAuthUrl || '').trim();
        const tokenUrl = String(body.tokenUrl || rawOAuth.tokenUrl || '').trim();
        const clientId = String(body.clientId || rawOAuth.clientId || '').trim();
        const scope = String(body.scope ?? rawOAuth.scope ?? '').trim();
        const providerName = String(body.providerName || rawOAuth.providerName || 'OAuth 2.0').trim();

        store.updateLlmSettings({
          oauth: {providerName, deviceAuthUrl, tokenUrl, clientId, scope},
        });
        const flow = await startOAuthDeviceFlow({deviceAuthUrl, clientId, scope});
        sendJson(res, 200, {ok: true, ...flow});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/oauth/device/poll') {
        const body = await readJsonBody(req);
        const rawOAuth = store.getRaw().llm.oauth;
        const tokenUrl = String(body.tokenUrl || rawOAuth.tokenUrl || '').trim();
        const clientId = String(body.clientId || rawOAuth.clientId || '').trim();
        const deviceCode = String(body.deviceCode || '').trim();

        const result = await pollOAuthDeviceToken({tokenUrl, clientId, deviceCode});
        if (result.status === 'authorized') {
          const settings = store.updateLlmSettings({
            openai: {authType: 'oauth_bearer'},
            oauth: {
              accessToken: result.accessToken,
              refreshToken: result.refreshToken,
              tokenType: result.tokenType,
              expiresAt: result.expiresAt,
            },
          });
          sendJson(res, 200, {ok: true, status: 'authorized', settings});
          return;
        }
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/oauth/logout') {
        const settings = store.updateLlmSettings({
          oauth: {clearToken: true},
          openai: {authType: 'api_key'},
        });
        sendJson(res, 200, {ok: true, settings});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/projects') {
        sendJson(res, 200, {
          ok: true,
          activeProjectId: store.getPublicSettings().activeProjectId,
          projects: store.getPublicSettings().projects,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const {project, config: nextConfig} = store.upsertProject(body);
        if (body.activate !== false) {
          await switchRuntime(nextConfig);
        }
        sendJson(res, 200, {
          ok: true,
          project,
          settings: store.getPublicSettings(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/select') {
        const body = await readJsonBody(req);
        const {project, config: nextConfig} = store.selectProject(body.projectId || body.id);
        await switchRuntime(nextConfig);
        sendJson(res, 200, {
          ok: true,
          project,
          settings: store.getPublicSettings(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/delete') {
        const body = await readJsonBody(req);
        const settings = store.deleteProject(body.projectId || body.id);
        const activeProj = store.getActiveProject();
        if (activeProj && activeProj.id !== activeConfig.projectId) {
          await switchRuntime(store.resolveProjectConfig(activeProj));
        }
        sendJson(res, 200, {ok: true, settings});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/git/remotes') {
        sendJson(res, 200, {ok: true, ...listGitRemotes(activeConfig)});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/git/init') {
        const result = initGitRepo(activeConfig);
        sendJson(res, 200, {ok: true, ...result, git: listGitRemotes(activeConfig)});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/git/remote') {
        const body = await readJsonBody(req);
        const result = configureGitRemote(activeConfig, {name: body.name, url: body.url});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/git/remote/test') {
        const body = await readJsonBody(req);
        const result = testGitRemote(activeConfig, {name: body.name, branch: body.branch || ''});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/github/status') {
        const fetchRemote = url.searchParams.get('fetch') !== '0';
        const status = getGitHubStatus(activeConfig, {fetchRemote});
        sendJson(res, 200, {ok: true, ...status});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/github/push') {
        const body = await readJsonBody(req);
        const result = pushToGitHub(activeConfig, {
          remote: body.remote || '',
          branch: body.branch || '',
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      // ==================== PDF, Assets, Documents ====================

      if (req.method === 'GET' && pathname === '/api/pdf/status') {
        sendJson(res, 200, {ok: true, ...runtime.pdfCompiler.getStatus()});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pdf/compile') {
        const result = await runtime.pdfCompiler.compile();
        sendJson(res, 200, {
          ...result,
          ok: true,
          compileOk: result.ok,
          pdfUrl: result.hasPdf ? `/api/pdf?t=${Date.now()}` : null,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/pdf') {
        const pdfBuf = runtime.pdfCompiler.readCompiledPdf();
        if (!pdfBuf) {
          sendJson(res, 404, {ok: false, error: '尚未编译论文 PDF，请先点击 Recompile。'});
          return;
        }
        const safeName = activeConfig.projectName.replace(/[^A-Za-z0-9._-]/g, '_') || 'paper';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdfBuf.length,
          'Content-Disposition': `inline; filename="${safeName}.pdf"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(pdfBuf);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/asset') {
        const rawPath = url.searchParams.get('path') || '';
        const ref = url.searchParams.get('ref') || '__WORKTREE__';
        const asset = resolvePaperAssetAtRef(activeConfig, rawPath, ref, {includeBuffer: true});
        if (!asset.exists || !asset.buffer) {
          sendJson(res, 404, {ok: false, error: `Asset "${rawPath}" not found at ref ${ref}`});
          return;
        }
        res.writeHead(200, {
          'Content-Type': asset.mime,
          'Content-Length': asset.buffer.length,
          'Content-Disposition': `inline; filename="${path.basename(asset.file)}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(asset.buffer);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/document') {
        const files = listPaperFiles(activeConfig);
        const rel = normalizePaperRelPath(url.searchParams.get('file') || defaultFileFor(files), activeConfig);
        const ref = url.searchParams.get('ref') || '__WORKTREE__';
        const providerParam = url.searchParams.get('provider') || 'auto';
        const modelParam = url.searchParams.get('model') || '';

        const docRes = readFileAtRef(activeConfig, rel, ref);
        if (!docRes.exists) {
          sendJson(res, 404, {ok: false, error: `File ${rel} not found at ref ${ref}`});
          return;
        }
        const bibFile = files.find(f => f.kind === 'bib')?.file || 'references.bib';
        let bibRes = readFileAtRef(activeConfig, bibFile, ref);
        if (!bibRes.exists && ref !== '__WORKTREE__') {
          bibRes = readFileAtRef(activeConfig, bibFile, '__WORKTREE__');
        }
        const bibEntries = parseBibTeX(bibRes.exists ? bibRes.content : '');
        const parsed = parseLatexDocument(docRes.content, {filePath: rel, bibEntries});

        for (const block of parsed.blocks) {
          if (block.kind === 'figure' && Array.isArray(block.images)) {
            block.images = block.images.map(img => {
              try {
                const resolved = resolvePaperAssetAtRef(activeConfig, img.rawPath, ref, {includeBuffer: false});
                return {
                  ...img,
                  exists: resolved.exists,
                  resolvedFile: resolved.exists ? resolved.file : '',
                  mime: resolved.mime || '',
                  size: resolved.size || 0,
                };
              } catch {
                return {...img, exists: false, resolvedFile: '', mime: '', size: 0};
              }
            });
          }
        }

        const info = await runtime.translator.detectProviders();
        const normalizedParam = normalizeProviderAlias(providerParam);
        const resolvedProvider = normalizedParam === 'auto' ? info.defaultProvider : normalizedParam;
        const providerMeta = info.providers.find(p => p.id === resolvedProvider);
        const resolvedModel = modelParam || providerMeta?.defaultModel || '';

        const lookupItems = [];
        for (const block of parsed.blocks) {
          for (const item of block.items) {
            if (!item.isTodo && item.plainText) {
              lookupItems.push({id: item.id, text: item.plainText});
            }
          }
        }
        const translations = runtime.translator.lookupCached(lookupItems, {
          provider: resolvedProvider,
          model: resolvedModel,
          mode: 'sentence',
        });
        const termLoaded = loadTerminology(activeConfig);
        const termCheck = checkTextAgainstTerminology(docRes.content, rel, termLoaded.data, {
          subtreePrefix: activeConfig.paperSubtreePrefix,
        });

        sendJson(res, 200, {
          ok: true,
          file: rel,
          ref,
          locked: runtime.reviser.isFileLocked(rel),
          rawTex: docRes.content,
          parsed,
          bibEntries,
          translations,
          terminologyFindings: termCheck.findings,
          terminologySha256: termLoaded.sha256,
          resolvedTranslator: {provider: resolvedProvider, model: resolvedModel},
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/history') {
        const fileParam = url.searchParams.get('file');
        const limit = Number(url.searchParams.get('limit') || 40);
        const history = getHistory(activeConfig, {file: fileParam || null, limit});
        sendJson(res, 200, {ok: true, ...history});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/diff') {
        const rel = normalizePaperRelPath(url.searchParams.get('file') || activeConfig.mainTex, activeConfig);
        const fromRef = url.searchParams.get('from') || 'PARENT';
        const toRef = url.searchParams.get('to') || '__WORKTREE__';
        const diff = getFileDiff(activeConfig, {file: rel, fromRef, toRef});
        sendJson(res, 200, {ok: true, ...diff});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/commit') {
        const body = await readJsonBody(req);
        const result = commitPaperChanges(activeConfig, {
          message: body.message,
          files: Array.isArray(body.files) ? body.files : null,
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/locks') {
        sendJson(res, 200, {ok: true, lockedFiles: runtime.reviser.listLockedFiles()});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/locks') {
        const body = await readJsonBody(req);
        if (!body.file) throw new Error('file is required');
        let result;
        if (body.action === 'toggle' || typeof body.locked !== 'boolean') {
          if (body.action === 'lock') result = runtime.reviser.setFileLocked(body.file, true);
          else if (body.action === 'unlock') result = runtime.reviser.setFileLocked(body.file, false);
          else result = runtime.reviser.toggleFileLocked(body.file);
        } else {
          result = runtime.reviser.setFileLocked(body.file, body.locked);
        }
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/restore') {
        const body = await readJsonBody(req);
        const scope = body.scope || 'file';
        const lockedFiles = runtime.reviser.listLockedFiles();
        if (scope === 'file' && body.file && runtime.reviser.isFileLocked(body.file)) {
          throw new Error(`章节 ${normalizePaperRelPath(body.file, activeConfig)} 当前已锁定，无法恢复历史版本，请先解锁。`);
        }
        if (scope === 'all' && lockedFiles.length > 0) {
          throw new Error(`存在已锁定章节（${lockedFiles.join(', ')}），无法执行整目录恢复，请先解锁。`);
        }
        const result = restorePaperVersion(activeConfig, {
          sha: body.sha,
          scope,
          file: body.file || null,
          autoSnapshot: body.autoSnapshot !== false,
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate') {
        const body = await readJsonBody(req);
        const result = await runtime.translator.translate({
          text: body.text,
          mode: body.mode || 'sentence',
          provider: body.provider || 'auto',
          model: body.model || '',
          force: Boolean(body.force),
          context: body.context || '',
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate/stream') {
        const body = await readJsonBody(req);
        const provider = body.provider || 'auto';
        const model = body.model || '';
        const force = Boolean(body.force);
        let items = Array.isArray(body.items) ? body.items : null;

        if (!items) {
          const rel = normalizePaperRelPath(body.file || activeConfig.mainTex, activeConfig);
          const ref = body.ref || '__WORKTREE__';
          const docRes = readFileAtRef(activeConfig, rel, ref);
          if (!docRes.exists) {
            sendJson(res, 404, {ok: false, error: `File ${rel} not found`});
            return;
          }
          const files = listPaperFiles(activeConfig);
          const bibFile = files.find(f => f.kind === 'bib')?.file || 'references.bib';
          const bibRes = readFileAtRef(activeConfig, bibFile, ref);
          const bibEntries = parseBibTeX(bibRes.exists ? bibRes.content : '');
          const parsed = parseLatexDocument(docRes.content, {filePath: rel, bibEntries});
          items = [];
          for (const block of parsed.blocks) {
            for (const item of block.items) {
              if (!item.isTodo && item.plainText) items.push({id: item.id, text: item.plainText});
            }
          }
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });

        const emit = (event, data) => {
          if (res.writableEnded || controller.signal.aborted) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        emit('start', {total: items.length});

        await runtime.translator.translateBatch({
          items,
          provider,
          model,
          force,
          signal: controller.signal,
          onItem: ({item, index, result}) => {
            emit('item', {
              id: item.id,
              index,
              total: items.length,
              ...result,
            });
          },
          onError: ({item, index, error}) => {
            emit('item_error', {
              id: item.id,
              index,
              total: items.length,
              error: error?.message || String(error),
            });
          },
        });

        emit('done', {total: items.length, aborted: controller.signal.aborted});
        if (!res.writableEnded) res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overleaf/status') {
        const fetchRemote = url.searchParams.get('fetch') !== '0';
        const status = getOverleafStatus(activeConfig, {fetchRemote});
        const lockedFiles = runtime.reviser.listLockedFiles();
        const lockedSet = new Set(lockedFiles);
        if (Array.isArray(status.fileItems)) {
          status.fileItems = status.fileItems.map(item => ({
            ...item,
            locked: lockedSet.has(item.file),
          }));
        }
        sendJson(res, 200, {ok: true, ...status, lockedFiles});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/overleaf/sync') {
        const body = await readJsonBody(req);
        const result = syncOverleaf(activeConfig, {
          mode: body.mode || 'sync',
          conflictResolution: body.conflictResolution || 'ask',
          commitPending: body.commitPending !== false,
          files: Array.isArray(body.files) ? body.files : null,
          lockedFiles: runtime.reviser.listLockedFiles(),
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/terminology') {
        const loaded = loadTerminology(activeConfig);
        const report = auditPaperTerminology(activeConfig);
        sendJson(res, 200, {
          ...report,
          ok: true,
          okAudit: report.ok,
          version: loaded.data.version,
          description: loaded.data.description,
          terms: loaded.data.terms,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/terminology') {
        const body = await readJsonBody(req);
        const loaded = loadTerminology(activeConfig);
        const current = loaded.data;
        let nextData;

        if (body.action === 'upsert') {
          if (!body.term || typeof body.term !== 'object') {
            throw new Error('Unsupported terminology payload: term object is required');
          }
          const incomingId = String(body.term.id || '').trim();
          const idx = current.terms.findIndex(t => t.id === incomingId);
          const nextTerms = [...current.terms];
          if (idx >= 0) nextTerms[idx] = body.term;
          else nextTerms.push(body.term);
          nextData = {...current, terms: nextTerms};
        } else if (body.action === 'delete') {
          const targetId = String(body.id || '').trim();
          if (!targetId) throw new Error('Term id is required');
          const nextTerms = current.terms.filter(t => t.id !== targetId);
          if (nextTerms.length === current.terms.length) {
            throw new Error(`Invalid terminology id: ${targetId} not found`);
          }
          nextData = {...current, terms: nextTerms};
        } else if (Array.isArray(body.terms)) {
          nextData = {...current, terms: body.terms};
        } else {
          throw new Error('Unsupported terminology action');
        }

        const saved = saveTerminology(activeConfig, nextData);
        const report = auditPaperTerminology(activeConfig);
        sendJson(res, 200, {
          ...report,
          ok: true,
          okAudit: report.ok,
          version: saved.data.version,
          description: saved.data.description,
          terms: saved.data.terms,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/annotations') {
        sendJson(res, 200, {ok: true, ...runtime.reviser.listAnnotations()});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/annotations') {
        const body = await readJsonBody(req);
        const action = body.action || 'upsert';
        let result;
        if (action === 'upsert') {
          result = runtime.reviser.upsertAnnotation({
            file: body.file,
            sentId: body.sentId,
            line: body.line,
            quote: body.quote,
            note: body.note,
          });
        } else if (action === 'delete') {
          result = runtime.reviser.deleteAnnotation({
            id: body.id,
            file: body.file,
            sentId: body.sentId,
          });
        } else if (action === 'clear') {
          result = runtime.reviser.clearAnnotations({
            file: body.file || null,
            ids: Array.isArray(body.ids) ? body.ids : null,
          });
        } else {
          throw new Error(`Unsupported annotations action: ${action}`);
        }
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/revise/models') {
        const refresh = url.searchParams.get('refresh') === '1';
        const catalog = await runtime.reviser.getModelCatalog({refresh});
        sendJson(res, 200, {ok: true, ...catalog});
        return;
      }

      if (req.method === 'GET' && pathname === '/api/revise/history') {
        sendJson(res, 200, {ok: true, turns: runtime.reviser.listRevisions()});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/revise/history/clear') {
        sendJson(res, 200, {ok: true, turns: runtime.reviser.clearRevisionHistory()});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/revise/undo') {
        const body = await readJsonBody(req);
        const hasGranular = (Array.isArray(body.editIds) && body.editIds.length > 0)
          || Boolean(body.targetKind)
          || Boolean(body.annotationId);
        const undone = hasGranular
          ? runtime.reviser.undoRevisionItems(body.turnId, {
              editIds: Array.isArray(body.editIds) ? body.editIds : null,
              targetKind: body.targetKind || null,
              annotationId: body.annotationId || null,
              restoreAnnotations: body.restoreAnnotations !== false,
              autoCommit: Boolean(body.autoCommit),
            })
          : runtime.reviser.undoRevision(body.turnId, {
              restoreAnnotations: body.restoreAnnotations !== false,
              autoCommit: Boolean(body.autoCommit),
            });
        sendJson(res, 200, {ok: true, ...undone});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/revise') {
        const body = await readJsonBody(req);
        const result = await runtime.reviser.revise({
          macroPrompt: body.macroPrompt || '',
          annotationIds: Array.isArray(body.annotationIds) ? body.annotationIds : null,
          scope: body.scope || 'smart',
          activeFile: body.activeFile || activeConfig.mainTex,
          familyId: body.familyId || '',
          reasoningEffort: body.reasoningEffort || '',
          modelId: body.modelId || '',
          autoCommit: Boolean(body.autoCommit),
          clearAppliedAnnotations: body.clearAppliedAnnotations !== false,
        });
        sendJson(res, 200, {ok: true, ...result});
        return;
      }

      if (req.method === 'POST' && pathname === '/api/revise/stream') {
        const body = await readJsonBody(req);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });

        const emit = (event, data) => {
          if (res.writableEnded || controller.signal.aborted) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        try {
          const result = await runtime.reviser.revise({
            macroPrompt: body.macroPrompt || '',
            annotationIds: Array.isArray(body.annotationIds) ? body.annotationIds : null,
            scope: body.scope || 'smart',
            activeFile: body.activeFile || activeConfig.mainTex,
            familyId: body.familyId || '',
            reasoningEffort: body.reasoningEffort || '',
            modelId: body.modelId || '',
            autoCommit: Boolean(body.autoCommit),
            clearAppliedAnnotations: body.clearAppliedAnnotations !== false,
            signal: controller.signal,
            onEvent: (event, payload) => emit(event, payload),
          });
          emit('done', {ok: true, ...result});
        } catch (err) {
          if (!res.writableEnded && !controller.signal.aborted) {
            res.write(`event: error\ndata: ${JSON.stringify({ok: false, error: err?.message || String(err)})}\n\n`);
          }
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      sendJson(res, 404, {ok: false, error: `Not found: ${req.method} ${pathname}`});
    } catch (err) {
      const msg = err?.message || String(err);
      const status = /Invalid|Path traversal|Temporary|required|Unsupported|does not exist|已锁定|至少选择/.test(msg) ? 400 : 500;
      if (!res.headersSent) sendJson(res, status, {ok: false, error: msg});
      else if (!res.writableEnded) res.end();
    }
  });

  server.on('close', () => {
    void runtime.translator.close?.();
    void runtime.reviser.close?.();
  });

  return server;
}
