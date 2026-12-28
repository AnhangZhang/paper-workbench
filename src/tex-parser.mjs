// LaTeX + BibTeX parser and word-level diff helper for Paper Workbench.
// Pure Node.js ES module (no external dependencies).

const ABBREVIATIONS = new Set([
  'al', 'et', 'e.g', 'i.e', 'vs', 'fig', 'figs', 'sec', 'secs', 'eq', 'eqs',
  'tab', 'tabs', 'no', 'nos', 'dr', 'prof', 'mr', 'mrs', 'ms', 'etc', 'cf',
  'pp', 'vol', 'ch', 'ref', 'refs', 'approx', 'est', 'st', 'jr', 'sr', 'inc',
  'ltd', 'dept', 'univ',
]);

export function parseBibTeX(bibSource) {
  const entries = {};
  if (!bibSource) return entries;
  const cleaned = bibSource
    .split(/\r?\n/)
    .map(line => line.replace(/(?<!\\)%.*$/, ''))
    .join('\n');

  const headerRe = /@(\w+)\s*\{\s*([^,\s]+)\s*,/g;
  let match;
  while ((match = headerRe.exec(cleaned)) !== null) {
    const type = match[1].toLowerCase();
    const key = match[2].trim();
    if (type === 'string' || type === 'comment' || type === 'preamble') continue;

    // Extract balanced entry body starting at the opening '{' of the entry.
    let i = match.index + match[0].indexOf('{');
    let depth = 0;
    let end = -1;
    for (; i < cleaned.length; i++) {
      if (cleaned[i] === '{') depth++;
      else if (cleaned[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) continue;
    const body = cleaned.slice(match.index + match[0].length, end);
    const fields = parseBibFields(body);
    entries[key] = {
      key,
      type,
      author: fields.author || '',
      authorsShort: formatAuthorsShort(fields.author || ''),
      year: fields.year || '',
      title: stripOuterBraces(fields.title || ''),
      venue: stripOuterBraces(fields.booktitle || fields.journal || ''),
      doi: fields.doi || '',
      pages: fields.pages || '',
    };
  }
  return entries;
}

function parseBibFields(body) {
  const fields = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
    const nameStart = i;
    while (i < body.length && /[A-Za-z0-9_-]/.test(body[i])) i++;
    const name = body.slice(nameStart, i).toLowerCase();
    if (!name) break;
    while (i < body.length && /\s/.test(body[i])) i++;
    if (body[i] !== '=') {
      while (i < body.length && body[i] !== ',') i++;
      continue;
    }
    i++; // skip '='
    while (i < body.length && /\s/.test(body[i])) i++;
    let value = '';
    if (body[i] === '{') {
      let depth = 0;
      const start = i + 1;
      for (; i < body.length; i++) {
        if (body[i] === '{') depth++;
        else if (body[i] === '}') {
          depth--;
          if (depth === 0) {
            value = body.slice(start, i);
            i++;
            break;
          }
        }
      }
    } else if (body[i] === '"') {
      i++;
      const start = i;
      while (i < body.length && !(body[i] === '"' && body[i - 1] !== '\\')) i++;
      value = body.slice(start, i);
      i++;
    } else {
      const start = i;
      while (i < body.length && body[i] !== ',') i++;
      value = body.slice(start, i).trim();
    }
    fields[name] = value.replace(/\s+/g, ' ').trim();
  }
  return fields;
}

function stripOuterBraces(text) {
  return String(text || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

function formatAuthorsShort(authorField) {
  if (!authorField) return 'Unknown';
  const authors = authorField
    .split(/\s+and\s+/i)
    .map(a => a.trim())
    .filter(Boolean)
    .map(name => {
      if (name.includes(',')) return stripOuterBraces(name.split(',')[0]);
      const parts = stripOuterBraces(name).split(/\s+/);
      return parts[parts.length - 1] || name;
    });
  if (authors.length === 0) return 'Unknown';
  if (authors.length === 1) return authors[0];
  if (authors.length === 2) return `${authors[0]} & ${authors[1]}`;
  return `${authors[0]} et al.`;
}

function formatCitationList(keysRaw, bibEntries, style = 'citep') {
  const keys = keysRaw.split(',').map(k => k.trim()).filter(Boolean);
  const formatted = keys.map(key => {
    const entry = bibEntries[key];
    if (!entry) return key;
    if (style === 'citet') {
      return `${entry.authorsShort} [${entry.year || '?'}]`;
    }
    return `${entry.authorsShort}, ${entry.year || '?'}`;
  });
  if (style === 'citet') return formatted.join(', ');
  return `[${formatted.join('; ')}]`;
}

const SECTION_REF_MAP = {
  'sec:introduction': '1',
  'sec:related_work': '2',
  'sec:design_space': '3',
  'sec:problem_formulation': '3.1',
  'sec:visual_design_space': '3.2',
  'sec:composition_grammar': '3.3',
  'sec:spatial_frames': '3.4',
  'sec:evidence_gate': '4.3',
  'sec:method': '4',
  'sec:method_overview': '4.1',
  'sec:method_grounding_modeling': '4.2',
  'sec:method_visual_rendering': '4.3',
  'sec:method_loop_verification': '4.4',
  'sec:method_implementation': '4.5',
  'sec:evaluation': '5',
  'sec:conclusion': '6',
  'fig:teaser': '1',
  'fig:design_space': '2',
  'fig:system_overview': '3',
  'fig:registration_compilation': '4',
  'tab:formative_summary': '1',
  'tab:primitive_basis': '2',
};

function extractBraceCommand(text, cmdName) {
  const re = new RegExp(`\\\\${cmdName}(?:\\[[^\\]]*\\])?\\s*\\{`);
  const m = re.exec(text);
  if (!m) return '';
  let i = m.index + m[0].length;
  let depth = 1;
  const start = i;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' && text[i - 1] !== '\\') depth++;
    else if (ch === '}' && text[i - 1] !== '\\') {
      depth--;
      if (depth === 0) return text.slice(start, i).trim();
    }
  }
  return '';
}

function parseFigureBlock(blockTex, {env, commented, line, figIndex, bibEntries}) {
  const images = [];
  for (const m of blockTex.matchAll(/\\includegraphics(?:\[([^\]]*)\])?\{([^}]+)\}/g)) {
    const rawPath = String(m[2] || '').trim();
    if (rawPath) images.push({rawPath, options: String(m[1] || '').trim()});
  }
  const captionRaw = extractBraceCommand(blockTex, 'caption');
  const descRaw = extractBraceCommand(blockTex, 'Description');
  const label = extractBraceCommand(blockTex, 'label');
  const titleBase = env === 'teaserfigure' ? 'Teaser Figure' : `Figure ${figIndex}`;
  const title = label ? `${titleBase} (${label})` : titleBase;
  const items = captionRaw
    ? [{
        id: `FIG${figIndex}-CAP`,
        line,
        rawTex: captionRaw,
        plainText: cleanLatexToPlain(captionRaw, bibEntries),
        citations: extractCitationKeys(captionRaw),
      }]
    : [];
  return {
    id: `FIG${figIndex}`,
    kind: 'figure',
    env,
    commented: Boolean(commented),
    label,
    title,
    line,
    images,
    description: descRaw ? cleanLatexToPlain(descRaw, bibEntries) : '',
    items,
  };
}

export function cleanLatexToPlain(tex, bibEntries = {}) {
  if (!tex) return '';
  let out = tex;
  // Remove inline TeX comments (not escaped \%).
  out = out.replace(/(?<!\\)%.*$/gm, '');
  // Replace \citep, \citet, \cite with readable author-year citations.
  out = out.replace(/\\citet(?:\[[^\]]*\])?\{([^}]+)\}/g, (_, k) => formatCitationList(k, bibEntries, 'citet'));
  out = out.replace(/\\cite[p]?(?:\[[^\]]*\])?\{([^}]+)\}/g, (_, k) => formatCitationList(k, bibEntries, 'citep'));
  // Replace Figure~\ref{...} / Section~\ref{...} / \ref{...}
  out = out.replace(/~\\ref\{([^}]+)\}/g, (_, lbl) => ` ${SECTION_REF_MAP[lbl] || `[${lbl}]`}`);
  out = out.replace(/\\ref\{([^}]+)\}/g, (_, lbl) => SECTION_REF_MAP[lbl] || `[${lbl}]`);
  // Unwrap inline formatting macros (handle simple nested braces twice).
  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/\\(?:emph|textbf|textit|texttt|textrm|textsf|underline|textsc)\{([^{}]*)\}/g, '$1');
  }
  // Inline math common symbols
  out = out.replace(/\$\\times\$/g, ' x ');
  out = out.replace(/\$([^$]+)\$/g, '$1');
  // Typographic TeX sequences
  out = out.replace(/---/g, ' — ');
  out = out.replace(/--/g, '–');
  out = out.replace(/``/g, '"').replace(/''/g, '"');
  out = out.replace(/~/g, ' ');
  out = out.replace(/\\%/g, '%').replace(/\\&/g, '&').replace(/\\_/g, '_').replace(/\\\$/g, '$');
  out = out.replace(/\\LaTeX\\?\s*/g, 'LaTeX ');
  out = out.replace(/\\BibTeX\\?\s*/g, 'BibTeX ');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

export function extractCitationKeys(tex) {
  const keys = [];
  const seen = new Set();
  for (const m of String(tex || '').matchAll(/\\cite[pt]?(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
    for (const k of m[1].split(',').map(s => s.trim()).filter(Boolean)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

export function splitSentences(rawTex) {
  const text = String(rawTex || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const sentences = [];
  let start = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' && text[i - 1] !== '\\') {
      braceDepth++;
      continue;
    }
    if (ch === '}' && text[i - 1] !== '\\') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth > 0) continue;

    if (ch === '.' || ch === '?' || ch === '!') {
      // Allow optional closing quote/paren right after punctuation.
      let endIdx = i;
      while (endIdx + 1 < text.length && /[)'"\]]/.test(text[endIdx + 1])) endIdx++;
      const nextChar = text[endIdx + 1];
      const atEnd = endIdx + 1 >= text.length;
      if (!atEnd && !/\s/.test(nextChar)) continue;

      if (ch === '.') {
        // Check decimal number like 3.5 or version v2.19
        if (i > 0 && /\d/.test(text[i - 1]) && i + 1 < text.length && /\d/.test(text[i + 1])) continue;
        // Check token right before period for abbreviations or single initials.
        const prefix = text.slice(start, i);
        const tokenMatch = prefix.match(/([A-Za-z.]+)$/);
        if (tokenMatch) {
          const tok = tokenMatch[1].toLowerCase().replace(/^\.+/, '');
          if (ABBREVIATIONS.has(tok)) continue;
          if (/^[a-z]$/.test(tok)) continue; // single initial like "J."
          if (/^[a-z]\.[a-z]$/.test(tok)) continue; // e.g., i.e.
        }
      }

      // Peek ahead to next non-space token: if it starts with lowercase letter (e.g., after "et al."), don't split.
      let look = endIdx + 1;
      while (look < text.length && /\s/.test(text[look])) look++;
      if (look < text.length && /^[a-z]/.test(text[look])) continue;

      const piece = text.slice(start, endIdx + 1).trim();
      if (piece) sentences.push(piece);
      start = look;
      i = look - 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

export function parseLatexDocument(source, {filePath = '', bibEntries = {}} = {}) {
  const lines = String(source || '').split(/\r?\n/);
  const blocks = [];
  const isBib = filePath.toLowerCase().endsWith('.bib');

  if (isBib) {
    const parsed = parseBibTeX(source);
    const items = Object.values(parsed).map((entry, idx) => ({
      id: `B${idx + 1}`,
      rawTex: `@${entry.type}{${entry.key}}`,
      plainText: `${entry.authorsShort} (${entry.year}). ${entry.title}. ${entry.venue}.`,
      citations: [entry.key],
      meta: entry,
    }));
    blocks.push({
      id: 'BIB',
      kind: 'bibliography',
      title: `References (${items.length})`,
      items,
    });
    return {filePath, title: filePath, blocks, sentenceCount: items.length};
  }

  let docTitle = filePath;
  let paraIndex = 0;
  let itemIndex = 0;
  let todoIndex = 0;
  let figIndex = 0;
  let inItemize = false;
  let currentParagraphLines = [];
  let currentParagraphStartLine = 1;
  let currentListItems = [];
  let currentListStartLine = 1;

  const flushParagraph = () => {
    if (!currentParagraphLines.length) return;
    const raw = currentParagraphLines.join(' ').trim();
    currentParagraphLines = [];
    if (!raw) return;
    paraIndex++;
    const pId = `P${paraIndex}`;
    const sents = splitSentences(raw);
    const items = sents.map((sentTex, idx) => ({
      id: `${pId}-S${idx + 1}`,
      line: currentParagraphStartLine,
      rawTex: sentTex,
      plainText: cleanLatexToPlain(sentTex, bibEntries),
      citations: extractCitationKeys(sentTex),
    }));
    blocks.push({
      id: pId,
      kind: 'paragraph',
      title: `Paragraph ${paraIndex}`,
      line: currentParagraphStartLine,
      items,
    });
  };

  const flushList = () => {
    if (!currentListItems.length) return;
    blocks.push({
      id: `L${blocks.length + 1}`,
      kind: 'itemize',
      title: 'Contributions / List',
      line: currentListStartLine,
      items: currentListItems,
    });
    currentListItems = [];
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    // Preserve % TODO: lines as explicit non-translatable notes so authors see placeholders clearly.
    if (/^%\s*TODO\b/i.test(trimmed)) {
      flushParagraph();
      todoIndex++;
      const noteText = trimmed.replace(/^%+\s*/, '');
      const todoItem = {
        id: `TODO-${todoIndex}`,
        line: lineNo,
        rawTex: trimmed,
        plainText: noteText,
        citations: [],
        isTodo: true,
      };
      if (inItemize) {
        currentListItems.push(todoItem);
      } else {
        blocks.push({
          id: `TODO-${todoIndex}`,
          kind: 'todo',
          title: 'TODO Placeholder',
          line: lineNo,
          items: [todoItem],
        });
      }
      continue;
    }

    // Detect commented-out draft figure environments (e.g. %% \begin{figure*}[t] ... %% \end{figure*}).
    const commentedFigMatch = trimmed.match(/^%+\s*\\begin\{(figure\*?|teaserfigure)\}/);
    if (commentedFigMatch) {
      flushParagraph();
      const env = commentedFigMatch[1];
      const startLine = lineNo;
      const figLines = [trimmed.replace(/^%+\s?/, '')];
      const endRe = new RegExp(`^%+\\s*\\\\end\\{${env.replace('*', '\\*')}\\}`);
      while (idx + 1 < lines.length) {
        idx++;
        const nextTrim = lines[idx].trim();
        figLines.push(nextTrim.replace(/^%+\s?/, ''));
        if (endRe.test(nextTrim)) break;
      }
      figIndex++;
      blocks.push(parseFigureBlock(figLines.join('\n'), {env, commented: true, line: startLine, figIndex, bibEntries}));
      continue;
    }

    // Skip pure comment lines (non-TODO).
    if (trimmed.startsWith('%')) continue;

    // Detect active figure / figure* / teaserfigure environments.
    const figMatch = trimmed.match(/^\\begin\{(figure\*?|teaserfigure)\}/);
    if (figMatch) {
      flushParagraph();
      const env = figMatch[1];
      const startLine = lineNo;
      const figLines = [rawLine];
      const endRe = new RegExp(`\\\\end\\{${env.replace('*', '\\*')}\\}`);
      if (!endRe.test(trimmed)) {
        while (idx + 1 < lines.length) {
          idx++;
          figLines.push(lines[idx]);
          if (endRe.test(lines[idx])) break;
        }
      }
      figIndex++;
      blocks.push(parseFigureBlock(figLines.join('\n'), {env, commented: false, line: startLine, figIndex, bibEntries}));
      continue;
    }

    // Section / subsection headings.
    const secMatch = trimmed.match(/^\\(section|subsection|subsubsection)\*?\{(.+)\}$/);
    if (secMatch) {
      flushParagraph();
      if (secMatch[1] === 'section' && docTitle === filePath) {
        docTitle = cleanLatexToPlain(secMatch[2], bibEntries);
      }
      blocks.push({
        id: `H${blocks.length + 1}`,
        kind: 'heading',
        level: secMatch[1],
        title: cleanLatexToPlain(secMatch[2], bibEntries),
        line: lineNo,
        items: [],
      });
      continue;
    }

    // Skip structural-only markers (\label, \begin{abstract}, \end{abstract}, \endinput, etc.)
    if (/^\\label\{[^}]+\}$/.test(trimmed)) continue;
    if (/^\\(begin|end)\{(abstract|document)\}$/.test(trimmed) || trimmed === '\\endinput') {
      flushParagraph();
      continue;
    }

    if (/^\\begin\{(itemize|enumerate)\}$/.test(trimmed)) {
      flushParagraph();
      inItemize = true;
      currentListStartLine = lineNo;
      currentListItems = [];
      continue;
    }
    if (/^\\end\{(itemize|enumerate)\}$/.test(trimmed)) {
      inItemize = false;
      flushList();
      continue;
    }

    if (inItemize) {
      if (trimmed.startsWith('\\item')) {
        itemIndex++;
        const itemBody = trimmed.replace(/^\\item\s*/, '');
        currentListItems.push({
          id: `C${itemIndex}`,
          line: lineNo,
          rawTex: itemBody,
          plainText: cleanLatexToPlain(itemBody, bibEntries),
          citations: extractCitationKeys(itemBody),
        });
      } else if (currentListItems.length > 0 && !currentListItems[currentListItems.length - 1].isTodo) {
        const last = currentListItems[currentListItems.length - 1];
        last.rawTex = `${last.rawTex} ${trimmed}`.trim();
        last.plainText = cleanLatexToPlain(last.rawTex, bibEntries);
        last.citations = extractCitationKeys(last.rawTex);
      }
      continue;
    }

    // In main.tex, turn \input{...} lines into clean clickable section-link blocks.
    const inputMatch = trimmed.match(/^\\input\{([^}]+)\}$/);
    if (inputMatch) {
      flushParagraph();
      const target = inputMatch[1].endsWith('.tex') ? inputMatch[1] : `${inputMatch[1]}.tex`;
      blocks.push({
        id: `IN${blocks.length + 1}`,
        kind: 'input_ref',
        title: target,
        targetFile: target,
        line: lineNo,
        items: [],
      });
      continue;
    }

    // Preamble / pure macro lines in main.tex — keep metadata clean outside prose.
    if (filePath === 'main.tex' && /^\\(documentclass|AtBeginDocument|providecommand|setcopyright|copyrightyear|acm|citestyle|renewcommand|begin\{CCSXML\}|end\{CCSXML\}|<|ccsdesc|bibliographystyle|bibliography|maketitle|\})/.test(trimmed)) {
      continue;
    }

    if (!currentParagraphLines.length) currentParagraphStartLine = lineNo;
    currentParagraphLines.push(trimmed);
  }

  flushParagraph();
  flushList();

  const sentenceCount = blocks.reduce((acc, b) => acc + b.items.filter(it => !it.isTodo).length, 0);
  return {filePath, title: docTitle, blocks, sentenceCount};
}

// Compute token-level LCS diff for clean red/green visualization in the web UI.
export function computeWordDiff(oldText, newText) {
  const tokenize = str => String(str || '').match(/\s+|[^\s]+/g) || [];
  const a = tokenize(oldText);
  const b = tokenize(newText);

  if (a.length * b.length > 1_200_000) {
    return computeLineDiff(oldText, newText);
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({length: m + 1}, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const chunks = [];
  const push = (type, value) => {
    if (!value) return;
    if (chunks.length && chunks[chunks.length - 1].type === type) {
      chunks[chunks.length - 1].value += value;
    } else {
      chunks.push({type, value});
    }
  };

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      push('equal', a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('del', a[i]);
      i++;
    } else {
      push('add', b[j]);
      j++;
    }
  }
  while (i < m) push('del', a[i++]);
  while (j < n) push('add', b[j++]);
  return chunks;
}

export function computeLineDiff(oldText, newText) {
  const a = String(oldText || '').split(/\r?\n/);
  const b = String(newText || '').split(/\r?\n/);
  const m = a.length;
  const n = b.length;
  const dp = Array.from({length: m + 1}, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const chunks = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      chunks.push({type: 'equal', value: `${a[i]}\n`});
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      chunks.push({type: 'del', value: `${a[i]}\n`});
      i++;
    } else {
      chunks.push({type: 'add', value: `${b[j]}\n`});
      j++;
    }
  }
  while (i < m) chunks.push({type: 'del', value: `${a[i++]}\n`});
  while (j < n) chunks.push({type: 'add', value: `${b[j++]}\n`});
  return chunks;
}
