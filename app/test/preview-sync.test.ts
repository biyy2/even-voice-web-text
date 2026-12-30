import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_PREVIEW_POST_COMPLETION_MS,
  DEFAULT_PREVIEW_SYNC_INTERVAL_MS,
  PreviewSyncController,
} from '../src/shared.js';

interface FakeTimer {
  id: number;
  fn: () => void;
  ms: number;
  kind: 'interval' | 'timeout';
  at: number;
  cleared: boolean;
}

function createFakeTimers(start = 1000) {
  let now = start;
  let nextId = 1;
  const timers: FakeTimer[] = [];

  return {
    timers: {
      now: () => now,
      setInterval(fn: () => void, ms: number) {
        const entry: FakeTimer = { id: nextId++, fn, ms, kind: 'interval', at: now + ms, cleared: false };
        timers.push(entry);
        return entry.id;
      },
      clearInterval(handle: unknown) {
        const entry = timers.find((t) => t.id === handle);
        if (entry) entry.cleared = true;
      },
      setTimeout(fn: () => void, ms: number) {
        const entry: FakeTimer = { id: nextId++, fn, ms, kind: 'timeout', at: now + ms, cleared: false };
        timers.push(entry);
        return entry.id;
      },
      clearTimeout(handle: unknown) {
        const entry = timers.find((t) => t.id === handle);
        if (entry) entry.cleared = true;
      },
    },
    activeIntervals: () => timers.filter((t) => t.kind === 'interval' && !t.cleared),
    activeTimeouts: () => timers.filter((t) => t.kind === 'timeout' && !t.cleared),
    fireIntervals: () => {
      for (const t of [...timers]) {
        if (t.kind === 'interval' && !t.cleared) t.fn();
      }
    },
    advanceTime: (ms: number) => {
      now += ms;
      for (const t of [...timers]) {
        if (t.kind === 'timeout' && !t.cleared && t.at <= now) {
          t.cleared = true;
          t.fn();
        }
      }
    },
  };
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe('PreviewSyncController on-demand polling', () => {
  it('uses 700ms interval and 2000ms post-completion tail, with no periodic polling while idle', async () => {
    assert.equal(DEFAULT_PREVIEW_SYNC_INTERVAL_MS, 700);
    assert.equal(DEFAULT_PREVIEW_POST_COMPLETION_MS, 2000);

    const fake = createFakeTimers();
    let fetches = 0;
    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      fetchScreenshot: async () => {
        fetches += 1;
        return { changed: true, etag: `"e${fetches}"`, image: `img-${fetches}` };
      },
      applyImage: () => true,
    });

    // Opening while idle fetches once and starts NO interval timer.
    ctrl.sync(true);
    await flushMicrotasks();
    assert.equal(fetches, 1);
    assert.equal(fake.activeIntervals().length, 0);

    // Manual refresh while idle fetches once and still starts NO interval timer.
    await ctrl.refreshManual();
    assert.equal(fetches, 2);
    assert.equal(fake.activeIntervals().length, 0);

    // Subsequent sync(false) while already visible and idle does not re-fetch or start polling.
    ctrl.sync(false);
    await flushMicrotasks();
    assert.equal(fetches, 2);
    assert.equal(fake.activeIntervals().length, 0);
    ctrl.stop();
  });

  it('polls every 700ms while a question is in flight and for 2s after completion, then stops', async () => {
    const fake = createFakeTimers();
    let fetches = 0;
    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => true,
      fetchScreenshot: async () => {
        fetches += 1;
        return { changed: true, etag: `"e${fetches}"`, image: `img-${fetches}` };
      },
      applyImage: () => true,
    });

    ctrl.sync(true);
    await flushMicrotasks();
    assert.equal(fetches, 1);
    assert.equal(fake.activeIntervals().length, 0);

    ctrl.beginPromptPolling();
    assert.equal(fake.activeIntervals().length, 1);
    assert.equal(fake.activeIntervals()[0]!.ms, 700);

    fake.fireIntervals();
    await flushMicrotasks();
    assert.equal(fetches, 2);

    // Completion fetches right away and keeps polling during the 2s tail window.
    ctrl.completePromptPolling();
    await flushMicrotasks();
    assert.equal(fetches, 3);
    assert.equal(fake.activeIntervals().length, 1);
    assert.equal(fake.activeTimeouts().length, 1);

    fake.advanceTime(1000);
    fake.fireIntervals();
    await flushMicrotasks();
    assert.equal(fetches, 4);
    assert.equal(fake.activeIntervals().length, 1);

    // After 2s tail expires, periodic polling stops automatically.
    fake.advanceTime(1000);
    assert.equal(fake.activeIntervals().length, 0);
    fake.fireIntervals();
    await flushMicrotasks();
    assert.equal(fetches, 4);
    ctrl.stop();
  });

  it('stops all polling when hidden and resumes appropriately when visible again', async () => {
    const fake = createFakeTimers();
    let visible = true;
    let fetches = 0;
    const ctrl = new PreviewSyncController<string>({
      timers: fake.timers,
      isConnected: () => true,
      isVisible: () => visible,
      fetchScreenshot: async () => {
        fetches += 1;
        return { changed: true, etag: `"e${fetches}"`, image: `img-${fetches}` };
      },
      applyImage: () => true,
    });

    // Hidden while idle -> visible again: single fetch, no periodic timer.
    ctrl.sync(true);
    await flushMicrotasks();
    assert.equal(fetches, 1);

    visible = false;
    ctrl.handleVisibilityChange();
    assert.equal(fake.activeIntervals().length, 0);

    visible = true;
    ctrl.handleVisibilityChange();
    await flushMicrotasks();
    assert.equal(fetches, 2);
    assert.equal(fake.activeIntervals().length, 0);

    // Hidden while prompt in flight -> stops polling; visible again -> single fetch + periodic polling resumes.
    ctrl.beginPromptPolling();
    assert.equal(fake.activeIntervals().length, 1);

    visible = false;
    ctrl.handleVisibilityChange();
    assert.equal(fake.activeIntervals().length, 0);
    fake.fireIntervals();
    await flushMicrotasks();
    assert.equal(fetches, 2);

    visible = true;
    ctrl.handleVisibilityChange();
    await flushMicrotasks();
    assert.equal(fetches, 3);
    assert.equal(fake.activeIntervals().length, 1);
    assert.equal(fake.activeIntervals()[0]!.ms, 700);
    ctrl.cancelPromptPolling();
    assert.equal(fake.activeIntervals().length, 0);
    ctrl.stop();
  });
});
