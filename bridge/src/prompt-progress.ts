import type { BridgePhase } from './browser.js';
import { cleanAnswerText } from './text.js';

export const MAX_STREAMING_PARTIAL_CHARS = 8000;

export interface PromptProgressSnapshot {
  active: boolean;
  requestId: number;
  seq: number;
  text: string;
  done: boolean;
  phase: BridgePhase;
  sessionId: string | null;
}

export function capPartialTail(text: string, maxChars = MAX_STREAMING_PARTIAL_CHARS): string {
  const limit = Math.max(1, Math.trunc(maxChars));
  if (text.length <= limit) return text;
  const sliced = text.slice(text.length - limit);
  if (sliced.length > 0) {
    const first = sliced.charCodeAt(0);
    // Drop a lone low surrogate at the cut boundary so surrogate pairs are never split.
    if (first >= 0xdc00 && first <= 0xdfff) {
      return sliced.slice(1);
    }
  }
  return sliced;
}

function cloneSnapshot(snap: PromptProgressSnapshot): PromptProgressSnapshot {
  return { ...snap };
}

function normalizeSessionKey(sessionId?: string | null): string | null {
  const trimmed = (sessionId ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class PromptProgressTracker {
  private nextRequestId = 0;
  private latest: PromptProgressSnapshot | null = null;
  private readonly bySession = new Map<string, PromptProgressSnapshot>();

  begin(sessionId?: string | null, initialPhase: BridgePhase = 'sending'): number {
    const requestId = ++this.nextRequestId;
    const normalizedSessionId = normalizeSessionKey(sessionId);
    const snap: PromptProgressSnapshot = {
      active: true,
      requestId,
      seq: 0,
      text: '',
      done: false,
      phase: initialPhase,
      sessionId: normalizedSessionId,
    };
    this.latest = snap;
    if (normalizedSessionId) {
      this.bySession.set(normalizedSessionId, snap);
    }
    return requestId;
  }

  private findActive(requestId: number): PromptProgressSnapshot | null {
    if (this.latest && this.latest.requestId === requestId) {
      return this.latest.done ? null : this.latest;
    }
    for (const snap of this.bySession.values()) {
      if (snap.requestId === requestId) {
        return snap.done ? null : snap;
      }
    }
    return null;
  }

  setSessionId(requestId: number, sessionId?: string | null): void {
    const snap = this.findActive(requestId);
    if (!snap) return;
    const normalized = normalizeSessionKey(sessionId);
    if (snap.sessionId === normalized) return;
    if (snap.sessionId && this.bySession.get(snap.sessionId) === snap) {
      this.bySession.delete(snap.sessionId);
    }
    snap.sessionId = normalized;
    if (normalized) {
      this.bySession.set(normalized, snap);
    }
  }

  setPhase(requestId: number, phase: BridgePhase): void {
    const snap = this.findActive(requestId);
    if (!snap) return;
    snap.phase = phase;
  }

  updatePartial(requestId: number, rawText: string): boolean {
    const snap = this.findActive(requestId);
    if (!snap) return false;
    const cleaned = cleanAnswerText(rawText).text;
    if (!cleaned) return false;
    const capped = capPartialTail(cleaned, MAX_STREAMING_PARTIAL_CHARS);
    if (capped === snap.text) return false;
    snap.text = capped;
    snap.seq += 1;
    snap.phase = 'streaming';
    return true;
  }

  updateProgress(requestId: number, rawText: string): boolean {
    const snap = this.findActive(requestId);
    if (!snap || snap.phase === 'streaming') return false;
    const cleaned = cleanAnswerText(rawText).text;
    if (!cleaned) return false;
    const capped = capPartialTail(cleaned, MAX_STREAMING_PARTIAL_CHARS);
    if (capped === snap.text) return false;
    snap.text = capped;
    snap.seq += 1;
    if (snap.phase === 'sending') {
      snap.phase = 'waiting';
    }
    return true;
  }

  finish(
    requestId: number,
    opts: { phase: BridgePhase; finalText?: string; clearText?: boolean },
  ): void {
    const snap = this.findActive(requestId);
    if (!snap) return;
    snap.active = false;
    snap.done = true;
    snap.phase = opts.phase;
    if (opts.clearText) {
      snap.text = '';
    } else if (typeof opts.finalText === 'string') {
      snap.text = capPartialTail(opts.finalText, MAX_STREAMING_PARTIAL_CHARS);
    }
  }

  getSnapshot(sessionId?: string | null, fallbackPhase: BridgePhase = 'idle'): PromptProgressSnapshot {
    const normalized = normalizeSessionKey(sessionId);
    if (normalized) {
      const existing = this.bySession.get(normalized);
      if (existing) {
        return cloneSnapshot(existing);
      }
      return {
        active: false,
        requestId: 0,
        seq: 0,
        text: '',
        done: true,
        phase: 'idle',
        sessionId: normalized,
      };
    }
    if (this.latest) {
      return cloneSnapshot(this.latest);
    }
    return {
      active: false,
      requestId: 0,
      seq: 0,
      text: '',
      done: true,
      phase: fallbackPhase,
      sessionId: null,
    };
  }
}
