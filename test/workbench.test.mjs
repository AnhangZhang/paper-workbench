import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {resolveWorkbenchConfig} from '../src/config.mjs';
import {
  commitPaperChanges,
  configureGitRemote,
  getGitHubStatus,
  getHistory,
  getOverleafStatus,
  initGitRepo,
  listGitRemotes,
  pushToGitHub,
  restorePaperVersion,
  syncOverleaf,
} from '../src/git-ops.mjs';
import {PaperReviser, parseRevisionBlocks, validateLatexContent} from '../src/reviser.mjs';
import {createPaperWorkbenchServer} from '../src/server.mjs';
import {SettingsStore} from '../src/settings-store.mjs';
import {auditPaperTerminology, loadTerminology, saveTerminology} from '../src/terminology.mjs';
import {parseBibTeX, parseLatexDocument} from '../src/tex-parser.mjs';
import {PaperTranslator} from '../src/translator.mjs';

process.env.PAPER_WORKBENCH_TEST_RUN = '1';

function git(cwd, args) {
  return execFileSync('git', args, {cwd, encoding: 'utf8', windowsHide: true}).trim();
}

function createTempPaperRepo({subtree = false} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-workbench-test-'));
  const paperDir = subtree ? path.join(dir, 'paper', 'overleaf') : dir;
  fs.mkdirSync(path.join(paperDir, 'Text'), {recursive: true});

  fs.writeFileSync(
    path.join(paperDir, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\input{Text/01_introduction}\n\\end{document}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(paperDir, 'Text', '01_introduction.tex'),
    'We present a paper workbench for academic writing \\cite{knuth1984}.\n% TODO: add benchmark.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(paperDir, 'references.bib'),
    '@book{knuth1984, author={Knuth, Donald E.}, title={The TeXbook}, year={1984}}\n',
    'utf8',
  );

  const termPath = subtree ? path.join(dir, 'paper', 'terminology.json') : path.join(dir, 'terminology.json');
  fs.writeFileSync(
    termPath,
    JSON.stringify({
      version: 1,
      description: 'Test terminology',
      scanTargets: ['main.tex', 'Text/*.tex'],
      terms: [
        {
          id: 'pw',
          category: 'system',
          zh: '论文工作台',
          canonical: 'paper workbench',
          allowedVariants: ['Paper Workbench'],
          prohibited: ['manuscript workbench'],
          prohibitedCaseSensitive: [],
          forbiddenInFiles: [],
          caseSensitive: false,
        },
      ],
    }, null, 2),
    'utf8',
  );

  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test Author']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'Initial commit']);

  return {
    dir,
    config: resolveWorkbenchConfig({repoRoot: dir, paperDir: subtree ? 'paper/overleaf' : '.'}),
  };
}

test('LaTeX parser and BibTeX parser extract sentences, citations, and TODOs', () => {
  const bib = parseBibTeX('@article{smith2025, author={Smith, Jane}, title={Demo Paper}, year={2025}}');
  assert.equal(bib.smith2025.year, '2025');
  const parsed = parseLatexDocument(
    'This is a first sentence \\cite{smith2025}. Here is a second sentence.\n% TODO: verify numbers.\n',
    {filePath: 'Text/01_introduction.tex', bibEntries: bib},
  );
  assert.ok(parsed.blocks.length >= 1);
  const items = parsed.blocks.flatMap(b => b.items);
  assert.ok(items.some(i => i.plainText.includes('Smith, 2025')));
  assert.ok(items.some(i => i.isTodo));
});

test('Terminology loader, audit, and prohibited variant detection work for standalone repos', () => {
  const {dir, config} = createTempPaperRepo({subtree: false});
  try {
    const clean = auditPaperTerminology(config);
    assert.equal(clean.ok, true);
    assert.equal(clean.findingCount, 0);

    const introPath = path.join(config.paperAbsDir, 'Text', '01_introduction.tex');
    fs.appendFileSync(introPath, 'Avoid using manuscript workbench here.\n', 'utf8');

    const dirty = auditPaperTerminology(config);
    assert.equal(dirty.ok, false);
    assert.equal(dirty.findingCount, 1);
    assert.equal(dirty.findings[0].matched, 'manuscript workbench');

    const loaded = loadTerminology(config);
    saveTerminology(config, {
      ...loaded.data,
      terms: [...loaded.data.terms, {id: 'latex', zh: 'LaTeX', canonical: 'LaTeX'}],
    });
    assert.equal(loadTerminology(config).data.terms.length, 2);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Git history, commit, restore, GitHub remote push, and Overleaf 3-way sync work cleanly', () => {
  const {dir, config} = createTempPaperRepo({subtree: true});
  const ghBare = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-gh-bare-'));
  const olBare = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ol-bare-'));
  try {
    git(ghBare, ['init', '--bare', '-b', 'main']);
    git(olBare, ['init', '--bare', '-b', 'main']);

    // Configure GitHub remote and push
    configureGitRemote(config, {name: 'origin', url: ghBare});
    const remotes = listGitRemotes(config);
    assert.equal(remotes.isGitRepo, true);
    assert.ok(remotes.remotes.some(r => r.name === 'origin'));

    const pushRes = pushToGitHub(config, {remote: 'origin', branch: 'main'});
    assert.equal(pushRes.pushed, true);
    assert.equal(pushRes.verified, true);
    const ghStatus = getGitHubStatus(config, {fetchRemote: true});
    assert.equal(ghStatus.syncState, 'synced');

    // Seed Overleaf remote with initial paper tree
    const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ol-seed-'));
    try {
      git(seedDir, ['init', '-b', 'main']);
      git(seedDir, ['config', 'user.email', 'ol@example.com']);
      git(seedDir, ['config', 'user.name', 'Overleaf']);
      fs.cpSync(config.paperAbsDir, seedDir, {recursive: true});
      git(seedDir, ['add', '.']);
      git(seedDir, ['commit', '-m', 'Overleaf seed']);
      git(seedDir, ['remote', 'add', 'overleaf', olBare]);
      git(seedDir, ['push', 'overleaf', 'main:main']);
    } finally {
      fs.rmSync(seedDir, {recursive: true, force: true});
    }

    configureGitRemote(config, {name: 'overleaf', url: olBare});
    const initialOl = getOverleafStatus(config, {fetchRemote: true});
    assert.equal(initialOl.configured, true);
    assert.equal(initialOl.treesEqual, true);

    // Record initial synced baseline when trees are identical
    const baseSync = syncOverleaf(config, {mode: 'sync'});
    assert.equal(baseSync.status, 'already_synced');

    // Edit paper file + leave non-paper file dirty, then commit & sync Overleaf safely
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep untouched\n', 'utf8');
    const introPath = path.join(config.paperAbsDir, 'Text', '01_introduction.tex');
    const origIntro = fs.readFileSync(introPath, 'utf8');
    fs.writeFileSync(introPath, `${origIntro}Added a new verified sentence.\n`, 'utf8');

    const syncRes = syncOverleaf(config, {mode: 'sync'});
    assert.equal(syncRes.status, 'synced');
    assert.equal(syncRes.afterStatus.treesEqual, true);

    // Restore to initial commit
    const hist = getHistory(config, {file: 'Text/01_introduction.tex'});
    assert.ok(hist.commits.length >= 2);
    const initialSha = hist.commits[hist.commits.length - 1].sha;
    const restored = restorePaperVersion(config, {sha: initialSha, scope: 'file', file: 'Text/01_introduction.tex'});
    assert.equal(restored.restoreCommit.committed, true);
    assert.equal(
      fs.readFileSync(introPath, 'utf8').replace(/\r\n/g, '\n'),
      origIntro.replace(/\r\n/g, '\n'),
    );
    assert.equal(fs.readFileSync(path.join(dir, 'unrelated.txt'), 'utf8'), 'keep untouched\n');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(ghBare, {recursive: true, force: true});
    fs.rmSync(olBare, {recursive: true, force: true});
  }
});

test('SettingsStore redacts secrets, persists OAuth/LLM config, and switches projects', () => {
  const repoA = createTempPaperRepo({subtree: false});
  const repoB = createTempPaperRepo({subtree: true});
  const settingsFile = path.join(repoA.dir, '.tmp-settings.json');
  try {
    const store = new SettingsStore({settingsFile, initialConfig: repoA.config});
    store.updateLlmSettings({
      activeBackend: 'openai',
      openai: {baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-1234567890', model: 'gpt-4.1', authType: 'api_key'},
      oauth: {providerName: 'TestOAuth', clientId: 'cid-1', accessToken: 'oauth-token-abcdef1234'},
    });

    const pub = store.getPublicSettings();
    assert.equal(pub.llm.openai.hasApiKey, true);
    assert.ok(!pub.llm.openai.apiKeyMasked.includes('secret'));
    assert.equal(pub.llm.oauth.connected, true);
    assert.ok(!pub.llm.oauth.tokenMasked.includes('abcdef'));

    const added = store.upsertProject({name: 'Project B', repoRoot: repoB.dir, paperDir: 'paper/overleaf'});
    assert.equal(added.project.name, 'Project B');
    assert.equal(store.getActiveProject().name, 'Project B');
    assert.equal(store.getPublicSettings().projects.length, 2);
  } finally {
    fs.rmSync(repoA.dir, {recursive: true, force: true});
    fs.rmSync(repoB.dir, {recursive: true, force: true});
  }
});

test('AI Reviser applies validated ASCII edits via OpenAI-compatible mock and supports 1-click undo', async () => {
  const {dir, config} = createTempPaperRepo({subtree: false});
  const settingsFile = path.join(dir, '.tmp-settings.json');
  try {
    const store = new SettingsStore({settingsFile, initialConfig: config});
    store.updateLlmSettings({
      activeBackend: 'openai',
      openai: {baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key', model: 'mock-model'},
    });

    const reviser = new PaperReviser({
      config,
      settingsStore: store,
      openaiCallImpl: async () => ({
        text: [
          '<summary>Updated introduction wording cleanly.</summary>',
          '<<<EDIT file="Text/01_introduction.tex">>>',
          '<<<SEARCH>>>',
          'We present a paper workbench for academic writing \\cite{knuth1984}.',
          '<<<REPLACE>>>',
          'We present a local paper workbench for academic LaTeX writing \\cite{knuth1984}.',
          '<<<END_EDIT>>>',
        ].join('\n'),
        usage: {total_tokens: 42},
      }),
    });

    reviser.upsertAnnotation({
      file: 'Text/01_introduction.tex',
      sentId: 's-1',
      line: 1,
      quote: 'We present a paper workbench for academic writing.',
      note: 'Mention local LaTeX writing.',
    });

    const res = await reviser.revise({
      macroPrompt: 'Tighten the opening sentence.',
      activeFile: 'Text/01_introduction.tex',
      modelId: 'openai:mock-model',
    });

    assert.equal(res.turn.changes.length, 1);
    const introPath = path.join(config.paperAbsDir, 'Text', '01_introduction.tex');
    assert.ok(fs.readFileSync(introPath, 'utf8').includes('local paper workbench for academic LaTeX writing'));

    const undone = reviser.undoRevision(res.turn.id);
    assert.equal(undone.restoredFiles.length, 1);
    assert.ok(fs.readFileSync(introPath, 'utf8').includes('We present a paper workbench for academic writing'));

    assert.throws(() => validateLatexContent('Bad unicode: 中文', 'test.tex'));
    assert.throws(() => validateLatexContent('Unbalanced { brace', 'test.tex'));
    assert.equal(parseRevisionBlocks('<summary>ok</summary>').edits.length, 0);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('HTTP server serves meta, settings, project switching, git init, and mock translation', async () => {
  const repoA = createTempPaperRepo({subtree: false});
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-non-git-'));
  fs.writeFileSync(path.join(repoB, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello world.\n\\end{document}\n', 'utf8');
  const settingsFile = path.join(repoA.dir, '.tmp-http-settings.json');

  const translator = new PaperTranslator({
    cacheFile: repoA.config.translationsCacheFile,
    customHandlers: {
      openai: async ({text}) => `译文: ${text}`,
    },
  });

  const server = createPaperWorkbenchServer({
    config: repoA.config,
    settingsFile,
    translator,
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'paper-workbench');

    const meta = await (await fetch(`${base}/api/meta`)).json();
    assert.equal(meta.ok, true);
    assert.ok(meta.files.some(f => f.file === 'Text/01_introduction.tex'));

    const tr = await (await fetch(`${base}/api/translate`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text: 'Hello world.', provider: 'openai'}),
    })).json();
    assert.equal(tr.ok, true);
    assert.equal(tr.translation, '译文: Hello world.');

    // Add and hot-switch to non-git project B, then initialize Git via API
    const addProj = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name: 'NonGit Paper', repoRoot: repoB, paperDir: '.', activate: true}),
    })).json();
    assert.equal(addProj.ok, true);

    const metaB = await (await fetch(`${base}/api/meta`)).json();
    assert.equal(metaB.projectName, 'NonGit Paper');
    assert.equal(metaB.isGitRepo, false);

    const initRes = await (await fetch(`${base}/api/git/init`, {method: 'POST', body: '{}'})).json();
    assert.equal(initRes.ok, true);
    assert.equal(initRes.initialized, true);
    assert.equal(initRes.git.isGitRepo, true);

    // Ensure initGitRepo works cleanly via direct call as well
    assert.equal(initGitRepo(resolveWorkbenchConfig({repoRoot: repoB, paperDir: '.'})).alreadyGit, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(repoA.dir, {recursive: true, force: true});
    fs.rmSync(repoB, {recursive: true, force: true});
  }
});

test('reviser supports per-edit hunk diffs, granular macro/annotation undo, and chapter lock write guards', async () => {
  const parsed = parseRevisionBlocks([
    '<summary>已分别处理句级批注和宏观意见。</summary>',
    '<<<EDIT file="Text/01_introduction.tex" target="Text/01_introduction.tex::P1-S1" reason="简化首句">>>',
    '<<<SEARCH>>>',
    'First original sentence.',
    '<<<REPLACE>>>',
    'First revised sentence.',
    '<<<END_EDIT>>>',
    '<<<EDIT file="Text/01_introduction.tex" target="macro" reason="润色第二句">>>',
    '<<<SEARCH>>>',
    'Second original sentence.',
    '<<<REPLACE>>>',
    'Second revised sentence.',
    '<<<END_EDIT>>>',
  ].join('\n'));
  assert.equal(parsed.edits.length, 2);
  assert.equal(parsed.edits[0].target, 'Text/01_introduction.tex::P1-S1');
  assert.equal(parsed.edits[0].reason, '简化首句');
  assert.equal(parsed.edits[1].target, 'macro');

  const repo = createTempPaperRepo({subtree: false});
  const introPath = path.join(repo.config.paperAbsDir, 'Text', '01_introduction.tex');
  fs.writeFileSync(introPath, '\\section{Introduction}\nFirst original sentence. Second original sentence.\n', 'utf8');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'seed intro']);
  const firstSha = git(repo.dir, ['rev-parse', 'HEAD']);

  const settingsFile = path.join(repo.dir, '.paper-workbench', 'settings.json');
  const store = new SettingsStore({settingsFile, initialConfig: repo.config});
  store.updateLlmSettings({
    activeBackend: 'openai',
    openai: {baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: 'gpt-4.1', authType: 'api_key'},
  });

  const reviser = new PaperReviser({
    config: repo.config,
    settingsStore: store,
    openaiCallImpl: async () => ({
      text: [
        '<summary>已分别处理句级批注与宏观意见。</summary>',
        '<<<EDIT file="Text/01_introduction.tex" target="Text/01_introduction.tex::P1-S1" reason="回应句级批注">>>',
        '<<<SEARCH>>>',
        'First original sentence.',
        '<<<REPLACE>>>',
        'First revised sentence.',
        '<<<END_EDIT>>>',
        '<<<EDIT file="Text/01_introduction.tex" target="macro" reason="回应宏观意见">>>',
        '<<<SEARCH>>>',
        'Second original sentence.',
        '<<<REPLACE>>>',
        'Second revised sentence.',
        '<<<END_EDIT>>>',
      ].join('\n'),
      usage: null,
    }),
  });
  reviser.upsertAnnotation({
    file: 'Text/01_introduction.tex',
    sentId: 'P1-S1',
    line: 2,
    quote: 'First original sentence.',
    note: '精简第一句',
  });

  const server = createPaperWorkbenchServer({config: repo.config, settingsStore: store, reviser});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Run revision with both annotation and macro instruction
    const rev = await (await fetch(`${base}/api/revise`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        macroPrompt: '顺手润色第二句',
        activeFile: 'Text/01_introduction.tex',
        modelId: 'openai:gpt-4.1',
        clearAppliedAnnotations: true,
      }),
    })).json();
    assert.equal(rev.ok, true);
    assert.equal(rev.turn.editItems.length, 2);
    assert.equal(rev.turn.editItems[0].targetKind, 'annotation');
    assert.equal(rev.turn.editItems[1].targetKind, 'macro');
    assert.equal(fs.readFileSync(introPath, 'utf8'), '\\section{Introduction}\nFirst revised sentence. Second revised sentence.\n');

    // 2. Lock chapter -> blocks granular undo, full undo, AI revise, and git restore
    const lockOn = await (await fetch(`${base}/api/locks`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'lock', file: 'Text/01_introduction.tex'}),
    })).json();
    assert.equal(lockOn.ok, true);
    assert.equal(lockOn.locked, true);
    assert.deepEqual(lockOn.lockedFiles, ['Text/01_introduction.tex']);

    const blockedUndo = await fetch(`${base}/api/revise/undo`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({turnId: rev.turn.id, targetKind: 'macro'}),
    });
    assert.equal(blockedUndo.status, 400);
    assert.match((await blockedUndo.json()).error, /已锁定/);

    const blockedRevise = await fetch(`${base}/api/revise`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        macroPrompt: '再改一次',
        activeFile: 'Text/01_introduction.tex',
        modelId: 'openai:gpt-4.1',
      }),
    });
    assert.equal(blockedRevise.status, 400);
    assert.match((await blockedRevise.json()).error, /已锁定/);

    const blockedRestore = await fetch(`${base}/api/restore`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sha: firstSha, scope: 'file', file: 'Text/01_introduction.tex'}),
    });
    assert.equal(blockedRestore.status, 400);
    assert.match((await blockedRestore.json()).error, /已锁定/);

    // 3. Unlock chapter -> granular macro undo preserves annotation edit, then annotation undo restores annotation
    const lockOff = await (await fetch(`${base}/api/locks`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'unlock', file: 'Text/01_introduction.tex'}),
    })).json();
    assert.equal(lockOff.ok, true);
    assert.equal(lockOff.locked, false);

    const undoMacro = await (await fetch(`${base}/api/revise/undo`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({turnId: rev.turn.id, targetKind: 'macro'}),
    })).json();
    assert.equal(undoMacro.ok, true);
    assert.equal(undoMacro.allUndone, false);
    assert.equal(fs.readFileSync(introPath, 'utf8'), '\\section{Introduction}\nFirst revised sentence. Second original sentence.\n');
    assert.equal(undoMacro.annotations.total, 0);

    const undoAnn = await (await fetch(`${base}/api/revise/undo`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({turnId: rev.turn.id, editIds: [rev.turn.editItems[0].id]}),
    })).json();
    assert.equal(undoAnn.ok, true);
    assert.equal(undoAnn.allUndone, true);
    assert.equal(fs.readFileSync(introPath, 'utf8'), '\\section{Introduction}\nFirst original sentence. Second original sentence.\n');
    assert.equal(undoAnn.annotations.total, 1);
    assert.equal(undoAnn.annotations.items[0].id, 'Text/01_introduction.tex::P1-S1');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(repo.dir, {recursive: true, force: true});
  }
});

test('Overleaf per-file multi-select sync pushes/pulls only selected files, preserves baselines, and enforces locks', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-workbench-selective-ol-'));
  const overleafBare = path.join(tmpRoot, 'overleaf.git');
  const workDir = path.join(tmpRoot, 'repo');
  const overleafClone = path.join(tmpRoot, 'ol-clone');
  const settingsFile = path.join(tmpRoot, 'settings.json');

  try {
    fs.mkdirSync(overleafBare, {recursive: true});
    fs.mkdirSync(workDir, {recursive: true});
    git(overleafBare, ['init', '--bare', '-b', 'main']);
    git(workDir, ['init', '-b', 'main']);
    git(workDir, ['config', 'core.autocrlf', 'false']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test User']);
    git(workDir, ['remote', 'add', 'overleaf', overleafBare]);

    fs.mkdirSync(path.join(workDir, 'paper/overleaf/Text'), {recursive: true});
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/main.tex'), '\\input{Text/a}\n\\input{Text/b}\n\\input{Text/c}\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/a.tex'), 'A v1\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/b.tex'), 'B v1\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/c.tex'), 'C v1\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/d.tex'), 'D v1\n');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'init paper']);
    git(workDir, ['subtree', 'push', '--prefix=paper/overleaf', 'overleaf', 'main']);

    git(tmpRoot, ['clone', '-c', 'core.autocrlf=false', overleafBare, path.basename(overleafClone)]);
    git(overleafClone, ['config', 'user.email', 'ol@example.com']);
    git(overleafClone, ['config', 'user.name', 'Overleaf']);
    fs.writeFileSync(path.join(overleafClone, 'Text/c.tex'), 'C remote v2\n');
    fs.writeFileSync(path.join(overleafClone, 'Text/d.tex'), 'D remote conflict\n');
    git(overleafClone, ['add', '.']);
    git(overleafClone, ['commit', '-m', 'Overleaf edits c and d']);
    git(overleafClone, ['push', 'origin', 'main']);

    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/a.tex'), 'A local v2\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/b.tex'), 'B local v2 (keep local only)\n');
    fs.writeFileSync(path.join(workDir, 'paper/overleaf/Text/d.tex'), 'D local conflict\n');

    const cfg = resolveWorkbenchConfig({repoRoot: workDir, paperDir: 'paper/overleaf'});

    // 1. Per-file status reflects both uncommitted local edits and remote updates
    const st0 = getOverleafStatus(cfg, {fetchRemote: true});
    const byFile0 = new Map(st0.fileItems.map(i => [i.file, i]));
    assert.equal(byFile0.get('Text/a.tex')?.syncState, 'ahead');
    assert.equal(byFile0.get('Text/a.tex')?.dirtyInWorktree, true);
    assert.equal(byFile0.get('Text/b.tex')?.syncState, 'ahead');
    assert.equal(byFile0.get('Text/c.tex')?.syncState, 'behind');
    assert.equal(byFile0.get('Text/d.tex')?.syncState, 'diverged');

    // 2. Selective push of ONLY Text/a.tex preserves unselected dirty Text/b.tex and remote Text/c.tex
    const pushA = syncOverleaf(cfg, {mode: 'push', files: ['Text/a.tex'], commitPending: true});
    assert.equal(pushA.status, 'synced');
    assert.equal(pushA.partial, true);
    assert.deepEqual(pushA.pushedFiles, ['Text/a.tex']);

    git(overleafClone, ['pull', 'origin', 'main']);
    assert.equal(fs.readFileSync(path.join(overleafClone, 'Text/a.tex'), 'utf8'), 'A local v2\n');
    assert.equal(fs.readFileSync(path.join(overleafClone, 'Text/b.tex'), 'utf8'), 'B v1\n');
    assert.equal(fs.readFileSync(path.join(overleafClone, 'Text/c.tex'), 'utf8'), 'C remote v2\n');

    const st1 = getOverleafStatus(cfg, {fetchRemote: true});
    const byFile1 = new Map(st1.fileItems.map(i => [i.file, i]));
    assert.equal(byFile1.get('Text/a.tex')?.syncState, 'synced');
    assert.equal(byFile1.get('Text/b.tex')?.syncState, 'ahead');
    assert.equal(byFile1.get('Text/c.tex')?.syncState, 'behind');

    // 3. Locked file blocks pull overwrite, allows push
    assert.throws(
      () => syncOverleaf(cfg, {mode: 'pull', files: ['Text/c.tex'], lockedFiles: ['Text/c.tex']}),
      /已锁定.*Text\/c\.tex/,
    );
    const pushB = syncOverleaf(cfg, {mode: 'push', files: ['Text/b.tex'], lockedFiles: ['Text/b.tex']});
    assert.equal(pushB.status, 'synced');

    // 4. Selective pull & conflict resolution reach full parity
    const pullC = syncOverleaf(cfg, {mode: 'pull', files: ['Text/c.tex']});
    assert.equal(pullC.status, 'synced');
    assert.equal(fs.readFileSync(path.join(workDir, 'paper/overleaf/Text/c.tex'), 'utf8'), 'C remote v2\n');

    const confD = syncOverleaf(cfg, {mode: 'sync', files: ['Text/d.tex'], conflictResolution: 'ask'});
    assert.equal(confD.status, 'conflict');
    assert.deepEqual(confD.conflicts, ['Text/d.tex']);

    const resD = syncOverleaf(cfg, {mode: 'sync', files: ['Text/d.tex'], conflictResolution: 'remote'});
    assert.equal(resD.status, 'synced');
    assert.equal(getOverleafStatus(cfg, {fetchRemote: true}).syncState, 'synced');

    // 5. HTTP wiring + UI markup & JS syntax check
    const settingsStore = new SettingsStore({filePath: settingsFile});
    const server = createPaperWorkbenchServer({config: cfg, settingsStore});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const stHttp = await (await fetch(`${base}/api/overleaf/status?fetch=0`)).json();
      assert.equal(stHttp.ok, true);
      assert.ok(Array.isArray(stHttp.fileItems));
      assert.ok(stHttp.fileItems.some(i => i.file === 'Text/a.tex' && i.locked === false));

      const emptyResp = await fetch(`${base}/api/overleaf/sync`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({mode: 'sync', files: []}),
      });
      assert.equal(emptyResp.status, 400);

      const html = await (await fetch(`${base}/`)).text();
      assert.ok(html.includes('id="overleaf-files-box"'));
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch);
      new Function(scriptMatch[1]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  }
});
