/**
 * A11yKite asset build.
 *
 * - Bundles src/admin-app.js -> admin/assets/dist/admin-app.js (esbuild, IIFE).
 * - Copies upstream vendor files BYTE-FOR-BYTE (no modification, no sourceMappingURL stripping):
 *     axe-core/axe.min.js, pdfjs-dist/build/pdf.mjs, pdfjs-dist/build/pdf.worker.mjs
 * - Copies pdfjs-dist/cmaps/*.bcmap -> admin/assets/dist/cmaps/ (local CMaps, zero CDN).
 * - Copies third-party license files -> plugin/a11ykite-pdf-auditor/third-party-licenses/.
 * - Copies unminified original JS source & build config -> plugin/a11ykite-pdf-auditor/source/
 *   (WordPress.org Guideline 4 self-contained source compliance).
 * - Verifies zero CDN URLs in the bundle and that the shipped plugin payload stays well
 *   below the WordPress.org 10 MB ZIP limit.
 */
import { access, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveLayout() {
  const repoPluginRoot = path.join(projectRoot, 'plugin', 'a11ykite-pdf-auditor');
  if (await exists(path.join(repoPluginRoot, 'a11ykite-pdf-auditor.php'))) {
    return {
      isRepoRoot: true,
      pluginRoot: repoPluginRoot,
      buildRoot: projectRoot,
    };
  }
  const parentPluginRoot = path.resolve(projectRoot, '..');
  if (
    path.basename(projectRoot) === 'source' &&
    (await exists(path.join(parentPluginRoot, 'a11ykite-pdf-auditor.php')))
  ) {
    return {
      isRepoRoot: false,
      pluginRoot: parentPluginRoot,
      buildRoot: projectRoot,
    };
  }
  throw new Error(`Could not locate A11yKite plugin root from ${projectRoot}`);
}

const WPORG_ZIP_LIMIT_BYTES = 10 * 1024 * 1024;

const VENDOR_FILES = [
  { src: path.join('axe-core', 'axe.min.js'), dest: 'axe.min.js' },
  { src: path.join('pdfjs-dist', 'build', 'pdf.mjs'), dest: 'pdf.mjs' },
  { src: path.join('pdfjs-dist', 'build', 'pdf.worker.mjs'), dest: 'pdf.worker.mjs' },
];

const LICENSE_FILES = [
  { src: path.join('axe-core', 'LICENSE'), dest: 'axe-core-LICENSE.txt', required: true },
  {
    src: path.join('axe-core', 'LICENSE-3RD-PARTY.txt'),
    dest: 'axe-core-LICENSE-3RD-PARTY.txt',
    required: false,
  },
  { src: path.join('pdfjs-dist', 'LICENSE'), dest: 'pdfjs-dist-LICENSE.txt', required: true },
  { src: path.join('pdfjs-dist', 'NOTICE'), dest: 'pdfjs-dist-NOTICE.txt', required: false },
  {
    src: path.join('pdfjs-dist', 'cmaps', 'LICENSE'),
    dest: 'pdfjs-dist-cmaps-LICENSE.txt',
    required: false,
  },
];

const SOURCE_FILES = [
  { src: path.join('src', 'abort-utils.js'), dest: path.join('src', 'abort-utils.js') },
  { src: path.join('src', 'page-scanner.js'), dest: path.join('src', 'page-scanner.js') },
  { src: path.join('src', 'pdf-auditor.js'), dest: path.join('src', 'pdf-auditor.js') },
  { src: path.join('src', 'admin-app.js'), dest: path.join('src', 'admin-app.js') },
  { src: path.join('scripts', 'build-assets.mjs'), dest: path.join('scripts', 'build-assets.mjs') },
  { src: 'package.json', dest: 'package.json' },
  { src: 'package-lock.json', dest: 'package-lock.json' },
];

const FORBIDDEN_CDN_TOKENS = [
  ['cdn', '.'].join(''),
  ['un', 'pkg', '.com'].join(''),
  ['js', 'delivr'].join(''),
  ['cd', 'njs'].join(''),
  ['google', 'apis'].join(''),
  ['esm', '.sh'].join(''),
  ['sky', 'pack'].join(''),
];

const formatKb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

async function copyVerbatim(srcPath, destPath) {
  await mkdir(path.dirname(destPath), { recursive: true });
  await copyFile(srcPath, destPath);
  const [srcBuf, destBuf] = await Promise.all([readFile(srcPath), readFile(destPath)]);
  if (!srcBuf.equals(destBuf)) {
    throw new Error(`Copied file differs from upstream source: ${destPath}`);
  }
  return destBuf.length;
}

async function readPackageVersion(nodeModules, pkgName) {
  const pkgJson = JSON.parse(await readFile(path.join(nodeModules, pkgName, 'package.json'), 'utf8'));
  return pkgJson.version;
}

async function bundleAdminApp(buildRoot, distDir) {
  const adminAppOut = path.join(distDir, 'admin-app.js');
  await esbuild.build({
    entryPoints: [path.join(buildRoot, 'src', 'admin-app.js')],
    outfile: adminAppOut,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: false,
    sourcemap: false,
    legalComments: 'inline',
    logLevel: 'warning',
  });

  const bundleCode = await readFile(adminAppOut, 'utf8');
  const escapedTokens = FORBIDDEN_CDN_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const cdnPattern = new RegExp(`https?://[^\\s"'\`)]*(?:${escapedTokens})`, 'i');
  if (cdnPattern.test(bundleCode)) {
    throw new Error('Detected forbidden external CDN URL inside bundled admin-app.js');
  }
  return (await stat(adminAppOut)).size;
}

async function copyCmaps(nodeModules, cmapsOutDir) {
  const srcDir = path.join(nodeModules, 'pdfjs-dist', 'cmaps');
  await rm(cmapsOutDir, { recursive: true, force: true });
  await mkdir(cmapsOutDir, { recursive: true });

  const entries = (await readdir(srcDir)).filter((name) => name.endsWith('.bcmap'));
  if (entries.length === 0) {
    throw new Error(`No .bcmap files found in ${srcDir}`);
  }

  let totalBytes = 0;
  for (const name of entries) {
    totalBytes += await copyVerbatim(path.join(srcDir, name), path.join(cmapsOutDir, name));
  }
  return { count: entries.length, bytes: totalBytes };
}

async function copyLicenses(nodeModules, licensesDir) {
  await rm(licensesDir, { recursive: true, force: true });
  await mkdir(licensesDir, { recursive: true });

  const copied = [];
  for (const lic of LICENSE_FILES) {
    const srcPath = path.join(nodeModules, lic.src);
    if (!(await exists(srcPath))) {
      if (lic.required) {
        throw new Error(`Required third-party license file is missing: ${srcPath}`);
      }
      continue;
    }
    const bytes = await copyVerbatim(srcPath, path.join(licensesDir, lic.dest));
    copied.push({ file: lic.dest, bytes });
  }
  return copied;
}

async function copySourceBundle(buildRoot, pluginRoot) {
  const sourceOutDir = path.join(pluginRoot, 'source');
  await rm(sourceOutDir, { recursive: true, force: true });
  await mkdir(sourceOutDir, { recursive: true });

  let totalBytes = 0;
  for (const item of SOURCE_FILES) {
    const srcPath = path.join(buildRoot, item.src);
    if (!(await exists(srcPath))) {
      throw new Error(`Required source file missing for WordPress.org Guideline 4 bundle: ${srcPath}`);
    }
    totalBytes += await copyVerbatim(srcPath, path.join(sourceOutDir, item.dest));
  }

  const readmeText = [
    'A11yKite — Media & PDF Accessibility Auditor: Source Code & Build Instructions',
    '========================================================================',
    '',
    'This directory contains the complete unminified JavaScript source files and build',
    'configuration used to generate ../admin/assets/dist/ (WordPress.org Guideline 4).',
    '',
    'Contents:',
    '- src/abort-utils.js     Shared AbortSignal / timeout helper',
    '- src/page-scanner.js    Client-side axe-core WCAG 2.2 AA page scanner',
    '- src/pdf-auditor.js     Client-side PDF.js PDF structure & text layer auditor',
    '- src/admin-app.js       WordPress Admin dashboard application',
    '- scripts/build-assets.mjs   esbuild bundler + vendor/CMap/license copier',
    '- package.json / package-lock.json   Pinned dependency versions',
    '',
    'Requirements:',
    '- Node.js >= 20 and npm',
    '',
    'Rebuilding ../admin/assets/dist/ from source:',
    '  cd source',
    '  npm ci',
    '  npm run build',
    '',
    'Note: admin/assets/dist/admin-app.js is bundled with minify: false so it remains',
    'human-readable, while axe.min.js, pdf.mjs, pdf.worker.mjs, and cmaps/*.bcmap are',
    'copied byte-for-byte from the exact package-lock.json versions of axe-core and pdfjs-dist.',
    '',
  ].join('\n');

  const readmeOut = path.join(sourceOutDir, 'README-BUILD.txt');
  await writeFile(readmeOut, readmeText, 'utf8');
  totalBytes += (await stat(readmeOut)).size;

  return { dir: sourceOutDir, count: SOURCE_FILES.length + 1, bytes: totalBytes };
}

async function main() {
  const { isRepoRoot, pluginRoot, buildRoot } = await resolveLayout();
  const nodeModules = path.join(buildRoot, 'node_modules');
  const distDir = path.join(pluginRoot, 'admin', 'assets', 'dist');
  const cmapsOutDir = path.join(distDir, 'cmaps');
  const licensesDir = path.join(pluginRoot, 'third-party-licenses');

  await mkdir(distDir, { recursive: true });

  const adminBytes = await bundleAdminApp(buildRoot, distDir);
  const assets = [{ file: 'admin-app.js', bytes: adminBytes }];

  for (const vendor of VENDOR_FILES) {
    const bytes = await copyVerbatim(path.join(nodeModules, vendor.src), path.join(distDir, vendor.dest));
    assets.push({ file: vendor.dest, bytes });
  }

  const cmaps = await copyCmaps(nodeModules, cmapsOutDir);
  const licenses = await copyLicenses(nodeModules, licensesDir);
  const sourceBundle = isRepoRoot ? await copySourceBundle(buildRoot, pluginRoot) : null;

  const [axeVersion, pdfjsVersion] = await Promise.all([
    readPackageVersion(nodeModules, 'axe-core'),
    readPackageVersion(nodeModules, 'pdfjs-dist'),
  ]);

  const assetBytes = assets.reduce((sum, a) => sum + a.bytes, 0);
  const licenseBytes = licenses.reduce((sum, l) => sum + l.bytes, 0);
  const sourceBytes = sourceBundle ? sourceBundle.bytes : 0;
  const shippedBytes = assetBytes + cmaps.bytes + licenseBytes + sourceBytes;

  console.log(`A11yKite assets built into: ${distDir}`);
  console.log(`Vendor versions: axe-core ${axeVersion}, pdfjs-dist ${pdfjsVersion} (copied unmodified)`);
  for (const item of assets) {
    console.log(` - ${item.file}: ${item.bytes} bytes (${formatKb(item.bytes)})`);
  }
  console.log(` - cmaps/: ${cmaps.count} .bcmap files, ${cmaps.bytes} bytes (${formatKb(cmaps.bytes)})`);
  console.log(`Third-party licenses copied into: ${licensesDir}`);
  for (const lic of licenses) {
    console.log(` - ${lic.file}: ${lic.bytes} bytes (${formatKb(lic.bytes)})`);
  }
  if (sourceBundle) {
    console.log(
      `Source bundle copied into: ${sourceBundle.dir} (${sourceBundle.count} files, ${sourceBundle.bytes} bytes / ${formatKb(sourceBundle.bytes)})`
    );
  }
  console.log(
    `Total shipped build output (uncompressed): ${shippedBytes} bytes (${(shippedBytes / 1048576).toFixed(2)} MB) — WP.org ZIP limit 10 MB`
  );

  if (shippedBytes >= WPORG_ZIP_LIMIT_BYTES) {
    throw new Error(
      `Build output (${shippedBytes} bytes) exceeds the WordPress.org 10 MB plugin ZIP limit.`
    );
  }
}

main().catch((err) => {
  console.error('[build-assets] Build failed:', err);
  process.exit(1);
});
