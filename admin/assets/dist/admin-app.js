(() => {
  // src/abort-utils.js
  function abortReason(signal, fallbackFactory) {
    const reason = signal ? signal.reason : void 0;
    if (reason instanceof Error) return reason;
    if (reason && typeof reason === "object" && typeof reason.message === "string") return reason;
    return typeof fallbackFactory === "function" ? fallbackFactory() : new Error("The operation was aborted.");
  }
  function throwIfAborted(signal, fallbackFactory) {
    if (signal && signal.aborted) {
      throw abortReason(signal, fallbackFactory);
    }
  }
  function raceWithSignal(promise, signal, fallbackFactory) {
    const wrapped = Promise.resolve(promise);
    if (!signal) return wrapped;
    if (signal.aborted) {
      wrapped.catch(() => {
      });
      return Promise.reject(abortReason(signal, fallbackFactory));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal, fallbackFactory));
      signal.addEventListener("abort", onAbort, { once: true });
      wrapped.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        }
      );
    });
  }
  function delay(ms, signal, fallbackFactory) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortReason(signal, fallbackFactory));
        return;
      }
      let timer = null;
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortReason(signal, fallbackFactory));
      };
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  function createLinkedAbortController(options = {}) {
    const { timeoutMs, signal, makeTimeoutError, makeAbortError } = options;
    const controller = new AbortController();
    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(makeTimeoutError ? makeTimeoutError() : new Error("Timed out."));
        }
      }, timeoutMs);
    }
    let onExternalAbort = null;
    if (signal) {
      onExternalAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(makeAbortError ? makeAbortError() : new Error("Aborted."));
        }
      };
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    return {
      controller,
      signal: controller.signal,
      cleanup() {
        if (timer) clearTimeout(timer);
        if (signal && onExternalAbort) signal.removeEventListener("abort", onExternalAbort);
      }
    };
  }

  // src/page-scanner.js
  var DEFAULT_WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
  var DEFAULT_SCAN_TIMEOUT_MS = 25e3;
  var DEFAULT_FRAME_LOAD_TIMEOUT_MS = 15e3;
  var MAX_SELECTORS_PER_RULE = 10;
  var MAX_SELECTOR_LENGTH = 300;
  var DETAILS_BUDGET_BYTES = 48e3;
  var IMPACTS = ["critical", "serious", "moderate", "minor"];
  var SEVERITY_ORDER = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  var SCAN_ERROR_CODES = Object.freeze({
    FRAME_BLOCKED: "FRAME_BLOCKED",
    FRAME_TIMEOUT: "FRAME_TIMEOUT",
    CROSS_ORIGIN: "CROSS_ORIGIN",
    HTTP_ERROR: "HTTP_ERROR",
    LOGIN_PAGE: "LOGIN_PAGE",
    PASSWORD_PROTECTED: "PASSWORD_PROTECTED",
    REDIRECT_MISMATCH: "REDIRECT_MISMATCH",
    INVALID_RESULT: "INVALID_RESULT",
    AXE_LOAD_FAILED: "AXE_LOAD_FAILED",
    POPUP_BLOCKED: "POPUP_BLOCKED",
    POPUP_CLOSED: "POPUP_CLOSED",
    TIMEOUT: "TIMEOUT",
    ABORTED: "ABORTED",
    INVALID_URL: "INVALID_URL",
    SCAN_FAILED: "SCAN_FAILED"
  });
  var C = SCAN_ERROR_CODES;
  var POPUP_RETRYABLE_CODES = /* @__PURE__ */ new Set([C.FRAME_BLOCKED, C.FRAME_TIMEOUT]);
  var ERROR_INFO = {
    [C.FRAME_BLOCKED]: {
      title: "Page blocked hidden-frame scanning",
      tip: 'The page sends X-Frame-Options or CSP frame-ancestors, or failed to load in the frame. Click "Scan in New Tab" to retry it in a temporary browser tab.'
    },
    [C.FRAME_TIMEOUT]: {
      title: "Page did not finish loading in the hidden frame",
      tip: 'The page may block framing or load very slowly. Click "Scan in New Tab" to retry it in a temporary browser tab.'
    },
    [C.CROSS_ORIGIN]: {
      title: "URL is not on this site",
      tip: "Only URLs on the same origin as this WordPress admin screen can be scanned. Check the Site Address (URL) setting and open the admin through the same domain/protocol."
    },
    [C.HTTP_ERROR]: {
      title: "Page returned an HTTP error",
      tip: "Open the URL in a browser to confirm it is published and reachable, then scan again."
    },
    [C.LOGIN_PAGE]: {
      title: "Login screen was loaded instead of the page",
      tip: "Your session may have expired or the page requires other permissions. Reload the admin page, log in again, and rescan. No result was saved."
    },
    [C.PASSWORD_PROTECTED]: {
      title: "Page is password-protected",
      tip: "The page displayed a WordPress password form instead of post content. Unlock the post in the browser or exclude password-protected posts. No result was saved."
    },
    [C.REDIRECT_MISMATCH]: {
      title: "Page redirected to a different URL",
      tip: "The scanned URL redirected elsewhere, so the result was not saved to avoid recording the wrong page. Update the permalink or scan the final URL directly."
    },
    [C.INVALID_RESULT]: {
      title: "axe-core returned an incomplete result",
      tip: "The page was not marked as passing. Retry the scan; if it keeps failing, a script on the page may interfere with axe-core."
    },
    [C.AXE_LOAD_FAILED]: {
      title: "Bundled axe-core could not be loaded into the page",
      tip: "A Content-Security-Policy on the page may block scripts from the plugin folder. Retry, or temporarily relax the CSP for logged-in administrators."
    },
    [C.POPUP_BLOCKED]: {
      title: "Browser blocked the scan tab",
      tip: 'Allow pop-ups for this admin page, then click "Scan in New Tab" again.'
    },
    [C.POPUP_CLOSED]: {
      title: "Scan tab was closed early",
      tip: "Keep the temporary scan tab open until the scan finishes."
    },
    [C.TIMEOUT]: {
      title: "Scan timed out",
      tip: "The scan exceeded its time limit and was cancelled. Retry when the site is less busy."
    },
    [C.ABORTED]: {
      title: "Scan stopped",
      tip: "The scan was stopped before it finished. No result was saved."
    },
    [C.INVALID_URL]: {
      title: "Invalid URL",
      tip: "Only http(s) URLs can be scanned."
    },
    [C.SCAN_FAILED]: {
      title: "Scan failed",
      tip: "Retry the scan. If it keeps failing, open the page in a browser to check for errors."
    }
  };
  var REMEDIATION_TIPS = {
    "color-contrast": "Increase foreground/background contrast to at least 4.5:1 for normal text (3:1 for large text >= 18pt or 14pt bold).",
    "image-alt": 'Add descriptive alt text for informative images, or empty alt="" for purely decorative images.',
    label: 'Associate every form control with a visible <label for="..."> element or an explicit aria-label / aria-labelledby.',
    "link-name": "Give links clear, descriptive text (or aria-label on icon-only links) so screen readers announce the destination.",
    "button-name": "Ensure every button has visible text, an aria-label, or a screen-reader-only label describing its action.",
    "document-title": "Provide a unique, descriptive <title> element summarizing the page topic and site name.",
    "html-has-lang": 'Add a valid lang attribute to the <html> element (e.g., <html lang="en">) so assistive tech uses the right pronunciation.',
    "heading-order": "Structure headings sequentially (h1 -> h2 -> h3) without skipping heading levels.",
    "landmark-one-main": "Wrap primary page content in a single <main> landmark so keyboard and screen-reader users can jump straight to content.",
    region: "Place all page content inside semantic landmarks (<header>, <nav>, <main>, <footer>) or ARIA regions.",
    "frame-title": "Add a concise, descriptive title attribute to every <iframe> describing its embedded content.",
    "target-size": "Ensure interactive targets (buttons, links, controls) meet WCAG 2.2 AA minimum 24x24 CSS pixel size or spacing.",
    "meta-viewport": "Do not disable pinch-to-zoom (remove user-scalable=no and ensure maximum-scale >= 2).",
    bypass: 'Provide a visible-on-focus "Skip to content" link or landmark navigation to bypass repeated blocks.',
    "aria-required-attr": "Include all required ARIA state and property attributes for the assigned ARIA role.",
    "aria-valid-attr-value": "Verify ARIA attribute values match allowed tokens, booleans, or existing element IDs.",
    "duplicate-id-aria": "Ensure IDs referenced by aria-labelledby, aria-describedby, or <label for> are unique on the page."
  };
  var NEEDS_REVIEW_TIP = "axe-core could not decide this rule automatically (for example text over images or hidden content). Review the listed elements manually.";
  var ScanError = class extends Error {
    /**
     * @param {string} code One of SCAN_ERROR_CODES.
     * @param {string} message Human readable message.
     * @param {{ finalUrl?: string | null, httpStatus?: number | null, header?: string | null }} [extra]
     */
    constructor(code, message, extra = {}) {
      super(message);
      this.name = "ScanError";
      this.code = code;
      this.finalUrl = extra.finalUrl ?? null;
      this.httpStatus = extra.httpStatus ?? null;
      this.header = extra.header ?? null;
    }
  };
  var makeAbortedError = () => new ScanError(C.ABORTED, "Scan was stopped before it finished.");
  function extractWcagCriteria(tags = []) {
    const criteria = [];
    for (const tag of Array.isArray(tags) ? tags : []) {
      const match = /^wcag(\d)(\d)(\d+)$/.exec(String(tag));
      if (match) {
        criteria.push(`${match[1]}.${match[2]}.${match[3]}`);
      }
    }
    return criteria;
  }
  function getRemediationTip(violation) {
    if (!violation) return "";
    if (violation.id && REMEDIATION_TIPS[violation.id]) {
      return REMEDIATION_TIPS[violation.id];
    }
    return violation.help ? `${violation.help}. Review the flagged selector and update the HTML/ARIA markup or theme template.` : "Inspect the flagged element and align markup with WCAG 2.2 AA requirements.";
  }
  function resolveTargetUrl(targetUrl, baseUrl) {
    const raw = targetUrl == null ? "" : String(targetUrl).trim();
    if (!raw) {
      throw new ScanError(C.INVALID_URL, "Target URL is empty.");
    }
    const fallbackBase = baseUrl || (typeof window !== "undefined" ? window.location.href : "http://localhost/");
    const resolved = new URL(raw, fallbackBase);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      throw new ScanError(C.INVALID_URL, `Unsupported URL protocol: ${resolved.protocol}`);
    }
    return resolved;
  }
  function normalizeUrlForComparison(url) {
    const parsed = new URL(url);
    let pathname = parsed.pathname.replace(/\/+$/, "");
    if (pathname === "") pathname = "/";
    return `${parsed.origin}${pathname}${parsed.search}`;
  }
  function isSameTargetUrl(requestedUrl, finalUrl) {
    try {
      return normalizeUrlForComparison(requestedUrl) === normalizeUrlForComparison(finalUrl);
    } catch {
      return false;
    }
  }
  function detectLoginPage(doc, finalUrl) {
    if (finalUrl) {
      try {
        if (/\/wp-login\.php$/i.test(new URL(finalUrl).pathname)) return true;
      } catch {
      }
    }
    if (!doc) return false;
    try {
      if (typeof doc.getElementById === "function" && doc.getElementById("loginform")) return true;
      if (doc.body && doc.body.classList && doc.body.classList.contains("login")) return true;
    } catch {
      return false;
    }
    return false;
  }
  function detectPasswordProtectedPage(doc) {
    if (!doc || typeof doc.querySelector !== "function") return false;
    try {
      return Boolean(
        doc.querySelector("form.post-password-form") || doc.querySelector('form[action*="action=postpass"]') || doc.querySelector('input[name="post_password"]')
      );
    } catch {
      return false;
    }
  }
  function checkFrameBlockingHeaders(headers, currentOrigin) {
    if (!headers) {
      return { blocked: false, reason: null, header: null };
    }
    const getHeader = (name) => {
      if (typeof headers.get === "function") {
        return headers.get(name);
      }
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) return v;
      }
      return null;
    };
    const origin = currentOrigin || "";
    const xfo = String(getHeader("x-frame-options") || "").trim().toUpperCase();
    if (xfo === "DENY") {
      return {
        blocked: true,
        header: "X-Frame-Options: DENY",
        reason: "Target URL sends X-Frame-Options: DENY, preventing hidden iframe scanning."
      };
    }
    if (xfo.startsWith("ALLOW-FROM")) {
      const allowedOrigin = xfo.replace(/^ALLOW-FROM\s+/i, "").trim();
      if (!origin || allowedOrigin.toLowerCase() !== origin.toLowerCase()) {
        return {
          blocked: true,
          header: `X-Frame-Options: ${xfo}`,
          reason: `Target URL restricts framing via ${xfo}.`
        };
      }
    }
    const csp = String(getHeader("content-security-policy") || "");
    if (csp) {
      const directives = csp.split(";").map((d) => d.trim());
      const frameAncestors = directives.find((d) => /^frame-ancestors\b/i.test(d));
      if (frameAncestors) {
        const tokens = frameAncestors.replace(/^frame-ancestors\s*/i, "").trim().split(/\s+/).filter(Boolean);
        const lowerTokens = tokens.map((t) => t.toLowerCase());
        const allowsSelf = lowerTokens.includes("'self'");
        const allowsOrigin = Boolean(origin) && lowerTokens.some((t) => t === "*" || t === origin.toLowerCase());
        if (lowerTokens.includes("'none'") || !allowsSelf && !allowsOrigin) {
          return {
            blocked: true,
            header: `Content-Security-Policy: ${frameAncestors}`,
            reason: `Target URL CSP "${frameAncestors}" blocks iframe embedding.`
          };
        }
      }
    }
    return { blocked: false, reason: null, header: null };
  }
  async function preflightTarget(targetUrl, options = {}) {
    const doFetch = options.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
    if (!doFetch) {
      return { ok: true, skipped: true };
    }
    let response;
    try {
      response = await raceWithSignal(
        doFetch(targetUrl, {
          method: "HEAD",
          credentials: "same-origin",
          redirect: "follow",
          signal: options.signal
        }),
        options.signal,
        makeAbortedError
      );
    } catch (err) {
      if (options.signal && options.signal.aborted) throw err;
      return { ok: true, skipped: true, reason: "network" };
    }
    const status = Number(response && response.status != null ? response.status : 200);
    if (status === 405 || status === 501) {
      return { ok: true, skipped: true, httpStatus: status };
    }
    const ok = response && typeof response.ok === "boolean" ? response.ok : status < 400;
    if (!ok) {
      return {
        ok: false,
        errorCode: C.HTTP_ERROR,
        httpStatus: status,
        message: `Target URL returned HTTP ${status}. No result was saved.`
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
        message: isLogin ? "The URL redirected to the WordPress login screen. No result was saved." : `The URL redirected to ${finalUrl}. No result was saved.`
      };
    }
    return {
      ok: true,
      httpStatus: status,
      finalUrl,
      frame: checkFrameBlockingHeaders(response ? response.headers : null, options.currentOrigin)
    };
  }
  function flattenTarget(target) {
    if (Array.isArray(target)) {
      return target.map((part) => Array.isArray(part) ? part.map(String).join(" >>> ") : String(part)).join(" ");
    }
    return target == null ? "" : String(target);
  }
  function sanitizeHelpUrl(url) {
    if (!url) return "";
    try {
      const parsed = new URL(String(url));
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return "";
    }
  }
  function sanitizeSelector(selector) {
    if (selector == null) return "";
    let out = String(selector);
    out = out.replace(
      /\[\s*(href|src|srcset|action|formaction|poster|value|content|data-[a-z0-9_-]+)\s*(?:[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]]+))\s*\]/gi,
      "[$1]"
    );
    out = out.replace(/https?:\/\/[^\s"'\]\)]+/gi, (match) => {
      try {
        const parsed = new URL(match);
        return `${parsed.origin}${parsed.pathname}`;
      } catch {
        return match.replace(/[?#].*$/, "");
      }
    });
    return out;
  }
  function toRuleDetail(rule, type, maxSelectors) {
    const nodes = Array.isArray(rule && rule.nodes) ? rule.nodes : [];
    const impact = IMPACTS.includes(rule && rule.impact) ? rule.impact : "moderate";
    return {
      id: String(rule && rule.id || "unknown-rule"),
      type,
      impact,
      description: String(rule && rule.description || ""),
      help: String(rule && (rule.help || rule.id) || "Accessibility issue"),
      helpUrl: sanitizeHelpUrl(rule && rule.helpUrl),
      tags: Array.isArray(rule && rule.tags) ? rule.tags.map(String).slice(0, 20) : [],
      wcagCriteria: extractWcagCriteria(rule && rule.tags),
      nodeCount: nodes.length,
      selectors: nodes.slice(0, maxSelectors).map((node) => sanitizeSelector(flattenTarget(node && node.target)).slice(0, MAX_SELECTOR_LENGTH)).filter(Boolean),
      remediationTip: type === "violation" ? getRemediationTip(rule) : NEEDS_REVIEW_TIP
    };
  }
  function byteLength(value) {
    const json = JSON.stringify(value);
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(json).length;
    }
    return json.length * 3;
  }
  function sortBySeverity(list) {
    return list.sort((a, b) => SEVERITY_ORDER[a.impact] - SEVERITY_ORDER[b.impact]);
  }
  function validateAxeResults(raw) {
    return Boolean(raw) && typeof raw === "object" && Array.isArray(raw.violations) && Array.isArray(raw.incomplete);
  }
  function summarizeAxeResults(axeResults, options = {}) {
    if (!validateAxeResults(axeResults)) {
      throw new ScanError(
        C.INVALID_RESULT,
        "axe-core returned a result without violations/incomplete arrays; the page was not marked as passing."
      );
    }
    const violations = axeResults.violations;
    const incomplete = axeResults.incomplete;
    const passes = Array.isArray(axeResults.passes) ? axeResults.passes : [];
    const inapplicable = Array.isArray(axeResults.inapplicable) ? axeResults.inapplicable : [];
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    let totalNodes = 0;
    for (const violation of violations) {
      const impact = IMPACTS.includes(violation && violation.impact) ? violation.impact : "moderate";
      counts[impact] += 1;
      totalNodes += Array.isArray(violation && violation.nodes) ? violation.nodes.length : 0;
    }
    const buildDetails = (maxSelectors, includeIncomplete) => {
      const violationDetails = sortBySeverity(
        violations.map((v) => toRuleDetail(v, "violation", maxSelectors))
      );
      const reviewDetails = includeIncomplete ? sortBySeverity(incomplete.map((r) => toRuleDetail(r, "needs-review", maxSelectors))) : [];
      return [...violationDetails, ...reviewDetails];
    };
    const budget = options.budgetBytes ?? DETAILS_BUDGET_BYTES;
    let details = buildDetails(MAX_SELECTORS_PER_RULE, true);
    if (byteLength(details) > budget) details = buildDetails(3, true);
    if (byteLength(details) > budget) details = buildDetails(3, false);
    while (details.length > 1 && byteLength(details) > budget) {
      details = details.slice(0, Math.max(1, Math.floor(details.length * 0.75)));
    }
    const needsManualReview = incomplete.length > 0;
    let status = "pass";
    if (counts.critical > 0 || counts.serious > 0) {
      status = "fail";
    } else if (violations.length > 0 || needsManualReview) {
      status = "warning";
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
        wcag_tags: options.tags || DEFAULT_WCAG_TAGS
      },
      details
    };
  }
  function buildErrorResult(err, context) {
    const code = err && err.code && ERROR_INFO[err.code] ? err.code : C.SCAN_FAILED;
    const info = ERROR_INFO[code];
    const message = err && err.message || info.title;
    const finalUrl = err && err.finalUrl || context.finalUrl || null;
    const blocked = code === C.FRAME_BLOCKED || code === C.FRAME_TIMEOUT;
    return {
      status: "error",
      errorCode: code,
      error: message,
      blocked,
      canUsePopupFallback: context.mode === "iframe" && POPUP_RETRYABLE_CODES.has(code),
      httpStatus: err && err.httpStatus || null,
      header: err && err.header || null,
      mode: context.mode,
      requestedUrl: context.requestedUrl,
      url: context.requestedUrl,
      finalUrl,
      axeVersion: null,
      needsManualReview: false,
      scannedAt: (/* @__PURE__ */ new Date()).toISOString(),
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
        final_url: finalUrl
      },
      details: [
        {
          id: "scan-error",
          type: "error",
          impact: "serious",
          help: info.title,
          description: message,
          helpUrl: "",
          tags: [],
          wcagCriteria: [],
          nodeCount: 0,
          selectors: [],
          remediationTip: info.tip
        }
      ]
    };
  }
  function injectAxeIntoDocument(targetDoc, axeScriptUrl, options = {}) {
    const targetWin = options.targetWindow || (targetDoc ? targetDoc.defaultView : null);
    if (!targetDoc || !targetWin) {
      return Promise.reject(
        new ScanError(C.FRAME_BLOCKED, "Cannot access the target document to inject axe-core.")
      );
    }
    const container = targetDoc.head || targetDoc.body || targetDoc.documentElement;
    if (!container) {
      return Promise.reject(
        new ScanError(C.FRAME_BLOCKED, "Target document has no element to inject axe-core into.")
      );
    }
    const timeoutMs = options.timeoutMs ?? 1e4;
    let timer = null;
    const loadPromise = new Promise((resolve, reject) => {
      const script = targetDoc.createElement("script");
      script.src = axeScriptUrl;
      script.async = false;
      script.setAttribute("data-akpa-axe", "bundled");
      timer = setTimeout(() => {
        reject(new ScanError(C.AXE_LOAD_FAILED, `Timed out loading bundled axe-core from ${axeScriptUrl}.`));
      }, timeoutMs);
      script.onload = () => {
        clearTimeout(timer);
        const instance = targetWin.axe;
        if (!instance || typeof instance.run !== "function") {
          reject(new ScanError(C.AXE_LOAD_FAILED, "Bundled axe-core loaded but window.axe.run is unavailable."));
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
  async function runAxeInWindow(targetWindow, options = {}) {
    const tags = options.tags || DEFAULT_WCAG_TAGS;
    const axe = options.axeInstance || (targetWindow ? targetWindow.axe : null);
    if (!axe || typeof axe.run !== "function") {
      throw new ScanError(C.AXE_LOAD_FAILED, "axe-core is not available in the target window.");
    }
    const raw = await raceWithSignal(
      Promise.resolve().then(
        () => axe.run(targetWindow.document, {
          runOnly: { type: "tag", values: tags },
          resultTypes: ["violations", "incomplete"],
          iframes: false
        })
      ),
      options.signal,
      makeAbortedError
    );
    const summarized = summarizeAxeResults(raw, { tags });
    return {
      ...summarized,
      axeVersion: typeof axe.version === "string" ? axe.version : null
    };
  }
  function getAdminOrigin(options) {
    if (options.adminOrigin) return options.adminOrigin;
    if (options.currentOrigin) return options.currentOrigin;
    const win = options.win || (typeof window !== "undefined" ? window : null);
    const origin = win && win.location ? win.location.origin : null;
    return origin && origin !== "null" ? origin : null;
  }
  function getAxeAssetUrl(assetsUrl, baseUrl) {
    if (!assetsUrl) {
      throw new ScanError(C.AXE_LOAD_FAILED, "assetsUrl is required to load the bundled axe.min.js.");
    }
    const base = baseUrl || (typeof window !== "undefined" ? window.location.href : "http://localhost/");
    return new URL("axe.min.js", new URL(assetsUrl, base)).href;
  }
  function getSitePathPrefix(siteUrl, adminOrigin) {
    if (!siteUrl || !adminOrigin) return "/";
    try {
      const parsed = new URL(String(siteUrl));
      if (parsed.origin !== adminOrigin) return "/";
      const raw = parsed.pathname.replace(/\/+$/, "");
      return raw ? `${raw}/` : "/";
    } catch {
      return "/";
    }
  }
  function isWithinSitePath(pathname, sitePathPrefix) {
    if (!sitePathPrefix || sitePathPrefix === "/") return true;
    const noTrail = sitePathPrefix.replace(/\/+$/, "");
    return pathname === noTrail || pathname.startsWith(sitePathPrefix);
  }
  function assertSameOrigin(targetUrlObj, adminOrigin, sitePathPrefix = "/") {
    if (!adminOrigin) {
      throw new ScanError(C.CROSS_ORIGIN, "Could not determine the admin screen origin; refusing to scan.");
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
      const href = String(win && win.location && win.location.href || "");
      const doc = win ? win.document : null;
      return { href, doc };
    } catch (err) {
      throw new ScanError(
        C.FRAME_BLOCKED,
        `Browser blocked access to the loaded page (${err && err.name || "SecurityError"}); it may forbid framing or have redirected to another origin.`
      );
    }
  }
  function verifyLoadedTarget({ win, requestedUrl, adminOrigin, sitePathPrefix = "/" }) {
    const { href, doc } = readWindowState(win);
    if (!href || href === "about:blank" || href.startsWith("chrome-error://")) {
      throw new ScanError(
        C.FRAME_BLOCKED,
        "The page did not load (blocked by X-Frame-Options/CSP or a network error).",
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
        finalUrl: href
      });
    }
    if (!doc || !doc.documentElement) {
      throw new ScanError(C.FRAME_BLOCKED, "The loaded document is empty.", { finalUrl: href });
    }
    if (detectLoginPage(doc, href)) {
      throw new ScanError(
        C.LOGIN_PAGE,
        "The WordPress login screen was loaded instead of the requested page. No result was saved.",
        { finalUrl: href }
      );
    }
    if (detectPasswordProtectedPage(doc)) {
      throw new ScanError(
        C.PASSWORD_PROTECTED,
        "The page displayed a WordPress password form instead of post content. No result was saved.",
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
      sitePathPrefix: ctx.sitePathPrefix
    });
    const axeInstance = await injectAxeIntoDocument(preCheck.doc || initialDoc, ctx.axeUrl, {
      targetWindow: win,
      timeoutMs: options.axeLoadTimeoutMs ?? 1e4,
      signal: ctx.signal
    });
    const axeResult = await runAxeInWindow(win, { tags: options.tags, signal: ctx.signal, axeInstance });
    const postCheck = verifyLoadedTarget({
      win,
      requestedUrl: ctx.requestedUrl,
      adminOrigin: ctx.adminOrigin,
      sitePathPrefix: ctx.sitePathPrefix
    });
    if (postCheck.doc !== preCheck.doc) {
      throw new ScanError(
        C.REDIRECT_MISMATCH,
        "The page document changed during the audit; refused to save potentially mismatched results.",
        { finalUrl: postCheck.href }
      );
    }
    return {
      ...axeResult,
      finalUrl: postCheck.href
    };
  }
  async function runIframeScan(options, ctx) {
    const hostDoc = options.doc || (typeof document !== "undefined" ? document : null);
    if (!hostDoc) {
      throw new ScanError(C.SCAN_FAILED, "A document is required for iframe scanning.");
    }
    if (!options.skipPreflight) {
      const pre = await preflightTarget(ctx.requestedUrl, {
        fetchImpl: options.fetchImpl,
        currentOrigin: ctx.adminOrigin,
        signal: ctx.signal
      });
      if (!pre.ok) {
        throw new ScanError(pre.errorCode, pre.message, {
          httpStatus: pre.httpStatus,
          finalUrl: pre.finalUrl
        });
      }
      if (pre.frame && pre.frame.blocked) {
        throw new ScanError(C.FRAME_BLOCKED, pre.frame.reason, { header: pre.frame.header });
      }
    }
    throwIfAborted(ctx.signal, makeAbortedError);
    const frameLoadTimeoutMs = options.frameLoadTimeoutMs ?? DEFAULT_FRAME_LOAD_TIMEOUT_MS;
    const iframe = hostDoc.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    iframe.setAttribute("title", "A11yKite WCAG audit frame");
    iframe.setAttribute("data-akpa-scan-frame", "1");
    iframe.style.position = "fixed";
    iframe.style.left = "-99999px";
    iframe.style.top = "0";
    iframe.style.width = "1280px";
    iframe.style.height = "900px";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    let loadTimer = null;
    try {
      await raceWithSignal(
        new Promise((resolve, reject) => {
          loadTimer = setTimeout(() => {
            reject(
              new ScanError(
                C.FRAME_TIMEOUT,
                `The page did not finish loading in the hidden frame within ${Math.round(frameLoadTimeoutMs / 1e3)} s (it may block framing).`
              )
            );
          }, frameLoadTimeoutMs);
          iframe.onload = () => {
            clearTimeout(loadTimer);
            resolve();
          };
          iframe.onerror = () => {
            clearTimeout(loadTimer);
            reject(new ScanError(C.FRAME_BLOCKED, "The hidden frame failed to load the page."));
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
        sitePathPrefix: ctx.sitePathPrefix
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
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      }
    } catch {
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
  function waitForPopupLoad(popup, { pollIntervalMs, signal }) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => clearTimeout(timer);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const finish = (fn, value) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        fn(value);
      };
      const check = () => {
        if (signal && signal.aborted) return;
        if (popup.closed) {
          finish(reject, new ScanError(C.POPUP_CLOSED, "The scan tab was closed before the page finished loading."));
          return;
        }
        let href = "";
        let readyState = "";
        try {
          href = String(popup.location.href || "");
          readyState = popup.document ? popup.document.readyState : "";
        } catch {
          finish(
            reject,
            new ScanError(C.REDIRECT_MISMATCH, "The scan tab navigated to another origin and cannot be inspected.")
          );
          return;
        }
        if (href && href !== "about:blank" && readyState === "complete") {
          finish(resolve);
          return;
        }
        timer = setTimeout(check, pollIntervalMs);
      };
      check();
    });
  }
  async function runPopupScan(options, ctx) {
    const hostWin = options.win || (typeof window !== "undefined" ? window : null);
    const opener = options.windowOpen || (hostWin && typeof hostWin.open === "function" ? hostWin.open.bind(hostWin) : null);
    if (!opener) {
      throw new ScanError(C.POPUP_BLOCKED, "window.open is unavailable in this environment.");
    }
    const jobId = options.jobId || createJobId();
    const popup = opener(
      "about:blank",
      `akpa_scan_${jobId}`,
      "width=1280,height=900,menubar=no,toolbar=no,resizable=yes,scrollbars=yes"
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
          "The browser prevented detaching window.opener; refused to navigate the scan tab for safety."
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
        sitePathPrefix: ctx.sitePathPrefix
      });
      const result = await analyzeLoadedWindow(popup, doc, ctx, options);
      return { ...result, finalUrl: result.finalUrl || href, jobId };
    } finally {
      if (!options.keepOpen) {
        try {
          if (!popup.closed && typeof popup.close === "function") popup.close();
        } catch {
        }
      }
    }
  }
  async function executeScan(options, mode) {
    const requestedRaw = String(options && options.url || "");
    let targetUrlObj;
    try {
      targetUrlObj = resolveTargetUrl(requestedRaw, options.siteUrl);
    } catch (err) {
      const scanErr = err instanceof ScanError ? err : new ScanError(C.INVALID_URL, `Invalid URL: ${err && err.message}`);
      return buildErrorResult(scanErr, { requestedUrl: requestedRaw, mode });
    }
    const requestedUrl = targetUrlObj.href;
    const timeoutMs = options.overallTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    const linked = createLinkedAbortController({
      timeoutMs,
      signal: options.signal,
      makeTimeoutError: () => new ScanError(C.TIMEOUT, `The scan exceeded the ${Math.round(timeoutMs / 1e3)}-second limit and was cancelled.`),
      makeAbortError: makeAbortedError
    });
    try {
      const adminOrigin = getAdminOrigin(options);
      const sitePathPrefix = getSitePathPrefix(options.siteUrl, adminOrigin);
      assertSameOrigin(targetUrlObj, adminOrigin, sitePathPrefix);
      const axeUrl = getAxeAssetUrl(options.assetsUrl, options.siteUrl);
      throwIfAborted(linked.signal, makeAbortedError);
      const ctx = { signal: linked.signal, requestedUrl, adminOrigin, sitePathPrefix, axeUrl };
      const result = mode === "popup" ? await runPopupScan(options, ctx) : await runIframeScan(options, ctx);
      return {
        ...result,
        mode,
        blocked: false,
        canUsePopupFallback: false,
        requestedUrl,
        url: requestedUrl,
        scannedAt: (/* @__PURE__ */ new Date()).toISOString(),
        summary: {
          ...result.summary,
          requested_url: requestedUrl,
          final_url: result.finalUrl,
          axe_version: result.axeVersion,
          scan_mode: mode,
          scan_scope: "automated_logged_in_1280px_no_child_iframes"
        }
      };
    } catch (err) {
      let scanErr = err;
      if (!(err instanceof ScanError)) {
        scanErr = linked.signal.aborted && linked.signal.reason instanceof ScanError ? linked.signal.reason : new ScanError(C.SCAN_FAILED, err && err.message || "Scan failed.");
      }
      return buildErrorResult(scanErr, { requestedUrl, mode });
    } finally {
      linked.cleanup();
    }
  }
  function scanPage(options) {
    return executeScan(options || {}, "iframe");
  }
  function scanPageViaPopup(options) {
    return executeScan(options || {}, "popup");
  }

  // src/pdf-auditor.js
  var DEFAULT_MAX_PAGES = 50;
  var DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024;
  var DEFAULT_PDF_TIMEOUT_MS = 9e4;
  var PDF_ERROR_CODES = Object.freeze({
    PDF_TOO_LARGE: "PDF_TOO_LARGE",
    PDF_ENCRYPTED: "PDF_ENCRYPTED",
    PDF_INVALID: "PDF_INVALID",
    PDF_FETCH_BLOCKED: "PDF_FETCH_BLOCKED",
    PDF_AUTH_OR_HTML_RESPONSE: "PDF_AUTH_OR_HTML_RESPONSE",
    HTTP_ERROR: "HTTP_ERROR",
    PDF_LOAD_ERROR: "PDF_LOAD_ERROR",
    TIMEOUT: "TIMEOUT",
    ABORTED: "ABORTED"
  });
  var E = PDF_ERROR_CODES;
  var ERROR_DETAILS = {
    [E.PDF_TOO_LARGE]: {
      code: "pdf-too-large",
      title: "PDF Exceeds 25 MiB Analysis Input Limit",
      remediation: "Files above the 25 MiB analysis input limit are not downloaded into the browser. Check this PDF with a desktop PDF accessibility checker or split it into smaller documents."
    },
    [E.PDF_ENCRYPTED]: {
      code: "pdf-encrypted",
      title: "Password-Protected PDF",
      remediation: "Publish an unencrypted version, or verify tagging manually with a PDF accessibility checker. Password-protected PDFs are often inaccessible to assistive technology."
    },
    [E.PDF_INVALID]: {
      code: "pdf-invalid",
      title: "Invalid or Corrupted PDF",
      remediation: "Re-export the document from its source application and upload it again."
    },
    [E.PDF_FETCH_BLOCKED]: {
      code: "pdf-fetch-blocked",
      title: "PDF Blocked by CORS, CSP, or Network",
      remediation: "The browser could not fetch the PDF (for example, S3/R2/CDN CORS headers or a Content-Security-Policy connect-src rule blocked access). Allow same-origin/CORS reads for the Media Library URL, then audit again. No error was saved."
    },
    [E.PDF_AUTH_OR_HTML_RESPONSE]: {
      code: "pdf-auth-or-html",
      title: "PDF URL Returned HTML / Login Page",
      remediation: "The download returned HTML instead of PDF bytes (such as a login redirect, expired signed URL, or CDN error page). Reload and verify the Media Library URL is valid. No error was saved."
    },
    [E.HTTP_ERROR]: {
      code: "pdf-http-error",
      title: "PDF Could Not Be Downloaded",
      remediation: "Verify that the Media Library file URL is reachable, then audit again."
    },
    [E.PDF_LOAD_ERROR]: {
      code: "pdf-load-error",
      title: "Unable to Parse PDF",
      remediation: "Verify that the file is a valid PDF document and audit again."
    },
    [E.TIMEOUT]: {
      code: "pdf-timeout",
      title: "PDF Audit Timed Out",
      remediation: "Retry the audit; very large or complex PDFs may need a desktop checker."
    },
    [E.ABORTED]: {
      code: "pdf-aborted",
      title: "PDF Audit Stopped",
      remediation: "The audit was stopped before it finished. No result was saved."
    }
  };
  var PdfAuditError = class extends Error {
    /**
     * @param {string} code One of PDF_ERROR_CODES.
     * @param {string} message
     */
    constructor(code, message) {
      super(message);
      this.name = "PdfAuditError";
      this.code = code;
    }
  };
  var makeAbortedError2 = () => new PdfAuditError(E.ABORTED, "The PDF audit was stopped before it finished.");
  var cachedPdfJs = null;
  async function loadPdfJs(assetsUrl, options = {}) {
    if (options.pdfjsLib) {
      return options.pdfjsLib;
    }
    if (cachedPdfJs && !options.importer) {
      return cachedPdfJs;
    }
    if (!assetsUrl) {
      throw new PdfAuditError(E.PDF_LOAD_ERROR, "assetsUrl is required to load local pdf.mjs and pdf.worker.mjs.");
    }
    const fallbackBase = options.baseUrl || (typeof window !== "undefined" ? window.location.href : "http://localhost/");
    const resolvedDir = new URL(assetsUrl, fallbackBase);
    const pdfModuleUrl = new URL("pdf.mjs", resolvedDir).href;
    const pdfWorkerUrl = new URL("pdf.worker.mjs", resolvedDir).href;
    const importer = options.importer || ((specifier) => import(
      /* @vite-ignore */
      specifier
    ));
    const pdfjs = await importer(pdfModuleUrl);
    if (!pdfjs || typeof pdfjs.getDocument !== "function") {
      throw new PdfAuditError(E.PDF_LOAD_ERROR, `Loaded pdf.mjs from ${pdfModuleUrl}, but getDocument() is missing.`);
    }
    if (pdfjs.GlobalWorkerOptions) {
      pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    }
    if (!options.importer) {
      cachedPdfJs = pdfjs;
    }
    return pdfjs;
  }
  function analyzeStructTree(rootNode) {
    const stats = {
      nodeCount: 0,
      headingCount: 0,
      figureCount: 0,
      tableCount: 0,
      listCount: 0
    };
    const roles = /* @__PURE__ */ new Set();
    if (!rootNode || typeof rootNode !== "object") {
      return { ...stats, roles: [] };
    }
    const stack = [rootNode];
    const MAX_VISITED = 5e3;
    while (stack.length > 0 && stats.nodeCount < MAX_VISITED) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (typeof node.role === "string" && node.role) {
        stats.nodeCount += 1;
        roles.add(node.role);
        if (/^H[1-6]?$/i.test(node.role)) stats.headingCount += 1;
        else if (node.role === "Figure") stats.figureCount += 1;
        else if (node.role === "Table") stats.tableCount += 1;
        else if (node.role === "L") stats.listCount += 1;
      }
      if (Array.isArray(node.children)) {
        for (let i = node.children.length - 1; i >= 0; i -= 1) {
          stack.push(node.children[i]);
        }
      }
    }
    return { ...stats, roles: Array.from(roles) };
  }
  function readMetadataField(metadataObj, key) {
    if (!metadataObj) return "";
    try {
      if (typeof metadataObj.get === "function") {
        const value = metadataObj.get(key);
        if (Array.isArray(value)) {
          return value.map((v) => String(v || "").trim()).filter(Boolean).join(", ");
        }
        return value ? String(value).trim() : "";
      }
      if (typeof metadataObj.getAll === "function") {
        const raw = (metadataObj.getAll() || {})[key];
        return raw ? String(raw).trim() : "";
      }
    } catch {
      return "";
    }
    return "";
  }
  function normalizeLanguageValue(raw) {
    if (raw === null || raw === void 0) return "";
    const cleaned = String(raw).trim();
    const lower = cleaned.toLowerCase();
    if (!cleaned || lower === "x-default" || lower === "x-unknown") return "";
    return cleaned;
  }
  function hasStructContent(tree) {
    return Boolean(
      tree && (Array.isArray(tree.children) ? tree.children.length > 0 : Boolean(tree.role))
    );
  }
  async function settle(fn) {
    if (typeof fn !== "function") return { ok: false, value: null, missing: true };
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      return { ok: false, value: null, error };
    }
  }
  var TRI = ["yes", "no", "unverified"];
  var tri = (value) => TRI.includes(value) ? value : "unverified";
  function evaluatePdfSignals(signals) {
    const pageCount = Number(signals.pageCount || 0);
    const pagesSucceeded = Number(signals.pagesSucceeded ?? signals.pagesInspected ?? 0);
    const pagesAttempted = Number(signals.pagesAttempted ?? signals.pagesInspected ?? pagesSucceeded);
    const pagesFailed = Number(signals.pagesFailed || 0);
    const structErrors = Number(signals.structErrors || 0);
    const textErrors = Number(signals.textErrors || 0);
    const partialScan = Boolean(signals.partialScan ?? pageCount > pagesAttempted);
    const taggedStatus = tri(signals.taggedStatus);
    const textLayerStatus = tri(signals.textLayerStatus);
    const catalogLangStatus = tri(signals.catalogLangStatus);
    const xmpLangStatus = tri(signals.xmpLangStatus);
    const titleStatus = tri(signals.titleStatus);
    const catalogLang = normalizeLanguageValue(signals.catalogLang);
    const xmpLang = normalizeLanguageValue(signals.xmpLang);
    const title = String(signals.title || "").trim();
    const hasMarkedFlag = Boolean(signals.markInfo && signals.markInfo.Marked);
    const hasSuspects = Boolean(signals.markInfo && signals.markInfo.Suspects);
    const details = [];
    const scope = partialScan ? ` (first ${pagesAttempted} of ${pageCount} pages attempted)` : "";
    if (textLayerStatus === "no") {
      details.push({
        code: "pdf-image-only",
        severity: "critical",
        title: "Scanned / Image-Only PDF (No Selectable Text Layer)",
        description: `No extractable text was found on the inspected pages${scope}. Screen readers cannot read scanned image-only PDFs without OCR.`,
        remediation: "Run OCR to add a real text layer, or publish the content as an accessible HTML page alongside a tagged PDF."
      });
    }
    if (taggedStatus === "no") {
      details.push({
        code: "pdf-untagged",
        severity: "critical",
        title: "Untagged PDF (Missing Structure Tree)",
        description: hasMarkedFlag ? `The PDF sets /MarkInfo Marked=true, but no structure tree was found on the inspected pages${scope}.` : `This PDF has no structural tag tree (headings, paragraphs, tables, reading order) on the inspected pages${scope}.`,
        remediation: 'Export with "Document structure tags for accessibility" enabled (Word/LibreOffice/InDesign) or tag headings, lists, tables, and reading order in a PDF remediation tool.'
      });
    } else if (taggedStatus === "unverified") {
      details.push({
        code: "pdf-tags-unverified",
        severity: "moderate",
        title: "Structure Tags Could Not Be Verified",
        description: structErrors === 0 && partialScan ? `No structure tree was found within the first ${pagesAttempted} of ${pageCount} pages, and remaining pages were not inspected. This document cannot be confirmed as tagged or untagged automatically.` : "The structure tree could not be read on one or more pages, so tagging was not confirmed. This is not a pass.",
        remediation: "Verify tagging manually with a PDF accessibility checker (e.g. PAC or Acrobat)."
      });
    }
    if (textLayerStatus === "unverified") {
      details.push({
        code: "pdf-text-unverified",
        severity: "moderate",
        title: "Text Layer Could Not Be Verified",
        description: textErrors === 0 && partialScan ? `No selectable text was found within the first ${pagesAttempted} of ${pageCount} pages, and remaining pages were not inspected. Text may exist on later pages.` : "Text extraction failed on one or more pages, so the PDF was not classified as image-only or text-based.",
        remediation: "Open the PDF and confirm that text can be selected, or run it through a PDF accessibility checker."
      });
    }
    if (pagesFailed > 0) {
      details.push({
        code: "pdf-page-errors",
        severity: "moderate",
        title: "Some PDF Pages Could Not Be Inspected",
        description: `${pagesFailed} of ${pagesAttempted} attempted page(s) failed to parse cleanly, so this PDF cannot be marked as passing.`,
        remediation: "Verify the document manually with a desktop PDF accessibility checker (e.g. PAC or Acrobat)."
      });
    }
    if (catalogLangStatus === "no") {
      details.push({
        code: "pdf-missing-lang",
        severity: "moderate",
        title: "Missing Document Language (Catalog /Lang)",
        description: xmpLangStatus === "yes" ? `The PDF catalog has no /Lang entry. XMP metadata declares dc:language "${xmpLang}", but screen readers use the catalog /Lang value.` : "The PDF catalog does not declare a primary document language (/Lang). Screen readers may read content with the wrong voice/pronunciation.",
        remediation: 'Set the primary document language (e.g. "en-US") in the source document or in PDF Document Properties > Advanced > Language.'
      });
    } else if (catalogLangStatus === "unverified") {
      details.push({
        code: "pdf-lang-unverified",
        severity: "moderate",
        title: "Document Language Could Not Be Verified",
        description: "Document metadata could not be read, so the catalog /Lang entry was not confirmed.",
        remediation: "Check Document Properties > Advanced > Language in a PDF editor."
      });
    }
    if (titleStatus === "no") {
      details.push({
        code: "pdf-missing-title",
        severity: "moderate",
        title: "Missing PDF Document Title Metadata",
        description: "Document Title metadata is empty, so assistive technology and browser tabs announce the raw filename instead of a meaningful title.",
        remediation: 'Add a descriptive Document Title in File Properties and enable "Display Document Title" in viewer preferences.'
      });
    } else if (titleStatus === "unverified") {
      details.push({
        code: "pdf-title-unverified",
        severity: "moderate",
        title: "Document Title Could Not Be Verified",
        description: "Document metadata could not be read, so the title was not confirmed.",
        remediation: "Check File > Properties > Title in a PDF editor."
      });
    }
    if (hasSuspects) {
      details.push({
        code: "pdf-suspect-tags",
        severity: "moderate",
        title: "Suspect PDF Tags Flagged",
        description: "The PDF marks Suspects=true, indicating auto-generated or potentially unreliable tag structure.",
        remediation: "Verify reading order, headings, and table headers manually using a PDF accessibility checker."
      });
    }
    if (partialScan) {
      details.push({
        code: "pdf-partial-scan",
        severity: "minor",
        title: "Partial Scan",
        description: `Only the first ${pagesAttempted} of ${pageCount} pages were inspected. Issues on later pages are not covered.`,
        remediation: "Check the remaining pages with a desktop PDF accessibility checker."
      });
    }
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    for (const issue of details) {
      counts[issue.severity] = (counts[issue.severity] || 0) + 1;
    }
    const unverified = [taggedStatus, textLayerStatus, catalogLangStatus, titleStatus].includes("unverified");
    let status = "pass";
    if (textLayerStatus === "no" || taggedStatus === "no") {
      status = "fail";
    } else if (pagesFailed > 0 || details.length > 0) {
      status = "warning";
    }
    const needsManualReview = unverified || partialScan || pagesFailed > 0;
    return {
      status,
      needsManualReview,
      summary: {
        page_count: pageCount,
        num_pages: pageCount,
        pages_inspected: pagesSucceeded,
        pages_attempted: pagesAttempted,
        pages_succeeded: pagesSucceeded,
        pages_failed: pagesFailed,
        partial_scan: partialScan,
        tagged_status: taggedStatus,
        text_layer_status: textLayerStatus,
        catalog_lang_status: catalogLangStatus,
        xmp_lang_status: xmpLangStatus,
        title_status: titleStatus,
        tagged: taggedStatus,
        is_tagged: taggedStatus === "yes",
        has_text: textLayerStatus,
        has_text_layer: textLayerStatus === "yes",
        is_image_only: textLayerStatus === "no",
        text_chars_sampled: Number(signals.totalTextChars || 0),
        lang: catalogLang,
        catalog_lang: catalogLang,
        xmp_lang: xmpLang,
        has_lang: catalogLangStatus === "yes",
        title,
        has_title: titleStatus === "yes",
        has_marked_flag: hasMarkedFlag,
        struct_nodes: signals.structStats && signals.structStats.nodeCount || 0,
        struct_headings: signals.structStats && signals.structStats.headingCount || 0,
        needs_manual_review: needsManualReview,
        issue_count: details.length,
        issues_count: details.length,
        critical: counts.critical,
        serious: counts.serious,
        moderate: counts.moderate,
        minor: counts.minor
      },
      details
    };
  }
  async function cancelResponseBody(response) {
    if (response && response.body && typeof response.body.cancel === "function") {
      try {
        await response.body.cancel();
      } catch {
      }
    }
  }
  function assertNotHtmlOrAuthPayload(bytes) {
    if (!bytes || bytes.byteLength === 0) return;
    const sampleLen = Math.min(bytes.byteLength, 1024);
    let sample = "";
    for (let i = 0; i < sampleLen; i += 1) {
      sample += String.fromCharCode(bytes[i]);
    }
    if (sample.includes("%PDF-")) return;
    const leading = sample.replace(/^\uFEFF/, "").trimStart().toLowerCase();
    if (leading.startsWith("<!doctype") || leading.startsWith("<html") || leading.startsWith("<head") || leading.startsWith("<body") || leading.startsWith("<form") || /<(?:!doctype\s+html|html\b|head\b|body\b|form\b)/i.test(leading)) {
      throw new PdfAuditError(
        E.PDF_AUTH_OR_HTML_RESPONSE,
        "Downloaded bytes appear to be HTML (e.g. login page or expired signed URL) rather than a PDF. No error was saved."
      );
    }
  }
  async function fetchPdfBytes(url, options = {}) {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
    const doFetch = options.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
    if (!doFetch) {
      throw new PdfAuditError(E.PDF_LOAD_ERROR, "fetch is unavailable to download the PDF.");
    }
    const tooLarge = () => new PdfAuditError(
      E.PDF_TOO_LARGE,
      `The PDF exceeds the ${Math.round(maxBytes / 1048576)} MiB analysis input limit and was not processed.`
    );
    let response;
    try {
      response = await raceWithSignal(
        doFetch(url, { credentials: "same-origin", signal: options.signal }),
        options.signal,
        makeAbortedError2
      );
    } catch (err) {
      if (err instanceof PdfAuditError) throw err;
      if (options.signal && options.signal.aborted) {
        if (options.signal.reason instanceof PdfAuditError) throw options.signal.reason;
        throw makeAbortedError2();
      }
      throw new PdfAuditError(
        E.PDF_FETCH_BLOCKED,
        "Could not download the PDF (blocked by CORS, CSP connect-src, or a network error). If media is hosted on S3/R2/CDN, verify CORS headers."
      );
    }
    if (!response || !response.ok) {
      await cancelResponseBody(response);
      throw new PdfAuditError(E.HTTP_ERROR, `HTTP ${response ? response.status : 0} while downloading the PDF.`);
    }
    const contentType = response.headers && typeof response.headers.get === "function" ? String(response.headers.get("content-type") || "") : "";
    const finalUrl = response.url ? String(response.url) : "";
    let isLoginPath = false;
    if (finalUrl) {
      try {
        isLoginPath = /\/wp-login\.php$/i.test(new URL(finalUrl).pathname);
      } catch {
        isLoginPath = false;
      }
    }
    if (/\b(?:text\/html|application\/xhtml\+xml|application\/json)\b/i.test(contentType) || isLoginPath) {
      await cancelResponseBody(response);
      throw new PdfAuditError(
        E.PDF_AUTH_OR_HTML_RESPONSE,
        "The PDF URL returned an HTML/non-PDF response (such as a login redirect or expired signed URL). No error was saved."
      );
    }
    const lengthHeader = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-length") : null;
    const declared = lengthHeader !== null && String(lengthHeader).trim() !== "" ? Number(lengthHeader) : NaN;
    const hasDeclaredLength = Number.isFinite(declared) && declared >= 0;
    if (hasDeclaredLength && declared > maxBytes) {
      await cancelResponseBody(response);
      throw tooLarge();
    }
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      let readerCancelled = false;
      const cancelReaderOnce = async () => {
        if (readerCancelled) return;
        readerCancelled = true;
        if (typeof reader.cancel === "function") {
          try {
            await reader.cancel();
          } catch {
          }
        }
      };
      try {
        for (; ; ) {
          const { done, value } = await raceWithSignal(reader.read(), options.signal, makeAbortedError2);
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            await cancelReaderOnce();
            throw tooLarge();
          }
          chunks.push(chunk);
        }
      } catch (err) {
        await cancelReaderOnce();
        throw err;
      } finally {
        if (typeof reader.releaseLock === "function") {
          try {
            reader.releaseLock();
          } catch {
          }
        }
      }
      let out;
      if (chunks.length === 1) {
        out = chunks[0];
      } else {
        out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      chunks.length = 0;
      assertNotHtmlOrAuthPayload(out);
      return out;
    }
    if (!hasDeclaredLength) {
      await cancelResponseBody(response);
      throw new PdfAuditError(
        E.PDF_LOAD_ERROR,
        "Cannot enforce the 25 MiB input limit safely because streaming download and Content-Length are both unavailable."
      );
    }
    const buffer = await raceWithSignal(response.arrayBuffer(), options.signal, makeAbortedError2);
    if (buffer.byteLength > maxBytes) {
      throw tooLarge();
    }
    const bytes = new Uint8Array(buffer);
    assertNotHtmlOrAuthPayload(bytes);
    return bytes;
  }
  function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new Uint8Array(data);
  }
  function classifyError(err, signal) {
    if (err instanceof PdfAuditError) return err;
    if (signal && signal.aborted && signal.reason instanceof PdfAuditError) return signal.reason;
    const name = err && err.name || "";
    const message = err && err.message || "Failed to inspect the PDF file.";
    if (name === "PasswordException" || /password/i.test(message)) {
      return new PdfAuditError(E.PDF_ENCRYPTED, "This PDF is password-protected and cannot be inspected automatically.");
    }
    if (name === "InvalidPDFException" || name === "FormatError") {
      return new PdfAuditError(E.PDF_INVALID, `The file is not a valid PDF (${message}).`);
    }
    if (name === "AbortError") {
      return makeAbortedError2();
    }
    return new PdfAuditError(E.PDF_LOAD_ERROR, message);
  }
  function buildPdfErrorResult(err, pdfUrl) {
    const code = err && ERROR_DETAILS[err.code] ? err.code : E.PDF_LOAD_ERROR;
    const info = ERROR_DETAILS[code];
    const message = err && err.message || info.title;
    return {
      status: "error",
      errorCode: code,
      error: message,
      url: pdfUrl,
      needsManualReview: false,
      scannedAt: (/* @__PURE__ */ new Date()).toISOString(),
      summary: {
        page_count: 0,
        num_pages: 0,
        pages_inspected: 0,
        pages_attempted: 0,
        pages_succeeded: 0,
        pages_failed: 0,
        partial_scan: false,
        tagged_status: "unverified",
        text_layer_status: "unverified",
        catalog_lang_status: "unverified",
        xmp_lang_status: "unverified",
        title_status: "unverified",
        tagged: "unverified",
        is_tagged: false,
        has_text: "unverified",
        has_text_layer: false,
        is_image_only: false,
        lang: "",
        catalog_lang: "",
        xmp_lang: "",
        has_lang: false,
        title: "",
        has_title: false,
        error_code: code,
        issue_count: 1,
        issues_count: 1,
        critical: 0,
        serious: 1,
        moderate: 0,
        minor: 0
      },
      details: [
        {
          code: info.code,
          severity: "serious",
          title: info.title,
          description: message,
          remediation: info.remediation
        }
      ]
    };
  }
  async function auditPdf(pdfUrl, options = {}) {
    const maxPages = Math.max(1, Number(options.maxPages ?? options.maxPagesToInspect ?? DEFAULT_MAX_PAGES));
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PDF_TIMEOUT_MS;
    const linked = createLinkedAbortController({
      timeoutMs,
      signal: options.signal,
      makeTimeoutError: () => new PdfAuditError(E.TIMEOUT, `The PDF audit exceeded ${Math.round(timeoutMs / 1e3)} seconds and was cancelled.`),
      makeAbortError: makeAbortedError2
    });
    const signal = linked.signal;
    let loadingTask = null;
    let pdfDoc = null;
    try {
      const pdfjs = await loadPdfJs(options.assetsUrl, {
        pdfjsLib: options.pdfjsLib,
        importer: options.importer,
        baseUrl: options.baseUrl
      });
      throwIfAborted(signal, makeAbortedError2);
      const data = options.data ? toUint8Array(options.data) : await fetchPdfBytes(pdfUrl, { fetchImpl: options.fetchImpl, maxBytes, signal });
      if (data.byteLength > maxBytes) {
        throw new PdfAuditError(
          E.PDF_TOO_LARGE,
          `The PDF exceeds the ${Math.round(maxBytes / 1048576)} MiB analysis input limit and was not processed.`
        );
      }
      throwIfAborted(signal, makeAbortedError2);
      const params = {
        data,
        isEvalSupported: false,
        disableFontFace: true,
        stopAtErrors: true,
        verbosity: 0
      };
      if (options.cmapsUrl) {
        const base = options.baseUrl || (typeof window !== "undefined" ? window.location.href : "http://localhost/");
        let cMapUrl = new URL(options.cmapsUrl, base).href;
        if (!cMapUrl.endsWith("/")) cMapUrl += "/";
        params.cMapUrl = cMapUrl;
        params.cMapPacked = true;
      }
      loadingTask = pdfjs.getDocument(params);
      pdfDoc = await raceWithSignal(loadingTask.promise, signal, makeAbortedError2);
      const pageCount = Number(pdfDoc.numPages || 0);
      const pagesToCheck = Math.min(pageCount, maxPages);
      const partialScan = pageCount > pagesToCheck;
      const [markRes, metaRes] = await raceWithSignal(
        Promise.all([
          settle(typeof pdfDoc.getMarkInfo === "function" ? () => pdfDoc.getMarkInfo() : null),
          settle(typeof pdfDoc.getMetadata === "function" ? () => pdfDoc.getMetadata() : null)
        ]),
        signal,
        makeAbortedError2
      );
      const markInfo = markRes.ok ? markRes.value : null;
      const info = metaRes.ok && metaRes.value && metaRes.value.info || {};
      const xmp = metaRes.ok && metaRes.value && metaRes.value.metadata || null;
      let title = String(info.Title || "").trim();
      if (!title) title = readMetadataField(xmp, "dc:title");
      let catalogLang = normalizeLanguageValue(info.Language);
      const xmpLang = normalizeLanguageValue(readMetadataField(xmp, "dc:language"));
      let structFound = false;
      let structErrors = 0;
      let textErrors = 0;
      let textPagesChecked = 0;
      let pagesSucceeded = 0;
      let pagesFailed = 0;
      let totalTextChars = 0;
      const structStats = { nodeCount: 0, headingCount: 0 };
      for (let pageNum = 1; pageNum <= pagesToCheck; pageNum += 1) {
        throwIfAborted(signal, makeAbortedError2);
        let page = null;
        try {
          page = await raceWithSignal(pdfDoc.getPage(pageNum), signal, makeAbortedError2);
        } catch (err) {
          if (signal.aborted) throw err;
          structErrors += 1;
          textErrors += 1;
          pagesFailed += 1;
          continue;
        }
        const [structRes, textRes] = await raceWithSignal(
          Promise.all([
            settle(typeof page.getStructTree === "function" ? () => page.getStructTree() : null),
            settle(typeof page.getTextContent === "function" ? () => page.getTextContent() : null)
          ]),
          signal,
          makeAbortedError2
        );
        let pageOk = true;
        if (structRes.ok) {
          if (hasStructContent(structRes.value)) {
            structFound = true;
            const pageStats = analyzeStructTree(structRes.value);
            structStats.nodeCount += pageStats.nodeCount;
            structStats.headingCount += pageStats.headingCount;
          }
        } else {
          structErrors += 1;
          pageOk = false;
        }
        if (textRes.ok && textRes.value) {
          textPagesChecked += 1;
          if (!catalogLang && textRes.value.lang) {
            catalogLang = normalizeLanguageValue(textRes.value.lang);
          }
          const items = Array.isArray(textRes.value.items) ? textRes.value.items : [];
          for (const item of items) {
            if (item && typeof item.str === "string") {
              totalTextChars += item.str.replace(/\s+/g, "").length;
            }
          }
        } else {
          textErrors += 1;
          pageOk = false;
        }
        if (pageOk) {
          pagesSucceeded += 1;
        } else {
          pagesFailed += 1;
        }
        if (typeof page.cleanup === "function") {
          try {
            page.cleanup();
          } catch {
          }
        }
      }
      let taggedStatus;
      if (structFound) taggedStatus = "yes";
      else if (structErrors > 0 || pagesToCheck === 0 || partialScan) taggedStatus = "unverified";
      else taggedStatus = "no";
      let textLayerStatus;
      if (totalTextChars > 0) textLayerStatus = "yes";
      else if (textErrors > 0 || pagesToCheck === 0 || partialScan) textLayerStatus = "unverified";
      else textLayerStatus = "no";
      let catalogLangStatus;
      if (catalogLang) catalogLangStatus = "yes";
      else if (metaRes.ok || textPagesChecked > 0) catalogLangStatus = "no";
      else catalogLangStatus = "unverified";
      const xmpLangStatus = xmpLang ? "yes" : metaRes.ok ? "no" : "unverified";
      const titleStatus = title ? "yes" : metaRes.ok ? "no" : "unverified";
      const evaluation = evaluatePdfSignals({
        pageCount,
        pagesInspected: pagesSucceeded,
        pagesAttempted: pagesToCheck,
        pagesSucceeded,
        pagesFailed,
        partialScan,
        structErrors,
        textErrors,
        markInfo,
        taggedStatus,
        structStats,
        textLayerStatus,
        totalTextChars,
        catalogLang,
        catalogLangStatus,
        xmpLang,
        xmpLangStatus,
        title,
        titleStatus
      });
      return {
        ...evaluation,
        url: pdfUrl,
        scannedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
    } catch (err) {
      return buildPdfErrorResult(classifyError(err, signal), pdfUrl);
    } finally {
      linked.cleanup();
      if (pdfDoc && typeof pdfDoc.destroy === "function") {
        try {
          await pdfDoc.destroy();
        } catch {
        }
      }
      if (loadingTask && typeof loadingTask.destroy === "function" && !loadingTask.destroyed) {
        try {
          await loadingTask.destroy();
        } catch {
        }
      }
    }
  }

  // src/admin-app.js
  var PERSISTABLE_PDF_ERRORS = /* @__PURE__ */ new Set(["PDF_ENCRYPTED", "PDF_INVALID", "PDF_TOO_LARGE"]);
  var SETTINGS_KEYS = ["skip_link", "focus_outline", "new_tab_warning"];
  var ApiError = class extends Error {
    /**
     * @param {string} message
     * @param {{ status?: number, code?: string, data?: any }} [extra]
     */
    constructor(message, extra = {}) {
      super(message);
      this.name = "ApiError";
      this.status = extra.status ?? 0;
      this.code = extra.code ?? "API_ERROR";
      this.data = extra.data ?? null;
    }
  };
  function getBaseHref() {
    return typeof window !== "undefined" && window.location ? window.location.href : "http://localhost/";
  }
  function buildRestUrl(restUrl, route, params = {}, baseHref = getBaseHref()) {
    const url = new URL(String(restUrl || "/wp-json/a11ykite/v1/"), baseHref);
    const cleanRoute = String(route || "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (url.searchParams.has("rest_route")) {
      const base = String(url.searchParams.get("rest_route") || "/").replace(/\/+$/, "");
      url.searchParams.set("rest_route", cleanRoute ? `${base}/${cleanRoute}` : `${base}/`);
    } else {
      const basePath = url.pathname.replace(/\/+$/, "");
      url.pathname = cleanRoute ? `${basePath}/${cleanRoute}` : `${basePath}/`;
    }
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== void 0 && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }
  function isJsonContentType(contentType) {
    return /\bapplication\/(?:[\w.+-]+\+)?json\b/i.test(String(contentType || ""));
  }
  function requireShape(condition, message) {
    if (!condition) {
      throw new ApiError(message, { code: "INVALID_RESPONSE" });
    }
  }
  function toBool(value) {
    return value === true || value === 1 || value === "1" || value === "true";
  }
  function createApiClient(config, fetchImpl) {
    const doFetch = fetchImpl || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    if (!doFetch) {
      throw new Error("fetch is unavailable.");
    }
    const request = async (route, { method = "GET", params, body } = {}) => {
      const url = buildRestUrl(config && config.restUrl, route, params);
      const headers = {
        "X-WP-Nonce": config && config.nonce || "",
        Accept: "application/json"
      };
      const init = { method, credentials: "same-origin", headers };
      if (body !== void 0) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      let response;
      try {
        response = await doFetch(url, init);
      } catch (err) {
        throw new ApiError(`Network error while contacting the WordPress REST API: ${err && err.message}`, {
          code: "NETWORK_ERROR"
        });
      }
      const contentType = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-type") : "";
      const text = await response.text();
      if (!isJsonContentType(contentType)) {
        throw new ApiError(
          response.ok ? "The server returned a non-JSON response \u2014 your login session may have expired. Reload this page and log in again." : `Request failed with HTTP ${response.status} (non-JSON response).`,
          { status: response.status, code: "INVALID_RESPONSE" }
        );
      }
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          throw new ApiError("The server returned malformed JSON.", {
            status: response.status,
            code: "INVALID_RESPONSE"
          });
        }
      }
      if (!response.ok) {
        throw new ApiError(data && data.message || `Request failed with HTTP ${response.status}.`, {
          status: response.status,
          code: data && data.code || "HTTP_ERROR",
          data
        });
      }
      return data;
    };
    const normalizeSettings = (data) => {
      requireShape(
        data && typeof data === "object" && SETTINGS_KEYS.every((key) => key in data),
        "Unexpected settings response from the server."
      );
      return {
        skip_link: toBool(data.skip_link),
        focus_outline: toBool(data.focus_outline),
        new_tab_warning: toBool(data.new_tab_warning)
      };
    };
    return {
      async getItems(type, page = 1, perPage = 50) {
        const data = await request("items", { params: { type, page, per_page: perPage } });
        requireShape(data && Array.isArray(data.items), "Unexpected /items response from the server.");
        return data;
      },
      async saveAudit({ object_id, object_type, status, summary, details }) {
        const data = await request("audits", {
          method: "POST",
          body: { object_id, object_type, status, summary, details }
        });
        requireShape(data && data.saved === true, "The audit result was not saved (unexpected server response).");
        return data;
      },
      async updateMediaAlt({ attachment_id, alt_text, expected_alt_text }) {
        const body = { attachment_id, alt_text };
        if (expected_alt_text !== void 0) {
          body.expected_alt_text = String(expected_alt_text);
        }
        const data = await request("media/alt", {
          method: "POST",
          body
        });
        requireShape(
          data && data.saved === true && typeof data.alt_text === "string",
          "The alt text was not saved (unexpected server response)."
        );
        return data;
      },
      async getSettings() {
        return normalizeSettings(await request("settings"));
      },
      async saveSettings(payload = {}) {
        const body = {};
        for (const key of SETTINGS_KEYS) {
          if (Object.prototype.hasOwnProperty.call(payload, key)) {
            body[key] = Boolean(payload[key]);
          }
        }
        if (payload.expected && typeof payload.expected === "object") {
          body.expected = {};
          for (const key of SETTINGS_KEYS) {
            if (Object.prototype.hasOwnProperty.call(payload.expected, key)) {
              body.expected[key] = Boolean(payload.expected[key]);
            }
          }
        }
        const data = await request("settings", {
          method: "POST",
          body
        });
        return normalizeSettings(data);
      },
      async exportCsv(scope) {
        const data = await request("export", { params: { scope } });
        requireShape(
          data && typeof data.csv === "string" && typeof data.filename === "string",
          "Unexpected CSV export response from the server."
        );
        return data;
      }
    };
  }
  function downloadCsv(filename, csvContent, doc = document) {
    const safeName = String(filename || "a11ykite-export.csv").replace(/[^a-zA-Z0-9._-]/g, "_");
    const blob = new Blob(["\uFEFF", String(csvContent || "")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = doc.createElement("a");
    link.href = url;
    link.download = safeName;
    link.style.display = "none";
    doc.body.appendChild(link);
    link.click();
    doc.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1e3);
  }
  function formatBytes(bytes) {
    const num = Number(bytes || 0);
    if (!Number.isFinite(num) || num <= 0) return "0 B";
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  }
  function formatTimestamp(value) {
    if (!value) return "Never";
    const str = String(value);
    const normalized = str.includes("T") ? str : `${str.replace(" ", "T")}Z`;
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) return str;
    return parsed.toLocaleString(void 0, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }
  function triStateLabel(value) {
    if (value === true || value === "yes") return "Yes";
    if (value === false || value === "no") return "No";
    if (value === "unverified") return "Unverified";
    return "\u2014";
  }
  function el(doc, tag, props = {}, children = []) {
    const node = doc.createElement(tag);
    for (const [key, val] of Object.entries(props)) {
      if (val === void 0 || val === null || val === false) continue;
      if (key === "className") {
        node.className = val;
      } else if (key === "textContent") {
        node.textContent = String(val);
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === "checked" || key === "disabled" || key === "hidden") {
        node[key] = Boolean(val);
      } else if (key === "value") {
        node.value = String(val);
      } else {
        node.setAttribute(key, val === true ? "" : String(val));
      }
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === void 0 || child === false) continue;
      node.appendChild(
        typeof child === "string" || typeof child === "number" ? doc.createTextNode(String(child)) : child
      );
    }
    return node;
  }
  function actionButton(doc, { focusId, label, primary = false, disabled = false, onClick, type = "button", attrs = {} }) {
    const node = el(doc, "button", {
      type,
      className: `button${primary ? " button-primary" : ""}${disabled ? " disabled" : ""}`,
      "data-akpa-focus-id": focusId,
      "aria-disabled": disabled ? "true" : null,
      textContent: label,
      ...attrs
    });
    node.addEventListener("click", (event) => {
      if (node.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      if (onClick) onClick(event);
    });
    return node;
  }
  var BADGE_LABELS = {
    pass: "No Auto Violations",
    warning: "Warning",
    fail: "Fail",
    error: "Error",
    "needs-review": "Needs Manual Review",
    unverified: "Unverified",
    empty: "Empty",
    pending: "Not Scanned"
  };
  function statusBadge(doc, status, customLabel) {
    const normalized = BADGE_LABELS[status] ? status : "pending";
    return el(doc, "span", {
      className: `akpa-badge akpa-badge--${normalized}`,
      textContent: customLabel || BADGE_LABELS[normalized]
    });
  }
  function emptyTallies() {
    return { passed: 0, needsReview: 0, failed: 0, error: 0, saveFailed: 0 };
  }
  function outcomeFromStatus(status) {
    if (status === "pass") return "passed";
    if (status === "warning") return "needsReview";
    if (status === "fail") return "failed";
    return "error";
  }
  function batchSummaryText(kind, batch, stopped) {
    const t = batch.tallies;
    const prefix = stopped ? `${kind} stopped after ${batch.completed} of ${batch.total} items.` : `${kind} finished for ${batch.completed} items.`;
    return `${prefix} Passed: ${t.passed}. Needs review/warnings: ${t.needsReview}. Violations found: ${t.failed}. Scan errors: ${t.error}. Save failures: ${t.saveFailed}.`;
  }
  function createListState() {
    return {
      items: [],
      page: 1,
      total: 0,
      totalPages: 1,
      loading: false,
      loaded: false,
      busy: false,
      controller: null,
      currentId: null,
      batch: null,
      expandedIds: /* @__PURE__ */ new Set(),
      localResults: /* @__PURE__ */ new Map()
    };
  }
  function mountAdminApp(rootElement, config, deps = {}) {
    const doc = deps.doc || rootElement.ownerDocument || document;
    const api = deps.apiClient || createApiClient(config);
    const runPageScan = deps.scanPageFn || scanPage;
    const runPopupScan2 = deps.scanPageViaPopupFn || scanPageViaPopup;
    const runPdfAudit = deps.auditPdfFn || auditPdf;
    const triggerCsv = deps.downloadCsvFn || ((name, csv) => downloadCsv(name, csv, doc));
    const state = {
      activeTab: "pages",
      notice: null,
      pages: createListState(),
      pdfs: createListState(),
      images: {
        items: [],
        page: 1,
        total: 0,
        totalPages: 1,
        loading: false,
        loaded: false,
        missingOnly: false,
        drafts: /* @__PURE__ */ new Map(),
        saveSeq: /* @__PURE__ */ new Map(),
        savingIds: /* @__PURE__ */ new Set(),
        savedIds: /* @__PURE__ */ new Set()
      },
      settings: {
        skip_link: false,
        focus_outline: false,
        new_tab_warning: false,
        saved: {
          skip_link: false,
          focus_outline: false,
          new_tab_warning: false
        },
        loading: false,
        loaded: false,
        loadError: null,
        saving: false
      }
    };
    const liveRegion = el(doc, "div", {
      id: "akpa-live-region",
      className: "akpa-sr-only",
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true"
    });
    const tabsSlot = el(doc, "div", { className: "akpa-slot-tabs" });
    const noticeSlot = el(doc, "div", { className: "akpa-slot-notice" });
    const pagesSlot = el(doc, "div", { className: "akpa-slot-pages" });
    const pdfsSlot = el(doc, "div", { className: "akpa-slot-pdfs" });
    const imagesSlot = el(doc, "div", { className: "akpa-slot-images" });
    const mediaPanel = el(
      doc,
      "section",
      {
        id: "akpa-panel-media",
        className: "akpa-tabpanel",
        role: "tabpanel",
        "aria-labelledby": "akpa-tab-media",
        "aria-busy": "false",
        tabindex: "0",
        hidden: state.activeTab !== "media"
      },
      [pdfsSlot, el(doc, "hr"), imagesSlot]
    );
    const settingsSlot = el(doc, "div", { className: "akpa-slot-settings" });
    const view = el(doc, "div", { className: "akpa-app-view" }, [
      tabsSlot,
      noticeSlot,
      pagesSlot,
      mediaPanel,
      settingsSlot
    ]);
    rootElement.replaceChildren(liveRegion, view);
    function announce(message, noticeType = null) {
      liveRegion.textContent = message;
      if (noticeType) {
        state.notice = { type: noticeType, text: message };
      }
    }
    function clearNotice() {
      state.notice = null;
    }
    function captureFocus(scopeRoot = view) {
      const active = doc.activeElement;
      if (!active || !scopeRoot.contains(active) || typeof active.getAttribute !== "function") return null;
      const id = active.getAttribute("data-akpa-focus-id");
      if (!id) return null;
      const snapshot = { id, start: null, end: null, visibleOrder: null };
      if (active.tagName === "INPUT" && active.type === "text") {
        try {
          snapshot.start = active.selectionStart;
          snapshot.end = active.selectionEnd;
        } catch {
        }
        if (id.startsWith("alt-input-")) {
          snapshot.visibleOrder = Array.from(imagesSlot.querySelectorAll('input[data-akpa-focus-id^="alt-input-"]')).map(
            (node) => node.getAttribute("data-akpa-focus-id")
          );
        }
      }
      return snapshot;
    }
    function restoreFocus(snapshot, scopeRoot = view) {
      if (!snapshot) return;
      let target = scopeRoot.querySelector(`[data-akpa-focus-id="${snapshot.id}"]`);
      if ((!target || target.disabled) && Array.isArray(snapshot.visibleOrder)) {
        const idx = snapshot.visibleOrder.indexOf(snapshot.id);
        if (idx !== -1) {
          const candidates = [...snapshot.visibleOrder.slice(idx + 1), ...snapshot.visibleOrder.slice(0, idx).reverse()];
          for (const cand of candidates) {
            const candNode = imagesSlot.querySelector(`[data-akpa-focus-id="${cand}"]`);
            if (candNode && !candNode.disabled) {
              target = candNode;
              break;
            }
          }
        }
        if (!target) {
          target = imagesSlot.querySelector('[data-akpa-focus-id="missing-only"]');
        }
      }
      if (!target || target.disabled) {
        target = view.querySelector(`[data-akpa-focus-id="stop-${state.activeTab}"]`) || view.querySelector(`#akpa-panel-${state.activeTab}`);
      }
      if (!target) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
      if (snapshot.start !== null && target.getAttribute("data-akpa-focus-id") === snapshot.id && typeof target.setSelectionRange === "function") {
        try {
          target.setSelectionRange(snapshot.start, snapshot.end);
        } catch {
        }
      }
    }
    async function loadList(key, type, page) {
      const list = state[key];
      const renderTarget = key === "pages" ? "pages" : "pdfs";
      list.loading = true;
      render(renderTarget);
      try {
        const res = await api.getItems(type, page, 50);
        list.items = res.items;
        list.total = Number(res.total || 0);
        list.page = Number(res.page || page);
        list.totalPages = Math.max(1, Number(res.total_pages || 1));
        list.loaded = true;
        if (list.localResults) list.localResults.clear();
      } catch (err) {
        announce(`Failed to load ${type.replace("_", " ")} items: ${err.message}`, "error");
      } finally {
        list.loading = false;
        render(renderTarget);
      }
    }
    const loadPages = (page = state.pages.page) => loadList("pages", "post_page", page);
    const loadPdfs = (page = state.pdfs.page) => loadList("pdfs", "media_pdf", page);
    async function loadImages(page = state.images.page) {
      state.images.loading = true;
      render("images");
      try {
        const res = await api.getItems("media_image", page, 50);
        state.images.items = res.items;
        state.images.total = Number(res.total || 0);
        state.images.page = Number(res.page || page);
        state.images.totalPages = Math.max(1, Number(res.total_pages || 1));
        state.images.loaded = true;
      } catch (err) {
        announce(`Failed to load media images: ${err.message}`, "error");
      } finally {
        state.images.loading = false;
        render("images");
      }
    }
    async function loadSettings() {
      state.settings.loading = true;
      state.settings.loadError = null;
      render("settings");
      try {
        const res = await api.getSettings();
        for (const key of SETTINGS_KEYS) {
          state.settings[key] = res[key];
          state.settings.saved[key] = res[key];
        }
        state.settings.loaded = true;
      } catch (err) {
        state.settings.loaded = false;
        state.settings.loadError = err.message;
        announce(`Failed to load settings: ${err.message}`, "error");
      } finally {
        state.settings.loading = false;
        render("settings");
      }
    }
    async function runJob(key, fn) {
      const list = state[key];
      const renderTarget = key === "pages" ? "pages" : "pdfs";
      if (list.busy) return null;
      const controller = new AbortController();
      list.busy = true;
      list.controller = controller;
      try {
        return await fn(controller.signal);
      } finally {
        list.busy = false;
        list.controller = null;
        list.currentId = null;
        render(renderTarget);
      }
    }
    function stopTab(tab) {
      const key = tab === "media" ? "pdfs" : tab;
      const list = state[key];
      if (list && list.controller) {
        list.controller.abort();
      }
    }
    async function performPageScan(item, { usePopup, signal }) {
      const options = {
        url: item.url,
        assetsUrl: config.assetsUrl,
        siteUrl: config.siteUrl,
        signal,
        jobId: `${item.id}_${Date.now().toString(36)}`
      };
      const result = usePopup ? await runPopupScan2(options) : await runPageScan(options);
      if (result.status === "error") {
        state.pages.localResults.set(item.id, result);
        return { outcome: result.errorCode === "ABORTED" ? "aborted" : "error", result };
      }
      state.pages.localResults.delete(item.id);
      try {
        const saved = await api.saveAudit({
          object_id: item.id,
          object_type: "page",
          status: result.status,
          summary: result.summary || {},
          details: result.details || []
        });
        const audit = saved.audit && typeof saved.audit === "object" ? saved.audit : {};
        item.last_audit = {
          ...audit,
          status: audit.status || result.status,
          summary: audit.summary && typeof audit.summary === "object" ? audit.summary : result.summary,
          details: Array.isArray(audit.details) ? audit.details : result.details,
          scanned_at: audit.scanned_at || result.scannedAt
        };
        return { outcome: outcomeFromStatus(item.last_audit.status), result: item.last_audit };
      } catch (err) {
        state.pages.localResults.set(item.id, { ...result, saveError: err.message });
        return { outcome: "saveFailed", result, error: err };
      }
    }
    function announcePageOutcome(item, { outcome, result, error }) {
      const name = item.title || item.url;
      const s = result && result.summary || {};
      switch (outcome) {
        case "passed":
          announce(
            `Completed automated audit for "${name}": no automated violations detected (logged-in 1280px view, child iframes excluded).`,
            "success"
          );
          break;
        case "needsReview":
          announce(
            `Completed audit for "${name}": needs review (${s.total_violations ?? 0} violations, ${s.incomplete ?? 0} rules need manual review).`,
            "warning"
          );
          break;
        case "failed":
          announce(`Completed audit for "${name}": FAIL (${s.total_violations ?? 0} violations).`, "warning");
          break;
        case "saveFailed":
          announce(`Scan of "${name}" finished but the result could not be saved: ${error && error.message}`, "error");
          break;
        case "aborted":
          announce(`Scan of "${name}" was stopped. No result was saved.`, "warning");
          break;
        default:
          if (result && result.canUsePopupFallback) {
            announce(
              `"${name}" could not be scanned in the hidden frame (${result.errorCode}). Use "Scan in New Tab" to retry. No result was saved.`,
              "warning"
            );
          } else {
            announce(`Scan error for "${name}" (${result && result.errorCode}): ${result && result.error}`, "error");
          }
      }
    }
    function scanSinglePage(item, { usePopup = false } = {}) {
      return runJob("pages", async (signal) => {
        state.pages.currentId = item.id;
        clearNotice();
        announce(`Scanning "${item.title || item.url}"...`);
        const pending = performPageScan(item, { usePopup, signal });
        render("pages");
        const res = await pending;
        announcePageOutcome(item, res);
        return res.outcome;
      });
    }
    function runBatchPageScan() {
      const queue = [...state.pages.items];
      if (queue.length === 0) return Promise.resolve(null);
      return runJob("pages", async (signal) => {
        const batch = { running: true, completed: 0, total: queue.length, tallies: emptyTallies() };
        state.pages.batch = batch;
        clearNotice();
        announce(`Scanning ${queue.length} items in the current list...`);
        render("pages");
        let stopped = false;
        for (const item of queue) {
          if (signal.aborted) {
            stopped = true;
            break;
          }
          state.pages.currentId = item.id;
          render("pages");
          const { outcome } = await performPageScan(item, { usePopup: false, signal });
          if (outcome === "aborted") {
            stopped = true;
            break;
          }
          batch.tallies[outcome] += 1;
          batch.completed += 1;
        }
        batch.running = false;
        const t = batch.tallies;
        announce(
          batchSummaryText("Page scan", batch, stopped),
          stopped || t.error || t.saveFailed || t.failed ? "warning" : "success"
        );
        return batch;
      });
    }
    async function performPdfAudit(item, { signal }) {
      const result = await runPdfAudit(item.url, {
        assetsUrl: config.assetsUrl,
        cmapsUrl: config.cmapsUrl,
        signal
      });
      if (result.status === "error" && !PERSISTABLE_PDF_ERRORS.has(result.errorCode)) {
        state.pdfs.localResults.set(item.id, result);
        return { outcome: result.errorCode === "ABORTED" ? "aborted" : "error", result };
      }
      state.pdfs.localResults.delete(item.id);
      try {
        const saved = await api.saveAudit({
          object_id: item.id,
          object_type: "pdf",
          status: result.status,
          summary: result.summary || {},
          details: result.details || []
        });
        const audit = saved.audit && typeof saved.audit === "object" ? saved.audit : {};
        item.last_audit = {
          ...audit,
          status: audit.status || result.status,
          summary: audit.summary && typeof audit.summary === "object" ? audit.summary : result.summary,
          details: Array.isArray(audit.details) ? audit.details : result.details,
          scanned_at: audit.scanned_at || result.scannedAt
        };
        return { outcome: outcomeFromStatus(item.last_audit.status), result: item.last_audit };
      } catch (err) {
        state.pdfs.localResults.set(item.id, { ...result, saveError: err.message });
        return { outcome: "saveFailed", result, error: err };
      }
    }
    function announcePdfOutcome(item, { outcome, result, error }) {
      const name = item.filename || item.title || item.url;
      const issues = result && result.details && result.details.length || 0;
      switch (outcome) {
        case "passed":
          announce(`PDF "${name}": tags, text layer, title, and catalog /Lang verified on inspected pages.`, "success");
          break;
        case "needsReview":
          announce(`PDF "${name}": WARNING / needs review (${issues} issues).`, "warning");
          break;
        case "failed":
          announce(`PDF "${name}": FAIL (${issues} issues).`, "warning");
          break;
        case "saveFailed":
          announce(`PDF "${name}" was audited but the result could not be saved: ${error && error.message}`, "error");
          break;
        case "aborted":
          announce(`PDF audit of "${name}" was stopped. No result was saved.`, "warning");
          break;
        default:
          announce(`PDF audit error for "${name}" (${result && result.errorCode}): ${result && result.error}`, "error");
      }
    }
    function auditSinglePdf(item) {
      return runJob("pdfs", async (signal) => {
        state.pdfs.currentId = item.id;
        clearNotice();
        announce(`Auditing PDF "${item.filename || item.title}"...`);
        render("pdfs");
        const res = await performPdfAudit(item, { signal });
        announcePdfOutcome(item, res);
        return res.outcome;
      });
    }
    function runBatchPdfAudit() {
      const queue = [...state.pdfs.items];
      if (queue.length === 0) return Promise.resolve(null);
      return runJob("pdfs", async (signal) => {
        const batch = { running: true, completed: 0, total: queue.length, tallies: emptyTallies() };
        state.pdfs.batch = batch;
        clearNotice();
        announce(`Auditing ${queue.length} PDFs in the current list...`);
        render("pdfs");
        let stopped = false;
        for (const item of queue) {
          if (signal.aborted) {
            stopped = true;
            break;
          }
          state.pdfs.currentId = item.id;
          render("pdfs");
          const { outcome } = await performPdfAudit(item, { signal });
          if (outcome === "aborted") {
            stopped = true;
            break;
          }
          batch.tallies[outcome] += 1;
          batch.completed += 1;
        }
        batch.running = false;
        const t = batch.tallies;
        announce(
          batchSummaryText("PDF audit", batch, stopped),
          stopped || t.error || t.saveFailed || t.failed ? "warning" : "success"
        );
        return batch;
      });
    }
    function currentAltValue(item) {
      return state.images.drafts.has(item.id) ? state.images.drafts.get(item.id) : String(item.alt_text || "");
    }
    function isEmptyAlt(item) {
      if (item.alt_status === "empty" || item.alt_status === "present") return item.alt_status === "empty";
      if (typeof item.missing_alt === "boolean") return item.missing_alt;
      return String(item.alt_text || "").trim() === "";
    }
    function buildImageStatusChildren(img) {
      const edited = state.images.drafts.has(img.id);
      const out = [
        isEmptyAlt(img) ? statusBadge(doc, "empty", "Empty Media Alt (Check if Decorative)") : statusBadge(doc, "pass", state.images.savedIds.has(img.id) ? "Alt Saved" : "Has Alt")
      ];
      if (edited) {
        out.push(el(doc, "div", { className: "akpa-note", textContent: "Unsaved edit" }));
      }
      return out;
    }
    function patchImageRowInPlace(img) {
      const row = imagesSlot.querySelector(`tr[data-akpa-image-row="${img.id}"]`);
      if (!row) return false;
      const statusCell = row.querySelector("[data-akpa-image-status]");
      if (statusCell) {
        statusCell.replaceChildren(...buildImageStatusChildren(img));
      }
      const saveBtn = row.querySelector(`[data-akpa-focus-id="save-alt-${img.id}"]`);
      if (saveBtn) {
        const isSaving = state.images.savingIds.has(img.id);
        saveBtn.textContent = isSaving ? "Saving..." : "Save Alt";
        if (isSaving) {
          saveBtn.setAttribute("aria-disabled", "true");
          saveBtn.classList.add("disabled");
        } else {
          saveBtn.removeAttribute("aria-disabled");
          saveBtn.classList.remove("disabled");
        }
      }
      const heading = imagesSlot.querySelector("h2[data-akpa-images-heading]");
      if (heading) {
        const emptyAltCount = state.images.items.filter(isEmptyAlt).length;
        heading.textContent = `Media Library Image Alt Text (${emptyAltCount} empty on this page)`;
      }
      return true;
    }
    async function saveImageAlt(item) {
      const submitted = currentAltValue(item);
      const expectedAlt = String(item.alt_text || "");
      const seq = (state.images.saveSeq.get(item.id) || 0) + 1;
      state.images.saveSeq.set(item.id, seq);
      state.images.savingIds.add(item.id);
      clearNotice();
      if (!patchImageRowInPlace(item)) render("images");
      else render("notice");
      try {
        const res = await api.updateMediaAlt({
          attachment_id: item.id,
          alt_text: submitted,
          expected_alt_text: expectedAlt
        });
        if (state.images.saveSeq.get(item.id) !== seq) {
          return;
        }
        item.alt_text = res.alt_text;
        item.missing_alt = res.alt_text.trim() === "";
        item.alt_status = item.missing_alt ? "empty" : "present";
        if (state.images.drafts.get(item.id) === submitted) {
          state.images.drafts.delete(item.id);
        }
        state.images.savedIds.add(item.id);
        announce(`Saved Media Library alt text for "${item.filename || item.title}".`, "success");
      } catch (err) {
        if (state.images.saveSeq.get(item.id) === seq) {
          if (err && err.status === 409) {
            const currentAlt = (err.data && err.data.data && err.data.data.current_alt_text) ?? (err.data && err.data.current_alt_text);
            if (typeof currentAlt === "string") {
              item.alt_text = currentAlt;
              item.missing_alt = currentAlt.trim() === "";
              item.alt_status = item.missing_alt ? "empty" : "present";
            }
            announce(
              `Alt text for "${item.filename || item.title}" was updated elsewhere (${err.message}). Your draft was kept; click Save Alt again to overwrite.`,
              "warning"
            );
          } else {
            announce(`Failed to save alt text for "${item.filename || item.title}": ${err.message}`, "error");
          }
        }
      } finally {
        if (state.images.saveSeq.get(item.id) === seq) {
          state.images.savingIds.delete(item.id);
        }
        const hiddenByFilter = state.images.missingOnly && !isEmptyAlt(item);
        if (hiddenByFilter || !patchImageRowInPlace(item)) {
          render("images");
        } else {
          render("notice");
        }
      }
    }
    async function handleExportCsv(scope) {
      clearNotice();
      announce(`Generating ${scope} CSV export...`);
      render("notice");
      try {
        const res = await api.exportCsv(scope);
        triggerCsv(res.filename, res.csv);
        if (res.truncated) {
          announce(
            `Exported ${res.filename}, but the export was truncated: ${res.exported_count ?? "?"} of ${res.total_count ?? "?"} rows were included.`,
            "warning"
          );
        } else {
          announce(`Exported ${res.filename}.`, "success");
        }
      } catch (err) {
        announce(`CSV export failed: ${err.message}`, "error");
      } finally {
        render("notice");
      }
    }
    async function handleSaveSettings(event) {
      if (event) event.preventDefault();
      if (!state.settings.loaded || state.settings.saving) return;
      const patch = {};
      const expected = {};
      for (const key of SETTINGS_KEYS) {
        const currentVal = Boolean(state.settings[key]);
        const savedVal = Boolean(state.settings.saved[key]);
        if (currentVal !== savedVal) {
          patch[key] = currentVal;
          expected[key] = savedVal;
        }
      }
      if (Object.keys(patch).length === 0) {
        announce("No settings changes to save.", "warning");
        render("notice");
        return;
      }
      state.settings.saving = true;
      clearNotice();
      render("settings");
      try {
        const updated = await api.saveSettings({ ...patch, expected });
        for (const key of SETTINGS_KEYS) {
          state.settings[key] = updated[key];
          state.settings.saved[key] = updated[key];
        }
        announce("Quick Fix settings saved.", "success");
      } catch (err) {
        if (err && err.status === 409) {
          const latest = err.data && err.data.data && err.data.data.current_settings || err.data && err.data.current_settings;
          if (latest && typeof latest === "object") {
            for (const key of SETTINGS_KEYS) {
              if (key in latest) {
                const val = toBool(latest[key]);
                state.settings[key] = val;
                state.settings.saved[key] = val;
              }
            }
          }
          announce(`Settings conflict: ${err.message}`, "warning");
        } else {
          announce(`Failed to save settings: ${err.message}`, "error");
        }
      } finally {
        state.settings.saving = false;
        render("settings");
      }
    }
    function switchTab(tabKey, { moveFocus = false } = {}) {
      state.activeTab = tabKey;
      clearNotice();
      render("tabs");
      if (moveFocus) {
        const targetBtn = view.querySelector(`#akpa-tab-${tabKey}`);
        if (targetBtn) targetBtn.focus();
      }
      if (tabKey === "pages" && !state.pages.loaded && !state.pages.loading) {
        loadPages(1);
      } else if (tabKey === "media") {
        if (!state.pdfs.loaded && !state.pdfs.loading) loadPdfs(1);
        if (!state.images.loaded && !state.images.loading) loadImages(1);
      } else if (tabKey === "settings" && !state.settings.loaded && !state.settings.loading) {
        loadSettings();
      }
    }
    function renderTabs() {
      const tabDefs = [
        { key: "pages", label: "Pages & Posts Audit" },
        { key: "media", label: "Media & PDF Audit" },
        { key: "settings", label: "Quick Fixes & Settings" }
      ];
      const onKeyDown = (event) => {
        const keys = tabDefs.map((t) => t.key);
        const currentIdx = keys.indexOf(state.activeTab);
        let nextIdx = null;
        if (event.key === "ArrowRight") nextIdx = (currentIdx + 1) % keys.length;
        else if (event.key === "ArrowLeft") nextIdx = (currentIdx - 1 + keys.length) % keys.length;
        else if (event.key === "Home") nextIdx = 0;
        else if (event.key === "End") nextIdx = keys.length - 1;
        if (nextIdx !== null) {
          event.preventDefault();
          switchTab(keys[nextIdx], { moveFocus: true });
        }
      };
      return el(
        doc,
        "div",
        {
          className: "akpa-tabs",
          role: "tablist",
          "aria-label": "A11yKite audit sections",
          onKeydown: onKeyDown
        },
        tabDefs.map((tab) => {
          const isActive = state.activeTab === tab.key;
          return el(doc, "button", {
            type: "button",
            id: `akpa-tab-${tab.key}`,
            className: "akpa-tab",
            role: "tab",
            "data-akpa-focus-id": `tab-${tab.key}`,
            "aria-selected": isActive ? "true" : "false",
            "aria-controls": `akpa-panel-${tab.key}`,
            tabindex: isActive ? "0" : "-1",
            textContent: tab.label,
            onClick: () => switchTab(tab.key)
          });
        })
      );
    }
    function getDisplay(list, item) {
      const local = list.localResults.get(item.id);
      if (local) {
        return {
          status: local.saveError ? local.status : "error",
          summary: local.summary || {},
          details: Array.isArray(local.details) ? local.details : [],
          scannedAt: local.scannedAt,
          local
        };
      }
      const audit = item.last_audit;
      if (audit && audit.status) {
        return {
          status: audit.status,
          summary: audit.summary || {},
          details: Array.isArray(audit.details) ? audit.details : [],
          scannedAt: audit.scanned_at,
          local: null
        };
      }
      return null;
    }
    function displayBadge(display) {
      if (!display) return statusBadge(doc, "pending");
      if (display.local && !display.local.saveError) return statusBadge(doc, "error", "Scan Error (not saved)");
      if (display.status === "error") return statusBadge(doc, "error");
      const s = display.summary;
      if (display.status === "warning" && s.needs_manual_review && !(Number(s.total_violations) > 0) && !(Number(s.issue_count) > 0)) {
        return statusBadge(doc, "needs-review");
      }
      return statusBadge(doc, display.status);
    }
    function renderToolbar(buttons, rightButtons) {
      return el(doc, "div", { className: "akpa-toolbar" }, [
        el(doc, "div", { className: "akpa-toolbar-actions" }, buttons),
        el(doc, "div", { className: "akpa-toolbar-actions" }, rightButtons)
      ]);
    }
    function renderBatchStatus(list, label) {
      const batch = list.batch;
      if (!batch) return null;
      const t = batch.tallies;
      const children = [];
      if (batch.running) {
        children.push(
          el(doc, "p", { textContent: `${label}: ${batch.completed} of ${batch.total} completed.` }),
          el(doc, "progress", {
            max: Math.max(1, batch.total),
            value: batch.completed,
            "aria-label": `${label} progress`
          })
        );
      }
      children.push(
        el(doc, "p", {
          className: "akpa-batch-tallies",
          textContent: `Passed: ${t.passed} \xB7 Needs review/warnings: ${t.needsReview} \xB7 Violations found: ${t.failed} \xB7 Scan errors: ${t.error} \xB7 Save failures: ${t.saveFailed}`
        })
      );
      return el(doc, "div", { className: "akpa-progress-wrap" }, children);
    }
    function renderPagination(list, keyPrefix, onPage, disabled) {
      if (list.totalPages <= 1) return null;
      return el(doc, "div", { className: "akpa-pagination" }, [
        actionButton(doc, {
          focusId: `prev-${keyPrefix}`,
          label: "Previous",
          disabled: disabled || list.page <= 1,
          onClick: () => onPage(list.page - 1)
        }),
        el(doc, "span", { textContent: `Page ${list.page} of ${list.totalPages}` }),
        actionButton(doc, {
          focusId: `next-${keyPrefix}`,
          label: "Next",
          disabled: disabled || list.page >= list.totalPages,
          onClick: () => onPage(list.page + 1)
        })
      ]);
    }
    function renderIssueList(details, kind) {
      const safeDetails = (Array.isArray(details) ? details : []).filter(
        (entry) => entry && typeof entry === "object" && !Array.isArray(entry)
      );
      return el(
        doc,
        "div",
        {},
        safeDetails.map((issue) => {
          const severity = kind === "pdf" ? issue.severity : issue.impact;
          let badgeStatus = severity === "critical" || severity === "serious" ? "fail" : "warning";
          let badgeLabel = String(severity || "issue").toUpperCase();
          if (issue.type === "needs-review") {
            badgeStatus = "needs-review";
            badgeLabel = "NEEDS REVIEW";
          } else if (issue.type === "error") {
            badgeStatus = "error";
            badgeLabel = "ERROR";
          }
          const rawSelectors = Array.isArray(issue.selectors) ? issue.selectors : issue.nodes && Array.isArray(issue.nodes) && issue.nodes[0] && issue.nodes[0].target ? [issue.nodes[0].target] : [];
          const selector = rawSelectors.find((s) => s !== null && s !== void 0 && String(s).trim() !== "") || "";
          const criteria = Array.isArray(issue.wcagCriteria) ? issue.wcagCriteria.map((c) => c == null ? "" : String(c).trim()).filter(Boolean) : [];
          const nodeCount = Number(
            issue.nodeCount ?? issue.nodesCount ?? (Array.isArray(issue.nodes) ? issue.nodes.length : 0)
          ) || 0;
          const issueTitle = kind === "pdf" ? issue.title || issue.code || "Issue" : issue.help || issue.id || "Issue";
          const tip = issue.remediationTip || issue.remediation;
          return el(doc, "div", { className: "akpa-violation-item" }, [
            el(doc, "div", {}, [
              statusBadge(doc, badgeStatus, badgeLabel),
              " ",
              el(doc, "strong", { textContent: String(issueTitle) }),
              criteria.length ? ` (WCAG ${criteria.join(", ")})` : "",
              kind === "page" && issue.type !== "error" ? ` \u2014 ${nodeCount} element(s)` : ""
            ]),
            issue.description ? el(doc, "p", { textContent: String(issue.description) }) : null,
            tip ? el(doc, "p", {}, [
              el(doc, "strong", { textContent: "How to fix: " }),
              String(tip)
            ]) : null,
            selector ? el(doc, "p", {}, [
              el(doc, "strong", { textContent: "Sample selector: " }),
              el(doc, "code", { className: "akpa-code", textContent: String(selector) })
            ]) : null
          ]);
        })
      );
    }
    function renderPageDetailsRow(display) {
      const s = display.summary;
      const omitted = Number(s.details_omitted || 0);
      const head = display.local && !display.local.saveError ? `Scan error ${display.local.errorCode}${display.local.finalUrl ? ` \u2014 loaded URL: ${display.local.finalUrl}` : ""}` : `Critical: ${s.critical ?? 0} | Serious: ${s.serious ?? 0} | Moderate: ${s.moderate ?? 0} | Minor: ${s.minor ?? 0} | Needs manual review: ${s.incomplete ?? 0} | Passing rules: ${s.passes ?? 0}${s.axe_version ? ` | axe-core ${s.axe_version}` : ""}`;
      return el(doc, "tr", { className: "akpa-details-row" }, [
        el(doc, "td", { colspan: "5" }, [
          el(doc, "div", { className: "akpa-details-panel" }, [
            el(doc, "p", {}, [el(doc, "strong", { textContent: "Audit summary: " }), head]),
            omitted > 0 ? el(doc, "p", {
              className: "akpa-note",
              textContent: `${omitted} additional lower-priority issue detail(s) were omitted to stay within the 64 KB storage limit.`
            }) : null,
            display.local && display.local.saveError ? el(doc, "p", { className: "akpa-note", textContent: `Not saved: ${display.local.saveError}` }) : null,
            display.details.length === 0 ? el(doc, "p", {
              textContent: "No automated WCAG 2.0/2.1/2.2 A/AA rule violations detected in the logged-in 1280px view (child iframes excluded)."
            }) : renderIssueList(display.details, "page")
          ])
        ])
      ]);
    }
    function renderPagesPanel() {
      const list = state.pages;
      const items = list.items;
      const busy = list.busy;
      let auditedCount = 0;
      let passCount = 0;
      let warnCount = 0;
      let failCount = 0;
      for (const item of items) {
        const st = item.last_audit && item.last_audit.status;
        if (st) auditedCount += 1;
        if (st === "pass") passCount += 1;
        else if (st === "warning") warnCount += 1;
        else if (st === "fail" || st === "error") failCount += 1;
      }
      const bodyRows = [];
      for (const item of items) {
        const display = getDisplay(list, item);
        const isScanning = list.currentId === item.id;
        const isExpanded = list.expandedIds.has(item.id);
        let summaryText = "Not audited yet";
        if (display && display.local && !display.local.saveError) {
          summaryText = `${display.local.errorCode}: ${display.local.error}`;
        } else if (display) {
          const s = display.summary;
          summaryText = `${s.total_violations ?? s.total ?? 0} violations (C:${s.critical ?? 0} / S:${s.serious ?? 0} / M:${s.moderate ?? 0} / m:${s.minor ?? 0})${Number(s.incomplete) > 0 ? `, ${s.incomplete} need manual review` : ""}`;
          if (display.local && display.local.saveError) summaryText += " \u2014 NOT SAVED";
        }
        const actions = [
          actionButton(doc, {
            focusId: `scan-page-${item.id}`,
            label: isScanning ? "Scanning..." : "Scan Now",
            primary: true,
            disabled: busy,
            onClick: () => scanSinglePage(item, { usePopup: false })
          })
        ];
        if (display && display.local && display.local.canUsePopupFallback) {
          actions.push(
            " ",
            actionButton(doc, {
              focusId: `popup-page-${item.id}`,
              label: "Scan in New Tab",
              disabled: busy,
              onClick: () => scanSinglePage(item, { usePopup: true })
            })
          );
        }
        if (display) {
          actions.push(
            " ",
            actionButton(doc, {
              focusId: `details-page-${item.id}`,
              label: isExpanded ? "Hide Details" : "View Details",
              attrs: { "aria-expanded": isExpanded ? "true" : "false" },
              onClick: () => {
                if (isExpanded) list.expandedIds.delete(item.id);
                else list.expandedIds.add(item.id);
                render("pages");
              }
            })
          );
        }
        bodyRows.push(
          el(doc, "tr", {}, [
            el(doc, "td", {}, [
              el(doc, "strong", { textContent: item.title || `(ID ${item.id})` }),
              el(doc, "div", {}, [
                el(doc, "span", { textContent: `${item.post_type || "page"} \u2014 ` }),
                el(doc, "a", {
                  href: item.url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  "data-akpa-focus-id": `link-page-${item.id}`,
                  textContent: item.url
                })
              ])
            ]),
            el(doc, "td", {}, [displayBadge(display)]),
            el(doc, "td", { textContent: summaryText }),
            el(doc, "td", { textContent: formatTimestamp(display && display.scannedAt) }),
            el(doc, "td", {}, actions)
          ])
        );
        if (display && isExpanded) bodyRows.push(renderPageDetailsRow(display));
      }
      const statCard = (label, value) => el(doc, "div", { className: "akpa-stat-card" }, [
        el(doc, "span", { className: "akpa-stat-label", textContent: label }),
        el(doc, "span", { className: "akpa-stat-value", textContent: value })
      ]);
      return el(
        doc,
        "section",
        {
          id: "akpa-panel-pages",
          className: "akpa-tabpanel",
          role: "tabpanel",
          "aria-labelledby": "akpa-tab-pages",
          "aria-busy": busy ? "true" : "false",
          tabindex: "0",
          hidden: state.activeTab !== "pages"
        },
        [
          el(doc, "div", { className: "akpa-summary-grid" }, [
            statCard("Published items", list.total),
            statCard("Audited (this list)", auditedCount),
            statCard("Passing", passCount),
            statCard("Warnings / Fail", `${warnCount} / ${failCount}`)
          ]),
          renderToolbar(
            [
              actionButton(doc, {
                focusId: "batch-pages",
                label: list.batch && list.batch.running ? `Scanning ${list.batch.completed}/${list.batch.total}...` : `Scan Current List (${items.length} items)`,
                primary: true,
                disabled: busy || list.loading || items.length === 0,
                onClick: runBatchPageScan
              }),
              busy ? actionButton(doc, { focusId: "stop-pages", label: "Stop", onClick: () => stopTab("pages") }) : null,
              actionButton(doc, {
                focusId: "refresh-pages",
                label: "Refresh",
                disabled: busy || list.loading,
                onClick: () => loadPages(list.page)
              })
            ],
            [
              actionButton(doc, {
                focusId: "export-pages",
                label: "Export Pages CSV",
                onClick: () => handleExportCsv("pages")
              })
            ]
          ),
          renderBatchStatus(list, "Page scan"),
          list.loading && !list.loaded ? el(doc, "p", { textContent: "Loading published pages and posts..." }) : items.length === 0 ? el(doc, "p", { textContent: "No published pages or posts found." }) : el(doc, "div", { className: "akpa-table-wrap" }, [
            el(doc, "table", { className: "akpa-table" }, [
              el(doc, "thead", {}, [
                el(doc, "tr", {}, [
                  el(doc, "th", { scope: "col", textContent: "Page / Post" }),
                  el(doc, "th", { scope: "col", textContent: "Status" }),
                  el(doc, "th", { scope: "col", textContent: "WCAG Summary" }),
                  el(doc, "th", { scope: "col", textContent: "Last Scanned" }),
                  el(doc, "th", { scope: "col", textContent: "Actions" })
                ])
              ]),
              el(doc, "tbody", {}, bodyRows)
            ])
          ]),
          renderPagination(list, "pages", loadPages, busy || list.loading)
        ]
      );
    }
    function renderPdfDetailsRow(display) {
      const s = display.summary;
      const attempted = s.pages_attempted ?? s.pages_inspected ?? "\u2014";
      const omitted = Number(s.details_omitted || 0);
      const head = display.local && !display.local.saveError ? `Audit error ${display.local.errorCode}` : `Pages inspected: ${s.pages_inspected ?? "\u2014"} of ${s.page_count ?? s.num_pages ?? "\u2014"} (attempted ${attempted}${Number(s.pages_failed) > 0 ? `, failed ${s.pages_failed}` : ""})${s.partial_scan ? " (partial scan)" : ""} | Tagged: ${triStateLabel(s.tagged_status ?? s.is_tagged)} | Text layer: ${triStateLabel(s.text_layer_status ?? s.has_text_layer)} | Catalog /Lang: ${s.catalog_lang || s.lang || triStateLabel(s.catalog_lang_status)} | XMP dc:language: ${s.xmp_lang || triStateLabel(s.xmp_lang_status)} | Title: ${s.title || triStateLabel(s.title_status)}`;
      return el(doc, "tr", { className: "akpa-details-row" }, [
        el(doc, "td", { colspan: "5" }, [
          el(doc, "div", { className: "akpa-details-panel" }, [
            el(doc, "p", {}, [el(doc, "strong", { textContent: "PDF signals: " }), head]),
            omitted > 0 ? el(doc, "p", {
              className: "akpa-note",
              textContent: `${omitted} additional issue detail(s) were omitted to stay within the 64 KB storage limit.`
            }) : null,
            display.local && display.local.saveError ? el(doc, "p", { className: "akpa-note", textContent: `Not saved: ${display.local.saveError}` }) : null,
            display.details.length === 0 ? el(doc, "p", {
              textContent: "Structure tags, selectable text, document title, and catalog language were found on the inspected pages."
            }) : renderIssueList(display.details, "pdf")
          ])
        ])
      ]);
    }
    function renderPdfsSection() {
      const list = state.pdfs;
      const busy = list.busy;
      const pdfItems = list.items;
      const pdfRows = [];
      for (const item of pdfItems) {
        const display = getDisplay(list, item);
        const isScanning = list.currentId === item.id;
        const isExpanded = list.expandedIds.has(item.id);
        let checksText = "Not audited yet";
        if (display && display.local && !display.local.saveError) {
          checksText = `${display.local.errorCode}: ${display.local.error}`;
        } else if (display) {
          const s = display.summary;
          checksText = `Tagged: ${triStateLabel(s.tagged_status ?? s.is_tagged)} | Text: ${triStateLabel(s.text_layer_status ?? s.has_text_layer)} | Lang: ${triStateLabel(s.catalog_lang_status ?? s.has_lang)}${s.partial_scan ? " | Partial scan" : ""}`;
          if (display.local && display.local.saveError) checksText += " \u2014 NOT SAVED";
        }
        const actions = [
          actionButton(doc, {
            focusId: `audit-pdf-${item.id}`,
            label: isScanning ? "Auditing..." : "Audit PDF",
            primary: true,
            disabled: busy,
            onClick: () => auditSinglePdf(item)
          })
        ];
        if (display) {
          actions.push(
            " ",
            actionButton(doc, {
              focusId: `details-pdf-${item.id}`,
              label: isExpanded ? "Hide Issues" : "View Issues",
              attrs: { "aria-expanded": isExpanded ? "true" : "false" },
              onClick: () => {
                if (isExpanded) list.expandedIds.delete(item.id);
                else list.expandedIds.add(item.id);
                render("pdfs");
              }
            })
          );
        }
        pdfRows.push(
          el(doc, "tr", {}, [
            el(doc, "td", {}, [
              el(doc, "strong", { textContent: item.title || item.filename }),
              el(doc, "div", {}, [
                el(doc, "a", {
                  href: item.url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  "data-akpa-focus-id": `link-pdf-${item.id}`,
                  textContent: item.filename || item.url
                }),
                ` (${formatBytes(item.filesize)})`
              ])
            ]),
            el(doc, "td", {}, [displayBadge(display)]),
            el(doc, "td", { textContent: checksText }),
            el(doc, "td", { textContent: formatTimestamp(display && display.scannedAt) }),
            el(doc, "td", {}, actions)
          ])
        );
        if (display && isExpanded) pdfRows.push(renderPdfDetailsRow(display));
      }
      return el(doc, "div", { className: "akpa-pdfs-section" }, [
        el(doc, "h2", { textContent: "Media Library PDF Structure & Tag Audit" }),
        renderToolbar(
          [
            actionButton(doc, {
              focusId: "batch-media",
              label: list.batch && list.batch.running ? `Auditing ${list.batch.completed}/${list.batch.total}...` : `Audit Current List (${pdfItems.length} items)`,
              primary: true,
              disabled: busy || list.loading || pdfItems.length === 0,
              onClick: runBatchPdfAudit
            }),
            busy ? actionButton(doc, { focusId: "stop-media", label: "Stop", onClick: () => stopTab("media") }) : null,
            actionButton(doc, {
              focusId: "refresh-pdfs",
              label: "Refresh PDFs",
              disabled: busy || list.loading,
              onClick: () => loadPdfs(list.page)
            })
          ],
          [
            actionButton(doc, {
              focusId: "export-pdfs",
              label: "Export PDFs CSV",
              onClick: () => handleExportCsv("pdfs")
            })
          ]
        ),
        renderBatchStatus(list, "PDF audit"),
        list.loading && !list.loaded ? el(doc, "p", { textContent: "Loading Media Library PDFs..." }) : pdfItems.length === 0 ? el(doc, "p", { textContent: "No PDF attachments found in the Media Library." }) : el(doc, "div", { className: "akpa-table-wrap" }, [
          el(doc, "table", { className: "akpa-table" }, [
            el(doc, "thead", {}, [
              el(doc, "tr", {}, [
                el(doc, "th", { scope: "col", textContent: "PDF File" }),
                el(doc, "th", { scope: "col", textContent: "Status" }),
                el(doc, "th", { scope: "col", textContent: "PDF Checks" }),
                el(doc, "th", { scope: "col", textContent: "Last Audited" }),
                el(doc, "th", { scope: "col", textContent: "Actions" })
              ])
            ]),
            el(doc, "tbody", {}, pdfRows)
          ])
        ]),
        renderPagination(list, "pdfs", loadPdfs, busy || list.loading)
      ]);
    }
    function renderImagesSection() {
      const images = state.images;
      const emptyAltCount = images.items.filter(isEmptyAlt).length;
      const visibleImages = images.missingOnly ? images.items.filter(isEmptyAlt) : images.items;
      const imageRows = visibleImages.map((img) => {
        const inputId = `akpa-alt-input-${img.id}`;
        const isSaving = images.savingIds.has(img.id);
        return el(doc, "tr", { "data-akpa-image-row": String(img.id) }, [
          el(doc, "td", {}, [
            img.url ? el(doc, "img", { src: img.url, alt: "", className: "akpa-thumb", loading: "lazy" }) : null
          ]),
          el(doc, "td", {}, [
            el(doc, "strong", { textContent: img.title || img.filename }),
            el(doc, "div", { textContent: img.filename || "" })
          ]),
          el(doc, "td", { "data-akpa-image-status": "1" }, buildImageStatusChildren(img)),
          el(doc, "td", {}, [
            el(doc, "div", { className: "akpa-alt-editor" }, [
              el(doc, "label", {
                for: inputId,
                className: "akpa-sr-only",
                textContent: `Alt text for ${img.filename || img.title || img.id}`
              }),
              el(doc, "input", {
                id: inputId,
                type: "text",
                className: "akpa-alt-input",
                "data-akpa-focus-id": `alt-input-${img.id}`,
                value: currentAltValue(img),
                placeholder: "Describe the image, or leave empty if decorative",
                onInput: (e) => {
                  images.drafts.set(img.id, e.target.value);
                }
              }),
              actionButton(doc, {
                focusId: `save-alt-${img.id}`,
                label: isSaving ? "Saving..." : "Save Alt",
                primary: true,
                disabled: isSaving,
                onClick: () => saveImageAlt(img)
              })
            ])
          ])
        ]);
      });
      return el(doc, "div", { className: "akpa-images-section" }, [
        el(doc, "h2", {
          "data-akpa-images-heading": "1",
          textContent: `Media Library Image Alt Text (${emptyAltCount} empty on this page)`
        }),
        el(doc, "p", {
          className: "akpa-note",
          textContent: "Empty alt text is correct for purely decorative images. Alt text saved here updates the Media Library attachment only; alt attributes already embedded in existing posts and blocks are not changed automatically."
        }),
        renderToolbar(
          [
            el(doc, "label", {}, [
              el(doc, "input", {
                type: "checkbox",
                "data-akpa-focus-id": "missing-only",
                checked: images.missingOnly,
                onChange: (e) => {
                  images.missingOnly = Boolean(e.target.checked);
                  render("images");
                }
              }),
              " Show empty alt text only"
            ]),
            actionButton(doc, {
              focusId: "refresh-images",
              label: "Refresh Images",
              disabled: images.loading,
              onClick: () => loadImages(images.page)
            })
          ],
          [
            actionButton(doc, {
              focusId: "export-images",
              label: "Export Images CSV",
              onClick: () => handleExportCsv("images")
            })
          ]
        ),
        images.loading && !images.loaded ? el(doc, "p", { textContent: "Loading Media Library images..." }) : visibleImages.length === 0 ? el(doc, "p", {
          textContent: images.missingOnly ? "No images with empty alt text on this page." : "No image attachments found in the Media Library."
        }) : el(doc, "div", { className: "akpa-table-wrap" }, [
          el(doc, "table", { className: "akpa-table" }, [
            el(doc, "thead", {}, [
              el(doc, "tr", {}, [
                el(doc, "th", { scope: "col", textContent: "Preview" }),
                el(doc, "th", { scope: "col", textContent: "Image" }),
                el(doc, "th", { scope: "col", textContent: "Alt Status" }),
                el(doc, "th", { scope: "col", textContent: "Edit Alt Text" })
              ])
            ]),
            el(doc, "tbody", {}, imageRows)
          ])
        ]),
        renderPagination(images, "images", loadImages, images.loading)
      ]);
    }
    function renderSettingsPanel() {
      const settings = state.settings;
      const toggles = [
        {
          key: "skip_link",
          title: "Add accessible Skip to Content link",
          desc: 'Outputs a keyboard-focusable "Skip to main content" link at the top of public pages so keyboard and screen-reader users can bypass navigation menus.'
        },
        {
          key: "focus_outline",
          title: "Enforce visible keyboard focus outlines",
          desc: "Adds a high-contrast :focus-visible outline to links, buttons, and inputs so keyboard navigation stays visible across themes."
        },
        {
          key: "new_tab_warning",
          title: "Announce links that open in a new tab",
          desc: 'Adds screen-reader-only "(opens in a new tab)" context to links using target="_blank" without changing the visual layout.'
        }
      ];
      const formDisabled = !settings.loaded || settings.loading;
      let body;
      if (settings.loading && !settings.loaded) {
        body = el(doc, "p", { textContent: "Loading settings..." });
      } else {
        body = el(doc, "form", { onSubmit: handleSaveSettings }, [
          !settings.loaded && settings.loadError ? el(doc, "div", { className: "akpa-notice akpa-notice--error" }, [
            el(doc, "p", {
              textContent: `Settings could not be loaded (${settings.loadError}). Saving is disabled to avoid overwriting your current settings.`
            }),
            actionButton(doc, { focusId: "retry-settings", label: "Retry Load Settings", onClick: () => loadSettings() })
          ]) : null,
          el(
            doc,
            "div",
            { className: "akpa-settings-list" },
            toggles.map((item) => {
              const id = `akpa-setting-${item.key.replace(/_/g, "-")}`;
              return el(doc, "label", { className: "akpa-setting-card", for: id }, [
                el(doc, "input", {
                  id,
                  type: "checkbox",
                  "data-akpa-focus-id": `setting-${item.key}`,
                  checked: settings[item.key],
                  disabled: formDisabled || settings.saving,
                  onChange: (e) => {
                    settings[item.key] = Boolean(e.target.checked);
                  }
                }),
                el(doc, "div", {}, [
                  el(doc, "span", { className: "akpa-setting-title", textContent: item.title }),
                  el(doc, "p", { className: "akpa-setting-desc", textContent: item.desc })
                ])
              ]);
            })
          ),
          el(doc, "p", {}, [
            actionButton(doc, {
              focusId: "save-settings",
              type: "submit",
              label: settings.saving ? "Saving..." : "Save Settings",
              primary: true,
              disabled: formDisabled || settings.saving
            })
          ])
        ]);
      }
      return el(
        doc,
        "section",
        {
          id: "akpa-panel-settings",
          className: "akpa-tabpanel",
          role: "tabpanel",
          "aria-labelledby": "akpa-tab-settings",
          tabindex: "0",
          hidden: state.activeTab !== "settings"
        },
        [
          el(doc, "h2", { textContent: "Quick Fixes & Frontend Accessibility Helpers" }),
          el(doc, "p", {
            textContent: "All quick fixes are opt-in (disabled by default), add lightweight markup without overlay widgets, and are suppressed on WooCommerce classic and block cart/checkout screens."
          }),
          body
        ]
      );
    }
    function syncPanelVisibility() {
      if (pagesSlot.firstElementChild) pagesSlot.firstElementChild.hidden = state.activeTab !== "pages";
      mediaPanel.hidden = state.activeTab !== "media";
      mediaPanel.setAttribute("aria-busy", state.pdfs.busy ? "true" : "false");
      if (settingsSlot.firstElementChild) settingsSlot.firstElementChild.hidden = state.activeTab !== "settings";
    }
    function renderNoticeSlot() {
      if (!state.notice) {
        noticeSlot.replaceChildren();
        return;
      }
      noticeSlot.replaceChildren(
        el(doc, "div", { className: `akpa-notice akpa-notice--${state.notice.type}` }, [
          el(doc, "p", { textContent: state.notice.text })
        ])
      );
    }
    function render(scope = "all") {
      if (scope === "notice") {
        renderNoticeSlot();
        return;
      }
      if (scope === "tabs") {
        const snap2 = captureFocus(tabsSlot);
        tabsSlot.replaceChildren(renderTabs());
        renderNoticeSlot();
        syncPanelVisibility();
        restoreFocus(snap2, tabsSlot);
        return;
      }
      if (scope === "pages") {
        const snap2 = captureFocus(pagesSlot);
        pagesSlot.replaceChildren(renderPagesPanel());
        renderNoticeSlot();
        syncPanelVisibility();
        restoreFocus(snap2, pagesSlot);
        return;
      }
      if (scope === "pdfs") {
        const snap2 = captureFocus(pdfsSlot);
        pdfsSlot.replaceChildren(renderPdfsSection());
        renderNoticeSlot();
        syncPanelVisibility();
        restoreFocus(snap2, pdfsSlot);
        return;
      }
      if (scope === "images") {
        const snap2 = captureFocus(imagesSlot);
        imagesSlot.replaceChildren(renderImagesSection());
        renderNoticeSlot();
        restoreFocus(snap2, imagesSlot);
        return;
      }
      if (scope === "settings") {
        const snap2 = captureFocus(settingsSlot);
        settingsSlot.replaceChildren(renderSettingsPanel());
        renderNoticeSlot();
        syncPanelVisibility();
        restoreFocus(snap2, settingsSlot);
        return;
      }
      const snap = captureFocus(view);
      tabsSlot.replaceChildren(renderTabs());
      renderNoticeSlot();
      pagesSlot.replaceChildren(renderPagesPanel());
      pdfsSlot.replaceChildren(renderPdfsSection());
      imagesSlot.replaceChildren(renderImagesSection());
      settingsSlot.replaceChildren(renderSettingsPanel());
      syncPanelVisibility();
      restoreFocus(snap, view);
    }
    render("all");
    loadPages(1);
    return {
      getState: () => state,
      render,
      switchTab,
      stopTab,
      loadPages,
      loadPdfs,
      loadImages,
      loadSettings,
      scanSinglePage,
      runBatchPageScan,
      auditSinglePdf,
      runBatchPdfAudit,
      saveImageAlt,
      handleExportCsv,
      handleSaveSettings
    };
  }
  function readAdminConfig(root, win = typeof window !== "undefined" ? window : null) {
    if (root && typeof root.getAttribute === "function") {
      const raw = root.getAttribute("data-akpa-config");
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            return parsed;
          }
        } catch {
        }
      }
    }
    if (win && win.akpaConfig && typeof win.akpaConfig === "object") {
      return win.akpaConfig;
    }
    return null;
  }
  function bootstrap(doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null) {
    if (!doc) return;
    const root = doc.getElementById("akpa-app");
    if (!root) return;
    const cfg = readAdminConfig(root, win);
    if (!cfg || !cfg.restUrl) {
      root.replaceChildren(
        el(doc, "div", { className: "akpa-notice akpa-notice--error" }, [
          el(doc, "p", {
            textContent: "A11yKite configuration could not be initialized (for example, blocked by Content-Security-Policy or incomplete page HTML). Reload the page or allow the bundled plugin script."
          })
        ])
      );
      return;
    }
    mountAdminApp(root, cfg, { doc });
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => bootstrap());
    } else {
      bootstrap();
    }
  }
})();
