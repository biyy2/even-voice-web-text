import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CATALOGS, SUPPORTED_LOCALES, type TranslationKey } from '../src/i18n/index.js';
import {
  beginMirrorPickRequest,
  beginMirrorPickSave,
  buildCustomProfileSavePayload,
  cancelMirrorPicker,
  createInitialMirrorPickerState,
  DEFAULT_MIRROR_ZOOM_VIEW,
  dispatchMirrorTap,
  isMirrorPickerActive,
  mapZoomedTapToViewportCoords,
  resolveMirrorPickFailure,
  resolveMirrorPickSaveFailure,
  resolveMirrorPickSaveSuccess,
  resolveMirrorPickSuccess,
  retryMirrorPick,
  shouldMirrorTapPick,
  startMirrorPicker,
  toggleMirrorPicker,
  truncatePickPreview,
  type PickedElementResult,
} from '../src/shared.js';

const SAMPLE_RESPONSE_PICK: PickedElementResult = {
  ok: true,
  target: 'response',
  selector: 'main article.answer-body',
  previewText: 'Hello   world\nfrom\tthe answer area',
  host: 'example.com',
  url: 'https://example.com/chat/123',
  matchCount: 1,
  frame: null,
  inShadowDom: false,
  tagName: 'div',
  sessionId: 'sess-1',
};

const SAMPLE_INPUT_PICK: PickedElementResult = {
  ok: true,
  target: 'input',
  selector: 'textarea[data-testid="prompt"]',
  previewText: '',
  host: 'example.com',
  url: 'https://example.com/chat/123',
  matchCount: 1,
  frame: 'iframe#assistant',
  tagName: 'textarea',
};

const PICKER_KEYS: TranslationKey[] = [
  'picker.pickAnswer',
  'picker.pickInput',
  'picker.bannerAnswer',
  'picker.bannerInput',
  'picker.picking',
  'picker.previewLabel',
  'picker.selectorLabel',
  'picker.matchCount',
  'picker.save',
  'picker.saving',
  'picker.retry',
  'picker.savedToast',
  'picker.targetAnswer',
  'picker.targetInput',
  'picker.pickFailed',
  'picker.saveFailed',
  'picker.emptyPreview',
];

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{([A-Za-z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe('mirror picker state machine', () => {
  it('transitions idle -> picking -> loading -> confirm -> saving -> idle', () => {
    let state = createInitialMirrorPickerState();
    assert.equal(state.phase, 'idle');
    assert.equal(isMirrorPickerActive(state), false);
    assert.equal(shouldMirrorTapPick(state), false);

    state = startMirrorPicker(state, 'response');
    assert.equal(state.phase, 'picking');
    assert.equal(state.target, 'response');
    assert.equal(isMirrorPickerActive(state), true);
    assert.equal(shouldMirrorTapPick(state), true);

    state = beginMirrorPickRequest(state);
    assert.equal(state.phase, 'loading');
    assert.equal(state.error, null);
    assert.equal(isMirrorPickerActive(state), true);
    assert.equal(shouldMirrorTapPick(state), false);

    state = resolveMirrorPickSuccess(state, SAMPLE_RESPONSE_PICK);
    assert.equal(state.phase, 'confirm');
    assert.deepEqual(state.result, SAMPLE_RESPONSE_PICK);
    assert.equal(state.error, null);
    assert.equal(shouldMirrorTapPick(state), true);

    state = beginMirrorPickSave(state);
    assert.equal(state.phase, 'saving');
    assert.equal(state.error, null);
    assert.equal(shouldMirrorTapPick(state), false);

    state = resolveMirrorPickSaveSuccess();
    assert.deepEqual(state, createInitialMirrorPickerState());
  });

  it('toggles off on same target and switches cleanly to another target', () => {
    const idle = createInitialMirrorPickerState();
    const pickingAnswer = toggleMirrorPicker(idle, 'response');
    assert.equal(pickingAnswer.phase, 'picking');
    assert.equal(pickingAnswer.target, 'response');

    const backToIdle = toggleMirrorPicker(pickingAnswer, 'response');
    assert.equal(backToIdle.phase, 'idle');

    const pickingInput = toggleMirrorPicker(pickingAnswer, 'input');
    assert.equal(pickingInput.phase, 'picking');
    assert.equal(pickingInput.target, 'input');
    assert.equal(pickingInput.result, null);
    assert.equal(pickingInput.error, null);

    const confirmed = resolveMirrorPickSuccess(pickingInput, SAMPLE_INPUT_PICK);
    assert.equal(toggleMirrorPicker(confirmed, 'input').phase, 'idle');
    const switched = toggleMirrorPicker(confirmed, 'response');
    assert.equal(switched.phase, 'picking');
    assert.equal(switched.target, 'response');
    assert.equal(switched.result, null);
  });

  it('handles pick failure, retry, cancel, and save failure without losing state', () => {
    let state = startMirrorPicker(createInitialMirrorPickerState(), 'input');
    state = beginMirrorPickRequest(state);
    state = resolveMirrorPickFailure(state, 'Element not found');
    assert.equal(state.phase, 'picking');
    assert.equal(state.target, 'input');
    assert.equal(state.result, null);
    assert.equal(state.error, 'Element not found');

    state = retryMirrorPick(state);
    assert.equal(state.phase, 'picking');
    assert.equal(state.target, 'input');
    assert.equal(state.result, null);
    assert.equal(state.error, null);

    // beginMirrorPickSave is a no-op when there is no result
    assert.equal(beginMirrorPickSave(state), state);

    state = resolveMirrorPickSuccess(state, SAMPLE_INPUT_PICK);
    state = beginMirrorPickSave(state);
    state = resolveMirrorPickSaveFailure(state, 'Disk full');
    assert.equal(state.phase, 'confirm');
    assert.equal(state.target, 'input');
    assert.deepEqual(state.result, SAMPLE_INPUT_PICK);
    assert.equal(state.error, 'Disk full');

    state = cancelMirrorPicker();
    assert.deepEqual(state, createInitialMirrorPickerState());
  });
});

describe('coordinate mapping and dispatchMirrorTap', () => {
  const baseBox = {
    rectLeft: 10,
    rectTop: 20,
    rectWidth: 400,
    rectHeight: 400,
    naturalWidth: 1280,
    naturalHeight: 800,
  };

  it('routes idle taps to onRemoteClick, picking/confirm taps to onPickElement, and ignores loading/saving', () => {
    const view = { scale: 2, panX: -200, panY: -200 };
    const mapped = mapZoomedTapToViewportCoords({ ...baseBox, clientX: 210, clientY: 220, view });
    assert.deepEqual(mapped, { x: 640, y: 400, markerX: 200, markerY: 200 });

    const remoteCalls: Array<[number, number]> = [];
    const pickCalls: Array<[number, number, string]> = [];
    const coords = { x: mapped!.x, y: mapped!.y };

    const idleRes = dispatchMirrorTap({
      pickerState: createInitialMirrorPickerState(),
      coords,
      onRemoteClick: (x, y) => {
        remoteCalls.push([x, y]);
        return 'remote-ok';
      },
      onPickElement: (x, y, target) => {
        pickCalls.push([x, y, target]);
        return 'pick-ok';
      },
    });
    assert.deepEqual(idleRes, { kind: 'remote', result: 'remote-ok' });
    assert.deepEqual(remoteCalls, [[640, 400]]);
    assert.equal(pickCalls.length, 0);

    const pickingState = startMirrorPicker(createInitialMirrorPickerState(), 'response');
    const pickRes = dispatchMirrorTap({
      pickerState: pickingState,
      coords,
      onRemoteClick: (x, y) => {
        remoteCalls.push([x, y]);
        return 'remote-ok';
      },
      onPickElement: (x, y, target) => {
        pickCalls.push([x, y, target]);
        return 'pick-ok';
      },
    });
    assert.deepEqual(pickRes, { kind: 'pick', result: 'pick-ok' });
    assert.deepEqual(pickCalls, [[640, 400, 'response']]);
    assert.equal(remoteCalls.length, 1);

    const confirmState = resolveMirrorPickSuccess(
      startMirrorPicker(createInitialMirrorPickerState(), 'input'),
      SAMPLE_INPUT_PICK,
    );
    const rePickRes = dispatchMirrorTap({
      pickerState: confirmState,
      coords: { x: 100, y: 200 },
      onRemoteClick: () => 'remote-ok',
      onPickElement: (x, y, target) => {
        pickCalls.push([x, y, target]);
        return 're-pick-ok';
      },
    });
    assert.deepEqual(rePickRes, { kind: 'pick', result: 're-pick-ok' });
    assert.deepEqual(pickCalls[1], [100, 200, 'input']);

    for (const busyState of [beginMirrorPickRequest(pickingState), beginMirrorPickSave(confirmState)]) {
      const ignored = dispatchMirrorTap({
        pickerState: busyState,
        coords,
        onRemoteClick: () => {
          throw new Error('should not remote click');
        },
        onPickElement: () => {
          throw new Error('should not pick');
        },
      });
      assert.deepEqual(ignored, { kind: 'ignored' });
    }
  });

  it('ignores letterbox bar taps when unzoomed', () => {
    const mapped = mapZoomedTapToViewportCoords({
      ...baseBox,
      clientX: 210,
      clientY: 30,
      view: DEFAULT_MIRROR_ZOOM_VIEW,
    });
    assert.equal(mapped, null);
  });
});

describe('buildCustomProfileSavePayload and truncatePickPreview', () => {
  it('sends ONLY response for answer picks and ONLY input for input picks', () => {
    const answerPayload = buildCustomProfileSavePayload(SAMPLE_RESPONSE_PICK);
    assert.deepEqual(answerPayload, {
      host: 'example.com',
      url: 'https://example.com/chat/123',
      response: ['main article.answer-body'],
      frame: null,
    });
    assert.equal('input' in answerPayload, false);

    const inputPayload = buildCustomProfileSavePayload(SAMPLE_INPUT_PICK);
    assert.deepEqual(inputPayload, {
      host: 'example.com',
      url: 'https://example.com/chat/123',
      input: ['textarea[data-testid="prompt"]'],
      frame: 'iframe#assistant',
    });
    assert.equal('response' in inputPayload, false);

    const minimal = buildCustomProfileSavePayload({
      ok: true,
      target: 'response',
      selector: '.msg',
      previewText: 'hi',
      host: '  ',
      url: '',
      matchCount: 2,
    });
    assert.deepEqual(minimal, { response: ['.msg'] });
    assert.equal('host' in minimal, false);
    assert.equal('url' in minimal, false);
    assert.equal('frame' in minimal, false);
  });

  it('collapses whitespace and truncates cleanly', () => {
    assert.equal(truncatePickPreview('  hello   world\n\tagain  ', 160), 'hello world again');
    const long = 'word '.repeat(50);
    const truncated = truncatePickPreview(long, 40);
    assert.ok(truncated.length <= 40);
    assert.ok(truncated.endsWith('...'));
    assert.equal(truncatePickPreview('   \n\t  '), '');
  });
});

describe('picker i18n parity across all 8 locales', () => {
  it('defines all 17 picker.* keys with matching placeholders in every locale', () => {
    assert.equal(SUPPORTED_LOCALES.length, 8);
    assert.equal(PICKER_KEYS.length, 17);
    const enCatalog = CATALOGS.en;

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = CATALOGS[locale];
      for (const key of PICKER_KEYS) {
        const value = catalog[key];
        assert.equal(typeof value, 'string', `${locale}:${key} missing`);
        assert.ok(value.trim().length > 0, `${locale}:${key} empty`);
        assert.deepEqual(
          extractPlaceholders(value),
          extractPlaceholders(enCatalog[key]),
          `${locale}:${key} placeholder mismatch`,
        );
      }
    }
  });
});
