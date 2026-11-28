/** Rebuild the shipped offline renderer, or check it without frontend dependencies. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSharedRenderer, checkSharedRenderer } from '../packages/h2a/focus-kit/build/artifact-shared.mjs';

const kit = fileURLToPath(new URL('../packages/h2a/focus-kit/', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = ['package.json', 'package-lock.json', 'dossier.template.json', 'ecosystem.json',
  'dossier.evidence.template.json', '../../focus/schemas/decision-dossier-document.v2.schema.json',
  ...readdirSync(join(kit, '../../focus/src/validation')).filter(n => n.startsWith('evidence')).sort().map(n => `../../focus/src/validation/${n}`),
  '../../focus/src/render/evidence.ts', '../../focus/schemas/report-document.v1.schema.json',
  '../../../scripts/build-focus-dossier.mjs', '../../focus/schemas/decision-dossier-document.v1.schema.json',
  '../../focus/src/validation/index.ts', '../../focus/src/validation/readability.ts', '../../focus/src/model.ts',
  '../../focus/src/render/presentation.ts',
  '../../focus/src/render/markdown-table.ts',
  '../../focus-interactive/src/response-line.ts',
  '../../focus/LICENSE',
  ...readdirSync(join(kit, 'src')).sort().map(n => `src/${n}`)];
const sources = () => Object.fromEntries(inputs.map(n => [n, digest(readFileSync(join(kit, n)))]));
/** Third-party notices of the bundled modules that come from the kit's node_modules, by package. */
const noticesOf = (moduleIds) => {
  const notices = new Map();
  for (const id of moduleIds) {
    if (!id.startsWith(join(kit, 'node_modules/'))) continue;
    let dir = dirname(id.split('?')[0]);
    while (dir.startsWith(join(kit, 'node_modules/'))) {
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
  checkSharedRenderer(kit);
  console.log('Focus dossier renderer sources, portable asset and shared artifact chunks: verified');
} else if (process.argv.includes('--artifact-shared')) {
  await buildSharedRenderer(kit, noticesOf);
} else {
  const { build } = await import(pathToFileURL(join(kit, 'node_modules/vite/dist/node/index.js')).href);
  const { svelte } = await import(pathToFileURL(join(kit, 'node_modules/@sveltejs/vite-plugin-svelte/src/index.js')).href);
  const { build: bundleWithEsbuild } = await import(pathToFileURL(join(kit, 'node_modules/esbuild/lib/main.js')).href);
  const staging = mkdtempSync(join(tmpdir(), 'focus-renderer-'));
  try {
    const result = await build({ configFile: false, envDir: false, root: kit, plugins: [svelte()],
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      resolve: { dedupe: ['svelte'] },
      build: { outDir: staging, emptyOutDir: true, target: 'es2022', minify: true, cssCodeSplit: false,
        lib: { entry: join(kit, 'src/main.js'), name: 'FocusDossier', formats: ['iife'], fileName: () => 'renderer.js' },
        rollupOptions: { output: { inlineDynamicImports: true } },
      },
    });
    const css = readdirSync(staging).filter(n => n.endsWith('.css')).map(n => readFileSync(join(staging, n), 'utf8')).join('\n');
    const js = readFileSync(join(staging, 'renderer.js'), 'utf8');
    const licenseText = noticesOf((Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output)
      .filter(item => item.type === 'chunk')
      .flatMap(chunk => Object.entries(chunk.modules).filter(([, module]) => module.renderedLength).map(([id]) => id)));
    if (/@import\s|url\(["']?(?:https?:|\/|\.\/)/i.test(css)) throw new Error('Renderer CSS has external assets');
    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title><!--FOCUS_TITLE--></title><style>${css.replace(/<\/style/gi, '<\\/style')}</style></head><body><!--FOCUS_PAYLOAD--><div id="app"></div><noscript>Activez JavaScript pour lire le dossier interactif.</noscript><script type="text/plain" data-focus-licenses>${licenseText.replace(/</g, '&lt;')}</script><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>\n`;
    writeFileSync(join(kit, 'renderer.html'), html);
    await bundleWithEsbuild({ entryPoints: [join(kit, '../../focus/src/validation/index.ts')], bundle: true,
      platform: 'node', target: 'node22', format: 'esm', absWorkingDir: kit, outfile: join(kit, 'validator.mjs'),
      banner: { js: `/*!\n${readFileSync(join(kit, '../../focus/LICENSE'), 'utf8')}\n*/` } });
    // The build-time DC-1 views ship self-contained: the pure design-system card/zone renderers are
    // bundled from the kit's single DS pin (the one the renderer bundles), so the published CLI
    // installs no frontend package. Any other module in that graph (Svelte, editors) fails the build.
    const views = await bundleWithEsbuild({ entryPoints: [join(kit, 'src/diagram-model.js')], bundle: true,
      minify: true,
      // Preserve `\n` escapes in string constants (e.g. PINNED_ADAPTER_BYTES) so static import scans do not match string contents.
      supported: { 'template-literal': false },
      platform: 'node', target: 'node22', format: 'esm', absWorkingDir: kit, metafile: true, write: false,
      outfile: join(kit, 'diagram-views.mjs') });
    const viewInputs = Object.keys(views.metafile.inputs);
    const foreign = viewInputs.filter(input => !/^(?:ecosystem\.json|src\/diagram-model\.js|node_modules\/@sentropic\/(?:diagram-canvas|diagram-core)\/dist\/[\w./-]+\.js)$/.test(input));
    if (foreign.length) throw new Error(`diagram-views.mjs bundles only the pure DS diagram bridge and canvas/core modules; refused inputs: ${foreign.join(', ')}`);
    const viewsBanner = `${readFileSync(join(kit, '../../../LICENSE'), 'utf8')}\nBundled third-party code:\n\n${noticesOf(viewInputs.map(input => join(kit, input)))}\n`;
    if (viewsBanner.includes('*/')) throw new Error('A bundled notice would close the diagram-views.mjs banner');
    writeFileSync(join(kit, 'diagram-views.mjs'), `/*!\n${viewsBanner}*/\n${views.outputFiles[0].text}`);
    writeFileSync(join(kit, 'dossier.schema.json'), readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v1.schema.json')));
    writeFileSync(join(kit, 'dossier.v2.schema.json'), readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v2.schema.json')));
    writeFileSync(join(kit, 'report.schema.json'), readFileSync(join(kit, '../../focus/schemas/report-document.v1.schema.json')));
    writeFileSync(join(kit, 'renderer-manifest.json'), JSON.stringify({ increment: 'H1', formats: [1, 2],
      capabilities: ['report', 'embedded-offline', 'evidence-citations', 'evidence-search', 'evidence-download', 'evidence-annexes'],
      rendererVersion: JSON.parse(readFileSync(join(kit, '../package.json'))).version,
      validatorVersion: JSON.parse(readFileSync(join(kit, '../../focus/package.json'))).version,
      sources: sources(), html: digest(html), validator: digest(readFileSync(join(kit, 'validator.mjs'))),
      diagramViews: digest(readFileSync(join(kit, 'diagram-views.mjs'))) }, null, 2) + '\n');
    console.log(`Portable Focus renderer: ${html.length} bytes`);
    await buildSharedRenderer(kit, noticesOf);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
