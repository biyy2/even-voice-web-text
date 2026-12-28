import jsQR from 'jsqr';
import { t } from './i18n/index.js';

interface BarcodeDetectorLike {
  detect(source: HTMLImageElement | HTMLCanvasElement | ImageBitmap): Promise<Array<{ rawValue?: string }>>;
}

declare const BarcodeDetector: (new (opts?: { formats?: string[] }) => BarcodeDetectorLike) | undefined;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(t('error.qrLoadFailed')));
    img.src = src;
  });
}

export async function decodeQrFromDataUrl(dataUrl: string): Promise<string | null> {
  const img = await loadImage(dataUrl);

  if (typeof BarcodeDetector !== 'undefined') {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const results = await detector.detect(img);
      const raw = results.find((r) => r.rawValue)?.rawValue;
      if (raw) return raw;
    } catch {
      // Fallback to jsQR
    }
  }

  const maxDim = 1024;
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
  const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  return decoded?.data ?? null;
}

export function assetToDataUrl(base64: string, mimeType = 'image/png'): string {
  if (base64.startsWith('data:')) return base64;
  return `data:${mimeType || 'image/png'};base64,${base64}`;
}
