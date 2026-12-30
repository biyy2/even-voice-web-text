import { printPairingBanner } from './auth-token.js';
import { loadConfig } from './config.js';
import { BridgeFileLogSink, createLogger, installConsoleLogMirror } from './logger.js';
import { createBridgeServer } from './server.js';

let activeFileLogSink: BridgeFileLogSink | null = null;

async function main(): Promise<void> {
  const config = loadConfig();
  const fileLogSink = config.bridgeLogFileEnabled ? new BridgeFileLogSink(config.bridgeLogDir) : null;
  activeFileLogSink = fileLogSink;
  let consoleMirror: ReturnType<typeof installConsoleLogMirror> | null = null;
  if (fileLogSink) {
    fileLogSink.startDailyCleanup();
    consoleMirror = installConsoleLogMirror(fileLogSink);
  }
  const origLog = consoleMirror ? consoleMirror.origLog : (line: string) => console.log(line);
  const logger = createLogger((line) => {
    origLog(line);
    fileLogSink?.writeLine(line);
  });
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
    logFileEnabled: Boolean(fileLogSink),
    logDir: fileLogSink ? config.bridgeLogDir : null,
  });

  if (!config.suppressPairingBanner) {
    fileLogSink?.setPaused(true);
    try {
      await printPairingBanner(effectiveUrl, handle.token, handle.tokenSource);
    } finally {
      fileLogSink?.setPaused(false);
    }
  }

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down bridge', { signal });
    await handle.close();
    consoleMirror?.restore();
    fileLogSink?.close();
    activeFileLogSink = null;
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal bridge startup error:', err instanceof Error ? err.message : String(err));
  activeFileLogSink?.close();
  activeFileLogSink = null;
  process.exit(1);
});
