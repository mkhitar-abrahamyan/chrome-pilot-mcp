import { access, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BrowserManager } from './browser-manager.js';
import {
  dispatchDropzoneFiles,
  extractVirtualizedList,
  humanType,
  scrollPage,
  selectCombobox,
} from './actions.js';
import { checkPageGuards } from './guards.js';
import { validateUploadPaths } from './upload-jail.js';
import {
  describeLocator,
  readFieldMetadata,
  resolveLocatorSmart,
} from './locator.js';
import {
  isSensitiveField,
  isSensitiveKeyName,
  MASK,
  sanitizeUrl,
  toEnvVarName,
} from './masking.js';
import type { ActionFeedback, AriaRole, LocatorSpec } from './types.js';

const locatorSchemaFields = {
  ref: z.string().optional().describe('Short element ref returned by page_inspect (e.g. "e1" or "@e1")'),
  selector: z.string().optional().describe('CSS or Playwright selector'),
  role: z.string().optional().describe('ARIA role (e.g. button, textbox, link, combobox)'),
  name: z.string().optional().describe('Accessible name paired with role'),
  label: z.string().optional().describe('Associated form label text'),
  placeholder: z.string().optional().describe('Input placeholder text'),
  text: z.string().optional().describe('Visible text content'),
  testId: z.string().optional().describe('data-testid attribute value'),
  exact: z.boolean().optional().describe('Require exact text/name match'),
  nth: z.number().int().min(0).optional().describe('0-based index when multiple elements match'),
  frame: z.string().optional().describe('Optional iframe selector to target inside a frame'),
};

function extractLocatorSpec(args: Record<string, unknown>): LocatorSpec {
  return {
    ref: args.ref as string | undefined,
    selector: args.selector as string | undefined,
    role: args.role as AriaRole | undefined,
    name: args.name as string | undefined,
    label: args.label as string | undefined,
    placeholder: args.placeholder as string | undefined,
    text: args.text as string | undefined,
    testId: args.testId as string | undefined,
    exact: args.exact as boolean | undefined,
    nth: args.nth as number | undefined,
    frame: args.frame as string | undefined,
  };
}

function hasAnyLocator(args: Record<string, unknown>): boolean {
  return Boolean(
    args.ref ||
      args.selector ||
      args.role ||
      args.label ||
      args.placeholder ||
      args.text ||
      args.testId,
  );
}

function jsonText(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export function createChromePilotServer(manager = new BrowserManager()): {
  server: McpServer;
  manager: BrowserManager;
} {
  const server = new McpServer({
    name: 'chrome-pilot-mcp',
    version: '0.2.0',
  });

  // 1. browser_connect
  server.tool(
    'browser_connect',
    'Connect to a running Chrome instance over CDP (default http://127.0.0.1:9222) or launch a managed Chrome browser.',
    {
      mode: z
        .enum(['attach', 'launch', 'auto'])
        .optional()
        .describe('attach (default): connect to running Chrome CDP; launch: start managed Chrome; auto: attach if available, else launch'),
      cdpUrl: z.string().optional().describe('CDP endpoint URL (default: CDP_URL env or http://127.0.0.1:9222)'),
      headless: z.boolean().optional().describe('Headless mode when mode is launch/auto (default: false)'),
      channel: z.string().optional().describe('Browser channel when launching (default: chrome)'),
      executablePath: z.string().optional().describe('Custom Chrome/Chromium executable path'),
      overlayEnabled: z.boolean().optional().describe('Enable automatic visual agent overlay (default: true)'),
      userDataDir: z.string().optional().describe('Persistent Chrome profile directory for launch mode'),
      disableOverlay: z.boolean().optional().describe('Skip injecting overlay init script into pages (default: false)'),
      allowedUploadRoots: z.array(z.string()).optional().describe('Restrict act_upload local paths strictly to these directories'),
    },
    async (args) => {
      const result = await manager.connect(args);
      return jsonText({ connected: true, ...result });
    },
  );

  // 2. tab_list
  server.tool(
    'tab_list',
    'List all open Chrome tabs with their tabId, title, URL, active status, and child iframes.',
    {
      includeFrames: z.boolean().optional().describe('Include child iframes per tab (default: true)'),
    },
    async (args) => {
      const tabs = await manager.listTabs(args.includeFrames ?? true);
      return jsonText({ tabs, connection: manager.getConnectionInfo() });
    },
  );

  // 3. tab_select
  server.tool(
    'tab_select',
    'Switch the active tab, open a new tab, or close a tab.',
    {
      action: z.enum(['select', 'open', 'close']).default('select'),
      tabId: z.string().optional().describe('Target tabId for select or close'),
      url: z.string().optional().describe('Optional URL to open when action="open"'),
      force: z.boolean().optional().describe('Allow closing a user-opened tab when action="close"'),
    },
    async (args) => {
      if (args.action === 'open') {
        const entry = await manager.openTab(args.url);
        if (args.url) {
          manager.recorder.record({ kind: 'goto', url: sanitizeUrl(args.url) });
        }
        return jsonText({
          action: 'open',
          tabId: entry.id,
          url: entry.page.url(),
          title: await entry.page.title().catch(() => ''),
        });
      }
      if (args.action === 'close') {
        if (!args.tabId) throw new Error('tabId is required when action="close".');
        const res = await manager.closeTab(args.tabId, args.force ?? false);
        return jsonText({ action: 'close', tabId: args.tabId, ...res });
      }
      if (!args.tabId) throw new Error('tabId is required when action="select".');
      const entry = await manager.selectTab(args.tabId);
      return jsonText({
        action: 'select',
        tabId: entry.id,
        url: entry.page.url(),
        title: await entry.page.title().catch(() => ''),
      });
    },
  );

  // 4. navigate
  server.tool(
    'navigate',
    'Navigate the active (or specified) tab to a URL, or go back/forward/reload, returning inline diagnostics.',
    {
      tabId: z.string().optional(),
      action: z.enum(['goto', 'reload', 'back', 'forward']).default('goto'),
      url: z.string().optional().describe('Target URL when action="goto"'),
      waitUntil: z
        .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
        .optional()
        .describe('Navigation wait condition (default: domcontentloaded)'),
      timeoutMs: z.number().int().min(500).max(120000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const mark = diagnostics.mark();
      const previousUrl = page.url();
      const waitUntil = args.waitUntil ?? 'domcontentloaded';
      const timeout = args.timeoutMs ?? 30000;

      await manager.setOverlayStatus(
        page,
        'working',
        `${args.action === 'goto' ? `Navigating to ${sanitizeUrl(args.url || '')}` : `${args.action}...`}`,
      );

      try {
        if (args.action === 'goto') {
          if (!args.url) throw new Error('url is required when action="goto".');
          await page.goto(args.url, { waitUntil, timeout });
        } else if (args.action === 'reload') {
          await page.reload({ waitUntil, timeout });
        } else if (args.action === 'back') {
          await page.goBack({ waitUntil, timeout });
        } else if (args.action === 'forward') {
          await page.goForward({ waitUntil, timeout });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        await manager.setOverlayStatus(page, 'error', `Navigation failed: ${msg}`, 'err');
        throw err;
      }

      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);
      const currentUrl = page.url();

      if (args.action === 'goto' && args.url) {
        manager.recorder.record({ kind: 'goto', url: sanitizeUrl(currentUrl) }, delta);
      } else if (args.action === 'reload') {
        manager.recorder.record({ kind: 'reload' }, delta);
      }

      await manager.addOverlayNote(page, `${args.action.toUpperCase()} ${sanitizeUrl(currentUrl)}`);

      const feedback: ActionFeedback = {
        ok: true,
        tabId: managed.id,
        url: sanitizeUrl(currentUrl),
        urlChanged: currentUrl !== previousUrl,
        previousUrl: currentUrl !== previousUrl ? sanitizeUrl(previousUrl) : undefined,
        diagnostics: delta,
      };
      return jsonText({ ...feedback, title: await page.title().catch(() => '') });
    },
  );

  // 5. page_inspect (compact, token-efficient semantic element query with Shadow DOM & iframe support)
  server.tool(
    'page_inspect',
    'Inspect matching elements on the page (supports open Shadow DOM piercing and iframes). Returns short @e refs, bounding boxes, masked values, and semantic Playwright locators.',
    {
      tabId: z.string().optional(),
      selector: z
        .string()
        .optional()
        .describe('CSS selector to inspect (default: interactive controls: a, button, input, select, textarea, [role])'),
      query: z.string().optional().describe('Case-insensitive substring filter on text, label, placeholder, aria-label, or testId'),
      frame: z.string().optional().describe('Optional iframe CSS selector to inspect inside a frame'),
      pierceShadow: z.boolean().optional().describe('Traverse open Shadow DOM roots (default: true)'),
      onlyVisible: z.boolean().optional().describe('Only return visible elements (default: true)'),
      noDomMutation: z.boolean().optional().describe('Read-only inspect without stamping data-cp-ref attributes on the live DOM (default: false)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max elements to return (default: 40)'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      await manager.setOverlayStatus(
        managed.page,
        'working',
        args.query ? `Inspecting elements matching "${args.query}"...` : 'Inspecting page elements...',
      );
      let targetFrame = managed.page.mainFrame();
      try {
        if (args.frame) {
          const frameHandle = await managed.page.locator(args.frame).first().elementHandle();
          const contentFrame = frameHandle ? await frameHandle.contentFrame() : null;
          if (!contentFrame) {
            throw new Error(`Could not resolve iframe "${args.frame}".`);
          }
          targetFrame = contentFrame;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        await manager.setOverlayStatus(managed.page, 'error', `Inspect failed: ${msg}`, 'err');
        throw err;
      }

      const selector =
        args.selector ||
        'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [data-testid]';
      const onlyVisible = args.onlyVisible ?? true;
      const pierceShadow = args.pierceShadow ?? true;
      const noDomMutation = args.noDomMutation ?? false;
      const limit = args.limit ?? 40;
      const query = (args.query || '').toLowerCase().trim();
      const frameSelector = args.frame;

      const items = await targetFrame.evaluate(
        ({ sel, visOnly, shadow, maxItems, q, frameSel, readOnlyDom }) => {
          const queryAllDeep = (root: Document | ShadowRoot, css: string): Element[] => {
            const results: Element[] = Array.from(root.querySelectorAll(css));
            if (!shadow) return results;
            const all = root.querySelectorAll('*');
            for (const el of Array.from(all)) {
              if (el.shadowRoot) {
                results.push(...queryAllDeep(el.shadowRoot, css));
              }
            }
            return results;
          };

          // Clear previous refs (including inside open shadow roots)
          for (const prev of queryAllDeep(document, '[data-cp-ref]')) {
            prev.removeAttribute('data-cp-ref');
          }

          const SENSITIVE =
            /\b(pw|pwd|pass|password|passwd|secret|token|otp|pin|ssn|iban|cvv|cvc|api ?key|card ?(number|num|no))\b/i;
          const nodes = queryAllDeep(document, sel);
          const out: Array<Record<string, unknown>> = [];
          let refSeq = 1;

          const buildFallback = (
            tag: string,
            info: {
              testId: string;
              label: string;
              placeholder: string;
              role: string;
              text: string;
              id: string;
              nameAttr: string;
            },
          ): { code: string; spec: Record<string, unknown> } => {
            const prefix = frameSel ? `page.frameLocator(${JSON.stringify(frameSel)})` : 'page';
            const baseSpec: Record<string, unknown> = frameSel ? { frame: frameSel } : {};
            if (info.testId) {
              return {
                code: `${prefix}.getByTestId(${JSON.stringify(info.testId)})`,
                spec: { ...baseSpec, testId: info.testId },
              };
            }
            if (info.label) {
              return {
                code: `${prefix}.getByLabel(${JSON.stringify(info.label)})`,
                spec: { ...baseSpec, label: info.label },
              };
            }
            if (info.placeholder) {
              return {
                code: `${prefix}.getByPlaceholder(${JSON.stringify(info.placeholder)})`,
                spec: { ...baseSpec, placeholder: info.placeholder },
              };
            }
            const implicitRole =
              info.role ||
              (tag === 'button' ? 'button' : tag === 'a' ? 'link' : '');
            if (implicitRole && info.text) {
              return {
                code: `${prefix}.getByRole(${JSON.stringify(implicitRole)}, ${JSON.stringify({ name: info.text })})`,
                spec: { ...baseSpec, role: implicitRole, name: info.text },
              };
            }
            if (info.id) {
              return {
                code: `${prefix}.locator(${JSON.stringify('#' + info.id)})`,
                spec: { ...baseSpec, selector: '#' + info.id },
              };
            }
            if (info.nameAttr) {
              const s = `${tag}[name="${info.nameAttr}"]`;
              return {
                code: `${prefix}.locator(${JSON.stringify(s)})`,
                spec: { ...baseSpec, selector: s },
              };
            }
            if (info.text) {
              return {
                code: `${prefix}.getByText(${JSON.stringify(info.text)})`,
                spec: { ...baseSpec, text: info.text },
              };
            }
            return {
              code: `${prefix}.locator(${JSON.stringify(tag)})`,
              spec: { ...baseSpec, selector: tag },
            };
          };

          for (const node of nodes) {
            if (out.length >= maxItems) break;
            const el = node as HTMLElement & {
              value?: string;
              type?: string;
              disabled?: boolean;
              checked?: boolean;
              labels?: NodeListOf<HTMLLabelElement>;
            };
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            const visible =
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== 'hidden' &&
              style.display !== 'none' &&
              Number(style.opacity) > 0;

            const isFileInput = el.tagName === 'INPUT' && el.type === 'file';
            if (visOnly && !visible && !isFileInput) continue;

            const labelText = Array.from(el.labels || [])
              .map((l) => (l.textContent || '').trim())
              .filter(Boolean)
              .join(' ');
            const ariaLabel = el.getAttribute('aria-label') || '';
            const placeholder = el.getAttribute('placeholder') || '';
            const testId = el.getAttribute('data-testid') || '';
            const role = el.getAttribute('role') || '';
            const nameAttr = el.getAttribute('name') || '';
            const id = el.id || '';
            const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100);

            if (q) {
              const haystack = `${text} ${labelText} ${ariaLabel} ${placeholder} ${testId} ${nameAttr} ${id}`.toLowerCase();
              if (!haystack.includes(q)) continue;
            }

            const sensitive =
              el.type === 'password' ||
              el.type === 'hidden' ||
              el.hasAttribute('data-tracker-mask') ||
              SENSITIVE.test(`${nameAttr} ${id} ${ariaLabel} ${placeholder} ${labelText}`);

            const value =
              'value' in el && typeof el.value === 'string'
                ? sensitive && el.value
                  ? '•••'
                  : el.value.slice(0, 80)
                : undefined;

            const ref = `e${refSeq++}`;
            if (!readOnlyDom) {
              el.setAttribute('data-cp-ref', ref);
            }
            const tag = el.tagName.toLowerCase();
            const effectiveLabel = labelText || ariaLabel;
            const inShadow = el.getRootNode() instanceof ShadowRoot;
            const fb = buildFallback(tag, {
              testId,
              label: effectiveLabel,
              placeholder,
              role,
              text,
              id,
              nameAttr,
            });

            out.push({
              ref,
              tag,
              type: el.type || undefined,
              role: role || undefined,
              id: id || undefined,
              name: nameAttr || undefined,
              testId: testId || undefined,
              label: effectiveLabel || undefined,
              placeholder: placeholder || undefined,
              text: text || undefined,
              value,
              disabled: Boolean(el.disabled) || undefined,
              checked: typeof el.checked === 'boolean' ? el.checked : undefined,
              inShadow: inShadow || undefined,
              visible,
              suggestedLocator: fb.code,
              _fallbackSpec: fb.spec,
              rect: {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
            });
          }
          return out;
        },
        {
          sel: selector,
          visOnly: onlyVisible,
          shadow: pierceShadow,
          maxItems: limit,
          q: query,
          frameSel: frameSelector || null,
          readOnlyDom: noDomMutation,
        },
      );

      managed.refLocatorMap.clear();
      const specCounts = new Map<string, number>();
      for (const item of items) {
        const key = JSON.stringify(item._fallbackSpec ?? {});
        specCounts.set(key, (specCounts.get(key) ?? 0) + 1);
      }
      const specSeen = new Map<string, number>();

      const publicElements = items.map((item) => {
        const { _fallbackSpec, ...rest } = item;
        if (typeof item.ref === 'string' && typeof item.suggestedLocator === 'string') {
          const baseSpec =
            (_fallbackSpec as LocatorSpec) || { selector: `[data-cp-ref="${item.ref}"]` };
          const key = JSON.stringify(_fallbackSpec ?? {});
          const total = specCounts.get(key) ?? 1;
          let finalSpec: LocatorSpec = baseSpec;
          let finalCode = item.suggestedLocator;

          if (total > 1) {
            const idx = specSeen.get(key) ?? 0;
            specSeen.set(key, idx + 1);
            finalSpec = { ...baseSpec, nth: idx };
            finalCode = `${item.suggestedLocator}.nth(${idx})`;
            rest.suggestedLocator = finalCode;
          }

          managed.refLocatorMap.set(item.ref, {
            code: finalCode,
            fallbackSpec: finalSpec,
          });
        }
        return rest;
      });

      await manager.setOverlayStatus(
        managed.page,
        'done',
        `Inspected ${publicElements.length} element(s)`,
      );

      return jsonText({
        tabId: managed.id,
        url: sanitizeUrl(managed.page.url()),
        frame: frameSelector ?? null,
        count: publicElements.length,
        elements: publicElements,
      });
    },
  );

  // 6. page_snapshot (compact ARIA YAML tree)
  server.tool(
    'page_snapshot',
    'Capture a compact ARIA accessibility tree snapshot of the page or a specific root selector. Optionally write large snapshots to a file.',
    {
      tabId: z.string().optional(),
      rootSelector: z.string().optional().describe('Root CSS selector (default: body)'),
      filePath: z.string().optional().describe('Optional path to save snapshot text instead of returning huge output inline'),
      maxChars: z.number().int().min(500).max(100000).optional().describe('Truncate inline snapshot at N chars (default: 15000)'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const target = managed.page.locator(args.rootSelector || 'body').first();
      const snapshot = await target.ariaSnapshot();

      if (args.filePath) {
        await mkdir(dirname(args.filePath), { recursive: true });
        await writeFile(args.filePath, snapshot, 'utf8');
        return jsonText({
          tabId: managed.id,
          url: sanitizeUrl(managed.page.url()),
          savedTo: args.filePath,
          chars: snapshot.length,
        });
      }

      const maxChars = args.maxChars ?? 15000;
      const truncated = snapshot.length > maxChars;
      return jsonText({
        tabId: managed.id,
        url: sanitizeUrl(managed.page.url()),
        truncated,
        totalChars: snapshot.length,
        snapshot: truncated ? snapshot.slice(0, maxChars) + '\n... [truncated]' : snapshot,
      });
    },
  );

  // 7. evaluate_js
  server.tool(
    'evaluate_js',
    'Evaluate a JavaScript expression or function in the page context and return its JSON-serializable result.',
    {
      tabId: z.string().optional(),
      expression: z.string().describe('JS expression or arrow function (e.g. "() => document.title" or "document.querySelectorAll(\'li\').length")'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const result = await managed.page.evaluate((expr: string) => {
        // eslint-disable-next-line no-eval
        const evaluated = (0, eval)(`(${expr})`);
        return typeof evaluated === 'function' ? evaluated() : evaluated;
      }, args.expression);
      return jsonText({
        tabId: managed.id,
        url: sanitizeUrl(managed.page.url()),
        result,
      });
    },
  );

  // 8. act_click
  server.tool(
    'act_click',
    'Click, double-click, right-click, or hover an element using a smart locator. Automatically scrolls, shows the visual overlay, records the Playwright step, and returns inline error/network diagnostics.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      kind: z.enum(['click', 'dblclick', 'rightclick', 'hover']).default('click'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const spec = extractLocatorSpec(args);
      const { locator, code, recoveredFromStaleRef } = await resolveLocatorSmart(
        page,
        spec,
        managed.refLocatorMap,
      );
      const timeout = args.timeoutMs ?? 15000;

      const mark = diagnostics.mark();
      const previousUrl = page.url();
      const targetDesc = describeLocator(spec);

      await manager.setOverlayStatus(page, 'working', `Looking for ${targetDesc}...`);
      try {
        await locator.waitFor({ state: 'visible', timeout });
        await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
        const box = await locator.boundingBox().catch(() => null);
        await manager.showOverlayAction(page, args.kind, box, targetDesc);

        if (args.kind === 'hover') {
          await locator.hover({ timeout });
        } else if (args.kind === 'dblclick') {
          await locator.dblclick({ timeout });
        } else if (args.kind === 'rightclick') {
          await locator.click({ button: 'right', timeout });
        } else {
          await locator.click({ timeout });
        }
        await manager.setOverlayStatus(page, 'done', `${args.kind} ${targetDesc}`);
      } catch (err) {
        await manager.setOverlayStatus(
          page,
          'error',
          `Failed ${args.kind} ${targetDesc}: ${(err as Error).message.split('\n')[0]}`,
          'err',
        );
        throw err;
      }

      // Brief settle window so immediate XHR/fetch failures or route changes surface in delta
      await page.waitForTimeout(120);
      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);
      const currentUrl = page.url();

      if (args.kind === 'click' || args.kind === 'dblclick') {
        manager.recorder.record({ kind: args.kind, locatorCode: code }, delta);
        if (currentUrl !== previousUrl) {
          manager.recorder.record({ kind: 'url_assert', url: sanitizeUrl(currentUrl) });
        }
      }

      const feedback: ActionFeedback = {
        ok: true,
        tabId: managed.id,
        url: sanitizeUrl(currentUrl),
        urlChanged: currentUrl !== previousUrl,
        previousUrl: currentUrl !== previousUrl ? sanitizeUrl(previousUrl) : undefined,
        diagnostics: delta,
      };
      return jsonText({ ...feedback, locator: code, recoveredFromStaleRef: recoveredFromStaleRef || undefined });
    },
  );

  // 9. act_fill (React/Vue/Angular-safe fill & clear + automatic secret masking)
  server.tool(
    'act_fill',
    'Fill or clear an input/textarea cleanly (handles React-controlled inputs safely), masks sensitive fields in overlay/logs/recordings, and returns inline diagnostics.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      value: z.string().describe('Text to enter (pass "" with clear=true to clear a React-controlled input)'),
      clear: z.boolean().optional().describe('Use keyboard select-all + Backspace before filling (recommended for React-controlled inputs)'),
      typeSlowly: z.boolean().optional().describe('Type character by character instead of instant fill'),
      pressEnter: z.boolean().optional().describe('Press Enter after filling'),
      humanJitter: z.boolean().optional().describe('Use randomized human-like per-keystroke cadence when typeSlowly is enabled'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const spec = extractLocatorSpec(args);
      const { locator, code, recoveredFromStaleRef } = await resolveLocatorSmart(
        page,
        spec,
        managed.refLocatorMap,
      );
      const timeout = args.timeoutMs ?? 15000;

      const mark = diagnostics.mark();
      const previousUrl = page.url();
      const targetDesc = describeLocator(spec);

      await manager.setOverlayStatus(page, 'working', `Looking for input ${targetDesc}...`);
      let meta: Awaited<ReturnType<typeof readFieldMetadata>> = {};
      let sensitive = false;
      try {
        await locator.waitFor({ state: 'visible', timeout });
        await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});

        meta = await readFieldMetadata(locator);
        sensitive = isSensitiveField(meta);
        const displayValue = sensitive ? MASK : args.value;

        const box = await locator.boundingBox().catch(() => null);
        await manager.showOverlayAction(
          page,
          'fill',
          box,
          `${targetDesc} = "${displayValue}"`,
        );

        if (args.clear || args.value === '') {
          await locator.click({ timeout });
          await page.keyboard.press('ControlOrMeta+a');
          await page.keyboard.press('Backspace');
          const remaining = await locator.inputValue().catch(() => '');
          if (remaining) {
            await locator.fill('', { timeout });
          }
        }

        if (args.value !== '') {
          if (args.typeSlowly) {
            if (args.humanJitter) {
              await humanType(locator, args.value, { timeoutMs: timeout });
            } else {
              await locator.pressSequentially(args.value, { delay: 30, timeout });
            }
          } else {
            await locator.fill(args.value, { timeout });
          }
        }

        if (args.pressEnter) {
          await locator.press('Enter', { timeout });
        }
        await manager.setOverlayStatus(page, 'done', `Filled ${targetDesc}`);
      } catch (err) {
        await manager.setOverlayStatus(
          page,
          'error',
          `Failed fill ${targetDesc}: ${(err as Error).message.split('\n')[0]}`,
          'err',
        );
        throw err;
      }

      await page.waitForTimeout(120);
      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);
      const currentUrl = page.url();

      manager.recorder.record(
        {
          kind: 'fill',
          locatorCode: code,
          value: sensitive ? undefined : args.value,
          envVar: sensitive ? toEnvVarName(meta) : undefined,
        },
        delta,
      );
      if (args.pressEnter) {
        manager.recorder.record({ kind: 'key', locatorCode: code, key: 'Enter' });
      }
      if (currentUrl !== previousUrl) {
        manager.recorder.record({ kind: 'url_assert', url: sanitizeUrl(currentUrl) });
      }

      const feedback: ActionFeedback = {
        ok: true,
        tabId: managed.id,
        url: sanitizeUrl(currentUrl),
        urlChanged: currentUrl !== previousUrl,
        previousUrl: currentUrl !== previousUrl ? sanitizeUrl(previousUrl) : undefined,
        diagnostics: delta,
      };
      return jsonText({
        ...feedback,
        locator: code,
        masked: sensitive,
        recoveredFromStaleRef: recoveredFromStaleRef || undefined,
      });
    },
  );

  // 10. act_select
  server.tool(
    'act_select',
    'Select an option in a <select> dropdown by value, label, or index.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      value: z.string().optional().describe('Option value attribute'),
      optionLabel: z.string().optional().describe('Visible option text'),
      index: z.number().int().min(0).optional().describe('0-based option index'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const spec = extractLocatorSpec(args);
      const { locator, code, recoveredFromStaleRef } = await resolveLocatorSmart(
        page,
        spec,
        managed.refLocatorMap,
      );
      const timeout = args.timeoutMs ?? 15000;

      const mark = diagnostics.mark();
      const previousUrl = page.url();

      await locator.waitFor({ state: 'visible', timeout });
      const box = await locator.boundingBox().catch(() => null);
      await manager.showOverlayAction(page, 'fill', box, `select ${args.optionLabel ?? args.value ?? args.index}`);

      let selected: string[];
      if (args.optionLabel !== undefined) {
        selected = await locator.selectOption({ label: args.optionLabel }, { timeout });
      } else if (args.index !== undefined) {
        selected = await locator.selectOption({ index: args.index }, { timeout });
      } else if (args.value !== undefined) {
        selected = await locator.selectOption({ value: args.value }, { timeout });
      } else {
        throw new Error('Provide one of value, optionLabel, or index.');
      }

      await page.waitForTimeout(100);
      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);
      manager.recorder.record(
        { kind: 'select', locatorCode: code, value: selected[0] ?? args.value ?? '' },
        delta,
      );

      return jsonText({
        ok: true,
        tabId: managed.id,
        selected,
        url: sanitizeUrl(page.url()),
        urlChanged: page.url() !== previousUrl,
        diagnostics: delta,
      });
    },
  );

  // 11. act_key
  server.tool(
    'act_key',
    'Press a keyboard key or shortcut (e.g. Enter, Escape, Tab, ArrowDown, Control+a), optionally targeting a specific element.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      key: z.string().describe('Playwright key name (e.g. Enter, Escape, Tab, Backspace, Control+a)'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const mark = diagnostics.mark();
      const previousUrl = page.url();
      const timeout = args.timeoutMs ?? 15000;

      const hasLocator = hasAnyLocator(args);
      let code: string | undefined;

      if (hasLocator) {
        const spec = extractLocatorSpec(args);
        const resolved = await resolveLocatorSmart(page, spec, managed.refLocatorMap);
        code = resolved.code;
        const box = await resolved.locator.boundingBox().catch(() => null);
        await manager.showOverlayAction(page, 'key', box, args.key);
        await resolved.locator.press(args.key, { timeout });
      } else {
        await manager.showOverlayAction(page, 'key', null, args.key);
        await page.keyboard.press(args.key);
      }

      await page.waitForTimeout(100);
      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);
      const currentUrl = page.url();

      manager.recorder.record({ kind: 'key', locatorCode: code, key: args.key }, delta);
      if (currentUrl !== previousUrl) {
        manager.recorder.record({ kind: 'url_assert', url: sanitizeUrl(currentUrl) });
      }

      return jsonText({
        ok: true,
        tabId: managed.id,
        key: args.key,
        url: sanitizeUrl(currentUrl),
        urlChanged: currentUrl !== previousUrl,
        diagnostics: delta,
      });
    },
  );

  // 12. act_wait
  server.tool(
    'act_wait',
    'Wait for an element state (visible/hidden/attached/detached), URL pattern, network idle, or a JS predicate.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
      urlPattern: z.string().optional().describe('Regex or substring the URL must match'),
      networkIdle: z.boolean().optional().describe('Wait for networkidle load state'),
      predicateJs: z.string().optional().describe('JS expression returning truthy when ready'),
      timeoutMs: z.number().int().min(200).max(120000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page } = managed;
      const timeout = args.timeoutMs ?? 15000;

      const hasLocator = hasAnyLocator(args);

      if (hasLocator) {
        const { locator } = await resolveLocatorSmart(page, extractLocatorSpec(args), managed.refLocatorMap);
        await locator.waitFor({ state: args.state ?? 'visible', timeout });
      }
      if (args.urlPattern) {
        let re: RegExp;
        try {
          re = new RegExp(args.urlPattern);
        } catch (err) {
          throw new Error(`Invalid urlPattern regex "${args.urlPattern}": ${(err as Error).message}`);
        }
        await page.waitForURL(re, { timeout });
      }
      if (args.networkIdle) {
        await page.waitForLoadState('networkidle', { timeout });
      }
      if (args.predicateJs) {
        await page.waitForFunction(
          (expr: string) => {
            // eslint-disable-next-line no-eval
            const fn = (0, eval)(`(${expr})`);
            return typeof fn === 'function' ? Boolean(fn()) : Boolean(fn);
          },
          args.predicateJs,
          { timeout },
        );
      }

      return jsonText({
        ok: true,
        tabId: managed.id,
        url: sanitizeUrl(page.url()),
      });
    },
  );

  // 13. network_mock
  server.tool(
    'network_mock',
    'Intercept and mock Chrome network requests via Playwright/CDP routes (add, list, or clear). Great for testing error states, empty states, or slow responses.',
    {
      action: z.enum(['add', 'list', 'clear']),
      id: z.string().optional().describe('Mock rule ID to clear when action="clear" (omit to clear all)'),
      urlPattern: z.string().optional().describe('Playwright URL glob pattern (e.g. "**/api/users*") when action="add"'),
      method: z.string().optional().describe('Optional HTTP method filter (GET, POST, etc.)'),
      status: z.number().int().min(100).max(599).optional().describe('HTTP status code (default: 200)'),
      contentType: z.string().optional().describe('Response Content-Type (default: application/json)'),
      body: z.string().optional().describe('Response body string'),
      headers: z.record(z.string()).optional().describe('Additional response headers'),
      delayMs: z.number().int().min(0).max(60000).optional().describe('Artificial response delay in ms'),
      abort: z.boolean().optional().describe('Abort the request to simulate offline/network failure'),
    },
    async (args) => {
      if (args.action === 'list') {
        return jsonText({ mocks: manager.listNetworkMocks() });
      }
      if (args.action === 'clear') {
        const removed = await manager.clearNetworkMocks(args.id);
        return jsonText({ cleared: removed, remaining: manager.listNetworkMocks().length });
      }
      if (!args.urlPattern) {
        throw new Error('urlPattern is required when action="add".');
      }
      const rule = await manager.addNetworkMock({
        urlPattern: args.urlPattern,
        method: args.method,
        status: args.status,
        contentType: args.contentType,
        body: args.body,
        headers: args.headers,
        delayMs: args.delayMs,
        abort: args.abort,
      });
      return jsonText({ added: rule });
    },
  );

  // 14. diagnostics_get
  server.tool(
    'diagnostics_get',
    'Read preserved console messages, uncaught page errors, and network requests for a tab (with sensitive tokens/query params masked).',
    {
      tabId: z.string().optional(),
      failedOnly: z.boolean().optional().describe('Only return failed/4xx+/5xx network requests (default: true)'),
      urlPattern: z.string().optional().describe('Regex filter for network request URLs'),
      consoleTypes: z.array(z.string()).optional().describe('Filter console types, e.g. ["error", "warning"]'),
      limit: z.number().int().min(1).max(200).optional().describe('Max entries per category (default: 50)'),
      clearAfter: z.boolean().optional().describe('Clear diagnostics buffer after reading'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      await managed.diagnostics.flush(400);
      const data = managed.diagnostics.query({
        failedOnly: args.failedOnly ?? true,
        urlPattern: args.urlPattern,
        consoleTypes: args.consoleTypes,
        limit: args.limit ?? 50,
      });
      if (args.clearAfter) {
        managed.diagnostics.clear();
      }
      return jsonText({
        tabId: managed.id,
        url: sanitizeUrl(managed.page.url()),
        ...data,
      });
    },
  );

  // 15. layout_check
  server.tool(
    'layout_check',
    'Deterministic layout & CSS checks: viewport horizontal overflow, element bounding boxes & computed styles, and center/alignment delta between two elements (supports optional iframe).',
    {
      tabId: z.string().optional(),
      frame: z.string().optional().describe('Optional iframe CSS selector to measure inside'),
      selector: z.string().optional().describe('Primary CSS selector to measure'),
      compareToSelector: z
        .string()
        .optional()
        .describe('Optional second CSS selector (e.g. parent button/wrapper) to compute center alignment & overlap delta'),
      styleProps: z
        .array(z.string())
        .optional()
        .describe('Computed CSS properties to inspect (e.g. ["fontSize", "color", "display", "gap", "padding"])'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      await manager.setOverlayStatus(
        managed.page,
        'working',
        args.selector ? `Checking layout (${args.selector})...` : 'Checking page layout...',
      );
      try {
        let targetFrame = managed.page.mainFrame();
        if (args.frame) {
          const fh = await managed.page.locator(args.frame).first().elementHandle();
          const cf = fh ? await fh.contentFrame() : null;
          if (!cf) throw new Error(`Could not resolve iframe "${args.frame}".`);
          targetFrame = cf;
        }
        const result = await targetFrame.evaluate(
          ({ sel, compareSel, props }) => {
            const doc = document.documentElement;
            const viewport = {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              scrollWidth: doc.scrollWidth,
              clientWidth: doc.clientWidth,
              horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
            };

            const measure = (css: string) => {
              const el = document.querySelector(css) as HTMLElement | null;
              if (!el) return null;
              const r = el.getBoundingClientRect();
              const cs = window.getComputedStyle(el);
              const styles: Record<string, string> = {};
              for (const p of props) {
                styles[p] = cs.getPropertyValue(
                  p.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()),
                );
              }
              return {
                selector: css,
                rect: {
                  x: Number(r.x.toFixed(2)),
                  y: Number(r.y.toFixed(2)),
                  width: Number(r.width.toFixed(2)),
                  height: Number(r.height.toFixed(2)),
                  centerX: Number((r.x + r.width / 2).toFixed(2)),
                  centerY: Number((r.y + r.height / 2).toFixed(2)),
                },
                overflowX: el.scrollWidth > el.clientWidth,
                overflowY: el.scrollHeight > el.clientHeight,
                styles,
              };
            };

            const primary = sel ? measure(sel) : null;
            const secondary = compareSel ? measure(compareSel) : null;

            let alignment = null;
            if (primary && secondary) {
              const dx = Number((primary.rect.centerX - secondary.rect.centerX).toFixed(2));
              const dy = Number((primary.rect.centerY - secondary.rect.centerY).toFixed(2));
              const overlaps = !(
                primary.rect.x + primary.rect.width <= secondary.rect.x ||
                primary.rect.x >= secondary.rect.x + secondary.rect.width ||
                primary.rect.y + primary.rect.height <= secondary.rect.y ||
                primary.rect.y >= secondary.rect.y + secondary.rect.height
              );
              alignment = {
                centerDeltaX: dx,
                centerDeltaY: dy,
                centeredHorizontally: Math.abs(dx) <= 1,
                centeredVertically: Math.abs(dy) <= 1,
                overlaps,
              };
            }

            return { viewport, primary, secondary, alignment };
          },
          {
            sel: args.selector || null,
            compareSel: args.compareToSelector || null,
            props: args.styleProps ?? ['display', 'fontSize', 'fontWeight', 'color', 'backgroundColor'],
          },
        );

        await manager.setOverlayStatus(
          managed.page,
          'done',
          args.selector ? `Checked layout (${args.selector})` : 'Checked page layout',
        );
        return jsonText({ tabId: managed.id, url: sanitizeUrl(managed.page.url()), ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        await manager.setOverlayStatus(managed.page, 'error', `Layout check failed: ${msg}`, 'err');
        throw err;
      }
    },
  );

  // 16. screenshot
  server.tool(
    'screenshot',
    'Capture a screenshot of a specific element (via smart locator) or the viewport/full page. Returns an image block and/or writes to filePath.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      fullPage: z.boolean().optional().describe('Capture full scrollable page (ignored if element locator is provided)'),
      filePath: z.string().optional().describe('Optional path to save PNG file'),
      hideOverlay: z.boolean().optional().describe('Temporarily hide Chrome Pilot overlay during screenshot (default: false)'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page } = managed;
      const wasOverlay = manager.getConnectionInfo().overlayEnabled;

      if (args.hideOverlay && wasOverlay) {
        await manager.setOverlayEnabled(false);
      }

      try {
        const hasLocator = hasAnyLocator(args);

        let buffer: Buffer;
        if (hasLocator) {
          const { locator } = await resolveLocatorSmart(page, extractLocatorSpec(args), managed.refLocatorMap);
          buffer = await locator.screenshot({ type: 'png' });
        } else {
          buffer = await page.screenshot({ type: 'png', fullPage: args.fullPage ?? false });
        }

        if (args.filePath) {
          await mkdir(dirname(args.filePath), { recursive: true });
          await writeFile(args.filePath, buffer);
        }

        return {
          content: [
            {
              type: 'image' as const,
              data: buffer.toString('base64'),
              mimeType: 'image/png',
            },
            {
              type: 'text' as const,
              text: JSON.stringify({
                tabId: managed.id,
                url: sanitizeUrl(page.url()),
                bytes: buffer.length,
                savedTo: args.filePath ?? null,
              }),
            },
          ],
        };
      } finally {
        if (args.hideOverlay && wasOverlay) {
          await manager.setOverlayEnabled(true);
        }
      }
    },
  );

  // 17. overlay_control
  server.tool(
    'overlay_control',
    'Enable/disable the automatic visual agent overlay or add a step note to the overlay & Playwright recording.',
    {
      action: z.enum(['enable', 'disable', 'note']),
      text: z.string().optional().describe('Step note text when action="note"'),
      tabId: z.string().optional(),
    },
    async (args) => {
      if (args.action === 'enable') {
        await manager.setOverlayEnabled(true);
        return jsonText({ overlayEnabled: true });
      }
      if (args.action === 'disable') {
        await manager.setOverlayEnabled(false);
        return jsonText({ overlayEnabled: false });
      }
      const managed = await manager.getPage(args.tabId);
      const text = args.text || '';
      await manager.addOverlayNote(managed.page, text);
      manager.recorder.record({ kind: 'note', note: text });
      return jsonText({ noted: text });
    },
  );

  // 18. recording_export
  server.tool(
    'recording_export',
    'Export the recorded browser session as a runnable Playwright .spec.ts test (with env-var placeholders for secrets and inline comments for errors/failed requests), or clear the recording.',
    {
      action: z.enum(['export', 'clear']).default('export'),
      testName: z.string().optional().describe('Test title in test("...", ...)'),
      filePath: z.string().optional().describe('Optional path to write the .spec.ts file directly'),
    },
    async (args) => {
      if (args.action === 'clear') {
        manager.recorder.clear();
        return jsonText({ cleared: true });
      }
      const code = manager.recorder.exportPlaywrightTest(args.testName);
      if (args.filePath) {
        await mkdir(dirname(args.filePath), { recursive: true });
        await writeFile(args.filePath, code, 'utf8');
      }
      return jsonText({
        stepCount: manager.recorder.getSteps().length,
        savedTo: args.filePath ?? null,
        playwrightTest: code,
      });
    },
  );

  // 19. act_upload
  server.tool(
    'act_upload',
    'Upload one or more files via local paths (`files`) or inline content (`fileContents`). Works with hidden <input type="file">, <label> wrappers, AND custom Upload buttons/dropzones (via filechooser interception).',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      files: z.array(z.string()).optional().describe('Absolute local file paths to upload'),
      fileContents: z
        .array(
          z.object({
            name: z.string().describe('Filename, e.g. "avatar.png" or "report.csv"'),
            mimeType: z.string().optional().describe('MIME type (default: application/octet-stream)'),
            base64: z.string().optional().describe('Base64-encoded file bytes'),
            text: z.string().optional().describe('UTF-8 text file content'),
          }),
        )
        .optional()
        .describe('Inline file payloads when not uploading from disk'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const timeout = args.timeoutMs ?? 15000;

      const hasPaths = Boolean(args.files && args.files.length > 0);
      const hasInline = Boolean(args.fileContents && args.fileContents.length > 0);
      if (!hasPaths && !hasInline) {
        throw new Error('Provide either `files` (local paths) or `fileContents` (inline payloads).');
      }

      let payload:
        | string[]
        | Array<{ name: string; mimeType: string; buffer: Buffer }>;
      let fileNames: string[];

      if (hasPaths && !hasInline) {
        const validated = validateUploadPaths(args.files!, manager.getAllowedUploadRoots());
        for (const p of validated) {
          try {
            await access(p);
          } catch {
            throw new Error(`Upload file not found or unreadable: "${p}"`);
          }
        }
        payload = validated;
        fileNames = validated;
      } else {
        const buffers: Array<{ name: string; mimeType: string; buffer: Buffer }> = [];
        if (hasPaths) {
          const validated = validateUploadPaths(args.files!, manager.getAllowedUploadRoots());
          for (const p of validated) {
            const buf = await readFile(p);
            const name = p.split(/[\\/]/).pop() || 'file';
            buffers.push({ name, mimeType: 'application/octet-stream', buffer: buf });
          }
        }
        if (hasInline) {
          for (const item of args.fileContents!) {
            const buffer =
              item.base64 !== undefined
                ? Buffer.from(item.base64, 'base64')
                : Buffer.from(item.text ?? '', 'utf8');
            buffers.push({
              name: item.name,
              mimeType: item.mimeType || 'application/octet-stream',
              buffer,
            });
          }
        }
        payload = buffers;
        fileNames = buffers.map((b) => b.name);
      }

      const mark = diagnostics.mark();
      const hasLocator = hasAnyLocator(args);
      const spec: LocatorSpec = hasLocator
        ? extractLocatorSpec(args)
        : { selector: 'input[type="file"]' };
      const { locator, code, recoveredFromStaleRef } = await resolveLocatorSmart(
        page,
        spec,
        managed.refLocatorMap,
      );
      const targetDesc = describeLocator(spec);

      await manager.setOverlayStatus(
        page,
        'working',
        `Uploading ${fileNames.length} file(s) to ${targetDesc}...`,
      );

      let strategy: 'direct-input' | 'nested-input' | 'filechooser' | 'dropzone' = 'direct-input';

      try {
        await locator.waitFor({ state: 'attached', timeout });
        const elInfo = await locator.evaluate((el) => {
          const input = el as HTMLInputElement;
          const isFile = el.tagName === 'INPUT' && input.type === 'file';
          const hasNestedFile = !isFile && Boolean(el.querySelector('input[type="file"]'));
          return { isFile, hasNestedFile };
        });

        if (elInfo.isFile) {
          strategy = 'direct-input';
          const box = await locator.boundingBox().catch(() => null);
          await manager.showOverlayAction(
            page,
            'upload',
            box,
            `${fileNames.length} file(s) -> ${targetDesc}`,
          );
          await locator.setInputFiles(payload, { timeout });
        } else if (elInfo.hasNestedFile) {
          strategy = 'nested-input';
          await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
          const box = await locator.boundingBox().catch(() => null);
          await manager.showOverlayAction(
            page,
            'upload',
            box,
            `${fileNames.length} file(s) -> ${targetDesc}`,
          );
          await locator.locator('input[type="file"]').first().setInputFiles(payload, { timeout });
        } else {
          // Custom Upload button, <label>, or JS-triggered file picker -> intercept filechooser
          strategy = 'filechooser';
          await locator.waitFor({ state: 'visible', timeout });
          await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
          const box = await locator.boundingBox().catch(() => null);
          await manager.showOverlayAction(
            page,
            'upload',
            box,
            `${fileNames.length} file(s) -> ${targetDesc}`,
          );
          try {
            const [chooser] = await Promise.all([
              page.waitForEvent('filechooser', { timeout: Math.min(timeout, 4000) }),
              locator.click({ timeout }),
            ]);
            await chooser.setFiles(payload);
          } catch {
            strategy = 'dropzone';
            await dispatchDropzoneFiles(locator, payload);
          }
        }

        await manager.setOverlayStatus(
          page,
          'done',
          `Uploaded ${fileNames.length} file(s) (${strategy})`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        await manager.setOverlayStatus(page, 'error', `Upload failed: ${msg}`, 'err');
        throw err;
      }

      await page.waitForTimeout(120);
      await diagnostics.flush(400);
      const delta = diagnostics.diffSince(mark);

      if (hasPaths && !hasInline) {
        manager.recorder.record(
          {
            kind: 'upload',
            locatorCode: code,
            files: args.files,
            uploadStrategy: strategy,
          },
          delta,
        );
      }

      return jsonText({
        ok: true,
        tabId: managed.id,
        locator: code,
        strategy,
        uploadedCount: fileNames.length,
        files: fileNames,
        recoveredFromStaleRef: recoveredFromStaleRef || undefined,
        diagnostics: delta,
      });
    },
  );

  // 20. act_drag
  server.tool(
    'act_drag',
    'Drag and drop from a source element to a target element (by ref or CSS selector).',
    {
      tabId: z.string().optional(),
      sourceRef: z.string().optional().describe('Source element ref from page_inspect (e.g. "e1")'),
      sourceSelector: z.string().optional().describe('Source CSS selector'),
      targetRef: z.string().optional().describe('Target element ref from page_inspect (e.g. "e2")'),
      targetSelector: z.string().optional().describe('Target CSS selector'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page, diagnostics } = managed;
      const source = await resolveLocatorSmart(
        page,
        { ref: args.sourceRef, selector: args.sourceSelector },
        managed.refLocatorMap,
      );
      const target = await resolveLocatorSmart(
        page,
        { ref: args.targetRef, selector: args.targetSelector },
        managed.refLocatorMap,
      );
      const mark = diagnostics.mark();
      const timeout = args.timeoutMs ?? 15000;

      const srcBox = await source.locator.boundingBox().catch(() => null);
      await manager.showOverlayAction(page, 'drag', srcBox, `drag ${source.code}`);
      const dstBox = await target.locator.boundingBox().catch(() => null);
      await source.locator.dragTo(target.locator, { timeout });
      await manager.showOverlayAction(page, 'drag', dstBox, `dropped on ${target.code}`);
      await manager.setOverlayStatus(page, 'done', `Dragged ${source.code} -> ${target.code}`);
      await page.waitForTimeout(120);
      await diagnostics.flush(400);

      return jsonText({
        ok: true,
        tabId: managed.id,
        source: source.code,
        target: target.code,
        diagnostics: diagnostics.diffSince(mark),
      });
    },
  );

  // 21. dialog_config
  server.tool(
    'dialog_config',
    'Configure automatic handling of browser native dialogs (alert, confirm, prompt) and inspect captured dialogs.',
    {
      action: z.enum(['set', 'list']).default('list'),
      mode: z.enum(['accept', 'dismiss']).optional().describe('How to handle dialogs when action="set"'),
      promptText: z.string().optional().describe('Text to enter for window.prompt() when mode="accept"'),
      clearAfter: z.boolean().optional().describe('Clear dialog log after listing'),
    },
    async (args) => {
      if (args.action === 'set') {
        const policy = manager.setDialogPolicy({
          mode: args.mode ?? 'accept',
          promptText: args.promptText,
        });
        return jsonText({ policy });
      }
      return jsonText({
        policy: manager.getConnectionInfo().dialogPolicy,
        dialogs: manager.getDialogs(args.clearAfter ?? false),
      });
    },
  );

  // 22. emulate
  server.tool(
    'emulate',
    'Emulate device viewport presets (iphone-14, pixel-7, ipad, desktop-1440, desktop-1280), custom dimensions, dark/light mode, reduced motion, and CDP network throttling.',
    {
      tabId: z.string().optional(),
      preset: z
        .enum(['desktop-1440', 'desktop-1280', 'iphone-14', 'pixel-7', 'ipad'])
        .optional(),
      width: z.number().int().min(200).max(4096).optional(),
      height: z.number().int().min(200).max(4096).optional(),
      colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
      reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
      networkThrottle: z.enum(['none', 'offline', 'slow-3g', 'fast-3g']).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const applied = await manager.emulate(managed, {
        preset: args.preset,
        width: args.width,
        height: args.height,
        colorScheme: args.colorScheme,
        reducedMotion: args.reducedMotion,
        networkThrottle: args.networkThrottle,
      });
      return jsonText({ ok: true, tabId: managed.id, applied });
    },
  );

  // 23. trace_control
  server.tool(
    'trace_control',
    'Start or stop Playwright Trace capture (.zip viewable with `npx playwright show-trace`) for frame-by-frame DOM, network, and screenshot debugging.',
    {
      action: z.enum(['start', 'stop']),
      filePath: z.string().optional().describe('Output .zip path required when action="stop"'),
      screenshots: z.boolean().optional().describe('Include screenshots in trace (default: true)'),
      snapshots: z.boolean().optional().describe('Include DOM snapshots in trace (default: true)'),
    },
    async (args) => {
      if (args.action === 'start') {
        await manager.startTrace({
          screenshots: args.screenshots ?? true,
          snapshots: args.snapshots ?? true,
        });
        return jsonText({ tracing: true });
      }
      if (!args.filePath) {
        throw new Error('filePath (e.g. "./trace.zip") is required when action="stop".');
      }
      await mkdir(dirname(args.filePath), { recursive: true });
      const res = await manager.stopTrace(args.filePath);
      return jsonText({ tracing: false, ...res });
    },
  );

  // 24. perf_audit
  server.tool(
    'perf_audit',
    'Capture Web Vitals (TTFB, FCP, LCP, CLS), DOM node count, resource count, and CDP Performance metrics (JS heap size, layouts, style recalcs) in one call.',
    {
      tabId: z.string().optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const webVitals = await managed.page.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0] as
          | PerformanceNavigationTiming
          | undefined;
        const paints = performance.getEntriesByType('paint');
        const fcp = paints.find((p) => p.name === 'first-contentful-paint');
        const lcpEntries = performance.getEntriesByType('largest-contentful-paint');
        const lastLcp = lcpEntries.length ? lcpEntries[lcpEntries.length - 1] : undefined;
        const clsEntries = performance.getEntriesByType('layout-shift') as Array<
          PerformanceEntry & { value?: number; hadRecentInput?: boolean }
        >;
        const cls = clsEntries.reduce(
          (sum, entry) => sum + (entry.hadRecentInput ? 0 : entry.value ?? 0),
          0,
        );
        const resources = performance.getEntriesByType('resource');

        return {
          ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
          domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
          loadMs: nav ? Math.round(nav.loadEventEnd) : null,
          fcpMs: fcp ? Math.round(fcp.startTime) : null,
          lcpMs: lastLcp ? Math.round(lastLcp.startTime) : null,
          cls: Number(cls.toFixed(4)),
          domNodes: document.getElementsByTagName('*').length,
          resourceCount: resources.length,
        };
      });

      const cdp = await manager.getCdpSession(managed);
      await cdp.send('Performance.enable');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const metricMap = Object.fromEntries(metrics.map((m) => [m.name, m.value]));

      return jsonText({
        tabId: managed.id,
        url: sanitizeUrl(managed.page.url()),
        webVitals,
        cdpMetrics: {
          jsHeapUsedMB:
            metricMap.JSHeapUsedSize !== undefined
              ? Number((metricMap.JSHeapUsedSize / (1024 * 1024)).toFixed(2))
              : null,
          jsHeapTotalMB:
            metricMap.JSHeapTotalSize !== undefined
              ? Number((metricMap.JSHeapTotalSize / (1024 * 1024)).toFixed(2))
              : null,
          nodes: metricMap.Nodes ?? null,
          layoutCount: metricMap.LayoutCount ?? null,
          recalcStyleCount: metricMap.RecalcStyleCount ?? null,
        },
      });
    },
  );

  // 25. storage_control
  server.tool(
    'storage_control',
    'Inspect or mutate localStorage, sessionStorage, or cookies (sensitive keys/cookies masked on read by default) and save/load Playwright auth storageState JSON.',
    {
      tabId: z.string().optional(),
      action: z.enum(['get', 'set', 'remove', 'clear', 'save_state', 'load_state']),
      storage: z
        .enum(['local', 'session', 'cookies'])
        .optional()
        .describe('Storage kind for get/set/remove/clear (default: local)'),
      key: z.string().optional().describe('Key or cookie name for get/set/remove'),
      value: z.string().optional().describe('Value for set'),
      unmask: z.boolean().optional().describe('Return raw values for sensitive keys/cookies on get (default: false)'),
      cookieOptions: z
        .object({
          domain: z.string().optional(),
          path: z.string().optional(),
          httpOnly: z.boolean().optional(),
          secure: z.boolean().optional(),
          sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
          expires: z.number().optional().describe('Unix timestamp in seconds'),
        })
        .optional()
        .describe('Optional cookie attributes when storage="cookies" and action="set"'),
      filePath: z.string().optional().describe('JSON path for save_state or load_state'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const storageKind = args.storage ?? 'local';

      if (args.action === 'save_state') {
        if (!args.filePath) throw new Error('filePath is required for action="save_state".');
        await mkdir(dirname(args.filePath), { recursive: true });
        const saved = await manager.saveStorageState(args.filePath);
        return jsonText({ ok: true, ...saved });
      }

      if (args.action === 'load_state') {
        if (!args.filePath) throw new Error('filePath is required for action="load_state".');
        const raw = await readFile(args.filePath, 'utf8');
        const state = JSON.parse(raw) as {
          cookies?: Parameters<ReturnType<typeof managed.page.context>['addCookies']>[0];
          origins?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
        };
        if (state.cookies?.length) {
          await managed.page.context().addCookies(state.cookies);
        }
        const currentOrigin = new URL(managed.page.url()).origin;
        const matchingOrigin = state.origins?.find((o) => o.origin === currentOrigin);
        let restoredKeys = 0;
        if (matchingOrigin?.localStorage?.length) {
          await managed.page.evaluate((entries) => {
            for (const item of entries) {
              window.localStorage.setItem(item.name, item.value);
            }
          }, matchingOrigin.localStorage);
          restoredKeys = matchingOrigin.localStorage.length;
        }
        return jsonText({
          ok: true,
          cookiesRestored: state.cookies?.length ?? 0,
          localStorageKeysRestored: restoredKeys,
        });
      }

      if (storageKind === 'cookies') {
        const ctx = managed.page.context();
        const pageUrl = managed.page.url();

        if (args.action === 'get') {
          const allCookies = await ctx.cookies(pageUrl.startsWith('http') ? [pageUrl] : undefined);
          const filtered = args.key ? allCookies.filter((c) => c.name === args.key) : allCookies;
          let maskedCount = 0;
          const cookies = filtered.map((c) => {
            const shouldMask = !args.unmask && isSensitiveKeyName(c.name);
            if (shouldMask) maskedCount++;
            return {
              name: c.name,
              value: shouldMask ? MASK : c.value,
              domain: c.domain,
              path: c.path,
              httpOnly: c.httpOnly,
              secure: c.secure,
              sameSite: c.sameSite,
              expires: c.expires,
            };
          });
          return jsonText({ tabId: managed.id, storage: 'cookies', maskedCount, cookies });
        }

        if (args.action === 'set') {
          if (!args.key) throw new Error('key (cookie name) is required for action="set".');
          const opts = args.cookieOptions ?? {};
          const cookieInput = opts.domain
            ? {
                name: args.key,
                value: args.value ?? '',
                domain: opts.domain,
                path: opts.path ?? '/',
                httpOnly: opts.httpOnly,
                secure: opts.secure,
                sameSite: opts.sameSite,
                expires: opts.expires,
              }
            : {
                name: args.key,
                value: args.value ?? '',
                url: pageUrl,
                httpOnly: opts.httpOnly,
                secure: opts.secure,
                sameSite: opts.sameSite,
                expires: opts.expires,
              };
          await ctx.addCookies([cookieInput]);
          return jsonText({ ok: true, storage: 'cookies', name: args.key });
        }

        if (args.action === 'remove') {
          if (!args.key) throw new Error('key (cookie name) is required for action="remove".');
          await ctx.clearCookies({ name: args.key });
          return jsonText({ ok: true, storage: 'cookies', removed: args.key });
        }

        await ctx.clearCookies();
        return jsonText({ ok: true, storage: 'cookies', cleared: true });
      }

      if (args.action === 'get') {
        const rawEntries = await managed.page.evaluate(
          ({ kind, filterKey }) => {
            const store = kind === 'session' ? window.sessionStorage : window.localStorage;
            if (filterKey) {
              const v = store.getItem(filterKey);
              return v === null ? {} : { [filterKey]: v };
            }
            const obj: Record<string, string> = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) obj[k] = store.getItem(k) ?? '';
            }
            return obj;
          },
          { kind: storageKind, filterKey: args.key || null },
        );

        const entries: Record<string, string> = {};
        let maskedCount = 0;
        for (const [k, v] of Object.entries(rawEntries)) {
          if (!args.unmask && isSensitiveKeyName(k)) {
            entries[k] = MASK;
            maskedCount++;
          } else {
            entries[k] = v;
          }
        }
        return jsonText({ tabId: managed.id, storage: storageKind, maskedCount, entries });
      }

      if (args.action === 'set') {
        if (!args.key) throw new Error('key is required for action="set".');
        await managed.page.evaluate(
          ({ kind, k, v }) => {
            const store = kind === 'session' ? window.sessionStorage : window.localStorage;
            store.setItem(k, v);
          },
          { kind: storageKind, k: args.key, v: args.value ?? '' },
        );
        return jsonText({ ok: true, storage: storageKind, key: args.key });
      }

      if (args.action === 'remove') {
        if (!args.key) throw new Error('key is required for action="remove".');
        await managed.page.evaluate(
          ({ kind, k }) => {
            const store = kind === 'session' ? window.sessionStorage : window.localStorage;
            store.removeItem(k);
          },
          { kind: storageKind, k: args.key },
        );
        return jsonText({ ok: true, storage: storageKind, removed: args.key });
      }

      await managed.page.evaluate((kind) => {
        const store = kind === 'session' ? window.sessionStorage : window.localStorage;
        store.clear();
      }, storageKind);
      return jsonText({ ok: true, storage: storageKind, cleared: true });
    },
  );

  // 26. visual_diff
  server.tool(
    'visual_diff',
    'Compare a live element or viewport screenshot against a baseline image (PNG/WebP/JPEG), returning pixel mismatch percentage and a red-highlighted diff PNG.',
    {
      tabId: z.string().optional(),
      baselinePath: z.string().describe('Absolute path to the baseline image file'),
      ...locatorSchemaFields,
      threshold: z
        .number()
        .int()
        .min(0)
        .max(255)
        .optional()
        .describe('Per-channel RGB tolerance 0-255 (default: 16)'),
      diffOutputPath: z.string().optional().describe('Optional path to save the diff PNG'),
      hideOverlay: z.boolean().optional().describe('Hide Chrome Pilot overlay during capture (default: true)'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const { page } = managed;
      const wasOverlay = manager.getConnectionInfo().overlayEnabled;
      const hideOverlay = args.hideOverlay ?? true;

      if (hideOverlay && wasOverlay) {
        await manager.setOverlayEnabled(false);
      }

      try {
        const baselineBuf = await readFile(args.baselinePath);
        const hasLocator = hasAnyLocator(args);
        let currentBuf: Buffer;
        if (hasLocator) {
          const { locator } = await resolveLocatorSmart(
            page,
            extractLocatorSpec(args),
            managed.refLocatorMap,
          );
          currentBuf = await locator.screenshot({ type: 'png' });
        } else {
          currentBuf = await page.screenshot({ type: 'png' });
        }

        const diffResult = await page.evaluate(
          async ({ baseB64, currB64, tol }) => {
            const decode = async (b64: string) => {
              const bin = atob(b64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              const blob = new Blob([bytes]);
              return await createImageBitmap(blob);
            };

            const [baseImg, currImg] = await Promise.all([decode(baseB64), decode(currB64)]);
            const width = Math.max(baseImg.width, currImg.width);
            const height = Math.max(baseImg.height, currImg.height);
            const dimensionMismatch =
              baseImg.width !== currImg.width || baseImg.height !== currImg.height;

            const c1 = document.createElement('canvas');
            c1.width = width;
            c1.height = height;
            const ctx1 = c1.getContext('2d')!;
            ctx1.drawImage(baseImg, 0, 0);

            const c2 = document.createElement('canvas');
            c2.width = width;
            c2.height = height;
            const ctx2 = c2.getContext('2d')!;
            ctx2.drawImage(currImg, 0, 0);

            const d1 = ctx1.getImageData(0, 0, width, height).data;
            const d2 = ctx2.getImageData(0, 0, width, height).data;

            const outCanvas = document.createElement('canvas');
            outCanvas.width = width;
            outCanvas.height = height;
            const outCtx = outCanvas.getContext('2d')!;
            const outData = outCtx.createImageData(width, height);
            const out = outData.data;

            let diffPixels = 0;
            const totalPixels = width * height;

            for (let i = 0; i < d1.length; i += 4) {
              const dr = Math.abs(d1[i] - d2[i]);
              const dg = Math.abs(d1[i + 1] - d2[i + 1]);
              const db = Math.abs(d1[i + 2] - d2[i + 2]);
              const da = Math.abs(d1[i + 3] - d2[i + 3]);

              if (dr > tol || dg > tol || db > tol || da > tol) {
                diffPixels++;
                out[i] = 255;
                out[i + 1] = 45;
                out[i + 2] = 85;
                out[i + 3] = 255;
              } else {
                // Dimmed grayscale copy of matching pixel for visual context
                const lum = Math.round((d2[i] + d2[i + 1] + d2[i + 2]) / 3);
                out[i] = Math.round(lum * 0.45);
                out[i + 1] = Math.round(lum * 0.45);
                out[i + 2] = Math.round(lum * 0.45);
                out[i + 3] = 255;
              }
            }

            outCtx.putImageData(outData, 0, 0);
            const dataUrl = outCanvas.toDataURL('image/png');
            const diffB64 = dataUrl.slice(dataUrl.indexOf(',') + 1);

            return {
              width,
              height,
              baselineSize: { width: baseImg.width, height: baseImg.height },
              currentSize: { width: currImg.width, height: currImg.height },
              dimensionMismatch,
              totalPixels,
              diffPixels,
              diffPercent: Number(((diffPixels / Math.max(1, totalPixels)) * 100).toFixed(3)),
              diffB64,
            };
          },
          {
            baseB64: baselineBuf.toString('base64'),
            currB64: currentBuf.toString('base64'),
            tol: args.threshold ?? 16,
          },
        );

        if (args.diffOutputPath) {
          await mkdir(dirname(args.diffOutputPath), { recursive: true });
          await writeFile(args.diffOutputPath, Buffer.from(diffResult.diffB64, 'base64'));
        }

        const { diffB64, ...summary } = diffResult;
        return {
          content: [
            { type: 'image' as const, data: diffB64, mimeType: 'image/png' },
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  tabId: managed.id,
                  url: sanitizeUrl(page.url()),
                  matches: summary.diffPixels === 0 && !summary.dimensionMismatch,
                  savedDiffTo: args.diffOutputPath ?? null,
                  ...summary,
                },
                null,
                2,
              ),
            },
          ],
        };
      } finally {
        if (hideOverlay && wasOverlay) {
          await manager.setOverlayEnabled(true);
        }
      }
    },
  );

  // 27. act_scroll
  server.tool(
    'act_scroll',
    'Scroll the page window or a specific scrollable container cleanly with optional stepped human-like pacing.',
    {
      tabId: z.string().optional(),
      containerSelector: z.string().optional().describe('Optional CSS selector for an inner scrollable container'),
      deltaY: z.number().optional().describe('Vertical scroll delta in px (default: 600)'),
      deltaX: z.number().optional().describe('Horizontal scroll delta in px (default: 0)'),
      steps: z.number().int().min(1).max(50).optional().describe('Number of incremental scroll steps (default: 1)'),
      stepDelayMs: z.number().int().min(0).max(5000).optional().describe('Delay between steps in ms (default: 250)'),
      toBottom: z.boolean().optional().describe('Jump directly to bottom of page/container'),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const res = await scrollPage(managed.page, args);
      return jsonText({ ok: true, tabId: managed.id, ...res });
    },
  );

  // 28. page_extract
  server.tool(
    'page_extract',
    'Scroll through a virtualized or infinite-scroll list container, collecting deduplicated full non-truncated item text and links.',
    {
      tabId: z.string().optional(),
      containerSelector: z.string().optional().describe('Optional scrollable list container CSS selector'),
      itemSelector: z.string().describe('CSS selector for each list item/card'),
      keyAttribute: z.string().optional().describe('Optional data-* attribute used as deduplication key'),
      maxScrolls: z.number().int().min(1).max(50).optional(),
      maxItems: z.number().int().min(1).max(500).optional(),
      stepPx: z.number().int().min(50).max(3000).optional(),
      stepDelayMs: z.number().int().min(50).max(5000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const result = await extractVirtualizedList(managed.page, args);
      return jsonText({ ok: true, tabId: managed.id, count: result.items.length, ...result });
    },
  );

  // 29. act_combobox
  server.tool(
    'act_combobox',
    'Select an option in custom ARIA comboboxes, React-Select menus, LinkedIn Easy Apply dropdowns, or typeahead pickers.',
    {
      tabId: z.string().optional(),
      ...locatorSchemaFields,
      optionText: z.string().describe('Visible text of the option to choose'),
      filterText: z.string().optional().describe('Optional search text to type before choosing'),
      optionSelector: z.string().optional().describe('Custom CSS selector for dropdown option items'),
      exact: z.boolean().optional().describe('Match optionText exactly'),
      timeoutMs: z.number().int().min(500).max(60000).optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const spec = extractLocatorSpec(args);
      const { locator, code, recoveredFromStaleRef } = await resolveLocatorSmart(
        managed.page,
        spec,
        managed.refLocatorMap,
      );
      const result = await selectCombobox(managed.page, locator, {
        optionText: args.optionText,
        filterText: args.filterText,
        optionSelector: args.optionSelector,
        exact: args.exact,
        timeoutMs: args.timeoutMs,
      });
      return jsonText({
        ok: true,
        tabId: managed.id,
        locator: code,
        ...result,
        recoveredFromStaleRef: recoveredFromStaleRef || undefined,
      });
    },
  );

  // 30. page_check_guards
  server.tool(
    'page_check_guards',
    'Read-only check for CAPTCHA, Cloudflare challenge, LinkedIn checkpoint/authwall, login wall, or HTTP 429/999 rate-limit signals so automation can halt safely for human takeover.',
    {
      tabId: z.string().optional(),
    },
    async (args) => {
      const managed = await manager.getPage(args.tabId);
      const result = await checkPageGuards(managed.page, managed.diagnostics);
      return jsonText({ tabId: managed.id, ...result });
    },
  );

  return { server, manager };
}
