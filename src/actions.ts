import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Locator, Page } from 'playwright-core';

export interface ScrollOptions {
  /** Optional scrollable container CSS selector; defaults to window scroll. */
  containerSelector?: string;
  /** Vertical delta in pixels (positive = down, negative = up). Default: 600. */
  deltaY?: number;
  /** Horizontal delta in pixels. Default: 0. */
  deltaX?: number;
  /** Number of incremental wheel/scroll steps (default: 1). */
  steps?: number;
  /** Pause in ms between steps (default: 250). */
  stepDelayMs?: number;
  /** Scroll directly to bottom of window or container. */
  toBottom?: boolean;
}

export interface ScrollResult {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  atBottom: boolean;
}

/** Scrolls the window or a specific scrollable container cleanly with optional stepped cadence. */
export async function scrollPage(page: Page, options: ScrollOptions = {}): Promise<ScrollResult> {
  const steps = Math.max(1, Math.min(50, options.steps ?? 1));
  const deltaY = options.deltaY ?? 600;
  const deltaX = options.deltaX ?? 0;
  const baseDelay = options.stepDelayMs ?? 250;

  for (let i = 0; i < steps; i++) {
    await page.evaluate(
      ({ sel, dx, dy, toBottom }) => {
        const el = sel ? document.querySelector(sel) : null;
        if (sel && !el) {
          throw new Error(`Scroll container not found: ${sel}`);
        }
        if (el) {
          if (toBottom) {
            el.scrollTop = el.scrollHeight;
          } else {
            el.scrollTop += dy;
            el.scrollLeft += dx;
          }
        } else if (toBottom) {
          window.scrollTo(0, document.documentElement.scrollHeight);
        } else {
          window.scrollBy(dx, dy);
        }
      },
      { sel: options.containerSelector ?? null, dx: deltaX, dy: deltaY, toBottom: Boolean(options.toBottom) },
    );

    if (i < steps - 1 || baseDelay > 0) {
      const jitter = Math.round(baseDelay * (0.7 + Math.random() * 0.6));
      await page.waitForTimeout(Math.max(50, jitter));
    }
  }

  return page.evaluate((sel) => {
    const el = sel ? document.querySelector(sel) : null;
    if (el) {
      return {
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
        atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
      };
    }
    const doc = document.documentElement;
    return {
      scrollTop: Math.round(window.scrollY),
      scrollHeight: Math.round(doc.scrollHeight),
      clientHeight: Math.round(window.innerHeight),
      atBottom: window.scrollY + window.innerHeight >= doc.scrollHeight - 4,
    };
  }, options.containerSelector ?? null);
}

export interface VirtualizedExtractOptions {
  /** Scrollable container selector (or omit for document window). */
  containerSelector?: string;
  /** Selector for each item card inside the list. */
  itemSelector: string;
  /** Optional attribute used as stable dedup key (e.g. 'data-job-id' or 'data-occludable-job-id'). */
  keyAttribute?: string;
  /** Max scroll passes (default: 10). */
  maxScrolls?: number;
  /** Max deduplicated items to collect (default: 100). */
  maxItems?: number;
  /** Scroll step size in pixels (default: 500). */
  stepPx?: number;
  /** Delay between scroll steps in ms (default: 400). */
  stepDelayMs?: number;
}

export interface ExtractedListItem {
  key: string;
  text: string;
  hrefs: string[];
  attributes: Record<string, string>;
}

/**
 * Scrolls through a virtualized or infinite-scroll list, deduplicating items across passes and
 * preserving full non-truncated text and links.
 */
export async function extractVirtualizedList(
  page: Page,
  options: VirtualizedExtractOptions,
): Promise<{ items: ExtractedListItem[]; scrollPasses: number; reachedBottom: boolean }> {
  const maxScrolls = Math.max(1, Math.min(50, options.maxScrolls ?? 10));
  const maxItems = Math.max(1, Math.min(500, options.maxItems ?? 100));
  const stepPx = options.stepPx ?? 500;
  const stepDelayMs = options.stepDelayMs ?? 400;

  const seen = new Map<string, ExtractedListItem>();
  let scrollPasses = 0;
  let reachedBottom = false;

  const collectVisible = async () => {
    const batch = await page.evaluate(
      ({ containerSel, itemSel, keyAttr }) => {
        const root: ParentNode = containerSel
          ? (document.querySelector(containerSel) ?? document)
          : document;
        const nodes = Array.from(root.querySelectorAll(itemSel));
        return nodes.map((node) => {
          const text = (node as HTMLElement).innerText?.trim() || node.textContent?.trim() || '';
          const anchors = Array.from(node.querySelectorAll('a[href]')).map(
            (a) => (a as HTMLAnchorElement).href,
          );
          if (node.tagName === 'A' && (node as HTMLAnchorElement).href) {
            anchors.unshift((node as HTMLAnchorElement).href);
          }
          const attributes: Record<string, string> = {};
          for (const attr of Array.from(node.attributes)) {
            if (attr.name.startsWith('data-') || attr.name === 'id' || attr.name === 'href') {
              attributes[attr.name] = attr.value;
            }
          }
          const key =
            (keyAttr ? node.getAttribute(keyAttr) : null) ||
            attributes['data-job-id'] ||
            attributes['data-occludable-job-id'] ||
            anchors[0] ||
            text.slice(0, 140);
          return { key: key.trim(), text, hrefs: [...new Set(anchors)], attributes };
        });
      },
      {
        containerSel: options.containerSelector ?? null,
        itemSel: options.itemSelector,
        keyAttr: options.keyAttribute ?? null,
      },
    );

    for (const item of batch) {
      if (!item.key) continue;
      if (!seen.has(item.key) && seen.size < maxItems) {
        seen.set(item.key, item);
      }
    }
  };

  await collectVisible();
  let stagnantPasses = 0;

  for (let pass = 0; pass < maxScrolls && seen.size < maxItems; pass++) {
    const beforeCount = seen.size;
    const scrollState = await scrollPage(page, {
      containerSelector: options.containerSelector,
      deltaY: stepPx,
      steps: 1,
      stepDelayMs,
    });
    scrollPasses += 1;
    await collectVisible();

    if (scrollState.atBottom) {
      reachedBottom = true;
      break;
    }
    if (seen.size === beforeCount) {
      stagnantPasses += 1;
      if (stagnantPasses >= 2) break;
    } else {
      stagnantPasses = 0;
    }
  }

  return { items: [...seen.values()], scrollPasses, reachedBottom };
}

export interface ComboboxOptions {
  /** Option label text to select. */
  optionText: string;
  /** Optional text to type for filtering typeahead comboboxes (defaults to `optionText` if input-like). */
  filterText?: string;
  /** Custom option selector (defaults to `[role="option"], [role="listbox"] li`). */
  optionSelector?: string;
  /** Match exact text instead of case-insensitive substring (default: false). */
  exact?: boolean;
  timeoutMs?: number;
}

/**
 * Interacts with custom ARIA comboboxes, React-Select menus, LinkedIn Easy Apply dropdowns,
 * and Workday typeahead pickers that do not use native `<select>`.
 */
export async function selectCombobox(
  page: Page,
  locator: Locator,
  options: ComboboxOptions,
): Promise<{ selectedText: string }> {
  const timeout = options.timeoutMs ?? 15000;
  await locator.waitFor({ state: 'visible', timeout });
  await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
  await locator.click({ timeout });

  const isInput = await locator.evaluate(
    (el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable,
  );
  if (isInput && (options.filterText ?? options.optionText)) {
    const textToType = options.filterText ?? options.optionText;
    await locator.fill('', { timeout }).catch(() => {});
    await humanType(locator, textToType, { timeoutMs: timeout, minDelayMs: 20, maxDelayMs: 55 });
    await page.waitForTimeout(250);
  }

  const optSelector = options.optionSelector || '[role="option"], [role="listbox"] li, [role="menuitem"]';
  const candidate = page.locator(optSelector);
  await candidate.first().waitFor({ state: 'visible', timeout: Math.min(timeout, 5000) });

  const targetLower = options.optionText.trim().toLowerCase();
  const count = await candidate.count();
  for (let i = 0; i < count; i++) {
    const item = candidate.nth(i);
    const label = ((await item.innerText().catch(() => '')) || '').trim();
    const match = options.exact
      ? label === options.optionText.trim()
      : label.toLowerCase().includes(targetLower);
    if (match) {
      await item.click({ timeout });
      return { selectedText: label };
    }
  }

  throw new Error(`Combobox option "${options.optionText}" not found among ${count} visible options`);
}

/** Types text with randomized per-keystroke cadence to mimic natural typing rhythm. */
export async function humanType(
  locator: Locator,
  text: string,
  options: { minDelayMs?: number; maxDelayMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const min = options.minDelayMs ?? 25;
  const max = Math.max(min, options.maxDelayMs ?? 80);
  const timeout = options.timeoutMs ?? 15000;
  for (const ch of text) {
    const delay = min + Math.floor(Math.random() * (max - min + 1));
    await locator.pressSequentially(ch, { delay, timeout });
  }
}

/**
 * 4th upload strategy fallback: dispatches synthetic `dragenter`/`dragover`/`drop` events carrying
 * a real `DataTransfer` file list for JS dropzones that do not use `<input type="file">`.
 */
export async function dispatchDropzoneFiles(
  locator: Locator,
  files: string[] | Array<{ name: string; mimeType: string; buffer: Buffer }>,
): Promise<void> {
  const serialized: Array<{ name: string; mimeType: string; base64: string }> = [];
  for (const item of files) {
    if (typeof item === 'string') {
      const buf = await readFile(item);
      const ext = item.toLowerCase();
      const mimeType = ext.endsWith('.pdf')
        ? 'application/pdf'
        : ext.endsWith('.docx')
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'application/octet-stream';
      serialized.push({ name: basename(item), mimeType, base64: buf.toString('base64') });
    } else {
      serialized.push({
        name: item.name,
        mimeType: item.mimeType,
        base64: item.buffer.toString('base64'),
      });
    }
  }

  await locator.evaluate((el, items) => {
    const dt = new DataTransfer();
    for (const item of items) {
      const bin = atob(item.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], item.name, { type: item.mimeType });
      dt.items.add(file);
    }
    for (const eventName of ['dragenter', 'dragover', 'drop'] as const) {
      const ev = new DragEvent(eventName, { bubbles: true, cancelable: true, dataTransfer: dt });
      el.dispatchEvent(ev);
    }
  }, serialized);
}
