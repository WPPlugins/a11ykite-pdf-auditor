/**
 * A11yKite client-side PDF accessibility auditor.
 *
 * Uses the locally bundled pdfjs-dist (pdf.mjs + pdf.worker.mjs + cmaps/) to inspect PDFs,
 * including compressed PDF 1.5+ object streams (/ObjStm).
 *
 * - Inspects up to 50 pages by default and reports page_count / pages_inspected / partial_scan.
 * - Every check is tri-state: 'yes' | 'no' | 'unverified'. Parser exceptions never turn into
 *   "image-only" or "pass" verdicts; they become 'unverified' (warning) or status 'error'.
 * - Catalog /Lang and XMP dc:language are tracked separately.
 * - Downloads are streamed with a 25 MB cap and an AbortController; pdf.js resources are always
 *   destroyed.
 */

import { createLinkedAbortController, raceWithSignal, throwIfAborted } from './abort-utils.js';

export const DEFAULT_MAX_PAGES = 50;
export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024;
export const DEFAULT_PDF_TIMEOUT_MS = 90000;

export const PDF_ERROR_CODES = Object.freeze({
  PDF_TOO_LARGE: 'PDF_TOO_LARGE',
  PDF_ENCRYPTED: 'PDF_ENCRYPTED',
  PDF_INVALID: 'PDF_INVALID',
  PDF_FETCH_BLOCKED: 'PDF_FETCH_BLOCKED',
  PDF_AUTH_OR_HTML_RESPONSE: 'PDF_AUTH_OR_HTML_RESPONSE',
  HTTP_ERROR: 'HTTP_ERROR',
  PDF_LOAD_ERROR: 'PDF_LOAD_ERROR',
  TIMEOUT: 'TIMEOUT',
  ABORTED: 'ABORTED',
});

const E = PDF_ERROR_CODES;

const ERROR_DETAILS = {
  [E.PDF_TOO_LARGE]: {
    code: 'pdf-too-large',
    title: 'PDF Exceeds 25 MiB Analysis Input Limit',
    remediation:
      'Files above the 25 MiB analysis input limit are not downloaded into the browser. Check this PDF with a desktop PDF accessibility checker or split it into smaller documents.',
  },
  [E.PDF_ENCRYPTED]: {
    code: 'pdf-encrypted',
    title: 'Password-Protected PDF',
    remediation:
      'Publish an unencrypted version, or verify tagging manually with a PDF accessibility checker. Password-protected PDFs are often inaccessible to assistive technology.',
  },
  [E.PDF_INVALID]: {
    code: 'pdf-invalid',
    title: 'Invalid or Corrupted PDF',
    remediation: 'Re-export the document from its source application and upload it again.',
  },
  [E.PDF_FETCH_BLOCKED]: {
    code: 'pdf-fetch-blocked',
    title: 'PDF Blocked by CORS, CSP, or Network',
    remediation:
      'The browser could not fetch the PDF (for example, S3/R2/CDN CORS headers or a Content-Security-Policy connect-src rule blocked access). Allow same-origin/CORS reads for the Media Library URL, then audit again. No error was saved.',
  },
  [E.PDF_AUTH_OR_HTML_RESPONSE]: {
    code: 'pdf-auth-or-html',
    title: 'PDF URL Returned HTML / Login Page',
    remediation:
      'The download returned HTML instead of PDF bytes (such as a login redirect, expired signed URL, or CDN error page). Reload and verify the Media Library URL is valid. No error was saved.',
  },
  [E.HTTP_ERROR]: {
    code: 'pdf-http-error',
    title: 'PDF Could Not Be Downloaded',
    remediation: 'Verify that the Media Library file URL is reachable, then audit again.',
  },
  [E.PDF_LOAD_ERROR]: {
    code: 'pdf-load-error',
    title: 'Unable to Parse PDF',
    remediation: 'Verify that the file is a valid PDF document and audit again.',
  },
  [E.TIMEOUT]: {
    code: 'pdf-timeout',
    title: 'PDF Audit Timed Out',
    remediation: 'Retry the audit; very large or complex PDFs may need a desktop checker.',
  },
  [E.ABORTED]: {
    code: 'pdf-aborted',
    title: 'PDF Audit Stopped',
    remediation: 'The audit was stopped before it finished. No result was saved.',
  },
};

export class PdfAuditError extends Error {
  /**
   * @param {string} code One of PDF_ERROR_CODES.
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'PdfAuditError';
    this.code = code;
  }
}

const makeAbortedError = () => new PdfAuditError(E.ABORTED, 'The PDF audit was stopped before it finished.');

let cachedPdfJs = null;

/**
 * Loads local pdf.mjs and points GlobalWorkerOptions.workerSrc to the local pdf.worker.mjs.
 * @param {string} assetsUrl
 * @param {{ importer?: (specifier: string) => Promise<any>, baseUrl?: string, pdfjsLib?: any }} [options]
 */
export async function loadPdfJs(assetsUrl, options = {}) {
  if (options.pdfjsLib) {
    return options.pdfjsLib;
  }
  if (cachedPdfJs && !options.importer) {
    return cachedPdfJs;
  }
  if (!assetsUrl) {
    throw new PdfAuditError(E.PDF_LOAD_ERROR, 'assetsUrl is required to load local pdf.mjs and pdf.worker.mjs.');
  }

  const fallbackBase =
    options.baseUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  const resolvedDir = new URL(assetsUrl, fallbackBase);
  const pdfModuleUrl = new URL('pdf.mjs', resolvedDir).href;
  const pdfWorkerUrl = new URL('pdf.worker.mjs', resolvedDir).href;

  const importer = options.importer || ((specifier) => import(/* @vite-ignore */ specifier));
  const pdfjs = await importer(pdfModuleUrl);
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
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

/** Resets the cached pdf.js module (unit tests). */
export function resetPdfJsCache() {
  cachedPdfJs = null;
}

/**
 * Walks a pdf.js StructTreeNode tree iteratively and summarizes roles.
 * @param {any} rootNode
 */
export function analyzeStructTree(rootNode) {
  const stats = {
    nodeCount: 0,
    headingCount: 0,
    figureCount: 0,
    tableCount: 0,
    listCount: 0,
  };
  const roles = new Set();

  if (!rootNode || typeof rootNode !== 'object') {
    return { ...stats, roles: [] };
  }

  const stack = [rootNode];
  const MAX_VISITED = 5000;

  while (stack.length > 0 && stats.nodeCount < MAX_VISITED) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;

    if (typeof node.role === 'string' && node.role) {
      stats.nodeCount += 1;
      roles.add(node.role);
      if (/^H[1-6]?$/i.test(node.role)) stats.headingCount += 1;
      else if (node.role === 'Figure') stats.figureCount += 1;
      else if (node.role === 'Table') stats.tableCount += 1;
      else if (node.role === 'L') stats.listCount += 1;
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
  if (!metadataObj) return '';
  try {
    if (typeof metadataObj.get === 'function') {
      const value = metadataObj.get(key);
      if (Array.isArray(value)) {
        return value.map((v) => String(v || '').trim()).filter(Boolean).join(', ');
      }
      return value ? String(value).trim() : '';
    }
    if (typeof metadataObj.getAll === 'function') {
      const raw = (metadataObj.getAll() || {})[key];
      return raw ? String(raw).trim() : '';
    }
  } catch {
    return '';
  }
  return '';
}

function normalizeLanguageValue(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).trim();
  const lower = cleaned.toLowerCase();
  if (!cleaned || lower === 'x-default' || lower === 'x-unknown') return '';
  return cleaned;
}

function hasStructContent(tree) {
  return Boolean(
    tree && (Array.isArray(tree.children) ? tree.children.length > 0 : Boolean(tree.role))
  );
}

async function settle(fn) {
  if (typeof fn !== 'function') return { ok: false, value: null, missing: true };
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, value: null, error };
  }
}

const TRI = ['yes', 'no', 'unverified'];
const tri = (value) => (TRI.includes(value) ? value : 'unverified');

/**
 * Turns extracted tri-state signals into status, summary and issues.
 * @param {{
 *   pageCount: number,
 *   pagesInspected: number,
 *   markInfo?: { Marked?: boolean, Suspects?: boolean } | null,
 *   taggedStatus: 'yes'|'no'|'unverified',
 *   structStats?: { nodeCount: number, headingCount: number },
 *   textLayerStatus: 'yes'|'no'|'unverified',
 *   totalTextChars?: number,
 *   catalogLang?: string,
 *   catalogLangStatus: 'yes'|'no'|'unverified',
 *   xmpLang?: string,
 *   xmpLangStatus: 'yes'|'no'|'unverified',
 *   title?: string,
 *   titleStatus: 'yes'|'no'|'unverified'
 * }} signals
 */
export function evaluatePdfSignals(signals) {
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
  const title = String(signals.title || '').trim();
  const hasMarkedFlag = Boolean(signals.markInfo && signals.markInfo.Marked);
  const hasSuspects = Boolean(signals.markInfo && signals.markInfo.Suspects);

  const details = [];
  const scope = partialScan ? ` (first ${pagesAttempted} of ${pageCount} pages attempted)` : '';

  if (textLayerStatus === 'no') {
    details.push({
      code: 'pdf-image-only',
      severity: 'critical',
      title: 'Scanned / Image-Only PDF (No Selectable Text Layer)',
      description: `No extractable text was found on the inspected pages${scope}. Screen readers cannot read scanned image-only PDFs without OCR.`,
      remediation:
        'Run OCR to add a real text layer, or publish the content as an accessible HTML page alongside a tagged PDF.',
    });
  }

  if (taggedStatus === 'no') {
    details.push({
      code: 'pdf-untagged',
      severity: 'critical',
      title: 'Untagged PDF (Missing Structure Tree)',
      description: hasMarkedFlag
        ? `The PDF sets /MarkInfo Marked=true, but no structure tree was found on the inspected pages${scope}.`
        : `This PDF has no structural tag tree (headings, paragraphs, tables, reading order) on the inspected pages${scope}.`,
      remediation:
        'Export with "Document structure tags for accessibility" enabled (Word/LibreOffice/InDesign) or tag headings, lists, tables, and reading order in a PDF remediation tool.',
    });
  } else if (taggedStatus === 'unverified') {
    details.push({
      code: 'pdf-tags-unverified',
      severity: 'moderate',
      title: 'Structure Tags Could Not Be Verified',
      description:
        structErrors === 0 && partialScan
          ? `No structure tree was found within the first ${pagesAttempted} of ${pageCount} pages, and remaining pages were not inspected. This document cannot be confirmed as tagged or untagged automatically.`
          : 'The structure tree could not be read on one or more pages, so tagging was not confirmed. This is not a pass.',
      remediation: 'Verify tagging manually with a PDF accessibility checker (e.g. PAC or Acrobat).',
    });
  }

  if (textLayerStatus === 'unverified') {
    details.push({
      code: 'pdf-text-unverified',
      severity: 'moderate',
      title: 'Text Layer Could Not Be Verified',
      description:
        textErrors === 0 && partialScan
          ? `No selectable text was found within the first ${pagesAttempted} of ${pageCount} pages, and remaining pages were not inspected. Text may exist on later pages.`
          : 'Text extraction failed on one or more pages, so the PDF was not classified as image-only or text-based.',
      remediation: 'Open the PDF and confirm that text can be selected, or run it through a PDF accessibility checker.',
    });
  }

  if (pagesFailed > 0) {
    details.push({
      code: 'pdf-page-errors',
      severity: 'moderate',
      title: 'Some PDF Pages Could Not Be Inspected',
      description: `${pagesFailed} of ${pagesAttempted} attempted page(s) failed to parse cleanly, so this PDF cannot be marked as passing.`,
      remediation: 'Verify the document manually with a desktop PDF accessibility checker (e.g. PAC or Acrobat).',
    });
  }

  if (catalogLangStatus === 'no') {
    details.push({
      code: 'pdf-missing-lang',
      severity: 'moderate',
      title: 'Missing Document Language (Catalog /Lang)',
      description:
        xmpLangStatus === 'yes'
          ? `The PDF catalog has no /Lang entry. XMP metadata declares dc:language "${xmpLang}", but screen readers use the catalog /Lang value.`
          : 'The PDF catalog does not declare a primary document language (/Lang). Screen readers may read content with the wrong voice/pronunciation.',
      remediation:
        'Set the primary document language (e.g. "en-US") in the source document or in PDF Document Properties > Advanced > Language.',
    });
  } else if (catalogLangStatus === 'unverified') {
    details.push({
      code: 'pdf-lang-unverified',
      severity: 'moderate',
      title: 'Document Language Could Not Be Verified',
      description: 'Document metadata could not be read, so the catalog /Lang entry was not confirmed.',
      remediation: 'Check Document Properties > Advanced > Language in a PDF editor.',
    });
  }

  if (titleStatus === 'no') {
    details.push({
      code: 'pdf-missing-title',
      severity: 'moderate',
      title: 'Missing PDF Document Title Metadata',
      description:
        'Document Title metadata is empty, so assistive technology and browser tabs announce the raw filename instead of a meaningful title.',
      remediation:
        'Add a descriptive Document Title in File Properties and enable "Display Document Title" in viewer preferences.',
    });
  } else if (titleStatus === 'unverified') {
    details.push({
      code: 'pdf-title-unverified',
      severity: 'moderate',
      title: 'Document Title Could Not Be Verified',
      description: 'Document metadata could not be read, so the title was not confirmed.',
      remediation: 'Check File > Properties > Title in a PDF editor.',
    });
  }

  if (hasSuspects) {
    details.push({
      code: 'pdf-suspect-tags',
      severity: 'moderate',
      title: 'Suspect PDF Tags Flagged',
      description:
        'The PDF marks Suspects=true, indicating auto-generated or potentially unreliable tag structure.',
      remediation: 'Verify reading order, headings, and table headers manually using a PDF accessibility checker.',
    });
  }

  if (partialScan) {
    details.push({
      code: 'pdf-partial-scan',
      severity: 'minor',
      title: 'Partial Scan',
      description: `Only the first ${pagesAttempted} of ${pageCount} pages were inspected. Issues on later pages are not covered.`,
      remediation: 'Check the remaining pages with a desktop PDF accessibility checker.',
    });
  }

  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const issue of details) {
    counts[issue.severity] = (counts[issue.severity] || 0) + 1;
  }

  const unverified = [taggedStatus, textLayerStatus, catalogLangStatus, titleStatus].includes('unverified');

  let status = 'pass';
  if (textLayerStatus === 'no' || taggedStatus === 'no') {
    status = 'fail';
  } else if (pagesFailed > 0 || details.length > 0) {
    status = 'warning';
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
      is_tagged: taggedStatus === 'yes',
      has_text: textLayerStatus,
      has_text_layer: textLayerStatus === 'yes',
      is_image_only: textLayerStatus === 'no',
      text_chars_sampled: Number(signals.totalTextChars || 0),
      lang: catalogLang,
      catalog_lang: catalogLang,
      xmp_lang: xmpLang,
      has_lang: catalogLangStatus === 'yes',
      title,
      has_title: titleStatus === 'yes',
      has_marked_flag: hasMarkedFlag,
      struct_nodes: (signals.structStats && signals.structStats.nodeCount) || 0,
      struct_headings: (signals.structStats && signals.structStats.headingCount) || 0,
      needs_manual_review: needsManualReview,
      issue_count: details.length,
      issues_count: details.length,
      critical: counts.critical,
      serious: counts.serious,
      moderate: counts.moderate,
      minor: counts.minor,
    },
    details,
  };
}

async function cancelResponseBody(response) {
  if (response && response.body && typeof response.body.cancel === 'function') {
    try {
      await response.body.cancel();
    } catch {
      // ignore
    }
  }
}

function assertNotHtmlOrAuthPayload(bytes) {
  if (!bytes || bytes.byteLength === 0) return;
  const sampleLen = Math.min(bytes.byteLength, 1024);
  let sample = '';
  for (let i = 0; i < sampleLen; i += 1) {
    sample += String.fromCharCode(bytes[i]);
  }
  if (sample.includes('%PDF-')) return;
  const leading = sample.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (
    leading.startsWith('<!doctype') ||
    leading.startsWith('<html') ||
    leading.startsWith('<head') ||
    leading.startsWith('<body') ||
    leading.startsWith('<form') ||
    /<(?:!doctype\s+html|html\b|head\b|body\b|form\b)/i.test(leading)
  ) {
    throw new PdfAuditError(
      E.PDF_AUTH_OR_HTML_RESPONSE,
      'Downloaded bytes appear to be HTML (e.g. login page or expired signed URL) rather than a PDF. No error was saved.'
    );
  }
}

/**
 * Downloads a PDF with an AbortSignal and a hard byte cap (streamed when possible).
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function fetchPdfBytes(url, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const doFetch = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!doFetch) {
    throw new PdfAuditError(E.PDF_LOAD_ERROR, 'fetch is unavailable to download the PDF.');
  }
  const tooLarge = () =>
    new PdfAuditError(
      E.PDF_TOO_LARGE,
      `The PDF exceeds the ${Math.round(maxBytes / 1048576)} MiB analysis input limit and was not processed.`
    );

  let response;
  try {
    response = await raceWithSignal(
      doFetch(url, { credentials: 'same-origin', signal: options.signal }),
      options.signal,
      makeAbortedError
    );
  } catch (err) {
    if (err instanceof PdfAuditError) throw err;
    if (options.signal && options.signal.aborted) {
      if (options.signal.reason instanceof PdfAuditError) throw options.signal.reason;
      throw makeAbortedError();
    }
    throw new PdfAuditError(
      E.PDF_FETCH_BLOCKED,
      'Could not download the PDF (blocked by CORS, CSP connect-src, or a network error). If media is hosted on S3/R2/CDN, verify CORS headers.'
    );
  }

  if (!response || !response.ok) {
    await cancelResponseBody(response);
    throw new PdfAuditError(E.HTTP_ERROR, `HTTP ${response ? response.status : 0} while downloading the PDF.`);
  }

  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('content-type') || '')
      : '';
  const finalUrl = response.url ? String(response.url) : '';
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
      'The PDF URL returned an HTML/non-PDF response (such as a login redirect or expired signed URL). No error was saved.'
    );
  }

  const lengthHeader =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('content-length')
      : null;
  const declared = lengthHeader !== null && String(lengthHeader).trim() !== '' ? Number(lengthHeader) : NaN;
  const hasDeclaredLength = Number.isFinite(declared) && declared >= 0;
  if (hasDeclaredLength && declared > maxBytes) {
    await cancelResponseBody(response);
    throw tooLarge();
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    let readerCancelled = false;
    const cancelReaderOnce = async () => {
      if (readerCancelled) return;
      readerCancelled = true;
      if (typeof reader.cancel === 'function') {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
    };

    try {
      for (;;) {
        const { done, value } = await raceWithSignal(reader.read(), options.signal, makeAbortedError);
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
      if (typeof reader.releaseLock === 'function') {
        try {
          reader.releaseLock();
        } catch {
          // ignore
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
      'Cannot enforce the 25 MiB input limit safely because streaming download and Content-Length are both unavailable.'
    );
  }

  const buffer = await raceWithSignal(response.arrayBuffer(), options.signal, makeAbortedError);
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
  const name = (err && err.name) || '';
  const message = (err && err.message) || 'Failed to inspect the PDF file.';
  if (name === 'PasswordException' || /password/i.test(message)) {
    return new PdfAuditError(E.PDF_ENCRYPTED, 'This PDF is password-protected and cannot be inspected automatically.');
  }
  if (name === 'InvalidPDFException' || name === 'FormatError') {
    return new PdfAuditError(E.PDF_INVALID, `The file is not a valid PDF (${message}).`);
  }
  if (name === 'AbortError') {
    return makeAbortedError();
  }
  return new PdfAuditError(E.PDF_LOAD_ERROR, message);
}

/**
 * Structured error result (status 'error', all checks 'unverified').
 * @param {PdfAuditError} err
 * @param {string} pdfUrl
 */
export function buildPdfErrorResult(err, pdfUrl) {
  const code = err && ERROR_DETAILS[err.code] ? err.code : E.PDF_LOAD_ERROR;
  const info = ERROR_DETAILS[code];
  const message = (err && err.message) || info.title;
  return {
    status: 'error',
    errorCode: code,
    error: message,
    url: pdfUrl,
    needsManualReview: false,
    scannedAt: new Date().toISOString(),
    summary: {
      page_count: 0,
      num_pages: 0,
      pages_inspected: 0,
      pages_attempted: 0,
      pages_succeeded: 0,
      pages_failed: 0,
      partial_scan: false,
      tagged_status: 'unverified',
      text_layer_status: 'unverified',
      catalog_lang_status: 'unverified',
      xmp_lang_status: 'unverified',
      title_status: 'unverified',
      tagged: 'unverified',
      is_tagged: false,
      has_text: 'unverified',
      has_text_layer: false,
      is_image_only: false,
      lang: '',
      catalog_lang: '',
      xmp_lang: '',
      has_lang: false,
      title: '',
      has_title: false,
      error_code: code,
      issue_count: 1,
      issues_count: 1,
      critical: 0,
      serious: 1,
      moderate: 0,
      minor: 0,
    },
    details: [
      {
        code: info.code,
        severity: 'serious',
        title: info.title,
        description: message,
        remediation: info.remediation,
      },
    ],
  };
}

/**
 * Downloads (or takes provided bytes) and audits a PDF. Never throws.
 * @param {string} pdfUrl
 * @param {{
 *   assetsUrl?: string, cmapsUrl?: string, pdfjsLib?: any, importer?: (s: string) => Promise<any>,
 *   baseUrl?: string, data?: Uint8Array | ArrayBuffer, fetchImpl?: typeof fetch,
 *   maxPages?: number, maxPagesToInspect?: number, maxBytes?: number,
 *   timeoutMs?: number, signal?: AbortSignal
 * }} [options]
 */
export async function auditPdf(pdfUrl, options = {}) {
  const maxPages = Math.max(1, Number(options.maxPages ?? options.maxPagesToInspect ?? DEFAULT_MAX_PAGES));
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PDF_TIMEOUT_MS;

  const linked = createLinkedAbortController({
    timeoutMs,
    signal: options.signal,
    makeTimeoutError: () =>
      new PdfAuditError(E.TIMEOUT, `The PDF audit exceeded ${Math.round(timeoutMs / 1000)} seconds and was cancelled.`),
    makeAbortError: makeAbortedError,
  });
  const signal = linked.signal;

  let loadingTask = null;
  let pdfDoc = null;

  try {
    const pdfjs = await loadPdfJs(options.assetsUrl, {
      pdfjsLib: options.pdfjsLib,
      importer: options.importer,
      baseUrl: options.baseUrl,
    });
    throwIfAborted(signal, makeAbortedError);

    const data = options.data
      ? toUint8Array(options.data)
      : await fetchPdfBytes(pdfUrl, { fetchImpl: options.fetchImpl, maxBytes, signal });
    if (data.byteLength > maxBytes) {
      throw new PdfAuditError(
        E.PDF_TOO_LARGE,
        `The PDF exceeds the ${Math.round(maxBytes / 1048576)} MiB analysis input limit and was not processed.`
      );
    }
    throwIfAborted(signal, makeAbortedError);

    const params = {
      data,
      isEvalSupported: false,
      disableFontFace: true,
      stopAtErrors: true,
      verbosity: 0,
    };
    if (options.cmapsUrl) {
      const base =
        options.baseUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
      let cMapUrl = new URL(options.cmapsUrl, base).href;
      if (!cMapUrl.endsWith('/')) cMapUrl += '/';
      params.cMapUrl = cMapUrl;
      params.cMapPacked = true;
    }

    loadingTask = pdfjs.getDocument(params);
    pdfDoc = await raceWithSignal(loadingTask.promise, signal, makeAbortedError);

    const pageCount = Number(pdfDoc.numPages || 0);
    const pagesToCheck = Math.min(pageCount, maxPages);
    const partialScan = pageCount > pagesToCheck;

    const [markRes, metaRes] = await raceWithSignal(
      Promise.all([
        settle(typeof pdfDoc.getMarkInfo === 'function' ? () => pdfDoc.getMarkInfo() : null),
        settle(typeof pdfDoc.getMetadata === 'function' ? () => pdfDoc.getMetadata() : null),
      ]),
      signal,
      makeAbortedError
    );

    const markInfo = markRes.ok ? markRes.value : null;
    const info = (metaRes.ok && metaRes.value && metaRes.value.info) || {};
    const xmp = (metaRes.ok && metaRes.value && metaRes.value.metadata) || null;

    let title = String(info.Title || '').trim();
    if (!title) title = readMetadataField(xmp, 'dc:title');
    let catalogLang = normalizeLanguageValue(info.Language);
    const xmpLang = normalizeLanguageValue(readMetadataField(xmp, 'dc:language'));

    let structFound = false;
    let structErrors = 0;
    let textErrors = 0;
    let textPagesChecked = 0;
    let pagesSucceeded = 0;
    let pagesFailed = 0;
    let totalTextChars = 0;
    const structStats = { nodeCount: 0, headingCount: 0 };

    for (let pageNum = 1; pageNum <= pagesToCheck; pageNum += 1) {
      throwIfAborted(signal, makeAbortedError);

      let page = null;
      try {
        page = await raceWithSignal(pdfDoc.getPage(pageNum), signal, makeAbortedError);
      } catch (err) {
        if (signal.aborted) throw err;
        structErrors += 1;
        textErrors += 1;
        pagesFailed += 1;
        continue;
      }

      const [structRes, textRes] = await raceWithSignal(
        Promise.all([
          settle(typeof page.getStructTree === 'function' ? () => page.getStructTree() : null),
          settle(typeof page.getTextContent === 'function' ? () => page.getTextContent() : null),
        ]),
        signal,
        makeAbortedError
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
          if (item && typeof item.str === 'string') {
            totalTextChars += item.str.replace(/\s+/g, '').length;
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

      if (typeof page.cleanup === 'function') {
        try {
          page.cleanup();
        } catch {
          // ignore
        }
      }
    }

    let taggedStatus;
    if (structFound) taggedStatus = 'yes';
    else if (structErrors > 0 || pagesToCheck === 0 || partialScan) taggedStatus = 'unverified';
    else taggedStatus = 'no';

    let textLayerStatus;
    if (totalTextChars > 0) textLayerStatus = 'yes';
    else if (textErrors > 0 || pagesToCheck === 0 || partialScan) textLayerStatus = 'unverified';
    else textLayerStatus = 'no';

    let catalogLangStatus;
    if (catalogLang) catalogLangStatus = 'yes';
    else if (metaRes.ok || textPagesChecked > 0) catalogLangStatus = 'no';
    else catalogLangStatus = 'unverified';

    const xmpLangStatus = xmpLang ? 'yes' : metaRes.ok ? 'no' : 'unverified';
    const titleStatus = title ? 'yes' : metaRes.ok ? 'no' : 'unverified';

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
      titleStatus,
    });

    return {
      ...evaluation,
      url: pdfUrl,
      scannedAt: new Date().toISOString(),
    };
  } catch (err) {
    return buildPdfErrorResult(classifyError(err, signal), pdfUrl);
  } finally {
    linked.cleanup();
    if (pdfDoc && typeof pdfDoc.destroy === 'function') {
      try {
        await pdfDoc.destroy();
      } catch {
        // ignore cleanup error
      }
    }
    if (loadingTask && typeof loadingTask.destroy === 'function' && !loadingTask.destroyed) {
      try {
        await loadingTask.destroy();
      } catch {
        // ignore cleanup error
      }
    }
  }
}
