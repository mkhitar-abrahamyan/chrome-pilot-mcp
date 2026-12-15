# chrome-pilot-mcp

Advanced **Playwright-over-CDP** Chrome MCP server built for AI coding agents.

Unlike raw DevTools wrappers that require extra LLM round-trips for script injection, overlays, and post-action error checks, `chrome-pilot-mcp` handles the browser mechanics server-side:

- **Attach or Launch (with Auto-Discovery):** Connects to your running Chrome over CDP (`CDP_URL`, ports `9222`/`9223`/`9229`, or Chrome's `DevToolsActivePort` file) without closing your browser on exit, with an optional managed Chrome launch fallback (`mode: "launch"` or `"auto"`).
- **Short Element Refs (`@e1`) + Stale-Ref Recovery + Shadow DOM/Iframe Piercing:** `page_inspect` traverses open Shadow DOMs and iframes, stamps compact refs (`e1`, `e2`, …), and caches semantic Playwright locators so actions automatically recover if a SPA re-render wipes a ref.
- **Inline Diagnostics Delta + Failed Response Bodies + Downloads:** `navigate`, `act_click`, `act_fill`, `act_select`, and `act_key` automatically return `{ urlChanged, diagnostics: { newConsoleErrors, newPageErrors, newFailedRequests, newDownloads } }`, including masked response body snippets for `4xx`/`5xx` API errors and captured file downloads.
- **Zero-Call Visual Overlay:** Automatically injects a click-through, closed-Shadow-DOM cursor, ripple, and action HUD via `addInitScript` — persists across reloads and navigations with zero extra LLM calls.
- **Server-Side Playwright Test Recorder & Trace Capture:** Exports runnable `.spec.ts` tests (`recording_export`, masking secrets as `process.env.E2E_*`) and full Playwright `.zip` traces (`trace_control`, viewable in `npx playwright show-trace`).
- **Framework-Safe Inputs, Uploads, Drag & Dialogs:** `act_fill` clears React/Vue/Angular-controlled inputs reliably, `act_upload` / `act_drag` handle files and DnD, and `dialog_config` auto-handles native `alert`/`confirm`/`prompt` so the browser never hangs.
- **Network Mocking, Emulation, Storage, Perf & Visual Diff:** Stub/delay/abort routes (`network_mock`), emulate mobile/dark-mode/3G (`emulate`), inspect/save auth storage (`storage_control`), audit Web Vitals + CDP heap (`perf_audit`), run layout checks (`layout_check`), and diff screenshots (`visual_diff`).

## Quick Start

### Option A: Zero-clone via GitHub (`npx`)
```bash
npx -y github:mkhitar-abrahamyan/chrome-pilot-mcp --doctor
```

### Option B: Local clone & build
```bash
git clone https://github.com/mkhitar-abrahamyan/chrome-pilot-mcp.git
cd chrome-pilot-mcp
npm install
npm run build
node dist/index.js --doctor
```

### Enable Chrome Remote Debugging (for `attach` mode)
Start Chrome with:
```bash
chrome --remote-debugging-port=9222
```
Or enable remote debugging in `chrome://inspect/#remote-debugging`.

## Client Setup

### Claude Code
```bash
claude mcp add chrome-pilot -- npx -y github:mkhitar-abrahamyan/chrome-pilot-mcp
```

### Codex CLI
```bash
codex mcp add chrome-pilot -- npx -y github:mkhitar-abrahamyan/chrome-pilot-mcp
```

### Cursor / Windsurf / Antigravity / VS Code (MCP JSON)
```json
{
  "mcpServers": {
    "chrome-pilot": {
      "command": "npx",
      "args": ["-y", "github:mkhitar-abrahamyan/chrome-pilot-mcp"],
      "env": {
        "CDP_URL": "http://127.0.0.1:9222"
      }
    }
  }
}
```
For a local clone, replace `"command": "npx"` with `"command": "node"` and `"args": ["/path/to/chrome-pilot-mcp/dist/index.js"]`. Set `"CHROME_PILOT_AUTO_LAUNCH": "1"` in `env` if you want it to automatically launch Chrome when no CDP instance is running.

## Tools (26)

| Category | Tools |
| :--- | :--- |
| **Session & Tabs** | `browser_connect`, `tab_list`, `tab_select`, `navigate` |
| **Inspection** | `page_inspect`, `page_snapshot`, `evaluate_js` |
| **Smart Actions** | `act_click`, `act_fill`, `act_select`, `act_key`, `act_wait`, `act_upload`, `act_drag` |
| **Network, Emulation & Storage** | `network_mock`, `diagnostics_get`, `emulate`, `dialog_config`, `storage_control` |
| **Layout, Perf & Visual** | `layout_check`, `perf_audit`, `screenshot`, `visual_diff` |
| **Overlay, Traces & Recording** | `overlay_control`, `trace_control`, `recording_export` |

## Security Notes

- `chrome-pilot-mcp` runs **locally over stdio** and never opens a listening network port.
- Always bind Chrome remote debugging to `127.0.0.1` (never `0.0.0.0`) so other machines on your network cannot control your browser.
- Never commit exported `storageState` JSON files or Playwright `.zip` traces (they may contain session cookies or page data; both are ignored by `.gitignore`).

## License

MIT
