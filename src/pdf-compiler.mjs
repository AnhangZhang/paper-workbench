// Local pdfLaTeX + BibTeX compiler for Paper Workbench.
// Compiles the paper inside an isolated cache directory so the LaTeX source tree
// is never polluted with .aux/.log/.bbl/.pdf artifacts.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveWorkbenchConfig} from './config.mjs';

const SKIP_COPY_NAMES = new Set([
  '.git',
  '.paper-workbench',
  '.cache',
  'node_modules',
  'live.main.tex',
]);
const SKIP_COPY_EXTS = new Set([
  '.aux', '.bbl', '.blg', '.fdb_latexmk', '.fls', '.log', '.out', '.synctex.gz', '.toc', '.nav', '.snm',
]);

function isExecutableFile(p) {
  try {
    return Boolean(p && fs.existsSync(p) && fs.statSync(p).isFile());
  } catch {
    return false;
  }
}

function findInPath(cmd) {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, [cmd], {encoding: 'utf8', windowsHide: true, timeout: 5000});
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (isExecutableFile(first)) return first;
  }
  return null;
}

export function detectLatexToolchain({repoRoot = ''} = {}) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const candidateBinDirs = [];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidateBinDirs.push(
      path.join(localAppData, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'),
      path.join(programFiles, 'MiKTeX', 'miktex', 'bin', 'x64'),
      path.join(appData, 'TinyTeX', 'bin', 'windows'),
      path.join(localAppData, 'TinyTeX', 'bin', 'windows'),
    );
    if (repoRoot) {
      candidateBinDirs.push(path.join(repoRoot, 'runtime', 'tinytex', 'bin', 'windows'));
    }
    if (fs.existsSync('C:\\texlive')) {
      try {
        const years = fs.readdirSync('C:\\texlive').sort().reverse();
        for (const y of years) {
          candidateBinDirs.push(path.join('C:\\texlive', y, 'bin', 'windows'));
        }
      } catch {}
    }
  } else {
    candidateBinDirs.push(
      path.join(os.homedir(), '.TinyTeX', 'bin', 'x86_64-linux'),
      path.join(os.homedir(), 'Library', 'TinyTeX', 'bin', 'universal-darwin'),
      '/Library/TeX/texbin',
      '/usr/local/texlive/2025/bin/x86_64-linux',
      '/usr/local/texlive/2024/bin/x86_64-linux',
      '/usr/bin',
      '/usr/local/bin',
    );
  }

  let pdflatex = findInPath(`pdflatex${exe}`);
  let bibtex = findInPath(`bibtex${exe}`);
  let binDir = pdflatex ? path.dirname(pdflatex) : '';

  if (!pdflatex) {
    for (const dir of candidateBinDirs) {
      const cand = path.join(dir, `pdflatex${exe}`);
      if (isExecutableFile(cand)) {
        pdflatex = cand;
        binDir = dir;
        break;
      }
    }
  }
  if (!bibtex && binDir) {
    const cand = path.join(binDir, `bibtex${exe}`);
    if (isExecutableFile(cand)) bibtex = cand;
  }

  let engine = 'unavailable';
  if (pdflatex) {
    const lower = pdflatex.toLowerCase();
    if (lower.includes('miktex')) engine = 'MiKTeX (pdfLaTeX)';
    else if (lower.includes('tinytex')) engine = 'TinyTeX (pdfLaTeX)';
    else if (lower.includes('texlive')) engine = 'TeX Live (pdfLaTeX)';
    else engine = 'pdfLaTeX';
  }

  return {
    available: Boolean(pdflatex),
    engine,
    pdflatex: pdflatex || null,
    bibtex: bibtex || null,
    binDir: binDir || null,
  };
}

function copyPaperTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, {recursive: true});
  for (const entry of fs.readdirSync(srcDir, {withFileTypes: true})) {
    const name = entry.name;
    if (SKIP_COPY_NAMES.has(name) || name.startsWith('live.') || name.startsWith('.')) continue;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (entry.isDirectory()) {
      copyPaperTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      const lower = name.toLowerCase();
      if ([...SKIP_COPY_EXTS].some(ext => lower.endsWith(ext))) continue;
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function runCommandAsync(cmd, args, {cwd, env, timeoutMs = 180000} = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut});
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code: code ?? -1, stdout, stderr, timedOut});
    });
  });
}

function parseLatexDiagnostics(logText) {
  const errors = [];
  const warnings = [];
  for (const line of String(logText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^!/.test(trimmed) || /^[^:\s]+\.tex:\d+:/.test(trimmed)) {
      if (errors.length < 25) errors.push(trimmed);
    } else if (/^(LaTeX|Package|Class|BibTeX|Warning--).*Warning:/i.test(trimmed) || /^Warning--/.test(trimmed)) {
      if (warnings.length < 25) warnings.push(trimmed);
    }
  }
  return {errors, warnings};
}

export class PaperPdfCompiler {
  constructor({config = null, repoRoot = null, cacheDir = null, toolchain = null} = {}) {
    this.config = config || resolveWorkbenchConfig({repoRoot: repoRoot || process.cwd()});
    this.repoRoot = this.config.repoRoot;
    this.paperDir = this.config.paperAbsDir;
    this.mainTex = this.config.mainTex || 'main.tex';
    this.mainStem = this.mainTex.replace(/\.tex$/i, '');
    this.cacheDir = cacheDir || this.config.pdfCacheDir;
    this.workDir = path.join(this.cacheDir, 'work');
    this.outPdfPath = path.join(this.cacheDir, 'main.pdf');
    this.metaPath = path.join(this.cacheDir, 'status.json');
    this.customToolchain = toolchain;
    this.inFlight = null;
  }

  getToolchain() {
    return this.customToolchain || detectLatexToolchain({repoRoot: this.repoRoot});
  }

  getStatus() {
    const tc = this.getToolchain();
    const hasPdf = fs.existsSync(this.outPdfPath);
    let lastMeta = null;
    if (fs.existsSync(this.metaPath)) {
      try { lastMeta = JSON.parse(fs.readFileSync(this.metaPath, 'utf8')); } catch {}
    }
    return {
      toolchain: tc,
      compiling: Boolean(this.inFlight),
      hasPdf,
      pdfSize: hasPdf ? fs.statSync(this.outPdfPath).size : 0,
      lastCompile: lastMeta,
    };
  }

  readCompiledPdf() {
    if (!fs.existsSync(this.outPdfPath)) return null;
    return fs.readFileSync(this.outPdfPath);
  }

  async compile({timeoutMs = 240000} = {}) {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._runCompile({timeoutMs}).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _runCompile({timeoutMs}) {
    const started = Date.now();
    const tc = this.getToolchain();
    if (!tc.available || !tc.pdflatex) {
      throw new Error('未检测到本地 LaTeX 编译器（pdflatex）。请先安装 MiKTeX、TinyTeX 或 TeX Live 后重试。');
    }
    if (!fs.existsSync(path.join(this.paperDir, this.mainTex))) {
      throw new Error(`未找到主入口文件 ${this.config.paperDirDisplay}/${this.mainTex}`);
    }

    fs.rmSync(this.workDir, {recursive: true, force: true});
    copyPaperTree(this.paperDir, this.workDir);

    const sep = path.delimiter;
    const env = {
      ...process.env,
      PATH: tc.binDir ? `${tc.binDir}${sep}${process.env.PATH || ''}` : (process.env.PATH || ''),
      TEXINPUTS: `.${sep}./Template//${sep}`,
      BSTINPUTS: `.${sep}./Template//${sep}`,
      BIBINPUTS: `.${sep}`,
    };

    const pdflatexArgs = ['-interaction=nonstopmode', '-file-line-error', this.mainTex];
    const logs = [];

    const runStep = async (label, cmd, args) => {
      const r = await runCommandAsync(cmd, args, {cwd: this.workDir, env, timeoutMs});
      logs.push(`=== ${label} (exit=${r.code}${r.timedOut ? ', TIMEOUT' : ''}) ===\n${r.stdout}\n${r.stderr}`.trim());
      return r;
    };

    const pass1 = await runStep('pdflatex pass 1', tc.pdflatex, pdflatexArgs);

    const auxPath = path.join(this.workDir, `${this.mainStem}.aux`);
    const auxText = fs.existsSync(auxPath) ? fs.readFileSync(auxPath, 'utf8') : '';
    let bibPass = null;
    if (tc.bibtex && (/\\bibdata\{/.test(auxText) || /\\citation\{/.test(auxText))) {
      bibPass = await runStep(`bibtex ${this.mainStem}`, tc.bibtex, [this.mainStem]);
    }

    const pass2 = await runStep('pdflatex pass 2', tc.pdflatex, pdflatexArgs);
    const pass3 = await runStep('pdflatex pass 3', tc.pdflatex, pdflatexArgs);

    const builtPdf = path.join(this.workDir, `${this.mainStem}.pdf`);
    const hasPdf = fs.existsSync(builtPdf) && fs.statSync(builtPdf).size > 0;
    if (hasPdf) {
      fs.mkdirSync(this.cacheDir, {recursive: true});
      fs.copyFileSync(builtPdf, this.outPdfPath);
    }

    const finalLog = logs.join('\n\n');
    const {errors, warnings} = parseLatexDiagnostics(finalLog);
    const durationMs = Date.now() - started;
    const ok = hasPdf && pass3.code === 0;
    const pdfSize = hasPdf ? fs.statSync(this.outPdfPath).size : 0;

    const meta = {
      ok,
      hasPdf,
      compiledAt: new Date().toISOString(),
      durationMs,
      pdfSize,
      engine: tc.engine,
      exitCodes: {
        pass1: pass1.code,
        bibtex: bibPass ? bibPass.code : null,
        pass2: pass2.code,
        pass3: pass3.code,
      },
      errorCount: errors.length,
      warningCount: warnings.length,
      errors,
      warnings,
      logTail: finalLog.slice(-12000),
    };
    fs.mkdirSync(this.cacheDir, {recursive: true});
    fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    return meta;
  }
}
