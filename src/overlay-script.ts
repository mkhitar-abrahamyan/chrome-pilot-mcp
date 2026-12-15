/**
 * Self-contained browser overlay script injected via Playwright `addInitScript`
 * (and evaluated on already-open tabs). Uses a closed Shadow DOM so it never
 * leaks styles into the page and is click-through except for the drag grip & fold button.
 *
 * Unlike skill-only overlays, the MCP server drives `window.__chromePilotOverlay.show(...)`
 * automatically before every action — zero extra LLM tool calls required, and it persists
 * automatically across full navigations and reloads.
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
  let targetEl = null;
  let tagEl = null;
  let panelEl = null;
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
            position: fixed; left: 0; top: 0; width: 22px; height: 22px; margin: -3px 0 0 -3px;
            transition: transform 120ms ease-out; will-change: transform; display: none; pointer-events: none;
          }
          .cursor svg { filter: drop-shadow(0 1px 2px rgba(0,0,0,.65)); }
          .target {
            position: fixed; border: 2px solid #ff3b30; background: rgba(255,59,48,.12);
            border-radius: 4px; display: none; transition: all 100ms ease-out; pointer-events: none;
          }
          .target.hover { border-color: #0a84ff; background: rgba(10,132,255,.10); border-style: dashed; }
          .target.fill, .target.focus { border-color: #30d158; background: rgba(48,209,88,.12); }
          .target.key { border-color: #bf5af2; background: rgba(191,90,242,.12); }
          .tag {
            position: absolute; left: -2px; top: -22px; max-width: 340px; padding: 2px 6px;
            font-size: 11px; line-height: 16px; color: #fff; background: #ff3b30; border-radius: 3px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
          }
          .target.hover .tag { background: #0a84ff; }
          .target.fill .tag, .target.focus .tag { background: #30d158; color: #000; }
          .target.key .tag { background: #bf5af2; }
          .ripple {
            position: fixed; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%;
            border: 3px solid #ff3b30; animation: cp-rip 650ms ease-out forwards; pointer-events: none;
          }
          @keyframes cp-rip { to { transform: scale(4); opacity: 0; } }
          .panel {
            position: fixed; right: 12px; bottom: 12px; width: 340px; max-height: 36vh;
            background: rgba(18,18,22,.90); color: #e8e8ea; border: 1px solid rgba(255,255,255,.12);
            border-radius: 8px; padding: 7px 10px; font-size: 11px; line-height: 16px;
            box-shadow: 0 6px 20px rgba(0,0,0,.45); pointer-events: none;
          }
          .bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
          .title { display: flex; align-items: center; gap: 6px; font-weight: 600; color: #9ecbff; pointer-events: auto; cursor: grab; user-select: none; }
          .btn {
            pointer-events: auto; cursor: pointer; border: 0; background: rgba(255,255,255,.10);
            color: #e8e8ea; border-radius: 4px; padding: 1px 6px; font-size: 11px;
          }
          .btn:hover { background: rgba(255,255,255,.20); }
          .panel.collapsed .log { display: none; }
          .panel.collapsed .bar { margin-bottom: 0; }
          .row { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .row b { color: #ff9f0a; font-weight: 600; }
          .row.click b { color: #ff453a; }
          .row.fill b { color: #30d158; }
          .row.hover b { color: #64d2ff; }
          .row.key b { color: #bf5af2; }
          .row.nav b { color: #ffd60a; }
          .row.err b { color: #ff453a; }
        </style>
        <div class="target" id="target"><div class="tag" id="tag"></div></div>
        <div class="cursor" id="cursor">
          <svg width="22" height="22" viewBox="0 0 24 24">
            <path d="M3 2l7 19 3-8 8-3z" fill="#fff" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/>
          </svg>
        </div>
        <div class="panel" id="panel">
          <div class="bar">
            <span class="title" id="grip">⠿ Chrome Pilot</span>
            <button class="btn" id="fold" title="Collapse">–</button>
          </div>
          <div class="log" id="log"></div>
        </div>
      \`;

      cursorEl = root.getElementById('cursor');
      targetEl = root.getElementById('target');
      tagEl = root.getElementById('tag');
      panelEl = root.getElementById('panel');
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
      saveState({ lines: [] });
      renderLines([]);
    },
    note(text) {
      if (!ensureMounted()) return;
      pushLine('nav', String(text || ''));
    },
    showAction(kind, rect, label) {
      if (!ensureMounted()) return;
      pushLine(kind, label || '');
      if (rect && typeof rect.x === 'number') {
        dodgeRect(rect);
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        if (cursorEl) {
          cursorEl.style.display = 'block';
          cursorEl.style.transform = 'translate(' + cx + 'px,' + cy + 'px)';
        }
        if (targetEl && tagEl) {
          targetEl.className = 'target ' + kind;
          targetEl.style.display = 'block';
          targetEl.style.left = rect.x + 'px';
          targetEl.style.top = rect.y + 'px';
          targetEl.style.width = Math.max(4, rect.width) + 'px';
          targetEl.style.height = Math.max(4, rect.height) + 'px';
          tagEl.textContent = kind.toUpperCase() + (label ? ' ' + label : '');
        }
        if (kind === 'click' || kind === 'dblclick') {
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
        }, 1600);
      }
    }
  };

  ensureMounted();
})();`;
