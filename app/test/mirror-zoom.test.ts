import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canZoomMirrorIn,
  canZoomMirrorOut,
  clampMirrorPan,
  clampMirrorZoomScale,
  DEFAULT_MIRROR_ZOOM_VIEW,
  formatMirrorZoomPercent,
  mapTapToViewportCoords,
  mapZoomedTapToViewportCoords,
  MIRROR_TAP_SLOP_PX,
  MIRROR_ZOOM_MAX,
  MIRROR_ZOOM_MIN,
  MirrorZoomGesture,
  type MirrorZoomLayout,
  stepMirrorZoomScale,
  zoomMirrorViewAt,
} from '../src/shared.js';

const SQUARE: MirrorZoomLayout = { boxWidth: 400, boxHeight: 400, naturalWidth: 400, naturalHeight: 400 };
// 1280x800 in a 400x400 box: content is 400x250 at top=75 (letterboxed top/bottom).
const LETTERBOX: MirrorZoomLayout = { boxWidth: 400, boxHeight: 400, naturalWidth: 1280, naturalHeight: 800 };
// 800x1280 in a 400x400 box: content is 250x400 at left=75 (pillarboxed left/right).
const PILLARBOX: MirrorZoomLayout = { boxWidth: 400, boxHeight: 400, naturalWidth: 800, naturalHeight: 1280 };

function gestureWith(layout: MirrorZoomLayout): MirrorZoomGesture {
  const g = new MirrorZoomGesture();
  g.setLayout(layout);
  return g;
}

describe('mirror zoom scale clamping and stepping', () => {
  it('clamps scale into [1, 4] and treats invalid values as 1x', () => {
    assert.equal(MIRROR_ZOOM_MIN, 1);
    assert.equal(MIRROR_ZOOM_MAX, 4);
    assert.equal(clampMirrorZoomScale(0.25), 1);
    assert.equal(clampMirrorZoomScale(-3), 1);
    assert.equal(clampMirrorZoomScale(2.5), 2.5);
    assert.equal(clampMirrorZoomScale(9), 4);
    assert.equal(clampMirrorZoomScale(Number.NaN), 1);
    assert.equal(clampMirrorZoomScale(Number.POSITIVE_INFINITY), 1);
  });

  it('steps in 0.5x increments, snapping fractional pinch scales to the step grid', () => {
    const upward: number[] = [1];
    let s = 1;
    for (let i = 0; i < 10; i += 1) {
      s = stepMirrorZoomScale(s, 1);
      upward.push(s);
    }
    assert.deepEqual(upward.slice(0, 7), [1, 1.5, 2, 2.5, 3, 3.5, 4]);
    assert.ok(upward.slice(6).every((v) => v === 4), 'zoom in never exceeds max');

    assert.equal(stepMirrorZoomScale(4, -1), 3.5);
    assert.equal(stepMirrorZoomScale(1, -1), 1);
    assert.equal(stepMirrorZoomScale(1.3, 1), 1.5);
    assert.equal(stepMirrorZoomScale(1.3, -1), 1);
    assert.equal(stepMirrorZoomScale(3.9, 1), 4);
    assert.equal(stepMirrorZoomScale(2, 1), 2.5);
    assert.equal(stepMirrorZoomScale(2, -1), 1.5);
  });

  it('reports zoom button availability and percent labels', () => {
    assert.equal(canZoomMirrorOut(1), false);
    assert.equal(canZoomMirrorIn(1), true);
    assert.equal(canZoomMirrorOut(4), true);
    assert.equal(canZoomMirrorIn(4), false);
    assert.equal(canZoomMirrorIn(3.5), true);
    assert.equal(formatMirrorZoomPercent(1), '100%');
    assert.equal(formatMirrorZoomPercent(1.5), '150%');
    assert.equal(formatMirrorZoomPercent(2.345), '235%');
    assert.equal(formatMirrorZoomPercent(7), '400%');
    assert.equal(formatMirrorZoomPercent(0.5), '100%');
  });
});

describe('mirror pan clamping', () => {
  it('keeps zoomed content covering the box (square image)', () => {
    assert.deepEqual(clampMirrorPan({ scale: 2, panX: 100, panY: -1000 }, SQUARE), {
      scale: 2,
      panX: 0,
      panY: -400,
    });
    assert.deepEqual(clampMirrorPan({ scale: 2, panX: -123, panY: -321 }, SQUARE), {
      scale: 2,
      panX: -123,
      panY: -321,
    });
  });

  it('forces pan to zero at 1x', () => {
    assert.deepEqual(clampMirrorPan({ scale: 1, panX: 50, panY: -50 }, SQUARE), DEFAULT_MIRROR_ZOOM_VIEW);
    assert.deepEqual(clampMirrorPan({ scale: 1, panX: 50, panY: -50 }, LETTERBOX), DEFAULT_MIRROR_ZOOM_VIEW);
    assert.deepEqual(clampMirrorPan({ scale: 3, panX: 50, panY: -50 }, null), { scale: 3, panX: 0, panY: 0 });
  });

  it('accounts for letterbox bars and centers content smaller than the box', () => {
    // Scaled content height 500 > 400: panY limited to [-250, -150] so no black bar shows.
    assert.deepEqual(clampMirrorPan({ scale: 2, panX: 0, panY: 0 }, LETTERBOX), { scale: 2, panX: 0, panY: -150 });
    assert.deepEqual(clampMirrorPan({ scale: 2, panX: -999, panY: -999 }, LETTERBOX), {
      scale: 2,
      panX: -400,
      panY: -250,
    });
    // Scaled content height 375 <= 400: vertically centered regardless of requested pan.
    assert.deepEqual(clampMirrorPan({ scale: 1.5, panX: -50, panY: 80 }, LETTERBOX), {
      scale: 1.5,
      panX: -50,
      panY: -100,
    });
    // Pillarbox mirrors the same logic on the X axis.
    assert.deepEqual(clampMirrorPan({ scale: 2, panX: 0, panY: 0 }, PILLARBOX), { scale: 2, panX: -150, panY: 0 });
  });

  it('never lets the image be dragged fully off-screen', () => {
    for (const layout of [SQUARE, LETTERBOX, PILLARBOX]) {
      for (const scale of [1, 1.5, 2, 3, 4]) {
        for (const pan of [-1e6, -500, 0, 500, 1e6]) {
          const v = clampMirrorPan({ scale, panX: pan, panY: -pan }, layout);
          const scaledW = layout.boxWidth * v.scale;
          const scaledH = layout.boxHeight * v.scale;
          assert.ok(v.panX <= 0 && v.panX + scaledW >= layout.boxWidth, `x overlap ${scale}/${pan}`);
          assert.ok(v.panY <= 0 && v.panY + scaledH >= layout.boxHeight, `y overlap ${scale}/${pan}`);
        }
      }
    }
  });

  it('zooms around a focal point keeping it fixed on screen', () => {
    const v = zoomMirrorViewAt({ scale: 1, panX: 0, panY: 0 }, SQUARE, 2, 100, 100);
    assert.deepEqual(v, { scale: 2, panX: -100, panY: -100 });
    // Content point under focal (100,100) remains the same after zoom.
    assert.equal((100 - v.panX) / v.scale, 100);
    const back = zoomMirrorViewAt(v, SQUARE, 1, 100, 100);
    assert.deepEqual(back, DEFAULT_MIRROR_ZOOM_VIEW);
  });
});

describe('MirrorZoomGesture zoom buttons', () => {
  it('zooms in/out around the box center, clamps at the limits, and resets', () => {
    const g = gestureWith(SQUARE);
    assert.equal(g.canZoomOut(), false);
    assert.deepEqual(g.zoomIn(), { scale: 1.5, panX: -100, panY: -100 });
    assert.deepEqual(g.zoomIn(), { scale: 2, panX: -200, panY: -200 });
    for (let i = 0; i < 10; i += 1) g.zoomIn();
    assert.equal(g.getView().scale, 4);
    assert.equal(g.canZoomIn(), false);
    assert.equal(g.canZoomOut(), true);
    assert.deepEqual(g.getView(), { scale: 4, panX: -600, panY: -600 });
    assert.equal(g.zoomOut().scale, 3.5);
    for (let i = 0; i < 10; i += 1) g.zoomOut();
    assert.deepEqual(g.getView(), DEFAULT_MIRROR_ZOOM_VIEW);
    g.zoomIn();
    g.zoomIn();
    assert.deepEqual(g.reset(), DEFAULT_MIRROR_ZOOM_VIEW);
    assert.equal(g.canZoomOut(), false);
  });

  it('keeps zoom/pan when the same frame layout is re-applied and re-clamps on new dimensions', () => {
    const g = gestureWith(SQUARE);
    g.zoomTo(2, 0, 0);
    assert.deepEqual(g.getView(), { scale: 2, panX: 0, panY: 0 });
    // Periodic frame update with identical dimensions.
    assert.deepEqual(g.setLayout({ ...SQUARE }), { scale: 2, panX: 0, panY: 0 });
    // Screenshot aspect changed: scale kept, pan re-clamped to the new content rect.
    assert.deepEqual(g.setLayout(LETTERBOX), { scale: 2, panX: 0, panY: -150 });
  });

  it('supports wheel zoom for desktop testing', () => {
    const g = gestureWith(SQUARE);
    const zoomed = g.wheel(-200, 200, 200);
    assert.ok(zoomed.scale > 1 && zoomed.scale < MIRROR_ZOOM_MAX);
    assert.deepEqual(g.wheel(5000, 200, 200), DEFAULT_MIRROR_ZOOM_VIEW);
    assert.deepEqual(g.wheel(0, 200, 200), DEFAULT_MIRROR_ZOOM_VIEW);
    for (let i = 0; i < 50; i += 1) g.wheel(-300, 200, 200);
    assert.equal(g.getView().scale, MIRROR_ZOOM_MAX);
  });
});

describe('mapZoomedTapToViewportCoords', () => {
  const base = {
    rectLeft: 10,
    rectTop: 20,
    rectWidth: 400,
    rectHeight: 400,
    naturalWidth: 1280,
    naturalHeight: 800,
  };

  it('matches the unzoomed mapping at 1x', () => {
    for (const [cx, cy] of [
      [210, 220],
      [10, 95],
      [409, 344],
      [123, 200],
    ] as const) {
      assert.deepEqual(
        mapZoomedTapToViewportCoords({ ...base, clientX: cx, clientY: cy, view: DEFAULT_MIRROR_ZOOM_VIEW }),
        mapTapToViewportCoords({ ...base, clientX: cx, clientY: cy }),
      );
    }
    // Tap on the top letterbox bar is ignored.
    assert.equal(mapZoomedTapToViewportCoords({ ...base, clientX: 210, clientY: 30, view: DEFAULT_MIRROR_ZOOM_VIEW }), null);
  });

  it('maps through zoom + pan + letterbox to exact remote CSS pixels', () => {
    const view = { scale: 2, panX: -200, panY: -200 };
    assert.deepEqual(clampMirrorPan(view, LETTERBOX), view);
    assert.deepEqual(mapZoomedTapToViewportCoords({ ...base, clientX: 210, clientY: 220, view }), {
      x: 640,
      y: 400,
      markerX: 200,
      markerY: 200,
    });
    // local (100,300) -> untransformed (150,250) -> content (150/400, 175/250) -> (480, 560)
    assert.deepEqual(mapZoomedTapToViewportCoords({ ...base, clientX: 110, clientY: 320, view }), {
      x: 480,
      y: 560,
      markerX: 100,
      markerY: 300,
    });
    // Top-left corner of the box at max pan shows the content origin.
    assert.deepEqual(
      mapZoomedTapToViewportCoords({ ...base, clientX: 10, clientY: 20, view: { scale: 2, panX: 0, panY: -150 } }),
      { x: 0, y: 0, markerX: 0, markerY: 0 },
    );
  });

  it('returns null for taps on letterbox bars still visible while zoomed', () => {
    const view = clampMirrorPan({ scale: 1.5, panX: 0, panY: 0 }, LETTERBOX);
    assert.deepEqual(view, { scale: 1.5, panX: 0, panY: -100 });
    // local y=5 -> untransformed (5+100)/1.5 = 70 < 75 (top bar)
    assert.equal(mapZoomedTapToViewportCoords({ ...base, clientX: 50, clientY: 25, view }), null);
    assert.notEqual(mapZoomedTapToViewportCoords({ ...base, clientX: 50, clientY: 220, view }), null);
  });

  it('round-trips content points through any zoom/pan for pillarboxed frames', () => {
    const pill = { ...base, naturalWidth: 800, naturalHeight: 1280 };
    for (const scale of [1, 1.5, 2.25, 4]) {
      const view = clampMirrorPan({ scale, panX: -97 * scale, panY: -61 * scale }, PILLARBOX);
      for (const [vx, vy] of [
        [100, 100],
        [400, 640],
        [700, 1200],
      ] as const) {
        // Content box: 250x400 at left=75. Screen = rect + pan + scale * untransformed.
        const ux = 75 + (vx / 800) * 250;
        const uy = (vy / 1280) * 400;
        const sx = base.rectLeft + view.panX + scale * ux;
        const sy = base.rectTop + view.panY + scale * uy;
        const mapped = mapZoomedTapToViewportCoords({ ...pill, clientX: sx, clientY: sy, view });
        if (sx < base.rectLeft || sx > base.rectLeft + 400 || sy < base.rectTop || sy > base.rectTop + 400) continue;
        assert.ok(mapped, `mapped ${scale}/${vx},${vy}`);
        assert.equal(mapped.x, vx);
        assert.equal(mapped.y, vy);
        assert.ok(Math.abs(mapped.markerX - (sx - base.rectLeft)) < 1e-9);
        assert.ok(Math.abs(mapped.markerY - (sy - base.rectTop)) < 1e-9);
      }
    }
  });
});

describe('MirrorZoomGesture tap vs pan/pinch suppression', () => {
  it('reports a tap for a stationary single pointer and for jitter under the slop', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 100, 100);
    assert.deepEqual(g.pointerUp(1, 100, 100), { kind: 'tap', x: 100, y: 100 });

    g.pointerDown(2, 100, 100);
    assert.deepEqual(g.pointerMove(2, 104, 103), { kind: 'none' });
    assert.deepEqual(g.pointerUp(2, 104, 103), { kind: 'tap', x: 104, y: 103 });
    assert.equal(g.isGestureActive(), false);
    assert.ok(MIRROR_TAP_SLOP_PX >= 8 && MIRROR_TAP_SLOP_PX <= 10);
  });

  it('suppresses the click for drags beyond the slop, even at 1x where nothing pans', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 100, 100);
    assert.deepEqual(g.pointerMove(1, 112, 100), { kind: 'none' });
    assert.deepEqual(g.pointerMove(1, 150, 140), { kind: 'none' });
    assert.deepEqual(g.pointerUp(1, 150, 140), { kind: 'none' });
    assert.deepEqual(g.getView(), DEFAULT_MIRROR_ZOOM_VIEW);

    // Moved away and back to the start point still counts as a drag.
    g.pointerDown(2, 100, 100);
    g.pointerMove(2, 120, 100);
    g.pointerMove(2, 100, 100);
    assert.deepEqual(g.pointerUp(2, 100, 100), { kind: 'none' });

    // Release far away without an intermediate move event is not a tap.
    g.pointerDown(3, 100, 100);
    assert.deepEqual(g.pointerUp(3, 100, 130), { kind: 'none' });
  });

  it('pans with one finger when zoomed, without a jump at the slop threshold, clamped to bounds', () => {
    const g = gestureWith(SQUARE);
    g.zoomTo(2);
    assert.deepEqual(g.getView(), { scale: 2, panX: -200, panY: -200 });
    g.pointerDown(1, 200, 200);
    assert.deepEqual(g.pointerMove(1, 210, 200), { kind: 'none' });
    assert.deepEqual(g.pointerMove(1, 260, 180), { kind: 'view', view: { scale: 2, panX: -150, panY: -220 } });
    assert.deepEqual(g.pointerMove(1, 2000, -2000), { kind: 'view', view: { scale: 2, panX: 0, panY: -400 } });
    assert.deepEqual(g.pointerUp(1, 2000, -2000), { kind: 'none' });
    assert.deepEqual(g.getView(), { scale: 2, panX: 0, panY: -400 });
  });

  it('pinch zooms around the finger midpoint and never yields a tap', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 100, 200);
    g.pointerDown(2, 300, 200);
    const res = g.pointerMove(2, 500, 200);
    assert.deepEqual(res, { kind: 'view', view: { scale: 2, panX: -100, panY: -200 } });
    assert.deepEqual(g.pointerUp(2, 500, 200), { kind: 'none' });
    // The remaining finger lifting without moving must not click.
    assert.deepEqual(g.pointerUp(1, 100, 200), { kind: 'none' });
    assert.equal(g.getView().scale, 2);
  });

  it('suppresses the click when a second finger touches down and lifts without movement', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 100, 100);
    g.pointerDown(2, 150, 150);
    assert.deepEqual(g.pointerUp(1, 100, 100), { kind: 'none' });
    assert.deepEqual(g.pointerUp(2, 150, 150), { kind: 'none' });
    // The next independent tap works again.
    g.pointerDown(3, 50, 50);
    assert.deepEqual(g.pointerUp(3, 50, 50), { kind: 'tap', x: 50, y: 50 });
  });

  it('clamps pinch scale to [1, 4] and lets the remaining finger keep panning', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 190, 200);
    g.pointerDown(2, 210, 200);
    const big = g.pointerMove(2, 2000, 200);
    assert.equal(big.kind, 'view');
    assert.equal(g.getView().scale, 4);
    const small = g.pointerMove(2, 191, 200);
    assert.equal(small.kind, 'view');
    assert.deepEqual(g.getView(), DEFAULT_MIRROR_ZOOM_VIEW);
    g.pointerMove(2, 400, 200);
    const zoomed = g.getView();
    assert.ok(zoomed.scale > 1);
    g.pointerUp(1, 190, 200);
    const pan = g.pointerMove(2, 380, 190);
    assert.equal(pan.kind, 'view');
    if (pan.kind === 'view') {
      assert.equal(pan.view.scale, zoomed.scale);
    }
    assert.deepEqual(g.pointerUp(2, 380, 190), { kind: 'none' });
  });

  it('handles pointer cancellation without clicking', () => {
    const g = gestureWith(SQUARE);
    g.pointerDown(1, 100, 100);
    assert.deepEqual(g.pointerCancel(1), { kind: 'none' });
    assert.deepEqual(g.pointerUp(1, 100, 100), { kind: 'none' });
    assert.equal(g.isGestureActive(), false);

    // Cancel one finger of a pinch; the other lifting is still not a tap.
    g.pointerDown(2, 100, 100);
    g.pointerDown(3, 200, 200);
    g.pointerCancel(3);
    assert.deepEqual(g.pointerUp(2, 100, 100), { kind: 'none' });

    // Unknown pointers are ignored.
    assert.deepEqual(g.pointerMove(99, 1, 1), { kind: 'none' });
    assert.deepEqual(g.pointerUp(99, 1, 1), { kind: 'none' });
    assert.deepEqual(g.pointerCancel(99), { kind: 'none' });

    g.pointerDown(4, 10, 10);
    assert.deepEqual(g.pointerUp(4, 10, 10), { kind: 'tap', x: 10, y: 10 });
  });

  it('reset during an active gesture drops in-flight pointers so no click fires afterwards', () => {
    const g = gestureWith(SQUARE);
    g.zoomTo(3);
    g.pointerDown(1, 100, 100);
    assert.deepEqual(g.reset(), DEFAULT_MIRROR_ZOOM_VIEW);
    assert.equal(g.isGestureActive(), false);
    assert.deepEqual(g.pointerUp(1, 100, 100), { kind: 'none' });
  });

  it('maps a tap reported after zooming to the right remote coordinate', () => {
    const g = gestureWith(LETTERBOX);
    g.zoomTo(2, 200, 200);
    const view = g.getView();
    assert.deepEqual(view, { scale: 2, panX: -200, panY: -200 });
    g.pointerDown(1, 200, 200);
    const tap = g.pointerUp(1, 200, 200);
    assert.equal(tap.kind, 'tap');
    if (tap.kind !== 'tap') return;
    const mapped = mapZoomedTapToViewportCoords({
      clientX: tap.x,
      clientY: tap.y,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 400,
      rectHeight: 400,
      naturalWidth: 1280,
      naturalHeight: 800,
      view,
    });
    assert.deepEqual(mapped, { x: 640, y: 400, markerX: 200, markerY: 200 });
  });
});
