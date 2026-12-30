// Workspace & path configuration resolver for Paper Workbench.
// Supports both standalone paper repos (paperDir = ".") and monorepo subtrees (e.g. "paper/overleaf").

import fs from 'node:fs';
import path from 'node:path';

function toPosix(p) {
  return String(p || '').replaceAll('\\', '/');
}

function normalizeSubtreePrefix(repoRoot, rawPaperDir) {
  if (rawPaperDir === undefined || rawPaperDir === null || rawPaperDir === '') {
    // Auto-detect common layouts.
    if (fs.existsSync(path.join(repoRoot, 'paper', 'overleaf'))) {
      return 'paper/overleaf';
    }
    if (fs.existsSync(path.join(repoRoot, 'overleaf'))) {
      return 'overleaf';
    }
    return '';
  }

  const trimmed = String(rawPaperDir).trim();
  if (!trimmed || trimmed === '.' || trimmed === './') return '';

  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(repoRoot, trimmed);
  const rel = toPosix(path.relative(repoRoot, abs)).replace(/^\/+|\/+$/g, '');
  if (!rel || rel === '.') return '';
  if (rel === '..' || rel.startsWith('../')) {
    throw new Error(`paperDir must reside inside repoRoot: ${rawPaperDir}`);
  }
  return rel;
}

function resolveOptionalFile(repoRoot, explicitPath, candidates) {
  if (explicitPath) {
    return path.isAbsolute(explicitPath) ? path.resolve(explicitPath) : path.resolve(repoRoot, explicitPath);
  }
  for (const cand of candidates) {
    const abs = path.resolve(repoRoot, cand);
    if (fs.existsSync(abs)) return abs;
  }
  return path.resolve(repoRoot, candidates[0]);
}

/**
 * Resolves a normalized configuration object for Paper Workbench.
 */
export function resolveWorkbenchConfig({
  repoRoot = process.cwd(),
  paperDir = undefined,
  mainTex = 'main.tex',
  terminologyFile = undefined,
  rulesFile = undefined,
  cacheDir = undefined,
  overleafRemote = 'overleaf',
  overleafBranch = 'main',
  projectName = '',
} = {}) {
  const absRepoRoot = path.resolve(repoRoot);
  const paperSubtreePrefix = normalizeSubtreePrefix(absRepoRoot, paperDir);
  const paperAbsDir = paperSubtreePrefix
    ? path.join(absRepoRoot, ...paperSubtreePrefix.split('/'))
    : absRepoRoot;

  const defaultCacheDir = path.join(absRepoRoot, '.paper-workbench');
  const absCacheDir = cacheDir
    ? (path.isAbsolute(cacheDir) ? path.resolve(cacheDir) : path.resolve(absRepoRoot, cacheDir))
    : defaultCacheDir;

  const cacheRelPrefix = toPosix(path.relative(absRepoRoot, absCacheDir)).replace(/^\/+|\/+$/g, '');

  const termCandidates = paperSubtreePrefix.startsWith('paper/')
    ? ['paper/terminology.json', 'terminology.json']
    : ['terminology.json', 'paper/terminology.json'];
  const absTerminologyFile = resolveOptionalFile(absRepoRoot, terminologyFile, termCandidates);
  const terminologyRelPath = toPosix(path.relative(absRepoRoot, absTerminologyFile));

  const rulesCandidates = paperSubtreePrefix.startsWith('paper/')
    ? ['paper/WRITING_RULES.md', 'paper/AGENTS.md', 'WRITING_RULES.md', 'AGENTS.md']
    : ['WRITING_RULES.md', 'AGENTS.md', 'paper/WRITING_RULES.md', 'paper/AGENTS.md'];
  const absRulesFile = rulesFile
    ? (path.isAbsolute(rulesFile) ? path.resolve(rulesFile) : path.resolve(absRepoRoot, rulesFile))
    : (rulesCandidates.map(c => path.resolve(absRepoRoot, c)).find(p => fs.existsSync(p)) || null);
  const rulesRelPath = absRulesFile ? toPosix(path.relative(absRepoRoot, absRulesFile)) : '';

  const resolvedProjectName = String(projectName || '').trim() || path.basename(absRepoRoot);

  return {
    repoRoot: absRepoRoot,
    paperSubtreePrefix,
    paperDirDisplay: paperSubtreePrefix || '.',
    paperAbsDir,
    mainTex: String(mainTex || 'main.tex').trim() || 'main.tex',
    cacheDir: absCacheDir,
    cacheRelPrefix: cacheRelPrefix && !cacheRelPrefix.startsWith('..') ? cacheRelPrefix : '.paper-workbench',
    translationsCacheFile: path.join(absCacheDir, 'translations.json'),
    annotationsFile: path.join(absCacheDir, 'annotations.json'),
    revisionsFile: path.join(absCacheDir, 'revisions.json'),
    lockedFilesFile: path.join(absCacheDir, 'locked-files.json'),
    pdfCacheDir: path.join(absCacheDir, 'pdf-build'),
    overleafSyncCacheFile: path.join(absCacheDir, 'overleaf-sync.json'),
    terminologyFile: absTerminologyFile,
    terminologyRelPath,
    rulesFile: absRulesFile,
    rulesRelPath,
    overleafRemote: String(overleafRemote || 'overleaf').trim(),
    overleafBranch: String(overleafBranch || 'main').trim(),
    projectName: resolvedProjectName,
  };
}
