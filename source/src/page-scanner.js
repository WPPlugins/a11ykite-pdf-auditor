/**
 * A11yKite client-side WCAG page scanner.
 *
 * - Scans a SAME-ORIGIN page in a hidden iframe using the locally bundled axe.min.js.
 * - Strict admin-origin check before any iframe / popup is created (CROSS_ORIGIN is final).
 * - HEAD preflight: 405/501 are skipped; other HTTP errors stop the scan (HTTP_ERROR).
 * - After load, verifies the final URL: login screen -> LOGIN_PAGE, any redirect beyond a
 *   trailing-slash difference -> REDIRECT_MISMATCH, so results are never saved for the wrong page.
 * - X-Frame-Options / CSP frame-ancestors / load timeout -> FRAME_BLOCKED / FRAME_TIMEOUT, which
 *   the UI may retry MANUALLY in a separate tab (scanPageViaPopup).
 * - Overall 25 s budget with AbortController covering HEAD, frame load, axe injection and axe.run().
 * - Stored details never contain DOM HTML snippets or raw failureSummary text.
 */

import { createLinkedAbortController, delay, raceWithSignal, throwIfAborted } from './abort-utils.js';

export const DEFAULT_WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
export const DEFAULT_SCAN_TIMEOUT_MS = 25000;
export const DEFAULT_FRAME_LOAD_TIMEOUT_MS = 15000;
export const MAX_SELECTORS_PER_RULE = 10;
export const MAX_SELECTOR_LENGTH = 300;
export const DETAILS_BUDGET_BYTES = 48000;

const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];
const SEVERITY_ORDER = { critical: 0, serious: 1, moderate: 2, minor: 3 };

export const SCAN_ERROR_CODES = Object.freeze({
  FRAME_BLOCKED: 'FRAME_BLOCKED',
  FRAME_TIMEOUT: 'FRAME_TIMEOUT',
  CROSS_ORIGIN: 'CROSS_ORIGIN',
  HTTP_ERROR: 'HTTP_ERROR',
  LOGIN_PAGE: 'LOGIN_PAGE',
  PASSWORD_PROTECTED: 'PASSWORD_PROTECTED',
  REDIRECT_MISMATCH: 'REDIRECT_MISMATCH',
  INVALID_RESULT: 'INVALID_RESULT',
  AXE_LOAD_FAILED: 'AXE_LOAD_FAILED',
  POPUP_BLOCKED: 'POPUP_BLOCKED',
  POPUP_CLOSED: 'POPUP_CLOSED',
  TIMEOUT: 'TIMEOUT',
  ABORTED: 'ABORTED',
  INVALID_URL: 'INVALID_URL',
  SCAN_FAILED: 'SCAN_FAILED',
});

const C = SCAN_ERROR_CODES;

/** Error codes for which a manual "Scan in New Tab" retry makes sense. */
const POPUP_RETRYABLE_CODES = new Set([C.FRAME_BLOCKED, C.FRAME_TIMEOUT]);

const ERROR_INFO = {
  [C.FRAME_BLOCKED]: {
    title: 'Page blocked hidden-frame scanning',
    tip: 'The page sends X-Frame-Options or CSP frame-ancestors, or failed to load in the frame. Click "Scan in New Tab" to retry it in a temporary browser tab.',
  },
  [C.FRAME_TIMEOUT]: {
    title: 'Page did not finish loading in the hidden frame',
    tip: 'The page may block framing or load very slowly. Click "Scan in New Tab" to retry it in a temporary browser tab.',
  },
  [C.CROSS_ORIGIN]: {
    title: 'URL is not on this site',
    tip: 'Only URLs on the same origin as this WordPress admin screen can be scanned. Check the Site Address (URL) setting and open the admin through the same domain/protocol.',
  },
  [C.HTTP_ERROR]: {
    title: 'Page returned an HTTP error',
    tip: 'Open the URL in a browser to confirm it is published and reachable, then scan again.',
  },
  [C.LOGIN_PAGE]: {
    title: 'Login screen was loaded instead of the page',
    tip: 'Your session may have expired or the page requires other permissions. Reload the admin page, log in again, and rescan. No result was saved.',
  },
  [C.PASSWORD_PROTECTED]: {
    title: 'Page is password-protected',
    tip: 'The page displayed a WordPress password form instead of post content. Unlock the post in the browser or exclude password-protected posts. No result was saved.',
  },
  [C.REDIRECT_MISMATCH]: {
    title: 'Page redirected to a different URL',
    tip: 'The scanned URL redirected elsewhere, so the result was not saved to avoid recording the wrong page. Update the permalink or scan the final URL directly.',
  },
  [C.INVALID_RESULT]: {
    title: 'axe-core returned an incomplete result',
    tip: 'The page was not marked as passing. Retry the scan; if it keeps failing, a script on the page may interfere with axe-core.',
  },
  [C.AXE_LOAD_FAILED]: {
    title: 'Bundled axe-core could not be loaded into the page',
    tip: 'A Content-Security-Policy on the page may block scripts from the plugin folder. Retry, or temporarily relax the CSP for logged-in administrators.',
  },
  [C.POPUP_BLOCKED]: {
    title: 'Browser blocked the scan tab',
    tip: 'Allow pop-ups for this admin page, then click "Scan in New Tab" again.',
  },
  [C.POPUP_CLOSED]: {
    title: 'Scan tab was closed early',
    tip: 'Keep the temporary scan tab open until the scan finishes.',
  },
  [C.TIMEOUT]: {
    title: 'Scan timed out',
    tip: 'The scan exceeded its time limit and was cancelled. Retry when the site is less busy.',
  },
  [C.ABORTED]: {
    title: 'Scan stopped',
    tip: 'The scan was stopped before it finished. No result was saved.',
  },
  [C.INVALID_URL]: {
    title: 'Invalid URL',
    tip: 'Only http(s) URLs can be scanned.',
  },
  [C.SCAN_FAILED]: {
    title: 'Scan failed',
    tip: 'Retry the scan. If it keeps failing, open the page in a browser to check for errors.',
  },
};

export const REMEDIATION_TIPS = {
  'color-contrast':
    'Increase foreground/background contrast to at least 4.5:1 for normal text (3:1 for large text >= 18pt or 14pt bold).',
  'image-alt':
    'Add descriptive alt text for informative images, or empty alt="" for purely decorative images.',
  label:
    'Associate every form control with a visible <label for="..."> element or an explicit aria-label / aria-labelledby.',
  'link-name':
    'Give links clear, descriptive text (or aria-label on icon-only links) so screen readers announce the destination.',
  'button-name':
    'Ensure every button has visible text, an aria-label, or a screen-reader-only label describing its action.',
  'document-title':
    'Provide a unique, descriptive <title> element summarizing the page topic and site name.',
  'html-has-lang':
    'Add a valid lang attribute to the <html> element (e.g., <html lang="en">) so assistive tech uses the right pronunciation.',
  'heading-order':
    'Structure headings sequentially (h1 -> h2 -> h3) without skipping heading levels.',
  'landmark-one-main':
    'Wrap primary page content in a single <main> landmark so keyboard and screen-reader users can jump straight to content.',
  region:
    'Place all page content inside semantic landmarks (<header>, <nav>, <main>, <footer>) or ARIA regions.',
  'frame-title':
    'Add a concise, descriptive title attribute to every <iframe> describing its embedded content.',
  'target-size':
    'Ensure interactive targets (buttons, links, controls) meet WCAG 2.2 AA minimum 24x24 CSS pixel size or spacing.',
  'meta-viewport':
    'Do not disable pinch-to-zoom (remove user-scalable=no and ensure maximum-scale >= 2).',
  bypass:
    'Provide a visible-on-focus "Skip to content" link or landmark navigation to bypass repeated blocks.',
  'aria-required-attr':
    'Include all required ARIA state and property attributes for the assigned ARIA role.',
  'aria-valid-attr-value':
    'Verify ARIA attribute values match allowed tokens, booleans, or existing element IDs.',
  'duplicate-id-aria':
    'Ensure IDs referenced by aria-labelledby, aria-describedby, or <label for> are unique on the page.',
};

const NEEDS_REVIEW_TIP =
  'axe-core could not decide this rule automatically (for example text over images or hidden content). Review the listed elements manually.';

export class ScanError extends Error {
  /**
   * @param {string} code One of SCAN_ERROR_CODES.
   * @param {string} message Human readable message.
   * @param {{ finalUrl?: string | null, httpStatus?: number | null, header?: string | null }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
    this.finalUrl = extra.finalUrl ?? null;
    this.httpStatus = extra.httpStatus ?? null;
    this.header = extra.header ?? null;
  }
}

const makeAbortedError = () => new ScanError(C.ABORTED, 'Scan was stopped before it finished.');

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Extracts WCAG criterion identifiers (e.g. "1.4.3", "2.4.11") from axe tags.
 * @param {string[]} tags
 * @returns {string[]}
 */
export function extractWcagCriteria(tags = []) {
  const criteria = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const match = /^wcag(\d)(\d)(\d+)$/.exec(String(tag));
    if (match) {
      criteria.push(`${match[1]}.${match[2]}.${match[3]}`);
    }
  }
  return criteria;
}

/**
 * @param {{ id?: string, help?: string }} violation
 * @returns {string}
 */
export function getRemediationTip(violation) {
  if (!violation) return '';
  if (violation.id && REMEDIATION_TIPS[violation.id]) {
    return REMEDIATION_TIPS[violation.id];
  }
  return violation.help
    ? `${violation.help}. Review the flagged selector and update the HTML/ARIA markup or theme template.`
    : 'Inspect the flagged element and align markup with WCAG 2.2 AA requirements.';
}

/**
 * @param {string} targetUrl
 * @param {string} [baseUrl]
 * @returns {URL}
 */
export function resolveTargetUrl(targetUrl, baseUrl) {
  const raw = targetUrl == null ? '' : String(targetUrl).trim();
  if (!raw) {
    throw new ScanError(C.INVALID_URL, 'Target URL is empty.');
  }
  const fallbackBase =
    baseUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  const resolved = new URL(raw, fallbackBase);
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new ScanError(C.INVALID_URL, `Unsupported URL protocol: ${resolved.protocol}`);
  }
  return resolved;
}

/**
 * Normalizes a URL for "same page" comparison: drops the fragment and a trailing slash only.
 * @param {string} url
 * @returns {string}
 */
export function normalizeUrlForComparison(url) {
  const parsed = new URL(url);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '') pathname = '/';
  return `${parsed.origin}${pathname}${parsed.search}`;
}

/**
 * True when both URLs point to the same page (allowing only a trailing-slash / fragment difference).
 * @param {string} requestedUrl
 * @param {string} finalUrl
 */
export function isSameTargetUrl(requestedUrl, finalUrl) {
  try {
    return normalizeUrlForComparison(requestedUrl) === normalizeUrlForComparison(finalUrl);
  } catch {
    return false;
  }
}

/**
 * Detects the WordPress login screen.
 * @param {Document | null | undefined} doc
 * @param {string | null | undefined} finalUrl
 */
export function detectLoginPage(doc, finalUrl) {
  if (finalUrl) {
    try {
      if (/\/wp-login\.php$/i.test(new URL(finalUrl).pathname)) return true;
    } catch {
      // ignore malformed URL
    }
  }
  if (!doc) return false;
  try {
    if (typeof doc.getElementById === 'function' && doc.getElementById('loginform')) return true;
    if (doc.body && doc.body.classList && doc.body.classList.contains('login')) return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Detects WordPress password-protected post prompt screens.
 * @param {Document | null | undefined} doc
 */
export function detectPasswordProtectedPage(doc) {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  try {
    return Boolean(
      doc.querySelector('form.post-password-form') ||
        doc.querySelector('form[action*="action=postpass"]') ||
        doc.querySelector('input[name="post_password"]')
    );
  } catch {
    return false;
  }
}

/**
 * Checks X-Frame-Options and CSP frame-ancestors headers.
 * @param {Headers | Record<string, string> | null | undefined} headers
 * @param {string} [currentOrigin]
 * @returns {{ blocked: boolean, reason: string | null, header: string | null }}
 */
export function checkFrameBlockingHeaders(headers, currentOrigin) {
  if (!headers) {
    return { blocked: false, reason: null, header: null };
  }

  const getHeader = (name) => {
    if (typeof headers.get === 'function') {
      return headers.get(name);
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  };

  const origin = currentOrigin || '';

  const xfo = String(getHeader('x-frame-options') || '').trim().toUpperCase();
  if (xfo === 'DENY') {
    return {
      blocked: true,
      header: 'X-Frame-Options: DENY',
      reason: 'Target URL sends X-Frame-Options: DENY, preventing hidden iframe scanning.',
    };
  }
  if (xfo.startsWith('ALLOW-FROM')) {
    const allowedOrigin = xfo.replace(/^ALLOW-FROM\s+/i, '').trim();
    if (!origin || allowedOrigin.toLowerCase() !== origin.toLowerCase()) {
      return {
        blocked: true,
        header: `X-Frame-Options: ${xfo}`,
        reason: `Target URL restricts framing via ${xfo}.`,
      };
    }
  }

  const csp = String(getHeader('content-security-policy') || '');
  if (csp) {
    const directives = csp.split(';').map((d) => d.trim());
    const frameAncestors = directives.find((d) => /^frame-ancestors\b/i.test(d));
    if (frameAncestors) {
      const tokens = frameAncestors
        .replace(/^frame-ancestors\s*/i, '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const lowerTokens = tokens.map((t) => t.toLowerCase());
      const allowsSelf = lowerTokens.includes("'self'");
      const allowsOrigin =
        Boolean(origin) && lowerTokens.some((t) => t === '*' || t === origin.toLowerCase());
      if (lowerTokens.includes("'none'") || (!allowsSelf && !allowsOrigin)) {
        return {
          blocked: true,
          header: `Content-Security-Policy: ${frameAncestors}`,
          reason: `Target URL CSP "${frameAncestors}" blocks iframe embedding.`,
        };
      }
    }
  }

  return { blocked: false, reason: null, header: null };
}

/**
 * HEAD preflight. 405/501 (HEAD unsupported) and network errors are skipped so the frame
 * load stays authoritative; any other HTTP error stops the scan.
 * @param {string} targetUrl
 * @param {{ fetchImpl?: typeof fetch, currentOrigin?: string, signal?: AbortSignal }} [options]
 */
export async function preflightTarget(targetUrl, options = {}) {
  const doFetch = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!doFetch) {
    return { ok: true, skipped: true };
  }

  let response;
  try {
    response = await raceWithSignal(
      doFetch(targetUrl, {
        method: 'HEAD',
        credentials: 'same-origin',
        redirect: 'follow',
        signal: options.signal,
      }),
      options.signal,
      makeAbortedError
    );
  } catch (err) {
    if (options.signal && options.signal.aborted) throw err;
    return { ok: true, skipped: true, reason: 'network' };
  }

  const status = Number(response && response.status != null ? response.status : 200);
  if (status === 405 || status === 501) {
    return { ok: true, skipped: true, httpStatus: status };
  }

  const ok = response && typeof response.ok === 'boolean' ? response.ok : status < 400;
  if (!ok) {
    return {
      ok: false,
      errorCode: C.HTTP_ERROR,
      httpStatus: status,
      message: `Target URL returned HTTP ${status}. No result was saved.`,
    };
  }

  const finalUrl = response && response.url ? String(response.url) : null;
  if (response && response.redirected && finalUrl && !isSameTargetUrl(targetUrl, finalUrl)) {
    const isLogin = detectLoginPage(null, finalUrl);
    return {
      ok: false,
      errorCode: isLogin ? C.LOGIN_PAGE : C.REDIRECT_MISMATCH,
      httpStatus: status,
      finalUrl,
      message: isLogin
        ? 'The URL redirected to the WordPress login screen. No result was saved.'
        : `The URL redirected to ${finalUrl}. No result was saved.`,
    };
  }

  return {
    ok: true,
    httpStatus: status,
    finalUrl,
    frame: checkFrameBlockingHeaders(response ? response.headers : null, options.currentOrigin),
  };
}

function flattenTarget(target) {
  if (Array.isArray(target)) {
    return target
      .map((part) => (Array.isArray(part) ? part.map(String).join(' >>> ') : String(part)))
      .join(' ');
  }
  return target == null ? '' : String(target);
}

function sanitizeHelpUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

/**
 * Redacts embedded URLs, query parameters, and form values from CSS selectors so sensitive tokens
 * inside href/src/action/value/data-* attribute selectors are not persisted.
 * @param {string} selector
 * @returns {string}
 */
export function sanitizeSelector(selector) {
  if (selector == null) return '';
  let out = String(selector);
  out = out.replace(
    /\[\s*(href|src|srcset|action|formaction|poster|value|content|data-[a-z0-9_-]+)\s*(?:[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]]+))\s*\]/gi,
    '[$1]'
  );
  out = out.replace(/https?:\/\/[^\s"'\]\)]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return match.replace(/[?#].*$/, '');
    }
  });
  return out;
}

function toRuleDetail(rule, type, maxSelectors) {
  const nodes = Array.isArray(rule && rule.nodes) ? rule.nodes : [];
  const impact = IMPACTS.includes(rule && rule.impact) ? rule.impact : 'moderate';
  return {
    id: String((rule && rule.id) || 'unknown-rule'),
    type,
    impact,
    description: String((rule && rule.description) || ''),
    help: String((rule && (rule.help || rule.id)) || 'Accessibility issue'),
    helpUrl: sanitizeHelpUrl(rule && rule.helpUrl),
    tags: Array.isArray(rule && rule.tags) ? rule.tags.map(String).slice(0, 20) : [],
    wcagCriteria: extractWcagCriteria(rule && rule.tags),
    nodeCount: nodes.length,
    selectors: nodes
      .slice(0, maxSelectors)
      .map((node) => sanitizeSelector(flattenTarget(node && node.target)).slice(0, MAX_SELECTOR_LENGTH))
      .filter(Boolean),
    remediationTip: type === 'violation' ? getRemediationTip(rule) : NEEDS_REVIEW_TIP,
  };
}

function byteLength(value) {
  const json = JSON.stringify(value);
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(json).length;
  }
  return json.length * 3;
}

function sortBySeverity(list) {
  return list.sort((a, b) => SEVERITY_ORDER[a.impact] - SEVERITY_ORDER[b.impact]);
}

/**
 * True when raw axe-core output has the arrays required for a trustworthy verdict.
 * @param {any} raw
 */
export function validateAxeResults(raw) {
  return (
    Boolean(raw) &&
    typeof raw === 'object' &&
    Array.isArray(raw.violations) &&
    Array.isArray(raw.incomplete)
  );
}

/**
 * Summarizes raw axe-core run() output. Throws ScanError(INVALID_RESULT) when the
 * violations/incomplete arrays are missing so a broken run can never become "pass".
 * @param {any} axeResults
 * @param {{ tags?: string[], budgetBytes?: number }} [options]
 */
export function summarizeAxeResults(axeResults, options = {}) {
  if (!validateAxeResults(axeResults)) {
    throw new ScanError(
      C.INVALID_RESULT,
      'axe-core returned a result without violations/incomplete arrays; the page was not marked as passing.'
    );
  }

  const violations = axeResults.violations;
  const incomplete = axeResults.incomplete;
  const passes = Array.isArray(axeResults.passes) ? axeResults.passes : [];
  const inapplicable = Array.isArray(axeResults.inapplicable) ? axeResults.inapplicable : [];

  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  let totalNodes = 0;
  for (const violation of violations) {
    const impact = IMPACTS.includes(violation && violation.impact) ? violation.impact : 'moderate';
    counts[impact] += 1;
    totalNodes += Array.isArray(violation && violation.nodes) ? violation.nodes.length : 0;
  }

  const buildDetails = (maxSelectors, includeIncomplete) => {
    const violationDetails = sortBySeverity(
      violations.map((v) => toRuleDetail(v, 'violation', maxSelectors))
    );
    const reviewDetails = includeIncomplete
      ? sortBySeverity(incomplete.map((r) => toRuleDetail(r, 'needs-review', maxSelectors)))
      : [];
    return [...violationDetails, ...reviewDetails];
  };

  // Keep the stored payload small (backend rejects > 64 KB).
  const budget = options.budgetBytes ?? DETAILS_BUDGET_BYTES;
  let details = buildDetails(MAX_SELECTORS_PER_RULE, true);
  if (byteLength(details) > budget) details = buildDetails(3, true);
  if (byteLength(details) > budget) details = buildDetails(3, false);
  while (details.length > 1 && byteLength(details) > budget) {
    details = details.slice(0, Math.max(1, Math.floor(details.length * 0.75)));
  }

  const needsManualReview = incomplete.length > 0;

  let status = 'pass';
  if (counts.critical > 0 || counts.serious > 0) {
    status = 'fail';
  } else if (violations.length > 0 || needsManualReview) {
    status = 'warning';
  }

  return {
    status,
    needsManualReview,
    summary: {
      total: violations.length,
      total_violations: violations.length,
      total_nodes: totalNodes,
      critical: counts.critical,
      serious: counts.serious,
      moderate: counts.moderate,
      minor: counts.minor,
      passes: passes.length,
      incomplete: incomplete.length,
      inapplicable: inapplicable.length,
      needs_manual_review: needsManualReview,
      wcag_tags: options.tags || DEFAULT_WCAG_TAGS,
    },
    details,
  };
}

/**
 * Builds the structured error result returned (never thrown) by scanPage / scanPageViaPopup.
 * @param {any} err
 * @param {{ requestedUrl: string, finalUrl?: string | null, mode: 'iframe' | 'popup' }} context
 */
export function buildErrorResult(err, context) {
  const code = err && err.code && ERROR_INFO[err.code] ? err.code : C.SCAN_FAILED;
  const info = ERROR_INFO[code];
  const message = (err && err.message) || info.title;
  const finalUrl = (err && err.finalUrl) || context.finalUrl || null;
  const blocked = code === C.FRAME_BLOCKED || code === C.FRAME_TIMEOUT;

  return {
    status: 'error',
    errorCode: code,
    error: message,
    blocked,
    canUsePopupFallback: context.mode === 'iframe' && POPUP_RETRYABLE_CODES.has(code),
    httpStatus: (err && err.httpStatus) || null,
    header: (err && err.header) || null,
    mode: context.mode,
    requestedUrl: context.requestedUrl,
    url: context.requestedUrl,
    finalUrl,
    axeVersion: null,
    needsManualReview: false,
    scannedAt: new Date().toISOString(),
    summary: {
      total: 0,
      total_violations: 0,
      total_nodes: 0,
      critical: 0,
      serious: 0,
      moderate: 0,
      minor: 0,
      passes: 0,
      incomplete: 0,
      inapplicable: 0,
      needs_manual_review: false,
      blocked,
      error_code: code,
      requested_url: context.requestedUrl,
      final_url: finalUrl,
    },
    details: [
      {
        id: 'scan-error',
        type: 'error',
        impact: 'serious',
        help: info.title,
        description: message,
        helpUrl: '',
        tags: [],
        wcagCriteria: [],
        nodeCount: 0,
        selectors: [],
        remediationTip: info.tip,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* axe-core injection & execution                                     */
/* ------------------------------------------------------------------ */

/**
 * Injects the BUNDLED axe.min.js (always, even if the page ships its own axe) and resolves with
 * the freshly loaded window.axe instance.
 * @param {Document} targetDoc
 * @param {string} axeScriptUrl
 * @param {{ targetWindow?: Window, timeoutMs?: number, signal?: AbortSignal }} [options]
 */
export function injectAxeIntoDocument(targetDoc, axeScriptUrl, options = {}) {
  const targetWin = options.targetWindow || (targetDoc ? targetDoc.defaultView : null);
  if (!targetDoc || !targetWin) {
    return Promise.reject(
      new ScanError(C.FRAME_BLOCKED, 'Cannot access the target document to inject axe-core.')
    );
  }
  const container = targetDoc.head || targetDoc.body || targetDoc.documentElement;
  if (!container) {
    return Promise.reject(
      new ScanError(C.FRAME_BLOCKED, 'Target document has no element to inject axe-core into.')
    );
  }

  const timeoutMs = options.timeoutMs ?? 10000;
  let timer = null;

  const loadPromise = new Promise((resolve, reject) => {
    const script = targetDoc.createElement('script');
    script.src = axeScriptUrl;
    script.async = false;
    script.setAttribute('data-akpa-axe', 'bundled');

    timer = setTimeout(() => {
      reject(new ScanError(C.AXE_LOAD_FAILED, `Timed out loading bundled axe-core from ${axeScriptUrl}.`));
    }, timeoutMs);

    script.onload = () => {
      clearTimeout(timer);
      const instance = targetWin.axe;
      if (!instance || typeof instance.run !== 'function') {
        reject(new ScanError(C.AXE_LOAD_FAILED, 'Bundled axe-core loaded but window.axe.run is unavailable.'));
        return;
      }
      resolve(instance);
    };

    script.onerror = () => {
      clearTimeout(timer);
      reject(new ScanError(C.AXE_LOAD_FAILED, `Failed to load bundled axe-core from ${axeScriptUrl}.`));
    };

    container.appendChild(script);
  });

  return raceWithSignal(loadPromise, options.signal, makeAbortedError).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Runs WCAG 2.0/2.1/2.2 A/AA rules with the given axe instance and validates the output.
 * @param {Window} targetWindow
 * @param {{ tags?: string[], signal?: AbortSignal, axeInstance?: any }} [options]
 */
export async function runAxeInWindow(targetWindow, options = {}) {
  const tags = options.tags || DEFAULT_WCAG_TAGS;
  const axe = options.axeInstance || (targetWindow ? targetWindow.axe : null);
  if (!axe || typeof axe.run !== 'function') {
    throw new ScanError(C.AXE_LOAD_FAILED, 'axe-core is not available in the target window.');
  }

  const raw = await raceWithSignal(
    Promise.resolve().then(() =>
      axe.run(targetWindow.document, {
        runOnly: { type: 'tag', values: tags },
        resultTypes: ['violations', 'incomplete'],
        iframes: false,
      })
    ),
    options.signal,
    makeAbortedError
  );

  const summarized = summarizeAxeResults(raw, { tags });
  return {
    ...summarized,
    axeVersion: typeof axe.version === 'string' ? axe.version : null,
  };
}

/* ------------------------------------------------------------------ */
/* Frame / popup orchestration                                         */
/* ------------------------------------------------------------------ */

function getAdminOrigin(options) {
  if (options.adminOrigin) return options.adminOrigin;
  if (options.currentOrigin) return options.currentOrigin;
  const win = options.win || (typeof window !== 'undefined' ? window : null);
  const origin = win && win.location ? win.location.origin : null;
  return origin && origin !== 'null' ? origin : null;
}

function getAxeAssetUrl(assetsUrl, baseUrl) {
  if (!assetsUrl) {
    throw new ScanError(C.AXE_LOAD_FAILED, 'assetsUrl is required to load the bundled axe.min.js.');
  }
  const base = baseUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  return new URL('axe.min.js', new URL(assetsUrl, base)).href;
}

function getSitePathPrefix(siteUrl, adminOrigin) {
  if (!siteUrl || !adminOrigin) return '/';
  try {
    const parsed = new URL(String(siteUrl));
    if (parsed.origin !== adminOrigin) return '/';
    const raw = parsed.pathname.replace(/\/+$/, '');
    return raw ? `${raw}/` : '/';
  } catch {
    return '/';
  }
}

function isWithinSitePath(pathname, sitePathPrefix) {
  if (!sitePathPrefix || sitePathPrefix === '/') return true;
  const noTrail = sitePathPrefix.replace(/\/+$/, '');
  return pathname === noTrail || pathname.startsWith(sitePathPrefix);
}

function assertSameOrigin(targetUrlObj, adminOrigin, sitePathPrefix = '/') {
  if (!adminOrigin) {
    throw new ScanError(C.CROSS_ORIGIN, 'Could not determine the admin screen origin; refusing to scan.');
  }
  if (targetUrlObj.origin !== adminOrigin) {
    throw new ScanError(
      C.CROSS_ORIGIN,
      `${targetUrlObj.origin} is not the same origin as this admin screen (${adminOrigin}). Only same-site URLs can be scanned.`
    );
  }
  if (!isWithinSitePath(targetUrlObj.pathname, sitePathPrefix)) {
    throw new ScanError(
      C.CROSS_ORIGIN,
      `${targetUrlObj.pathname} is outside this site's path (${sitePathPrefix}); cross-site scanning in subdirectory installs is disabled.`
    );
  }
}

function readWindowState(win) {
  try {
    const href = String((win && win.location && win.location.href) || '');
    const doc = win ? win.document : null;
    return { href, doc };
  } catch (err) {
    throw new ScanError(
      C.FRAME_BLOCKED,
      `Browser blocked access to the loaded page (${(err && err.name) || 'SecurityError'}); it may forbid framing or have redirected to another origin.`
    );
  }
}

/**
 * Verifies that the loaded window really shows the requested same-origin page.
 * @param {{ win: Window, requestedUrl: string, adminOrigin: string, sitePathPrefix?: string }} params
 */
function verifyLoadedTarget({ win, requestedUrl, adminOrigin, sitePathPrefix = '/' }) {
  const { href, doc } = readWindowState(win);

  if (!href || href === 'about:blank' || href.startsWith('chrome-error://')) {
    throw new ScanError(
      C.FRAME_BLOCKED,
      'The page did not load (blocked by X-Frame-Options/CSP or a network error).',
      { finalUrl: href || null }
    );
  }

  let parsedFinal = null;
  try {
    parsedFinal = new URL(href);
  } catch {
    parsedFinal = null;
  }
  const finalOrigin = parsedFinal ? parsedFinal.origin : null;
  if (finalOrigin !== adminOrigin) {
    throw new ScanError(C.REDIRECT_MISMATCH, `The page redirected to another origin (${finalOrigin}).`, {
      finalUrl: href,
    });
  }

  if (!doc || !doc.documentElement) {
    throw new ScanError(C.FRAME_BLOCKED, 'The loaded document is empty.', { finalUrl: href });
  }

  if (detectLoginPage(doc, href)) {
    throw new ScanError(
      C.LOGIN_PAGE,
      'The WordPress login screen was loaded instead of the requested page. No result was saved.',
      { finalUrl: href }
    );
  }

  if (detectPasswordProtectedPage(doc)) {
    throw new ScanError(
      C.PASSWORD_PROTECTED,
      'The page displayed a WordPress password form instead of post content. No result was saved.',
      { finalUrl: href }
    );
  }

  if (parsedFinal && !isWithinSitePath(parsedFinal.pathname, sitePathPrefix)) {
    throw new ScanError(
      C.REDIRECT_MISMATCH,
      `The page redirected outside this site path (${sitePathPrefix}). No result was saved.`,
      { finalUrl: href }
    );
  }

  if (!isSameTargetUrl(requestedUrl, href)) {
    throw new ScanError(
      C.REDIRECT_MISMATCH,
      `The page redirected to ${href}, which differs from the requested URL. No result was saved.`,
      { finalUrl: href }
    );
  }

  return { doc, href };
}

async function analyzeLoadedWindow(win, initialDoc, ctx, options) {
  const settleMs = options.settleMs ?? 250;
  if (settleMs > 0) {
    await delay(settleMs, ctx.signal, makeAbortedError);
  }

  const preCheck = verifyLoadedTarget({
    win,
    requestedUrl: ctx.requestedUrl,
    adminOrigin: ctx.adminOrigin,
    sitePathPrefix: ctx.sitePathPrefix,
  });

  const axeInstance = await injectAxeIntoDocument(preCheck.doc || initialDoc, ctx.axeUrl, {
    targetWindow: win,
    timeoutMs: options.axeLoadTimeoutMs ?? 10000,
    signal: ctx.signal,
  });
  const axeResult = await runAxeInWindow(win, { tags: options.tags, signal: ctx.signal, axeInstance });

  const postCheck = verifyLoadedTarget({
    win,
    requestedUrl: ctx.requestedUrl,
    adminOrigin: ctx.adminOrigin,
    sitePathPrefix: ctx.sitePathPrefix,
  });
  if (postCheck.doc !== preCheck.doc) {
    throw new ScanError(
      C.REDIRECT_MISMATCH,
      'The page document changed during the audit; refused to save potentially mismatched results.',
      { finalUrl: postCheck.href }
    );
  }

  return {
    ...axeResult,
    finalUrl: postCheck.href,
  };
}

async function runIframeScan(options, ctx) {
  const hostDoc = options.doc || (typeof document !== 'undefined' ? document : null);
  if (!hostDoc) {
    throw new ScanError(C.SCAN_FAILED, 'A document is required for iframe scanning.');
  }

  if (!options.skipPreflight) {
    const pre = await preflightTarget(ctx.requestedUrl, {
      fetchImpl: options.fetchImpl,
      currentOrigin: ctx.adminOrigin,
      signal: ctx.signal,
    });
    if (!pre.ok) {
      throw new ScanError(pre.errorCode, pre.message, {
        httpStatus: pre.httpStatus,
        finalUrl: pre.finalUrl,
      });
    }
    if (pre.frame && pre.frame.blocked) {
      throw new ScanError(C.FRAME_BLOCKED, pre.frame.reason, { header: pre.frame.header });
    }
  }

  throwIfAborted(ctx.signal, makeAbortedError);

  const frameLoadTimeoutMs = options.frameLoadTimeoutMs ?? DEFAULT_FRAME_LOAD_TIMEOUT_MS;
  const iframe = hostDoc.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('tabindex', '-1');
  iframe.setAttribute('title', 'A11yKite WCAG audit frame');
  iframe.setAttribute('data-akpa-scan-frame', '1');
  iframe.style.position = 'fixed';
  iframe.style.left = '-99999px';
  iframe.style.top = '0';
  iframe.style.width = '1280px';
  iframe.style.height = '900px';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';

  let loadTimer = null;
  try {
    await raceWithSignal(
      new Promise((resolve, reject) => {
        loadTimer = setTimeout(() => {
          reject(
            new ScanError(
              C.FRAME_TIMEOUT,
              `The page did not finish loading in the hidden frame within ${Math.round(frameLoadTimeoutMs / 1000)} s (it may block framing).`
            )
          );
        }, frameLoadTimeoutMs);
        iframe.onload = () => {
          clearTimeout(loadTimer);
          resolve();
        };
        iframe.onerror = () => {
          clearTimeout(loadTimer);
          reject(new ScanError(C.FRAME_BLOCKED, 'The hidden frame failed to load the page.'));
        };
        iframe.src = ctx.requestedUrl;
        (hostDoc.body || hostDoc.documentElement).appendChild(iframe);
      }),
      ctx.signal,
      makeAbortedError
    );

    const frameWin = iframe.contentWindow;
    const { doc, href } = verifyLoadedTarget({
      win: frameWin,
      requestedUrl: ctx.requestedUrl,
      adminOrigin: ctx.adminOrigin,
      sitePathPrefix: ctx.sitePathPrefix,
    });
    const result = await analyzeLoadedWindow(frameWin, doc, ctx, options);
    return { ...result, finalUrl: result.finalUrl || href };
  } finally {
    clearTimeout(loadTimer);
    iframe.onload = null;
    iframe.onerror = null;
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  }
}

function createJobId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
  } catch {
    // fall through
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function waitForPopupLoad(popup, { pollIntervalMs, signal }) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => clearTimeout(timer);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const finish = (fn, value) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };

    const check = () => {
      if (signal && signal.aborted) return;
      if (popup.closed) {
        finish(reject, new ScanError(C.POPUP_CLOSED, 'The scan tab was closed before the page finished loading.'));
        return;
      }
      let href = '';
      let readyState = '';
      try {
        href = String(popup.location.href || '');
        readyState = popup.document ? popup.document.readyState : '';
      } catch {
        finish(
          reject,
          new ScanError(C.REDIRECT_MISMATCH, 'The scan tab navigated to another origin and cannot be inspected.')
        );
        return;
      }
      if (href && href !== 'about:blank' && readyState === 'complete') {
        finish(resolve);
        return;
      }
      timer = setTimeout(check, pollIntervalMs);
    };

    check();
  });
}

async function runPopupScan(options, ctx) {
  const hostWin = options.win || (typeof window !== 'undefined' ? window : null);
  const opener = options.windowOpen || (hostWin && typeof hostWin.open === 'function' ? hostWin.open.bind(hostWin) : null);
  if (!opener) {
    throw new ScanError(C.POPUP_BLOCKED, 'window.open is unavailable in this environment.');
  }

  const jobId = options.jobId || createJobId();
  // Open a blank same-origin tab first (synchronously inside the click handler), detach the
  // opener reference, confirm opener === null, and only then navigate.
  const popup = opener(
    'about:blank',
    `akpa_scan_${jobId}`,
    'width=1280,height=900,menubar=no,toolbar=no,resizable=yes,scrollbars=yes'
  );
  if (!popup || popup.closed) {
    throw new ScanError(
      C.POPUP_BLOCKED,
      'The browser blocked the scan tab. Allow pop-ups for this admin page and click "Scan in New Tab" again.'
    );
  }

  try {
    let openerDetached = false;
    try {
      popup.opener = null;
      openerDetached = popup.opener === null;
    } catch {
      openerDetached = false;
    }
    if (!openerDetached) {
      throw new ScanError(
        C.POPUP_BLOCKED,
        'The browser prevented detaching window.opener; refused to navigate the scan tab for safety.'
      );
    }

    popup.location.href = ctx.requestedUrl;

    await raceWithSignal(
      waitForPopupLoad(popup, { pollIntervalMs: options.pollIntervalMs ?? 150, signal: ctx.signal }),
      ctx.signal,
      makeAbortedError
    );

    const { doc, href } = verifyLoadedTarget({
      win: popup,
      requestedUrl: ctx.requestedUrl,
      adminOrigin: ctx.adminOrigin,
      sitePathPrefix: ctx.sitePathPrefix,
    });
    const result = await analyzeLoadedWindow(popup, doc, ctx, options);
    return { ...result, finalUrl: result.finalUrl || href, jobId };
  } finally {
    if (!options.keepOpen) {
      try {
        if (!popup.closed && typeof popup.close === 'function') popup.close();
      } catch {
        // ignore
      }
    }
  }
}

async function executeScan(options, mode) {
  const requestedRaw = String((options && options.url) || '');
  let targetUrlObj;
  try {
    targetUrlObj = resolveTargetUrl(requestedRaw, options.siteUrl);
  } catch (err) {
    const scanErr =
      err instanceof ScanError ? err : new ScanError(C.INVALID_URL, `Invalid URL: ${err && err.message}`);
    return buildErrorResult(scanErr, { requestedUrl: requestedRaw, mode });
  }

  const requestedUrl = targetUrlObj.href;
  const timeoutMs = options.overallTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  const linked = createLinkedAbortController({
    timeoutMs,
    signal: options.signal,
    makeTimeoutError: () =>
      new ScanError(C.TIMEOUT, `The scan exceeded the ${Math.round(timeoutMs / 1000)}-second limit and was cancelled.`),
    makeAbortError: makeAbortedError,
  });

  try {
    const adminOrigin = getAdminOrigin(options);
    const sitePathPrefix = getSitePathPrefix(options.siteUrl, adminOrigin);
    assertSameOrigin(targetUrlObj, adminOrigin, sitePathPrefix);
    const axeUrl = getAxeAssetUrl(options.assetsUrl, options.siteUrl);
    throwIfAborted(linked.signal, makeAbortedError);

    const ctx = { signal: linked.signal, requestedUrl, adminOrigin, sitePathPrefix, axeUrl };
    // NOTE: no await before runPopupScan so window.open stays inside the user gesture.
    const result =
      mode === 'popup' ? await runPopupScan(options, ctx) : await runIframeScan(options, ctx);

    return {
      ...result,
      mode,
      blocked: false,
      canUsePopupFallback: false,
      requestedUrl,
      url: requestedUrl,
      scannedAt: new Date().toISOString(),
      summary: {
        ...result.summary,
        requested_url: requestedUrl,
        final_url: result.finalUrl,
        axe_version: result.axeVersion,
        scan_mode: mode,
        scan_scope: 'automated_logged_in_1280px_no_child_iframes',
      },
    };
  } catch (err) {
    let scanErr = err;
    if (!(err instanceof ScanError)) {
      scanErr =
        linked.signal.aborted && linked.signal.reason instanceof ScanError
          ? linked.signal.reason
          : new ScanError(C.SCAN_FAILED, (err && err.message) || 'Scan failed.');
    }
    return buildErrorResult(scanErr, { requestedUrl, mode });
  } finally {
    linked.cleanup();
  }
}

/**
 * Scans a same-origin page in a hidden iframe. Never throws; errors are returned as
 * `{ status: 'error', errorCode, canUsePopupFallback, ... }`.
 * @param {{
 *   url: string, assetsUrl: string, siteUrl?: string, tags?: string[],
 *   signal?: AbortSignal, overallTimeoutMs?: number, frameLoadTimeoutMs?: number,
 *   settleMs?: number, skipPreflight?: boolean, fetchImpl?: typeof fetch,
 *   adminOrigin?: string, doc?: Document
 * }} options
 */
export function scanPage(options) {
  return executeScan(options || {}, 'iframe');
}

/**
 * Manual fallback: scans the page in a temporary same-origin tab. Must be called directly from a
 * user click. Never throws.
 * @param {{
 *   url: string, assetsUrl: string, siteUrl?: string, tags?: string[], signal?: AbortSignal,
 *   overallTimeoutMs?: number, settleMs?: number, pollIntervalMs?: number, keepOpen?: boolean,
 *   jobId?: string, windowOpen?: typeof window.open, win?: Window, adminOrigin?: string
 * }} options
 */
export function scanPageViaPopup(options) {
  return executeScan(options || {}, 'popup');
}
