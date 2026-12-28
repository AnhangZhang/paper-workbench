#!/usr/bin/env node
// Canonical terminology loader, validator, prompt formatter, and LaTeX checker for Paper Workbench.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {resolveWorkbenchConfig} from './config.mjs';

const NON_PROSE_COMMANDS = new Set([
  'citep',
  'citet',
  'citealp',
  'citealt',
  'citeauthor',
  'citeyear',
  'cite',
  'label',
  'ref',
  'eqref',
  'pageref',
  'autoref',
  'includegraphics',
  'input',
  'bibliographystyle',
  'bibliography',
  'documentclass',
  'usepackage',
  'graphicspath',
  'acmJournal',
  'acmDOI',
  'acmISBN',
  'acmSubmissionID',
  'email',
  'orcid',
]);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeStringArray(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`${label} entries must be strings`);
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function resolveConfigArg(configOrRoot) {
  if (configOrRoot && typeof configOrRoot === 'object' && configOrRoot.paperAbsDir && configOrRoot.terminologyFile) {
    return configOrRoot;
  }
  return resolveWorkbenchConfig({repoRoot: typeof configOrRoot === 'string' ? configOrRoot : process.cwd()});
}

/**
 * Validates and normalizes `terminology.json`.
 */
export function validateTerminologyData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Terminology data must be a JSON object');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported terminology schema version: ${data.version}`);
  }
  if (!Array.isArray(data.terms)) {
    throw new Error('Terminology data must include a terms array');
  }

  const ids = new Set();
  const terms = data.terms.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`terms[${index}] must be an object`);
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const zh = typeof raw.zh === 'string' ? raw.zh.trim() : '';
    const canonical = typeof raw.canonical === 'string' ? raw.canonical.trim() : '';
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new Error(`terms[${index}].id must match [A-Za-z0-9_-]{1,64}`);
    }
    if (ids.has(id)) {
      throw new Error(`Duplicate terminology id: ${id}`);
    }
    ids.add(id);
    if (!zh) throw new Error(`terms[${index}] (${id}) is missing zh`);
    if (!canonical) throw new Error(`terms[${index}] (${id}) is missing canonical`);

    return {
      id,
      category: typeof raw.category === 'string' ? raw.category.trim() : 'general',
      zh,
      canonical,
      ...(typeof raw.firstUse === 'string' && raw.firstUse.trim() ? {firstUse: raw.firstUse.trim()} : {}),
      allowedVariants: normalizeStringArray(raw.allowedVariants, `terms[${index}].allowedVariants`),
      prohibited: normalizeStringArray(raw.prohibited, `terms[${index}].prohibited`),
      prohibitedCaseSensitive: normalizeStringArray(
        raw.prohibitedCaseSensitive,
        `terms[${index}].prohibitedCaseSensitive`,
      ),
      forbiddenInFiles: normalizeStringArray(raw.forbiddenInFiles, `terms[${index}].forbiddenInFiles`).map(rel =>
        rel.replace(/\\/g, '/').replace(/^\/+/, ''),
      ),
      caseSensitive: Boolean(raw.caseSensitive),
      ...(typeof raw.notes === 'string' && raw.notes.trim() ? {notes: raw.notes.trim()} : {}),
    };
  });

  const scanTargets = Array.isArray(data.scanTargets) && data.scanTargets.length
    ? normalizeStringArray(data.scanTargets, 'scanTargets')
    : ['main.tex', 'Text/*.tex'];

  return {
    version: 1,
    description: typeof data.description === 'string'
      ? data.description
      : 'Canonical bilingual paper terminology glossary.',
    scanTargets,
    terms,
  };
}

function computeSha256(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/**
 * Loads `terminology.json`, returning `{path, sha256, data}`.
 * Returns an empty table only when the file does not exist; throws on malformed JSON.
 */
export function loadTerminology(configOrRoot) {
  const cfg = resolveConfigArg(configOrRoot);
  const filePath = cfg.terminologyFile;
  if (!fs.existsSync(filePath)) {
    const empty = {
      version: 1,
      description: 'Canonical bilingual paper terminology glossary.',
      scanTargets: [cfg.mainTex, 'Text/*.tex'],
      terms: [],
    };
    return {path: filePath, relPath: cfg.terminologyRelPath, sha256: '', data: empty};
  }
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  const validated = validateTerminologyData(parsed);
  return {path: filePath, relPath: cfg.terminologyRelPath, sha256: computeSha256(validated), data: validated};
}

/**
 * Validates and atomically writes `terminology.json`.
 */
export function saveTerminology(configOrRoot, data) {
  const cfg = resolveConfigArg(configOrRoot);
  const validated = validateTerminologyData(data);
  const filePath = cfg.terminologyFile;
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return loadTerminology(cfg);
}

/**
 * Strips unescaped `%` comments and non-prose LaTeX command arguments (citations, labels, refs, paths)
 * using equal-length spaces so 1-based column indices remain exact.
 */
export function stripLatexNonProse(line) {
  const chars = Array.from(String(line || ''));

  let backslashes = 0;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\\') {
      backslashes++;
      continue;
    }
    if (chars[i] === '%' && backslashes % 2 === 0) {
      for (let j = i; j < chars.length; j++) chars[j] = ' ';
      break;
    }
    backslashes = 0;
  }

  const blankRange = (start, end) => {
    for (let i = start; i < end; i++) chars[i] = ' ';
  };

  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '\\') {
      let endCmd = i + 1;
      while (endCmd < chars.length && /[A-Za-z@]/.test(chars[endCmd])) {
        endCmd++;
      }
      const cmd = chars.slice(i + 1, endCmd).join('');
      if (NON_PROSE_COMMANDS.has(cmd)) {
        let cursor = endCmd;
        if (chars[cursor] === '*') cursor++;
        while (cursor < chars.length) {
          while (cursor < chars.length && chars[cursor] === ' ') cursor++;
          const open = chars[cursor];
          if (open !== '[' && open !== '{') break;
          const close = open === '[' ? ']' : '}';
          let depth = 1;
          let pos = cursor + 1;
          while (pos < chars.length && depth > 0) {
            if (chars[pos] === '\\') {
              pos += 2;
              continue;
            }
            if (chars[pos] === open) depth++;
            else if (chars[pos] === close) depth--;
            pos++;
          }
          blankRange(cursor + 1, Math.max(cursor + 1, pos - 1));
          cursor = pos;
        }
        i = cursor;
        continue;
      }
    }
    i++;
  }

  return chars.join('');
}

function buildPhraseRegex(phrase, caseSensitive) {
  const escaped = escapeRegex(phrase);
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, caseSensitive ? 'g' : 'gi');
}

function normalizeRelPaperPath(relFile, subtreePrefix = '') {
  let clean = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (subtreePrefix && clean.startsWith(`${subtreePrefix}/`)) {
    clean = clean.slice(subtreePrefix.length + 1);
  }
  return clean;
}

/**
 * Checks raw LaTeX text against terminology rules and returns findings plus usage counts.
 */
export function checkTextAgainstTerminology(rawTex, relFile, terminologyData, {subtreePrefix = ''} = {}) {
  const normalizedFile = normalizeRelPaperPath(relFile, subtreePrefix);
  const terms = terminologyData?.terms || [];
  const findings = [];
  const usageByTermId = {};

  for (const term of terms) {
    usageByTermId[term.id] = {canonicalCount: 0, variantCount: 0, totalCount: 0};
  }

  const lines = String(rawTex || '').split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const prose = stripLatexNonProse(rawLine);
    if (!prose.trim()) continue;
    const lineNum = lineIdx + 1;
    const recordedAtLine = new Set();

    for (const term of terms) {
      const canonicalRe = buildPhraseRegex(term.canonical, term.caseSensitive);
      const canonicalHits = [...prose.matchAll(canonicalRe)].length;
      let variantHits = 0;
      for (const variant of term.allowedVariants || []) {
        const varRe = buildPhraseRegex(variant, term.caseSensitive);
        variantHits += [...prose.matchAll(varRe)].length;
      }
      usageByTermId[term.id].canonicalCount += canonicalHits;
      usageByTermId[term.id].variantCount += variantHits;
      usageByTermId[term.id].totalCount += canonicalHits + variantHits;

      for (const bad of term.prohibited || []) {
        const re = buildPhraseRegex(bad, term.caseSensitive);
        for (const m of prose.matchAll(re)) {
          const col = (m.index ?? 0) + 1;
          const dedupKey = `TERM_PROHIBITED:${term.id}:${lineNum}:${col}:${m[0]}`;
          if (recordedAtLine.has(dedupKey)) continue;
          recordedAtLine.add(dedupKey);
          findings.push({
            code: 'TERM_PROHIBITED',
            severity: 'error',
            file: normalizedFile,
            line: lineNum,
            column: col,
            termId: term.id,
            zh: term.zh,
            canonical: term.canonical,
            matched: m[0],
            message: `禁止变体 "${m[0]}"，请统一替换为 "${term.canonical}"（${term.zh}）`,
            excerpt: rawLine.trim().slice(0, 180),
          });
        }
      }

      for (const bad of term.prohibitedCaseSensitive || []) {
        const re = buildPhraseRegex(bad, true);
        for (const m of prose.matchAll(re)) {
          const col = (m.index ?? 0) + 1;
          const dedupKey = `TERM_PROHIBITED:${term.id}:${lineNum}:${col}:${m[0]}`;
          if (recordedAtLine.has(dedupKey)) continue;
          recordedAtLine.add(dedupKey);
          findings.push({
            code: 'TERM_PROHIBITED',
            severity: 'error',
            file: normalizedFile,
            line: lineNum,
            column: col,
            termId: term.id,
            zh: term.zh,
            canonical: term.canonical,
            matched: m[0],
            message: `禁止变体 "${m[0]}"，请统一替换为 "${term.canonical}"（${term.zh}）`,
            excerpt: rawLine.trim().slice(0, 180),
          });
        }
      }

      if ((term.forbiddenInFiles || []).includes(normalizedFile)) {
        const scopeTerms = [term.canonical, ...(term.allowedVariants || [])];
        for (const scoped of scopeTerms) {
          const re = buildPhraseRegex(scoped, false);
          for (const m of prose.matchAll(re)) {
            const col = (m.index ?? 0) + 1;
            const dedupKey = `TERM_SCOPE_FORBIDDEN:${term.id}:${lineNum}:${col}:${m[0]}`;
            if (recordedAtLine.has(dedupKey)) continue;
            recordedAtLine.add(dedupKey);
            findings.push({
              code: 'TERM_SCOPE_FORBIDDEN',
              severity: 'error',
              file: normalizedFile,
              line: lineNum,
              column: col,
              termId: term.id,
              zh: term.zh,
              canonical: term.canonical,
              matched: m[0],
              message: `章节限制：${normalizedFile} 中不应出现 "${m[0]}"（${term.notes || '请遵循分章写作约定'}）`,
              excerpt: rawLine.trim().slice(0, 180),
            });
          }
        }
      }
    }
  }

  return {findings, usageByTermId};
}

function listPaperTexFiles(cfg) {
  const baseDir = cfg.paperAbsDir;
  const results = [];
  const skipDirs = new Set(['.git', '.paper-workbench', '.cache', 'node_modules', 'Template']);

  const walk = (dir, relDir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), relDir ? `${relDir}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        if (!entry.name.endsWith('.tex') || /^live\./i.test(entry.name)) continue;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        results.push(rel);
      }
    }
  };
  walk(baseDir, '');
  results.sort();
  return results;
}

/**
 * Audits all paper LaTeX files (or one requested relative file) against `terminology.json`.
 */
export function auditPaperTerminology(configOrRoot, {file = null} = {}) {
  const cfg = resolveConfigArg(configOrRoot);
  const loaded = loadTerminology(cfg);

  let targetFiles;
  if (file) {
    const rel = normalizeRelPaperPath(file, cfg.paperSubtreePrefix);
    if (rel.includes('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid paper relative file: ${file}`);
    }
    const full = path.join(cfg.paperAbsDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`Paper file not found: ${rel}`);
    }
    targetFiles = [rel];
  } else {
    targetFiles = listPaperTexFiles(cfg);
  }

  const allFindings = [];
  const totalUsage = {};
  for (const term of loaded.data.terms) {
    totalUsage[term.id] = {canonicalCount: 0, variantCount: 0, totalCount: 0};
  }

  for (const rel of targetFiles) {
    const raw = fs.readFileSync(path.join(cfg.paperAbsDir, rel), 'utf8');
    const res = checkTextAgainstTerminology(raw, rel, loaded.data, {subtreePrefix: cfg.paperSubtreePrefix});
    allFindings.push(...res.findings);
    for (const [termId, counts] of Object.entries(res.usageByTermId)) {
      totalUsage[termId].canonicalCount += counts.canonicalCount;
      totalUsage[termId].variantCount += counts.variantCount;
      totalUsage[termId].totalCount += counts.totalCount;
    }
  }

  return {
    ok: allFindings.length === 0,
    terminologySha256: loaded.sha256,
    terminologyFile: cfg.terminologyRelPath,
    scannedFiles: targetFiles,
    termCount: loaded.data.terms.length,
    findingCount: allFindings.length,
    findings: allFindings,
    usageByTermId: totalUsage,
  };
}

/**
 * Formats canonical English -> Chinese glossary lines for LLM translation prompts.
 */
export function formatGlossaryForPrompt(terminologyData) {
  const terms = terminologyData?.terms || [];
  if (!terms.length) return '';
  return terms
    .map(term => {
      const aliases = (term.allowedVariants || []).slice(0, 3);
      const aliasNote = aliases.length ? ` (or ${aliases.join(' / ')})` : '';
      return `- ${term.canonical}${aliasNote} -> ${term.zh}`;
    })
    .join('\n');
}

function parseCliArgs(argv) {
  let json = false;
  let file = null;
  let root = process.cwd();
  let paperDir = undefined;
  let terminologyFile = undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--file' && argv[i + 1]) file = argv[++i];
    else if (arg === '--root' && argv[i + 1]) root = path.resolve(argv[++i]);
    else if (arg === '--paper-dir' && argv[i + 1]) paperDir = argv[++i];
    else if (arg === '--terminology' && argv[i + 1]) terminologyFile = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node src/terminology.mjs [--root <dir>] [--paper-dir <dir>] [--terminology <file>] [--file <rel>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {json, file, root, paperDir, terminologyFile};
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const {json, file, root, paperDir, terminologyFile} = parseCliArgs(process.argv.slice(2));
    const cfg = resolveWorkbenchConfig({repoRoot: root, paperDir, terminologyFile});
    const report = auditPaperTerminology(cfg, {file});
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `[paper-workbench:terms] scanned=${report.scannedFiles.length} terms=${report.termCount} findings=${report.findingCount} sha=${report.terminologySha256.slice(0, 12)}`,
      );
      for (const f of report.findings) {
        console.log(`  - ${f.file}:${f.line}:${f.column} [${f.code}] ${f.message}`);
      }
      if (report.ok) {
        console.log('All scanned paper files match canonical terminology.');
      }
    }
    if (!report.ok) process.exitCode = 1;
  } catch (err) {
    console.error(`paper-workbench:terms error: ${err.message}`);
    process.exitCode = 1;
  }
}
