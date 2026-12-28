export interface CleanedAnswer {
  text: string;
  sources: number | null;
}

const UI_NOISE_LINES = new Set([
  'copy',
  'copy code',
  'copied',
  'copied!',
  'regenerate',
  'regenerate response',
  'good response',
  'bad response',
  'share',
  'edit',
  'retry',
  'read aloud',
]);

export function detectAndStripSources(input: string): CleanedAnswer {
  let sources: number | null = null;
  let text = input;

  const patterns: RegExp[] = [
    /(?:^|\n)\s*Internal Sources?\s*[:\-]?\s*(\d+)\s*(?=\n|$)/gi,
    /(?:^|\n)\s*Sources?\s*[:\-]\s*(\d+)\s*(?=\n|$)/gi,
    /\bInternal Sources?\s+(\d+)\b/gi,
  ];

  for (const re of patterns) {
    text = text.replace(re, (_match, numStr: string) => {
      const n = Number.parseInt(numStr, 10);
      if (Number.isFinite(n) && n >= 0) {
        sources = sources === null ? n : Math.max(sources, n);
      }
      return '\n';
    });
  }

  return { text, sources };
}

export function cleanAnswerText(raw: string): CleanedAnswer {
  if (!raw) return { text: '', sources: null };

  const srcResult = detectAndStripSources(raw.replace(/\r\n/g, '\n'));
  let text = srcResult.text;

  // Strip fenced code block markers but keep inner text readable
  text = text.replace(/```[a-zA-Z0-9_+-]*\n?/g, '');
  // Strip inline backticks
  text = text.replace(/`([^`\n]+)`/g, '$1');
  // Strip markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
  // Strip inline numeric citations like [1], [2, 3], 【1】
  text = text.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, '');
  text = text.replace(/【\d+(?:\s*,\s*\d+)*】/g, '');
  // Strip markdown emphasis / strike
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, '$1$2');
  text = text.replace(/\*\*/g, '').replace(/__/g, '');
  // Strip heading hashes
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  // Strip blockquote markers
  text = text.replace(/^\s*>\s?/gm, '');
  // Normalize list bullets
  text = text.replace(/^\s*[*\u2022\u25cf\u25aa]\s+/gm, '- ');
  text = text.replace(/^\s*-\s+/gm, '- ');

  const cleanedLines: string[] = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!trimmed) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
        cleanedLines.push('');
      }
      continue;
    }
    if (UI_NOISE_LINES.has(trimmed.toLowerCase())) {
      continue;
    }
    cleanedLines.push(trimmed);
  }

  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
    cleanedLines.pop();
  }

  return {
    text: cleanedLines.join('\n').trim(),
    sources: srcResult.sources,
  };
}

export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function stringDisplayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += charDisplayWidth(ch);
  }
  return w;
}

export function wrapTextForHud(text: string, maxCols = 42): string[] {
  const out: string[] = [];
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    let line = '';
    let lineWidth = 0;
    const tokens = trimmed.split(/(\s+)/);
    for (const token of tokens) {
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (lineWidth > 0 && lineWidth + 1 <= maxCols) {
          line += ' ';
          lineWidth += 1;
        }
        continue;
      }
      const tokenWidth = stringDisplayWidth(token);
      if (lineWidth > 0 && lineWidth + tokenWidth <= maxCols) {
        line += token;
        lineWidth += tokenWidth;
      } else if (tokenWidth <= maxCols) {
        if (line) out.push(line.trimEnd());
        line = token;
        lineWidth = tokenWidth;
      } else {
        // Hard-break long word / CJK string by display width
        if (line) {
          out.push(line.trimEnd());
          line = '';
          lineWidth = 0;
        }
        for (const ch of token) {
          const cw = charDisplayWidth(ch);
          if (lineWidth > 0 && lineWidth + cw > maxCols) {
            out.push(line.trimEnd());
            line = ch;
            lineWidth = cw;
          } else {
            line += ch;
            lineWidth += cw;
          }
        }
      }
    }
    if (line) out.push(line.trimEnd());
  }
  return out;
}

export interface PaginateOptions {
  maxCols?: number;
  linesPerPage?: number;
  sources?: number | null;
}

export function paginateForHud(text: string, opts: PaginateOptions = {}): string[] {
  const maxCols = opts.maxCols ?? 42;
  const linesPerPage = Math.max(2, opts.linesPerPage ?? 9);
  const bodyLinesPerPage = Math.max(1, linesPerPage - 1);
  const sources = opts.sources ?? null;

  const trimmed = text.trim();
  const lines = trimmed ? wrapTextForHud(trimmed, maxCols) : ['(No reply text)'];
  // Trim leading/trailing blank lines
  while (lines.length > 1 && lines[0] === '') lines.shift();
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();

  const chunks: string[][] = [];
  for (let i = 0; i < lines.length; i += bodyLinesPerPage) {
    const slice = lines.slice(i, i + bodyLinesPerPage);
    chunks.push(slice);
  }
  if (chunks.length === 0) chunks.push(['(No reply text)']);

  const total = chunks.length;
  return chunks.map((chunk, idx) => {
    const footer =
      sources !== null && sources > 0
        ? `${idx + 1}/${total}  Sources: ${sources}`
        : `${idx + 1}/${total}`;
    return `${chunk.join('\n')}\n${footer}`;
  });
}

export function isBlankOrInternalUrl(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return !trimmed || trimmed === 'about:blank' || trimmed.startsWith('about:');
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('URL is empty');
  }
  if (/^(?:about|javascript|data|vbscript|file|blob|chrome|edge):/i.test(trimmed)) {
    const scheme = trimmed.slice(0, trimmed.indexOf(':') + 1).toLowerCase();
    throw new Error(`Unsupported URL protocol: ${scheme}`);
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function normalizeRestorableUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return normalizeUrl(trimmed);
}

export function tryNormalizeRestorableUrl(raw: string): string {
  try {
    return normalizeRestorableUrl(raw);
  } catch {
    return '';
  }
}
