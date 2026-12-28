#!/usr/bin/env node
// CLI launcher for Paper Workbench.

import {spawn} from 'node:child_process';
import path from 'node:path';
import {resolveWorkbenchConfig} from '../src/config.mjs';
import {createPaperWorkbenchServer} from '../src/server.mjs';
import {auditPaperTerminology} from '../src/terminology.mjs';

function printHelp() {
  console.log(`Paper Workbench — Local Bilingual LaTeX Review, Terminology, AI Revision & Overleaf Sync

Usage:
  paper-workbench [options]

Options:
  --root <dir>             Repository / workspace root (default: current directory)
  --paper-dir <dir>        LaTeX paper directory relative to root, or "." (default: auto-detect)
  --main-tex <file>        Main TeX entry file inside paper-dir (default: main.tex)
  --terminology <file>     Path to terminology.json (default: auto-detect)
  --rules <file>           Optional writing rules Markdown file injected into AI revision prompts
  --cache-dir <dir>        Directory for local caches (default: <root>/.paper-workbench)
  --overleaf-remote <name> Git remote name for Overleaf sync (default: overleaf)
  --overleaf-branch <name> Git branch name for Overleaf sync (default: main)
  --name <title>           Project display name in the UI
  --host <host>            HTTP bind host (default: 127.0.0.1)
  --port <port>            HTTP listen port (default: 58340)
  --open                   Automatically open the browser once listening
  --check-terms            Run terminology audit and exit (0 if clean, 1 if findings)
  --json                   Output JSON when used with --check-terms
  -h, --help               Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    paperDir: undefined,
    mainTex: 'main.tex',
    terminologyFile: undefined,
    rulesFile: undefined,
    cacheDir: undefined,
    overleafRemote: 'overleaf',
    overleafBranch: 'main',
    projectName: '',
    host: '127.0.0.1',
    port: 58340,
    open: false,
    checkTerms: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg === '--paper-dir' && argv[i + 1]) opts.paperDir = argv[++i];
    else if (arg === '--main-tex' && argv[i + 1]) opts.mainTex = argv[++i];
    else if (arg === '--terminology' && argv[i + 1]) opts.terminologyFile = argv[++i];
    else if (arg === '--rules' && argv[i + 1]) opts.rulesFile = argv[++i];
    else if (arg === '--cache-dir' && argv[i + 1]) opts.cacheDir = argv[++i];
    else if (arg === '--overleaf-remote' && argv[i + 1]) opts.overleafRemote = argv[++i];
    else if (arg === '--overleaf-branch' && argv[i + 1]) opts.overleafBranch = argv[++i];
    else if (arg === '--name' && argv[i + 1]) opts.projectName = argv[++i];
    else if (arg === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--open') opts.open = true;
    else if (arg === '--check-terms') opts.checkTerms = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], {detached: true, stdio: 'ignore', windowsHide: true}).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], {detached: true, stdio: 'ignore'}).unref();
  } else {
    spawn('xdg-open', [url], {detached: true, stdio: 'ignore'}).unref();
  }
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const config = resolveWorkbenchConfig({
    repoRoot: opts.root,
    paperDir: opts.paperDir,
    mainTex: opts.mainTex,
    terminologyFile: opts.terminologyFile,
    rulesFile: opts.rulesFile,
    cacheDir: opts.cacheDir,
    overleafRemote: opts.overleafRemote,
    overleafBranch: opts.overleafBranch,
    projectName: opts.projectName,
  });

  if (opts.checkTerms) {
    const report = auditPaperTerminology(config);
    if (opts.json) {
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
    process.exit(report.ok ? 0 : 1);
  }

  const server = createPaperWorkbenchServer({config});

  server.on('error', err => {
    console.error(JSON.stringify({status: 'error', host: opts.host, port: opts.port, error: err.message}));
    process.exitCode = 1;
  });

  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    const url = `http://${addr.address}:${addr.port}/`;
    console.log(JSON.stringify({
      status: 'listening',
      url,
      repoRoot: config.repoRoot,
      paperDir: config.paperDirDisplay,
      terminologyFile: config.terminologyRelPath,
    }));
    if (opts.open) openBrowser(url);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (err) {
  console.error(`paper-workbench error: ${err.message}`);
  process.exit(1);
}
