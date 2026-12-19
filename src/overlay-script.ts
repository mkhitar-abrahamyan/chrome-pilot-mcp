/**
 * Self-contained browser overlay script injected via Playwright `addInitScript`
 * (and evaluated immediately on already-open tabs). Uses a closed Shadow DOM so it never
 * leaks styles into the page and is click-through except for the drag grip & fold button.
 *
 * Shows:
 * - A high-contrast, smoothly gliding AI mouse cursor with a floating action badge (CLICK, TYPE, UPLOAD, etc.)
 * - Target highlight box + crosshair + click ripple
 * - A compact HUD panel with a live pulsing status banner ("Looking for...", "Clicking...", "Done", "Failed")
 *   and timestamped action history.
 */
export const OVERLAY_INIT_SCRIPT = `(() => {
  if (window.__chromePilotOverlay) {
    window.__chromePilotOverlay.enable();
    return;
  }

  const MAX_LOG = 8;
  const HOST_ID = '__chrome-pilot-overlay-host';
  const STATE_KEY = '__chromePilotOverlayState';

  const loadState = () => {
    try {
      return JSON.parse(sessionStorage.getItem(STATE_KEY) || '{}');
    } catch {
      return {};
    }
  };
  const saveState = (patch) => {
    try {
      const next = Object.assign(loadState(), patch);
      sessionStorage.setItem(STATE_KEY, JSON.stringify(next));
    } catch {}
  };

  let host = null;
  let root = null;
  let cursorEl = null;
  let cursorBadgeEl = null;
  let targetEl = null;
  let tagEl = null;
  let panelEl = null;
  let statusDotEl = null;
  let statusTextEl = null;
  let logEl = null;
  let hideTimer = null;
  let enabled = !loadState().disabled;

  const ensureMounted = () => {
    if (!enabled) return false;
    if (host && document.documentElement.contains(host)) return true;

    const mount = () => {
      if (!enabled || (host && document.documentElement.contains(host))) return;
      const parent = document.documentElement || document.body;
      if (!parent) return;

      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();

      host = document.createElement('div');
      host.id = HOST_ID;
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = \`
        <style>
          * { box-sizing: border-box; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
          .cursor {
            position: fixed; left: 0; top: 0; width: 28px; height: 28px; margin: -3px 0 0 -3px;
            transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
            will-change: transform; display: none; pointer-events: none; z-index: 3;
          }
          .cursor svg {
            filter: drop-shadow(0 0 6px rgba(56,189,248,.85)) drop-shadow(0 2px 3px rgba(0,0,0,.7));
          }
          .cursor-badge {
            position: absolute; left: 22px; top: 18px;
            padding: 2px 7px; border-radius: 999px;
            font-size: 10px; font-weight: 700; letter-spacing: .04em;
            color: #fff; background: #0ea5e9;
            box-shadow: 0 2px 8px rgba(0,0,0,.45);
            white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis;
          }
          .cursor-badge.click, .cursor-badge.dblclick { background: #ff3b30; }
          .cursor-badge.fill, .cursor-badge.focus { background: #16a34a; }
          .cursor-badge.upload { background: #f59e0b; color: #111; }
          .cursor-badge.drag { background: #8b5cf6; }
          .cursor-badge.key { background: #a855f7; }
          .cursor-badge.hover { background: #0284c7; }
          .target {
            position: fixed; border: 2.5px solid #ff3b30; background: rgba(255,59,48,.14);
            border-radius: 5px; display: none; transition: all 140ms ease-out;
            pointer-events: none; z-index: 2;
            box-shadow: 0 0 0 3px rgba(255,59,48,.22);
          }
          .target.hover { border-color: #0a84ff; background: rgba(10,132,255,.12); border-style: dashed; box-shadow: 0 0 0 3px rgba(10,132,255,.18); }
          .target.fill, .target.focus { border-color: #22c55e; background: rgba(34,197,94,.14); box-shadow: 0 0 0 3px rgba(34,197,94,.20); }
          .target.upload { border-color: #f59e0b; background: rgba(245,158,11,.15); box-shadow: 0 0 0 3px rgba(245,158,11,.22); }
          .target.drag { border-color: #8b5cf6; background: rgba(139,92,246,.15); box-shadow: 0 0 0 3px rgba(139,92,246,.22); }
          .target.key { border-color: #a855f7; background: rgba(168,85,247,.14); box-shadow: 0 0 0 3px rgba(168,85,247,.20); }
          .tag {
            position: absolute; left: -2px; top: -24px; max-width: 340px; padding: 2px 7px;
            font-size: 11px; font-weight: 600; line-height: 16px; color: #fff; background: #ff3b30; border-radius: 4px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            box-shadow: 0 2px 6px rgba(0,0,0,.35);
          }
          .target.hover .tag { background: #0a84ff; }
          .target.fill .tag, .target.focus .tag { background: #16a34a; }
          .target.upload .tag { background: #f59e0b; color: #111; }
          .target.drag .tag { background: #8b5cf6; }
          .target.key .tag { background: #a855f7; }
          .ripple {
            position: fixed; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%;
            border: 3px solid #ff3b30; animation: cp-rip 700ms ease-out forwards; pointer-events: none; z-index: 2;
          }
          @keyframes cp-rip { to { transform: scale(4.2); opacity: 0; } }
          @keyframes cp-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(.85); } }
          .panel {
            position: fixed; right: 12px; bottom: 12px; width: 360px; max-height: 38vh;
            background: rgba(15,17,23,.93); color: #e8e8ea; border: 1px solid rgba(148,163,184,.25);
            border-radius: 10px; padding: 8px 10px; font-size: 11px; line-height: 16px;
            box-shadow: 0 8px 24px rgba(0,0,0,.5); pointer-events: none; z-index: 4;
          }
          .bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; }
          .title { display: flex; align-items: center; gap: 6px; font-weight: 700; color: #7dd3fc; pointer-events: auto; cursor: grab; user-select: none; }
          .btn {
            pointer-events: auto; cursor: pointer; border: 0; background: rgba(255,255,255,.10);
            color: #e8e8ea; border-radius: 4px; padding: 1px 6px; font-size: 11px;
          }
          .btn:hover { background: rgba(255,255,255,.22); }
          .status-row {
            display: flex; align-items: center; gap: 7px;
            padding: 4px 7px; margin-bottom: 5px; border-radius: 6px;
            background: rgba(255,255,255,.06); font-size: 11px;
          }
          .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #38bdf8; }
          .dot.working { background: #f59e0b; animation: cp-pulse 900ms infinite; }
          .dot.acting { background: #38bdf8; animation: cp-pulse 600ms infinite; }
          .dot.done { background: #22c55e; }
          .dot.error { background: #ef4444; }
          .status-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #f8fafc; font-weight: 600; }
          .panel.collapsed .log { display: none; }
          .panel.collapsed .bar { margin-bottom: 4px; }
          .panel.collapsed .status-row { margin-bottom: 0; }
          .row { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .row b { color: #ff9f0a; font-weight: 600; }
          .row.click b, .row.dblclick b { color: #ff453a; }
          .row.fill b { color: #4ade80; }
          .row.upload b { color: #fbbf24; }
          .row.drag b { color: #a78bfa; }
          .row.hover b { color: #38bdf8; }
          .row.key b { color: #c084fc; }
          .row.nav b { color: #facc15; }
          .row.err b { color: #f87171; }
        </style>
        <div class="target" id="target"><div class="tag" id="tag"></div></div>
        <div class="cursor" id="cursor">
          <svg width="28" height="28" viewBox="0 0 24 24">
            <path d="M3 2l7 19 3-8 8-3z" fill="#ffffff" stroke="#0f172a" stroke-width="1.6" stroke-linejoin="round"/>
          </svg>
          <div class="cursor-badge" id="cursor-badge">AI</div>
        </div>
        <div class="panel" id="panel">
          <div class="bar">
            <span class="title" id="grip">⠿ Chrome Pilot AI</span>
            <button class="btn" id="fold" title="Collapse">–</button>
          </div>
          <div class="status-row">
            <span class="dot" id="status-dot"></span>
            <span class="status-text" id="status-text">Ready</span>
          </div>
          <div class="log" id="log"></div>
        </div>
      \`;

      cursorEl = root.getElementById('cursor');
      cursorBadgeEl = root.getElementById('cursor-badge');
      targetEl = root.getElementById('target');
      tagEl = root.getElementById('tag');
      panelEl = root.getElementById('panel');
      statusDotEl = root.getElementById('status-dot');
      statusTextEl = root.getElementById('status-text');
      logEl = root.getElementById('log');
      const grip = root.getElementById('grip');
      const fold = root.getElementById('fold');

      const saved = loadState();
      if (saved.collapsed) {
        panelEl.classList.add('collapsed');
        fold.textContent = '+';
      }
      if (Array.isArray(saved.lines)) {
        renderLines(saved.lines);
      }
      if (saved.statusText) {
        applyStatus(saved.statusState || 'idle', saved.statusText);
      }

      fold.addEventListener('click', () => {
        const collapsed = panelEl.classList.toggle('collapsed');
        fold.textContent = collapsed ? '+' : '–';
        saveState({ collapsed });
      });

      let dragging = false;
      let startX = 0, startY = 0, origLeft = 0, origTop = 0;
      grip.addEventListener('pointerdown', (e) => {
        dragging = true;
        const r = panelEl.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origLeft = r.left;
        origTop = r.top;
        panelEl.style.right = 'auto';
        panelEl.style.bottom = 'auto';
        panelEl.style.left = origLeft + 'px';
        panelEl.style.top = origTop + 'px';
        grip.setPointerCapture(e.pointerId);
      });
      grip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        panelEl.style.left = Math.max(4, origLeft + (e.clientX - startX)) + 'px';
        panelEl.style.top = Math.max(4, origTop + (e.clientY - startY)) + 'px';
      });
      grip.addEventListener('pointerup', () => { dragging = false; });

      parent.appendChild(host);
    };

    if (document.documentElement) {
      mount();
      return true;
    }
    document.addEventListener('DOMContentLoaded', mount, { once: true });
    return false;
  };

  const applyStatus = (state, text) => {
    if (statusDotEl) statusDotEl.className = 'dot ' + (state || 'idle');
    if (statusTextEl) statusTextEl.textContent = String(text || 'Ready');
  };

  const renderLines = (items) => {
    if (!logEl) return;
    logEl.innerHTML = '';
    for (const item of items.slice(-MAX_LOG)) {
      const div = document.createElement('div');
      div.className = 'row ' + (item.kind || '');
      const b = document.createElement('b');
      b.textContent = '[' + item.time + '] ' + String(item.kind || '').toUpperCase() + ' ';
      div.appendChild(b);
      div.appendChild(document.createTextNode(item.text || ''));
      logEl.appendChild(div);
    }
  };

  const pushLine = (kind, text) => {
    const saved = loadState();
    const lines = Array.isArray(saved.lines) ? saved.lines : [];
    const time = new Date().toLocaleTimeString('en-GB');
    lines.push({ time, kind, text });
    const trimmed = lines.slice(-60);
    saveState({ lines: trimmed });
    renderLines(trimmed);
  };

  const dodgeRect = (rect) => {
    if (!panelEl || !rect) return;
    const p = panelEl.getBoundingClientRect();
    const overlaps = !(
      rect.x + rect.width < p.left ||
      rect.x > p.right ||
      rect.y + rect.height < p.top ||
      rect.y > p.bottom
    );
    if (!overlaps) return;
    if (p.bottom > window.innerHeight / 2) {
      panelEl.style.bottom = 'auto';
      panelEl.style.top = '12px';
    } else {
      panelEl.style.top = 'auto';
      panelEl.style.bottom = '12px';
    }
  };

  window.__chromePilotOverlay = {
    enable() {
      enabled = true;
      saveState({ disabled: false });
      ensureMounted();
    },
    disable() {
      enabled = false;
      saveState({ disabled: true });
      if (host) {
        host.remove();
        host = null;
      }
    },
    clear() {
      saveState({ lines: [], statusState: 'idle', statusText: 'Ready' });
      renderLines([]);
      applyStatus('idle', 'Ready');
    },
    setStatus(state, text, logKind) {
      if (!ensureMounted()) return;
      applyStatus(state, text);
      saveState({ statusState: state, statusText: text });
      if (logKind) {
        pushLine(logKind, String(text || ''));
      }
    },
    note(text) {
      if (!ensureMounted()) return;
      applyStatus('done', String(text || ''));
      saveState({ statusState: 'done', statusText: String(text || '') });
      pushLine('nav', String(text || ''));
    },
    showAction(kind, rect, label) {
      if (!ensureMounted()) return;
      const summary = kind.toUpperCase() + (label ? ' ' + label : '');
      applyStatus('acting', summary);
      saveState({ statusState: 'acting', statusText: summary });
      pushLine(kind, label || '');
      if (rect && typeof rect.x === 'number') {
        dodgeRect(rect);
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        if (cursorEl) {
          cursorEl.style.display = 'block';
          cursorEl.style.transform = 'translate(' + cx + 'px,' + cy + 'px)';
        }
        if (cursorBadgeEl) {
          cursorBadgeEl.className = 'cursor-badge ' + kind;
          cursorBadgeEl.textContent = kind.toUpperCase();
        }
        if (targetEl && tagEl) {
          targetEl.className = 'target ' + kind;
          targetEl.style.display = 'block';
          targetEl.style.left = rect.x + 'px';
          targetEl.style.top = rect.y + 'px';
          targetEl.style.width = Math.max(6, rect.width) + 'px';
          targetEl.style.height = Math.max(6, rect.height) + 'px';
          tagEl.textContent = summary;
        }
        if (kind === 'click' || kind === 'dblclick' || kind === 'upload' || kind === 'drag') {
          const rip = document.createElement('div');
          rip.className = 'ripple';
          rip.style.left = cx + 'px';
          rip.style.top = cy + 'px';
          root.appendChild(rip);
          setTimeout(() => rip.remove(), 700);
        }
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          if (targetEl) targetEl.style.display = 'none';
        }, 2400);
      }
    }
  };

  ensureMounted();
})();`;
