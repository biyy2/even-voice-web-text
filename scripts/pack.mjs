import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const appDir = path.join(rootDir, 'app');
const envPath = path.join(rootDir, '.env');
const baseManifestPath = path.join(appDir, 'app.json');
const localManifestPath = path.join(appDir, 'app.local.json');
const outputPath = path.join(rootDir, 'even-voice-web-text.ehpk');

function parseDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function normalizeOrigin(value) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported origin protocol: ${parsed.protocol}`);
    }
    return parsed.origin;
  } catch (err) {
    throw new Error(`Invalid origin in BRIDGE_ORIGINS: "${trimmed}" (${err.message})`);
  }
}

function runCommand(cmd, args, cwd) {
  const isWin = process.platform === 'win32';
  const result = isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', [cmd, ...args].join(' ')], { cwd, stdio: 'inherit' })
    : spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const envVars = parseDotEnv(envPath);
const rawOrigins = process.env.BRIDGE_ORIGINS ?? envVars.BRIDGE_ORIGINS ?? '';
const extraOrigins = rawOrigins
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(normalizeOrigin)
  .filter(Boolean);

let manifestFile = 'app.json';
if (extraOrigins.length > 0) {
  const manifest = JSON.parse(fs.readFileSync(baseManifestPath, 'utf8'));
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const netPerm = permissions.find((p) => p && p.name === 'network');
  if (netPerm) {
    const existing = Array.isArray(netPerm.whitelist) ? netPerm.whitelist : [];
    netPerm.whitelist = [...new Set([...existing, ...extraOrigins])];
  } else {
    permissions.push({
      name: 'network',
      desc: "Connects to the user's own PC bridge over the local network or Tailscale.",
      whitelist: [...new Set(extraOrigins)],
    });
    manifest.permissions = permissions;
  }
  fs.writeFileSync(localManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  manifestFile = 'app.local.json';
  console.log(`[pack] Generated app/app.local.json with ${extraOrigins.length} origin(s)`);
} else if (fs.existsSync(localManifestPath)) {
  manifestFile = 'app.local.json';
  console.log('[pack] Using existing app/app.local.json');
} else {
  console.log('[pack] Using app/app.json (empty network whitelist)');
}

console.log('[pack] Building app...');
runCommand('npm', ['run', 'build'], appDir);

if (fs.existsSync(outputPath)) {
  fs.unlinkSync(outputPath);
}

console.log(`[pack] Packing ${manifestFile} -> ${outputPath}`);
runCommand('npx', ['evenhub', 'pack', manifestFile, 'dist', '-o', '../even-voice-web-text.ehpk', '--sdk-ver', '0.0.16'], appDir);

if (!fs.existsSync(outputPath)) {
  console.error('[pack] Error: output .ehpk was not created');
  process.exit(1);
}
const stats = fs.statSync(outputPath);
console.log(`[pack] Done: ${outputPath} (${stats.size} bytes)`);
