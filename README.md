# Paper Workbench

[中文文档 (README_zh.md)](README_zh.md)

A **zero-dependency local Node.js workbench** for bilingual academic LaTeX writing, review, terminology auditing, AI-assisted revision, local PDF preview, Git history management, and safe Overleaf / GitHub synchronization.

---

## Key Features

- **Bilingual Sentence-by-Sentence Reading & Selection Translation**
  - Parses LaTeX chapters, paragraphs, figures, tables, `% TODO` markers, and BibTeX citations (`\cite`, `\citep`, `\citet`, etc.).
  - Supports streaming full-file translation and instant highlight-to-translate for words or sentences, backed by a persistent SHA-256 disk cache.
  - Works with **Antigravity CLI (OAuth)**, **OpenAI-compatible API / OAuth 2.0 Bearer**, **local Ollama**, and **Google Translate**.

- **Multi-Project Switcher & Web Settings Center**
  - Switch between multiple paper repositories on the fly without restarting the server.
  - Supports both **standalone LaTeX repositories** (`paperDir = "."`) and **monorepo subtrees** (e.g., `paper/overleaf`).
  - Stores user settings and credentials outside paper repos in `~/.paper-workbench/settings.json` (`0600` permissions, never committed to Git or Overleaf).

- **Overleaf Git & GitHub Git Management**
  - Configure and test **Overleaf Git** and **GitHub Git** remotes directly from the Settings modal, or initialize Git in one click.
  - Safe 3-way **Overleaf sync** (`git merge-tree --write-tree` + temporary index) with **per-file multi-select push/pull/sync**, per-file baseline tracking, and locked-chapter overwrite protection — works even when other directories in a monorepo have uncommitted changes and **never force-pushes**.
  - Paper-scoped Git history viewer, word/line diff, one-click commit, safe version restore with automatic pre-restore snapshots, and verified GitHub push.

- **Persistent Sentence Annotations + AI Revision Console**
  - Attach sentence-level review notes across multiple `.tex` files and send them together with optional macro instructions.
  - Supports **Antigravity CLI (OAuth)**, **OpenAI-compatible API / OAuth 2.0 Device Flow (RFC 8628)**, and **local Ollama**.
  - Automatically injects your canonical `terminology.json` and optional `WRITING_RULES.md`, and enforces **pure-ASCII**, **balanced LaTeX braces**, and **terminology compliance** before writing to disk, with inline word-level diffs and 1-click undo.

- **Canonical Terminology Glossary & Automated Audit**
  - Manage canonical terms, allowed variants, prohibited variants, and section-level exclusions in `terminology.json`.
  - Run automated terminology checks in the Web UI or from the CLI (`--check-terms`).

- **Isolated Local PDF Preview**
  - Compiles `main.tex` via local `pdflatex` + `bibtex` (MiKTeX / TinyTeX / TeX Live) inside `.paper-workbench/pdf-build/` so your source tree stays completely clean.

---

## Quick Start

### Requirements

- **Node.js >= 20** (zero `npm install` dependencies required!)
- Optional: `git` (for version history, Overleaf sync, and GitHub push)
- Optional: `pdflatex` + `bibtex` (for local PDF preview)
- Optional: Local Ollama, Antigravity CLI (`agy`), or any OpenAI-compatible API / OAuth 2.0 endpoint

### Try the Built-in Demo

```bash
git clone https://github.com/AnhangZhang/paper-workbench.git
cd paper-workbench
npm run demo
```

This launches the workbench on `http://127.0.0.1:58340/` with `examples/sample-paper/`.

### Run on Your Own LaTeX / Overleaf Project

```bash
# Inside a standalone paper repository (contains main.tex at root):
node /path/to/paper-workbench/bin/paper-workbench.mjs --open

# Or point to a specific repository / monorepo subtree:
node /path/to/paper-workbench/bin/paper-workbench.mjs \
  --root /path/to/your-repo \
  --paper-dir paper/overleaf \
  --terminology paper/terminology.json \
  --rules paper/WRITING_RULES.md \
  --port 58340 \
  --open
```

Or install globally via npm link:

```bash
npm link
paper-workbench --open
```

### CLI Options

| Option | Description | Default |
| --- | --- | --- |
| `--root <dir>` | Repository or workspace root | Current directory |
| `--paper-dir <dir>` | LaTeX directory relative to root (use `.` for root) | Auto-detect (`paper/overleaf`, `overleaf`, or `.`) |
| `--main-tex <file>` | Main TeX entry file inside `paper-dir` | `main.tex` |
| `--terminology <file>` | Path to `terminology.json` | Auto-detect |
| `--rules <file>` | Optional Markdown writing rules for AI revision | Auto-detect (`WRITING_RULES.md` / `AGENTS.md`) |
| `--cache-dir <dir>` | Local cache directory | `<root>/.paper-workbench` |
| `--overleaf-remote <name>` | Git remote name for Overleaf | `overleaf` |
| `--overleaf-branch <name>` | Git branch name for Overleaf | `main` |
| `--host <host>` | HTTP bind host | `127.0.0.1` |
| `--port <port>` | HTTP listen port | `58340` |
| `--open` | Open browser automatically | `false` |
| `--check-terms` | Run terminology audit and exit (`0` clean / `1` findings) | `false` |
| `--json` | JSON output for `--check-terms` | `false` |

---

## Configuration (Web UI)

Click **⚙️ 设置 (Settings)** in the top bar to configure:

1. **Projects**: Add, switch, or remove multiple LaTeX paper projects without restarting the server.
2. **Overleaf & GitHub Git**:
   - Initialize Git if needed (`git init`).
   - Add or update your Overleaf Git URL (`https://git.overleaf.com/<project-id>`) and test connectivity.
   - Add or update your GitHub remote URL, inspect ahead/behind status, and push safely.
3. **LLM & OAuth 2.0**:
   - Choose your preferred backend (`auto`, `agy`, `openai`, or `ollama`).
   - Configure any OpenAI-compatible endpoint (`baseUrl`, `model`, `apiKey` or `OPENAI_API_KEY` env var).
   - Sign in via **OAuth 2.0 Device Authorization Flow (RFC 8628)** (`deviceAuthUrl`, `tokenUrl`, `clientId`, `scope`) or paste an OAuth Bearer token.
   - Configure local Ollama URL/model and optional HTTP proxy for Google Translate.

---

## Running Tests

```bash
npm test
```

All tests run completely offline using isolated temporary repositories and mock LLM/OAuth handlers.

---

## License

[MIT](LICENSE) © 2026 Anhang Zhang
