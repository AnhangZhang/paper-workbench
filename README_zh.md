# Paper Workbench（双语论文工作台）

[English README](README.md)

一个**零外部 npm 依赖**的本地 Node.js 学术论文双语工作台，集成了中英逐句对照翻译、权威术语表体检、多模型/OAuth AI 改稿对话台、本地隔离 PDF 编译预览、Git 版本管理以及 Overleaf / GitHub 安全同步。

---

## 核心功能

- **中英逐句对照与划词/划句即时翻译**
  - 自动解析 LaTeX 章节、段落、图表、`% TODO` 占位符以及 BibTeX 文献引用（`\cite` / `\citep` / `\citet` 等）。
  - 支持一键流式翻译全文与划词/划句翻译，译文按 SHA-256 持久化缓存到本地。
  - 支持 **Antigravity CLI (OAuth)**、**OpenAI 兼容 API / OAuth 2.0 Bearer**、**本地 Ollama** 与 **Google 翻译**。

- **多项目热切换与可视化配置中心**
  - 顶部栏直接切换多个论文项目，无需重启服务。
  - 同时兼容**独立论文仓库**（`paperDir = "."`）与**代码+论文同仓子树模式**（如 `paper/overleaf`）。
  - 个人配置与凭据统一保存在论文仓库之外的 `~/.paper-workbench/settings.json`（权限 `0600`），绝不污染 Git 或 Overleaf。

- **Overleaf Git 与 GitHub Git 可视化配置与安全同步**
  - 在设置面板中直接配置并测试 **Overleaf Git** 与 **GitHub Git** 远程地址，支持一键初始化 Git 仓库。
  - **Overleaf 按文件多选安全三方同步**：基于 `git merge-tree --write-tree` 与临时索引，支持按文件多选拉取/推送/双向同步、逐文件基线追踪与已锁定章节防覆盖保护，即使 monorepo 其他目录有未提交改动也能安全同步，且**绝不强制推送（`--force`）**。
  - 支持论文目录范围的 Git 提交历史、词级/行级 Diff、安全回退（自动先建快照）以及 GitHub 状态检查与一键安全推送。

- **句级持久化批注 + AI 改稿对话台**
  - 跨章节收集句级批注，搭配可选宏观修改意见一键发给 AI 改稿。
  - 支持 **Antigravity CLI (OAuth)**、**OpenAI 兼容接口 / 标准 OAuth 2.0 Device Flow（RFC 8628）** 和 **本地 Ollama**。
  - 自动注入 `terminology.json` 术语表与可选 `WRITING_RULES.md` 写作规范，写入磁盘前强制校验**纯 ASCII**、**LaTeX 花括号配平**与**术语一致性**，支持词级 Diff 预览与一键回退。

- **权威术语表与全稿自动体检**
  - 在 `terminology.json` 中统一管理标准译法、允许变体、禁用变体与分章禁用规则，支持网页端编辑和命令行体检（`--check-terms`）。

- **本地隔离 PDF 预览**
  - 自动探测本机 `pdflatex` + `bibtex`（MiKTeX / TinyTeX / TeX Live），在 `.paper-workbench/pdf-build/` 隔离编译，不污染论文源码目录。

---

## 快速开始

### 运行环境

- **Node.js >= 20**（纯原生 ESM，无需 `npm install`）
- 可选：`git`（用于版本历史、Overleaf 同步和 GitHub 推送）
- 可选：`pdflatex` + `bibtex`（用于本地 PDF 编译预览）
- 可选：本地 Ollama、Antigravity CLI（`agy`）或任意 OpenAI 兼容 API / OAuth 2.0 端点

### 启动内置示例论文

```bash
git clone https://github.com/AnhangZhang/paper-workbench.git
cd paper-workbench
npm run demo
```

启动后浏览器会自动打开 `http://127.0.0.1:58340/`，加载 `examples/sample-paper/`。

### 在你自己的论文仓库中使用

```bash
# 在独立论文仓库根目录运行（含 main.tex）：
node /path/to/paper-workbench/bin/paper-workbench.mjs --open

# 或指定任意仓库与子目录：
node /path/to/paper-workbench/bin/paper-workbench.mjs \
  --root /path/to/your-repo \
  --paper-dir paper/overleaf \
  --terminology paper/terminology.json \
  --rules paper/WRITING_RULES.md \
  --port 58340 \
  --open
```

也可以全局链接为命令：

```bash
npm link
paper-workbench --open
```

---

## 配置中心说明

点击页面右上角 **⚙️ 设置**，可在三个标签页中完成全部配置：

1. **项目管理**：添加、热切换或移除多个论文仓库（支持自定义 `paperDir`、`mainTex`、术语表与写作规范路径）。
2. **Overleaf / GitHub Git**：
   - 支持一键初始化 Git 仓库；
   - 配置并测试 Overleaf Git URL（`https://git.overleaf.com/<project-id>`）；
   - 配置并测试 GitHub Git URL，查看领先/落后状态并一键安全推送。
3. **大模型与 OAuth**：
   - 选择活跃后端（自动 / Antigravity CLI OAuth / OpenAI 兼容 API & OAuth / 本地 Ollama）；
   - 配置 OpenAI 兼容 Base URL、API Key（或读取 `OPENAI_API_KEY`）与默认模型并测试连通性；
   - 支持标准 **OAuth 2.0 设备码登录（Device Authorization Flow, RFC 8628）**，或手动配置 OAuth Bearer Token；
   - 配置本地 Ollama 地址与 Google 翻译可选代理。

---

## 运行自测

```bash
npm test
```

全部测试使用隔离临时目录与替身，完全离线运行，不消耗真实模型额度。

---

## 开源协议

[MIT License](LICENSE) © 2026 Anhang Zhang
