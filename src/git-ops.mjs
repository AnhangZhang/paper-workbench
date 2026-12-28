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
  const baseSha = findLastSyncedOverleafSha(cfg, remoteTip);
  const baseTree = baseSha ? runGit(cfg.repoRoot, ['rev-parse', `${baseSha}^{tree}`], {allowFail: true}).stdout.trim() : null;

  const working = getPaperWorkingStatus(cfg);
  const treesEqual = localTree === remoteTree;

  const diffLines = runGit(cfg.repoRoot, ['diff-tree', '-r', '--name-status', remoteTree, localTree]).stdout
    .trim().split(/\r?\n/).filter(Boolean)
    .map(l => {
      const [status, ...rest] = l.split('\t');
      return {status, file: rest.join('\t')};
    });

  const remoteChanged = baseSha ? remoteTip !== baseSha && remoteTree !== baseTree : !treesEqual;
  const localChanged = baseTree ? localTree !== baseTree : !treesEqual;

  let syncState = 'synced';
  let mergePreview = {ok: true, conflicts: []};
  if (!treesEqual) {
    if (localChanged && remoteChanged) {
      syncState = 'diverged';
      mergePreview = resolveMergeTree(cfg, {baseTree, localTree, remoteTree, conflictResolution: 'ask'});
    } else if (localChanged) {
      syncState = 'ahead';
    } else {
      syncState = 'behind';
    }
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
    treesEqual,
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
    diffFiles: diffLines,
    potentialConflicts: mergePreview.conflicts || [],
    remoteLog,
  };
}

function applyTreeToPaperDir(cfg, targetTree) {
  const currentMap = getTreeFilesMap(cfg, treeRefFor(cfg, 'HEAD'));
  const targetMap = getTreeFilesMap(cfg, targetTree);
  const touched = [];

  for (const rel of currentMap.keys()) {
    if (!targetMap.has(rel)) {
      const abs = path.join(cfg.paperAbsDir, rel);
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
      touched.push(rel);
    }
  }

  for (const [rel, meta] of targetMap.entries()) {
    const cur = currentMap.get(rel);
    const abs = path.join(cfg.paperAbsDir, rel);
    if (!cur || cur.oid !== meta.oid || !fs.existsSync(abs)) {
      const buf = runGit(cfg.repoRoot, ['cat-file', 'blob', meta.oid], {rawBuffer: true}).stdout;
      fs.mkdirSync(path.dirname(abs), {recursive: true});
      fs.writeFileSync(abs, buf);
      touched.push(rel);
    }
  }
  return touched;
}

export function syncOverleaf(configOrRoot, {mode = 'sync', conflictResolution = 'ask', commitPending = true} = {}) {
  const cfg = asConfig(configOrRoot);
  const remoteName = cfg.overleafRemote || 'overleaf';
  const branchName = cfg.overleafBranch || 'main';

  if (!isGitRepository(cfg)) {
    throw new Error('当前目录尚未初始化 Git 仓库。');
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
    if (working.dirtyFiles.length > 0) {
      preCommit = commitPaperChanges(cfg, {message: 'docs(paper): commit pending edits before Overleaf sync'});
    }
  }

  const status = getOverleafStatus(cfg, {fetchRemote: true});
  if (!status.configured) throw new Error(status.error || 'Overleaf remote missing');
  if (status.fetchError) throw new Error(`Fetch Overleaf failed: ${status.fetchError}`);
  if (status.error) throw new Error(status.error);

  if (status.treesEqual) {
    writeSyncCacheFile(cfg, {lastSyncedSha: status.remoteTip, tree: status.localTree, syncedAt: new Date().toISOString()});
    return {
      status: 'already_synced',
      message: `Local ${cfg.paperDirDisplay} and Overleaf remote already have identical contents.`,
      remoteSha: status.remoteTip,
      preCommit,
    };
  }

  let targetTree = status.localTree;
  let resolutionInfo = null;

  if (mode === 'pull') {
    targetTree = status.remoteTree;
  } else if (status.syncState === 'diverged' || (mode === 'sync' && status.syncState === 'behind')) {
    const baseTree = status.baseSha
      ? runGit(cfg.repoRoot, ['rev-parse', `${status.baseSha}^{tree}`], {allowFail: true}).stdout.trim()
      : null;
    const merged = resolveMergeTree(cfg, {
      baseTree,
      localTree: status.localTree,
      remoteTree: status.remoteTree,
      conflictResolution,
    });
    if (!merged.ok) {
      return {
        status: 'conflict',
        conflicts: merged.conflicts,
        diffFiles: status.diffFiles,
        message: `Overleaf and local ${cfg.paperDirDisplay} modified the same file(s): ${merged.conflicts.join(', ')}. Choose local or remote resolution to merge safely without force-push.`,
      };
    }
    targetTree = merged.tree;
    resolutionInfo = merged.resolvedWith || 'clean-3way-merge';
  }

  let pushedRemoteSha = status.remoteTip;
  if (mode === 'push' || mode === 'sync') {
    if (targetTree !== status.remoteTree) {
      const commitTitle = resolutionInfo
        ? `Sync paper with Overleaf (${resolutionInfo})`
        : 'Sync paper updates from Paper Workbench';
      const newRemoteCommit = runGit(cfg.repoRoot, [
        'commit-tree', targetTree,
        '-p', status.remoteTip,
        '-m', commitTitle,
      ]).stdout.trim();
      runGit(cfg.repoRoot, ['push', remoteName, `${newRemoteCommit}:refs/heads/${branchName}`], {timeout: 60000});
      const verified = runGit(cfg.repoRoot, ['ls-remote', '--heads', remoteName, `refs/heads/${branchName}`]).stdout.trim().split(/\s+/)[0];
      if (verified !== newRemoteCommit) {
        throw new Error(`Overleaf push verification mismatch: expected ${newRemoteCommit}, got ${verified}`);
      }
      pushedRemoteSha = newRemoteCommit;
      runGit(cfg.repoRoot, ['fetch', remoteName, branchName], {allowFail: true});
    }
  }

  let localCommit = null;
  const touched = applyTreeToPaperDir(cfg, targetTree);
  if (touched.length > 0) {
    localCommit = commitPaperChanges(cfg, {
      message: `docs(paper): sync ${cfg.paperDirDisplay} with Overleaf\n\nOverleaf-Sync-Base: ${pushedRemoteSha}`,
      files: touched,
    });
  }
  writeSyncCacheFile(cfg, {lastSyncedSha: pushedRemoteSha, tree: targetTree, syncedAt: new Date().toISOString()});

  return {
    status: 'synced',
    mode,
    resolution: resolutionInfo,
    remoteSha: pushedRemoteSha,
    remoteShortSha: pushedRemoteSha.slice(0, 8),
    touchedLocalFiles: touched,
    preCommit,
    localCommit,
    afterStatus: getOverleafStatus(cfg, {fetchRemote: false}),
  };
}
