import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Chrome Pilot E2E App</title>
  <style>
    body { margin: 0; padding: 16px; font-family: sans-serif; }
    #wrapper {
      width: 100px; height: 100px;
      display: flex; align-items: center; justify-content: center;
      background: #eee;
    }
    #inner-icon { width: 20px; height: 20px; background: #333; }
    #drag-src, #drop-dst {
      display: inline-block; width: 80px; height: 40px;
      border: 1px solid #333; margin-right: 12px;
    }
  </style>
</head>
<body>
  <label for="search-input">Search</label>
  <input id="search-input" type="text" value="initial" />

  <label for="pw-input">Account Password</label>
  <input id="pw-input" type="password" value="" />

  <label for="role-select">Role</label>
  <select id="role-select">
    <option value="viewer">Viewer</option>
    <option value="admin">Admin</option>
  </select>

  <input id="file-upload" type="file" />
  <div id="upload-status">none</div>

  <input id="hidden-file" type="file" style="display:none" />
  <button id="custom-upload-btn" type="button">Upload Document</button>
  <div id="custom-upload-status">none</div>

  <div id="drag-src" draggable="true">Drag me</div>
  <div id="drop-dst">Drop here</div>
  <div id="drop-status">waiting</div>

  <button id="alert-btn" type="button">Trigger Alert</button>
  <button id="fetch-btn" type="button">Fetch Items</button>
  <button id="err-btn" type="button">Trigger Error</button>
  <div id="items-out">0</div>

  <div id="wrapper"><div id="inner-icon"></div></div>
  <div id="shadow-host"></div>
  <div id="shadow-out">idle</div>
  <button type="button" class="dup-btn" onclick="document.getElementById('dup-out').textContent='first-clicked'">Dup Action</button>
  <button type="button" class="dup-btn" onclick="document.getElementById('dup-out').textContent='second-clicked'">Dup Action</button>
  <div id="dup-out">none</div>
  <a id="dl-link" href="/download" download="report.csv">Export CSV</a>
  <iframe id="child-frame" name="widget" src="/frame" width="160" height="50"></iframe>

  <script>
    const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    sh.innerHTML = '<button id="shadow-btn" type="button">Shadow Action</button>';
    sh.getElementById('shadow-btn').addEventListener('click', () => {
      document.getElementById('shadow-out').textContent = 'shadow-clicked';
    });
    document.getElementById('file-upload').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []).map((f) => f.name);
      document.getElementById('upload-status').textContent = files.join(',');
    });
    document.getElementById('custom-upload-btn').addEventListener('click', () => {
      document.getElementById('hidden-file').click();
    });
    document.getElementById('hidden-file').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []).map((f) => f.name);
      document.getElementById('custom-upload-status').textContent = files.join(',');
    });
    const src = document.getElementById('drag-src');
    const dst = document.getElementById('drop-dst');
    src.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', 'dragged'); });
    dst.addEventListener('dragover', (e) => e.preventDefault());
    dst.addEventListener('drop', (e) => {
      e.preventDefault();
      document.getElementById('drop-status').textContent = 'dropped';
    });
    document.getElementById('alert-btn').addEventListener('click', () => {
      alert('hello from alert');
    });
    document.getElementById('fetch-btn').addEventListener('click', async () => {
      const res = await fetch('/api/items');
      const data = await res.json();
      document.getElementById('items-out').textContent = String(data.length);
    });
    document.getElementById('err-btn').addEventListener('click', async () => {
      console.error('intentional boom');
      await fetch('/api/fail');
    });
  </script>
</body>
</html>`;

function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(['real-1']));
        return;
      }
      if (req.url === '/api/fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'server exploded' }));
        return;
      }
      if (req.url === '/download') {
        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="report.csv"',
        });
        res.end('id,name\n1,alpha\n');
        return;
      }
      if (req.url === '/frame') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><button id="frame-btn">Frame Action</button></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(TEST_HTML);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const textBlock = content.find((c) => c.type === 'text');
  assert.ok(textBlock?.text, 'Expected JSON text block in tool response');
  return JSON.parse(textBlock.text) as Record<string, unknown>;
}

test('e2e: full live Chrome MCP session over stdio', { timeout: 60000 }, async () => {
  const { server: httpServer, baseUrl } = await startTestServer();
  const tempDir = await mkdtemp(join(tmpdir(), 'chrome-pilot-e2e-'));
  const uploadFile = join(tempDir, 'sample.txt');
  const traceZip = join(tempDir, 'trace.zip');
  await writeFile(uploadFile, 'hello chrome pilot', 'utf8');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), 'dist', 'index.js')],
  });
  const client = new Client({ name: 'chrome-pilot-e2e', version: '1.0.0' });

  try {
    await client.connect(transport);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, 30);

    // 1. Launch headless Chrome
    const conn = parseToolJson(
      await client.callTool({
        name: 'browser_connect',
        arguments: { mode: 'launch', headless: true },
      }),
    );
    assert.equal(conn.connected, true);
    assert.equal(conn.kind, 'launched');

    // 2. Start Playwright trace
    const traceStart = parseToolJson(
      await client.callTool({ name: 'trace_control', arguments: { action: 'start' } }),
    );
    assert.equal(traceStart.tracing, true);

    // 3. Navigate
    const nav = parseToolJson(
      await client.callTool({ name: 'navigate', arguments: { url: baseUrl } }),
    );
    assert.equal(nav.ok, true);
    assert.equal(nav.title, 'Chrome Pilot E2E App');

    // 4. Inspect page and grab short @e refs
    const inspect = parseToolJson(
      await client.callTool({ name: 'page_inspect', arguments: {} }),
    );
    const elements = inspect.elements as Array<{
      ref: string;
      id?: string;
      label?: string;
      text?: string;
      inShadow?: boolean;
      suggestedLocator?: string;
    }>;
    const searchEl = elements.find((e) => e.id === 'search-input');
    const pwEl = elements.find((e) => e.id === 'pw-input');
    const shadowBtn = elements.find((e) => e.id === 'shadow-btn');
    const fetchBtn = elements.find((e) => e.id === 'fetch-btn');
    const dupBtns = elements.filter((e) => e.text === 'Dup Action');
    assert.ok(searchEl?.ref, 'Expected search input ref');
    assert.ok(pwEl?.ref, 'Expected password input ref');
    assert.ok(shadowBtn?.ref && shadowBtn.inShadow === true, 'Expected Shadow DOM button ref');
    assert.ok(fetchBtn?.ref, 'Expected fetch button ref');
    assert.equal(dupBtns.length, 2, 'Expected two duplicate buttons');
    assert.ok(dupBtns[0].suggestedLocator?.endsWith('.nth(0)'));
    assert.ok(dupBtns[1].suggestedLocator?.endsWith('.nth(1)'));

    // 4c. Duplicate stale-ref recovery: wipe data-cp-ref on 2nd Dup Action and verify nth(1) recovers cleanly
    await client.callTool({
      name: 'evaluate_js',
      arguments: {
        expression: "() => document.querySelectorAll('.dup-btn')[1].removeAttribute('data-cp-ref')",
      },
    });
    const dupClick = parseToolJson(
      await client.callTool({
        name: 'act_click',
        arguments: { ref: dupBtns[1].ref },
      }),
    );
    assert.equal(dupClick.recoveredFromStaleRef, true);
    const dupOut = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('dup-out').textContent" },
      }),
    );
    assert.equal(dupOut.result, 'second-clicked');

    // 4b. Click inside open Shadow DOM using @e ref
    await client.callTool({
      name: 'act_click',
      arguments: { ref: shadowBtn.ref },
    });
    const shadowOut = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('shadow-out').textContent" },
      }),
    );
    assert.equal(shadowOut.result, 'shadow-clicked');

    // 5. Fill using short refs + clear React-style + password masking
    const fillSearch = parseToolJson(
      await client.callTool({
        name: 'act_fill',
        arguments: { ref: searchEl.ref, value: 'updated-query', clear: true },
      }),
    );
    assert.equal(fillSearch.ok, true);
    assert.equal(fillSearch.masked, false);

    const fillPw = parseToolJson(
      await client.callTool({
        name: 'act_fill',
        arguments: { ref: `@${pwEl.ref}`, value: 'super-secret-123' },
      }),
    );
    assert.equal(fillPw.ok, true);
    assert.equal(fillPw.masked, true);

    // 6. Select dropdown
    const sel = parseToolJson(
      await client.callTool({
        name: 'act_select',
        arguments: { label: 'Role', optionLabel: 'Admin' },
      }),
    );
    assert.deepEqual(sel.selected, ['admin']);

    // 7. File upload (direct input + custom button via filechooser + inline fileContents)
    const up = parseToolJson(
      await client.callTool({
        name: 'act_upload',
        arguments: { selector: '#file-upload', files: [uploadFile] },
      }),
    );
    assert.equal(up.uploadedCount, 1);
    assert.equal(up.strategy, 'direct-input');
    const uploadText = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('upload-status').textContent" },
      }),
    );
    assert.equal(uploadText.result, 'sample.txt');

    const customUp = parseToolJson(
      await client.callTool({
        name: 'act_upload',
        arguments: {
          role: 'button',
          name: 'Upload Document',
          fileContents: [{ name: 'notes.txt', mimeType: 'text/plain', text: 'inline content' }],
        },
      }),
    );
    assert.equal(customUp.strategy, 'filechooser');
    assert.equal(customUp.uploadedCount, 1);
    const customUploadText = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('custom-upload-status').textContent" },
      }),
    );
    assert.equal(customUploadText.result, 'notes.txt');

    // Also test local-file upload on custom button so recording_export records filechooser code
    const customFileUp = parseToolJson(
      await client.callTool({
        name: 'act_upload',
        arguments: {
          role: 'button',
          name: 'Upload Document',
          files: [uploadFile],
        },
      }),
    );
    assert.equal(customFileUp.strategy, 'filechooser');
    assert.equal(customFileUp.uploadedCount, 1);

    // 8. Drag and drop
    const drag = parseToolJson(
      await client.callTool({
        name: 'act_drag',
        arguments: { sourceSelector: '#drag-src', targetSelector: '#drop-dst' },
      }),
    );
    assert.equal(drag.ok, true);
    const dropText = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('drop-status').textContent" },
      }),
    );
    assert.equal(dropText.result, 'dropped');

    // 9. Native alert dialog auto-handled without hanging
    await client.callTool({
      name: 'act_click',
      arguments: { role: 'button', name: 'Trigger Alert' },
    });
    const dialogs = parseToolJson(
      await client.callTool({ name: 'dialog_config', arguments: { action: 'list' } }),
    );
    const dialogList = dialogs.dialogs as Array<{ type: string; message: string; action: string }>;
    assert.equal(dialogList.length, 1);
    assert.equal(dialogList[0].message, 'hello from alert');
    assert.equal(dialogList[0].action, 'accepted');

    // 10. Network mock + stale-ref auto-recovery (simulate SPA re-render removing data-cp-ref)
    await client.callTool({
      name: 'network_mock',
      arguments: {
        action: 'add',
        urlPattern: '**/api/items',
        status: 200,
        body: JSON.stringify(['mocked-a', 'mocked-b']),
      },
    });
    await client.callTool({
      name: 'evaluate_js',
      arguments: { expression: "() => document.getElementById('fetch-btn').removeAttribute('data-cp-ref')" },
    });
    const recoveredClick = parseToolJson(
      await client.callTool({
        name: 'act_click',
        arguments: { ref: fetchBtn.ref },
      }),
    );
    assert.equal(recoveredClick.recoveredFromStaleRef, true);
    const itemsOut = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => document.getElementById('items-out').textContent" },
      }),
    );
    assert.equal(itemsOut.result, '2');

    // 11. Inline diagnostics delta on error button (including failed JSON response body!)
    const errClick = parseToolJson(
      await client.callTool({
        name: 'act_click',
        arguments: { role: 'button', name: 'Trigger Error' },
      }),
    );
    const delta = errClick.diagnostics as {
      newConsoleErrors: Array<{ text: string }>;
      newFailedRequests: Array<{ status?: number; url: string; responseBody?: string }>;
    };
    assert.ok(delta.newConsoleErrors.some((c) => c.text.includes('intentional boom')));
    const failedApi = delta.newFailedRequests.find((r) => r.status === 500 && r.url.includes('/api/fail'));
    assert.ok(failedApi, 'Expected 500 failure for /api/fail');
    assert.ok(failedApi.responseBody?.includes('server exploded'), 'Expected captured 500 response body');

    // 12. Deterministic layout check + verify HUD transitions out of 'working' to 'done'
    const layout = parseToolJson(
      await client.callTool({
        name: 'layout_check',
        arguments: { selector: '#inner-icon', compareToSelector: '#wrapper' },
      }),
    );
    const vp = layout.viewport as { horizontalOverflowPx: number };
    const align = layout.alignment as { centeredHorizontally: boolean; centeredVertically: boolean };
    assert.equal(vp.horizontalOverflowPx, 0);
    assert.equal(align.centeredHorizontally, true);
    assert.equal(align.centeredVertically, true);

    const hudAfterLayout = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: {
          expression: "() => JSON.parse(sessionStorage.getItem('__chromePilotOverlayState') || '{}').statusState",
        },
      }),
    );
    assert.equal(hudAfterLayout.result, 'done', 'HUD status must transition to done after layout_check');

    // 13. Emulate mobile + dark mode
    await client.callTool({
      name: 'emulate',
      arguments: { preset: 'iphone-14', colorScheme: 'dark' },
    });
    const mediaCheck = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: {
          expression:
            "() => ({ w: window.innerWidth, dark: window.matchMedia('(prefers-color-scheme: dark)').matches })",
        },
      }),
    );
    assert.deepEqual(mediaCheck.result, { w: 390, dark: true });

    // 14. Screenshot element (save as baseline for visual_diff)
    const baselinePng = join(tempDir, 'baseline.png');
    const diffPng = join(tempDir, 'diff.png');
    const shot = await client.callTool({
      name: 'screenshot',
      arguments: { selector: '#wrapper', hideOverlay: true, filePath: baselinePng },
    });
    const shotBlocks = shot.content as Array<{ type: string; data?: string; mimeType?: string }>;
    const img = shotBlocks.find((b) => b.type === 'image');
    assert.ok(img?.data && img.data.length > 100);
    assert.equal(img?.mimeType, 'image/png');

    // 14b. visual_diff: identical -> 0% diff, mutated -> >0% diff + diff PNG saved
    const sameDiff = parseToolJson(
      await client.callTool({
        name: 'visual_diff',
        arguments: { baselinePath: baselinePng, selector: '#wrapper' },
      }),
    );
    assert.equal(sameDiff.matches, true);
    assert.equal(sameDiff.diffPercent, 0);

    await client.callTool({
      name: 'evaluate_js',
      arguments: { expression: "() => { document.getElementById('inner-icon').style.background = '#ff0000'; }" },
    });
    const changedDiff = parseToolJson(
      await client.callTool({
        name: 'visual_diff',
        arguments: { baselinePath: baselinePng, selector: '#wrapper', diffOutputPath: diffPng },
      }),
    );
    assert.equal(changedDiff.matches, false);
    assert.ok(Number(changedDiff.diffPercent) > 0);
    assert.ok((await stat(diffPng)).size > 100);

    // 14c. perf_audit
    const perf = parseToolJson(
      await client.callTool({ name: 'perf_audit', arguments: {} }),
    );
    const vitals = perf.webVitals as { domNodes: number };
    const cdpMetrics = perf.cdpMetrics as { jsHeapUsedMB: number };
    assert.ok(vitals.domNodes > 10);
    assert.ok(cdpMetrics.jsHeapUsedMB > 0);

    // 14d. storage_control (masking + save_state / load_state)
    const stateFile = join(tempDir, 'auth-state.json');
    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'set', storage: 'local', key: 'theme', value: 'dark' },
    });
    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'set', storage: 'local', key: 'auth_token', value: 'secret-tok-999' },
    });
    const readStore = parseToolJson(
      await client.callTool({
        name: 'storage_control',
        arguments: { action: 'get', storage: 'local' },
      }),
    );
    const storeEntries = readStore.entries as Record<string, string>;
    assert.equal(storeEntries.theme, 'dark');
    assert.equal(storeEntries.auth_token, '•••');
    assert.equal(readStore.maskedCount, 1);

    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'save_state', filePath: stateFile },
    });
    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'clear', storage: 'local' },
    });
    const restored = parseToolJson(
      await client.callTool({
        name: 'storage_control',
        arguments: { action: 'load_state', filePath: stateFile },
      }),
    );
    assert.equal(restored.localStorageKeysRestored, 2);

    // 15. Stop trace & verify .zip created
    await client.callTool({
      name: 'trace_control',
      arguments: { action: 'stop', filePath: traceZip },
    });
    const zipStat = await stat(traceZip);
    assert.ok(zipStat.size > 1000, 'Expected non-empty Playwright trace zip');

    // 16. Export Playwright test & verify semantic locators + secret masking + error comments
    const exported = parseToolJson(
      await client.callTool({
        name: 'recording_export',
        arguments: { testName: 'e2e smoke' },
      }),
    );
    const spec = exported.playwrightTest as string;
    assert.ok(spec.includes('page.getByLabel("Search")'), 'Should record semantic locator, not data-cp-ref');
    assert.ok(spec.includes('process.env.E2E_ACCOUNT_PASSWORD'), 'Should mask password as env var');
    assert.ok(!spec.includes('super-secret-123'), 'Must never leak raw password');
    assert.ok(spec.includes('[NET FAIL]'));
    assert.ok(spec.includes('[CONSOLE ERROR]'));
    assert.ok(spec.includes(`page.waitForEvent('filechooser')`), 'Custom-button upload must export filechooser code');
    assert.ok(spec.includes('fileChooser.setFiles('));
    assert.ok(!spec.includes('Upload Document"}).setInputFiles('), 'Must never emit setInputFiles on a non-input button');

    // 17. Overlay stays disabled across reload
    await client.callTool({
      name: 'overlay_control',
      arguments: { action: 'disable' },
    });
    await client.callTool({
      name: 'navigate',
      arguments: { action: 'reload' },
    });
    const overlayAfterReload = parseToolJson(
      await client.callTool({
        name: 'evaluate_js',
        arguments: { expression: "() => Boolean(document.getElementById('__chrome-pilot-overlay-host'))" },
      }),
    );
    assert.equal(overlayAfterReload.result, false, 'Overlay should stay disabled after reload');

    // 18. Invalid urlPattern regex returns clean error
    const badRegexRes = await client.callTool({
      name: 'diagnostics_get',
      arguments: { urlPattern: '[invalid' },
    });
    assert.equal(badRegexRes.isError, true);
    const badText = (badRegexRes.content as Array<{ text?: string }>)[0]?.text || '';
    assert.ok(badText.includes('Invalid urlPattern regex'));

    // 19. Iframe discovery in tab_list + inspecting inside iframe
    const tabListRes = parseToolJson(
      await client.callTool({ name: 'tab_list', arguments: {} }),
    );
    const tabs = tabListRes.tabs as Array<{
      frames?: Array<{ name: string; url: string; selectorHint?: string }>;
    }>;
    assert.ok(tabs[0].frames?.some((f) => f.selectorHint === 'iframe#child-frame'));
    const frameInspect = parseToolJson(
      await client.callTool({
        name: 'page_inspect',
        arguments: { frame: 'iframe#child-frame' },
      }),
    );
    const frameEls = frameInspect.elements as Array<{ id?: string }>;
    assert.ok(frameEls.some((e) => e.id === 'frame-btn'));

    // 20. Download tracking via inline diagnostics
    const dlClick = parseToolJson(
      await client.callTool({
        name: 'act_click',
        arguments: { selector: '#dl-link' },
      }),
    );
    const dlDelta = dlClick.diagnostics as {
      newDownloads?: Array<{ suggestedFilename: string; bytes?: number }>;
    };
    assert.ok(dlDelta.newDownloads && dlDelta.newDownloads.length === 1);
    assert.equal(dlDelta.newDownloads[0].suggestedFilename, 'report.csv');
    assert.ok((dlDelta.newDownloads[0].bytes ?? 0) > 0);

    // 21. Cookie control (set, masked get, remove)
    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'set', storage: 'cookies', key: 'prefs', value: 'compact' },
    });
    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'set', storage: 'cookies', key: 'session_token', value: 's3cr3t' },
    });
    const cookiesRes = parseToolJson(
      await client.callTool({
        name: 'storage_control',
        arguments: { action: 'get', storage: 'cookies' },
      }),
    );
    const cookies = cookiesRes.cookies as Array<{ name: string; value: string }>;
    assert.equal(cookies.find((c) => c.name === 'prefs')?.value, 'compact');
    assert.equal(cookies.find((c) => c.name === 'session_token')?.value, '•••');
    assert.equal(cookiesRes.maskedCount, 1);

    await client.callTool({
      name: 'storage_control',
      arguments: { action: 'remove', storage: 'cookies', key: 'prefs' },
    });
    const cookiesAfter = parseToolJson(
      await client.callTool({
        name: 'storage_control',
        arguments: { action: 'get', storage: 'cookies' },
      }),
    );
    const afterList = cookiesAfter.cookies as Array<{ name: string }>;
    assert.equal(afterList.some((c) => c.name === 'prefs'), false);
  } finally {
    await client.close().catch(() => {});
    httpServer.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});
