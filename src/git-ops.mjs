// Safe, paper-scoped Git version management, Overleaf 3-way sync, and GitHub remote engine.
// Supports both standalone paper repositories (paperDir = ".") and monorepo subtrees (e.g. "paper/overleaf").
// NEVER runs repo-wide `git checkout`, NEVER stages temp/cache files, and NEVER force-pushes.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveWorkbenchConfig} from './config.mjs';
import {computeWordDiff, computeLineDiff} from './tex-parser.mjs';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ASSET_MIME_MAP = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
};
const ASSET_EXT_PRIORITY = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'];
const IGNORED_TEMP_BASENAMES = new Set(['live.main.tex']);
const IGNORED_TEMP_EXTS = new Set(['.aux', '.log', '.out', '.toc', '.bbl', '.blg', '.fls', '.fdb_latexmk', '.gz']);

function asConfig(configOrRoot) {
  if (configOrRoot && typeof configOrRoot === 'object' && configOrRoot.paperAbsDir) {
    return configOrRoot;
  }
  return resolveWorkbenchConfig({repoRoot: typeof configOrRoot === 'string' ? configOrRoot : process.cwd()});
}

export function sanitizeGitUrl(url) {
  return String(url || '').trim().replace(/(https?:\/\/)([^\s/@]+@)/gi, '$1[REDACTED]@');
}

function isIgnoredTemp(relPosix, cfg = null) {
  const norm = String(relPosix || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm) return true;
  if (norm === '.git' || norm.startsWith('.git/')) return true;
  if (norm === '.paper-workbench' || norm.startsWith('.paper-workbench/')) return true;
  if (norm === '.cache' || norm.startsWith('.cache/')) return true;
  if (norm === 'node_modules' || norm.startsWith('node_modules/')) return true;
  if (cfg?.cacheRelPrefix && (norm === cfg.cacheRelPrefix || norm.startsWith(`${cfg.cacheRelPrefix}/`))) {
    return true;
  }
  const base = path.posix.basename(norm);
  if (IGNORED_TEMP_BASENAMES.has(base)) return true;
  if (base.startsWith('live.') && base.endsWith('.tex')) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return IGNORED_TEMP_EXTS.has(ext);
}

function toRepoPath(cfg, rel) {
  return cfg.paperSubtreePrefix ? `${cfg.paperSubtreePrefix}/${rel}` : rel;
}

function fromRepoPath(cfg, repoPath) {
  const clean = String(repoPath || '').replaceAll('\\', '/');
  if (!cfg.paperSubtreePrefix) return clean;
  const prefix = `${cfg.paperSubtreePrefix}/`;
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : null;
}

function treeRefFor(cfg, commitRef = 'HEAD') {
  return cfg.paperSubtreePrefix ? `${commitRef}:${cfg.paperSubtreePrefix}` : `${commitRef}^{tree}`;
}

export function normalizePaperRelPath(inputPath, cfg = null) {
  let cleaned = String(inputPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (cfg?.paperSubtreePrefix && cleaned.startsWith(`${cfg.paperSubtreePrefix}/`)) {
    cleaned = cleaned.slice(cfg.paperSubtreePrefix.length + 1);
  }
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('.')) {
    throw new Error(`Invalid paper relative path: ${inputPath}`);
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Path traversal rejected: ${inputPath}`);
  }
  if (isIgnoredTemp(normalized, cfg)) {
    throw new Error(`Temporary or cache file is excluded: ${normalized}`);
  }
  return normalized;
}

export function runGit(root, args, {env = {}, allowFail = false, input = undefined, rawBuffer = false, timeout = 120000} = {}) {
  try {
    const out = execFileSync('git', args, {
      cwd: root,
      encoding: rawBuffer ? undefined : 'utf8',
      input,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: {...process.env, GIT_TERMINAL_PROMPT: '0', ...env},
    });
    return {ok: true, status: 0, stdout: rawBuffer ? out : String(out || ''), stderr: ''};
  } catch (err) {
    const stdout = rawBuffer ? (err.stdout || Buffer.alloc(0)) : String(err.stdout || '');
    const stderr = String(err.stderr || err.message || '');
    if (allowFail) {
      return {ok: false, status: err.status ?? 1, stdout, stderr};
    }
    const sanitized = sanitizeGitUrl(stderr).trim();
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${sanitized || stdout}`);
  }
}

export function isGitRepository(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  const res = runGit(cfg.repoRoot, ['rev-parse', '--is-inside-work-tree'], {allowFail: true});
  return res.ok && res.stdout.trim() === 'true';
}

export function initGitRepo(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  if (isGitRepository(cfg)) {
    return {initialized: false, alreadyGit: true, repoRoot: cfg.repoRoot};
  }
  runGit(cfg.repoRoot, ['init', '-b', 'main'], {allowFail: true});
  if (!isGitRepository(cfg)) {
    runGit(cfg.repoRoot, ['init']);
  }
  const gitignorePath = path.join(cfg.repoRoot, '.gitignore');
  const ignoreEntries = ['.paper-workbench/', 'live.*.tex', '*.aux', '*.log', '*.out', '*.bbl', '*.blg'];
  let existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const toAppend = ignoreEntries.filter(line => !existing.includes(line));
  if (toAppend.length > 0) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(gitignorePath, `${existing}${prefix}${toAppend.join('\n')}\n`, 'utf8');
  }
  return {initialized: true, alreadyGit: false, repoRoot: cfg.repoRoot};
}

export function listGitRemotes(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    return {isGitRepo: false, branch: '', remotes: []};
  }
  const branchRes = runGit(cfg.repoRoot, ['symbolic-ref', '--short', 'HEAD'], {allowFail: true});
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const res = runGit(cfg.repoRoot, ['remote', '-v'], {allowFail: true});
  const map = new Map();
  if (res.ok) {
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (!m) continue;
      if (!map.has(m[1])) {
        map.set(m[1], {name: m[1], fetchUrl: '', pushUrl: ''});
      }
      const entry = map.get(m[1]);
      if (m[3] === 'fetch') entry.fetchUrl = sanitizeGitUrl(m[2]);
      if (m[3] === 'push') entry.pushUrl = sanitizeGitUrl(m[2]);
    }
  }
  return {
    isGitRepo: true,
    branch,
    remotes: [...map.values()],
  };
}

export function configureGitRemote(configOrRoot, {name, url}) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    throw new Error('当前目录尚未初始化 Git 仓库，请先初始化 Git。');
  }
  const cleanName = String(name || '').trim();
  const cleanUrl = String(url || '').trim();
  if (!REMOTE_NAME_RE.test(cleanName)) {
    throw new Error(`Invalid Git remote name: ${cleanName}`);
  }
  if (!cleanUrl || /\s/.test(cleanUrl)) {
    throw new Error('Valid Git remote URL is required (no whitespace)');
  }

  const existing = runGit(cfg.repoRoot, ['remote', 'get-url', cleanName], {allowFail: true});
  if (existing.ok) {
    runGit(cfg.repoRoot, ['remote', 'set-url', cleanName, cleanUrl]);
  } else {
    runGit(cfg.repoRoot, ['remote', 'add', cleanName, cleanUrl]);
  }
  return {
    ok: true,
    name: cleanName,
    url: sanitizeGitUrl(cleanUrl),
    updated: existing.ok,
    remotes: listGitRemotes(cfg).remotes,
  };
}

export function testGitRemote(configOrRoot, {name, branch = ''} = {}) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    return {ok: false, error: '当前目录尚未初始化 Git 仓库。'};
  }
  const cleanName = String(name || '').trim();
  if (!REMOTE_NAME_RE.test(cleanName)) {
    throw new Error(`Invalid Git remote name: ${cleanName}`);
  }
  const urlRes = runGit(cfg.repoRoot, ['remote', 'get-url', cleanName], {allowFail: true});
  if (!urlRes.ok) {
    return {ok: false, configured: false, name: cleanName, error: `Remote "${cleanName}" is not configured.`};
  }
  const args = ['ls-remote', '--heads', cleanName];
  if (branch) args.push(`refs/heads/${branch}`);
  const ls = runGit(cfg.repoRoot, args, {allowFail: true, timeout: 30000});
  if (!ls.ok) {
    return {
      ok: false,
      configured: true,
      name: cleanName,
      url: sanitizeGitUrl(urlRes.stdout),
      error: sanitizeGitUrl(ls.stderr || ls.stdout || 'Failed to reach remote').trim(),
    };
  }
  const heads = ls.stdout.trim().split(/\r?\n/).filter(Boolean).map(l => {
    const [sha, ref] = l.split(/\s+/);
    return {sha, ref};
  });
  return {
    ok: true,
    configured: true,
    name: cleanName,
    url: sanitizeGitUrl(urlRes.stdout),
    heads,
  };
}

export function getGitHubStatus(configOrRoot, {remote = '', branch = '', fetchRemote = true} = {}) {
  const cfg = asConfig(configOrRoot);
  const remoteName = String(remote || cfg.githubRemote || 'origin').trim();
  if (!isGitRepository(cfg)) {
    return {isGitRepo: false, configured: false, remote: remoteName, error: '当前目录尚未初始化 Git 仓库。'};
  }
  const urlRes = runGit(cfg.repoRoot, ['remote', 'get-url', remoteName], {allowFail: true});
  if (!urlRes.ok) {
    return {
      isGitRepo: true,
      configured: false,
      remote: remoteName,
      error: `Git remote "${remoteName}" 尚未配置。`,
    };
  }
  const remoteUrl = sanitizeGitUrl(urlRes.stdout);
  const branchRes = runGit(cfg.repoRoot, ['symbolic-ref', '--short', 'HEAD'], {allowFail: true});
  const currentBranch = String(branch || cfg.githubBranch || (branchRes.ok ? branchRes.stdout.trim() : '') || 'main').trim();

  const localHeadRes = runGit(cfg.repoRoot, ['rev-parse', 'HEAD'], {allowFail: true});
  const localHead = localHeadRes.ok ? localHeadRes.stdout.trim() : '';

  let fetchError = null;
  if (fetchRemote) {
    const f = runGit(cfg.repoRoot, ['fetch', remoteName, currentBranch], {allowFail: true, timeout: 30000});
    if (!f.ok && !/couldn't find remote ref/i.test(f.stderr)) {
      fetchError = sanitizeGitUrl(f.stderr).trim();
    }
  }

  const remoteTipRes = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${remoteName}/${currentBranch}`], {allowFail: true});
  const remoteHead = remoteTipRes.ok ? remoteTipRes.stdout.trim() : '';

  let ahead = 0;
  let behind = 0;
  let syncState = 'unpushed';
  if (localHead && remoteHead) {
    if (localHead === remoteHead) {
      syncState = 'synced';
    } else {
      const counts = runGit(cfg.repoRoot, ['rev-list', '--left-right', '--count', `${localHead}...${remoteHead}`], {allowFail: true});
      if (counts.ok) {
        const [a, b] = counts.stdout.trim().split(/\s+/).map(Number);
        ahead = a || 0;
        behind = b || 0;
        if (ahead > 0 && behind > 0) syncState = 'diverged';
        else if (ahead > 0) syncState = 'ahead';
        else if (behind > 0) syncState = 'behind';
        else syncState = 'synced';
      }
    }
  } else if (!localHead) {
    syncState = 'no_commits';
  }

  return {
    isGitRepo: true,
    configured: true,
    remote: remoteName,
    remoteUrl,
    branch: currentBranch,
    localHead,
    localShortSha: localHead ? localHead.slice(0, 8) : '',
    remoteHead,
    remoteShortSha: remoteHead ? remoteHead.slice(0, 8) : '',
    ahead,
    behind,
    syncState,
    fetchError,
  };
}

export function pushToGitHub(configOrRoot, {remote = '', branch = ''} = {}) {
  const cfg = asConfig(configOrRoot);
  const status = getGitHubStatus(cfg, {remote, branch, fetchRemote: false});
  if (!status.isGitRepo) throw new Error('当前目录尚未初始化 Git 仓库。');
  if (!status.configured) throw new Error(status.error || 'GitHub remote 未配置。');
  if (!status.localHead) throw new Error('当前仓库尚无任何提交，请先提交论文改动后再推送。');

  runGit(cfg.repoRoot, ['push', '-u', status.remote, `${status.branch}:${status.branch}`], {timeout: 60000});
  const verified = runGit(cfg.repoRoot, ['ls-remote', '--heads', status.remote, `refs/heads/${status.branch}`], {allowFail: true});
  const remoteSha = verified.ok ? (verified.stdout.trim().split(/\s+/)[0] || '') : '';
  return {
    pushed: true,
    remote: status.remote,
    branch: status.branch,
    localHead: status.localHead,
    remoteHead: remoteSha,
    verified: Boolean(remoteSha && remoteSha === status.localHead),
    afterStatus: getGitHubStatus(cfg, {remote: status.remote, branch: status.branch, fetchRemote: false}),
  };
}

export function getPaperWorkingStatus(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    return {isGitRepo: false, dirtyFiles: [], ignoredTempFiles: [], otherDirtyCount: 0};
  }
  const res = runGit(cfg.repoRoot, ['status', '--porcelain=v1', '-uall']);
  const dirtyFiles = [];
  const ignoredTempFiles = [];
  let otherDirtyCount = 0;

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const xy = line.slice(0, 2);
    let rawPath = line.slice(3).trim();
    if (rawPath.includes(' -> ')) rawPath = rawPath.split(' -> ').pop().trim();
    rawPath = rawPath.replace(/^"|"$/g, '').replaceAll('\\', '/');
    const rel = fromRepoPath(cfg, rawPath);
    if (rel !== null) {
      if (isIgnoredTemp(rel, cfg)) ignoredTempFiles.push(rel);
      else dirtyFiles.push({file: rel, repoPath: rawPath, code: xy.trim() || xy});
    } else {
      otherDirtyCount++;
    }
  }
  return {isGitRepo: true, dirtyFiles, ignoredTempFiles, otherDirtyCount};
}

export function listPaperFiles(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  const baseDir = cfg.paperAbsDir;
  const files = [];
  const skipDirs = new Set(['Template', '.git', '.paper-workbench', '.cache', 'node_modules']);

  const walk = (dir, relDir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredTemp(rel, cfg)) continue;
        if (rel.endsWith('.tex') || rel.endsWith('.bib')) {
          files.push(rel);
        }
      }
    }
  };
  walk(baseDir, '');

  files.sort((a, b) => {
    const rank = f => (f.startsWith('Text/') || f.startsWith('sections/') ? 0 : f === cfg.mainTex ? 1 : f.endsWith('.bib') ? 2 : 3);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });

  const status = getPaperWorkingStatus(cfg);
  const dirtySet = new Set(status.dirtyFiles.map(d => d.file));
  return files.map(file => ({
    file,
    repoPath: toRepoPath(cfg, file),
    dirty: dirtySet.has(file),
    kind: file.endsWith('.bib') ? 'bib' : file === cfg.mainTex ? 'main' : 'section',
  }));
}

export function listPaperAssets(configOrRoot) {
  const cfg = asConfig(configOrRoot);
  const baseDir = cfg.paperAbsDir;
  const assets = [];
  const skipDirs = new Set(['Template', '.git', '.paper-workbench', '.cache', 'node_modules']);

  const walk = (dir, relDir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredTemp(rel, cfg)) continue;
        const ext = path.extname(rel).toLowerCase();
        const mime = ASSET_MIME_MAP[ext];
        if (!mime) continue;
        const st = fs.statSync(path.join(dir, entry.name));
        assets.push({file: rel, ext, mime, size: st.size});
      }
    }
  };
  walk(baseDir, '');
  assets.sort((a, b) => a.file.localeCompare(b.file));
  const status = getPaperWorkingStatus(cfg);
  const dirtySet = new Set(status.dirtyFiles.map(d => d.file));
  return assets.map(a => ({...a, dirty: dirtySet.has(a.file)}));
}

export function resolvePaperAssetAtRef(configOrRoot, rawAssetPath, ref = '__WORKTREE__', {includeBuffer = true} = {}) {
  const cfg = asConfig(configOrRoot);
  const cleaned = String(rawAssetPath || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!cleaned) {
    throw new Error('Asset path is required');
  }
  const normalized = normalizePaperRelPath(cleaned, cfg);
  const explicitExt = path.extname(normalized).toLowerCase();
  const candidates = [];
  const pushUnique = p => {
    const safe = normalizePaperRelPath(p, cfg);
    if (!candidates.includes(safe)) candidates.push(safe);
  };

  if (explicitExt && ASSET_MIME_MAP[explicitExt]) {
    pushUnique(normalized);
    if (!normalized.includes('/')) {
      pushUnique(`Figure/${normalized}`);
      pushUnique(`figures/${normalized}`);
    }
  } else {
    for (const ext of ASSET_EXT_PRIORITY) {
      pushUnique(`${normalized}${ext}`);
      if (!normalized.includes('/')) {
        pushUnique(`Figure/${normalized}${ext}`);
        pushUnique(`figures/${normalized}${ext}`);
      }
    }
  }

  const useWorktree = !ref || ref === '__WORKTREE__';
  if (!useWorktree && ref !== 'HEAD' && !SHA_RE.test(ref)) {
    throw new Error(`Invalid git ref: ${ref}`);
  }

  for (const cand of candidates) {
    const ext = path.extname(cand).toLowerCase();
    const mime = ASSET_MIME_MAP[ext];
    if (!mime) continue;
    if (useWorktree) {
      const abs = path.join(cfg.paperAbsDir, cand);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const buffer = includeBuffer ? fs.readFileSync(abs) : null;
        const size = buffer ? buffer.length : fs.statSync(abs).size;
        return {exists: true, file: cand, ext, mime, size, buffer, ref: '__WORKTREE__'};
      }
    } else if (isGitRepository(cfg)) {
      const repoPath = toRepoPath(cfg, cand);
      if (includeBuffer) {
        const res = runGit(cfg.repoRoot, ['show', `${ref}:${repoPath}`], {allowFail: true, rawBuffer: true});
        if (res.ok) {
          return {exists: true, file: cand, ext, mime, size: res.stdout.length, buffer: res.stdout, ref};
        }
      } else {
        const res = runGit(cfg.repoRoot, ['cat-file', '-s', `${ref}:${repoPath}`], {allowFail: true});
        if (res.ok) {
          return {exists: true, file: cand, ext, mime, size: Number(res.stdout.trim()) || 0, buffer: null, ref};
        }
      }
    }
  }

  return {exists: false, file: normalized, ext: explicitExt || '', mime: '', size: 0, buffer: null, ref: useWorktree ? '__WORKTREE__' : ref};
}

export function getHistory(configOrRoot, {file = null, limit = 40} = {}) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    return {
      isGitRepo: false,
      file: file ? normalizePaperRelPath(file, cfg) : null,
      headSha: null,
      workingDirty: false,
      dirtyFiles: [],
      ignoredTempFiles: [],
      otherDirtyCount: 0,
      commits: [],
    };
  }

  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
  const targetPath = file
    ? toRepoPath(cfg, normalizePaperRelPath(file, cfg))
    : (cfg.paperSubtreePrefix || '.');
  const sep = '\x1f';
  const recSep = '\x1e';
  const args = [
    'log',
    '-n', String(safeLimit),
    `--format=${recSep}%H${sep}%h${sep}%aI${sep}%an${sep}%s${sep}%P`,
    '--name-status',
    '--',
    targetPath,
  ];
  const res = runGit(cfg.repoRoot, args, {allowFail: true});
  const commits = [];
  if (res.ok) {
    for (const record of res.stdout.split(recSep)) {
      const trimmed = record.trim();
      if (!trimmed) continue;
      const lines = trimmed.split(/\r?\n/);
      const [sha, shortSha, date, author, subject, parentsRaw] = lines[0].split(sep);
      if (!sha || !SHA_RE.test(sha)) continue;
      const changedFiles = [];
      for (const fl of lines.slice(1)) {
        const m = fl.match(/^([A-Z]\d*)\t(.+)$/);
        if (!m) continue;
        const parts = m[2].split('\t');
        const repoPath = parts[parts.length - 1].replaceAll('\\', '/');
        const rel = fromRepoPath(cfg, repoPath);
        if (rel !== null && !isIgnoredTemp(rel, cfg)) {
          changedFiles.push({status: m[1], file: rel});
        }
      }
      const parents = (parentsRaw || '').split(/\s+/).filter(Boolean);
      commits.push({
        sha,
        shortSha,
        date,
        author,
        subject,
        parentSha: parents[0] || null,
        changedFiles,
      });
    }
  }

  const working = getPaperWorkingStatus(cfg);
  const fileDirty = file
    ? working.dirtyFiles.some(d => d.file === normalizePaperRelPath(file, cfg))
    : working.dirtyFiles.length > 0;

  return {
    isGitRepo: true,
    file: file ? normalizePaperRelPath(file, cfg) : null,
    headSha: commits[0]?.sha || null,
    workingDirty: fileDirty,
    dirtyFiles: working.dirtyFiles,
    ignoredTempFiles: working.ignoredTempFiles,
    otherDirtyCount: working.otherDirtyCount,
    commits,
  };
}

export function readFileAtRef(configOrRoot, file, ref = '__WORKTREE__') {
  const cfg = asConfig(configOrRoot);
  const rel = normalizePaperRelPath(file, cfg);
  const repoPath = toRepoPath(cfg, rel);
  if (!ref || ref === '__WORKTREE__') {
    const abs = path.join(cfg.paperAbsDir, rel);
    if (!fs.existsSync(abs)) return {exists: false, content: '', ref: '__WORKTREE__', file: rel};
    return {exists: true, content: fs.readFileSync(abs, 'utf8'), ref: '__WORKTREE__', file: rel};
  }
  if (!isGitRepository(cfg)) {
    return {exists: false, content: '', ref, file: rel};
  }
  if (ref !== 'HEAD' && !SHA_RE.test(ref)) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
  const res = runGit(cfg.repoRoot, ['show', `${ref}:${repoPath}`], {allowFail: true});
  if (!res.ok) return {exists: false, content: '', ref, file: rel};
  return {exists: true, content: res.stdout, ref, file: rel};
}

export function getFileDiff(configOrRoot, {file, fromRef, toRef = '__WORKTREE__'}) {
  const cfg = asConfig(configOrRoot);
  const rel = normalizePaperRelPath(file, cfg);
  let resolvedFrom = fromRef;
  if (!resolvedFrom || resolvedFrom === 'PARENT') {
    if (toRef === '__WORKTREE__') {
      resolvedFrom = 'HEAD';
    } else if (SHA_RE.test(toRef) && isGitRepository(cfg)) {
      const parentRes = runGit(cfg.repoRoot, ['rev-parse', `${toRef}^`], {allowFail: true});
      resolvedFrom = parentRes.ok ? parentRes.stdout.trim() : null;
    }
  }

  const oldDoc = resolvedFrom ? readFileAtRef(cfg, rel, resolvedFrom) : {exists: false, content: ''};
  const newDoc = readFileAtRef(cfg, rel, toRef);

  const wordChunks = computeWordDiff(oldDoc.content, newDoc.content);
  const lineChunks = computeLineDiff(oldDoc.content, newDoc.content);

  let addedLines = 0;
  let removedLines = 0;
  for (const c of lineChunks) {
    const count = c.value.split('\n').length - 1;
    if (c.type === 'add') addedLines += count;
    else if (c.type === 'del') removedLines += count;
  }

  return {
    file: rel,
    fromRef: resolvedFrom || '(empty)',
    toRef,
    changed: oldDoc.content !== newDoc.content,
    stats: {addedLines, removedLines},
    wordChunks,
    lineChunks,
  };
}

export function commitPaperChanges(configOrRoot, {message, files = null} = {}) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    throw new Error('当前目录尚未初始化 Git 仓库，请先在设置中初始化 Git。');
  }
  const working = getPaperWorkingStatus(cfg);
  const targets = files && files.length
    ? files.map(f => toRepoPath(cfg, normalizePaperRelPath(f, cfg)))
    : working.dirtyFiles.map(d => d.repoPath);

  if (targets.length === 0) {
    return {committed: false, reason: `No uncommitted changes in ${cfg.paperDirDisplay} to commit.`};
  }

  if (cfg.paperSubtreePrefix) {
    const preStaged = runGit(cfg.repoRoot, ['diff', '--cached', '--name-only']).stdout.trim().split(/\r?\n/).filter(Boolean);
    const foreignStaged = preStaged.filter(p => !p.startsWith(`${cfg.paperSubtreePrefix}/`));
    if (foreignStaged.length > 0) {
      throw new Error(`Refusing to commit while non-paper files are already staged in Git index: ${foreignStaged.slice(0, 5).join(', ')}`);
    }
  }

  runGit(cfg.repoRoot, ['add', '-A', '--', ...targets]);
  const stagedNow = runGit(cfg.repoRoot, ['diff', '--cached', '--name-only']).stdout.trim().split(/\r?\n/).filter(Boolean);
  if (stagedNow.length === 0) {
    return {committed: false, reason: 'No effective diff after staging.'};
  }
  const badStaged = stagedNow.filter(p => {
    const rel = fromRepoPath(cfg, p);
    return rel === null || isIgnoredTemp(rel, cfg);
  });
  if (badStaged.length > 0) {
    runGit(cfg.repoRoot, ['reset', 'HEAD', '--', ...badStaged], {allowFail: true});
    throw new Error(`Safety guard blocked staging unexpected path(s): ${badStaged.join(', ')}`);
  }

  const commitMsg = String(message || 'docs(paper): update manuscript from paper workbench').trim();
  runGit(cfg.repoRoot, ['commit', '-m', commitMsg]);
  const newSha = runGit(cfg.repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
  return {committed: true, sha: newSha, shortSha: newSha.slice(0, 8), stagedFiles: stagedNow};
}

export function restorePaperVersion(configOrRoot, {sha, scope = 'file', file = null, autoSnapshot = true} = {}) {
  const cfg = asConfig(configOrRoot);
  if (!isGitRepository(cfg)) {
    throw new Error('当前目录尚未初始化 Git 仓库。');
  }
  if (!sha || !SHA_RE.test(sha)) {
    throw new Error(`Invalid target commit SHA: ${sha}`);
  }
  const fullSha = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${sha}^{commit}`]).stdout.trim();
  const shortSha = fullSha.slice(0, 8);

  if (cfg.paperSubtreePrefix) {
    const preStaged = runGit(cfg.repoRoot, ['diff', '--cached', '--name-only']).stdout.trim().split(/\r?\n/).filter(Boolean);
    const foreignStaged = preStaged.filter(p => !p.startsWith(`${cfg.paperSubtreePrefix}/`));
    if (foreignStaged.length > 0) {
      throw new Error(`Refusing restore while non-paper files are staged in Git index: ${foreignStaged.slice(0, 5).join(', ')}`);
    }
  }

  let snapshot = null;
  const working = getPaperWorkingStatus(cfg);
  if (autoSnapshot && working.dirtyFiles.length > 0) {
    snapshot = commitPaperChanges(cfg, {
      message: `docs(paper): snapshot before restoring ${scope === 'file' && file ? normalizePaperRelPath(file, cfg) : cfg.paperDirDisplay} to ${shortSha}`,
    });
  }

  const touchedRepoPaths = [];
  if (scope === 'file') {
    if (!file) throw new Error('Target file is required when scope="file"');
    const rel = normalizePaperRelPath(file, cfg);
    const repoPath = toRepoPath(cfg, rel);
    const inCommit = runGit(cfg.repoRoot, ['cat-file', '-e', `${fullSha}:${repoPath}`], {allowFail: true});
    if (!inCommit.ok) {
      throw new Error(`File ${rel} did not exist in commit ${shortSha}`);
    }
    runGit(cfg.repoRoot, ['checkout', fullSha, '--', repoPath]);
    touchedRepoPaths.push(repoPath);
  } else if (scope === 'all') {
    const pathSpec = cfg.paperSubtreePrefix || '.';
    const currentTracked = runGit(cfg.repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD', '--', pathSpec])
      .stdout.trim().split(/\r?\n/).filter(Boolean);
    const targetTracked = runGit(cfg.repoRoot, ['ls-tree', '-r', '--name-only', fullSha, '--', pathSpec])
      .stdout.trim().split(/\r?\n/).filter(Boolean);
    const targetSet = new Set(targetTracked);

    for (const repoPath of currentTracked) {
      const rel = fromRepoPath(cfg, repoPath);
      if (rel === null || isIgnoredTemp(rel, cfg)) continue;
      if (!targetSet.has(repoPath)) {
        const abs = path.join(cfg.repoRoot, repoPath);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
        touchedRepoPaths.push(repoPath);
      }
    }
    for (const repoPath of targetTracked) {
      const rel = fromRepoPath(cfg, repoPath);
      if (rel === null || isIgnoredTemp(rel, cfg)) continue;
      runGit(cfg.repoRoot, ['checkout', fullSha, '--', repoPath]);
      touchedRepoPaths.push(repoPath);
    }
  } else {
    throw new Error(`Unsupported restore scope: ${scope}`);
  }

  const restoreCommit = commitPaperChanges(cfg, {
    message: `docs(paper): restore ${scope === 'file' ? normalizePaperRelPath(file, cfg) : cfg.paperDirDisplay} to ${shortSha}`,
    files: [...new Set(touchedRepoPaths)].map(p => fromRepoPath(cfg, p)).filter(Boolean),
  });

  return {
    restoredTo: fullSha,
    shortSha,
    scope,
    file: file ? normalizePaperRelPath(file, cfg) : null,
    snapshot,
    restoreCommit,
  };
}

// --- Overleaf Safe Status & Two-Way Sync ---

function readSyncCacheFile(cfg) {
  const file = cfg.overleafSyncCacheFile;
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeSyncCacheFile(cfg, payload) {
  fs.mkdirSync(path.dirname(cfg.overleafSyncCacheFile), {recursive: true});
  fs.writeFileSync(cfg.overleafSyncCacheFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function hashWorktreeFile(cfg, repoPath, absPath) {
  try {
    const buf = fs.readFileSync(absPath);
    const res = runGit(cfg.repoRoot, ['hash-object', '--stdin', `--path=${repoPath}`], {input: buf, allowFail: true});
    if (res.ok && /^[0-9a-f]{40}$/i.test(res.stdout.trim())) {
      return res.stdout.trim();
    }
  } catch {
    // Fallback below.
  }
  return null;
}

function buildTreeWithPatches(cfg, baseTree, patches) {
  if (!patches || patches.size === 0) return baseTree;
  const tmpIdx = path.join(os.tmpdir(), `paper-workbench-ol-tree-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const env = {GIT_INDEX_FILE: tmpIdx};
  try {
    if (baseTree) {
      runGit(cfg.repoRoot, ['read-tree', baseTree], {env});
    }
    for (const [rel, entry] of patches.entries()) {
      if (entry && entry.oid) {
        const mode = entry.mode || '100644';
        runGit(cfg.repoRoot, ['update-index', '--add', '--cacheinfo', `${mode},${entry.oid},${rel}`], {env});
      } else {
        runGit(cfg.repoRoot, ['update-index', '--force-remove', '--', rel], {env, allowFail: true});
      }
    }
    return runGit(cfg.repoRoot, ['write-tree'], {env}).stdout.trim();
  } finally {
    try { if (fs.existsSync(tmpIdx)) fs.unlinkSync(tmpIdx); } catch {}
  }
}

function buildEffectiveBaseTree(cfg, baseSha, fileBases) {
  const baseTree = baseSha
    ? runGit(cfg.repoRoot, ['rev-parse', `${baseSha}^{tree}`], {allowFail: true}).stdout.trim()
    : null;
  if (!baseTree || !fileBases || typeof fileBases !== 'object') return baseTree;
  const entries = Object.entries(fileBases);
  if (entries.length === 0) return baseTree;

  const patches = new Map();
  for (const [rawRel, val] of entries) {
    let rel;
    try {
      rel = normalizePaperRelPath(rawRel, cfg);
    } catch {
      continue;
    }
    if (val === null) {
      patches.set(rel, null);
    } else if (val && typeof val === 'object' && typeof val.oid === 'string' && SHA_RE.test(val.oid)) {
      if (runGit(cfg.repoRoot, ['cat-file', '-e', val.oid], {allowFail: true}).ok) {
        patches.set(rel, {mode: val.mode || '100644', oid: val.oid});
      }
    } else if (typeof val === 'string' && SHA_RE.test(val)) {
      if (runGit(cfg.repoRoot, ['cat-file', '-e', val], {allowFail: true}).ok) {
        patches.set(rel, {mode: '100644', oid: val});
      }
    }
  }
  return patches.size > 0 ? buildTreeWithPatches(cfg, baseTree, patches) : baseTree;
}

function sortOverleafFileItems(items) {
  const stateRank = item => {
    if (item.conflict) return 0;
    if (item.syncState === 'diverged') return 1;
    if (item.syncState === 'ahead') return 2;
    if (item.syncState === 'behind') return 3;
    return 4;
  };
  const pathRank = f => (f.startsWith('Text/') ? 0 : f === 'main.tex' ? 1 : f.endsWith('.bib') ? 2 : f.startsWith('Figure/') ? 3 : 4);
  return items.sort((a, b) => {
    const sr = stateRank(a) - stateRank(b);
    if (sr !== 0) return sr;
    const pr = pathRank(a.file) - pathRank(b.file);
    if (pr !== 0) return pr;
    return a.file.localeCompare(b.file);
  });
}

function findLastSyncedOverleafSha(cfg, remoteTip) {
  const cached = readSyncCacheFile(cfg);
  if (cached?.lastSyncedSha && SHA_RE.test(cached.lastSyncedSha)) {
    const check = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${cached.lastSyncedSha}^{commit}`], {allowFail: true});
    if (check.ok) return check.stdout.trim();
  }

  const pathSpec = cfg.paperSubtreePrefix || '.';
  const trailerRes = runGit(cfg.repoRoot, ['log', '-n', '20', '--grep=Overleaf-Sync-Base:', '--format=%B', '--', pathSpec], {allowFail: true});
  if (trailerRes.ok) {
    const m = trailerRes.stdout.match(/Overleaf-Sync-Base:\s*([0-9a-f]{7,40})/i);
    if (m) {
      const check = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${m[1]}^{commit}`], {allowFail: true});
      if (check.ok) return check.stdout.trim();
    }
  }

  if (!cfg.paperSubtreePrefix) {
    const baseRes = runGit(cfg.repoRoot, ['merge-base', 'HEAD', remoteTip], {allowFail: true});
    if (baseRes.ok && baseRes.stdout.trim()) return baseRes.stdout.trim();
    return null;
  }

  const currentPaperTree = runGit(cfg.repoRoot, ['rev-parse', treeRefFor(cfg, 'HEAD')], {allowFail: true}).stdout.trim();
  if (cached?.splitSha && cached?.splitPaperTree === currentPaperTree) {
    const baseRes = runGit(cfg.repoRoot, ['merge-base', cached.splitSha, remoteTip], {allowFail: true});
    if (baseRes.ok && baseRes.stdout.trim()) return baseRes.stdout.trim();
  }

  const importRes = runGit(cfg.repoRoot, ['log', '-n', '1', `--grep=git-subtree-dir: ${cfg.paperSubtreePrefix}`, '--format=%B'], {allowFail: true});
  const splitMatch = importRes.ok ? importRes.stdout.match(/git-subtree-split:\s*([0-9a-f]{7,40})/i) : null;
  if (splitMatch) {
    const splitRes = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${splitMatch[1]}^{commit}`], {allowFail: true});
    if (splitRes.ok) {
      const baseRes = runGit(cfg.repoRoot, ['merge-base', splitRes.stdout.trim(), remoteTip], {allowFail: true});
      if (baseRes.ok && baseRes.stdout.trim()) return baseRes.stdout.trim();
    }
  }

  const splitRes = runGit(cfg.repoRoot, ['subtree', 'split', `--prefix=${cfg.paperSubtreePrefix}`, 'HEAD'], {allowFail: true});
  if (splitRes.ok) {
    const localSplit = splitRes.stdout.trim();
    const baseRes = runGit(cfg.repoRoot, ['merge-base', localSplit, remoteTip], {allowFail: true});
    if (baseRes.ok && baseRes.stdout.trim()) return baseRes.stdout.trim();
  }
  return null;
}

function getTreeFilesMap(cfg, treeish) {
  const res = runGit(cfg.repoRoot, ['ls-tree', '-r', treeish]);
  const map = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.match(/^(\d+)\s+(\w+)\s+([0-9a-f]{40})\t(.+)$/);
    if (!m) continue;
    const rel = m[4].replace(/^"|"$/g, '').replaceAll('\\', '/');
    if (isIgnoredTemp(rel, cfg)) continue;
    map.set(rel, {mode: m[1], type: m[2], oid: m[3]});
  }
  return map;
}

function parseMergeTreeConflicts(stdout) {
  const lines = stdout.split(/\r?\n/);
  const mergedTree = (lines[0] || '').trim();
  const conflictSet = new Set();
  for (const line of lines.slice(1)) {
    const m = line.match(/^\d+\s+[0-9a-f]{40}\s+[123]\t(.+)$/);
    if (m) conflictSet.add(m[1].replace(/^"|"$/g, '').replaceAll('\\', '/'));
  }
  return {mergedTree, conflicts: [...conflictSet].sort()};
}

function resolveMergeTree(cfg, {baseTree, localTree, remoteTree, conflictResolution = 'ask'}) {
  const args = ['merge-tree', '--write-tree'];
  if (baseTree) args.push(`--merge-base=${baseTree}`);
  args.push(localTree, remoteTree);
  const res = runGit(cfg.repoRoot, args, {allowFail: true});
  const {mergedTree, conflicts} = parseMergeTreeConflicts(res.stdout);

  if (res.ok && conflicts.length === 0) {
    return {ok: true, tree: mergedTree, conflicts: []};
  }
  if (conflictResolution === 'ask') {
    return {ok: false, tree: mergedTree, conflicts, rawDetail: res.stdout};
  }
  if (conflictResolution !== 'local' && conflictResolution !== 'remote') {
    throw new Error(`Invalid conflictResolution: ${conflictResolution}`);
  }

  const tmpIdx = path.join(os.tmpdir(), `paper-workbench-ol-idx-${process.pid}-${Date.now()}`);
  const env = {GIT_INDEX_FILE: tmpIdx};
  try {
    runGit(cfg.repoRoot, ['read-tree', mergedTree], {env});
    const chosenMap = getTreeFilesMap(cfg, conflictResolution === 'local' ? localTree : remoteTree);
    for (const rel of conflicts) {
      const chosen = chosenMap.get(rel);
      if (chosen) {
        runGit(cfg.repoRoot, ['update-index', '--add', '--cacheinfo', `${chosen.mode},${chosen.oid},${rel}`], {env});
      } else {
        runGit(cfg.repoRoot, ['update-index', '--force-remove', '--', rel], {env, allowFail: true});
      }
    }
    const finalTree = runGit(cfg.repoRoot, ['write-tree'], {env}).stdout.trim();
    return {ok: true, tree: finalTree, conflicts, resolvedWith: conflictResolution};
  } finally {
    try { if (fs.existsSync(tmpIdx)) fs.unlinkSync(tmpIdx); } catch {}
  }
}

export function getOverleafStatus(configOrRoot, {fetchRemote = true} = {}) {
  const cfg = asConfig(configOrRoot);
  const remoteName = cfg.overleafRemote || 'overleaf';
  const branchName = cfg.overleafBranch || 'main';
  if (!isGitRepository(cfg)) {
    return {configured: false, isGitRepo: false, error: '当前目录尚未初始化 Git 仓库。'};
  }
  const remoteCheck = runGit(cfg.repoRoot, ['remote', 'get-url', remoteName], {allowFail: true});
  if (!remoteCheck.ok) {
    return {
      configured: false,
      isGitRepo: true,
      remote: remoteName,
      branch: branchName,
      error: `Git remote "${remoteName}" 尚未配置，请在「设置 → Git 与 Overleaf」中填写 Overleaf Git URL。`,
    };
  }
  const remoteUrl = sanitizeGitUrl(remoteCheck.stdout);

  let fetchError = null;
  if (fetchRemote) {
    const f = runGit(cfg.repoRoot, ['fetch', remoteName, branchName], {allowFail: true, timeout: 45000});
    if (!f.ok) fetchError = sanitizeGitUrl(f.stderr).trim() || `Failed to fetch ${remoteName}/${branchName}`;
  }

  const remoteTipRes = runGit(cfg.repoRoot, ['rev-parse', '--verify', `${remoteName}/${branchName}`], {allowFail: true});
  if (!remoteTipRes.ok) {
    return {
      configured: true,
      isGitRepo: true,
      remote: remoteName,
      branch: branchName,
      remoteUrl,
      error: fetchError || `${remoteName}/${branchName} ref not found. Run git fetch ${remoteName} ${branchName}.`,
    };
  }
  const remoteTip = remoteTipRes.stdout.trim();
  const remoteTree = runGit(cfg.repoRoot, ['rev-parse', `${remoteTip}^{tree}`]).stdout.trim();
  const localTreeRes = runGit(cfg.repoRoot, ['rev-parse', treeRefFor(cfg, 'HEAD')], {allowFail: true});
  if (!localTreeRes.ok) {
    return {
      configured: true,
      isGitRepo: true,
      remote: remoteName,
      branch: branchName,
      remoteUrl,
      error: '本地仓库尚无提交记录，请先提交论文文件后再同步 Overleaf。',
    };
  }
  const localTree = localTreeRes.stdout.trim();
  const cachedSync = readSyncCacheFile(cfg);
  const baseSha = findLastSyncedOverleafSha(cfg, remoteTip);
  const effectiveBaseTree = buildEffectiveBaseTree(cfg, baseSha, cachedSync?.fileBases);

  const working = getPaperWorkingStatus(cfg);
  const treesEqual = localTree === remoteTree;

  const remoteMap = getTreeFilesMap(cfg, remoteTree);
  const localHeadMap = getTreeFilesMap(cfg, localTree);
  const baseMap = effectiveBaseTree ? getTreeFilesMap(cfg, effectiveBaseTree) : null;
  const workingDirtyMap = new Map(working.dirtyFiles.map(d => [d.file, d]));

  let mergePreview = {ok: true, conflicts: []};
  if (!treesEqual) {
    const headLocalChanged = effectiveBaseTree ? localTree !== effectiveBaseTree : true;
    const headRemoteChanged = effectiveBaseTree ? remoteTree !== effectiveBaseTree : true;
    if (headLocalChanged && headRemoteChanged) {
      mergePreview = resolveMergeTree(cfg, {baseTree: effectiveBaseTree, localTree, remoteTree, conflictResolution: 'ask'});
    }
  }
  const conflictSet = new Set(mergePreview.conflicts || []);

  const allPaths = new Set([...remoteMap.keys(), ...localHeadMap.keys(), ...workingDirtyMap.keys()]);
  const fileItems = [];
  for (const rel of allPaths) {
    if (isIgnoredTemp(rel, cfg)) continue;
    const remoteEntry = remoteMap.get(rel) || null;
    const headEntry = localHeadMap.get(rel) || null;
    const dirtyInfo = workingDirtyMap.get(rel) || null;

    let localExists = Boolean(headEntry);
    let localEffectiveOid = headEntry?.oid || null;
    if (dirtyInfo) {
      const abs = path.join(cfg.paperAbsDir, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        localExists = true;
        localEffectiveOid = hashWorktreeFile(cfg, dirtyInfo.repoPath, abs) || headEntry?.oid || '__DIRTY__';
      } else {
        localExists = false;
        localEffectiveOid = null;
      }
    }

    const remoteOid = remoteEntry?.oid || null;
    const baseOid = baseMap ? (baseMap.get(rel)?.oid || null) : null;
    const differsFromRemote = localEffectiveOid !== remoteOid;
    const itemLocalChanged = baseMap ? (localEffectiveOid !== baseOid) : differsFromRemote;
    const itemRemoteChanged = baseMap ? (remoteOid !== baseOid) : differsFromRemote;

    let fileSyncState = 'synced';
    if (differsFromRemote) {
      if (itemLocalChanged && itemRemoteChanged) fileSyncState = 'diverged';
      else if (itemLocalChanged) fileSyncState = 'ahead';
      else if (itemRemoteChanged) fileSyncState = 'behind';
      else fileSyncState = 'ahead';
    }

    let statusCode = '=';
    if (differsFromRemote) {
      if (localExists && !remoteEntry) statusCode = 'A';
      else if (!localExists && remoteEntry) statusCode = 'D';
      else statusCode = 'M';
    }

    const isConflict = conflictSet.has(rel);
    let changeLabel = '已同步';
    if (differsFromRemote) {
      if (fileSyncState === 'behind') {
        if (!localExists && remoteEntry) changeLabel = '远端新增';
        else if (localExists && !remoteEntry) changeLabel = '远端删除';
        else changeLabel = '远端修改';
      } else if (fileSyncState === 'ahead') {
        if (localExists && !remoteEntry) changeLabel = '本地新增';
        else if (!localExists && remoteEntry) changeLabel = '本地删除';
        else changeLabel = '本地修改';
      } else {
        changeLabel = isConflict ? '双方冲突' : '双方修改';
      }
    }

    fileItems.push({
      file: rel,
      status: statusCode,
      syncState: fileSyncState,
      changeLabel,
      differsFromRemote,
      dirtyInWorktree: Boolean(dirtyInfo),
      localChanged: itemLocalChanged,
      remoteChanged: itemRemoteChanged,
      conflict: isConflict,
      existsLocal: localExists,
      existsRemote: Boolean(remoteEntry),
    });
  }

  sortOverleafFileItems(fileItems);

  const diffFiles = fileItems
    .filter(item => item.differsFromRemote)
    .map(item => ({
      status: item.status,
      file: item.file,
      syncState: item.syncState,
      changeLabel: item.changeLabel,
      dirtyInWorktree: item.dirtyInWorktree,
      conflict: item.conflict,
    }));

  const anyDiff = diffFiles.length > 0;
  const localChanged = fileItems.some(item => item.differsFromRemote && item.localChanged);
  const remoteChanged = fileItems.some(item => item.differsFromRemote && item.remoteChanged);

  let syncState = 'synced';
  if (anyDiff) {
    if (localChanged && remoteChanged) syncState = 'diverged';
    else if (localChanged) syncState = 'ahead';
    else syncState = 'behind';
  }

  const remoteLog = runGit(cfg.repoRoot, ['log', '-n', '5', '--format=%H\x1f%h\x1f%aI\x1f%s', remoteTip]).stdout
    .trim().split(/\r?\n/).filter(Boolean)
    .map(l => {
      const [sha, shortSha, date, subject] = l.split('\x1f');
      return {sha, shortSha, date, subject};
    });

  return {
    configured: true,
    isGitRepo: true,
    remote: remoteName,
    branch: branchName,
    remoteUrl,
    fetchError,
    syncState,
    treesEqual: treesEqual && !anyDiff,
    localTree,
    remoteTree,
    remoteTip,
    remoteShortSha: remoteTip.slice(0, 8),
    baseSha,
    baseShortSha: baseSha ? baseSha.slice(0, 8) : null,
    localChanged,
    remoteChanged,
    workingDirtyCount: working.dirtyFiles.length,
    workingDirtyFiles: working.dirtyFiles,
    diffFiles,
    fileItems,
    potentialConflicts: mergePreview.conflicts || [],
    remoteLog,
  };
}

function applyPatchesToPaperDir(cfg, patches, currentHeadMap) {
  const touched = [];
  for (const [rel, meta] of patches.entries()) {
    const abs = path.join(cfg.paperAbsDir, rel);
    const cur = currentHeadMap.get(rel) || null;
    if (!meta || !meta.oid) {
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
      if (cur) {
        touched.push(rel);
      }
    } else {
      const diskOid = fs.existsSync(abs) && fs.statSync(abs).isFile()
        ? hashWorktreeFile(cfg, toRepoPath(cfg, rel), abs)
        : null;
      if (!cur || cur.oid !== meta.oid || diskOid !== meta.oid) {
        const buf = runGit(cfg.repoRoot, ['cat-file', 'blob', meta.oid], {rawBuffer: true}).stdout;
        fs.mkdirSync(path.dirname(abs), {recursive: true});
        fs.writeFileSync(abs, buf);
        touched.push(rel);
      }
    }
  }
  return [...new Set(touched)];
}

export function syncOverleaf(configOrRoot, {
  mode = 'sync',
  conflictResolution = 'ask',
  commitPending = true,
  files = null,
  lockedFiles = [],
} = {}) {
  const cfg = asConfig(configOrRoot);
  const remoteName = cfg.overleafRemote || 'overleaf';
  const branchName = cfg.overleafBranch || 'main';

  if (mode !== 'sync' && mode !== 'push' && mode !== 'pull') {
    throw new Error(`Unsupported Overleaf sync mode: ${mode}`);
  }
  if (!isGitRepository(cfg)) {
    throw new Error('当前目录尚未初始化 Git 仓库。');
  }

  let selectedFiles = null;
  let selectedSet = null;
  if (files !== null && files !== undefined) {
    if (!Array.isArray(files)) {
      throw new Error('files must be an array of paper-relative paths');
    }
    const normalized = [...new Set(files.map(f => normalizePaperRelPath(f, cfg)))];
    if (normalized.length === 0) {
      throw new Error('请至少选择一个要同步的文件。');
    }
    selectedFiles = normalized;
    selectedSet = new Set(normalized);
  }
  const isPartial = Boolean(selectedSet);

  const lockedSet = new Set();
  for (const lf of Array.isArray(lockedFiles) ? lockedFiles : []) {
    try {
      lockedSet.add(normalizePaperRelPath(lf, cfg));
    } catch {
      // Ignore invalid lock entries.
    }
  }

  if (cfg.paperSubtreePrefix) {
    const preStaged = runGit(cfg.repoRoot, ['diff', '--cached', '--name-only']).stdout.trim().split(/\r?\n/).filter(Boolean);
    const foreignStaged = preStaged.filter(p => !p.startsWith(`${cfg.paperSubtreePrefix}/`));
    if (foreignStaged.length > 0) {
      throw new Error(`Refusing Overleaf sync while non-paper files are staged in Git index: ${foreignStaged.slice(0, 5).join(', ')}`);
    }
  }

  let preCommit = null;
  if (commitPending && mode !== 'pull') {
    const working = getPaperWorkingStatus(cfg);
    const dirtyTargets = selectedSet
      ? working.dirtyFiles.filter(d => selectedSet.has(d.file))
      : working.dirtyFiles;
    if (dirtyTargets.length > 0) {
      preCommit = commitPaperChanges(cfg, {
        message: isPartial
          ? `docs(paper): commit ${dirtyTargets.length} selected file(s) before Overleaf sync`
          : 'docs(paper): commit pending edits before Overleaf sync',
        files: dirtyTargets.map(d => d.file),
      });
    }
  }

  const status = getOverleafStatus(cfg, {fetchRemote: true});
  if (!status.configured) throw new Error(status.error || 'Overleaf remote missing');
  if (status.fetchError) throw new Error(`Fetch Overleaf failed: ${status.fetchError}`);
  if (status.error) throw new Error(status.error);

  const cachedSync = readSyncCacheFile(cfg);
  const effectiveBaseTree = buildEffectiveBaseTree(cfg, status.baseSha, cachedSync?.fileBases);
  const remoteMap = getTreeFilesMap(cfg, status.remoteTree);
  const localHeadMap = getTreeFilesMap(cfg, status.localTree);
  const baseMap = effectiveBaseTree ? getTreeFilesMap(cfg, effectiveBaseTree) : null;
  const workingAfter = getPaperWorkingStatus(cfg);
  const dirtyAfterSet = new Set(workingAfter.dirtyFiles.map(d => d.file));

  const targetList = isPartial
    ? selectedFiles
    : [...new Set([...remoteMap.keys(), ...localHeadMap.keys()])].filter(rel => !isIgnoredTemp(rel, cfg)).sort();

  let lazyMerge = null;
  const ensureMerge = () => {
    if (!lazyMerge) {
      const merged = resolveMergeTree(cfg, {
        baseTree: effectiveBaseTree,
        localTree: status.localTree,
        remoteTree: status.remoteTree,
        conflictResolution: 'ask',
      });
      lazyMerge = {
        conflicts: new Set(merged.conflicts || []),
        mergedMap: merged.tree ? getTreeFilesMap(cfg, merged.tree) : new Map(),
      };
    }
    return lazyMerge;
  };

  const remotePatches = new Map();
  const localPatches = new Map();
  const syncedFinalEntries = new Map();
  const selectedConflicts = [];
  let resolutionInfo = null;

  for (const rel of targetList) {
    const localEntry = localHeadMap.get(rel) || null;
    const remoteEntry = remoteMap.get(rel) || null;
    const baseEntry = baseMap ? (baseMap.get(rel) || null) : null;
    const localOid = localEntry?.oid || null;
    const remoteOid = remoteEntry?.oid || null;
    const baseOid = baseEntry?.oid || null;
    const sameHeadAndRemote = localOid === remoteOid;
    const dirtyOnDisk = dirtyAfterSet.has(rel);

    if (sameHeadAndRemote && !dirtyOnDisk) {
      syncedFinalEntries.set(rel, remoteEntry);
      continue;
    }

    let finalEntry = localEntry;
    if (mode === 'pull') {
      finalEntry = remoteEntry;
    } else {
      const itemLocalChanged = baseMap ? (localOid !== baseOid) : !sameHeadAndRemote;
      const itemRemoteChanged = baseMap ? (remoteOid !== baseOid) : !sameHeadAndRemote;
      if (itemLocalChanged && itemRemoteChanged && !sameHeadAndRemote) {
        const merged = ensureMerge();
        if (merged.conflicts.has(rel)) {
          if (conflictResolution === 'ask') {
            selectedConflicts.push(rel);
            continue;
          }
          if (conflictResolution !== 'local' && conflictResolution !== 'remote') {
            throw new Error(`Invalid conflictResolution: ${conflictResolution}`);
          }
          finalEntry = conflictResolution === 'local' ? localEntry : remoteEntry;
          resolutionInfo = conflictResolution;
        } else {
          finalEntry = merged.mergedMap.get(rel) || null;
          if (!resolutionInfo) resolutionInfo = 'clean-3way-merge';
        }
      } else if (mode === 'sync' && itemRemoteChanged && !itemLocalChanged) {
        finalEntry = remoteEntry;
      } else {
        finalEntry = localEntry;
      }
    }

    syncedFinalEntries.set(rel, finalEntry);

    if ((mode === 'push' || mode === 'sync') && (finalEntry?.oid || null) !== remoteOid) {
      remotePatches.set(rel, finalEntry);
    }
    if ((finalEntry?.oid || null) !== localOid || (mode === 'pull' && dirtyOnDisk)) {
      localPatches.set(rel, finalEntry);
    }
  }

  if (selectedConflicts.length > 0) {
    return {
      status: 'conflict',
      conflicts: selectedConflicts,
      selectedFiles: isPartial ? selectedFiles : null,
      diffFiles: status.diffFiles,
      message: `Overleaf and local ${cfg.paperDirDisplay} modified the same file(s): ${selectedConflicts.join(', ')}. Choose local or remote resolution to merge safely without force-push.`,
    };
  }

  if (remotePatches.size === 0 && localPatches.size === 0) {
    if (!isPartial && status.treesEqual) {
      writeSyncCacheFile(cfg, {
        lastSyncedSha: status.remoteTip,
        tree: status.localTree,
        fileBases: {},
        syncedAt: new Date().toISOString(),
      });
    }
    return {
      status: 'already_synced',
      message: isPartial
        ? '所选文件在本地与 Overleaf 远端已完全一致，无需同步。'
        : `Local ${cfg.paperDirDisplay} and Overleaf remote already have identical contents.`,
      remoteSha: status.remoteTip,
      remoteShortSha: status.remoteTip.slice(0, 8),
      selectedFiles: isPartial ? selectedFiles : null,
      preCommit,
    };
  }

  const blockedLocked = [...localPatches.keys()].filter(rel => lockedSet.has(rel));
  if (blockedLocked.length > 0) {
    throw new Error(`以下已锁定章节将被 Overleaf 覆盖，请先解锁或取消勾选：${blockedLocked.join(', ')}`);
  }

  let pushedRemoteSha = status.remoteTip;
  let pushedRemoteTree = status.remoteTree;
  const pushedFiles = [...remotePatches.keys()];
  if ((mode === 'push' || mode === 'sync') && remotePatches.size > 0) {
    const nextRemoteTree = buildTreeWithPatches(cfg, status.remoteTree, remotePatches);
    if (nextRemoteTree !== status.remoteTree) {
      let commitTitle;
      if (isPartial) {
        const preview = pushedFiles.slice(0, 4).join(', ') + (pushedFiles.length > 4 ? ` (+${pushedFiles.length - 4})` : '');
        commitTitle = `Sync selected paper file(s) with Overleaf: ${preview}`;
      } else {
        commitTitle = resolutionInfo
          ? `Sync paper with Overleaf (${resolutionInfo})`
          : 'Sync paper updates from Paper Workbench';
      }
      const newRemoteCommit = runGit(cfg.repoRoot, [
        'commit-tree', nextRemoteTree,
        '-p', status.remoteTip,
        '-m', commitTitle,
      ]).stdout.trim();
      runGit(cfg.repoRoot, ['push', remoteName, `${newRemoteCommit}:refs/heads/${branchName}`], {timeout: 60000});
      const verified = runGit(cfg.repoRoot, ['ls-remote', '--heads', remoteName, `refs/heads/${branchName}`]).stdout.trim().split(/\s+/)[0];
      if (verified !== newRemoteCommit) {
        throw new Error(`Overleaf push verification mismatch: expected ${newRemoteCommit}, got ${verified}`);
      }
      pushedRemoteSha = newRemoteCommit;
      pushedRemoteTree = nextRemoteTree;
      runGit(cfg.repoRoot, ['fetch', remoteName, branchName], {allowFail: true});
    }
  }

  let localCommit = null;
  const pulledFiles = [...localPatches.keys()];
  const touched = localPatches.size > 0
    ? applyPatchesToPaperDir(cfg, localPatches, localHeadMap)
    : [];

  if (touched.length > 0) {
    const predictedLocalTree = buildTreeWithPatches(cfg, status.localTree, localPatches);
    const willBeFullParity = predictedLocalTree === pushedRemoteTree;
    const msgHeader = isPartial
      ? `docs(paper): sync ${touched.length} selected file(s) from Overleaf`
      : `docs(paper): sync ${cfg.paperDirDisplay} with Overleaf`;
    const msgBody = willBeFullParity
      ? `${msgHeader}\n\nOverleaf-Sync-Base: ${pushedRemoteSha}`
      : `${msgHeader}\n\nOverleaf-Sync-Selected: ${touched.join(', ')}`;
    localCommit = commitPaperChanges(cfg, {
      message: msgBody,
      files: touched,
    });
  }

  const afterLocalTree = runGit(cfg.repoRoot, ['rev-parse', treeRefFor(cfg, 'HEAD')]).stdout.trim();
  const fullParity = afterLocalTree === pushedRemoteTree;
  if (fullParity) {
    writeSyncCacheFile(cfg, {
      lastSyncedSha: pushedRemoteSha,
      tree: afterLocalTree,
      fileBases: {},
      syncedAt: new Date().toISOString(),
    });
  } else {
    const nextFileBases = {...(cachedSync?.fileBases && typeof cachedSync.fileBases === 'object' ? cachedSync.fileBases : {})};
    for (const [rel, entry] of syncedFinalEntries.entries()) {
      nextFileBases[rel] = entry ? {oid: entry.oid, mode: entry.mode || '100644'} : null;
    }
    writeSyncCacheFile(cfg, {
      lastSyncedSha: cachedSync?.lastSyncedSha || status.baseSha || null,
      tree: afterLocalTree,
      fileBases: nextFileBases,
      syncedAt: new Date().toISOString(),
    });
  }

  return {
    status: 'synced',
    mode,
    partial: isPartial,
    selectedFiles: isPartial ? selectedFiles : null,
    pushedFiles,
    pulledFiles,
    resolution: resolutionInfo,
    remoteSha: pushedRemoteSha,
    remoteShortSha: pushedRemoteSha.slice(0, 8),
    touchedLocalFiles: touched,
    preCommit,
    localCommit,
    afterStatus: getOverleafStatus(cfg, {fetchRemote: false}),
  };
}
