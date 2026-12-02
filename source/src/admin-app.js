import { scanPage, scanPageViaPopup } from './page-scanner.js';
import { auditPdf } from './pdf-auditor.js';

/** PDF error codes that describe the file itself and are worth persisting. */
const PERSISTABLE_PDF_ERRORS = new Set(['PDF_ENCRYPTED', 'PDF_INVALID', 'PDF_TOO_LARGE']);
const SETTINGS_KEYS = ['skip_link', 'focus_outline', 'new_tab_warning'];

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, data?: any }} [extra]
   */
  constructor(message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = extra.status ?? 0;
    this.code = extra.code ?? 'API_ERROR';
    this.data = extra.data ?? null;
  }
}

function getBaseHref() {
  return typeof window !== 'undefined' && window.location ? window.location.href : 'http://localhost/';
}

/**
 * Builds a REST endpoint URL with the URL API. Supports pretty permalinks
 * (/wp-json/a11ykite/v1/) and ?rest_route=/a11ykite/v1/ installs, and keeps any
 * existing query parameters.
 * @param {string} restUrl
 * @param {string} route
 * @param {Record<string, string | number | boolean | undefined | null>} [params]
 * @param {string} [baseHref]
 * @returns {string}
 */
export function buildRestUrl(restUrl, route, params = {}, baseHref = getBaseHref()) {
  const url = new URL(String(restUrl || '/wp-json/a11ykite/v1/'), baseHref);
  const cleanRoute = String(route || '').replace(/^\/+/, '').replace(/\/+$/, '');

  if (url.searchParams.has('rest_route')) {
    const base = String(url.searchParams.get('rest_route') || '/').replace(/\/+$/, '');
    url.searchParams.set('rest_route', cleanRoute ? `${base}/${cleanRoute}` : `${base}/`);
  } else {
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = cleanRoute ? `${basePath}/${cleanRoute}` : `${basePath}/`;
  }

  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function isJsonContentType(contentType) {
  return /\bapplication\/(?:[\w.+-]+\+)?json\b/i.test(String(contentType || ''));
}

function requireShape(condition, message) {
  if (!condition) {
    throw new ApiError(message, { code: 'INVALID_RESPONSE' });
  }
}

function toBool(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * WordPress REST client for a11ykite/v1. Sends X-WP-Nonce, requires JSON responses and
 * validates the shape of every response (a logged-out HTML page is reported as an error).
 * @param {{ restUrl: string, nonce: string }} config
 * @param {typeof fetch} [fetchImpl]
 */
export function createApiClient(config, fetchImpl) {
  const doFetch = fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  if (!doFetch) {
    throw new Error('fetch is unavailable.');
  }

  const request = async (route, { method = 'GET', params, body } = {}) => {
    const url = buildRestUrl(config && config.restUrl, route, params);
    const headers = {
      'X-WP-Nonce': (config && config.nonce) || '',
      Accept: 'application/json',
    };
    const init = { method, credentials: 'same-origin', headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await doFetch(url, init);
    } catch (err) {
      throw new ApiError(`Network error while contacting the WordPress REST API: ${err && err.message}`, {
        code: 'NETWORK_ERROR',
      });
    }

    const contentType =
      response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') : '';
    const text = await response.text();

    if (!isJsonContentType(contentType)) {
      throw new ApiError(
        response.ok
          ? 'The server returned a non-JSON response — your login session may have expired. Reload this page and log in again.'
          : `Request failed with HTTP ${response.status} (non-JSON response).`,
        { status: response.status, code: 'INVALID_RESPONSE' }
      );
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new ApiError('The server returned malformed JSON.', {
          status: response.status,
          code: 'INVALID_RESPONSE',
        });
      }
    }

    if (!response.ok) {
      throw new ApiError((data && data.message) || `Request failed with HTTP ${response.status}.`, {
        status: response.status,
        code: (data && data.code) || 'HTTP_ERROR',
        data,
      });
    }

    return data;
  };

  const normalizeSettings = (data) => {
    requireShape(
      data && typeof data === 'object' && SETTINGS_KEYS.every((key) => key in data),
      'Unexpected settings response from the server.'
    );
    return {
      skip_link: toBool(data.skip_link),
      focus_outline: toBool(data.focus_outline),
      new_tab_warning: toBool(data.new_tab_warning),
    };
  };

  return {
    async getItems(type, page = 1, perPage = 50) {
      const data = await request('items', { params: { type, page, per_page: perPage } });
      requireShape(data && Array.isArray(data.items), 'Unexpected /items response from the server.');
      return data;
    },

    async saveAudit({ object_id, object_type, status, summary, details }) {
      const data = await request('audits', {
        method: 'POST',
        body: { object_id, object_type, status, summary, details },
      });
      requireShape(data && data.saved === true, 'The audit result was not saved (unexpected server response).');
      return data;
    },

    async updateMediaAlt({ attachment_id, alt_text, expected_alt_text }) {
      const body = { attachment_id, alt_text };
      if (expected_alt_text !== undefined) {
        body.expected_alt_text = String(expected_alt_text);
      }
      const data = await request('media/alt', {
        method: 'POST',
        body,
      });
      requireShape(
        data && data.saved === true && typeof data.alt_text === 'string',
        'The alt text was not saved (unexpected server response).'
      );
      return data;
    },

    async getSettings() {
      return normalizeSettings(await request('settings'));
    },

    async saveSettings(payload = {}) {
      const body = {};
      for (const key of SETTINGS_KEYS) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) {
          body[key] = Boolean(payload[key]);
        }
      }
      if (payload.expected && typeof payload.expected === 'object') {
        body.expected = {};
        for (const key of SETTINGS_KEYS) {
          if (Object.prototype.hasOwnProperty.call(payload.expected, key)) {
            body.expected[key] = Boolean(payload.expected[key]);
          }
        }
      }
      const data = await request('settings', {
        method: 'POST',
        body,
      });
      return normalizeSettings(data);
    },

    async exportCsv(scope) {
      const data = await request('export', { params: { scope } });
      requireShape(
        data && typeof data.csv === 'string' && typeof data.filename === 'string',
        'Unexpected CSV export response from the server.'
      );
      return data;
    },
  };
}

/**
 * Triggers a browser download of CSV text (UTF-8 with BOM so spreadsheet apps detect encoding).
 * @param {string} filename
 * @param {string} csvContent
 * @param {Document} [doc]
 */
export function downloadCsv(filename, csvContent, doc = document) {
  const safeName = String(filename || 'a11ykite-export.csv').replace(/[^a-zA-Z0-9._-]/g, '_');
  const blob = new Blob(['\uFEFF', String(csvContent || '')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = safeName;
  link.style.display = 'none';
  doc.body.appendChild(link);
  link.click();
  doc.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * @param {string | null | undefined} value ISO or "Y-m-d H:i:s" (GMT) timestamp.
 * @returns {string}
 */
export function formatTimestamp(value) {
  if (!value) return 'Never';
  const str = String(value);
  const normalized = str.includes('T') ? str : `${str.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return str;
  return parsed.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * @param {string | boolean | undefined} value
 * @returns {string}
 */
export function triStateLabel(value) {
  if (value === true || value === 'yes') return 'Yes';
  if (value === false || value === 'no') return 'No';
  if (value === 'unverified') return 'Unverified';
  return '—';
}

function el(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'textContent') {
      node.textContent = String(val);
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (key === 'checked' || key === 'disabled' || key === 'hidden') {
      node[key] = Boolean(val);
    } else if (key === 'value') {
      node.value = String(val);
    } else {
      node.setAttribute(key, val === true ? '' : String(val));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(
      typeof child === 'string' || typeof child === 'number' ? doc.createTextNode(String(child)) : child
    );
  }
  return node;
}

/**
 * Button that stays focusable when unavailable (aria-disabled) so keyboard focus is never lost.
 */
function actionButton(doc, { focusId, label, primary = false, disabled = false, onClick, type = 'button', attrs = {} }) {
  const node = el(doc, 'button', {
    type,
    className: `button${primary ? ' button-primary' : ''}${disabled ? ' disabled' : ''}`,
    'data-akpa-focus-id': focusId,
    'aria-disabled': disabled ? 'true' : null,
    textContent: label,
    ...attrs,
  });
  node.addEventListener('click', (event) => {
    if (node.getAttribute('aria-disabled') === 'true') {
      event.preventDefault();
      return;
    }
    if (onClick) onClick(event);
  });
  return node;
}

const BADGE_LABELS = {
  pass: 'No Auto Violations',
  warning: 'Warning',
  fail: 'Fail',
  error: 'Error',
  'needs-review': 'Needs Manual Review',
  unverified: 'Unverified',
  empty: 'Empty',
  pending: 'Not Scanned',
};

function statusBadge(doc, status, customLabel) {
  const normalized = BADGE_LABELS[status] ? status : 'pending';
  return el(doc, 'span', {
    className: `akpa-badge akpa-badge--${normalized}`,
    textContent: customLabel || BADGE_LABELS[normalized],
  });
}

function emptyTallies() {
  return { passed: 0, needsReview: 0, failed: 0, error: 0, saveFailed: 0 };
}

function outcomeFromStatus(status) {
  if (status === 'pass') return 'passed';
  if (status === 'warning') return 'needsReview';
  if (status === 'fail') return 'failed';
  return 'error';
}

function batchSummaryText(kind, batch, stopped) {
  const t = batch.tallies;
  const prefix = stopped
    ? `${kind} stopped after ${batch.completed} of ${batch.total} items.`
    : `${kind} finished for ${batch.completed} items.`;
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
    expandedIds: new Set(),
    localResults: new Map(),
  };
}

/**
 * Hydrates the A11yKite dashboard inside #akpa-app.
 * @param {HTMLElement} rootElement
 * @param {{ restUrl: string, nonce: string, siteUrl?: string, assetsUrl?: string, cmapsUrl?: string }} config
 * @param {{
 *   apiClient?: ReturnType<typeof createApiClient>,
 *   scanPageFn?: typeof scanPage,
 *   scanPageViaPopupFn?: typeof scanPageViaPopup,
 *   auditPdfFn?: typeof auditPdf,
 *   downloadCsvFn?: typeof downloadCsv,
 *   doc?: Document
 * }} [deps]
 */
export function mountAdminApp(rootElement, config, deps = {}) {
  const doc = deps.doc || rootElement.ownerDocument || document;
  const api = deps.apiClient || createApiClient(config);
  const runPageScan = deps.scanPageFn || scanPage;
  const runPopupScan = deps.scanPageViaPopupFn || scanPageViaPopup;
  const runPdfAudit = deps.auditPdfFn || auditPdf;
  const triggerCsv = deps.downloadCsvFn || ((name, csv) => downloadCsv(name, csv, doc));

  const state = {
    activeTab: 'pages',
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
      drafts: new Map(),
      saveSeq: new Map(),
      savingIds: new Set(),
      savedIds: new Set(),
    },
    settings: {
      skip_link: false,
      focus_outline: false,
      new_tab_warning: false,
      saved: {
        skip_link: false,
        focus_outline: false,
        new_tab_warning: false,
      },
      loading: false,
      loaded: false,
      loadError: null,
      saving: false,
    },
  };

  // Persistent nodes: the live region and section slots are never wiped globally, so background
  // tab progress never destroys keyboard focus or active IME composition in another section.
  const liveRegion = el(doc, 'div', {
    id: 'akpa-live-region',
    className: 'akpa-sr-only',
    role: 'status',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  const tabsSlot = el(doc, 'div', { className: 'akpa-slot-tabs' });
  const noticeSlot = el(doc, 'div', { className: 'akpa-slot-notice' });
  const pagesSlot = el(doc, 'div', { className: 'akpa-slot-pages' });
  const pdfsSlot = el(doc, 'div', { className: 'akpa-slot-pdfs' });
  const imagesSlot = el(doc, 'div', { className: 'akpa-slot-images' });
  const mediaPanel = el(
    doc,
    'section',
    {
      id: 'akpa-panel-media',
      className: 'akpa-tabpanel',
      role: 'tabpanel',
      'aria-labelledby': 'akpa-tab-media',
      'aria-busy': 'false',
      tabindex: '0',
      hidden: state.activeTab !== 'media',
    },
    [pdfsSlot, el(doc, 'hr'), imagesSlot]
  );
  const settingsSlot = el(doc, 'div', { className: 'akpa-slot-settings' });
  const view = el(doc, 'div', { className: 'akpa-app-view' }, [
    tabsSlot,
    noticeSlot,
    pagesSlot,
    mediaPanel,
    settingsSlot,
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

  /* ---------------- Focus preservation ---------------- */

  function captureFocus(scopeRoot = view) {
    const active = doc.activeElement;
    if (!active || !scopeRoot.contains(active) || typeof active.getAttribute !== 'function') return null;
    const id = active.getAttribute('data-akpa-focus-id');
    if (!id) return null;
    const snapshot = { id, start: null, end: null, visibleOrder: null };
    if (active.tagName === 'INPUT' && active.type === 'text') {
      try {
        snapshot.start = active.selectionStart;
        snapshot.end = active.selectionEnd;
      } catch {
        // ignore
      }
      if (id.startsWith('alt-input-')) {
        snapshot.visibleOrder = Array.from(imagesSlot.querySelectorAll('input[data-akpa-focus-id^="alt-input-"]')).map(
          (node) => node.getAttribute('data-akpa-focus-id')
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
      target =
        view.querySelector(`[data-akpa-focus-id="stop-${state.activeTab}"]`) ||
        view.querySelector(`#akpa-panel-${state.activeTab}`);
    }
    if (!target) return;
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
    if (snapshot.start !== null && target.getAttribute('data-akpa-focus-id') === snapshot.id && typeof target.setSelectionRange === 'function') {
      try {
        target.setSelectionRange(snapshot.start, snapshot.end);
      } catch {
        // ignore
      }
    }
  }

  /* ---------------- Data loading ---------------- */

  async function loadList(key, type, page) {
    const list = state[key];
    const renderTarget = key === 'pages' ? 'pages' : 'pdfs';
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
      announce(`Failed to load ${type.replace('_', ' ')} items: ${err.message}`, 'error');
    } finally {
      list.loading = false;
      render(renderTarget);
    }
  }

  const loadPages = (page = state.pages.page) => loadList('pages', 'post_page', page);
  const loadPdfs = (page = state.pdfs.page) => loadList('pdfs', 'media_pdf', page);

  async function loadImages(page = state.images.page) {
    state.images.loading = true;
    render('images');
    try {
      const res = await api.getItems('media_image', page, 50);
      state.images.items = res.items;
      state.images.total = Number(res.total || 0);
      state.images.page = Number(res.page || page);
      state.images.totalPages = Math.max(1, Number(res.total_pages || 1));
      state.images.loaded = true;
    } catch (err) {
      announce(`Failed to load media images: ${err.message}`, 'error');
    } finally {
      state.images.loading = false;
      render('images');
    }
  }

  async function loadSettings() {
    state.settings.loading = true;
    state.settings.loadError = null;
    render('settings');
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
      announce(`Failed to load settings: ${err.message}`, 'error');
    } finally {
      state.settings.loading = false;
      render('settings');
    }
  }

  /* ---------------- Serialized, abortable jobs ---------------- */

  async function runJob(key, fn) {
    const list = state[key];
    const renderTarget = key === 'pages' ? 'pages' : 'pdfs';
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
    const key = tab === 'media' ? 'pdfs' : tab;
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
      jobId: `${item.id}_${Date.now().toString(36)}`,
    };
    // Called synchronously from the click handler, so window.open keeps the user gesture.
    const result = usePopup ? await runPopupScan(options) : await runPageScan(options);

    if (result.status === 'error') {
      state.pages.localResults.set(item.id, result);
      return { outcome: result.errorCode === 'ABORTED' ? 'aborted' : 'error', result };
    }

    state.pages.localResults.delete(item.id);
    try {
      const saved = await api.saveAudit({
        object_id: item.id,
        object_type: 'page',
        status: result.status,
        summary: result.summary || {},
        details: result.details || [],
      });
      const audit = saved.audit && typeof saved.audit === 'object' ? saved.audit : {};
      item.last_audit = {
        ...audit,
        status: audit.status || result.status,
        summary: audit.summary && typeof audit.summary === 'object' ? audit.summary : result.summary,
        details: Array.isArray(audit.details) ? audit.details : result.details,
        scanned_at: audit.scanned_at || result.scannedAt,
      };
      return { outcome: outcomeFromStatus(item.last_audit.status), result: item.last_audit };
    } catch (err) {
      state.pages.localResults.set(item.id, { ...result, saveError: err.message });
      return { outcome: 'saveFailed', result, error: err };
    }
  }

  function announcePageOutcome(item, { outcome, result, error }) {
    const name = item.title || item.url;
    const s = (result && result.summary) || {};
    switch (outcome) {
      case 'passed':
        announce(
          `Completed automated audit for "${name}": no automated violations detected (logged-in 1280px view, child iframes excluded).`,
          'success'
        );
        break;
      case 'needsReview':
        announce(
          `Completed audit for "${name}": needs review (${s.total_violations ?? 0} violations, ${s.incomplete ?? 0} rules need manual review).`,
          'warning'
        );
        break;
      case 'failed':
        announce(`Completed audit for "${name}": FAIL (${s.total_violations ?? 0} violations).`, 'warning');
        break;
      case 'saveFailed':
        announce(`Scan of "${name}" finished but the result could not be saved: ${error && error.message}`, 'error');
        break;
      case 'aborted':
        announce(`Scan of "${name}" was stopped. No result was saved.`, 'warning');
        break;
      default:
        if (result && result.canUsePopupFallback) {
          announce(
            `"${name}" could not be scanned in the hidden frame (${result.errorCode}). Use "Scan in New Tab" to retry. No result was saved.`,
            'warning'
          );
        } else {
          announce(`Scan error for "${name}" (${result && result.errorCode}): ${result && result.error}`, 'error');
        }
    }
  }

  function scanSinglePage(item, { usePopup = false } = {}) {
    return runJob('pages', async (signal) => {
      state.pages.currentId = item.id;
      clearNotice();
      announce(`Scanning "${item.title || item.url}"...`);
      const pending = performPageScan(item, { usePopup, signal });
      render('pages');
      const res = await pending;
      announcePageOutcome(item, res);
      return res.outcome;
    });
  }

  function runBatchPageScan() {
    const queue = [...state.pages.items];
    if (queue.length === 0) return Promise.resolve(null);
    return runJob('pages', async (signal) => {
      const batch = { running: true, completed: 0, total: queue.length, tallies: emptyTallies() };
      state.pages.batch = batch;
      clearNotice();
      announce(`Scanning ${queue.length} items in the current list...`);
      render('pages');

      let stopped = false;
      for (const item of queue) {
        if (signal.aborted) {
          stopped = true;
          break;
        }
        state.pages.currentId = item.id;
        render('pages');
        const { outcome } = await performPageScan(item, { usePopup: false, signal });
        if (outcome === 'aborted') {
          stopped = true;
          break;
        }
        batch.tallies[outcome] += 1;
        batch.completed += 1;
      }

      batch.running = false;
      const t = batch.tallies;
      announce(
        batchSummaryText('Page scan', batch, stopped),
        stopped || t.error || t.saveFailed || t.failed ? 'warning' : 'success'
      );
      return batch;
    });
  }

  async function performPdfAudit(item, { signal }) {
    const result = await runPdfAudit(item.url, {
      assetsUrl: config.assetsUrl,
      cmapsUrl: config.cmapsUrl,
      signal,
    });

    if (result.status === 'error' && !PERSISTABLE_PDF_ERRORS.has(result.errorCode)) {
      state.pdfs.localResults.set(item.id, result);
      return { outcome: result.errorCode === 'ABORTED' ? 'aborted' : 'error', result };
    }

    state.pdfs.localResults.delete(item.id);
    try {
      const saved = await api.saveAudit({
        object_id: item.id,
        object_type: 'pdf',
        status: result.status,
        summary: result.summary || {},
        details: result.details || [],
      });
      const audit = saved.audit && typeof saved.audit === 'object' ? saved.audit : {};
      item.last_audit = {
        ...audit,
        status: audit.status || result.status,
        summary: audit.summary && typeof audit.summary === 'object' ? audit.summary : result.summary,
        details: Array.isArray(audit.details) ? audit.details : result.details,
        scanned_at: audit.scanned_at || result.scannedAt,
      };
      return { outcome: outcomeFromStatus(item.last_audit.status), result: item.last_audit };
    } catch (err) {
      state.pdfs.localResults.set(item.id, { ...result, saveError: err.message });
      return { outcome: 'saveFailed', result, error: err };
    }
  }

  function announcePdfOutcome(item, { outcome, result, error }) {
    const name = item.filename || item.title || item.url;
    const issues = (result && result.details && result.details.length) || 0;
    switch (outcome) {
      case 'passed':
        announce(`PDF "${name}": tags, text layer, title, and catalog /Lang verified on inspected pages.`, 'success');
        break;
      case 'needsReview':
        announce(`PDF "${name}": WARNING / needs review (${issues} issues).`, 'warning');
        break;
      case 'failed':
        announce(`PDF "${name}": FAIL (${issues} issues).`, 'warning');
        break;
      case 'saveFailed':
        announce(`PDF "${name}" was audited but the result could not be saved: ${error && error.message}`, 'error');
        break;
      case 'aborted':
        announce(`PDF audit of "${name}" was stopped. No result was saved.`, 'warning');
        break;
      default:
        announce(`PDF audit error for "${name}" (${result && result.errorCode}): ${result && result.error}`, 'error');
    }
  }

  function auditSinglePdf(item) {
    return runJob('pdfs', async (signal) => {
      state.pdfs.currentId = item.id;
      clearNotice();
      announce(`Auditing PDF "${item.filename || item.title}"...`);
      render('pdfs');
      const res = await performPdfAudit(item, { signal });
      announcePdfOutcome(item, res);
      return res.outcome;
    });
  }

  function runBatchPdfAudit() {
    const queue = [...state.pdfs.items];
    if (queue.length === 0) return Promise.resolve(null);
    return runJob('pdfs', async (signal) => {
      const batch = { running: true, completed: 0, total: queue.length, tallies: emptyTallies() };
      state.pdfs.batch = batch;
      clearNotice();
      announce(`Auditing ${queue.length} PDFs in the current list...`);
      render('pdfs');

      let stopped = false;
      for (const item of queue) {
        if (signal.aborted) {
          stopped = true;
          break;
        }
        state.pdfs.currentId = item.id;
        render('pdfs');
        const { outcome } = await performPdfAudit(item, { signal });
        if (outcome === 'aborted') {
          stopped = true;
          break;
        }
        batch.tallies[outcome] += 1;
        batch.completed += 1;
      }

      batch.running = false;
      const t = batch.tallies;
      announce(
        batchSummaryText('PDF audit', batch, stopped),
        stopped || t.error || t.saveFailed || t.failed ? 'warning' : 'success'
      );
      return batch;
    });
  }

  /* ---------------- Images / alt text ---------------- */

  function currentAltValue(item) {
    return state.images.drafts.has(item.id) ? state.images.drafts.get(item.id) : String(item.alt_text || '');
  }

  function isEmptyAlt(item) {
    if (item.alt_status === 'empty' || item.alt_status === 'present') return item.alt_status === 'empty';
    if (typeof item.missing_alt === 'boolean') return item.missing_alt;
    return String(item.alt_text || '').trim() === '';
  }

  function buildImageStatusChildren(img) {
    const edited = state.images.drafts.has(img.id);
    const out = [
      isEmptyAlt(img)
        ? statusBadge(doc, 'empty', 'Empty Media Alt (Check if Decorative)')
        : statusBadge(doc, 'pass', state.images.savedIds.has(img.id) ? 'Alt Saved' : 'Has Alt'),
    ];
    if (edited) {
      out.push(el(doc, 'div', { className: 'akpa-note', textContent: 'Unsaved edit' }));
    }
    return out;
  }

  function patchImageRowInPlace(img) {
    const row = imagesSlot.querySelector(`tr[data-akpa-image-row="${img.id}"]`);
    if (!row) return false;

    const statusCell = row.querySelector('[data-akpa-image-status]');
    if (statusCell) {
      statusCell.replaceChildren(...buildImageStatusChildren(img));
    }

    const saveBtn = row.querySelector(`[data-akpa-focus-id="save-alt-${img.id}"]`);
    if (saveBtn) {
      const isSaving = state.images.savingIds.has(img.id);
      saveBtn.textContent = isSaving ? 'Saving...' : 'Save Alt';
      if (isSaving) {
        saveBtn.setAttribute('aria-disabled', 'true');
        saveBtn.classList.add('disabled');
      } else {
        saveBtn.removeAttribute('aria-disabled');
        saveBtn.classList.remove('disabled');
      }
    }

    const heading = imagesSlot.querySelector('h2[data-akpa-images-heading]');
    if (heading) {
      const emptyAltCount = state.images.items.filter(isEmptyAlt).length;
      heading.textContent = `Media Library Image Alt Text (${emptyAltCount} empty on this page)`;
    }

    return true;
  }

  async function saveImageAlt(item) {
    const submitted = currentAltValue(item);
    const expectedAlt = String(item.alt_text || '');
    const seq = (state.images.saveSeq.get(item.id) || 0) + 1;
    state.images.saveSeq.set(item.id, seq);
    state.images.savingIds.add(item.id);
    clearNotice();
    if (!patchImageRowInPlace(item)) render('images');
    else render('notice');

    try {
      const res = await api.updateMediaAlt({
        attachment_id: item.id,
        alt_text: submitted,
        expected_alt_text: expectedAlt,
      });
      if (state.images.saveSeq.get(item.id) !== seq) {
        return; // A newer save superseded this response.
      }
      item.alt_text = res.alt_text;
      item.missing_alt = res.alt_text.trim() === '';
      item.alt_status = item.missing_alt ? 'empty' : 'present';
      // Only drop the draft if the user has not typed anything new while saving.
      if (state.images.drafts.get(item.id) === submitted) {
        state.images.drafts.delete(item.id);
      }
      state.images.savedIds.add(item.id);
      announce(`Saved Media Library alt text for "${item.filename || item.title}".`, 'success');
    } catch (err) {
      if (state.images.saveSeq.get(item.id) === seq) {
        if (err && err.status === 409) {
          const currentAlt =
            (err.data && err.data.data && err.data.data.current_alt_text) ??
            (err.data && err.data.current_alt_text);
          if (typeof currentAlt === 'string') {
            item.alt_text = currentAlt;
            item.missing_alt = currentAlt.trim() === '';
            item.alt_status = item.missing_alt ? 'empty' : 'present';
          }
          announce(
            `Alt text for "${item.filename || item.title}" was updated elsewhere (${err.message}). Your draft was kept; click Save Alt again to overwrite.`,
            'warning'
          );
        } else {
          announce(`Failed to save alt text for "${item.filename || item.title}": ${err.message}`, 'error');
        }
      }
    } finally {
      if (state.images.saveSeq.get(item.id) === seq) {
        state.images.savingIds.delete(item.id);
      }
      const hiddenByFilter = state.images.missingOnly && !isEmptyAlt(item);
      if (hiddenByFilter || !patchImageRowInPlace(item)) {
        render('images');
      } else {
        render('notice');
      }
    }
  }

  /* ---------------- Export & settings ---------------- */

  async function handleExportCsv(scope) {
    clearNotice();
    announce(`Generating ${scope} CSV export...`);
    render('notice');
    try {
      const res = await api.exportCsv(scope);
      triggerCsv(res.filename, res.csv);
      if (res.truncated) {
        announce(
          `Exported ${res.filename}, but the export was truncated: ${res.exported_count ?? '?'} of ${res.total_count ?? '?'} rows were included.`,
          'warning'
        );
      } else {
        announce(`Exported ${res.filename}.`, 'success');
      }
    } catch (err) {
      announce(`CSV export failed: ${err.message}`, 'error');
    } finally {
      render('notice');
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
      announce('No settings changes to save.', 'warning');
      render('notice');
      return;
    }

    state.settings.saving = true;
    clearNotice();
    render('settings');
    try {
      const updated = await api.saveSettings({ ...patch, expected });
      for (const key of SETTINGS_KEYS) {
        state.settings[key] = updated[key];
        state.settings.saved[key] = updated[key];
      }
      announce('Quick Fix settings saved.', 'success');
    } catch (err) {
      if (err && err.status === 409) {
        const latest =
          (err.data && err.data.data && err.data.data.current_settings) ||
          (err.data && err.data.current_settings);
        if (latest && typeof latest === 'object') {
          for (const key of SETTINGS_KEYS) {
            if (key in latest) {
              const val = toBool(latest[key]);
              state.settings[key] = val;
              state.settings.saved[key] = val;
            }
          }
        }
        announce(`Settings conflict: ${err.message}`, 'warning');
      } else {
        announce(`Failed to save settings: ${err.message}`, 'error');
      }
    } finally {
      state.settings.saving = false;
      render('settings');
    }
  }

  /* ---------------- Tabs ---------------- */

  function switchTab(tabKey, { moveFocus = false } = {}) {
    state.activeTab = tabKey;
    clearNotice();
    render('tabs');

    if (moveFocus) {
      const targetBtn = view.querySelector(`#akpa-tab-${tabKey}`);
      if (targetBtn) targetBtn.focus();
    }

    if (tabKey === 'pages' && !state.pages.loaded && !state.pages.loading) {
      loadPages(1);
    } else if (tabKey === 'media') {
      if (!state.pdfs.loaded && !state.pdfs.loading) loadPdfs(1);
      if (!state.images.loaded && !state.images.loading) loadImages(1);
    } else if (tabKey === 'settings' && !state.settings.loaded && !state.settings.loading) {
      loadSettings();
    }
  }

  function renderTabs() {
    const tabDefs = [
      { key: 'pages', label: 'Pages & Posts Audit' },
      { key: 'media', label: 'Media & PDF Audit' },
      { key: 'settings', label: 'Quick Fixes & Settings' },
    ];

    const onKeyDown = (event) => {
      const keys = tabDefs.map((t) => t.key);
      const currentIdx = keys.indexOf(state.activeTab);
      let nextIdx = null;
      if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % keys.length;
      else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + keys.length) % keys.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = keys.length - 1;
      if (nextIdx !== null) {
        event.preventDefault();
        switchTab(keys[nextIdx], { moveFocus: true });
      }
    };

    return el(
      doc,
      'div',
      {
        className: 'akpa-tabs',
        role: 'tablist',
        'aria-label': 'A11yKite audit sections',
        onKeydown: onKeyDown,
      },
      tabDefs.map((tab) => {
        const isActive = state.activeTab === tab.key;
        return el(doc, 'button', {
          type: 'button',
          id: `akpa-tab-${tab.key}`,
          className: 'akpa-tab',
          role: 'tab',
          'data-akpa-focus-id': `tab-${tab.key}`,
          'aria-selected': isActive ? 'true' : 'false',
          'aria-controls': `akpa-panel-${tab.key}`,
          tabindex: isActive ? '0' : '-1',
          textContent: tab.label,
          onClick: () => switchTab(tab.key),
        });
      })
    );
  }

  /* ---------------- Shared render helpers ---------------- */

  function getDisplay(list, item) {
    const local = list.localResults.get(item.id);
    if (local) {
      return {
        status: local.saveError ? local.status : 'error',
        summary: local.summary || {},
        details: Array.isArray(local.details) ? local.details : [],
        scannedAt: local.scannedAt,
        local,
      };
    }
    const audit = item.last_audit;
    if (audit && audit.status) {
      return {
        status: audit.status,
        summary: audit.summary || {},
        details: Array.isArray(audit.details) ? audit.details : [],
        scannedAt: audit.scanned_at,
        local: null,
      };
    }
    return null;
  }

  function displayBadge(display) {
    if (!display) return statusBadge(doc, 'pending');
    if (display.local && !display.local.saveError) return statusBadge(doc, 'error', 'Scan Error (not saved)');
    if (display.status === 'error') return statusBadge(doc, 'error');
    const s = display.summary;
    if (display.status === 'warning' && s.needs_manual_review && !(Number(s.total_violations) > 0) && !(Number(s.issue_count) > 0)) {
      return statusBadge(doc, 'needs-review');
    }
    return statusBadge(doc, display.status);
  }

  function renderToolbar(buttons, rightButtons) {
    return el(doc, 'div', { className: 'akpa-toolbar' }, [
      el(doc, 'div', { className: 'akpa-toolbar-actions' }, buttons),
      el(doc, 'div', { className: 'akpa-toolbar-actions' }, rightButtons),
    ]);
  }

  function renderBatchStatus(list, label) {
    const batch = list.batch;
    if (!batch) return null;
    const t = batch.tallies;
    const children = [];
    if (batch.running) {
      children.push(
        el(doc, 'p', { textContent: `${label}: ${batch.completed} of ${batch.total} completed.` }),
        el(doc, 'progress', {
          max: Math.max(1, batch.total),
          value: batch.completed,
          'aria-label': `${label} progress`,
        })
      );
    }
    children.push(
      el(doc, 'p', {
        className: 'akpa-batch-tallies',
        textContent: `Passed: ${t.passed} · Needs review/warnings: ${t.needsReview} · Violations found: ${t.failed} · Scan errors: ${t.error} · Save failures: ${t.saveFailed}`,
      })
    );
    return el(doc, 'div', { className: 'akpa-progress-wrap' }, children);
  }

  function renderPagination(list, keyPrefix, onPage, disabled) {
    if (list.totalPages <= 1) return null;
    return el(doc, 'div', { className: 'akpa-pagination' }, [
      actionButton(doc, {
        focusId: `prev-${keyPrefix}`,
        label: 'Previous',
        disabled: disabled || list.page <= 1,
        onClick: () => onPage(list.page - 1),
      }),
      el(doc, 'span', { textContent: `Page ${list.page} of ${list.totalPages}` }),
      actionButton(doc, {
        focusId: `next-${keyPrefix}`,
        label: 'Next',
        disabled: disabled || list.page >= list.totalPages,
        onClick: () => onPage(list.page + 1),
      }),
    ]);
  }

  function renderIssueList(details, kind) {
    const safeDetails = (Array.isArray(details) ? details : []).filter(
      (entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    );
    return el(
      doc,
      'div',
      {},
      safeDetails.map((issue) => {
        const severity = kind === 'pdf' ? issue.severity : issue.impact;
        let badgeStatus = severity === 'critical' || severity === 'serious' ? 'fail' : 'warning';
        let badgeLabel = String(severity || 'issue').toUpperCase();
        if (issue.type === 'needs-review') {
          badgeStatus = 'needs-review';
          badgeLabel = 'NEEDS REVIEW';
        } else if (issue.type === 'error') {
          badgeStatus = 'error';
          badgeLabel = 'ERROR';
        }
        const rawSelectors = Array.isArray(issue.selectors)
          ? issue.selectors
          : issue.nodes && Array.isArray(issue.nodes) && issue.nodes[0] && issue.nodes[0].target
            ? [issue.nodes[0].target]
            : [];
        const selector = rawSelectors.find((s) => s !== null && s !== undefined && String(s).trim() !== '') || '';
        const criteria = Array.isArray(issue.wcagCriteria)
          ? issue.wcagCriteria.map((c) => (c == null ? '' : String(c).trim())).filter(Boolean)
          : [];
        const nodeCount = Number(
          issue.nodeCount ?? issue.nodesCount ?? (Array.isArray(issue.nodes) ? issue.nodes.length : 0)
        ) || 0;
        const issueTitle = kind === 'pdf' ? issue.title || issue.code || 'Issue' : issue.help || issue.id || 'Issue';
        const tip = issue.remediationTip || issue.remediation;
        return el(doc, 'div', { className: 'akpa-violation-item' }, [
          el(doc, 'div', {}, [
            statusBadge(doc, badgeStatus, badgeLabel),
            ' ',
            el(doc, 'strong', { textContent: String(issueTitle) }),
            criteria.length ? ` (WCAG ${criteria.join(', ')})` : '',
            kind === 'page' && issue.type !== 'error' ? ` — ${nodeCount} element(s)` : '',
          ]),
          issue.description ? el(doc, 'p', { textContent: String(issue.description) }) : null,
          tip
            ? el(doc, 'p', {}, [
                el(doc, 'strong', { textContent: 'How to fix: ' }),
                String(tip),
              ])
            : null,
          selector
            ? el(doc, 'p', {}, [
                el(doc, 'strong', { textContent: 'Sample selector: ' }),
                el(doc, 'code', { className: 'akpa-code', textContent: String(selector) }),
              ])
            : null,
        ]);
      })
    );
  }

  /* ---------------- Pages panel ---------------- */

  function renderPageDetailsRow(display) {
    const s = display.summary;
    const omitted = Number(s.details_omitted || 0);
    const head = display.local && !display.local.saveError
      ? `Scan error ${display.local.errorCode}${display.local.finalUrl ? ` — loaded URL: ${display.local.finalUrl}` : ''}`
      : `Critical: ${s.critical ?? 0} | Serious: ${s.serious ?? 0} | Moderate: ${s.moderate ?? 0} | Minor: ${s.minor ?? 0} | Needs manual review: ${s.incomplete ?? 0} | Passing rules: ${s.passes ?? 0}${s.axe_version ? ` | axe-core ${s.axe_version}` : ''}`;
    return el(doc, 'tr', { className: 'akpa-details-row' }, [
      el(doc, 'td', { colspan: '5' }, [
        el(doc, 'div', { className: 'akpa-details-panel' }, [
          el(doc, 'p', {}, [el(doc, 'strong', { textContent: 'Audit summary: ' }), head]),
          omitted > 0
            ? el(doc, 'p', {
                className: 'akpa-note',
                textContent: `${omitted} additional lower-priority issue detail(s) were omitted to stay within the 64 KB storage limit.`,
              })
            : null,
          display.local && display.local.saveError
            ? el(doc, 'p', { className: 'akpa-note', textContent: `Not saved: ${display.local.saveError}` })
            : null,
          display.details.length === 0
            ? el(doc, 'p', {
                textContent:
                  'No automated WCAG 2.0/2.1/2.2 A/AA rule violations detected in the logged-in 1280px view (child iframes excluded).',
              })
            : renderIssueList(display.details, 'page'),
        ]),
      ]),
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
      if (st === 'pass') passCount += 1;
      else if (st === 'warning') warnCount += 1;
      else if (st === 'fail' || st === 'error') failCount += 1;
    }

    const bodyRows = [];
    for (const item of items) {
      const display = getDisplay(list, item);
      const isScanning = list.currentId === item.id;
      const isExpanded = list.expandedIds.has(item.id);

      let summaryText = 'Not audited yet';
      if (display && display.local && !display.local.saveError) {
        summaryText = `${display.local.errorCode}: ${display.local.error}`;
      } else if (display) {
        const s = display.summary;
        summaryText = `${s.total_violations ?? s.total ?? 0} violations (C:${s.critical ?? 0} / S:${s.serious ?? 0} / M:${s.moderate ?? 0} / m:${s.minor ?? 0})${Number(s.incomplete) > 0 ? `, ${s.incomplete} need manual review` : ''}`;
        if (display.local && display.local.saveError) summaryText += ' — NOT SAVED';
      }

      const actions = [
        actionButton(doc, {
          focusId: `scan-page-${item.id}`,
          label: isScanning ? 'Scanning...' : 'Scan Now',
          primary: true,
          disabled: busy,
          onClick: () => scanSinglePage(item, { usePopup: false }),
        }),
      ];
      if (display && display.local && display.local.canUsePopupFallback) {
        actions.push(
          ' ',
          actionButton(doc, {
            focusId: `popup-page-${item.id}`,
            label: 'Scan in New Tab',
            disabled: busy,
            onClick: () => scanSinglePage(item, { usePopup: true }),
          })
        );
      }
      if (display) {
        actions.push(
          ' ',
          actionButton(doc, {
            focusId: `details-page-${item.id}`,
            label: isExpanded ? 'Hide Details' : 'View Details',
            attrs: { 'aria-expanded': isExpanded ? 'true' : 'false' },
            onClick: () => {
              if (isExpanded) list.expandedIds.delete(item.id);
              else list.expandedIds.add(item.id);
              render('pages');
            },
          })
        );
      }

      bodyRows.push(
        el(doc, 'tr', {}, [
          el(doc, 'td', {}, [
            el(doc, 'strong', { textContent: item.title || `(ID ${item.id})` }),
            el(doc, 'div', {}, [
              el(doc, 'span', { textContent: `${item.post_type || 'page'} — ` }),
              el(doc, 'a', {
                href: item.url,
                target: '_blank',
                rel: 'noopener noreferrer',
                'data-akpa-focus-id': `link-page-${item.id}`,
                textContent: item.url,
              }),
            ]),
          ]),
          el(doc, 'td', {}, [displayBadge(display)]),
          el(doc, 'td', { textContent: summaryText }),
          el(doc, 'td', { textContent: formatTimestamp(display && display.scannedAt) }),
          el(doc, 'td', {}, actions),
        ])
      );
      if (display && isExpanded) bodyRows.push(renderPageDetailsRow(display));
    }

    const statCard = (label, value) =>
      el(doc, 'div', { className: 'akpa-stat-card' }, [
        el(doc, 'span', { className: 'akpa-stat-label', textContent: label }),
        el(doc, 'span', { className: 'akpa-stat-value', textContent: value }),
      ]);

    return el(
      doc,
      'section',
      {
        id: 'akpa-panel-pages',
        className: 'akpa-tabpanel',
        role: 'tabpanel',
        'aria-labelledby': 'akpa-tab-pages',
        'aria-busy': busy ? 'true' : 'false',
        tabindex: '0',
        hidden: state.activeTab !== 'pages',
      },
      [
        el(doc, 'div', { className: 'akpa-summary-grid' }, [
          statCard('Published items', list.total),
          statCard('Audited (this list)', auditedCount),
          statCard('Passing', passCount),
          statCard('Warnings / Fail', `${warnCount} / ${failCount}`),
        ]),
        renderToolbar(
          [
            actionButton(doc, {
              focusId: 'batch-pages',
              label:
                list.batch && list.batch.running
                  ? `Scanning ${list.batch.completed}/${list.batch.total}...`
                  : `Scan Current List (${items.length} items)`,
              primary: true,
              disabled: busy || list.loading || items.length === 0,
              onClick: runBatchPageScan,
            }),
            busy
              ? actionButton(doc, { focusId: 'stop-pages', label: 'Stop', onClick: () => stopTab('pages') })
              : null,
            actionButton(doc, {
              focusId: 'refresh-pages',
              label: 'Refresh',
              disabled: busy || list.loading,
              onClick: () => loadPages(list.page),
            }),
          ],
          [
            actionButton(doc, {
              focusId: 'export-pages',
              label: 'Export Pages CSV',
              onClick: () => handleExportCsv('pages'),
            }),
          ]
        ),
        renderBatchStatus(list, 'Page scan'),
        list.loading && !list.loaded
          ? el(doc, 'p', { textContent: 'Loading published pages and posts...' })
          : items.length === 0
            ? el(doc, 'p', { textContent: 'No published pages or posts found.' })
            : el(doc, 'div', { className: 'akpa-table-wrap' }, [
                el(doc, 'table', { className: 'akpa-table' }, [
                  el(doc, 'thead', {}, [
                    el(doc, 'tr', {}, [
                      el(doc, 'th', { scope: 'col', textContent: 'Page / Post' }),
                      el(doc, 'th', { scope: 'col', textContent: 'Status' }),
                      el(doc, 'th', { scope: 'col', textContent: 'WCAG Summary' }),
                      el(doc, 'th', { scope: 'col', textContent: 'Last Scanned' }),
                      el(doc, 'th', { scope: 'col', textContent: 'Actions' }),
                    ]),
                  ]),
                  el(doc, 'tbody', {}, bodyRows),
                ]),
              ]),
        renderPagination(list, 'pages', loadPages, busy || list.loading),
      ]
    );
  }

  /* ---------------- Media panel ---------------- */

  function renderPdfDetailsRow(display) {
    const s = display.summary;
    const attempted = s.pages_attempted ?? s.pages_inspected ?? '—';
    const omitted = Number(s.details_omitted || 0);
    const head = display.local && !display.local.saveError
      ? `Audit error ${display.local.errorCode}`
      : `Pages inspected: ${s.pages_inspected ?? '—'} of ${s.page_count ?? s.num_pages ?? '—'} (attempted ${attempted}${Number(s.pages_failed) > 0 ? `, failed ${s.pages_failed}` : ''})${s.partial_scan ? ' (partial scan)' : ''} | Tagged: ${triStateLabel(s.tagged_status ?? s.is_tagged)} | Text layer: ${triStateLabel(s.text_layer_status ?? s.has_text_layer)} | Catalog /Lang: ${s.catalog_lang || s.lang || triStateLabel(s.catalog_lang_status)} | XMP dc:language: ${s.xmp_lang || triStateLabel(s.xmp_lang_status)} | Title: ${s.title || triStateLabel(s.title_status)}`;
    return el(doc, 'tr', { className: 'akpa-details-row' }, [
      el(doc, 'td', { colspan: '5' }, [
        el(doc, 'div', { className: 'akpa-details-panel' }, [
          el(doc, 'p', {}, [el(doc, 'strong', { textContent: 'PDF signals: ' }), head]),
          omitted > 0
            ? el(doc, 'p', {
                className: 'akpa-note',
                textContent: `${omitted} additional issue detail(s) were omitted to stay within the 64 KB storage limit.`,
              })
            : null,
          display.local && display.local.saveError
            ? el(doc, 'p', { className: 'akpa-note', textContent: `Not saved: ${display.local.saveError}` })
            : null,
          display.details.length === 0
            ? el(doc, 'p', {
                textContent: 'Structure tags, selectable text, document title, and catalog language were found on the inspected pages.',
              })
            : renderIssueList(display.details, 'pdf'),
        ]),
      ]),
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

      let checksText = 'Not audited yet';
      if (display && display.local && !display.local.saveError) {
        checksText = `${display.local.errorCode}: ${display.local.error}`;
      } else if (display) {
        const s = display.summary;
        checksText = `Tagged: ${triStateLabel(s.tagged_status ?? s.is_tagged)} | Text: ${triStateLabel(s.text_layer_status ?? s.has_text_layer)} | Lang: ${triStateLabel(s.catalog_lang_status ?? s.has_lang)}${s.partial_scan ? ' | Partial scan' : ''}`;
        if (display.local && display.local.saveError) checksText += ' — NOT SAVED';
      }

      const actions = [
        actionButton(doc, {
          focusId: `audit-pdf-${item.id}`,
          label: isScanning ? 'Auditing...' : 'Audit PDF',
          primary: true,
          disabled: busy,
          onClick: () => auditSinglePdf(item),
        }),
      ];
      if (display) {
        actions.push(
          ' ',
          actionButton(doc, {
            focusId: `details-pdf-${item.id}`,
            label: isExpanded ? 'Hide Issues' : 'View Issues',
            attrs: { 'aria-expanded': isExpanded ? 'true' : 'false' },
            onClick: () => {
              if (isExpanded) list.expandedIds.delete(item.id);
              else list.expandedIds.add(item.id);
              render('pdfs');
            },
          })
        );
      }

      pdfRows.push(
        el(doc, 'tr', {}, [
          el(doc, 'td', {}, [
            el(doc, 'strong', { textContent: item.title || item.filename }),
            el(doc, 'div', {}, [
              el(doc, 'a', {
                href: item.url,
                target: '_blank',
                rel: 'noopener noreferrer',
                'data-akpa-focus-id': `link-pdf-${item.id}`,
                textContent: item.filename || item.url,
              }),
              ` (${formatBytes(item.filesize)})`,
            ]),
          ]),
          el(doc, 'td', {}, [displayBadge(display)]),
          el(doc, 'td', { textContent: checksText }),
          el(doc, 'td', { textContent: formatTimestamp(display && display.scannedAt) }),
          el(doc, 'td', {}, actions),
        ])
      );
      if (display && isExpanded) pdfRows.push(renderPdfDetailsRow(display));
    }

    return el(doc, 'div', { className: 'akpa-pdfs-section' }, [
      el(doc, 'h2', { textContent: 'Media Library PDF Structure & Tag Audit' }),
      renderToolbar(
        [
          actionButton(doc, {
            focusId: 'batch-media',
            label:
              list.batch && list.batch.running
                ? `Auditing ${list.batch.completed}/${list.batch.total}...`
                : `Audit Current List (${pdfItems.length} items)`,
            primary: true,
            disabled: busy || list.loading || pdfItems.length === 0,
            onClick: runBatchPdfAudit,
          }),
          busy ? actionButton(doc, { focusId: 'stop-media', label: 'Stop', onClick: () => stopTab('media') }) : null,
          actionButton(doc, {
            focusId: 'refresh-pdfs',
            label: 'Refresh PDFs',
            disabled: busy || list.loading,
            onClick: () => loadPdfs(list.page),
          }),
        ],
        [
          actionButton(doc, {
            focusId: 'export-pdfs',
            label: 'Export PDFs CSV',
            onClick: () => handleExportCsv('pdfs'),
          }),
        ]
      ),
      renderBatchStatus(list, 'PDF audit'),
      list.loading && !list.loaded
        ? el(doc, 'p', { textContent: 'Loading Media Library PDFs...' })
        : pdfItems.length === 0
          ? el(doc, 'p', { textContent: 'No PDF attachments found in the Media Library.' })
          : el(doc, 'div', { className: 'akpa-table-wrap' }, [
              el(doc, 'table', { className: 'akpa-table' }, [
                el(doc, 'thead', {}, [
                  el(doc, 'tr', {}, [
                    el(doc, 'th', { scope: 'col', textContent: 'PDF File' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Status' }),
                    el(doc, 'th', { scope: 'col', textContent: 'PDF Checks' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Last Audited' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Actions' }),
                  ]),
                ]),
                el(doc, 'tbody', {}, pdfRows),
              ]),
            ]),
      renderPagination(list, 'pdfs', loadPdfs, busy || list.loading),
    ]);
  }

  function renderImagesSection() {
    const images = state.images;
    const emptyAltCount = images.items.filter(isEmptyAlt).length;
    const visibleImages = images.missingOnly ? images.items.filter(isEmptyAlt) : images.items;

    const imageRows = visibleImages.map((img) => {
      const inputId = `akpa-alt-input-${img.id}`;
      const isSaving = images.savingIds.has(img.id);
      return el(doc, 'tr', { 'data-akpa-image-row': String(img.id) }, [
        el(doc, 'td', {}, [
          img.url ? el(doc, 'img', { src: img.url, alt: '', className: 'akpa-thumb', loading: 'lazy' }) : null,
        ]),
        el(doc, 'td', {}, [
          el(doc, 'strong', { textContent: img.title || img.filename }),
          el(doc, 'div', { textContent: img.filename || '' }),
        ]),
        el(doc, 'td', { 'data-akpa-image-status': '1' }, buildImageStatusChildren(img)),
        el(doc, 'td', {}, [
          el(doc, 'div', { className: 'akpa-alt-editor' }, [
            el(doc, 'label', {
              for: inputId,
              className: 'akpa-sr-only',
              textContent: `Alt text for ${img.filename || img.title || img.id}`,
            }),
            el(doc, 'input', {
              id: inputId,
              type: 'text',
              className: 'akpa-alt-input',
              'data-akpa-focus-id': `alt-input-${img.id}`,
              value: currentAltValue(img),
              placeholder: 'Describe the image, or leave empty if decorative',
              onInput: (e) => {
                images.drafts.set(img.id, e.target.value);
              },
            }),
            actionButton(doc, {
              focusId: `save-alt-${img.id}`,
              label: isSaving ? 'Saving...' : 'Save Alt',
              primary: true,
              disabled: isSaving,
              onClick: () => saveImageAlt(img),
            }),
          ]),
        ]),
      ]);
    });

    return el(doc, 'div', { className: 'akpa-images-section' }, [
      el(doc, 'h2', {
        'data-akpa-images-heading': '1',
        textContent: `Media Library Image Alt Text (${emptyAltCount} empty on this page)`,
      }),
      el(doc, 'p', {
        className: 'akpa-note',
        textContent:
          'Empty alt text is correct for purely decorative images. Alt text saved here updates the Media Library attachment only; alt attributes already embedded in existing posts and blocks are not changed automatically.',
      }),
      renderToolbar(
        [
          el(doc, 'label', {}, [
            el(doc, 'input', {
              type: 'checkbox',
              'data-akpa-focus-id': 'missing-only',
              checked: images.missingOnly,
              onChange: (e) => {
                images.missingOnly = Boolean(e.target.checked);
                render('images');
              },
            }),
            ' Show empty alt text only',
          ]),
          actionButton(doc, {
            focusId: 'refresh-images',
            label: 'Refresh Images',
            disabled: images.loading,
            onClick: () => loadImages(images.page),
          }),
        ],
        [
          actionButton(doc, {
            focusId: 'export-images',
            label: 'Export Images CSV',
            onClick: () => handleExportCsv('images'),
          }),
        ]
      ),
      images.loading && !images.loaded
        ? el(doc, 'p', { textContent: 'Loading Media Library images...' })
        : visibleImages.length === 0
          ? el(doc, 'p', {
              textContent: images.missingOnly
                ? 'No images with empty alt text on this page.'
                : 'No image attachments found in the Media Library.',
            })
          : el(doc, 'div', { className: 'akpa-table-wrap' }, [
              el(doc, 'table', { className: 'akpa-table' }, [
                el(doc, 'thead', {}, [
                  el(doc, 'tr', {}, [
                    el(doc, 'th', { scope: 'col', textContent: 'Preview' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Image' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Alt Status' }),
                    el(doc, 'th', { scope: 'col', textContent: 'Edit Alt Text' }),
                  ]),
                ]),
                el(doc, 'tbody', {}, imageRows),
              ]),
            ]),
      renderPagination(images, 'images', loadImages, images.loading),
    ]);
  }

  /* ---------------- Settings panel ---------------- */

  function renderSettingsPanel() {
    const settings = state.settings;
    const toggles = [
      {
        key: 'skip_link',
        title: 'Add accessible Skip to Content link',
        desc: 'Outputs a keyboard-focusable "Skip to main content" link at the top of public pages so keyboard and screen-reader users can bypass navigation menus.',
      },
      {
        key: 'focus_outline',
        title: 'Enforce visible keyboard focus outlines',
        desc: 'Adds a high-contrast :focus-visible outline to links, buttons, and inputs so keyboard navigation stays visible across themes.',
      },
      {
        key: 'new_tab_warning',
        title: 'Announce links that open in a new tab',
        desc: 'Adds screen-reader-only "(opens in a new tab)" context to links using target="_blank" without changing the visual layout.',
      },
    ];
    const formDisabled = !settings.loaded || settings.loading;

    let body;
    if (settings.loading && !settings.loaded) {
      body = el(doc, 'p', { textContent: 'Loading settings...' });
    } else {
      body = el(doc, 'form', { onSubmit: handleSaveSettings }, [
        !settings.loaded && settings.loadError
          ? el(doc, 'div', { className: 'akpa-notice akpa-notice--error' }, [
              el(doc, 'p', {
                textContent: `Settings could not be loaded (${settings.loadError}). Saving is disabled to avoid overwriting your current settings.`,
              }),
              actionButton(doc, { focusId: 'retry-settings', label: 'Retry Load Settings', onClick: () => loadSettings() }),
            ])
          : null,
        el(
          doc,
          'div',
          { className: 'akpa-settings-list' },
          toggles.map((item) => {
            const id = `akpa-setting-${item.key.replace(/_/g, '-')}`;
            return el(doc, 'label', { className: 'akpa-setting-card', for: id }, [
              el(doc, 'input', {
                id,
                type: 'checkbox',
                'data-akpa-focus-id': `setting-${item.key}`,
                checked: settings[item.key],
                disabled: formDisabled || settings.saving,
                onChange: (e) => {
                  settings[item.key] = Boolean(e.target.checked);
                },
              }),
              el(doc, 'div', {}, [
                el(doc, 'span', { className: 'akpa-setting-title', textContent: item.title }),
                el(doc, 'p', { className: 'akpa-setting-desc', textContent: item.desc }),
              ]),
            ]);
          })
        ),
        el(doc, 'p', {}, [
          actionButton(doc, {
            focusId: 'save-settings',
            type: 'submit',
            label: settings.saving ? 'Saving...' : 'Save Settings',
            primary: true,
            disabled: formDisabled || settings.saving,
          }),
        ]),
      ]);
    }

    return el(
      doc,
      'section',
      {
        id: 'akpa-panel-settings',
        className: 'akpa-tabpanel',
        role: 'tabpanel',
        'aria-labelledby': 'akpa-tab-settings',
        tabindex: '0',
        hidden: state.activeTab !== 'settings',
      },
      [
        el(doc, 'h2', { textContent: 'Quick Fixes & Frontend Accessibility Helpers' }),
        el(doc, 'p', {
          textContent:
            'All quick fixes are opt-in (disabled by default), add lightweight markup without overlay widgets, and are suppressed on WooCommerce classic and block cart/checkout screens.',
        }),
        body,
      ]
    );
  }

  /* ---------------- Render (slot-scoped) ---------------- */

  function syncPanelVisibility() {
    if (pagesSlot.firstElementChild) pagesSlot.firstElementChild.hidden = state.activeTab !== 'pages';
    mediaPanel.hidden = state.activeTab !== 'media';
    mediaPanel.setAttribute('aria-busy', state.pdfs.busy ? 'true' : 'false');
    if (settingsSlot.firstElementChild) settingsSlot.firstElementChild.hidden = state.activeTab !== 'settings';
  }

  function renderNoticeSlot() {
    if (!state.notice) {
      noticeSlot.replaceChildren();
      return;
    }
    noticeSlot.replaceChildren(
      el(doc, 'div', { className: `akpa-notice akpa-notice--${state.notice.type}` }, [
        el(doc, 'p', { textContent: state.notice.text }),
      ])
    );
  }

  function render(scope = 'all') {
    if (scope === 'notice') {
      renderNoticeSlot();
      return;
    }

    if (scope === 'tabs') {
      const snap = captureFocus(tabsSlot);
      tabsSlot.replaceChildren(renderTabs());
      renderNoticeSlot();
      syncPanelVisibility();
      restoreFocus(snap, tabsSlot);
      return;
    }

    if (scope === 'pages') {
      const snap = captureFocus(pagesSlot);
      pagesSlot.replaceChildren(renderPagesPanel());
      renderNoticeSlot();
      syncPanelVisibility();
      restoreFocus(snap, pagesSlot);
      return;
    }

    if (scope === 'pdfs') {
      const snap = captureFocus(pdfsSlot);
      pdfsSlot.replaceChildren(renderPdfsSection());
      renderNoticeSlot();
      syncPanelVisibility();
      restoreFocus(snap, pdfsSlot);
      return;
    }

    if (scope === 'images') {
      const snap = captureFocus(imagesSlot);
      imagesSlot.replaceChildren(renderImagesSection());
      renderNoticeSlot();
      restoreFocus(snap, imagesSlot);
      return;
    }

    if (scope === 'settings') {
      const snap = captureFocus(settingsSlot);
      settingsSlot.replaceChildren(renderSettingsPanel());
      renderNoticeSlot();
      syncPanelVisibility();
      restoreFocus(snap, settingsSlot);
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

  render('all');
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
    handleSaveSettings,
  };
}

/**
 * Reads runtime configuration from data-akpa-config (CSP-safe) with window.akpaConfig fallback.
 * @param {HTMLElement} root
 * @param {Window | null | undefined} [win]
 */
export function readAdminConfig(root, win = typeof window !== 'undefined' ? window : null) {
  if (root && typeof root.getAttribute === 'function') {
    const raw = root.getAttribute('data-akpa-config');
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch {
        // fall through to window.akpaConfig
      }
    }
  }
  if (win && win.akpaConfig && typeof win.akpaConfig === 'object') {
    return win.akpaConfig;
  }
  return null;
}

export function bootstrap(doc = typeof document !== 'undefined' ? document : null, win = typeof window !== 'undefined' ? window : null) {
  if (!doc) return;
  const root = doc.getElementById('akpa-app');
  if (!root) return;
  const cfg = readAdminConfig(root, win);
  if (!cfg || !cfg.restUrl) {
    root.replaceChildren(
      el(doc, 'div', { className: 'akpa-notice akpa-notice--error' }, [
        el(doc, 'p', {
          textContent:
            'A11yKite configuration could not be initialized (for example, blocked by Content-Security-Policy or incomplete page HTML). Reload the page or allow the bundled plugin script.',
        }),
      ])
    );
    return;
  }
  mountAdminApp(root, cfg, { doc });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => bootstrap());
  } else {
    bootstrap();
  }
}
