import test from 'node:test';
import assert from 'node:assert/strict';
import { isSensitiveField, MASK, sanitizeText, sanitizeUrl, toEnvVarName } from '../masking.js';
import { ActionRecorder } from '../recorder.js';
import { describeLocator } from '../locator.js';
import { createChromePilotServer } from '../server.js';

test('masking: detects sensitive fields accurately without false positives', () => {
  assert.equal(isSensitiveField({ type: 'password' }), true);
  assert.equal(isSensitiveField({ type: 'hidden' }), true);
  assert.equal(isSensitiveField({ hasMaskAttr: true }), true);
  assert.equal(isSensitiveField({ autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveField({ name: 'newPassword' }), true);
  assert.equal(isSensitiveField({ id: 'user_pin' }), true);
  assert.equal(isSensitiveField({ placeholder: 'API Key' }), true);

  // Ordinary fields should NOT be masked
  assert.equal(isSensitiveField({ type: 'text', name: 'passenger' }), false);
  assert.equal(isSensitiveField({ type: 'email', name: 'email', placeholder: 'you@example.com' }), false);
  assert.equal(isSensitiveField({ type: 'text', id: 'pinned_items' }), false);
});

test('masking: generates clean env var names for sensitive fields', () => {
  assert.equal(toEnvVarName({ labelText: 'Current Password' }), 'E2E_CURRENT_PASSWORD');
  assert.equal(toEnvVarName({ name: 'apiKey' }), 'E2E_API_KEY');
  assert.equal(toEnvVarName({}), 'E2E_SECRET_VALUE');
});

test('masking: sanitizes sensitive query params, credentials, and bearer/JWT tokens', () => {
  const url = 'https://user:pass@example.com/cb?token=abc123&page=2&api_key=xyz';
  const cleaned = sanitizeUrl(url);
  assert.ok(!cleaned.includes('abc123'));
  assert.ok(!cleaned.includes('xyz'));
  assert.ok(!cleaned.includes('user:pass'));
  assert.ok(cleaned.includes('page=2'));

  const jwt = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345';
  assert.equal(sanitizeText(jwt), MASK);
});

test('recorder: exports runnable Playwright test with env vars and diagnostic comments', () => {
  const recorder = new ActionRecorder();
  recorder.record({ kind: 'goto', url: 'https://example.com/login' });
  recorder.record({
    kind: 'fill',
    locatorCode: `page.getByLabel("Email")`,
    value: 'alice@example.com',
  });
  recorder.record({
    kind: 'fill',
    locatorCode: `page.getByLabel("Password")`,
    envVar: 'E2E_PASSWORD',
  });
  recorder.record(
    { kind: 'click', locatorCode: `page.getByRole("button", {"name":"Sign in"})` },
    {
      newConsoleErrors: [],
      newPageErrors: [],
      newFailedRequests: [
        {
          timestamp: new Date().toISOString(),
          method: 'POST',
          url: 'https://example.com/api/login',
          resourceType: 'fetch',
          status: 500,
          ok: false,
        },
      ],
    },
  );
  recorder.record({ kind: 'url_assert', url: 'https://example.com/dashboard' });

  const spec = recorder.exportPlaywrightTest('login flow');
  assert.ok(spec.includes(`test("login flow"`));
  assert.ok(spec.includes(`process.env.E2E_PASSWORD ?? ''`));
  assert.ok(spec.includes(`[NET FAIL] POST https://example.com/api/login -> 500`));
  assert.ok(spec.includes(`expect(page).toHaveURL("https://example.com/dashboard")`));
});

test('recorder: emits strategy-specific Playwright code for direct, nested, and filechooser uploads', () => {
  const recorder = new ActionRecorder();
  recorder.record({
    kind: 'upload',
    locatorCode: 'page.locator("#direct")',
    files: ['/tmp/a.txt'],
    uploadStrategy: 'direct-input',
  });
  recorder.record({
    kind: 'upload',
    locatorCode: 'page.locator(".drop-wrapper")',
    files: ['/tmp/b.txt'],
    uploadStrategy: 'nested-input',
  });
  recorder.record({
    kind: 'upload',
    locatorCode: 'page.getByRole("button", {"name":"Upload"})',
    files: ['/tmp/c.txt'],
    uploadStrategy: 'filechooser',
  });

  const spec = recorder.exportPlaywrightTest('upload strategies');
  assert.ok(spec.includes('await page.locator("#direct").setInputFiles(["/tmp/a.txt"]);'));
  assert.ok(
    spec.includes(
      `await page.locator(".drop-wrapper").locator('input[type="file"]').first().setInputFiles(["/tmp/b.txt"]);`,
    ),
  );
  assert.ok(spec.includes(`page.waitForEvent('filechooser')`));
  assert.ok(spec.includes(`page.getByRole("button", {"name":"Upload"}).click()`));
  assert.ok(spec.includes(`await fileChooser.setFiles(["/tmp/c.txt"]);`));
  assert.ok(!spec.includes(`page.getByRole("button", {"name":"Upload"}).setInputFiles`));
});

test('locator: describes locator specs cleanly', () => {
  assert.equal(
    describeLocator({ role: 'button', name: 'Save', nth: 0 }),
    'role=button[name="Save"] nth(0)',
  );
  assert.equal(
    describeLocator({ frame: 'iframe#checkout', testId: 'pay-btn' }),
    'frame(iframe#checkout) testId=pay-btn',
  );
});

test('server: instantiates MCP server without errors', () => {
  const { server, manager } = createChromePilotServer();
  assert.ok(server);
  assert.equal(manager.isConnected(), false);
});
