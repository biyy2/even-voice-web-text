import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import type { BridgeConfig } from './config.js';

export interface PairingTokenResult {
  token: string;
  source: 'env' | 'file' | 'generated';
}

export function loadOrCreatePairingToken(config: Pick<BridgeConfig, 'pairingToken' | 'pairingTokenFile'>): PairingTokenResult {
  if (config.pairingToken) {
    return { token: config.pairingToken, source: 'env' };
  }
  if (fs.existsSync(config.pairingTokenFile)) {
    const existing = fs.readFileSync(config.pairingTokenFile, 'utf8').trim();
    if (existing.length >= 16) {
      return { token: existing, source: 'file' };
    }
  }
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(config.pairingTokenFile), { recursive: true });
  fs.writeFileSync(config.pairingTokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return { token: generated, source: 'generated' };
}

export function verifyBearerToken(expected: string, candidate: string | undefined | null): boolean {
  if (!expected || !candidate) return false;
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function extractBearerFromHeader(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function buildPairingUri(bridgeUrl: string, token: string): string {
  const cleanUrl = bridgeUrl.replace(/\/+$/, '');
  return `evwt://pair?url=${encodeURIComponent(cleanUrl)}&token=${encodeURIComponent(token)}`;
}

export async function printPairingBanner(
  bridgeUrl: string,
  token: string,
  source: PairingTokenResult['source'],
): Promise<void> {
  const uri = buildPairingUri(bridgeUrl, token);
  console.log('');
  console.log('=== even-voice-web-text bridge pairing ===');
  console.log(`Bridge URL : ${bridgeUrl}`);
  console.log(`Token src  : ${source}`);
  console.log(`Pair URI   : ${uri}`);
  console.log(`Token      : ${token}`);
  try {
    const qr = await QRCode.toString(uri, { type: 'terminal', small: true });
    console.log('');
    console.log(qr);
  } catch {
    // QR output is optional if terminal rendering fails
  }
  console.log('==========================================');
  console.log('');
}
