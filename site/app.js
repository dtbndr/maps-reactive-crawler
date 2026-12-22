const PLAY_INTERVAL_MS = 1100;
const COPY_FEEDBACK_MS = 1800;

export const CRAWL_STEPS = Object.freeze([
  Object.freeze({
    id: 'preview-seed',
    revealed: Object.freeze(['cell-0-0']),
    active: Object.freeze(['cell-0-0']),
    status: 'Step 1/5 — Preview & seed (0,0) inside polygon: 1 seed cell queued.',
  }),
  Object.freeze({
    id: 'expand-cardinal',
    revealed: Object.freeze([
      'cell-0-0',
      'cell-0-1',
      'cell-1-0',
      'cell--1-0',
      'cell-0--1',
    ]),
    active: Object.freeze(['cell-0-1', 'cell-1-0', 'cell--1-0', 'cell-0--1']),
    status:
      'Step 2/5 — Reactive N/S/E/W expansion: 4 populated neighbor cells found businesses and queued their neighbors.',
  }),
  Object.freeze({
    id: 'expand-second-ring',
    revealed: Object.freeze([
      'cell-0-0',
      'cell-0-1',
      'cell-1-0',
      'cell--1-0',
      'cell-0--1',
      'cell-1-1',
      'cell-2-0',
      'cell--1--1',
    ]),
    active: Object.freeze(['cell-1-1', 'cell-2-0', 'cell--1--1']),
    status:
      'Step 3/5 — Second ring: (1,1) populated; empty leaves (2,0) and (-1,-1) returned 0 results and halted expansion.',
  }),
  Object.freeze({
    id: 'clip-outside-polygon',
    revealed: Object.freeze([
      'cell-0-0',
      'cell-0-1',
      'cell-1-0',
      'cell--1-0',
      'cell-0--1',
      'cell-1-1',
      'cell-2-0',
      'cell--1--1',
      'cell-0-2',
      'cell--2-0',
      'cell-2-1',
    ]),
    active: Object.freeze(['cell-0-2', 'cell--2-0', 'cell-2-1']),
    status:
      'Step 4/5 — Polygon boundary clip: (0,2), (-2,0), and (2,1) skipped outside polygon before spend.',
  }),
  Object.freeze({
    id: 'cap-stop',
    revealed: Object.freeze([
      'cell-0-0',
      'cell-0-1',
      'cell-1-0',
      'cell--1-0',
      'cell-0--1',
      'cell-1-1',
      'cell-2-0',
      'cell--1--1',
      'cell-0-2',
      'cell--2-0',
      'cell-2-1',
    ]),
    active: Object.freeze([]),
    status:
      'Step 5/5 — 5-cell cap reached: 1 seed + 5 populated cells expanded, 2 empty leaves halted, 3 outside-polygon cells clipped before spend.',
  }),
]);

export function getStepState(index) {
  const numeric = Number.isFinite(index) ? Math.trunc(index) : 0;
  const clamped = Math.max(0, Math.min(CRAWL_STEPS.length - 1, numeric));
  const step = CRAWL_STEPS[clamped];
  return {
    index: clamped,
    total: CRAWL_STEPS.length,
    id: step.id,
    status: step.status,
    revealed: [...step.revealed],
    active: [...step.active],
    isComplete: clamped === CRAWL_STEPS.length - 1,
  };
}

export function nextStepIndex(current) {
  if (!Number.isFinite(current) || current < 0) {
    return 0;
  }
  const idx = Math.trunc(current);
  return idx >= CRAWL_STEPS.length - 1 ? 0 : idx + 1;
}

function copyWithExecCommand(text, doc) {
  if (
    doc &&
    typeof doc.createElement === 'function' &&
    typeof doc.execCommand === 'function' &&
    doc.body &&
    typeof doc.body.appendChild === 'function' &&
    typeof doc.body.removeChild === 'function'
  ) {
    const textarea = doc.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.setAttribute('class', 'sr-copy-buffer');
    doc.body.appendChild(textarea);
    try {
      if (typeof textarea.select === 'function') {
        textarea.select();
      }
      return Boolean(doc.execCommand('copy'));
    } finally {
      doc.body.removeChild(textarea);
    }
  }

  return false;
}

export function initSite(doc, win) {
  if (!doc) {
    return { destroy() {} };
  }

  const w = win ?? (typeof window !== 'undefined' ? window : {});
  const cleanups = [];
  const registerListener = (el, type, fn) => {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(type, fn);
    cleanups.push(() => {
      if (typeof el.removeEventListener === 'function') {
        el.removeEventListener(type, fn);
      }
    });
  };

  // -------------------------------------------------------------------------
  // 1. Polygon crawl stepping / replay
  // -------------------------------------------------------------------------
  const crawlSvg = doc.querySelector('[data-crawl-svg]');
  const crawlCells = [...doc.querySelectorAll('[data-crawl-cell]')];
  const stepBtn = doc.querySelector('[data-crawl-step-btn]');
  const playBtn = doc.querySelector('[data-crawl-play-btn]');
  const resetBtn = doc.querySelector('[data-crawl-reset-btn]');
  const crawlStatus = doc.querySelector('[data-crawl-status]');

  const prefersReducedMotion = Boolean(
    typeof w.matchMedia === 'function' &&
      w.matchMedia('(prefers-reduced-motion: reduce)')?.matches,
  );
  if (crawlSvg && prefersReducedMotion) {
    crawlSvg.setAttribute('data-reduced-motion', 'true');
  }

  let currentStepIndex = CRAWL_STEPS.length - 1;
  let playTimerId = null;

  const stopPlay = () => {
    if (playTimerId !== null) {
      if (typeof w.clearInterval === 'function') {
        w.clearInterval(playTimerId);
      }
      playTimerId = null;
    }
    if (playBtn) {
      playBtn.setAttribute('aria-pressed', 'false');
      playBtn.textContent = 'Play';
    }
  };

  const renderStep = index => {
    const state = getStepState(index);
    currentStepIndex = state.index;
    const revealedSet = new Set(state.revealed);
    const activeSet = new Set(state.active);

    for (const cell of crawlCells) {
      const id = cell.getAttribute('data-crawl-cell');
      const kind = cell.getAttribute('data-cell-kind') ?? 'populated';
      cell.setAttribute('data-cell-state', revealedSet.has(id) ? kind : 'pending');
      if (activeSet.has(id)) {
        cell.setAttribute('data-cell-active', 'true');
      } else {
        cell.removeAttribute('data-cell-active');
      }
    }

    if (crawlStatus) {
      crawlStatus.textContent = state.status;
    }
  };

  // Always start on the completed final step with zero auto-play timer.
  renderStep(currentStepIndex);
  if (playBtn) {
    playBtn.setAttribute('aria-pressed', 'false');
  }

  registerListener(stepBtn, 'click', () => {
    stopPlay();
    renderStep(nextStepIndex(currentStepIndex));
  });

  registerListener(resetBtn, 'click', () => {
    stopPlay();
    renderStep(0);
  });

  registerListener(playBtn, 'click', () => {
    if (playTimerId !== null) {
      stopPlay();
      return;
    }

    if (currentStepIndex >= CRAWL_STEPS.length - 1) {
      renderStep(0);
    }

    if (playBtn) {
      playBtn.setAttribute('aria-pressed', 'true');
      playBtn.textContent = 'Pause';
    }

    if (typeof w.setInterval === 'function') {
      playTimerId = w.setInterval(() => {
        const nextIdx = currentStepIndex + 1;
        if (nextIdx >= CRAWL_STEPS.length - 1) {
          renderStep(CRAWL_STEPS.length - 1);
          stopPlay();
          return;
        }
        renderStep(nextIdx);
      }, PLAY_INTERVAL_MS);
    }
  });

  cleanups.push(stopPlay);

  // -------------------------------------------------------------------------
  // 2. Quickstart MCP / CLI tabs
  // -------------------------------------------------------------------------
  const tabButtons = [...doc.querySelectorAll('[data-tab]')];
  const tabPanels = [...doc.querySelectorAll('[data-tab-panel]')];

  const activateTab = (tabKey, { moveFocus = false } = {}) => {
    for (const btn of tabButtons) {
      const isSelected = btn.getAttribute('data-tab') === tabKey;
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.setAttribute('tabindex', isSelected ? '0' : '-1');
      if (isSelected && moveFocus && typeof btn.focus === 'function') {
        btn.focus();
      }
    }
    for (const panel of tabPanels) {
      panel.hidden = panel.getAttribute('data-tab-panel') !== tabKey;
    }
  };

  if (tabButtons.length > 0) {
    const initialTab =
      tabButtons.find(b => b.getAttribute('aria-selected') === 'true')?.getAttribute('data-tab') ??
      tabButtons[0].getAttribute('data-tab');
    activateTab(initialTab);

    for (let i = 0; i < tabButtons.length; i++) {
      const btn = tabButtons[i];
      const key = btn.getAttribute('data-tab');
      registerListener(btn, 'click', () => activateTab(key));
      registerListener(btn, 'keydown', event => {
        let nextIndex = null;
        if (event.key === 'ArrowRight') {
          nextIndex = (i + 1) % tabButtons.length;
        } else if (event.key === 'ArrowLeft') {
          nextIndex = (i - 1 + tabButtons.length) % tabButtons.length;
        } else if (event.key === 'Home') {
          nextIndex = 0;
        } else if (event.key === 'End') {
          nextIndex = tabButtons.length - 1;
        }
        if (nextIndex !== null) {
          event.preventDefault?.();
          activateTab(tabButtons[nextIndex].getAttribute('data-tab'), { moveFocus: true });
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Clipboard copy buttons
  // -------------------------------------------------------------------------
  const copyButtons = [...doc.querySelectorAll('[data-copy-target]')];
  const copyStatus = doc.querySelector('[data-copy-status]');
  const copyTimers = new Map();
  const originalLabels = new Map();

  const restoreCopyButton = btn => {
    const timerId = copyTimers.get(btn);
    if (timerId !== undefined) {
      if (typeof w.clearTimeout === 'function') {
        w.clearTimeout(timerId);
      }
      copyTimers.delete(btn);
    }
    const original = originalLabels.get(btn);
    if (original !== undefined) {
      btn.textContent = original;
    }
    btn.removeAttribute('data-copied');
  };

  const applyCopyResult = (btn, copied) => {
    restoreCopyButton(btn);
    if (copied) {
      btn.textContent = 'Copied';
      btn.setAttribute('data-copied', 'true');
      if (copyStatus) {
        copyStatus.textContent = 'Copied to clipboard.';
      }
      if (typeof w.setTimeout === 'function') {
        const id = w.setTimeout(() => {
          copyTimers.delete(btn);
          btn.textContent = originalLabels.get(btn) ?? 'Copy';
          btn.removeAttribute('data-copied');
        }, COPY_FEEDBACK_MS);
        copyTimers.set(btn, id);
      }
    } else if (copyStatus) {
      copyStatus.textContent = 'Clipboard unavailable — select and copy manually.';
    }
  };

  for (const btn of copyButtons) {
    originalLabels.set(btn, btn.textContent || 'Copy');
    registerListener(btn, 'click', () => {
      const targetId = btn.getAttribute('data-copy-target');
      const targetEl = targetId ? doc.getElementById(targetId) : null;
      const text = targetEl?.textContent ?? '';
      if (!text) return;

      const clipboard = w?.navigator?.clipboard;
      if (clipboard && typeof clipboard.writeText === 'function') {
        Promise.resolve(clipboard.writeText(text)).then(
          () => applyCopyResult(btn, true),
          () => applyCopyResult(btn, copyWithExecCommand(text, doc)),
        );
      } else {
        applyCopyResult(btn, copyWithExecCommand(text, doc));
      }
    });
  }

  cleanups.push(() => {
    for (const btn of copyButtons) {
      restoreCopyButton(btn);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Sample output Table / Raw CSV toggle
  // -------------------------------------------------------------------------
  const sampleViewButtons = [...doc.querySelectorAll('[data-sample-view]')];
  const samplePanels = [...doc.querySelectorAll('[data-sample-panel]')];

  const activateSampleView = viewKey => {
    for (const btn of sampleViewButtons) {
      const isPressed = btn.getAttribute('data-sample-view') === viewKey;
      btn.setAttribute('aria-pressed', isPressed ? 'true' : 'false');
    }
    for (const panel of samplePanels) {
      panel.hidden = panel.getAttribute('data-sample-panel') !== viewKey;
    }
  };

  if (sampleViewButtons.length > 0) {
    const initialView =
      sampleViewButtons
        .find(b => b.getAttribute('aria-pressed') === 'true')
        ?.getAttribute('data-sample-view') ?? sampleViewButtons[0].getAttribute('data-sample-view');
    activateSampleView(initialView);

    for (const btn of sampleViewButtons) {
      const viewKey = btn.getAttribute('data-sample-view');
      registerListener(btn, 'click', () => activateSampleView(viewKey));
    }
  }

  return {
    destroy() {
      for (const fn of cleanups) {
        fn();
      }
      cleanups.length = 0;
    },
  };
}

if (typeof document !== 'undefined') {
  initSite(document, typeof window !== 'undefined' ? window : undefined);
}
