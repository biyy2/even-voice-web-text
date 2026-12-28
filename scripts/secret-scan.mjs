import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.ehpk', '.zip',
  '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.wav', '.ogg', '.pdf',
]);

// Build sensitive literal needles dynamically so this scanner does not trigger itself.
const tsSuffix = ['t', 's', '\\.', 'n', 'e', 't'].join('');
const winUsers = ['C', ':', '\\\\', 'U', 's', 'e', 'r', 's', '\\\\'].join('');
const winUsersSlash = ['C', ':', '/', 'U', 's', 'e', 'r', 's', '/'].join('');
const corpUserId = ['I', '0', '6', '7', '5', '2', '1'].join('');
const corpTenantSuffix = [
  ['s', 'a', 'p', 'd', 'a', 's'].join(''),
  'cloud',
  ['s', 'a', 'p'].join(''),
].join('\\.');
const ghpPrefix = ['g', 'h', 'p', '_'].join('');
const skPrefix = ['s', 'k', '-'].join('');
const personalDomains = [
  ['g', 'm', 'a', 'i', 'l', '\\.', 'c', 'o', 'm'].join(''),
  ['n', 'a', 'v', 'e', 'r', '\\.', 'c', 'o', 'm'].join(''),
  ['k', 'a', 'k', 'a', 'o', '\\.', 'c', 'o', 'm'].join(''),
  ['d', 'a', 'u', 'm', '\\.', 'n', 'e', 't'].join(''),
  ['o', 'u', 't', 'l', 'o', 'o', 'k', '\\.', 'c', 'o', 'm'].join(''),
  ['h', 'o', 't', 'm', 'a', 'i', 'l', '\\.', 'c', 'o', 'm'].join(''),
  ['i', 'c', 'l', 'o', 'u', 'd', '\\.', 'c', 'o', 'm'].join(''),
].join('|');

const PATTERNS = [
  { name: 'tailscale-cgnat-ip', regex: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g },
  { name: 'magicdns-host', regex: new RegExp(`\\b[a-z0-9.-]+\\.${tsSuffix}\\b`, 'gi') },
  { name: 'personal-email', regex: new RegExp(`[A-Za-z0-9._%+-]+@(${personalDomains})\\b`, 'gi') },
  { name: 'win-user-path', regex: new RegExp(`(${winUsers}|${winUsersSlash})[^\\s"'<>]+`, 'gi') },
  { name: 'personal-id', regex: new RegExp(`\\b${corpUserId}\\b`, 'gi') },
  { name: 'specific-corp-tenant', regex: new RegExp(`\\b[a-z0-9-]+\\.${corpTenantSuffix}\\b`, 'gi') },
  { name: 'github-token', regex: new RegExp(`\\b${ghpPrefix}[A-Za-z0-9]{20,}\\b`, 'g') },
  { name: 'openai-like-key', regex: new RegExp(`\\b${skPrefix}[A-Za-z0-9_-]{20,}\\b`, 'g') },
];

const FORBIDDEN_FILENAMES = new Set([
  '.env',
  '.pairing-token',
  'app.local.json',
  'stt-secrets.json',
]);

function listCandidateFiles() {
  const safeGitDir = rootDir.replace(/\\/g, '/');
  try {
    const tracked = execFileSync('git', ['-c', `safe.directory=${safeGitDir}`, 'ls-files'], { cwd: rootDir, encoding: 'utf8' });
    const untracked = execFileSync('git', ['-c', `safe.directory=${safeGitDir}`, 'ls-files', '--others', '--exclude-standard'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    const combined = `${tracked}\n${untracked}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return [...new Set(combined)];
  } catch {
    const out = [];
    const skipDirs = new Set(['node_modules', '.git', 'dist', '.test-dist', '.npm-cache', 'browser-profile', 'browser-profile-chrome', 'data', 'logs']);
    const skipFiles = new Set(['SPEC.md']);
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skipDirs.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (!skipFiles.has(entry.name)) {
          out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
        }
      }
    }
    walk(rootDir);
    return out;
  }
}

const files = listCandidateFiles();
const findings = [];

for (const rel of files) {
  const base = path.basename(rel);
  if (FORBIDDEN_FILENAMES.has(base) || base.endsWith('.ehpk')) {
    findings.push({ file: rel, line: 0, rule: 'forbidden-file', snippet: base });
    continue;
  }
  const ext = path.extname(rel).toLowerCase();
  if (BINARY_EXTS.has(ext)) continue;
  const full = path.join(rootDir, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
  const text = fs.readFileSync(full, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const { name, regex } of PATTERNS) {
      regex.lastIndex = 0;
      const matches = line.match(regex);
      if (matches) {
        for (const m of matches) {
          // Mask token-like matches so secrets are never printed
          const display = name.includes('token') || name.includes('key') ? '[REDACTED]' : m;
          findings.push({ file: rel, line: i + 1, rule: name, snippet: display });
        }
      }
    }
  }
}

if (findings.length > 0) {
  console.error(`[secret-scan] Found ${findings.length} potential leak(s):`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.snippet}`);
  }
  process.exit(1);
}

console.log(`[secret-scan] Clean: scanned ${files.length} file(s), 0 findings.`);
