import type { Page } from 'playwright-core';
import type { PageDiagnostics } from './diagnostics.js';

export type GuardKind =
  | 'captcha'
  | 'cloudflare_challenge'
  | 'linkedin_checkpoint'
  | 'login_wall'
  | 'rate_limit';

export interface PageGuardResult {
  blocked: boolean;
  guardKind?: GuardKind;
  reason?: string;
  url: string;
  title: string;
  statusCodes: number[];
}

const CHECKPOINT_URL_PATTERNS: Array<{ kind: GuardKind; re: RegExp; reason: string }> = [
  {
    kind: 'linkedin_checkpoint',
    re: /linkedin\.com\/checkpoint\/(challenge|lg|rp)/i,
    reason: 'LinkedIn security checkpoint or challenge detected',
  },
  {
    kind: 'login_wall',
    re: /linkedin\.com\/(uas\/login|authwall|login)/i,
    reason: 'LinkedIn login or authwall detected',
  },
  {
    kind: 'captcha',
    re: /\/captcha|challenges\.cloudflare\.com/i,
    reason: 'CAPTCHA or challenge URL detected',
  },
];

const CAPTCHA_IFRAME_PATTERN =
  /recaptcha|hcaptcha|turnstile|arkoselabs|funcaptcha|geetest|captcha/i;

const CHALLENGE_TEXT_PATTERNS: Array<{ kind: GuardKind; re: RegExp; reason: string }> = [
  {
    kind: 'cloudflare_challenge',
    re: /verify you are human|just a moment\.\.\.|checking if the site connection is secure|cloudflare ray id/i,
    reason: 'Cloudflare or anti-bot verification page detected',
  },
  {
    kind: 'linkedin_checkpoint',
    re: /let['’]s do a quick security check|unusual activity|verify your identity|enter the verification code/i,
    reason: 'Security verification checkpoint detected in page text',
  },
];

/**
 * Read-only detector for CAPTCHA, 2FA, login walls, LinkedIn checkpoints, and HTTP 429/999 blocks.
 * Never interacts with or bypasses challenges — callers must halt automation and notify a human.
 */
export async function checkPageGuards(
  page: Page,
  diagnostics?: PageDiagnostics,
): Promise<PageGuardResult> {
  const url = page.url();
  const title = await page.title().catch(() => '');

  const recentStatuses: number[] = [];
  if (diagnostics) {
    const failed = diagnostics.query({ failedOnly: true, limit: 15 }).network;
    for (const req of failed) {
      if (typeof req.status === 'number') {
        recentStatuses.push(req.status);
      }
    }
  }

  // 1. Network anti-scrape / rate-limit signals (HTTP 999 on LinkedIn, HTTP 429 globally).
  if (recentStatuses.includes(999) || recentStatuses.includes(429)) {
    const code = recentStatuses.includes(999) ? 999 : 429;
    return {
      blocked: true,
      guardKind: 'rate_limit',
      reason: `HTTP ${code} anti-automation/rate-limit response detected`,
      url,
      title,
      statusCodes: recentStatuses,
    };
  }

  // 2. Known checkpoint / authwall URLs.
  for (const check of CHECKPOINT_URL_PATTERNS) {
    if (check.re.test(url)) {
      return {
        blocked: true,
        guardKind: check.kind,
        reason: check.reason,
        url,
        title,
        statusCodes: recentStatuses,
      };
    }
  }

  // 3. Read-only inspection of iframe sources & visible body text (never touches cross-origin DOM).
  const domProbe = await page
    .evaluate(() => {
      const iframes = Array.from(document.querySelectorAll('iframe')).map((el) => ({
        src: el.getAttribute('src') || '',
        title: el.getAttribute('title') || '',
      }));
      const hasCaptchaWidget = Boolean(
        document.querySelector(
          '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], #captcha-internal',
        ),
      );
      const textSample = (document.body?.innerText || '').slice(0, 4000);
      return { iframes, hasCaptchaWidget, textSample };
    })
    .catch(() => ({ iframes: [], hasCaptchaWidget: false, textSample: '' }));

  if (
    domProbe.hasCaptchaWidget ||
    domProbe.iframes.some(
      (f) => CAPTCHA_IFRAME_PATTERN.test(f.src) || CAPTCHA_IFRAME_PATTERN.test(f.title),
    )
  ) {
    return {
      blocked: true,
      guardKind: 'captcha',
      reason: 'CAPTCHA widget or challenge iframe detected on page',
      url,
      title,
      statusCodes: recentStatuses,
    };
  }

  const combinedText = `${title}\n${domProbe.textSample}`;
  for (const check of CHALLENGE_TEXT_PATTERNS) {
    if (check.re.test(combinedText)) {
      return {
        blocked: true,
        guardKind: check.kind,
        reason: check.reason,
        url,
        title,
        statusCodes: recentStatuses,
      };
    }
  }

  return {
    blocked: false,
    url,
    title,
    statusCodes: recentStatuses,
  };
}
