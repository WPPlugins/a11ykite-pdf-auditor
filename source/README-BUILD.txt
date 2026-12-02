A11yKite — Media & PDF Accessibility Auditor: Source Code & Build Instructions
========================================================================

This directory contains the complete unminified JavaScript source files and build
configuration used to generate ../admin/assets/dist/ (WordPress.org Guideline 4).

Contents:
- src/abort-utils.js     Shared AbortSignal / timeout helper
- src/page-scanner.js    Client-side axe-core WCAG 2.2 AA page scanner
- src/pdf-auditor.js     Client-side PDF.js PDF structure & text layer auditor
- src/admin-app.js       WordPress Admin dashboard application
- scripts/build-assets.mjs   esbuild bundler + vendor/CMap/license copier
- package.json / package-lock.json   Pinned dependency versions

Requirements:
- Node.js >= 20 and npm

Rebuilding ../admin/assets/dist/ from source:
  cd source
  npm ci
  npm run build

Note: admin/assets/dist/admin-app.js is bundled with minify: false so it remains
human-readable, while axe.min.js, pdf.mjs, pdf.worker.mjs, and cmaps/*.bcmap are
copied byte-for-byte from the exact package-lock.json versions of axe-core and pdfjs-dist.
