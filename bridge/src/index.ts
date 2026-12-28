import { printPairingBanner } from './auth-token.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createBridgeServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger();
  const handle = await createBridgeServer(config, logger);

  const effectiveUrl = process.env.PUBLIC_BRIDGE_URL?.trim()
    ? config.publicBridgeUrl
    : config.publicBridgeUrl.replace(/:\d+$/, `:${handle.port}`);

  const initialSettings = handle.settings.get();
  logger.info('Bridge server listening', {
    host: config.host,
    port: handle.port,
    browserMode: config.browserMode,
    whisper: handle.stt.available ? handle.stt.name : 'unavailable',
    keepSiteConnected: initialSettings.keepSiteConnected,
    hasLastUrl: Boolean(initialSettings.lastUrl),
  });

  if (!config.suppressPairingBanner) {
    await printPairingBanner(effectiveUrl, handle.token, handle.tokenSource);
  }

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down bridge', { signal });
    await handle.close();
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal bridge startup error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
