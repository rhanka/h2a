import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const maxBytes = 60_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const buildSourceDigest = kit => sha256(Buffer.concat([
  readFileSync(join(kit, 'renderer-manifest.json')),
  readFileSync(join(kit, '../../../LICENSE')),
  readFileSync(new URL(import.meta.url)),
  readFileSync(new URL('./layout-pass.mjs', import.meta.url)),
]));

// Group the tree-shaken modules by their emitted size, in dependency order.
// The second pass lets Rollup connect their native ES imports and exports.
async function groupModules(build, config, modules) {
  const byName = new Map(modules.map(module => [module.fileName, module]));
  const entry = modules.find(module => module.isEntry).fileName;
  const groups = new Map();
  const visited = new Set();
  let group = 1, bytes = 0;
  function visit(name) {
    if (visited.has(name)) return;
    visited.add(name);
    const module = byName.get(name);
    for (const dependency of module.imports) visit(dependency);
    const size = Buffer.byteLength(module.code);
    if (bytes && bytes + size > 51_000) { group++; bytes = 0; }
    groups.set(name, `part-${String(group).padStart(2, '0')}`);
    bytes += size;
  }
  visit(entry);
  const prefix = '\0focus/';
  const { output } = await build({ ...config, plugins: [{
    name: 'focus-modules',
    resolveId(id, importer) {
      if (!importer && id === entry) return prefix + id;
      if (importer?.startsWith(prefix)) {
        const path = posix.join(posix.dirname(importer.slice(prefix.length)), id);
        if (byName.has(path)) return prefix + path;
      }
    },
    load(id) { if (id.startsWith(prefix)) return byName.get(id.slice(prefix.length)).code; },
  }], build: { ...config.build, rollupOptions: { input: entry, output: {
    manualChunks: id => groups.get(id.slice(prefix.length)), onlyExplicitManualChunks: true,
    entryFileNames: 'start.js', chunkFileNames: '[name]-[hash].js',
  } } } });
  return output;
}

async function splitStylesheet(css, notices) {
  if (/@import\s|url\(["']?(?:https?:|\/|\.\/)/i.test(css)) throw new Error('Renderer CSS has external assets');
  if (notices.includes('*/')) throw new Error('Cannot include renderer licenses in CSS');
  const { parse } = await import('postcss');
  const sheets = [];
  let content = `/*!\n${notices}\n*/\n`;
  function flush() {
    sheets.push({ fileName: `style-${String(sheets.length + 1).padStart(3, '0')}.css`, source: content });
    content = '';
  }
  for (const rule of parse(css).nodes) {
    const text = rule.toString() + '\n';
    if (content && Buffer.byteLength(content) + Buffer.byteLength(text) > maxBytes) flush();
    content += text;
  }
  if (content) flush();
  return sheets;
}

export async function buildSharedRenderer(kit, noticesOf) {
  const { build } = await import('vite');
  const { svelte } = await import('@sveltejs/vite-plugin-svelte');
  const { splitLayoutPass } = await import('./layout-pass.mjs');
  const config = {
    configFile: false, envDir: false, root: kit, base: './',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { dedupe: ['svelte'] },
    // Line wrapping lets Claude Read page through a module by line number.
    esbuild: { lineLimit: 512 },
    build: {
      write: false, target: 'es2022', cssCodeSplit: false, minify: 'esbuild', modulePreload: false,
    },
  };
  const { output } = await build({ ...config, plugins: [splitLayoutPass(), svelte()],
    build: { ...config.build, rollupOptions: {
      input: join(kit, 'src/artifact-shared.js'), preserveEntrySignatures: 'strict',
      output: { preserveModules: true, preserveModulesRoot: kit, assetFileNames: '[name][extname]' },
    } },
  });
  const modules = output.filter(item => item.type === 'chunk');
  const chunks = await groupModules(build, config, modules);
  const notices = [
    readFileSync(join(kit, '../../../LICENSE'), 'utf8'),
    readFileSync(join(kit, '../../focus/LICENSE'), 'utf8'),
    noticesOf(modules.flatMap(chunk => Object.keys(chunk.modules))),
  ].join('\n');
  // preserveModules can reorder component CSS. Take the qualified cascade
  // directly from the standalone renderer, including its exact rule order.
  const css = /<style>([\s\S]*?)<\/style>/.exec(readFileSync(join(kit, 'renderer.html'), 'utf8'));
  if (!css) throw new Error('Missing offline Focus stylesheet');
  const sheets = await splitStylesheet(css[1], notices);
  const assets = [...chunks, ...sheets].map(item => {
    const content = item.type === 'chunk' ? item.code : item.source;
    const bytes = Buffer.byteLength(content);
    if (bytes > maxBytes) throw new Error(`Focus renderer chunk ${item.fileName} is ${bytes} bytes (maximum ${maxBytes})`);
    return { path: item.fileName, bytes, sha256: sha256(content), content };
  }).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const dir = join(kit, 'artifact-shared');
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schemaVersion: 1, rendererVersion: JSON.parse(readFileSync(join(kit, 'renderer-manifest.json'))).rendererVersion,
    buildSha256: buildSourceDigest(kit), entry: chunks.find(item => item.isEntry).fileName,
    files: assets.map(({ content, ...file }) => file),
  };
  for (const { path, content } of assets) writeFileSync(join(dir, path), content);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const current = new Set(assets.map(asset => asset.path));
  for (const name of readdirSync(dir)) {
    if (/^(?:part-[\w-]+\.js|style(?:-\d+)?\.css)$/.test(name) && !current.has(name)) unlinkSync(join(dir, name));
  }
  checkSharedRenderer(kit);
}

export function checkSharedRenderer(kit) {
  const dir = join(kit, 'artifact-shared');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')));
  const paths = manifest.files.map(file => file.path);
  if (manifest.schemaVersion !== 1 || manifest.buildSha256 !== buildSourceDigest(kit) ||
      !paths.every(path => /^[\w-]+\.(?:js|css)$/.test(path)) ||
      !paths.includes(manifest.entry) || !paths.some(path => path.endsWith('.css')) ||
      JSON.stringify([...paths, 'manifest.json'].sort()) !== JSON.stringify(readdirSync(dir).sort())) {
    throw new Error('Stale shared Focus renderer; rebuild the artifact-shared target');
  }
  for (const { path, bytes, sha256: expected } of manifest.files) {
    const content = readFileSync(join(dir, path));
    if (bytes !== content.length || bytes > maxBytes || sha256(content) !== expected) throw new Error(`Invalid shared Focus renderer chunk: ${path}`);
  }
}
