import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  BrowserManager,
  checkPageGuards,
  dispatchDropzoneFiles,
  extractVirtualizedList,
  scrollPage,
  selectCombobox,
  validateUploadPaths,
} from '../lib.js';

describe('chrome-pilot-mcp v0.2.0 upgrades', () => {
  it('validateUploadPaths allows files inside allowedUploadRoots and blocks traversal/outside files', () => {
    const allowedDir = mkdtempSync(join(tmpdir(), 'cp-allowed-'));
    const secretDir = mkdtempSync(join(tmpdir(), 'cp-secret-'));
    try {
      const cvPath = join(allowedDir, 'cv.pdf');
      const secretPath = join(secretDir, 'id_rsa');
      writeFileSync(cvPath, '%PDF-1.4 mock');
      writeFileSync(secretPath, 'PRIVATE');

      const ok = validateUploadPaths([cvPath], [allowedDir]);
      assert.equal(ok.length, 1);

      assert.throws(() => validateUploadPaths([secretPath], [allowedDir]), /outside allowedUploadRoots/);
      assert.throws(() => validateUploadPaths(['\\\\server\\share\\file'], [allowedDir]), /UNC\/device/);
      assert.throws(() => validateUploadPaths([join(allowedDir, '..', 'nope.txt')], [allowedDir]), /not found|outside/);
    } finally {
      rmSync(allowedDir, { recursive: true, force: true });
      rmSync(secretDir, { recursive: true, force: true });
    }
  });

  it('supports scroll, virtualized list extraction, ARIA combobox, dropzone upload, and CAPTCHA/checkpoint guard detection', async (t) => {
    const manager = new BrowserManager();
    try {
      await manager.connect({ mode: 'launch', headless: true, disableOverlay: true });
    } catch {
      t.skip('Playwright Chromium/Chrome not launchable in this environment');
      return;
    }

    try {
      const { page, diagnostics } = await manager.getPage();

      // 1. Verify disableOverlay prevented overlay injection.
      await page.setContent(`
        <!doctype html>
        <html>
          <body>
            <div id="job-list" style="height:200px;overflow-y:auto;">
              ${Array.from(
                { length: 12 },
                (_, i) =>
                  `<div class="job-card" data-job-id="job-${i + 1}" style="height:90px">
                    <a href="https://example.com/jobs/${i + 1}">Senior Engineer #${i + 1}</a>
                    <p>Full detailed description for role ${i + 1} with TypeScript and Node.js requirements exceeding one hundred characters easily.</p>
                  </div>`,
              ).join('')}
            </div>

            <div class="combo-wrap">
              <input id="country-combo" role="combobox" aria-expanded="false" />
              <ul id="country-list" role="listbox" style="display:none">
                <li role="option">Armenia</li>
                <li role="option">Germany</li>
                <li role="option">United States</li>
              </ul>
            </div>

            <div id="dropzone" style="width:200px;height:60px;border:1px dashed #333;">Drop CV</div>
            <div id="dropped-name"></div>

            <script>
              const combo = document.getElementById('country-combo');
              const list = document.getElementById('country-list');
              combo.addEventListener('click', () => { list.style.display = 'block'; });
              for (const li of list.querySelectorAll('li')) {
                li.addEventListener('click', () => { combo.value = li.textContent; list.style.display = 'none'; });
              }
              const dz = document.getElementById('dropzone');
              dz.addEventListener('drop', (e) => {
                e.preventDefault();
                const names = Array.from(e.dataTransfer.files).map((f) => f.name).join(',');
                document.getElementById('dropped-name').textContent = names;
              });
            </script>
          </body>
        </html>
      `);

      const hasOverlay = await page.evaluate(() => Boolean(document.querySelector('#__chrome-pilot-overlay-host')));
      assert.equal(hasOverlay, false, 'disableOverlay must prevent overlay DOM injection');

      // 2. Scroll + virtualized list extraction (non-truncated text).
      const scrollRes = await scrollPage(page, { containerSelector: '#job-list', deltaY: 200, stepDelayMs: 50 });
      assert.ok(scrollRes.scrollTop > 0);
      await page.evaluate(() => {
        const el = document.querySelector('#job-list');
        if (el) el.scrollTop = 0;
      });
      const extracted = await extractVirtualizedList(page, {
        containerSelector: '#job-list',
        itemSelector: '.job-card',
        keyAttribute: 'data-job-id',
        maxScrolls: 10,
        stepPx: 250,
        stepDelayMs: 50,
      });
      assert.equal(extracted.items.length, 12);
      assert.ok(extracted.items[0]!.text.length > 100, 'extracted text must not be truncated at 100 chars');
      assert.equal(extracted.items[0]!.hrefs[0], 'https://example.com/jobs/1');

      // 3. Custom ARIA combobox selection.
      const picked = await selectCombobox(page, page.locator('#country-combo'), {
        optionText: 'Germany',
        filterText: 'Ger',
      });
      assert.equal(picked.selectedText, 'Germany');
      assert.equal(await page.locator('#country-combo').inputValue(), 'Germany');

      // 4. Dropzone DataTransfer upload fallback.
      await dispatchDropzoneFiles(page.locator('#dropzone'), [
        { name: 'Mkhitar_CV.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
      ]);
      assert.equal(await page.locator('#dropped-name').textContent(), 'Mkhitar_CV.pdf');

      // 5. Clean page passes guards; CAPTCHA/checkpoint pages trigger safe halt.
      const cleanGuard = await checkPageGuards(page, diagnostics);
      assert.equal(cleanGuard.blocked, false);

      await page.setContent(`
        <html><body><div class="g-recaptcha" data-sitekey="abc"></div></body></html>
      `);
      const captchaGuard = await checkPageGuards(page, diagnostics);
      assert.equal(captchaGuard.blocked, true);
      assert.equal(captchaGuard.guardKind, 'captcha');

      await page.setContent(`
        <html><title>Security Verification</title><body><p>Let's do a quick security check to verify your identity.</p></body></html>
      `);
      const checkpointGuard = await checkPageGuards(page, diagnostics);
      assert.equal(checkpointGuard.blocked, true);
      assert.equal(checkpointGuard.guardKind, 'linkedin_checkpoint');
    } finally {
      await manager.disconnect();
    }
  });
});
