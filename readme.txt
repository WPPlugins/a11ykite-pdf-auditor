=== A11yKite — Media & PDF Accessibility Auditor ===
Contributors: joohaimac
Tags: accessibility, wcag, pdf, ada, audit
Requires at least: 6.4
Tested up to: 7.1
Stable tag: 1.0.1
Requires PHP: 8.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Run logged-in WCAG 2.2 AA page scans, check Media Library PDF tags and text layers, and edit image alt text locally.

== Description ==

**A11yKite — Media & PDF Accessibility Auditor** helps WordPress site owners, web agencies, and content teams find actionable accessibility barriers across published pages, posts, uploaded Media Library PDFs, and Media Library images — without accessibility overlay widgets, external SaaS accounts, or telemetry tracking.

Many accessibility plugins only check HTML or display a generic warning when a page links to a PDF. A11yKite bundles browser-executed auditing libraries for both **WCAG 2.2 A/AA HTML checks** and **PDF internal structure auditing**.

= Key Features =

* **Page & Post WCAG 2.2 AA Auditing (Local axe-core)**: Run automated WCAG 2.0, 2.1, and 2.2 Level A & AA checks on published pages and posts directly from WordPress Admin (logged-in 1280px desktop viewport, excluding embedded child iframes), with severity breakdowns (critical, serious, moderate, minor), manual-review items (`incomplete`), and remediation guidance.
* **Header-Block Retry Option**: When an embedded preview frame is blocked by `X-Frame-Options: DENY` or restrictive `Content-Security-Policy: frame-ancestors` headers, A11yKite provides a manual button to retry the same-origin scan in a separate browser tab.
* **Media Library PDF Structure & Tag Auditor (Local PDF.js)**: Inspect uploaded PDF documents — including compressed PDF 1.5+ object streams (`/ObjStm`) and CMap-encoded documents. Each audit inspects the first 50 pages of a document and skips files larger than 25 MiB; these are fixed technical safety limits, the same for every user, that keep the in-browser audit within normal browser memory. It checks:
  * Structure tag presence (`StructTreeRoot` / tagged vs. untagged)
  * Extractable text layer presence (helping detect scanned image-only PDFs)
  * Catalog `/Lang`, XMP `dc:language`, and document title metadata
* **Media Image Alt Text Audit & Inline Editor**: Review Media Library images with empty `alt` attributes (`Empty Media Alt — Check if Decorative`) and update attachment `alt` metadata inline without leaving the dashboard. (Note: PDF checks verify document structure tags, text layers, and language/title metadata rather than alt text inside PDFs; updating Media Library attachment metadata does not automatically rewrite `alt` attributes inside already-published post content blocks.)
* **Opt-In Safe Frontend Helpers**: Optional lightweight helpers (Skip to Content link, visible keyboard focus outlines, and screen-reader new-tab announcements via `aria-describedby`) enqueued via standard WordPress `wp_enqueue_scripts` assets with CSP-safe data-attribute configuration (no inline `<script>` or `<style>` output). All helpers are disabled by default, add zero overlay toolbars, and are suppressed on WooCommerce classic and block Cart/Checkout screens (with an `akpa_suppress_frontend_helpers` filter for custom templates).
* **CSV Audit Exports**: Export summary reports for pages, PDFs, or images to CSV with formula-injection neutralization.
* **Privacy-First Local Architecture**: Audit results and site data are never transmitted to any external SaaS server. Both scanning engines (`axe-core` and `PDF.js`) are bundled locally inside `admin/assets/dist/`. (When auditing a page inside your browser, the browser still loads whatever stylesheets, images, or scripts that target page itself references.)

= Important Legal & Technical Disclaimer =

**Automated checks cannot detect all WCAG 2.2 accessibility criteria and do not constitute legal certification** of compliance with the Americans with Disabilities Act (ADA Title II / Title III), Section 508, or the European Accessibility Act (EAA). Manual keyboard navigation testing, screen reader verification, and editorial review remain essential for comprehensive accessibility conformance.

= Website & Optional Commercial Extension =

Visit the [A11yKite website](https://a11ykite.pages.dev/) for documentation and details about the optional standalone commercial extension for sequential multi-page site crawls, run-over-run violation diffs, printable white-label client HTML reports, bulk image alt editing, and scheduled reminder emails.

== Installation ==

1. Upload the `a11ykite-pdf-auditor` folder to `/wp-content/plugins/`, or install the ZIP file via **Plugins > Add New > Upload Plugin** in your WordPress dashboard.
2. Activate **A11yKite — Media & PDF Accessibility Auditor** through the **Plugins** menu.
3. Open **A11yKite** from the left WordPress Admin menu.
4. Use the three tabs (**Pages & Posts Audit**, **Media & PDF Audit**, and **Quick Fixes & Settings**) to audit your content and configure optional frontend helpers.

== Frequently Asked Questions ==

= Does this plugin inject an accessibility overlay widget? =
No. A11yKite never adds floating overlay toolbars or automated "instant compliance" widgets to your site. It helps you identify and fix underlying HTML, PDF, and media accessibility issues directly.

= Does A11yKite send my site data or PDFs to external servers? =
No. Audit results and site data are never sent to any external SaaS service or developer server. The scanning engines (`axe-core` and `PDF.js`) and PDF CMaps are bundled locally inside the plugin. Note that when your browser loads a target page on your own site for scanning, the browser will normally fetch any external assets referenced by that page itself.

= Why does PDF auditing run in the browser instead of pure PHP? =
Modern PDFs (PDF 1.5 and newer) frequently store catalog and structure tree objects inside compressed object streams (`/ObjStm`), which naive text searches in PHP can miss. Running `PDF.js` locally in the browser inspects decoded structure trees, text layers, and metadata while keeping WordPress server CPU and memory usage low.

= What happens if my site sends X-Frame-Options: DENY? =
When an embedded preview frame is blocked by `X-Frame-Options` or `frame-ancestors`, A11yKite detects the frame block and displays a manual button so you can retry the same-origin scan in a separate browser tab.

= Does A11yKite interfere with WooCommerce cart or checkout pages? =
No. Optional frontend accessibility helpers are disabled by default and are automatically suppressed on WooCommerce classic and block Cart, Checkout, Order Pay, and Order Received screens (as well as pages containing Cart/Checkout shortcodes or blocks, plus custom templates via the `akpa_suppress_frontend_helpers` filter).

= Does A11yKite guarantee ADA or EAA legal compliance? =
No. Automated checks cannot detect all WCAG 2.2 accessibility criteria and do not constitute legal certification or legal advice.

= What data is stored and removed on uninstall? =
Audit summaries (without raw DOM HTML snippets) are stored in `{prefix}akpa_audits` and optional helper toggles are stored in `akpa_frontend_settings`. Uninstalling the plugin drops `{prefix}akpa_audits` and removes plugin options across single-site and multisite installations while preserving your Media Library images and attachment alt text.

== Third-Party Libraries & Source Code ==

This plugin bundles unmodified upstream browser libraries locally so audits run without external CDN dependencies:

1. **axe-core** (Version `4.14.1`)
   * **License**: Mozilla Public License 2.0 (`MPL-2.0`)
   * **Bundled License File**: `third-party-licenses/axe-core-LICENSE.txt`
   * **Bundled Sub-dependency Licenses** (MIT / ISC): `third-party-licenses/axe-core-LICENSE-3RD-PARTY.txt`
   * **Upstream Source**: https://github.com/dequelabs/axe-core (npm: https://www.npmjs.com/package/axe-core)

2. **pdfjs-dist / Mozilla PDF.js** (Version `4.10.38`)
   * **License**: Apache License 2.0 (`Apache-2.0`)
   * **Bundled License File**: `third-party-licenses/pdfjs-dist-LICENSE.txt`
   * **Upstream Source**: https://github.com/mozilla/pdf.js (npm: https://www.npmjs.com/package/pdfjs-dist)
   * **Bundled Assets**: `admin/assets/dist/pdf.mjs`, `admin/assets/dist/pdf.worker.mjs`, and `admin/assets/dist/cmaps/*.bcmap`
   * **CMap Data License**: BSD-3-Clause (Copyright Adobe Systems Incorporated), bundled as `third-party-licenses/pdfjs-dist-cmaps-LICENSE.txt`

All bundled third-party code uses GPL-compatible licenses (MPL-2.0, Apache-2.0, BSD-3-Clause, MIT, ISC). The plugin as a whole is distributed under GPLv2 or later.

**Rebuilding from Source**:
All unminified JavaScript source files, the build script, and pinned lockfile dependencies are bundled directly inside this plugin's `source/` directory:

* `source/src/admin-app.js`
* `source/src/page-scanner.js`
* `source/src/pdf-auditor.js`
* `source/src/abort-utils.js`
* `source/scripts/build-assets.mjs`
* `source/package.json` & `source/package-lock.json`
* `source/README-BUILD.txt`

To rebuild `admin/assets/dist/` from the bundled source (requires Node.js >= 20):

`cd source && npm ci && npm run build`

== Screenshots ==

1. Pages & Posts Audit tab showing WCAG 2.2 AA scan results, manual-review counts, and CSV export.
2. Media & PDF Audit tab highlighting untagged PDFs, scanned image-only PDFs, language metadata, and inline image alt-text editing.
3. Quick Fixes & Settings tab with opt-in accessibility helpers disabled by default.

== Changelog ==

= 1.0.1 =
* Added official plugin website URI (`https://a11ykite.pages.dev/`) and documentation link in plugin metadata and `readme.txt`.

= 1.0.0 =
* Initial release.
* Added local browser-side WCAG 2.2 AA page and post auditing via bundled `axe-core` (`4.14.1`) with manual tab-retry fallback for strict frame headers.
* Added local Media Library PDF structure, text layer, title, catalog `/Lang`, and XMP `dc:language` auditing via bundled `PDF.js` (`4.10.38`) and local CMaps.
* Added Media Library empty alt-text audit with inline attachment metadata editing and CSV export.
* Added opt-in frontend helpers (`skip_link`, `focus_outline`, `new_tab_warning`) via `wp_enqueue_scripts`, excluded from cart and checkout screens.

== Upgrade Notice ==

= 1.0.1 =
Adds official A11yKite website and documentation links to plugin metadata and directory listing.

= 1.0.0 =
Initial release of A11yKite — Media & PDF Accessibility Auditor.
