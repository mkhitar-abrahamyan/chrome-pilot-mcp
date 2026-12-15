import type { FrameLocator, Locator, Page } from 'playwright-core';
import type { FieldMetadata } from './masking.js';
import type { LocatorSpec, RefEntry } from './types.js';

function quote(value: string): string {
  return JSON.stringify(value);
}

export function describeLocator(spec: LocatorSpec): string {
  const parts: string[] = [];
  if (spec.frame) parts.push(`frame(${spec.frame})`);
  if (spec.ref) parts.push(`@${spec.ref.replace(/^@/, '')}`);
  else if (spec.testId) parts.push(`testId=${spec.testId}`);
  else if (spec.role) parts.push(`role=${spec.role}${spec.name ? `[name="${spec.name}"]` : ''}`);
  else if (spec.label) parts.push(`label="${spec.label}"`);
  else if (spec.placeholder) parts.push(`placeholder="${spec.placeholder}"`);
  else if (spec.text) parts.push(`text="${spec.text}"`);
  else if (spec.selector) parts.push(spec.selector);
  if (typeof spec.nth === 'number') parts.push(`nth(${spec.nth})`);
  return parts.join(' ');
}

export function resolveLocator(
  page: Page,
  spec: LocatorSpec,
  refMap?: Map<string, RefEntry>,
): { locator: Locator; code: string } {
  const root: Page | FrameLocator = spec.frame ? page.frameLocator(spec.frame) : page;
  const rootCode = spec.frame ? `page.frameLocator(${quote(spec.frame)})` : 'page';

  let locator: Locator;
  let code: string;

  if (spec.ref) {
    const cleanRef = spec.ref.replace(/^@/, '');
    locator = root.locator(`[data-cp-ref="${cleanRef}"]`);
    const entry = refMap?.get(cleanRef);
    code = entry?.code ?? `${rootCode}.locator(${quote(`[data-cp-ref="${cleanRef}"]`)})`;
  } else if (spec.testId) {
    locator = root.getByTestId(spec.testId);
    code = `${rootCode}.getByTestId(${quote(spec.testId)})`;
  } else if (spec.role) {
    const opts: { name?: string; exact?: boolean } = {};
    if (spec.name !== undefined) opts.name = spec.name;
    if (spec.exact !== undefined) opts.exact = spec.exact;
    locator = root.getByRole(spec.role, Object.keys(opts).length ? opts : undefined);
    code = Object.keys(opts).length
      ? `${rootCode}.getByRole(${quote(spec.role)}, ${JSON.stringify(opts)})`
      : `${rootCode}.getByRole(${quote(spec.role)})`;
  } else if (spec.label) {
    const opts = spec.exact !== undefined ? { exact: spec.exact } : undefined;
    locator = root.getByLabel(spec.label, opts);
    code = opts
      ? `${rootCode}.getByLabel(${quote(spec.label)}, ${JSON.stringify(opts)})`
      : `${rootCode}.getByLabel(${quote(spec.label)})`;
  } else if (spec.placeholder) {
    const opts = spec.exact !== undefined ? { exact: spec.exact } : undefined;
    locator = root.getByPlaceholder(spec.placeholder, opts);
    code = opts
      ? `${rootCode}.getByPlaceholder(${quote(spec.placeholder)}, ${JSON.stringify(opts)})`
      : `${rootCode}.getByPlaceholder(${quote(spec.placeholder)})`;
  } else if (spec.text) {
    const opts = spec.exact !== undefined ? { exact: spec.exact } : undefined;
    locator = root.getByText(spec.text, opts);
    code = opts
      ? `${rootCode}.getByText(${quote(spec.text)}, ${JSON.stringify(opts)})`
      : `${rootCode}.getByText(${quote(spec.text)})`;
  } else if (spec.selector) {
    locator = root.locator(spec.selector);
    code = `${rootCode}.locator(${quote(spec.selector)})`;
  } else {
    throw new Error(
      'Locator requires at least one of: ref, selector, role, label, placeholder, text, or testId.',
    );
  }

  if (typeof spec.nth === 'number') {
    locator = locator.nth(spec.nth);
    code = `${code}.nth(${spec.nth})`;
  }

  return { locator, code };
}

/**
 * Resolves a locator with automatic stale-ref recovery: if `spec.ref` no longer exists in the DOM
 * (for example after a React/Vue re-render wiped `data-cp-ref`), falls back seamlessly to the
 * cached semantic LocatorSpec captured during `page_inspect`.
 */
export async function resolveLocatorSmart(
  page: Page,
  spec: LocatorSpec,
  refMap?: Map<string, RefEntry>,
): Promise<{ locator: Locator; code: string; recoveredFromStaleRef: boolean }> {
  const primary = resolveLocator(page, spec, refMap);
  if (!spec.ref) {
    return { ...primary, recoveredFromStaleRef: false };
  }

  const cleanRef = spec.ref.replace(/^@/, '');
  const count = await primary.locator.count().catch(() => 0);
  if (count > 0) {
    return { ...primary, recoveredFromStaleRef: false };
  }

  const entry = refMap?.get(cleanRef);
  if (entry?.fallbackSpec) {
    const fallback = resolveLocator(page, entry.fallbackSpec);
    return { locator: fallback.locator, code: entry.code, recoveredFromStaleRef: true };
  }

  return { ...primary, recoveredFromStaleRef: false };
}

export async function readFieldMetadata(locator: Locator): Promise<FieldMetadata> {
  try {
    return await locator.evaluate((el) => {
      const htmlEl = el as HTMLElement & {
        type?: string;
        labels?: NodeListOf<HTMLLabelElement>;
      };
      const labels = Array.from(htmlEl.labels || [])
        .map((l) => (l.textContent || '').trim())
        .filter(Boolean)
        .join(' ');
      return {
        type: htmlEl.type ?? htmlEl.getAttribute('type'),
        autocomplete: htmlEl.getAttribute('autocomplete'),
        name: htmlEl.getAttribute('name'),
        id: htmlEl.id || null,
        ariaLabel: htmlEl.getAttribute('aria-label'),
        placeholder: htmlEl.getAttribute('placeholder'),
        labelText: labels || null,
        hasMaskAttr: htmlEl.hasAttribute('data-tracker-mask'),
      };
    });
  } catch {
    return {};
  }
}
