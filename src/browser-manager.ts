import { readFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Dialog,
  type Page,
  type Route,
} from 'playwright-core';
import { PageDiagnostics } from './diagnostics.js';
import { OVERLAY_INIT_SCRIPT } from './overlay-script.js';
import { ActionRecorder } from './recorder.js';
import type {
  DialogPolicy,
  DialogRecord,
  NetworkMockRule,
  RectBox,
  RefEntry,
} from './types.js';

export type ConnectionMode = 'attach' | 'launch' | 'auto';

export interface ConnectOptions {
  mode?: ConnectionMode;
  cdpUrl?: string;
  headless?: boolean;
  channel?: string;
  executablePath?: string;
  overlayEnabled?: boolean;
  /** Persistent Chrome profile directory used with `chromium.launchPersistentContext()`. */
  userDataDir?: string;
  /** Prevent registering `OVERLAY_INIT_SCRIPT` on the BrowserContext (zero DOM injection). */
  disableOverlay?: boolean;
  /** Restrict `act_upload` local file paths strictly to files inside these root directories. */
  allowedUploadRoots?: string[];
}

export type DevicePreset =
  | 'desktop-1440'
  | 'desktop-1280'
  | 'iphone-14'
  | 'pixel-7'
  | 'ipad';

export type NetworkThrottlePreset = 'none' | 'offline' | 'slow-3g' | 'fast-3g';

export interface EmulateOptions {
  preset?: DevicePreset;
  width?: number;
  height?: number;
  colorScheme?: 'light' | 'dark' | 'no-preference';
  reducedMotion?: 'reduce' | 'no-preference';
  networkThrottle?: NetworkThrottlePreset;
}

export interface ManagedPage {
  id: string;
  page: Page;
  diagnostics: PageDiagnostics;
  openedByPilot: boolean;
  refLocatorMap: Map<string, RefEntry>;
  cdpSession?: CDPSession;
}

interface ActiveRouteHandler {
  rule: NetworkMockRule;
  handler: (route: Route) => Promise<void>;
}

const DEVICE_PRESETS: Record<DevicePreset, { width: number; height: number }> = {
  'desktop-1440': { width: 1440, height: 900 },
  'desktop-1280': { width: 1280, height: 800 },
  'iphone-14': { width: 390, height: 844 },
  'pixel-7': { width: 412, height: 915 },
  ipad: { width: 820, height: 1180 },
};

const NETWORK_THROTTLE_PRESETS: Record<
  NetworkThrottlePreset,
  { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }
> = {
  none: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  'slow-3g': {
    offline: false,
    latency: 400,
    downloadThroughput: (500 * 1024) / 8,
    uploadThroughput: (500 * 1024) / 8,
  },
  'fast-3g': {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  },
};

export class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private connectionKind: 'cdp' | 'launched' | null = null;
  private cdpUrl: string | null = null;
  private pages = new Map<string, ManagedPage>();
  private pageToId = new WeakMap<Page, string>();
  private nextTabSeq = 1;
  private activeTabId: string | null = null;
  private overlayEnabled = true;
  private disableOverlay = false;
  private persistentContext = false;
  private allowedUploadRoots: string[] | undefined;
  private initScriptAdded = new WeakSet<BrowserContext>();
  private mockRoutes = new Map<string, ActiveRouteHandler>();
  private nextMockSeq = 1;
  private tracingActive = false;
  private dialogPolicy: DialogPolicy = { mode: 'accept' };
  private dialogs: DialogRecord[] = [];

  public readonly recorder = new ActionRecorder();

  isConnected(): boolean {
    if (this.persistentContext) {
      return Boolean(this.context && this.pages.size > 0);
    }
    return Boolean(this.browser && this.browser.isConnected());
  }

  getAllowedUploadRoots(): string[] | undefined {
    return this.allowedUploadRoots ? [...this.allowedUploadRoots] : undefined;
  }

  setAllowedUploadRoots(roots?: string[]): void {
    this.allowedUploadRoots = roots && roots.length > 0 ? [...roots] : undefined;
  }

  getConnectionInfo(): {
    connected: boolean;
    kind: 'cdp' | 'launched' | null;
    cdpUrl: string | null;
    overlayEnabled: boolean;
    tracingActive: boolean;
    activeTabId: string | null;
    tabCount: number;
    dialogPolicy: DialogPolicy;
  } {
    return {
      connected: this.isConnected(),
      kind: this.connectionKind,
      cdpUrl: this.cdpUrl,
      overlayEnabled: this.overlayEnabled,
      tracingActive: this.tracingActive,
      activeTabId: this.activeTabId,
      tabCount: this.pages.size,
      dialogPolicy: this.dialogPolicy,
    };
  }

  setDialogPolicy(policy: DialogPolicy): DialogPolicy {
    this.dialogPolicy = policy;
    return this.dialogPolicy;
  }

  getDialogs(clearAfter = false): DialogRecord[] {
    const out = [...this.dialogs];
    if (clearAfter) {
      this.dialogs = [];
    }
    return out;
  }

  async connect(options: ConnectOptions = {}): Promise<{
    kind: 'cdp' | 'launched';
    cdpUrl?: string;
    tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>;
  }> {
    if (options.disableOverlay !== undefined) {
      this.disableOverlay = options.disableOverlay;
      if (options.disableOverlay) {
        this.overlayEnabled = false;
      }
    }
    if (options.overlayEnabled !== undefined && !this.disableOverlay) {
      this.overlayEnabled = options.overlayEnabled;
    }
    if (options.allowedUploadRoots !== undefined) {
      this.setAllowedUploadRoots(options.allowedUploadRoots);
    }

    const mode: ConnectionMode =
      options.mode ??
      (process.env.CHROME_PILOT_AUTO_LAUNCH === '1' ? 'auto' : 'attach');

    if (this.isConnected()) {
      await this.syncPages();
      return {
        kind: this.connectionKind!,
        cdpUrl: this.cdpUrl ?? undefined,
        tabs: await this.listTabs(),
      };
    }

    if (mode === 'attach' || mode === 'auto') {
      const discoveredUrl = await this.discoverCdpUrl(options.cdpUrl || process.env.CDP_URL);
      if (discoveredUrl) {
        this.browser = await chromium.connectOverCDP(discoveredUrl);
        this.connectionKind = 'cdp';
        this.cdpUrl = discoveredUrl;
    await this.attachToBrowser(this.browser);
    if (this.overlayEnabled && this.activeTabId) {
      const active = this.pages.get(this.activeTabId);
      if (active) await this.injectOverlayIntoPage(active.page);
    }
    return {
      kind: 'cdp',
      cdpUrl: discoveredUrl,
      tabs: await this.listTabs(),
    };
      }
      if (mode === 'attach') {
        const attempted = options.cdpUrl || process.env.CDP_URL || 'http://127.0.0.1:9222 (and DevToolsActivePort)';
        throw new Error(
          `Could not connect to Chrome CDP at ${attempted}. ` +
            `Start Chrome with --remote-debugging-port=9222 (or enable remote debugging at chrome://inspect/#remote-debugging), ` +
            `or call browser_connect with mode="launch" or mode="auto".`,
        );
      }
    }

    if (options.userDataDir) {
      const persistentOpts: Parameters<typeof chromium.launchPersistentContext>[1] = {
        headless: options.headless ?? false,
        viewport: options.headless ? { width: 1280, height: 800 } : null,
        acceptDownloads: true,
      };
      if (options.executablePath) {
        persistentOpts.executablePath = options.executablePath;
      } else {
        persistentOpts.channel = options.channel || 'chrome';
      }
      try {
        this.context = await chromium.launchPersistentContext(options.userDataDir, persistentOpts);
      } catch (err) {
        if (!options.executablePath && !options.channel) {
          this.context = await chromium.launchPersistentContext(options.userDataDir, {
            headless: options.headless ?? false,
            viewport: options.headless ? { width: 1280, height: 800 } : null,
            acceptDownloads: true,
          });
        } else {
          throw err;
        }
      }
      this.browser = this.context.browser();
      this.persistentContext = true;
      this.connectionKind = 'launched';
      this.cdpUrl = null;
      await this.setupContext(this.context);
      const existingPages = this.context.pages();
      const firstPage = existingPages[0] ?? (await this.context.newPage());
      for (const p of this.context.pages()) {
        this.registerPage(p, true);
      }
      this.activeTabId = this.pageToId.get(firstPage) ?? null;
      return {
        kind: 'launched',
        tabs: await this.listTabs(),
      };
    }

    const launchOptions: Parameters<typeof chromium.launch>[0] = {
      headless: options.headless ?? false,
    };
    if (options.executablePath) {
      launchOptions.executablePath = options.executablePath;
    } else {
      launchOptions.channel = options.channel || 'chrome';
    }

    try {
      this.browser = await chromium.launch(launchOptions);
    } catch (err) {
      if (!options.executablePath && !options.channel) {
        this.browser = await chromium.launch({ headless: options.headless ?? false });
      } else {
        throw err;
      }
    }

    this.connectionKind = 'launched';
    this.cdpUrl = null;
    this.context = await this.browser.newContext({
      viewport: options.headless ? { width: 1280, height: 800 } : null,
      acceptDownloads: true,
    });
    await this.setupContext(this.context);
    const page = await this.context.newPage();
    this.registerPage(page, true);
    this.activeTabId = this.pageToId.get(page) ?? null;

    return {
      kind: 'launched',
      tabs: await this.listTabs(),
    };
  }

  async ensureConnected(): Promise<void> {
    if (!this.isConnected()) {
      await this.connect({});
    }
    await this.syncPages();
  }

  async listTabs(includeFrames = true): Promise<
    Array<{
      tabId: string;
      title: string;
      url: string;
      active: boolean;
      frames?: Array<{ name: string; url: string; selectorHint?: string }>;
    }>
  > {
    await this.syncPages();
    const result: Array<{
      tabId: string;
      title: string;
      url: string;
      active: boolean;
      frames?: Array<{ name: string; url: string; selectorHint?: string }>;
    }> = [];
    for (const entry of this.pages.values()) {
      let title = '';
      try {
        title = await entry.page.title();
      } catch {
        title = '';
      }

      let frames: Array<{ name: string; url: string; selectorHint?: string }> | undefined;
      if (includeFrames) {
        const childFrames = entry.page
          .frames()
          .filter((f) => f !== entry.page.mainFrame());
        if (childFrames.length > 0) {
          frames = [];
          for (const f of childFrames) {
            let selectorHint: string | undefined;
            try {
              const el = await f.frameElement();
              selectorHint = await el.evaluate((node) => {
                const iframe = node as HTMLIFrameElement;
                if (iframe.id) return `iframe#${iframe.id}`;
                if (iframe.name) return `iframe[name="${iframe.name}"]`;
                const src = iframe.getAttribute('src');
                if (src) return `iframe[src="${src}"]`;
                return 'iframe';
              });
            } catch {
              selectorHint = f.name() ? `iframe[name="${f.name()}"]` : undefined;
            }
            frames.push({ name: f.name(), url: f.url(), selectorHint });
          }
        }
      }

      result.push({
        tabId: entry.id,
        title,
        url: entry.page.url(),
        active: entry.id === this.activeTabId,
        ...(frames ? { frames } : {}),
      });
    }
    return result;
  }

  async getPage(tabId?: string): Promise<ManagedPage> {
    await this.ensureConnected();
    const id = tabId || this.activeTabId;
    if (id && this.pages.has(id)) {
      const entry = this.pages.get(id)!;
      if (!entry.page.isClosed()) {
        return entry;
      }
      this.pages.delete(id);
    }

    const first = this.pages.values().next().value as ManagedPage | undefined;
    if (first) {
      this.activeTabId = first.id;
      return first;
    }

    if (!this.context) {
      throw new Error('No browser context available.');
    }
    const page = await this.context.newPage();
    const created = this.registerPage(page, true);
    this.activeTabId = created.id;
    return created;
  }

  async selectTab(tabId: string): Promise<ManagedPage> {
    await this.ensureConnected();
    const entry = this.pages.get(tabId);
    if (!entry || entry.page.isClosed()) {
      throw new Error(`Tab "${tabId}" not found. Call tab_list to see open tabs.`);
    }
    this.activeTabId = entry.id;
    try {
      await entry.page.bringToFront();
    } catch {
      // Ignore focus errors
    }
    if (this.overlayEnabled) {
      await this.injectOverlayIntoPage(entry.page);
    }
    return entry;
  }

  async openTab(url?: string): Promise<ManagedPage> {
    await this.ensureConnected();
    if (!this.context) {
      throw new Error('No browser context available.');
    }
    const page = await this.context.newPage();
    const entry = this.registerPage(page, true);
    this.activeTabId = entry.id;
    if (url) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    }
    if (this.overlayEnabled) {
      await this.injectOverlayIntoPage(page);
    }
    return entry;
  }

  async closeTab(tabId: string, force = false): Promise<{ closed: boolean; reason?: string }> {
    await this.ensureConnected();
    const entry = this.pages.get(tabId);
    if (!entry) {
      throw new Error(`Tab "${tabId}" not found.`);
    }
    if (!entry.openedByPilot && !force) {
      return {
        closed: false,
        reason:
          'Refusing to close a user-opened tab without force=true. Pass force=true to override.',
      };
    }
    await entry.page.close();
    this.pages.delete(tabId);
    if (this.activeTabId === tabId) {
      const next = this.pages.values().next().value as ManagedPage | undefined;
      this.activeTabId = next?.id ?? null;
    }
    return { closed: true };
  }

  async setOverlayEnabled(enabled: boolean): Promise<void> {
    this.overlayEnabled = enabled;
    await this.syncPages();
    for (const entry of this.pages.values()) {
      if (entry.page.isClosed()) continue;
      if (enabled) {
        await this.injectOverlayIntoPage(entry.page);
      } else {
        await entry.page
          .evaluate(() => {
            const w = window as unknown as {
              __chromePilotOverlay?: { disable?: () => void };
            };
            w.__chromePilotOverlay?.disable?.();
          })
          .catch(() => {});
      }
    }
  }

  async setOverlayStatus(
    page: Page,
    state: 'idle' | 'working' | 'acting' | 'done' | 'error',
    text: string,
    logKind?: string,
  ): Promise<void> {
    if (!this.overlayEnabled) return;
    await this.injectOverlayIntoPage(page);
    await page
      .evaluate(
        ({ s, t, lk }) => {
          const w = window as unknown as {
            __chromePilotOverlay?: {
              setStatus?: (state: string, text: string, logKind?: string) => void;
            };
          };
          w.__chromePilotOverlay?.setStatus?.(s, t, lk);
        },
        { s: state, t: text, lk: logKind },
      )
      .catch(() => {});
  }

  async showOverlayAction(
    page: Page,
    kind: string,
    rect: RectBox | null,
    label: string,
  ): Promise<void> {
    if (!this.overlayEnabled) return;
    await this.injectOverlayIntoPage(page);
    await page
      .evaluate(
        ({ k, r, l }) => {
          const w = window as unknown as {
            __chromePilotOverlay?: {
              showAction?: (kind: string, rect: RectBox | null, label: string) => void;
            };
          };
          w.__chromePilotOverlay?.showAction?.(k, r, l);
        },
        { k: kind, r: rect, l: label },
      )
      .catch(() => {});

    // Brief visual dwell so the human eye clearly sees the cursor glide onto the target before the action executes
    const envDelay = Number(process.env.CHROME_PILOT_CURSOR_DELAY_MS ?? '160');
    const delayMs = Number.isFinite(envDelay) ? Math.max(0, Math.min(envDelay, 1500)) : 160;
    if (rect && delayMs > 0) {
      await page.waitForTimeout(delayMs).catch(() => {});
    }
  }

  async addOverlayNote(page: Page, text: string): Promise<void> {
    if (!this.overlayEnabled) return;
    await this.injectOverlayIntoPage(page);
    await page
      .evaluate((msg) => {
        const w = window as unknown as {
          __chromePilotOverlay?: { note?: (text: string) => void };
        };
        w.__chromePilotOverlay?.note?.(msg);
      }, text)
      .catch(() => {});
  }

  async startTrace(options?: { screenshots?: boolean; snapshots?: boolean }): Promise<void> {
    await this.ensureConnected();
    if (!this.context) throw new Error('No browser context available for tracing.');
    if (this.tracingActive) {
      throw new Error('Tracing is already active. Call trace_control(action="stop") first.');
    }
    await this.context.tracing.start({
      screenshots: options?.screenshots ?? true,
      snapshots: options?.snapshots ?? true,
      sources: false,
    });
    this.tracingActive = true;
  }

  async stopTrace(filePath: string): Promise<{ savedTo: string }> {
    await this.ensureConnected();
    if (!this.context) throw new Error('No browser context available for tracing.');
    if (!this.tracingActive) {
      throw new Error('Tracing is not active. Call trace_control(action="start") first.');
    }
    await this.context.tracing.stop({ path: filePath });
    this.tracingActive = false;
    return { savedTo: filePath };
  }

  async getCdpSession(managed: ManagedPage): Promise<CDPSession> {
    if (!managed.cdpSession) {
      managed.cdpSession = await managed.page.context().newCDPSession(managed.page);
    }
    return managed.cdpSession;
  }

  async saveStorageState(filePath: string): Promise<{ savedTo: string }> {
    await this.ensureConnected();
    if (!this.context) throw new Error('No browser context available.');
    await this.context.storageState({ path: filePath });
    return { savedTo: filePath };
  }

  async emulate(
    managed: ManagedPage,
    options: EmulateOptions,
  ): Promise<{
    viewport?: { width: number; height: number };
    colorScheme?: string;
    reducedMotion?: string;
    networkThrottle?: NetworkThrottlePreset;
  }> {
    const applied: {
      viewport?: { width: number; height: number };
      colorScheme?: string;
      reducedMotion?: string;
      networkThrottle?: NetworkThrottlePreset;
    } = {};

    const presetSize = options.preset ? DEVICE_PRESETS[options.preset] : undefined;
    const width = options.width ?? presetSize?.width;
    const height = options.height ?? presetSize?.height;

    if (width && height) {
      await managed.page.setViewportSize({ width, height });
      applied.viewport = { width, height };
    }

    if (options.colorScheme !== undefined || options.reducedMotion !== undefined) {
      await managed.page.emulateMedia({
        colorScheme: options.colorScheme,
        reducedMotion: options.reducedMotion,
      });
      if (options.colorScheme) applied.colorScheme = options.colorScheme;
      if (options.reducedMotion) applied.reducedMotion = options.reducedMotion;
    }

    if (options.networkThrottle) {
      const profile = NETWORK_THROTTLE_PRESETS[options.networkThrottle];
      const cdp = await this.getCdpSession(managed);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', profile);
      applied.networkThrottle = options.networkThrottle;
    }

    return applied;
  }

  async addNetworkMock(
    ruleInput: Omit<NetworkMockRule, 'id'>,
  ): Promise<NetworkMockRule> {
    await this.ensureConnected();
    if (!this.context) {
      throw new Error('No browser context available for network mocking.');
    }

    const id = `mock-${this.nextMockSeq++}`;
    const rule: NetworkMockRule = { id, ...ruleInput };

    const handler = async (route: Route) => {
      const req = route.request();
      if (rule.method && req.method().toUpperCase() !== rule.method.toUpperCase()) {
        await route.fallback();
        return;
      }
      if (rule.delayMs && rule.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, rule.delayMs));
      }
      if (rule.abort) {
        await route.abort();
        return;
      }
      await route.fulfill({
        status: rule.status ?? 200,
        contentType: rule.contentType ?? 'application/json',
        headers: rule.headers,
        body: rule.body ?? '',
      });
    };

    await this.context.route(rule.urlPattern, handler);
    this.mockRoutes.set(id, { rule, handler });
    return rule;
  }

  listNetworkMocks(): NetworkMockRule[] {
    return Array.from(this.mockRoutes.values()).map((entry) => entry.rule);
  }

  async clearNetworkMocks(id?: string): Promise<number> {
    if (!this.context) return 0;
    if (id) {
      const found = this.mockRoutes.get(id);
      if (!found) return 0;
      await this.context.unroute(found.rule.urlPattern, found.handler);
      this.mockRoutes.delete(id);
      return 1;
    }

    let count = 0;
    for (const [mockId, entry] of this.mockRoutes.entries()) {
      await this.context.unroute(entry.rule.urlPattern, entry.handler);
      this.mockRoutes.delete(mockId);
      count++;
    }
    return count;
  }

  async disconnect(): Promise<void> {
    const cleanup = async () => {
      if (this.tracingActive && this.context) {
        await this.context.tracing.stop().catch(() => {});
        this.tracingActive = false;
      }

      for (const entry of this.pages.values()) {
        if (!entry.page.isClosed()) {
          await entry.page
            .evaluate(() => {
              const w = window as unknown as {
                __chromePilotOverlay?: { disable?: () => void };
              };
              w.__chromePilotOverlay?.disable?.();

              const stripRefs = (root: Document | ShadowRoot) => {
                for (const el of Array.from(root.querySelectorAll('[data-cp-ref]'))) {
                  el.removeAttribute('data-cp-ref');
                }
                for (const el of Array.from(root.querySelectorAll('*'))) {
                  if (el.shadowRoot) stripRefs(el.shadowRoot);
                }
              };
              stripRefs(document);
            })
            .catch(() => {});
        }
      }

      await this.clearNetworkMocks().catch(() => {});

      if (this.persistentContext && this.context) {
        await this.context.close().catch(() => {});
      } else if (this.browser) {
        await this.browser.close().catch(() => {});
      }
    };

    await Promise.race([
      cleanup(),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);

    this.browser = null;
    this.context = null;
    this.persistentContext = false;
    this.connectionKind = null;
    this.cdpUrl = null;
    this.pages.clear();
    this.activeTabId = null;
  }

  async discoverCdpUrl(explicitUrl?: string): Promise<string | null> {
    if (explicitUrl) {
      return (await this.probeCdp(explicitUrl)) ? explicitUrl : null;
    }

    // 1. Check standard HTTP CDP ports first
    for (const port of [9222, 9223, 9229]) {
      const candidate = `http://127.0.0.1:${port}`;
      if (await this.probeCdp(candidate)) {
        return candidate;
      }
    }

    // 2. Check Chrome/Edge/Brave/Chromium DevToolsActivePort files (Windows, macOS, Linux).
    // Chrome 136+ `chrome://inspect/#remote-debugging` disables HTTP `/json/version` and only
    // accepts direct WebSocket connections to `ws://127.0.0.1:<port><wsPath>` from line 2!
    const home = homedir();
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const portFiles = [
      join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Microsoft Edge', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Arc', 'User Data', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Chromium', 'DevToolsActivePort'),
      join(home, '.config', 'google-chrome', 'DevToolsActivePort'),
      join(home, '.config', 'google-chrome-beta', 'DevToolsActivePort'),
      join(home, '.config', 'microsoft-edge', 'DevToolsActivePort'),
      join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
      join(home, '.config', 'chromium', 'DevToolsActivePort'),
      join(home, 'snap', 'chromium', 'common', 'chromium', 'DevToolsActivePort'),
    ];

    for (const file of portFiles) {
      try {
        const raw = (await readFile(file, 'utf8')).trim();
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const port = Number(lines[0]);
        const wsPath = lines[1] && lines[1].startsWith('/') ? lines[1] : '/devtools/browser';
        if (Number.isInteger(port) && port > 0 && port < 65536) {
          const httpCandidate = `http://127.0.0.1:${port}`;
          if (await this.probeCdp(httpCandidate)) {
            return httpCandidate;
          }
          if (lines[1] && (await this.probeTcpPort('127.0.0.1', port))) {
            return `ws://127.0.0.1:${port}${wsPath}`;
          }
        }
      } catch {
        // File does not exist or unreadable
      }
    }

    return null;
  }

  private probeTcpPort(host: string, port: number, timeoutMs = 800): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new Socket();
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
      socket.connect(port, host);
    });
  }

  private async probeCdp(cdpUrl: string): Promise<boolean> {
    try {
      if (/^wss?:\/\//i.test(cdpUrl)) {
        const parsed = new URL(cdpUrl);
        const port = Number(parsed.port || (parsed.protocol === 'wss:' ? 443 : 80));
        return await this.probeTcpPort(parsed.hostname || '127.0.0.1', port);
      }
      const base = cdpUrl.replace(/\/$/, '');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`${base}/json/version`, { signal: controller.signal });
      clearTimeout(timer);
      return res.ok;
    } catch {
      return false;
    }
  }

  private async attachToBrowser(browser: Browser): Promise<void> {
    const contexts = browser.contexts();
    this.context = contexts[0] ?? (await browser.newContext());
    for (const ctx of browser.contexts()) {
      await this.setupContext(ctx);
      for (const page of ctx.pages()) {
        if (!page.isClosed()) {
          this.registerPage(page, false);
        }
      }
    }

    if (!this.activeTabId) {
      const first = this.pages.values().next().value as ManagedPage | undefined;
      this.activeTabId = first?.id ?? null;
    }
  }

  private async setupContext(context: BrowserContext): Promise<void> {
    if (!this.initScriptAdded.has(context)) {
      this.initScriptAdded.add(context);
      if (!this.disableOverlay) {
        await context.addInitScript(OVERLAY_INIT_SCRIPT);
      }
      context.on('page', (page) => {
        const entry = this.registerPage(page, true);
        if (!this.activeTabId) {
          this.activeTabId = entry.id;
        }
      });
    }
  }

  private registerPage(page: Page, openedByPilot: boolean): ManagedPage {
    const existingId = this.pageToId.get(page);
    if (existingId && this.pages.has(existingId)) {
      return this.pages.get(existingId)!;
    }

    const id = `tab-${this.nextTabSeq++}`;
    const diagnostics = new PageDiagnostics();
    diagnostics.attach(page);

    page.on('dialog', async (dialog: Dialog) => {
      const policy = this.dialogPolicy;
      const record: DialogRecord = {
        timestamp: new Date().toISOString(),
        type: dialog.type(),
        message: dialog.message(),
        action: policy.mode === 'dismiss' ? 'dismissed' : 'accepted',
        promptText: dialog.type() === 'prompt' ? policy.promptText : undefined,
      };
      this.dialogs.push(record);
      if (this.dialogs.length > 100) {
        this.dialogs.splice(0, this.dialogs.length - 100);
      }
      try {
        if (policy.mode === 'dismiss') {
          await dialog.dismiss();
        } else {
          await dialog.accept(dialog.type() === 'prompt' ? policy.promptText : undefined);
        }
      } catch {
        // Dialog already handled
      }
    });

    const entry: ManagedPage = {
      id,
      page,
      diagnostics,
      openedByPilot,
      refLocatorMap: new Map(),
    };
    this.pages.set(id, entry);
    this.pageToId.set(page, id);

    page.on('domcontentloaded', () => {
      if (!this.overlayEnabled) {
        page
          .evaluate(() => {
            const w = window as unknown as {
              __chromePilotOverlay?: { disable?: () => void };
            };
            w.__chromePilotOverlay?.disable?.();
          })
          .catch(() => {});
      }
    });

    page.on('close', () => {
      this.pages.delete(id);
      if (this.activeTabId === id) {
        const next = this.pages.values().next().value as ManagedPage | undefined;
        this.activeTabId = next?.id ?? null;
      }
    });

    return entry;
  }

  private async syncPages(): Promise<void> {
    if (!this.browser || !this.browser.isConnected()) return;
    for (const ctx of this.browser.contexts()) {
      if (!this.context) {
        this.context = ctx;
      }
      await this.setupContext(ctx);
      for (const p of ctx.pages()) {
        if (!p.isClosed()) {
          this.registerPage(p, false);
        }
      }
    }
    for (const [id, entry] of this.pages.entries()) {
      if (entry.page.isClosed()) {
        this.pages.delete(id);
      }
    }
    if (this.activeTabId && !this.pages.has(this.activeTabId)) {
      const next = this.pages.values().next().value as ManagedPage | undefined;
      this.activeTabId = next?.id ?? null;
    }
  }

  private async injectOverlayIntoPage(page: Page): Promise<void> {
    if (!this.overlayEnabled || page.isClosed()) return;
    await page.evaluate(OVERLAY_INIT_SCRIPT).catch(() => {});
  }
}
