import fs from 'node:fs';
import path from 'node:path';

export interface Bookmark {
  id: string;
  name: string;
  url: string;
  profile?: string;
}

export const DEFAULT_BOOKMARKS: Bookmark[] = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com', profile: 'auto' },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai', profile: 'auto' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com', profile: 'auto' },
  { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai', profile: 'auto' },
];

export class BookmarkStore {
  private readonly filePath: string;
  private items: Bookmark[];

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'bookmarks.json');
    this.items = this.load();
  }

  private load(): Bookmark[] {
    if (!fs.existsSync(this.filePath)) {
      return DEFAULT_BOOKMARKS.map((b) => ({ ...b }));
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (b): b is Bookmark =>
            Boolean(b) && typeof b.id === 'string' && typeof b.name === 'string' && typeof b.url === 'string',
        );
      }
    } catch {
      // fall through to defaults
    }
    return DEFAULT_BOOKMARKS.map((b) => ({ ...b }));
  }

  list(): Bookmark[] {
    return this.items.map((b) => ({ ...b }));
  }

  replace(next: Bookmark[]): Bookmark[] {
    this.items = next
      .filter((b) => b && typeof b.name === 'string' && typeof b.url === 'string')
      .map((b, idx) => ({
        id: (typeof b.id === 'string' && b.id.trim()) || `bm-${idx + 1}`,
        name: b.name.trim(),
        url: b.url.trim(),
        profile: typeof b.profile === 'string' && b.profile.trim() ? b.profile.trim() : 'auto',
      }));
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.items, null, 2)}\n`, 'utf8');
    return this.list();
  }
}
