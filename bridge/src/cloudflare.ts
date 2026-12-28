export const CLOUDFLARE_CHALLENGE_URL_SUBSTRINGS = [
  'challenges.cloudflare.com',
  '/cdn-cgi/challenge-platform',
] as const;

const CLOUDFLARE_CHALLENGE_TITLE_PATTERNS: readonly RegExp[] = [
  /^just a moment(?:\.{1,3}|…)?$/i,
  /^잠시만\s*기다리십시오(?:\.{1,3}|…)?$/i,
];

export function isCloudflareChallengeTitle(title?: string | null): boolean {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  if (!trimmed) return false;
  return CLOUDFLARE_CHALLENGE_TITLE_PATTERNS.some((re) => re.test(trimmed));
}

export function isCloudflareChallengeUrl(url?: string | null): boolean {
  if (typeof url !== 'string') return false;
  const lower = url.trim().toLowerCase();
  if (!lower) return false;
  return CLOUDFLARE_CHALLENGE_URL_SUBSTRINGS.some((needle) => lower.includes(needle));
}

export interface CloudflareChallengePageInfo {
  title?: string | null;
  pageUrl?: string | null;
  frameUrls?: ReadonlyArray<string | null | undefined>;
}

export function isCloudflareChallengePage(input: CloudflareChallengePageInfo): boolean {
  if (isCloudflareChallengeUrl(input.pageUrl)) {
    return true;
  }
  if (Array.isArray(input.frameUrls)) {
    for (const frameUrl of input.frameUrls) {
      if (isCloudflareChallengeUrl(frameUrl)) {
        return true;
      }
    }
  }
  return isCloudflareChallengeTitle(input.title);
}

export interface AuthScannableFrame {
  url(): string;
  evaluate<R, Arg>(fn: (arg: Arg) => R, arg: Arg): Promise<R>;
}

export interface AuthScannablePage {
  isClosed(): boolean;
  url(): string;
  title(): Promise<string>;
  frames(): AuthScannableFrame[];
}

/**
 * Checks URL and frame URLs first so Cloudflare challenge iframes are detected
 * with zero CDP script evaluation. Only calls page.title() if URLs did not match.
 */
export async function isPageOnCloudflareChallenge(page: AuthScannablePage): Promise<boolean> {
  if (page.isClosed()) return false;
  let pageUrl = '';
  let frameUrls: string[] = [];
  try {
    pageUrl = page.url();
  } catch {
    pageUrl = '';
  }
  try {
    frameUrls = page.frames().map((f) => {
      try {
        return f.url();
      } catch {
        return '';
      }
    });
  } catch {
    frameUrls = [];
  }
  if (isCloudflareChallengePage({ pageUrl, frameUrls })) {
    return true;
  }
  let title = '';
  try {
    title = await page.title();
  } catch {
    title = '';
  }
  return isCloudflareChallengePage({ title, pageUrl, frameUrls });
}
