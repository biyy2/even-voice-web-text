// Self-contained browser-side script fragments executed via Patchright frame.evaluate().
// Kept as string expressions so bridge TypeScript stays pure Node without DOM lib pollution.

export const DOM_HELPERS_JS = `
function evwtIsVisuallyHidden(el, style, rect) {
  if (!el || el.nodeType !== 1) return false;
  if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('sr-only')) return true;
  if (evwtMatchesSelectorList(el, '.sr-only, [class~="sr-only"]')) return true;
  const st = style || (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null);
  if (st) {
    const clip = String(st.clip || '').trim().toLowerCase();
    const clipMatch = clip.match(/^rect\\(\\s*([0-9.]+)(?:px)?\\s*[,\\s]\\s*([0-9.]+)(?:px)?\\s*[,\\s]\\s*([0-9.]+)(?:px)?\\s*[,\\s]\\s*([0-9.]+)(?:px)?\\s*\\)$/);
    if (clipMatch) {
      const top = parseFloat(clipMatch[1]);
      const right = parseFloat(clipMatch[2]);
      const bottom = parseFloat(clipMatch[3]);
      const left = parseFloat(clipMatch[4]);
      if (right <= left || bottom <= top) return true;
    }
    const clipPath = String(st.clipPath || '').trim().toLowerCase();
    if (clipPath.startsWith('inset(') && clipPath.endsWith(')')) {
      const inner = clipPath.slice(6, -1).split(/\\bround\\b/)[0].trim();
      const pctTokens = inner.split(/\\s+/).filter(Boolean);
      if (pctTokens.length >= 1 && pctTokens.length <= 4 && pctTokens.every((t) => /^[0-9.]+%$/.test(t))) {
        const vals = pctTokens.map((t) => parseFloat(t));
        const top = vals[0];
        const right = vals.length >= 2 ? vals[1] : vals[0];
        const bottom = vals.length >= 3 ? vals[2] : vals[0];
        const left = vals.length >= 4 ? vals[3] : right;
        if (top + bottom >= 100 || left + right >= 100) return true;
      }
    }
    const pos = String(st.position || '').toLowerCase();
    const ov = String(st.overflow || '').toLowerCase();
    const ovX = String(st.overflowX || '').toLowerCase();
    const ovY = String(st.overflowY || '').toLowerCase();
    const isOverflowHidden = ov === 'hidden' || ov === 'clip' || ((ovX === 'hidden' || ovX === 'clip') && (ovY === 'hidden' || ovY === 'clip'));
    const r = rect || (typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null);
    if ((pos === 'absolute' || pos === 'fixed') && isOverflowHidden && r && r.width <= 1.5 && r.height <= 1.5) return true;
  }
  return false;
}

function evwtIsVisible(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const style = window.getComputedStyle(el);
  if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return false;
  if (evwtIsVisuallyHidden(el, style, r)) return false;
  return true;
}

function evwtQueryAllDeep(root, selector, useShadow) {
  const out = [];
  const seen = new Set();
  function walk(node) {
    if (!node || typeof node.querySelectorAll !== 'function') return;
    try {
      const matched = node.querySelectorAll(selector);
      for (const el of matched) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    } catch (_) {}
    if (useShadow) {
      let all = [];
      try { all = node.querySelectorAll('*'); } catch (_) {}
      for (const el of all) {
        if (el.shadowRoot) {
          walk(el.shadowRoot);
        }
      }
    }
  }
  walk(root);
  return out;
}

const EVWT_USER_MSG_SELECTOR = [
  '[data-message-author-role="user"]',
  '[data-message-role="user"]',
  '[data-author="user"]',
  '[data-role="user"]',
  '[data-testid*="user-message" i]',
  '[data-testid="user-turn"]',
  'user-query',
  '.user-msg',
  '.user-message',
  '.human-message',
].join(', ');

const EVWT_ASSISTANT_MSG_SELECTOR = [
  '[data-message-author-role="assistant"]',
  '[data-message-role="assistant"]',
  '[data-author="assistant"]',
  '[data-role="assistant"]',
  '[data-testid="assistant-message"]',
  '[data-testid*="assistant-message" i]',
  'model-response',
  '.model-response-text',
  '.font-claude-response',
  '.font-claude-message',
  '.assistant-msg',
  '.assistant-message',
  '.bot-message',
].join(', ');

function evwtParentCrossingShadow(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
  return root && root.host ? root.host : null;
}

function evwtMatchesSelectorList(el, selectorList) {
  let cur = el;
  while (cur && cur.nodeType === 1) {
    try {
      if (typeof cur.matches === 'function' && cur.matches(selectorList)) return true;
    } catch (_) {}
    cur = evwtParentCrossingShadow(cur);
  }
  return false;
}

function evwtIsUserMessageElement(el) {
  return evwtMatchesSelectorList(el, EVWT_USER_MSG_SELECTOR);
}

function evwtIsAssistantMessageElement(el) {
  if (evwtIsUserMessageElement(el)) return false;
  return evwtMatchesSelectorList(el, EVWT_ASSISTANT_MSG_SELECTOR);
}

function evwtIsGenericContainerSelector(sel) {
  if (typeof sel !== 'string') return false;
  const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (/\\[\\s*aria-live\\b/i.test(part)) return true;
    if (/\\[\\s*role\\s*=\\s*["']?(?:log|region|main|feed|list|status)["']?\\s*\\]/i.test(part)) return true;
    if (/^(?:main|article|section|body|div|ul|ol|aside)(?:\\s*(?:>|\\s)\\s*(?:main|article|section|body|div|ul|ol|aside|p))*$/i.test(part)) return true;
  }
  return false;
}

function evwtNodeMatchesAny(node, selectors) {
  if (!node || node.nodeType !== 1 || !Array.isArray(selectors)) return false;
  for (const sel of selectors) {
    try {
      if (typeof node.matches === 'function' && node.matches(sel)) return true;
    } catch (_) {}
  }
  return false;
}

function evwtIsIgnoredWithin(node, rootEl, ignores) {
  if (!Array.isArray(ignores) || ignores.length === 0) return false;
  let cur = node;
  while (cur && cur.nodeType === 1) {
    if (evwtNodeMatchesAny(cur, ignores)) return true;
    if (cur === rootEl) break;
    cur = evwtParentCrossingShadow(cur);
  }
  return false;
}

function evwtContainsUnignoredUserMessage(el, ignoreSelectors, useShadow) {
  if (!el) return false;
  const matches = evwtQueryAllDeep(el, EVWT_USER_MSG_SELECTOR, useShadow);
  for (const m of matches) {
    if (m === el) continue;
    if (!evwtIsVisible(m)) continue;
    if (!evwtIsIgnoredWithin(m, el, ignoreSelectors)) return true;
  }
  return false;
}

const EVWT_DEFAULT_WAITING_SELECTORS = [
  '[role="progressbar"]',
  '[class*="typing-indicator" i]',
  '[class*="typingIndicator"]',
  '[class*="loading-spinner" i]',
  '[class*="loadingSpinner"]',
  '[class*="waiting-message" i]',
  '[class*="waitingMessage"]',
];

const EVWT_GENERIC_LOADING_SELECTORS = [
  '[aria-busy="true"]',
  '[role="progressbar"]',
  'button[aria-label*="Stop" i]',
  'button[data-testid*="stop" i]',
  'button[title*="Stop" i]',
];

const EVWT_BOT_TURN_CONTAINER_SELECTOR = [
  '[data-message-author-role="assistant"]',
  '[data-message-role="assistant"]',
  '[data-testid="assistant-message"]',
  '[data-testid*="assistant-turn" i]',
  'model-response',
].join(', ');

const EVWT_BUILTIN_IGNORE_SELECTOR = '.sr-only, [class~="sr-only"]';

function evwtIsInsideNode(node, root) {
  if (!node || !root) return false;
  let cur = node.nodeType === 1 ? node : evwtParentCrossingShadow(node);
  while (cur) {
    if (cur === root) return true;
    cur = evwtParentCrossingShadow(cur);
  }
  return false;
}

function evwtIsInUnrelatedLandmark(el, activeReplyRoot) {
  let cur = el && el.nodeType === 1 ? el : evwtParentCrossingShadow(el);
  while (cur && cur.nodeType === 1) {
    const tag = cur.tagName;
    if (tag === 'NAV' || tag === 'ASIDE' || tag === 'HEADER') {
      return !(activeReplyRoot && evwtIsInsideNode(activeReplyRoot, cur));
    }
    cur = evwtParentCrossingShadow(cur);
  }
  return false;
}

function evwtIsStatusWaitingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role !== 'status') return false;
  if (evwtIsVisuallyHidden(el)) return false;
  if (el.getAttribute('aria-busy') === 'true') return true;
  try {
    if (el.querySelector && el.querySelector('[role="progressbar"]')) {
      return true;
    }
    if (el.querySelector && el.querySelector('table, h1, h2, h3, h4, h5, h6, ul, ol, pre')) {
      return false;
    }
  } catch (_) {}
  const txt = evwtNormSpace(el.textContent || '');
  if (!txt) {
    if (evwtMatchesSelectorList(el, '[data-message-actions], [data-assistant-message-actions]')) {
      return false;
    }
    return true;
  }
  const lines = txt.split('\\n').filter(Boolean);
  return txt.length <= 200 && lines.length <= 2;
}

function evwtIsWaitingElement(el, waitingSelectors) {
  if (!el || el.nodeType !== 1) return false;
  if (evwtNodeMatchesAny(el, EVWT_DEFAULT_WAITING_SELECTORS)) return true;
  if (Array.isArray(waitingSelectors) && waitingSelectors.length > 0 && evwtNodeMatchesAny(el, waitingSelectors)) {
    return true;
  }
  if (evwtIsStatusWaitingElement(el)) return true;
  return false;
}

function evwtContainsVisibleWaitingElement(root, waitingSelectors, useShadow) {
  if (!root || root.nodeType !== 1) return false;
  const combined = [...EVWT_DEFAULT_WAITING_SELECTORS, ...(Array.isArray(waitingSelectors) ? waitingSelectors : []), '[role="status"]'];
  const matches = evwtQueryAllDeep(root, combined.join(', '), useShadow);
  for (const m of matches) {
    if (m === root) continue;
    if (!evwtIsVisible(m)) continue;
    if (evwtIsUserMessageElement(m)) continue;
    if (evwtIsWaitingElement(m, waitingSelectors)) return true;
  }
  return false;
}

function evwtIsStopControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = (el.tagName || '').toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (tag !== 'button' && role !== 'button') return false;
  const meta = [
    el.getAttribute('aria-label') || '',
    el.getAttribute('title') || '',
    el.getAttribute('data-testid') || '',
  ].join(' ');
  if (/\\bstop\\b/i.test(meta)) return true;
  const label = evwtNormSpace(el.textContent || '');
  if (/^stop(?:\\s+(?:generating|streaming|response|answering))?$/i.test(label)) return true;
  if (/^(?:생성\\s*)?중지$/.test(label)) return true;
  return false;
}

function evwtFindBotScope(el, ignoreSelectors, useShadow) {
  if (!el || el.nodeType !== 1) return el;
  if (evwtContainsUnignoredUserMessage(el, ignoreSelectors, useShadow)) {
    const nested = evwtQueryAllDeep(el, EVWT_BOT_TURN_CONTAINER_SELECTOR, useShadow).filter(
      (n) => evwtIsVisible(n) && !evwtIsUserMessageElement(n) && !evwtContainsUnignoredUserMessage(n, ignoreSelectors, useShadow)
    );
    if (nested.length > 0) return nested[nested.length - 1];
  }
  let best = null;
  let cur = el;
  while (cur && cur.nodeType === 1) {
    if (cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
    if (evwtIsUserMessageElement(cur)) break;
    try {
      if (typeof cur.matches === 'function' && cur.matches(EVWT_BOT_TURN_CONTAINER_SELECTOR)) {
        if (!evwtContainsUnignoredUserMessage(cur, ignoreSelectors, useShadow)) {
          best = cur;
        }
      }
    } catch (_) {}
    cur = evwtParentCrossingShadow(cur);
  }
  if (best) return best;
  const parent = el.parentElement;
  if (
    parent &&
    parent.tagName !== 'BODY' &&
    parent.tagName !== 'HTML' &&
    parent.tagName !== 'MAIN' &&
    parent.children &&
    parent.children.length <= 10 &&
    !evwtIsUserMessageElement(parent) &&
    !evwtContainsUnignoredUserMessage(parent, ignoreSelectors, useShadow)
  ) {
    return parent;
  }
  return el;
}

function evwtCollectCompletionMatches(root, completionSelectors, useShadow) {
  if (!root || !Array.isArray(completionSelectors) || completionSelectors.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const sel of completionSelectors) {
    const els = evwtQueryAllDeep(root, sel, useShadow);
    for (const el of els) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!evwtIsVisible(el)) continue;
      if (evwtIsUserMessageElement(el)) continue;
      out.push(el);
    }
  }
  return out;
}

function evwtHasNewCompletionControl(botScope, completionSelectors, existingCompletionEls, useShadow) {
  if (!botScope || !Array.isArray(completionSelectors) || completionSelectors.length === 0) return false;
  const matches = evwtCollectCompletionMatches(botScope, completionSelectors, useShadow);
  for (const el of matches) {
    if (!existingCompletionEls || !existingCompletionEls.has(el)) {
      return true;
    }
  }
  return false;
}

function evwtCollectLoadingMatches(root, streamingSelectors, waitingSelectors, useShadow) {
  const sels = new Set([
    ...EVWT_DEFAULT_WAITING_SELECTORS,
    ...EVWT_GENERIC_LOADING_SELECTORS,
    ...(Array.isArray(streamingSelectors) ? streamingSelectors : []),
    ...(Array.isArray(waitingSelectors) ? waitingSelectors : []),
    '[role="status"]',
    'button',
    '[role="button"]',
  ]);
  const out = [];
  const seen = new Set();
  for (const sel of sels) {
    const isBroadBtn = sel === 'button' || sel === '[role="button"]';
    const els = evwtQueryAllDeep(root, sel, useShadow);
    for (const el of els) {
      if (seen.has(el)) continue;
      if (!evwtIsVisible(el)) continue;
      if ((el.getAttribute('role') || '').toLowerCase() === 'status' && !evwtIsStatusWaitingElement(el)) continue;
      if (isBroadBtn && !evwtIsStopControl(el)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function evwtHasActiveLoadingUI(streamingSelectors, waitingSelectors, existingLoadingEls, activeReplyRoot, useShadow) {
  const matches = evwtCollectLoadingMatches(document, streamingSelectors, waitingSelectors, useShadow);
  for (const el of matches) {
    if (evwtIsInUnrelatedLandmark(el, activeReplyRoot)) continue;
    if (activeReplyRoot && evwtIsInsideNode(el, activeReplyRoot)) return true;
    if (!existingLoadingEls || !existingLoadingEls.has(el)) return true;
  }
  return false;
}

function evwtIsIgnoredMutationTarget(node) {
  let cur = node && node.nodeType === 1 ? node : evwtParentCrossingShadow(node);
  while (cur && cur.nodeType === 1) {
    const tag = cur.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'NAV' || tag === 'ASIDE' || tag === 'HEADER') {
      return true;
    }
    cur = evwtParentCrossingShadow(cur);
  }
  return false;
}

function evwtObserveShadowRoots(observer, root, observedRoots, useShadow, opts) {
  if (!observer || !root || !useShadow) return;
  let all = [];
  try { all = root.querySelectorAll('*'); } catch (_) {}
  for (const el of all) {
    if (!el.shadowRoot) continue;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') continue;
    if (observedRoots.has(el.shadowRoot)) continue;
    observedRoots.add(el.shadowRoot);
    try { observer.observe(el.shadowRoot, opts); } catch (_) {}
    evwtObserveShadowRoots(observer, el.shadowRoot, observedRoots, useShadow, opts);
  }
}

function evwtDisposeSnapshotRecord(record) {
  if (!record) return;
  if (record.observer) {
    try { record.observer.disconnect(); } catch (_) {}
    record.observer = null;
  }
}

function evwtAttachSnapshotObserver(record, useShadow) {
  if (typeof MutationObserver !== 'function') return;
  const obsOpts = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'aria-busy', 'hidden', 'active', 'disabled', 'aria-disabled', 'data-is-streaming', 'role'],
  };
  record.obsOpts = obsOpts;
  record.observedRoots = new WeakSet();
  record.mutationSeq = 0;
  record.lastMutationAt = 0;
  record.activeReplyRoot = null;
  const observer = new MutationObserver((mutations) => {
    let relevant = false;
    const activeRoot = record.activeReplyRoot;
    const activeParent = activeRoot ? evwtParentCrossingShadow(activeRoot) : null;
    for (const m of mutations) {
      if (m.type === 'childList' && useShadow && m.addedNodes) {
        for (const added of m.addedNodes) {
          if (added && added.nodeType === 1) {
            if (added.shadowRoot && !record.observedRoots.has(added.shadowRoot)) {
              const t = (added.tagName || '').toUpperCase();
              if (t !== 'INPUT' && t !== 'TEXTAREA') {
                record.observedRoots.add(added.shadowRoot);
                try { observer.observe(added.shadowRoot, obsOpts); } catch (_) {}
              }
            }
            evwtObserveShadowRoots(observer, added, record.observedRoots, useShadow, obsOpts);
          }
        }
      }
      if (evwtIsIgnoredMutationTarget(m.target)) continue;
      if (activeRoot) {
        const insideActive = evwtIsInsideNode(m.target, activeRoot);
        const parentChildList = m.type === 'childList' && activeParent && m.target === activeParent;
        let touchesActive = false;
        if (!insideActive && !parentChildList && m.type === 'childList') {
          const changed = [...(m.addedNodes || []), ...(m.removedNodes || [])];
          for (const n of changed) {
            if (n && (evwtIsInsideNode(activeRoot, n) || evwtIsInsideNode(n, activeRoot))) {
              touchesActive = true;
              break;
            }
          }
        }
        if (!insideActive && !parentChildList && !touchesActive) continue;
      }
      relevant = true;
    }
    if (relevant) {
      record.mutationSeq += 1;
      record.lastMutationAt = Date.now();
    }
  });
  record.observer = observer;
  const docRoot = document.body || document.documentElement;
  if (docRoot) {
    record.observedRoots.add(docRoot);
    try { observer.observe(docRoot, obsOpts); } catch (_) {}
    evwtObserveShadowRoots(observer, docRoot, record.observedRoots, useShadow, obsOpts);
  }
}

function evwtGetSnapshotStore() {
  if (typeof window === 'undefined') return null;
  if (!(window.__evwtSnapshotStore instanceof Map)) {
    window.__evwtSnapshotStore = new Map();
  }
  return window.__evwtSnapshotStore;
}

function evwtNormSpace(s) {
  return String(s || '').replace(/\\r\\n?/g, '\\n').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
}

function evwtStripPreviousPrefix(candidate, prevText) {
  if (!prevText) return candidate;
  if (candidate === prevText) return '';
  const prefix = prevText + '\\n';
  if (candidate.startsWith(prefix)) return candidate.slice(prefix.length).trim();
  return candidate;
}

function evwtStripEchoedPrompt(candidate, normPrompt) {
  if (!normPrompt) return candidate;
  if (candidate === normPrompt) return '';
  const prefix = normPrompt + '\\n';
  if (candidate.startsWith(prefix)) return candidate.slice(prefix.length).trim();
  return candidate;
}

function evwtCompileProgressRegexes(patterns) {
  const out = [];
  if (!Array.isArray(patterns)) return out;
  for (const p of patterns) {
    if (typeof p !== 'string' || !p) continue;
    try {
      out.push(new RegExp(p, 'i'));
    } catch (_) {}
  }
  return out;
}

function evwtIsProgressText(text, regexes) {
  if (!text || !Array.isArray(regexes) || regexes.length === 0) return false;
  const lines = String(text)
    .trim()
    .split(/\\r?\\n/)
    .map((line) => line.replace(/[ \\t]+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 2) return false;
  const maxLen = lines.length === 1 ? 80 : 60;
  return lines.every((line) => line.length <= maxLen && regexes.some((re) => re.test(line)));
}

function evwtIsTableElement(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = (node.tagName || '').toUpperCase();
  if (tag === 'TABLE') return true;
  const role = (node.getAttribute('role') || '').toLowerCase();
  return role === 'table' || role === 'grid' || role === 'treegrid';
}

function evwtIsRowElement(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = (node.tagName || '').toUpperCase();
  if (tag === 'TR') return true;
  const role = (node.getAttribute('role') || '').toLowerCase();
  return role === 'row';
}

function evwtIsCellElement(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = (node.tagName || '').toUpperCase();
  if (tag === 'TH' || tag === 'TD') return true;
  const role = (node.getAttribute('role') || '').toLowerCase();
  return role === 'cell' || role === 'gridcell' || role === 'columnheader' || role === 'rowheader';
}

function evwtShouldSkipNode(node, ignores, waitingSelectors) {
  if (!node || node.nodeType !== 1) return false;
  const tag = (node.tagName || '').toUpperCase();
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return true;
  if (node.hasAttribute('hidden')) return true;
  if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('sr-only')) return true;
  try {
    if (node.matches && node.matches(EVWT_BUILTIN_IGNORE_SELECTOR)) return true;
  } catch (_) {}
  for (const sel of ignores) {
    try {
      if (node.matches && node.matches(sel)) return true;
    } catch (_) {}
  }
  if (evwtIsWaitingElement(node, waitingSelectors)) return true;
  return false;
}

function evwtExtractCellText(cellEl, ignores, waitingSelectors) {
  const blockTags = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'HR']);
  let out = '';
  function walkCell(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      out += node.nodeValue || '';
      return;
    }
    if (node.nodeType !== 1) return;
    if (evwtShouldSkipNode(node, ignores, waitingSelectors)) return;
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'SLOT') {
      if (typeof node.assignedNodes === 'function' && node.assignedNodes().length > 0) return;
      for (const child of node.childNodes) walkCell(child);
      return;
    }
    if (tag === 'BR' || tag === 'HR') {
      if (out.length > 0 && !/\\s$/.test(out)) out += ' ';
      return;
    }
    if (blockTags.has(tag) && out.length > 0 && !/\\s$/.test(out)) {
      out += ' ';
    }
    if (node.shadowRoot) {
      for (const child of node.shadowRoot.childNodes) walkCell(child);
    }
    for (const child of node.childNodes) walkCell(child);
    if (blockTags.has(tag) && out.length > 0 && !/\\s$/.test(out)) {
      out += ' ';
    }
  }
  walkCell(cellEl);
  return out.replace(/\\s+/g, ' ').trim().replace(/^\\|\\s*|\\s*\\|$/g, '').trim();
}

function evwtCollectDirectCells(rowEl, ignores, waitingSelectors) {
  const cells = [];
  const tag = (rowEl.tagName || '').toUpperCase();
  if (tag === 'TR') {
    for (const child of rowEl.children) {
      if (evwtShouldSkipNode(child, ignores, waitingSelectors)) continue;
      const ct = (child.tagName || '').toUpperCase();
      if (ct === 'TH' || ct === 'TD') cells.push(child);
    }
    return cells;
  }
  function walkLight(node) {
    for (const child of node.children || []) {
      if (evwtShouldSkipNode(child, ignores, waitingSelectors)) continue;
      if (evwtIsTableElement(child) || evwtIsRowElement(child)) continue;
      if (evwtIsCellElement(child)) {
        cells.push(child);
        continue;
      }
      walkLight(child);
    }
  }
  walkLight(rowEl);
  if (cells.length === 0 && rowEl.shadowRoot) {
    walkLight(rowEl.shadowRoot);
  }
  return cells;
}

function evwtExtractTableText(tableEl, ignores, waitingSelectors) {
  const lines = [];
  const tag = (tableEl.tagName || '').toUpperCase();
  if (tag === 'TABLE') {
    const rows = [];
    for (const child of tableEl.children) {
      if (evwtShouldSkipNode(child, ignores, waitingSelectors)) continue;
      const ct = (child.tagName || '').toUpperCase();
      if (ct === 'CAPTION') {
        const cap = evwtExtractCellText(child, ignores, waitingSelectors);
        if (cap) lines.push(cap);
      } else if (ct === 'TR') {
        rows.push(child);
      } else if (ct === 'THEAD' || ct === 'TBODY' || ct === 'TFOOT') {
        for (const sub of child.children) {
          if (evwtShouldSkipNode(sub, ignores, waitingSelectors)) continue;
          if ((sub.tagName || '').toUpperCase() === 'TR') rows.push(sub);
        }
      }
    }
    for (const row of rows) {
      const cells = evwtCollectDirectCells(row, ignores, waitingSelectors);
      const parts = cells.map((c) => evwtExtractCellText(c, ignores, waitingSelectors)).filter(Boolean);
      if (parts.length > 0) lines.push(parts.join(' | '));
    }
    return lines.join('\\n');
  }

  // ARIA table
  const rows = [];
  function walkRows(node) {
    for (const child of node.children || []) {
      if (evwtShouldSkipNode(child, ignores, waitingSelectors)) continue;
      if (evwtIsTableElement(child)) continue;
      if (evwtIsRowElement(child)) {
        rows.push(child);
        continue;
      }
      walkRows(child);
    }
  }
  walkRows(tableEl);
  if (rows.length === 0 && tableEl.shadowRoot) {
    walkRows(tableEl.shadowRoot);
  }
  for (const row of rows) {
    const cells = evwtCollectDirectCells(row, ignores, waitingSelectors);
    const parts = cells.map((c) => evwtExtractCellText(c, ignores, waitingSelectors)).filter(Boolean);
    if (parts.length > 0) lines.push(parts.join(' | '));
  }
  return lines.join('\\n');
}

function evwtExtractText(el, ignoreSelectors, waitingSelectors) {
  if (!el) return '';
  const ignores = Array.isArray(ignoreSelectors) ? ignoreSelectors : [];
  const waitingSels = Array.isArray(waitingSelectors) ? waitingSelectors : [];
  const blockTags = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE']);
  let out = '';
  function walk(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      out += node.nodeValue || '';
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName || '').toUpperCase();
    if (evwtShouldSkipNode(node, ignores, waitingSels)) return;
    if (evwtIsTableElement(node)) {
      const tableText = evwtExtractTableText(node, ignores, waitingSels);
      if (tableText) {
        if (out.length > 0 && !out.endsWith('\\n')) out += '\\n';
        out += tableText;
        if (!out.endsWith('\\n')) out += '\\n';
      }
      return;
    }
    if (tag === 'SLOT') {
      if (typeof node.assignedNodes === 'function' && node.assignedNodes().length > 0) return;
      for (const child of node.childNodes) walk(child);
      return;
    }
    if (tag === 'BR') {
      out += '\\n';
      return;
    }
    if (tag === 'LI') {
      out += '\\n- ';
    } else if (blockTags.has(tag) && out.length > 0 && !out.endsWith('\\n')) {
      out += '\\n';
    }
    if (node.shadowRoot) {
      for (const child of node.shadowRoot.childNodes) walk(child);
    }
    for (const child of node.childNodes) walk(child);
    if (blockTags.has(tag) && out.length > 0 && !out.endsWith('\\n')) {
      out += '\\n';
    }
  }
  walk(el);
  return evwtNormSpace(out);
}
`;

export interface InjectInputArgs {
  selectors: string[];
  genericSelectors: string[];
  text: string;
  useShadow: boolean;
}

export const INJECT_INPUT_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const { selectors, genericSelectors, text, useShadow } = args;
  function findInput(sels) {
    for (const sel of sels) {
      const els = evwtQueryAllDeep(document, sel, useShadow);
      for (const el of els) {
        if (!evwtIsVisible(el)) continue;
        if (el.disabled || el.readOnly) continue;
        return { el, sel };
      }
    }
    return null;
  }
  const found = findInput(selectors) || findInput(genericSelectors);
  if (!found) return { ok: false, reason: 'No visible input element found' };
  const target = found.el;
  const tag = (target.tagName || '').toLowerCase();

  if (tag === 'textarea' || tag === 'input') {
    target.focus();
    const protoObj = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(protoObj, 'value');
    if (desc && desc.set) desc.set.call(target, text);
    else target.value = text;
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return { ok: true, selector: found.sel, mode: tag };
  }

  // contenteditable
  target.focus();
  try {
    const selObj = window.getSelection();
    if (selObj) {
      const range = document.createRange();
      range.selectNodeContents(target);
      selObj.removeAllRanges();
      selObj.addRange(range);
    }
    const inserted = document.execCommand && document.execCommand('insertText', false, text);
    if (!inserted) {
      target.textContent = text;
    }
  } catch (_) {
    target.textContent = text;
  }
  target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return { ok: true, selector: found.sel, mode: 'contenteditable' };
`,
) as (args: InjectInputArgs) => { ok: boolean; selector?: string; mode?: string; reason?: string };

export interface SubmitButtonArgs {
  selectors: string[];
  useShadow: boolean;
}

export const CLICK_SUBMIT_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const { selectors, useShadow } = args;
  for (const sel of selectors) {
    const els = evwtQueryAllDeep(document, sel, useShadow);
    for (const el of els) {
      if (!evwtIsVisible(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      el.click();
      return { ok: true, selector: sel };
    }
  }
  return { ok: false };
`,
) as (args: SubmitButtonArgs) => { ok: boolean; selector?: string };

export interface SnapshotArgs {
  responseSelectors: string[];
  ignoreSelectors: string[];
  useShadow: boolean;
  completionSelectors?: string[];
  waitingSelectors?: string[];
  streamingSelectors?: string[];
}

export interface SelectorSnapshot {
  count: number;
  lastText: string;
}

export interface ReplySnapshot {
  matchedSelector: string | null;
  matchCount: number;
  lastText: string;
  genericTexts: string[];
  selectorStates?: Record<string, SelectorSnapshot>;
  snapshotId?: string;
  streaming: boolean;
}

export const TAKE_SNAPSHOT_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const { responseSelectors, ignoreSelectors, useShadow, completionSelectors, waitingSelectors, streamingSelectors } = args;
  const existingEls = new WeakSet();
  const elementTexts = new WeakMap();
  const existingCompletionEls = new WeakSet();
  const existingLoadingEls = new WeakSet();
  const snapshotId = 'evwt-snap-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  const snapRecord = {
    existingEls,
    elementTexts,
    existingCompletionEls,
    existingLoadingEls,
    observer: null,
    obsOpts: null,
    observedRoots: null,
    mutationSeq: 0,
    lastMutationAt: 0,
    activeReplyRoot: null,
  };
  const store = evwtGetSnapshotStore();
  if (store) {
    while (store.size >= 8) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      evwtDisposeSnapshotRecord(store.get(oldestKey));
      store.delete(oldestKey);
    }
    store.set(snapshotId, snapRecord);
  }
  for (const el of evwtCollectCompletionMatches(document, completionSelectors, useShadow)) {
    existingCompletionEls.add(el);
  }
  for (const el of evwtCollectLoadingMatches(document, streamingSelectors, waitingSelectors, useShadow)) {
    existingLoadingEls.add(el);
  }
  evwtAttachSnapshotObserver(snapRecord, useShadow);
  let matchedSelector = null;
  let matchCount = 0;
  let lastText = '';
  const selectorStates = {};
  for (const sel of responseSelectors) {
    const els = evwtQueryAllDeep(document, sel, useShadow).filter((el) => evwtIsVisible(el) && !evwtIsUserMessageElement(el));
    for (const el of els) existingEls.add(el);
    const lastEl = els.length > 0 ? els[els.length - 1] : null;
    const selLastText = lastEl ? evwtExtractText(lastEl, ignoreSelectors, waitingSelectors) : '';
    if (lastEl) elementTexts.set(lastEl, selLastText);
    selectorStates[sel] = { count: els.length, lastText: selLastText };
    if (matchedSelector === null && els.length > 0) {
      matchedSelector = sel;
      matchCount = els.length;
      lastText = selLastText;
    }
  }
  const genericTexts = [];
  const candidates = evwtQueryAllDeep(document, '[aria-live], [role="log"], article, main p, main div, section p, body > div', useShadow);
  for (const el of candidates) {
    if (!evwtIsVisible(el)) continue;
    // Skip very large container nodes that wrap the entire page
    if (el.children && el.children.length > 20) continue;
    existingEls.add(el);
    const t = evwtExtractText(el, ignoreSelectors, waitingSelectors);
    elementTexts.set(el, t);
    if (t && t.length >= 2) genericTexts.push(t);
  }
  return { matchedSelector, matchCount, lastText, genericTexts, selectorStates, snapshotId };
`,
) as (args: SnapshotArgs) => Omit<ReplySnapshot, 'streaming'>;

export const DISPOSE_SNAPSHOT_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const snapshotId = args && args.snapshotId;
  if (!snapshotId) return;
  const store = evwtGetSnapshotStore();
  if (!store) return;
  const record = store.get(snapshotId);
  if (record) {
    evwtDisposeSnapshotRecord(record);
    store.delete(snapshotId);
  }
`,
) as (args: { snapshotId?: string }) => void;

export interface PollReplyArgs {
  responseSelectors: string[];
  streamingSelectors: string[];
  ignoreSelectors: string[];
  useShadow: boolean;
  snapshot: Omit<ReplySnapshot, 'streaming'>;
  promptText: string;
  progressPatterns?: string[];
  completionSelectors?: string[];
  waitingSelectors?: string[];
}

export interface PollReplyResult {
  text: string;
  streaming: boolean;
  loading: boolean;
  progress: boolean;
  completionDetected: boolean;
  mutationSeq: number;
  msSinceLastMutation: number | null;
  source: string;
}

export const POLL_REPLY_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const {
    responseSelectors,
    streamingSelectors,
    ignoreSelectors,
    useShadow,
    snapshot,
    promptText,
    progressPatterns,
    completionSelectors,
    waitingSelectors,
  } = args;
  const normPrompt = evwtNormSpace(promptText);
  const progressRegexes = evwtCompileProgressRegexes(progressPatterns);

  let text = '';
  let progress = false;
  let source = 'none';
  let activeEl = null;
  const snapStore = evwtGetSnapshotStore();
  const snapRecord = snapStore && snapshot && snapshot.snapshotId ? snapStore.get(snapshot.snapshotId) : null;
  const existingEls = snapRecord ? snapRecord.existingEls : null;
  const elementTexts = snapRecord ? snapRecord.elementTexts : null;
  const existingCompletionEls = snapRecord ? snapRecord.existingCompletionEls : null;
  const existingLoadingEls = snapRecord ? snapRecord.existingLoadingEls : null;
  const states = snapshot && snapshot.selectorStates ? snapshot.selectorStates : null;

  for (const sel of responseSelectors) {
    const prev = states && Object.prototype.hasOwnProperty.call(states, sel)
      ? states[sel]
      : snapshot.matchedSelector === sel
        ? { count: snapshot.matchCount, lastText: snapshot.lastText }
        : { count: 0, lastText: '' };
    const els = evwtQueryAllDeep(document, sel, useShadow).filter((el) => evwtIsVisible(el) && !evwtIsUserMessageElement(el));
    if (els.length === 0) continue;
    const lastEl = els[els.length - 1];
    if (evwtIsWaitingElement(lastEl, waitingSelectors)) {
      const isNewWait = els.length > prev.count || (existingEls ? !existingEls.has(lastEl) : true);
      const waitText = evwtNormSpace(lastEl.textContent || '');
      const ownPrevWait = elementTexts && elementTexts.has(lastEl) ? elementTexts.get(lastEl) : prev.lastText;
      if (isNewWait || waitText !== ownPrevWait) {
        progress = true;
        source = sel;
        activeEl = lastEl;
        break;
      }
      continue;
    }
    const isNewElement = els.length > prev.count || (existingEls ? !existingEls.has(lastEl) : false);
    const currentLast = evwtExtractText(lastEl, ignoreSelectors, waitingSelectors);
    if (!currentLast) {
      if (isNewElement && evwtContainsVisibleWaitingElement(lastEl, waitingSelectors, useShadow)) {
        progress = true;
        source = sel;
        activeEl = lastEl;
        break;
      }
      continue;
    }
    const isExplicitAssistant = evwtIsAssistantMessageElement(lastEl) && !evwtContainsUnignoredUserMessage(lastEl, ignoreSelectors, useShadow);
    const isMixedOrGeneric = !isExplicitAssistant && (evwtIsGenericContainerSelector(sel) || evwtContainsUnignoredUserMessage(lastEl, ignoreSelectors, useShadow));
    let candidate = '';
    if (isNewElement) {
      candidate = isMixedOrGeneric ? evwtStripEchoedPrompt(currentLast, normPrompt) : currentLast;
    } else {
      if (existingEls && existingEls.has(lastEl) && !elementTexts.has(lastEl)) continue;
      const ownPrevText = elementTexts && elementTexts.has(lastEl) ? elementTexts.get(lastEl) : prev.lastText;
      if (currentLast !== ownPrevText) {
        candidate = isMixedOrGeneric
          ? evwtStripEchoedPrompt(evwtStripPreviousPrefix(currentLast, ownPrevText), normPrompt)
          : currentLast;
      }
    }
    if (!candidate) continue;
    if (progressRegexes.length > 0 && evwtIsProgressText(candidate, progressRegexes)) {
      progress = true;
      source = sel;
      activeEl = lastEl;
      break;
    }
    text = candidate;
    source = sel;
    activeEl = lastEl;
    break;
  }

  // Generic heuristic fallback: largest newly added text block excluding echoed prompt
  if (!text && !progress) {
    const seenPrev = new Set(snapshot.genericTexts || []);
    if (snapshot.lastText) seenPrev.add(snapshot.lastText);
    if (states) {
      for (const key of Object.keys(states)) {
        const st = states[key];
        if (st && st.lastText) seenPrev.add(st.lastText);
      }
    }
    const seenPrevList = [...seenPrev].filter(Boolean).sort((a, b) => b.length - a.length);
    const candidates = evwtQueryAllDeep(document, '[aria-live], [role="log"], article, main p, main div, section p, body > div', useShadow);
    let best = '';
    let bestEl = null;
    let sawGenericProgress = false;
    let sawGenericProgressEl = null;
    for (const el of candidates) {
      if (!evwtIsVisible(el)) continue;
      if (evwtIsUserMessageElement(el)) continue;
      if (el.children && el.children.length > 20) continue;
      const isExisting = existingEls ? existingEls.has(el) : false;
      if (evwtIsWaitingElement(el, waitingSelectors)) {
        const waitText = evwtNormSpace(el.textContent || '');
        const ownPrevWait = isExisting && elementTexts && elementTexts.has(el) ? elementTexts.get(el) : '';
        if (!isExisting || waitText !== ownPrevWait) {
          sawGenericProgress = true;
          sawGenericProgressEl = el;
        }
        continue;
      }
      const raw = evwtExtractText(el, ignoreSelectors, waitingSelectors);
      if (!raw) {
        if (!isExisting && evwtContainsVisibleWaitingElement(el, waitingSelectors, useShadow)) {
          sawGenericProgress = true;
          sawGenericProgressEl = el;
        }
        continue;
      }
      if (raw.length < 2) continue;
      const isExplicitAssistant = evwtIsAssistantMessageElement(el) && !evwtContainsUnignoredUserMessage(el, ignoreSelectors, useShadow);
      if (existingEls) {
        if (isExisting && elementTexts && elementTexts.has(el) && raw === elementTexts.get(el)) continue;
        if (!isExplicitAssistant && seenPrev.has(raw)) continue;
      } else if (seenPrev.has(raw)) {
        continue;
      }
      let delta = raw;
      if (isExisting && elementTexts && elementTexts.has(el)) {
        const ownPrev = elementTexts.get(el);
        if (ownPrev) {
          delta = evwtStripPreviousPrefix(delta, ownPrev);
        }
      } else if (!existingEls && !isExplicitAssistant) {
        for (const prevText of seenPrevList) {
          const stripped = evwtStripPreviousPrefix(delta, prevText);
          if (stripped !== delta) {
            delta = stripped;
            break;
          }
        }
      }
      if (!isExplicitAssistant) {
        delta = evwtStripEchoedPrompt(delta, normPrompt);
      }
      if (!delta || delta.length < 2 || (!isExplicitAssistant && seenPrev.has(delta))) continue;
      if (progressRegexes.length > 0 && evwtIsProgressText(delta, progressRegexes)) {
        sawGenericProgress = true;
        sawGenericProgressEl = el;
        continue;
      }
      if (delta.length > best.length) {
        best = delta;
        bestEl = el;
      }
    }
    if (best) {
      text = best;
      source = 'generic-diff';
      activeEl = bestEl;
    } else if (sawGenericProgress) {
      progress = true;
      source = 'generic-diff';
      activeEl = sawGenericProgressEl;
    }
  }

  let activeReplyRoot = snapRecord ? snapRecord.activeReplyRoot : null;
  let completionDetected = false;
  if (activeEl) {
    const botScope = evwtFindBotScope(activeEl, ignoreSelectors, useShadow);
    activeReplyRoot = botScope;
    if (snapRecord) {
      snapRecord.activeReplyRoot = botScope;
      if (snapRecord.observer && snapRecord.observedRoots && snapRecord.obsOpts) {
        evwtObserveShadowRoots(snapRecord.observer, botScope, snapRecord.observedRoots, useShadow, snapRecord.obsOpts);
      }
    }
    completionDetected = evwtHasNewCompletionControl(botScope, completionSelectors, existingCompletionEls, useShadow);
  }

  const loading = evwtHasActiveLoadingUI(streamingSelectors, waitingSelectors, existingLoadingEls, activeReplyRoot, useShadow);
  const mutationSeq = snapRecord ? snapRecord.mutationSeq : 0;
  const msSinceLastMutation = snapRecord && snapRecord.lastMutationAt > 0
    ? Math.max(0, Date.now() - snapRecord.lastMutationAt)
    : null;

  return {
    text,
    streaming: loading || progress,
    loading,
    progress,
    completionDetected,
    mutationSeq,
    msSinceLastMutation,
    source,
  };
`,
) as (args: PollReplyArgs) => PollReplyResult;

export interface AuthScanField {
  id: string;
  type: 'password' | 'otp' | 'text' | 'email';
  label: string;
}

export interface AuthScanResult {
  required: boolean;
  kind: 'login' | 'password' | 'otp' | 'captcha' | 'other' | null;
  fields: AuthScanField[];
}

export const SCAN_AUTH_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const { extraSelectors, url, useShadow } = args;
  let hasCaptcha = false;
  const captchaSels = [
    'iframe[src*="recaptcha" i]',
    'iframe[src*="hcaptcha" i]',
    'iframe[src*="turnstile" i]',
    '.g-recaptcha',
    '.h-captcha',
    '.cf-turnstile',
    '[data-sitekey]'
  ];
  for (const sel of captchaSels) {
    if (evwtQueryAllDeep(document, sel, useShadow).some(evwtIsVisible)) {
      hasCaptcha = true;
      break;
    }
  }

  function getLabel(el) {
    if (el.id) {
      const lbl = document.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]');
      if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim();
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel && parentLabel.textContent && parentLabel.textContent.trim()) {
      return parentLabel.textContent.trim();
    }
    return el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || el.type || 'Field';
  }

  function isOtpInput(el) {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac === 'one-time-code') return true;
    const im = (el.getAttribute('inputmode') || '').toLowerCase();
    const ml = Number.parseInt(el.getAttribute('maxlength') || '', 10);
    const meta = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].join(' ');
    if (/\\b(otp|totp|passcode|mfa|2fa|one[- ]?time|verification[- ]?code)\\b/i.test(meta)) return true;
    if (im === 'numeric' && Number.isFinite(ml) && ml >= 4 && ml <= 8) return true;
    return false;
  }

  const inputs = evwtQueryAllDeep(document, 'input', useShadow).filter((el) => {
    if (!evwtIsVisible(el)) return false;
    if (el.disabled || el.readOnly) return false;
    const t = (el.type || 'text').toLowerCase();
    return ['text', 'email', 'password', 'tel', 'number'].includes(t);
  });

  const passwordInputs = inputs.filter((el) => (el.type || '').toLowerCase() === 'password');
  const otpInputs = inputs.filter((el) => (el.type || '').toLowerCase() !== 'password' && isOtpInput(el));
  const extraMatched = Array.isArray(extraSelectors) && extraSelectors.some((sel) =>
    evwtQueryAllDeep(document, sel, useShadow).some(evwtIsVisible)
  );
  const authUrl = /\\/(login|signin|sign-in|oauth|saml|sso)\\b|accounts\\./i.test(url || '');

  const fields = [];
  let idx = 0;
  function register(el, type) {
    let id = el.getAttribute('data-evwt-auth-id');
    if (!id) {
      id = 'evwt-' + idx;
      el.setAttribute('data-evwt-auth-id', id);
    }
    idx += 1;
    fields.push({ id, type, label: String(getLabel(el)).slice(0, 80) });
  }

  if (hasCaptcha) {
    return { required: true, kind: 'captcha', fields: [] };
  }

  if (passwordInputs.length > 0) {
    const userInputs = inputs.filter((el) => {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'password' || isOtpInput(el)) return false;
      const meta = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('autocomplete')].join(' ');
      return t === 'email' || /user|email|login|account|id/i.test(meta);
    });
    for (const u of userInputs) register(u, (u.type || '').toLowerCase() === 'email' ? 'email' : 'text');
    for (const p of passwordInputs) register(p, 'password');
    for (const o of otpInputs) register(o, 'otp');
    return { required: true, kind: userInputs.length > 0 ? 'login' : 'password', fields };
  }

  if (otpInputs.length > 0) {
    for (const o of otpInputs) register(o, 'otp');
    return { required: true, kind: 'otp', fields };
  }

  if (extraMatched || (authUrl && inputs.length > 0)) {
    for (const el of inputs.slice(0, 5)) {
      const t = (el.type || 'text').toLowerCase();
      register(el, t === 'email' ? 'email' : 'text');
    }
    if (fields.length > 0) {
      return { required: true, kind: 'other', fields };
    }
  }

  return { required: false, kind: null, fields: [] };
`,
) as (args: { extraSelectors: string[]; url: string; useShadow: boolean }) => AuthScanResult;

export interface FillAuthArgs {
  values: Record<string, string>;
  action: 'submit' | 'click';
  clickSelector?: string;
  useShadow: boolean;
}

export const FILL_AUTH_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const { values, action, clickSelector, useShadow } = args;
  let filledCount = 0;
  let lastEl = null;
  for (const [id, val] of Object.entries(values || {})) {
    const els = evwtQueryAllDeep(document, '[data-evwt-auth-id="' + id.replace(/"/g, '\\\\"') + '"]', useShadow);
    const el = els[0];
    if (!el) continue;
    el.focus();
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    lastEl = el;
    filledCount += 1;
  }

  let submitted = false;
  if (action === 'click' && clickSelector) {
    const btn = evwtQueryAllDeep(document, clickSelector, useShadow).find(evwtIsVisible);
    if (btn) {
      btn.click();
      submitted = true;
    }
  }
  if (!submitted && action === 'submit') {
    const btnSels = [
      'button[type="submit"]',
      'input[type="submit"]',
      'button[aria-label*="Sign in" i]',
      'button[aria-label*="Log in" i]',
      'button[aria-label*="Verify" i]',
      'button[aria-label*="Continue" i]'
    ];
    for (const sel of btnSels) {
      const btn = evwtQueryAllDeep(document, sel, useShadow).find((b) => evwtIsVisible(b) && !b.disabled);
      if (btn) {
        btn.click();
        submitted = true;
        break;
      }
    }
    if (!submitted && lastEl && lastEl.form && typeof lastEl.form.requestSubmit === 'function') {
      lastEl.form.requestSubmit();
      submitted = true;
    }
  }
  return { filledCount, submitted };
`,
) as (args: FillAuthArgs) => { filledCount: number; submitted: boolean };

export type PickElementTarget = 'response' | 'input';

export interface PickElementArgs {
  x: number;
  y: number;
  target: PickElementTarget;
  ignoreSelectors: string[];
  useShadow: boolean;
}

export interface PickElementEvalResult {
  found: boolean;
  selector?: string;
  previewText?: string;
  matchCount?: number;
  frame?: string | null;
  inShadowDom?: boolean;
  tagName?: string;
  error?: string;
}

export const PICK_ELEMENT_FN = new Function(
  'args',
  `${DOM_HELPERS_JS}
  const x = Number(args && args.x);
  const y = Number(args && args.y);
  const target = args && args.target === 'input' ? 'input' : 'response';
  const ignoreSelectors = Array.isArray(args && args.ignoreSelectors) ? args.ignoreSelectors : [];
  const useShadow = args && args.useShadow !== false;

  const EVWT_NON_TEXT_INPUT_TYPES = new Set([
    'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
  ]);
  const EVWT_INLINE_TAGS = new Set(['SPAN', 'A', 'STRONG', 'B', 'EM', 'I', 'CODE', 'MARK', 'SMALL', 'SUB', 'SUP']);
  const EVWT_LEAF_BLOCK_TAGS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'PRE', 'BLOCKQUOTE']);
  const EVWT_BLOCK_TAGS = new Set([
    'DIV', 'SECTION', 'ARTICLE', 'P', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  ]);
  const EVWT_STOP_TAGS = new Set(['BODY', 'HTML', 'MAIN']);
  const EVWT_BAD_RESP_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'NAV', 'HEADER', 'FOOTER']);
  const EVWT_SEMANTIC_CLASS_RE = /prose|markdown|assistant|response|answer|reply|message|bot|chat|content|bubble|output|result|model-response|claude|composer|prompt|editor|input/i;
  const EVWT_TIER1_CLASS_RE = /(?:^|[-_])(prose|markdown|response|answer|reply|assistant|bot|message[-_]?body|message[-_]?content|chat[-_]?message|ai[-_]?message)(?:$|[-_])/i;
  const EVWT_EPHEMERAL_CLASSES = new Set([
    'active', 'focus', 'focused', 'hover', 'selected', 'open', 'show', 'hidden', 'loading', 'streaming',
    'dark', 'light', 'visible', 'disabled', 'checked', 'expanded', 'collapsed', 'current', 'selected-item',
    'truncate', 'sr-only', 'flex', 'inline-flex', 'grid', 'inline-grid', 'block', 'inline-block', 'inline',
    'relative', 'absolute', 'fixed', 'sticky', 'static', 'grow', 'shrink', 'container', 'group', 'peer',
  ]);
  const EVWT_TAILWIND_PREFIX_RE = /^(?:animate|transition|duration|ease|delay|overflow|whitespace|break|bg|border|rounded|font|leading|tracking|items|justify|self|place|shrink|grow|flex|grid|col|row|gap|space|p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|ms|me|w|h|min-w|max-w|min-h|max-h|size|z|opacity|cursor|pointer-events|select|outline|ring|top|bottom|left|right|inset|order|aspect|object|align|float|clear|list|decoration|underline|line-clamp|will-change|transform|scale|rotate|translate|skew|origin|fill|stroke|mix-blend|backdrop|blur|filter|drop-shadow)-/i;
  const EVWT_TAILWIND_EXACT_UTIL_RE = /^(?:shadow-(?:2xs|xs|sm|md|lg|xl|2xl|inner|none|inherit|current|transparent|black|white|[a-z]+-\d{2,3})|content-(?:none|center|start|end|between|around|evenly|stretch|normal|baseline|auto)|text-(?:2xs|xs|sm|base|lg|[2-9]?xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|current|transparent|inherit|black|white|[a-z]+-\d{2,3}))$/i;
  const EVWT_STABLE_DATA_ATTRS = [
    'data-message-author-role', 'data-message-role', 'data-author', 'data-role',
    'data-testid', 'data-test-id', 'data-cy', 'data-component', 'data-slot', 'data-name',
  ];
  const EVWT_PRIORITY_DATA_ATTRS = [
    'data-message-author-role', 'data-message-role', 'data-author', 'data-role',
  ];

  function evwtCssEscape(val) {
    const s = String(val == null ? '' : val);
    if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(s);
    }
    return s.replace(/([!"#$%&'()*+,.\\/:;<=>?@[\\]^\\\`{|}~\\s])/g, '\\\\$1');
  }

  function evwtEscapeAttrVal(val) {
    return String(val == null ? '' : val).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  }

  function evwtTruncate(text, maxLen) {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, Math.max(1, maxLen - 3)).trimEnd() + '...';
  }

  function evwtIsStableId(id, tgt) {
    if (!id || typeof id !== 'string') return false;
    if (id.length > 60 || /\\s/.test(id)) return false;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(id)) return false;
    if (/-[a-f0-9]{6,}/i.test(id)) return false;
    if (id.includes('_r_') || /^:r.*:$/.test(id)) return false;
    if (/\\d{3,}/.test(id)) return false;
    if (tgt === 'response' && /(?:msg|message|turn|item|row|node|id)[-_]?\\d+/i.test(id)) return false;
    return true;
  }

  function evwtHasMixedHashSuffix(cls) {
    const idx = Math.max(cls.lastIndexOf('_'), cls.lastIndexOf('-'));
    if (idx < 0 || idx === cls.length - 1) return false;
    const suffix = cls.slice(idx + 1);
    if (suffix.length < 6) return false;
    if (/[a-zA-Z]/.test(suffix) && /\\d/.test(suffix)) return true;
    if (/^[0-9a-f]{6,}$/i.test(suffix)) return true;
    return false;
  }

  function evwtIsStableClass(cls) {
    if (!cls || typeof cls !== 'string') return false;
    if (cls.length < 2 || cls.length > 60) return false;
    if (/[:\\[\\]\\/!]/.test(cls)) return false;
    if (/^css-[a-z0-9]{5,}$/i.test(cls)) return false;
    if (/^sc-[a-zA-Z0-9]{5,}$/.test(cls)) return false;
    if (evwtHasMixedHashSuffix(cls)) return false;
    if (/^_r_/.test(cls) || /\\d{3,}/.test(cls)) return false;
    if (/(?:msg|message|turn|item|row|node|id)[-_]?\\d+/i.test(cls)) return false;
    const lower = cls.toLowerCase();
    if (EVWT_EPHEMERAL_CLASSES.has(lower)) return false;
    if (EVWT_TAILWIND_EXACT_UTIL_RE.test(lower)) return false;
    if (EVWT_TAILWIND_PREFIX_RE.test(lower) && !EVWT_TIER1_CLASS_RE.test(cls)) return false;
    if (/^(?:border|rounded|shadow|underline|italic|bold|normal|uppercase|lowercase|capitalize)$/i.test(lower)) return false;
    return true;
  }

  function evwtIsSemanticClass(cls) {
    return evwtIsStableClass(cls) && EVWT_SEMANTIC_CLASS_RE.test(cls);
  }

  function evwtIsStableDataVal(attrName, val) {
    if (!val || typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > 80) return false;
    if (/[\\x00-\\x1F"\\r\\n]/.test(trimmed)) return false;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(trimmed)) return false;
    if (/\\d{3,}/.test(trimmed)) return false;
    if ((attrName === 'data-testid' || attrName === 'data-test-id') && /(?:msg|message|turn|item|row|node|id)[-_]?\\d+/i.test(trimmed)) {
      return false;
    }
    return true;
  }

  function evwtGetStableClasses(el) {
    const out = [];
    if (!el || !el.classList) return out;
    for (const cls of el.classList) {
      if (evwtIsStableClass(cls)) out.push(cls);
    }
    return out;
  }

  function evwtBuildFrameSelector(frameEl, ownerRoot) {
    const id = frameEl.getAttribute('id') || '';
    if (evwtIsStableId(id, 'input')) {
      return 'iframe#' + evwtCssEscape(id);
    }
    const name = frameEl.getAttribute('name') || '';
    if (name && name.length <= 60 && !/[\\x00-\\x1F"\\r\\n]/.test(name)) {
      const sel = 'iframe[name="' + evwtEscapeAttrVal(name) + '"]';
      try {
        if (ownerRoot.querySelectorAll(sel).length === 1) return sel;
      } catch (_) {}
    }
    const testId = frameEl.getAttribute('data-testid') || '';
    if (evwtIsStableDataVal('data-testid', testId)) {
      const sel = 'iframe[data-testid="' + evwtEscapeAttrVal(testId) + '"]';
      try {
        if (ownerRoot.querySelectorAll(sel).length === 1) return sel;
      } catch (_) {}
    }
    const title = frameEl.getAttribute('title') || '';
    if (title && title.length <= 80 && !/[\\x00-\\x1F"\\r\\n]/.test(title)) {
      const sel = 'iframe[title="' + evwtEscapeAttrVal(title) + '"]';
      try {
        if (ownerRoot.querySelectorAll(sel).length === 1) return sel;
      } catch (_) {}
    }
    const parent = frameEl.parentElement;
    if (parent) {
      let idx = 0;
      let total = 0;
      for (const ch of parent.children) {
        if ((ch.tagName || '').toUpperCase() === 'IFRAME') {
          total += 1;
          if (ch === frameEl) idx = total;
        }
      }
      if (total > 1 && idx > 0) return 'iframe:nth-of-type(' + idx + ')';
    }
    return 'iframe';
  }

  // Coordinate descent across same-origin iframes and open shadow roots
  let doc = document;
  let curRoot = document;
  let localX = x;
  let localY = y;
  let inShadowDom = false;
  const frameChain = [];
  let hitEl = null;
  let pendingEl = null;

  for (let hop = 0; hop < 12; hop++) {
    let el = pendingEl;
    pendingEl = null;
    if (!el) {
      if (!curRoot || typeof curRoot.elementFromPoint !== 'function') break;
      el = curRoot.elementFromPoint(localX, localY);
    }
    if (!el) break;
    if (el === hitEl) break;
    hitEl = el;
    const elTag = (el.tagName || '').toUpperCase();
    if (elTag === 'IFRAME') {
      let childDoc = null;
      try {
        childDoc = el.contentDocument;
      } catch (_) {
        return { found: false, error: 'Cannot inspect cross-origin iframe' };
      }
      if (!childDoc) {
        return { found: false, error: 'Cannot inspect cross-origin iframe' };
      }
      frameChain.push(evwtBuildFrameSelector(el, curRoot));
      const rect = el.getBoundingClientRect();
      const style = (el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView.getComputedStyle(el) : window.getComputedStyle(el));
      const borderLeft = parseFloat(style && style.borderLeftWidth) || 0;
      const borderTop = parseFloat(style && style.borderTopWidth) || 0;
      localX = localX - rect.left - borderLeft;
      localY = localY - rect.top - borderTop;
      doc = childDoc;
      curRoot = childDoc;
      hitEl = null;
      continue;
    }
    if (useShadow && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
      let srHit = null;
      try {
        srHit = el.shadowRoot.elementFromPoint(localX, localY);
      } catch (_) {}
      if (srHit && srHit !== el) {
        inShadowDom = true;
        curRoot = el.shadowRoot;
        pendingEl = srHit;
        continue;
      }
    }
    break;
  }

  if (!hitEl || hitEl === doc.documentElement || hitEl === doc.body) {
    return { found: false, error: 'No element found at that position' };
  }

  function evwtIsPickableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    if (!evwtIsVisible(el)) return false;
    if (el.disabled === true || el.readOnly === true || el.getAttribute('aria-disabled') === 'true') return false;
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    const ceAttr = el.getAttribute('contenteditable');
    const isCE = ceAttr === 'true' || ceAttr === '' || el.isContentEditable === true;
    return (
      tag === 'textarea' ||
      isCE ||
      role === 'textbox' ||
      role === 'searchbox' ||
      role === 'combobox' ||
      (tag === 'input' && !EVWT_NON_TEXT_INPUT_TYPES.has(type))
    );
  }

  function evwtContainsInputBox(el) {
    const inputs = evwtQueryAllDeep(el, 'textarea, [contenteditable="true"]', true);
    return inputs.some(evwtIsVisible);
  }

  function evwtIsStopBoundary(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = (el.tagName || '').toUpperCase();
    if (EVWT_STOP_TAGS.has(tag)) return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'main') return true;
    if (el.id === 'root' || el.id === 'app' || el.id === '__next') return true;
    return false;
  }

  function evwtIsDirectTier1(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (typeof el.matches === 'function' && el.matches(EVWT_ASSISTANT_MSG_SELECTOR)) return true;
    } catch (_) {}
    const tag = (el.tagName || '').toUpperCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'ARTICLE' || role === 'article') return true;
    if (tag.includes('-') && /(?:response|answer|reply|message|markdown)/i.test(tag)) return true;
    if (el.classList) {
      for (const cls of el.classList) {
        if (EVWT_TIER1_CLASS_RE.test(cls)) return true;
      }
    }
    return false;
  }

  function evwtTier1Score(el) {
    let score = 0;
    try {
      if (el.matches && el.matches('[data-message-author-role="assistant"], [data-message-role="assistant"], [data-author="assistant"], [data-role="assistant"], [data-testid="assistant-message"]')) {
        score += 40;
      } else if (el.matches && el.matches(EVWT_ASSISTANT_MSG_SELECTOR)) {
        score += 32;
      }
    } catch (_) {}
    if (el.classList) {
      for (const cls of el.classList) {
        if (/^(?:prose|markdown)$/i.test(cls)) score += 35;
        else if (EVWT_TIER1_CLASS_RE.test(cls)) score += 20;
      }
    }
    const tag = (el.tagName || '').toUpperCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (tag.includes('-') && /(?:response|answer|reply|message|markdown)/i.test(tag)) score += 22;
    if (tag === 'ARTICLE' || role === 'article') score += 16;
    return score;
  }

  function evwtHasStableDescriptor(el, tgt) {
    if (evwtIsStableId(el.id, tgt)) return true;
    for (const attr of EVWT_STABLE_DATA_ATTRS) {
      const val = el.getAttribute(attr);
      if (evwtIsStableDataVal(attr, val)) return true;
    }
    return evwtGetStableClasses(el).length > 0;
  }

  let chosen = null;

  if (target === 'input') {
    let directInput = null;
    let cur = hitEl;
    let highestCE = null;
    while (cur && cur.nodeType === 1) {
      const tag = (cur.tagName || '').toLowerCase();
      if (tag === 'body' || tag === 'html') break;
      if (evwtIsPickableInput(cur)) {
        const ceAttr = cur.getAttribute('contenteditable');
        if (ceAttr === 'true' || ceAttr === '' || cur.isContentEditable === true) {
          highestCE = cur;
        }
        if (!directInput) directInput = cur;
      }
      cur = evwtParentCrossingShadow(cur);
    }
    chosen = highestCE || directInput;
    if (!chosen) {
      // Fallback: inspect hitEl and up to 2 ancestor wrappers for closest pickable input
      const wrappers = [];
      let w = hitEl;
      for (let i = 0; i < 3 && w && w.nodeType === 1; i++) {
        const wt = (w.tagName || '').toUpperCase();
        if (wt === 'BODY' || wt === 'HTML' || wt === 'MAIN') break;
        wrappers.push(w);
        w = evwtParentCrossingShadow(w);
      }
      const query = 'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="searchbox"], [role="combobox"], input';
      let bestDist = Infinity;
      for (const wrap of wrappers) {
        const foundInputs = evwtQueryAllDeep(wrap, query, useShadow).filter(evwtIsPickableInput);
        for (const inp of foundInputs) {
          const r = inp.getBoundingClientRect();
          const dx = localX < r.left ? r.left - localX : localX > r.right ? localX - r.right : 0;
          const dy = localY < r.top ? r.top - localY : localY > r.bottom ? localY - r.bottom : 0;
          const dist = Math.hypot(dx, dy);
          if (dist < bestDist) {
            bestDist = dist;
            chosen = inp;
          }
        }
        if (chosen) break;
      }
    }
    if (!chosen) {
      return { found: false, error: 'No input element found at that position' };
    }
  } else {
    // target === 'response'
    const validCandidates = [];
    let cur = hitEl;
    while (cur && cur.nodeType === 1) {
      if (evwtIsStopBoundary(cur)) break;
      const tag = (cur.tagName || '').toUpperCase();
      if (EVWT_BAD_RESP_TAGS.has(tag)) break;
      if (evwtIsUserMessageElement(cur)) break;
      if (evwtContainsUnignoredUserMessage(cur, ignoreSelectors, true)) break;
      if (evwtContainsInputBox(cur)) break;
      const text = evwtExtractText(cur, ignoreSelectors, []);
      if (text) {
        validCandidates.push({ el: cur, text, len: text.length, tag });
      }
      cur = evwtParentCrossingShadow(cur);
    }
    if (validCandidates.length === 0) {
      return { found: false, error: 'No readable answer text found at that position' };
    }

    // Tier 1: semantic answer containers
    const tier1 = validCandidates.filter((c) => evwtIsDirectTier1(c.el));
    if (tier1.length > 0) {
      const inner = tier1[0];
      let best = inner;
      let bestScore = evwtTier1Score(inner.el);
      for (let i = 1; i < tier1.length; i++) {
        const cand = tier1[i];
        if (cand.len <= inner.len * 1.5) {
          const score = evwtTier1Score(cand.el);
          if (score > bestScore || (score === bestScore && cand.len >= best.len)) {
            best = cand;
            bestScore = score;
          }
        }
      }
      chosen = best.el;
    } else {
      // Tier 2: block container fallback avoiding inline/leaf tags and list explosion
      let picked = null;
      const startIdx = validCandidates.findIndex(
        (c) => !EVWT_INLINE_TAGS.has(c.tag) && !EVWT_LEAF_BLOCK_TAGS.has(c.tag),
      );
      if (startIdx >= 0) {
        picked = validCandidates[startIdx];
        for (let i = startIdx + 1; i < validCandidates.length; i++) {
          const parentCand = validCandidates[i];
          if (EVWT_INLINE_TAGS.has(parentCand.tag) || EVWT_LEAF_BLOCK_TAGS.has(parentCand.tag)) continue;
          let substantialBlocks = 0;
          for (const ch of parentCand.el.children || []) {
            if (!EVWT_BLOCK_TAGS.has((ch.tagName || '').toUpperCase())) continue;
            if (evwtExtractText(ch, ignoreSelectors, []).length >= 15) substantialBlocks += 1;
          }
          if (parentCand.len > picked.len * 3 && picked.len >= 25 && substantialBlocks >= 3) {
            break;
          }
          if (!evwtHasStableDescriptor(picked.el, 'response') && evwtHasStableDescriptor(parentCand.el, 'response')) {
            picked = parentCand;
          } else if (parentCand.len <= picked.len * 1.25 && evwtHasStableDescriptor(parentCand.el, 'response')) {
            const parentSem = evwtGetStableClasses(parentCand.el).some(evwtIsSemanticClass);
            const curSem = evwtGetStableClasses(picked.el).some(evwtIsSemanticClass);
            if (parentSem && !curSem) picked = parentCand;
          }
        }
      }
      // Tier 3: closest non-empty candidate
      chosen = picked ? picked.el : validCandidates[0].el;
    }
  }

  const chosenRoot = typeof chosen.getRootNode === 'function' ? chosen.getRootNode() : doc;
  if (chosenRoot !== doc) {
    inShadowDom = true;
  }

  function evwtSimpleSelectorsForEl(el, tgt) {
    const tag = (el.tagName || '').toLowerCase();
    const items = [];
    const pushItem = (sel, quality) => {
      if (sel && !items.some((x) => x.sel === sel)) items.push({ sel, quality });
    };

    for (const attr of EVWT_PRIORITY_DATA_ATTRS) {
      const val = el.getAttribute(attr);
      if (evwtIsStableDataVal(attr, val)) {
        pushItem('[' + attr + '="' + evwtEscapeAttrVal(val.trim()) + '"]', 100);
      }
    }
    for (const attr of EVWT_STABLE_DATA_ATTRS) {
      if (EVWT_PRIORITY_DATA_ATTRS.includes(attr)) continue;
      const val = el.getAttribute(attr);
      if (evwtIsStableDataVal(attr, val)) {
        pushItem('[' + attr + '="' + evwtEscapeAttrVal(val.trim()) + '"]', 92);
      }
    }

    const stableClasses = evwtGetStableClasses(el);
    const semanticClasses = stableClasses.filter(evwtIsSemanticClass);
    for (const cls of semanticClasses) {
      const isStrong = /^(?:prose|markdown)$/i.test(cls) || EVWT_TIER1_CLASS_RE.test(cls);
      pushItem('.' + evwtCssEscape(cls), isStrong ? 90 : 80);
    }
    if (semanticClasses.length >= 2) {
      pushItem('.' + semanticClasses.slice(0, 2).map(evwtCssEscape).join('.'), 78);
    }

    if (evwtIsStableId(el.id, tgt)) {
      pushItem('#' + evwtCssEscape(el.id), 85);
    }

    if (tgt === 'input') {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim() && ariaLabel.trim().length <= 60 && !/[\\x00-\\x1F"\\r\\n]/.test(ariaLabel)) {
        pushItem(tag + '[aria-label="' + evwtEscapeAttrVal(ariaLabel.trim()) + '"]', 84);
      }
      const nameAttr = el.getAttribute('name');
      if (nameAttr && nameAttr.trim() && nameAttr.trim().length <= 60 && !/[\\x00-\\x1F"\\r\\n]/.test(nameAttr)) {
        pushItem(tag + '[name="' + evwtEscapeAttrVal(nameAttr.trim()) + '"]', 82);
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && placeholder.trim() && placeholder.trim().length <= 60 && !/[\\x00-\\x1F"\\r\\n]/.test(placeholder)) {
        pushItem(tag + '[placeholder="' + evwtEscapeAttrVal(placeholder.trim()) + '"]', 72);
      }
      const ceAttr = el.getAttribute('contenteditable');
      if (ceAttr === 'true') {
        pushItem(tag + '[contenteditable="true"]', 65);
        pushItem('[contenteditable="true"]', 62);
      }
      if (tag === 'textarea') {
        pushItem(tag, 76);
      } else if (tag === 'input') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        pushItem('input[type="' + evwtEscapeAttrVal(type) + '"]', 58);
      }
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (role === 'textbox' || role === 'searchbox' || role === 'combobox') {
        pushItem('[role="' + role + '"]', 60);
      }
    }

    if (tag.includes('-')) {
      pushItem(tag, tgt === 'response' && /(?:response|answer|reply|message|markdown)/i.test(tag) ? 88 : 66);
    }

    const role = (el.getAttribute('role') || '').toLowerCase();
    if (tgt === 'response' && role === 'article') {
      pushItem('[role="article"]', 74);
    }
    if (tgt === 'response' && tag === 'article') {
      pushItem('article', 70);
    }

    for (const cls of stableClasses) {
      if (!semanticClasses.includes(cls)) {
        pushItem('.' + evwtCssEscape(cls), 55);
      }
    }
    if (semanticClasses.length > 0 && tag && tag !== 'div' && tag !== 'span') {
      pushItem(tag + '.' + evwtCssEscape(semanticClasses[0]), 76);
    }
    return items;
  }

  function evwtVerifyCandidate(selector) {
    let matches = [];
    try {
      matches = evwtQueryAllDeep(doc, selector, useShadow);
    } catch (_) {
      return null;
    }
    if (!matches.includes(chosen)) return null;
    if (target === 'input') {
      const visibleInputs = matches.filter(evwtIsPickableInput);
      if (visibleInputs.length < 1) return null;
      return { valid: true, matchCount: visibleInputs.length, userCount: 0, total: matches.length };
    }
    const visibleNonUser = matches.filter((m) => evwtIsVisible(m) && !evwtIsUserMessageElement(m));
    const visibleUser = matches.filter((m) => evwtIsVisible(m) && evwtIsUserMessageElement(m));
    if (visibleNonUser.length < 1) return null;
    return { valid: true, matchCount: visibleNonUser.length, userCount: visibleUser.length, total: matches.length };
  }

  const candidateList = [];
  const seenCandidates = new Set();
  const addCandidate = (sel, baseQuality) => {
    if (!sel || seenCandidates.has(sel)) return;
    seenCandidates.add(sel);
    const verified = evwtVerifyCandidate(sel);
    if (!verified) return;
    let score = baseQuality;
    if (target === 'response') {
      if (verified.userCount === 0) score += 50;
      else score -= 60;
      if (verified.matchCount <= 20) score += 5;
      else score -= 15;
    } else {
      if (verified.matchCount === 1) score += 50;
      else score -= Math.min(30, (verified.matchCount - 1) * 10);
    }
    // Slight preference for shorter selectors
    score -= Math.min(10, Math.floor(sel.length / 25));
    candidateList.push({ sel, score, matchCount: verified.matchCount });
  };

  const chosenSimples = evwtSimpleSelectorsForEl(chosen, target);
  for (const item of chosenSimples) {
    addCandidate(item.sel, item.quality);
  }

  // Contextual chains stopping at chosen.getRootNode() (never crossing shadow boundary)
  const ancestors = [];
  let anc = chosen.parentElement;
  while (anc && anc.nodeType === 1 && anc !== chosenRoot && anc !== doc.body && anc !== doc.documentElement) {
    if (anc.getRootNode && anc.getRootNode() !== chosenRoot) break;
    const ancSimples = evwtSimpleSelectorsForEl(anc, target).filter((s) => s.quality >= 55);
    if (ancSimples.length > 0) {
      ancestors.push({ el: anc, best: ancSimples[0] });
    }
    if (ancestors.length >= 4) break;
    anc = anc.parentElement;
  }

  const chosenTargets = [
    ...chosenSimples.slice(0, 3),
    { sel: (chosen.tagName || 'div').toLowerCase(), quality: 30 },
  ];
  for (const ancEntry of ancestors) {
    for (const ct of chosenTargets) {
      const combScore = Math.min(ancEntry.best.quality, ct.quality) + (ancEntry.best.quality >= 85 ? 6 : -4);
      addCandidate(ancEntry.best.sel + ' ' + ct.sel, combScore);
      if (ancEntry.el === chosen.parentElement) {
        addCandidate(ancEntry.best.sel + ' > ' + ct.sel, combScore - 2);
      }
    }
  }

  // Structural fallback within chosen.getRootNode()
  if (candidateList.length === 0) {
    const parts = [];
    let node = chosen;
    for (let depth = 0; depth < 4 && node && node.nodeType === 1 && node !== chosenRoot; depth++) {
      if (node === doc.body || node === doc.documentElement) break;
      const t = (node.tagName || '').toLowerCase();
      if (evwtIsStableId(node.id, target)) {
        parts.unshift('#' + evwtCssEscape(node.id));
        break;
      }
      const parent = node.parentElement;
      if (parent && parent.children) {
        let sameTagIdx = 0;
        let sameTagTotal = 0;
        for (const ch of parent.children) {
          if ((ch.tagName || '').toLowerCase() === t) {
            sameTagTotal += 1;
            if (ch === node) sameTagIdx = sameTagTotal;
          }
        }
        parts.unshift(sameTagTotal > 1 ? t + ':nth-of-type(' + sameTagIdx + ')' : t);
      } else {
        parts.unshift(t);
      }
      node = parent;
    }
    if (parts.length > 0) {
      addCandidate(parts.join(' > '), 10);
    }
  }

  if (candidateList.length === 0) {
    return { found: false, error: 'Could not construct a stable selector for that element' };
  }

  candidateList.sort((a, b) => b.score - a.score || a.sel.length - b.sel.length);
  const winner = candidateList[0];

  const previewText =
    target === 'input'
      ? evwtTruncate(
          chosen.value || chosen.textContent || chosen.getAttribute('placeholder') || chosen.getAttribute('aria-label') || '',
          160,
        )
      : evwtTruncate(evwtExtractText(chosen, ignoreSelectors, []), 240);

  return {
    found: true,
    selector: winner.sel,
    previewText,
    matchCount: winner.matchCount,
    frame: frameChain.length > 0 ? frameChain.join(' >> ') : null,
    inShadowDom,
    tagName: (chosen.tagName || '').toLowerCase(),
  };
`,
) as (args: PickElementArgs) => PickElementEvalResult;
