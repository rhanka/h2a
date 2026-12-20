import { scopedMkdtemp } from "../packages/h2a-runtime/src/scoped-temp.mjs";
/** Rebuild the shipped offline renderer, or check it without frontend dependencies. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kit = fileURLToPath(new URL('../packages/h2a/focus-kit/', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = ['package.json', 'package-lock.json', 'dossier.template.json', 'ecosystem.json',
  'dossier.evidence.template.json', '../../focus/schemas/decision-dossier-document.v2.schema.json',
  '../../focus/schemas/decision-dossier-document.v2.0.schema.json', '../../focus/schemas/decision-dossier-document.v2.1.schema.json',
  ...readdirSync(join(kit, '../../focus/src/validation')).filter(n => n.startsWith('evidence')).sort().map(n => `../../focus/src/validation/${n}`),
  '../../focus/src/render/evidence.ts', '../../focus/src/render/evidence-figures.ts', '../../focus/schemas/report-document.v1.schema.json',
  '../../../scripts/build-focus-dossier.mjs', '../../focus/schemas/decision-dossier-document.v1.schema.json',
  '../../focus/src/validation/index.ts', '../../focus/src/validation/diagram-intent.ts', '../../focus/src/validation/readability.ts', '../../focus/src/model.ts',
  '../../focus/src/artifact/check.ts', '../../focus/src/artifact/manifest.ts', '../../focus/src/editing/digest.ts',
  '../../focus/src/render/presentation.ts',
  '../../focus/src/render/markdown-table.ts', '../../focus/src/render/prose.ts',
  '../../focus-interactive/src/response-line.ts',
  '../../focus/LICENSE',
  ...readdirSync(join(kit, 'src')).sort().map(n => `src/${n}`)];
const sources = () => Object.fromEntries(inputs.map(n => [n, digest(readFileSync(join(kit, n)))]));
/** Third-party notices of the bundled modules that come from the kit's node_modules, by package. */
const kitNodeModules = () => realpathSync(join(kit, 'node_modules'));
const noticesOf = (moduleIds) => {
  const nm = `${kitNodeModules()}/`;
  const rawNm = join(kit, 'node_modules/');
  const notices = new Map();
  for (const id of moduleIds) {
    const clean = id.split('?')[0];
    const base = clean.startsWith(nm) ? nm : clean.startsWith(rawNm) ? rawNm : undefined;
    if (!base) continue;
    let dir = dirname(clean);
    while (dir.startsWith(base)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg.name) {
          const license = readdirSync(dir).find(name => /^(?:LICENSE|LICENCE|COPYING)(?:\.|$)/i.test(name));
          notices.set(`${pkg.name}@${pkg.version}`, license ? readFileSync(join(dir, license), 'utf8') : `License: ${pkg.license ?? 'see package metadata'}`);
          break;
        }
      } catch { /* A module subdirectory; keep walking within node_modules. */ }
      dir = dirname(dir);
    }
  }
  return [...notices].sort(([a], [b]) => a.localeCompare(b)).map(([name, license]) => `${name}\n${license}`).join('\n\n');
};
if (process.argv.includes('--check')) {
  const manifest = JSON.parse(readFileSync(join(kit, 'renderer-manifest.json'), 'utf8'));
  if (digest(readFileSync(join(kit, 'report.schema.json'))) !== digest(readFileSync(join(kit, '../../focus/schemas/report-document.v1.schema.json'))) ||
    JSON.stringify(manifest.sources) !== JSON.stringify(sources()) || manifest.html !== digest(readFileSync(join(kit, 'renderer.html'))) ||
    manifest.validator !== digest(readFileSync(join(kit, 'validator.mjs'))) ||
    manifest.diagramViews !== digest(readFileSync(join(kit, 'diagram-views.mjs'))) ||
    digest(readFileSync(join(kit, 'dossier.schema.json'))) !== digest(readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v1.schema.json'))) ||
    digest(readFileSync(join(kit, 'dossier.v2.schema.json'))) !== digest(readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v2.schema.json')))) {
    throw new Error('Focus dossier renderer is stale: npm --prefix packages/h2a/focus-kit ci && node scripts/build-focus-dossier.mjs');
  }
  console.log('Focus dossier renderer sources and portable asset: verified');
} else {
  const { build } = await import(pathToFileURL(join(kit, 'node_modules/vite/dist/node/index.js')).href);
  const { svelte } = await import(pathToFileURL(join(kit, 'node_modules/@sveltejs/vite-plugin-svelte/src/index.js')).href);
  const { build: bundleWithEsbuild } = await import(pathToFileURL(join(kit, 'node_modules/esbuild/lib/main.js')).href);
  const { minify: minifyWithTerser } = await import(pathToFileURL(join(kit, 'node_modules/terser/dist/bundle.min.js')).href);
  const staging = scopedMkdtemp('focus-renderer-', process.cwd(), "tools");
  try {
    const result = await build({ configFile: false, envDir: false, root: kit, plugins: [svelte()],
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      esbuild: { supported: { 'template-literal': false } },
      resolve: { dedupe: ['svelte'] },
      build: { outDir: staging, emptyOutDir: true, target: 'es2022', minify: true, cssCodeSplit: false,
        lib: { entry: join(kit, 'src/main.js'), name: 'FocusDossier', formats: ['iife'], fileName: () => 'renderer.js' },
        rollupOptions: { output: { inlineDynamicImports: true } },
      },
    });
    const kitCss = readdirSync(staging).filter(n => n.endsWith('.css')).map(n => readFileSync(join(staging, n), 'utf8')).join('\n');
    // DS 0.25.0 exposes ./dossier-mount (JS) without a CSS subpath export; dist/dossier/renderer/dossier.css
    // omits [data-st-theme=sent-tech] tokens and breaks card scaling, so inline focus-kit/renderer/dossier.css.
    const dsMountCss = readFileSync(join(kit, 'node_modules/@sentropic/design-system-elements/dist/focus-kit/renderer/dossier.css'), 'utf8');
    const css = `${dsMountCss}\n${kitCss}`;
    const js = readFileSync(join(staging, 'renderer.js'), 'utf8');
    const licenseText = noticesOf((Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output)
      .filter(item => item.type === 'chunk')
      .flatMap(chunk => Object.entries(chunk.modules).filter(([, module]) => module.renderedLength).map(([id]) => id)));
    if (/@import\s|url\(["']?(?:https?:|\/|\.\/)/i.test(css)) throw new Error('Renderer CSS has external assets');
    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title><!--FOCUS_TITLE--></title><style>${css.replace(/<\/style/gi, '<\\/style')}</style></head><body><!--FOCUS_PAYLOAD--><div id="app"></div><noscript>Activez JavaScript pour lire le dossier interactif.</noscript><script type="text/plain" data-focus-licenses>${licenseText.replace(/</g, '&lt;')}</script><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>\n`;
    writeFileSync(join(kit, 'renderer.html'), html);
    const validator = await bundleWithEsbuild({ entryPoints: [join(kit, 'src/validator.js')], bundle: true,
      alias: {
        '@lezer/markdown': join(kit, 'node_modules/@lezer/markdown'),
        '@noble/hashes': join(kit, 'node_modules/@noble/hashes'),
      },
      platform: 'node', target: 'node22', format: 'esm', absWorkingDir: kit,
      write: false, metafile: true, outfile: join(kit, 'validator.mjs') });
    const validatorNotices = noticesOf(Object.keys(validator.metafile.inputs).map(input => join(kit, input)));
    writeFileSync(join(kit, 'validator.mjs'),
      `/*!\n${readFileSync(join(kit, '../../focus/LICENSE'), 'utf8')}\n${validatorNotices.replaceAll('*/', '* /')}\n*/\n${validator.outputFiles[0].text}`);
    // Publish the pure DS companion API in the offline kit's Node closure and allow only the public
    // @sentropic/design-system-elements/dossier-mount bundle inside renderer.html (no direct canvas/core imports).
    const diagramRenderer = { name: '@sentropic/design-system-elements', entry: './diagram-svg',
      version: JSON.parse(readFileSync(join(kit, 'node_modules/@sentropic/design-system-elements/package.json'), 'utf8')).version };
    const pageModules = (Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output)
      .filter(item => item.type === 'chunk').flatMap(chunk => Object.keys(chunk.modules));
    const directEngine = pageModules.find(id => /node_modules\/@sentropic\/(?:diagram-canvas|diagram-core)\//.test(id));
    if (directEngine !== undefined) throw new Error(`The page must not import diagram-canvas/core directly: ${directEngine}`);
    const views = await bundleWithEsbuild({ entryPoints: [join(kit, 'src/diagram-views.js')], bundle: true,
      minify: true, define: { __DS_ELEMENTS_VERSION__: JSON.stringify(diagramRenderer.version) },
      // Preserve `\n` escapes in string constants (e.g. PINNED_ADAPTER_BYTES) so static import scans do not match string contents.
      supported: { 'template-literal': false },
      platform: 'node', target: 'node22', format: 'esm', absWorkingDir: kit, metafile: true, write: false,
      outfile: join(kit, 'diagram-views.mjs') });
    const viewInputs = Object.keys(views.metafile.inputs);
    const viewsBanner = `${readFileSync(join(kit, '../../../LICENSE'), 'utf8')}\nBundled third-party code:\n\n${noticesOf(viewInputs.map(input => join(kit, input)))}\n`;
    if (viewsBanner.includes('*/')) throw new Error('A bundled notice would close the diagram-views.mjs banner');
    const minifiedViews = await minifyWithTerser(views.outputFiles[0].text, {
      module: true, ecma: 2022, compress: { passes: 1 }, format: { comments: false },
    });
    if (!minifiedViews || typeof minifiedViews.code !== 'string' || minifiedViews.code.length === 0) {
      throw new Error('Terser produced empty output for diagram-views.mjs');
    }
    writeFileSync(join(kit, 'diagram-views.mjs'), `/*!\n${viewsBanner}*/\n${minifiedViews.code}`);
    writeFileSync(join(kit, 'dossier.schema.json'), readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v1.schema.json')));
    writeFileSync(join(kit, 'dossier.v2.schema.json'), readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v2.schema.json')));
    writeFileSync(join(kit, 'report.schema.json'), readFileSync(join(kit, '../../focus/schemas/report-document.v1.schema.json')));
    writeFileSync(join(kit, 'renderer-manifest.json'), JSON.stringify({ increment: 'H1', formats: [1, 2],
      capabilities: ['report', 'embedded-offline', 'evidence-citations', 'evidence-search', 'evidence-download', 'evidence-annexes'],
      rendererVersion: JSON.parse(readFileSync(join(kit, '../package.json'))).version,
      validatorVersion: JSON.parse(readFileSync(join(kit, '../../focus/package.json'))).version,
      sources: sources(), html: digest(html), validator: digest(readFileSync(join(kit, 'validator.mjs'))),
      diagramViews: digest(readFileSync(join(kit, 'diagram-views.mjs'))), diagramRenderer }, null, 2) + '\n');
    console.log(`Portable Focus renderer: ${html.length} bytes`);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
