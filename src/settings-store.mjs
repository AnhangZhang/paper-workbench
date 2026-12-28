// Persistent user settings store for Paper Workbench.
// Stored outside any paper repo (~/.paper-workbench/settings.json by default) so credentials
// and personal project lists are NEVER committed to Git or Overleaf.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveWorkbenchConfig} from './config.mjs';

export function getDefaultSettingsFile() {
  if (process.env.PAPER_WORKBENCH_SETTINGS) {
    return path.resolve(process.env.PAPER_WORKBENCH_SETTINGS);
  }
  return path.join(os.homedir(), '.paper-workbench', 'settings.json');
}

export function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function defaultSettings() {
  return {
    version: 1,
    activeProjectId: '',
    projects: [],
    llm: {
      activeBackend: 'auto', // 'auto' | 'agy' | 'openai' | 'ollama'
      agy: {
        binPath: '',
      },
      openai: {
        baseUrl: process.env.PAPER_WORKBENCH_BASE_URL || 'https://api.openai.com/v1',
        apiKey: '',
        model: process.env.PAPER_WORKBENCH_MODEL || 'gpt-4.1',
        authType: 'api_key', // 'api_key' | 'oauth_bearer'
      },
      oauth: {
        providerName: 'Custom OAuth 2.0',
        deviceAuthUrl: '',
        tokenUrl: '',
        clientId: '',
        scope: '',
        accessToken: '',
        refreshToken: '',
        tokenType: 'Bearer',
        expiresAt: '',
        accountLabel: '',
      },
      ollama: {
        url: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
        model: '',
      },
      google: {
        proxyUrl: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
      },
    },
  };
}

function mergeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    activeProjectId: typeof raw.activeProjectId === 'string' ? raw.activeProjectId : '',
    projects: Array.isArray(raw.projects) ? raw.projects.filter(p => p && typeof p.repoRoot === 'string') : [],
    llm: {
      activeBackend: ['auto', 'agy', 'openai', 'ollama'].includes(raw.llm?.activeBackend)
        ? raw.llm.activeBackend
        : base.llm.activeBackend,
      agy: {
        binPath: String(raw.llm?.agy?.binPath || '').trim(),
      },
      openai: {
        baseUrl: String(raw.llm?.openai?.baseUrl || base.llm.openai.baseUrl).trim(),
        apiKey: String(raw.llm?.openai?.apiKey || '').trim(),
        model: String(raw.llm?.openai?.model || base.llm.openai.model).trim(),
        authType: raw.llm?.openai?.authType === 'oauth_bearer' ? 'oauth_bearer' : 'api_key',
      },
      oauth: {
        providerName: String(raw.llm?.oauth?.providerName || base.llm.oauth.providerName).trim(),
        deviceAuthUrl: String(raw.llm?.oauth?.deviceAuthUrl || '').trim(),
        tokenUrl: String(raw.llm?.oauth?.tokenUrl || '').trim(),
        clientId: String(raw.llm?.oauth?.clientId || '').trim(),
        scope: String(raw.llm?.oauth?.scope || '').trim(),
        accessToken: String(raw.llm?.oauth?.accessToken || '').trim(),
        refreshToken: String(raw.llm?.oauth?.refreshToken || '').trim(),
        tokenType: String(raw.llm?.oauth?.tokenType || 'Bearer').trim(),
        expiresAt: String(raw.llm?.oauth?.expiresAt || '').trim(),
        accountLabel: String(raw.llm?.oauth?.accountLabel || '').trim(),
      },
      ollama: {
        url: String(raw.llm?.ollama?.url || base.llm.ollama.url).trim(),
        model: String(raw.llm?.ollama?.model || '').trim(),
      },
      google: {
        proxyUrl: String(raw.llm?.google?.proxyUrl ?? base.llm.google.proxyUrl).trim(),
      },
    },
  };
}

export class SettingsStore {
  constructor({settingsFile = getDefaultSettingsFile(), initialConfig = null} = {}) {
    this.settingsFile = path.resolve(settingsFile);
    this.data = this._load();
    if (initialConfig) {
      this.ensureProjectForConfig(initialConfig, {activate: true});
    }
  }

  _load() {
    if (!fs.existsSync(this.settingsFile)) {
      return defaultSettings();
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      return mergeSettings(parsed);
    } catch {
      return defaultSettings();
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.settingsFile), {recursive: true});
    const tmp = `${this.settingsFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, {encoding: 'utf8', mode: 0o600});
    fs.renameSync(tmp, this.settingsFile);
  }

  getRaw() {
    return this.data;
  }

  /**
   * Returns a safe, secret-redacted copy of settings for the Web UI.
   */
  getPublicSettings() {
    const d = this.data;
    const envOpenAiKey = process.env.PAPER_WORKBENCH_API_KEY || process.env.OPENAI_API_KEY || '';
    const effectiveApiKey = d.llm.openai.apiKey || envOpenAiKey;
    const hasOAuthToken = Boolean(d.llm.oauth.accessToken);

    return {
      version: d.version,
      settingsFile: this.settingsFile,
      activeProjectId: d.activeProjectId,
      projects: d.projects.map(p => ({...p})),
      llm: {
        activeBackend: d.llm.activeBackend,
        agy: {
          binPath: d.llm.agy.binPath,
        },
        openai: {
          baseUrl: d.llm.openai.baseUrl,
          model: d.llm.openai.model,
          authType: d.llm.openai.authType,
          hasApiKey: Boolean(effectiveApiKey),
          apiKeySource: d.llm.openai.apiKey ? 'settings' : (envOpenAiKey ? 'env' : 'none'),
          apiKeyMasked: maskSecret(effectiveApiKey),
        },
        oauth: {
          providerName: d.llm.oauth.providerName,
          deviceAuthUrl: d.llm.oauth.deviceAuthUrl,
          tokenUrl: d.llm.oauth.tokenUrl,
          clientId: d.llm.oauth.clientId,
          scope: d.llm.oauth.scope,
          connected: hasOAuthToken,
          tokenMasked: maskSecret(d.llm.oauth.accessToken),
          tokenType: d.llm.oauth.tokenType,
          expiresAt: d.llm.oauth.expiresAt,
          accountLabel: d.llm.oauth.accountLabel,
        },
        ollama: {
          url: d.llm.ollama.url,
          model: d.llm.ollama.model,
        },
        google: {
          proxyUrl: d.llm.google.proxyUrl,
        },
      },
    };
  }

  /**
   * Returns effective bearer token for OpenAI-compatible HTTP calls (OAuth token if authType='oauth_bearer', else API key / env).
   */
  getEffectiveOpenAiAuth() {
    const openai = this.data.llm.openai;
    const oauth = this.data.llm.oauth;
    if (openai.authType === 'oauth_bearer' && oauth.accessToken) {
      return {
        baseUrl: openai.baseUrl,
        token: oauth.accessToken,
        model: openai.model,
        authType: 'oauth_bearer',
      };
    }
    const token = openai.apiKey || process.env.PAPER_WORKBENCH_API_KEY || process.env.OPENAI_API_KEY || '';
    return {
      baseUrl: openai.baseUrl,
      token,
      model: openai.model,
      authType: 'api_key',
    };
  }

  updateLlmSettings(patch = {}) {
    const llm = this.data.llm;
    if (patch.activeBackend && ['auto', 'agy', 'openai', 'ollama'].includes(patch.activeBackend)) {
      llm.activeBackend = patch.activeBackend;
    }
    if (patch.agy && typeof patch.agy === 'object') {
      if (patch.agy.binPath !== undefined) llm.agy.binPath = String(patch.agy.binPath || '').trim();
    }
    if (patch.openai && typeof patch.openai === 'object') {
      if (patch.openai.baseUrl !== undefined) llm.openai.baseUrl = String(patch.openai.baseUrl || '').trim();
      if (patch.openai.model !== undefined) llm.openai.model = String(patch.openai.model || '').trim();
      if (patch.openai.authType !== undefined) {
        llm.openai.authType = patch.openai.authType === 'oauth_bearer' ? 'oauth_bearer' : 'api_key';
      }
      if (patch.openai.clearApiKey) {
        llm.openai.apiKey = '';
      } else if (typeof patch.openai.apiKey === 'string' && patch.openai.apiKey.trim()) {
        llm.openai.apiKey = patch.openai.apiKey.trim();
      }
    }
    if (patch.oauth && typeof patch.oauth === 'object') {
      const o = patch.oauth;
      if (o.providerName !== undefined) llm.oauth.providerName = String(o.providerName || '').trim();
      if (o.deviceAuthUrl !== undefined) llm.oauth.deviceAuthUrl = String(o.deviceAuthUrl || '').trim();
      if (o.tokenUrl !== undefined) llm.oauth.tokenUrl = String(o.tokenUrl || '').trim();
      if (o.clientId !== undefined) llm.oauth.clientId = String(o.clientId || '').trim();
      if (o.scope !== undefined) llm.oauth.scope = String(o.scope || '').trim();
      if (o.accountLabel !== undefined) llm.oauth.accountLabel = String(o.accountLabel || '').trim();
      if (o.clearToken) {
        llm.oauth.accessToken = '';
        llm.oauth.refreshToken = '';
        llm.oauth.expiresAt = '';
        llm.oauth.accountLabel = '';
      } else {
        if (typeof o.accessToken === 'string' && o.accessToken.trim()) {
          llm.oauth.accessToken = o.accessToken.trim();
        }
        if (typeof o.refreshToken === 'string' && o.refreshToken.trim()) {
          llm.oauth.refreshToken = o.refreshToken.trim();
        }
        if (typeof o.tokenType === 'string' && o.tokenType.trim()) {
          llm.oauth.tokenType = o.tokenType.trim();
        }
        if (o.expiresAt !== undefined) {
          llm.oauth.expiresAt = String(o.expiresAt || '').trim();
        }
      }
    }
    if (patch.ollama && typeof patch.ollama === 'object') {
      if (patch.ollama.url !== undefined) llm.ollama.url = String(patch.ollama.url || '').trim();
      if (patch.ollama.model !== undefined) llm.ollama.model = String(patch.ollama.model || '').trim();
    }
    if (patch.google && typeof patch.google === 'object') {
      if (patch.google.proxyUrl !== undefined) llm.google.proxyUrl = String(patch.google.proxyUrl || '').trim();
    }
    this._save();
    return this.getPublicSettings();
  }

  ensureProjectForConfig(config, {activate = false} = {}) {
    const absRoot = path.resolve(config.repoRoot);
    const paperDir = config.paperDirDisplay || '.';
    let existing = this.data.projects.find(
      p => path.resolve(p.repoRoot) === absRoot && (p.paperDir || '.') === paperDir,
    );
    if (!existing) {
      existing = {
        id: `proj-${crypto.randomBytes(4).toString('hex')}`,
        name: config.projectName || path.basename(absRoot),
        repoRoot: absRoot,
        paperDir,
        mainTex: config.mainTex || 'main.tex',
        terminologyFile: config.terminologyRelPath || '',
        rulesFile: config.rulesRelPath || '',
        overleafRemote: config.overleafRemote || 'overleaf',
        overleafBranch: config.overleafBranch || 'main',
        githubRemote: config.githubRemote || 'origin',
        githubBranch: config.githubBranch || '',
        updatedAt: new Date().toISOString(),
      };
      this.data.projects.push(existing);
    }
    if (activate || !this.data.activeProjectId) {
      this.data.activeProjectId = existing.id;
    }
    this._save();
    return existing;
  }

  upsertProject(input = {}) {
    const repoRoot = String(input.repoRoot || '').trim();
    if (!repoRoot) throw new Error('repoRoot is required');
    const absRoot = path.resolve(repoRoot);
    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
      throw new Error(`Project directory does not exist: ${absRoot}`);
    }

    // Validate configuration by resolving it.
    const resolved = resolveWorkbenchConfig({
      repoRoot: absRoot,
      paperDir: input.paperDir !== undefined && input.paperDir !== '' ? input.paperDir : undefined,
      mainTex: input.mainTex || 'main.tex',
      terminologyFile: input.terminologyFile || undefined,
      rulesFile: input.rulesFile || undefined,
      overleafRemote: input.overleafRemote || 'overleaf',
      overleafBranch: input.overleafBranch || 'main',
      projectName: input.name || '',
    });

    const id = String(input.id || '').trim() || `proj-${crypto.randomBytes(4).toString('hex')}`;
    const entry = {
      id,
      name: String(input.name || resolved.projectName || path.basename(absRoot)).trim(),
      repoRoot: absRoot,
      paperDir: resolved.paperDirDisplay,
      mainTex: resolved.mainTex,
      terminologyFile: input.terminologyFile ? String(input.terminologyFile).trim() : resolved.terminologyRelPath,
      rulesFile: input.rulesFile ? String(input.rulesFile).trim() : resolved.rulesRelPath,
      overleafRemote: resolved.overleafRemote,
      overleafBranch: resolved.overleafBranch,
      githubRemote: String(input.githubRemote || 'origin').trim() || 'origin',
      githubBranch: String(input.githubBranch || '').trim(),
      updatedAt: new Date().toISOString(),
    };

    const idx = this.data.projects.findIndex(p => p.id === id);
    if (idx >= 0) this.data.projects[idx] = entry;
    else this.data.projects.push(entry);

    if (input.activate !== false) {
      this.data.activeProjectId = entry.id;
    }
    this._save();
    return {project: entry, config: this.resolveProjectConfig(entry)};
  }

  deleteProject(projectId) {
    const id = String(projectId || '').trim();
    if (!id) throw new Error('projectId is required');
    const next = this.data.projects.filter(p => p.id !== id);
    if (next.length === this.data.projects.length) {
      throw new Error(`Project not found: ${id}`);
    }
    this.data.projects = next;
    if (this.data.activeProjectId === id) {
      this.data.activeProjectId = next[0]?.id || '';
    }
    this._save();
    return this.getPublicSettings();
  }

  selectProject(projectId) {
    const id = String(projectId || '').trim();
    const proj = this.data.projects.find(p => p.id === id);
    if (!proj) throw new Error(`Project not found: ${id}`);
    if (!fs.existsSync(proj.repoRoot) || !fs.statSync(proj.repoRoot).isDirectory()) {
      throw new Error(`Project directory no longer exists: ${proj.repoRoot}`);
    }
    this.data.activeProjectId = proj.id;
    this._save();
    return {project: proj, config: this.resolveProjectConfig(proj)};
  }

  getActiveProject() {
    return this.data.projects.find(p => p.id === this.data.activeProjectId) || this.data.projects[0] || null;
  }

  resolveProjectConfig(proj) {
    if (!proj) throw new Error('No active project configured');
    const cfg = resolveWorkbenchConfig({
      repoRoot: proj.repoRoot,
      paperDir: proj.paperDir,
      mainTex: proj.mainTex || 'main.tex',
      terminologyFile: proj.terminologyFile || undefined,
      rulesFile: proj.rulesFile || undefined,
      overleafRemote: proj.overleafRemote || 'overleaf',
      overleafBranch: proj.overleafBranch || 'main',
      projectName: proj.name || '',
    });
    return {
      ...cfg,
      projectId: proj.id,
      githubRemote: proj.githubRemote || 'origin',
      githubBranch: proj.githubBranch || '',
    };
  }
}
