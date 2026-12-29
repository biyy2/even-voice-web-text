import fs from 'node:fs';
import path from 'node:path';

export interface HistoryEntry {
  id: string;
  ts: string;
  url: string;
  profile: string;
  siteLabel?: string;
  prompt: string;
  answer: string;
  pages: string[];
  sources: number | null;
  hidden?: boolean;
}

export function normalizeSiteKey(url?: string | null): string {
  const raw = (url ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

function isValidHistoryEntry(value: unknown): value is HistoryEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<HistoryEntry>;
  return (
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.ts === 'string' &&
    typeof v.profile === 'string' &&
    typeof v.prompt === 'string' &&
    typeof v.answer === 'string' &&
    Array.isArray(v.pages)
  );
}

export class HistoryStore {
  private readonly items: HistoryEntry[] = [];
  private readonly filePath: string | null;

  constructor(
    private readonly maxEntries = 50,
    dataDir?: string,
  ) {
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      this.filePath = path.join(dataDir, 'history.json');
      this.load();
    } else {
      this.filePath = null;
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const raw of parsed) {
        if (!isValidHistoryEntry(raw)) continue;
        const siteLabel = typeof raw.siteLabel === 'string' && raw.siteLabel.trim() ? raw.siteLabel.trim() : undefined;
        this.items.push({
          id: raw.id,
          ts: raw.ts,
          url: typeof raw.url === 'string' ? raw.url : '',
          profile: raw.profile,
          ...(siteLabel ? { siteLabel } : {}),
          prompt: raw.prompt,
          answer: raw.answer,
          pages: raw.pages.filter((p): p is string => typeof p === 'string'),
          sources: typeof raw.sources === 'number' && Number.isFinite(raw.sources) ? raw.sources : null,
          ...(raw.hidden === true ? { hidden: true } : {}),
        });
        if (this.items.length >= this.maxEntries) break;
      }
    } catch {
      // Ignore corrupted history file and start fresh in memory
    }
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      fs.writeFileSync(this.filePath, `${JSON.stringify(this.items, null, 2)}\n`, 'utf8');
    } catch {
      // Ignore write failures so prompt flow stays non-fatal
    }
  }

  add(entry: Omit<HistoryEntry, 'id' | 'ts'>): HistoryEntry {
    const trimmedLabel =
      typeof entry.siteLabel === 'string' && entry.siteLabel.trim() ? entry.siteLabel.trim() : undefined;
    const { siteLabel: _ignored, hidden: rawHidden, ...rest } = entry;
    const full: HistoryEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: new Date().toISOString(),
      ...rest,
      ...(trimmedLabel ? { siteLabel: trimmedLabel } : {}),
      ...(rawHidden === true ? { hidden: true } : {}),
      url: typeof entry.url === 'string' ? entry.url : '',
      pages: [...entry.pages],
    };
    this.items.unshift(full);
    if (this.items.length > this.maxEntries) {
      this.items.length = this.maxEntries;
    }
    this.save();
    return { ...full, pages: [...full.pages] };
  }

  list(limit = 20, siteUrl?: string | null, opts?: { includeHidden?: boolean }): HistoryEntry[] {
    const safeLimit = Math.min(this.maxEntries, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 20)));
    const targetKey = normalizeSiteKey(siteUrl);
    const includeHidden = opts?.includeHidden !== false;
    const scoped = targetKey
      ? this.items.filter((item) => {
          const itemKey = normalizeSiteKey(item.url);
          return itemKey === targetKey || itemKey === '';
        })
      : this.items;
    const filtered = includeHidden ? scoped : scoped.filter((item) => item.hidden !== true);
    return filtered.slice(0, safeLimit).map((item) => ({ ...item, pages: [...item.pages] }));
  }

  setHiddenById(id: string, hidden: boolean): HistoryEntry | null {
    const target = (id ?? '').trim();
    if (!target) return null;
    const item = this.items.find((entry) => entry.id === target);
    if (!item) return null;
    if (hidden) {
      item.hidden = true;
    } else {
      delete item.hidden;
    }
    this.save();
    return { ...item, pages: [...item.pages] };
  }

  deleteById(id: string): boolean {
    const target = (id ?? '').trim();
    if (!target) return false;
    const idx = this.items.findIndex((item) => item.id === target);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    this.save();
    return true;
  }

  clear(siteUrl?: string | null): number {
    const targetKey = normalizeSiteKey(siteUrl);
    const before = this.items.length;
    if (!targetKey) {
      this.items.length = 0;
    } else {
      for (let i = this.items.length - 1; i >= 0; i -= 1) {
        if (normalizeSiteKey(this.items[i]!.url) === targetKey) {
          this.items.splice(i, 1);
        }
      }
    }
    const deleted = before - this.items.length;
    if (deleted > 0) {
      this.save();
    }
    return deleted;
  }
}
