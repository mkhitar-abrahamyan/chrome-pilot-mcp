import { stat } from 'node:fs/promises';
import type { Page, ConsoleMessage, Download, Request, Response } from 'playwright-core';
import { sanitizeResponseSnippet, sanitizeText, sanitizeUrl } from './masking.js';
import type {
  ConsoleRecord,
  DiagnosticsDelta,
  DownloadRecord,
  NetworkRecord,
  PageErrorRecord,
} from './types.js';

const MAX_RECORDS = 500;

export interface DiagnosticsMark {
  consoleIndex: number;
  pageErrorIndex: number;
  networkIndex: number;
  downloadIndex: number;
}

export class PageDiagnostics {
  private consoleLogs: ConsoleRecord[] = [];
  private pageErrors: PageErrorRecord[] = [];
  private networkLogs: NetworkRecord[] = [];
  private downloads: DownloadRecord[] = [];
  private pendingTasks = new Set<Promise<void>>();
  private attached = false;

  attach(page: Page): void {
    if (this.attached) return;
    this.attached = true;

    page.on('console', (msg: ConsoleMessage) => {
      const record: ConsoleRecord = {
        timestamp: new Date().toISOString(),
        type: msg.type(),
        text: sanitizeText(msg.text()),
        url: msg.location()?.url ? sanitizeUrl(msg.location().url) : undefined,
      };
      this.pushCapped(this.consoleLogs, record);
    });

    page.on('pageerror', (err: Error) => {
      const record: PageErrorRecord = {
        timestamp: new Date().toISOString(),
        message: sanitizeText(err.message || String(err)),
        stack: err.stack ? sanitizeText(err.stack).slice(0, 600) : undefined,
      };
      this.pushCapped(this.pageErrors, record);
    });

    page.on('requestfailed', (req: Request) => {
      const failure = req.failure()?.errorText || 'request failed';
      // Cancelled requests (e.g. navigation aborts) are usually noise, not failures
      if (failure.includes('ERR_ABORTED')) return;
      const record: NetworkRecord = {
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: sanitizeUrl(req.url()),
        resourceType: req.resourceType(),
        ok: false,
        failureText: failure,
      };
      this.pushCapped(this.networkLogs, record);
    });

    page.on('response', (res: Response) => {
      const req = res.request();
      const status = res.status();
      const record: NetworkRecord = {
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: sanitizeUrl(req.url()),
        resourceType: req.resourceType(),
        status,
        ok: status < 400,
      };
      this.pushCapped(this.networkLogs, record);

      if (status >= 400) {
        const ct = (res.headers()['content-type'] || '').toLowerCase();
        if (ct.includes('json') || ct.includes('text') || ct.includes('xml') || ct === '') {
          const task = res
            .text()
            .then((body) => {
              if (body) {
                record.responseBody = sanitizeResponseSnippet(body, 400);
              }
            })
            .catch(() => {})
            .finally(() => {
              this.pendingTasks.delete(task);
            });
          this.pendingTasks.add(task);
        }
      }
    });

    page.on('download', (download: Download) => {
      const record: DownloadRecord = {
        timestamp: new Date().toISOString(),
        suggestedFilename: download.suggestedFilename(),
        url: sanitizeUrl(download.url()),
      };
      this.pushCapped(this.downloads, record);

      const task = (async () => {
        try {
          const failure = await download.failure();
          if (failure) {
            record.failure = failure;
            return;
          }
          const savedPath = await download.path();
          if (savedPath) {
            record.savedPath = savedPath;
            const info = await stat(savedPath).catch(() => null);
            if (info) record.bytes = info.size;
          }
        } catch {
          // Download may not expose local path in remote CDP contexts
        }
      })().finally(() => {
        this.pendingTasks.delete(task);
      });
      this.pendingTasks.add(task);
    });
  }

  mark(): DiagnosticsMark {
    return {
      consoleIndex: this.consoleLogs.length,
      pageErrorIndex: this.pageErrors.length,
      networkIndex: this.networkLogs.length,
      downloadIndex: this.downloads.length,
    };
  }

  async flush(timeoutMs = 500): Promise<void> {
    if (this.pendingTasks.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.pendingTasks)),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  diffSince(mark: DiagnosticsMark): DiagnosticsDelta {
    const newConsoleErrors = this.consoleLogs
      .slice(mark.consoleIndex)
      .filter((c) => c.type === 'error' || c.type === 'assert');
    const newPageErrors = this.pageErrors.slice(mark.pageErrorIndex);
    const newFailedRequests = this.networkLogs
      .slice(mark.networkIndex)
      .filter((n) => !n.ok);
    const newDownloads = this.downloads.slice(mark.downloadIndex);

    return {
      newConsoleErrors,
      newPageErrors,
      newFailedRequests,
      ...(newDownloads.length ? { newDownloads } : {}),
    };
  }

  query(options?: {
    failedOnly?: boolean;
    urlPattern?: string;
    consoleTypes?: string[];
    limit?: number;
  }): {
    console: ConsoleRecord[];
    pageErrors: PageErrorRecord[];
    network: NetworkRecord[];
    downloads: DownloadRecord[];
  } {
    const limit = Math.max(1, Math.min(options?.limit ?? 50, MAX_RECORDS));
    let urlRegex: RegExp | null = null;
    if (options?.urlPattern) {
      try {
        urlRegex = new RegExp(options.urlPattern, 'i');
      } catch (err) {
        throw new Error(
          `Invalid urlPattern regex "${options.urlPattern}": ${(err as Error).message}`,
        );
      }
    }

    let consoleList = this.consoleLogs;
    if (options?.consoleTypes?.length) {
      const set = new Set(options.consoleTypes);
      consoleList = consoleList.filter((c) => set.has(c.type));
    }

    let netList = this.networkLogs;
    if (options?.failedOnly) {
      netList = netList.filter((n) => !n.ok);
    }
    if (urlRegex) {
      netList = netList.filter((n) => urlRegex.test(n.url));
    }

    return {
      console: consoleList.slice(-limit),
      pageErrors: this.pageErrors.slice(-limit),
      network: netList.slice(-limit),
      downloads: this.downloads.slice(-limit),
    };
  }

  clear(): void {
    this.consoleLogs = [];
    this.pageErrors = [];
    this.networkLogs = [];
    this.downloads = [];
  }

  private pushCapped<T>(arr: T[], item: T): void {
    arr.push(item);
    if (arr.length > MAX_RECORDS) {
      arr.splice(0, arr.length - MAX_RECORDS);
    }
  }
}
