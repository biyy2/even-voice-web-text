export const DEFAULT_PROGRESS_PATTERN_SOURCES: readonly string[] = [];

function compileProgressRegexes(patterns: readonly string[]): RegExp[] {
  const regexes: RegExp[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue;
    try {
      regexes.push(new RegExp(pattern, 'i'));
    } catch {
      // Ignore invalid custom regexes safely
    }
  }
  return regexes;
}

export function isProgressStatusText(text: string, extraPatterns: readonly string[] = []): boolean {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 2) return false;
  const maxLen = lines.length === 1 ? 80 : 60;
  const regexes = compileProgressRegexes([...DEFAULT_PROGRESS_PATTERN_SOURCES, ...extraPatterns]);
  return lines.every((line) => line.length <= maxLen && regexes.some((re) => re.test(line)));
}
