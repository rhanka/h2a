import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { renderHtml } from '../../../track/src/focus-vendor/render/html.js';

for (const renderer of ['portable', 'generic']) {
  test(`${renderer} glossary stays folded with 47 terms, supports keyboard, search, anchors and print`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'focus-glossary-browser-'));
    let browser;
    try {
      const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
      // A decision dossier carries at least one figure (P13). The template diagram is removed so the
      // glossary is the only folded block the test navigates, and the figure becomes a v2 annex table.
      doc.sections = doc.sections.filter(s => s.kind !== 'diagram');
      doc.schemaVersion = 2;
      doc.sources = [];
      doc.citations = [];
      doc.evidenceGroups = [];
      doc.annexes = [{
        id: 't-reperes',
        title: 'Repères de lecture',
        summary: 'Deux repères de lecture pour ce glossaire étendu.',
        backRefs: [],
        blocks: [{
          kind: 'table',
          columns: ['Repère', 'Lecture'],
          rows: [['aa', 'Une explication pour la lecture.'], ['ab', 'Une explication pour la lecture.']],
        }],
      }];
      doc.readability.glossary.push(...Array.from({ length: 46 }, (_, i) => ({
        term: `Repère ${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + i % 26)}`,
        definition: 'Une explication pour la lecture.',
      })));
      const output = join(root, 'glossary.html');
      const html = renderer === 'portable'
        ? readFileSync(new URL('../renderer.html', import.meta.url), 'utf8')
          .replace('<!--FOCUS_TITLE-->', 'Glossaire')
          .replace('<!--FOCUS_PAYLOAD-->', `<script type="application/json" data-focus-document>${JSON.stringify({ document: doc }).replace(/</g, '\\u003c')}</script>`)
        : renderHtml(doc, { renderMarkdown: text => text, sanitizeHtml: html => html });
      writeFileSync(output, html);
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, offline: true });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(pathToFileURL(output).href);
      const glossary = page.locator('details').filter({ has: page.locator('summary', { hasText: /(?:Glossaire|Glossary)/ }) });
      assert.equal(await glossary.count(), 1);
      assert.equal(await glossary.evaluate(el => el.open), false);
      const summary = glossary.locator('summary');
      assert.equal(await summary.innerText(), renderer === 'portable' ? 'Glossaire (47 termes)' : 'Glossary (47 terms)');
      assert.equal(await glossary.locator('dt').count(), 47, 'terms remain in the DOM');
      assert.equal(await glossary.locator('dd').first().isVisible(), false);
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await glossary.evaluate(el => el.open), true);
      assert.equal(await page.evaluate(() => window.find('Une explication pour la lecture.')), true);
      await summary.focus();
      await page.keyboard.press('Space');
      assert.equal(await glossary.evaluate(el => el.open), false);

      // Printing must expose the existing definitions without changing screen state.
      if (renderer === 'portable') await page.getByRole('button', { name: 'Thème sombre', exact: true }).click();
      else await page.addStyleTag({ content: '.focus-document { color: #aaa; background: #111; }' });
      await page.emulateMedia({ media: 'print' });
      assert.equal(await glossary.locator('dd').last().isVisible(), true);
      assert.deepEqual(await glossary.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.color, style.backgroundColor];
      }), ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'], 'print remains legible with a dark screen theme');
      await page.emulateMedia({ media: 'screen' });
      assert.equal(await glossary.evaluate(el => el.open), false);
      assert.equal(await glossary.locator('dd').last().isVisible(), false);

      const term = doc.readability.glossary.at(-1).term;
      const anchor = `glossary-${encodeURIComponent(term)}`;
      assert.equal(await glossary.locator('dt').last().getAttribute('id'), anchor);
      // Test an actual link, then a cold load (Svelte mounts after fragment navigation).
      await page.evaluate(id => {
        const link = document.createElement('a');
        link.href = `#${encodeURIComponent(id)}`;
        link.textContent = 'Définition';
        document.body.prepend(link);
      }, anchor);
      await page.getByRole('link', { name: 'Définition', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.focus-glossary').open);
      assert.equal(await glossary.locator('dt').last().isVisible(), true);
      await page.reload();
      await page.waitForFunction(() => document.querySelector('.focus-glossary')?.open);
      assert.equal(await glossary.locator('dt').last().isVisible(), true);
      assert.deepEqual(errors, []);
    } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test('portable Focus works offline on desktop and phone with responsive DS diagrams, themes and safe text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-browser-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    doc.sections.find(s => s.kind === 'question').id = '__proto__';
    for (const section of doc.sections) if (section.questionId === 'format') section.questionId = '__proto__';
    doc.sections.find(s => s.kind === 'prose').markdown += '\n\n</script><img src=x onerror=alert(1)>';
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html');
    writeFileSync(input, JSON.stringify(doc));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../dist/bin.js', import.meta.url)), 'focus', 'build', input, '-o', output], {
      encoding: 'utf8', cwd: root, env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
        XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'h2a') },
    });
    assert.equal(result.status, 0, result.stderr);
    browser = await chromium.launch({ headless: true, env: { ...process.env, XDG_RUNTIME_DIR: root } });
    for (const width of [1366, 390, 320]) {
      const mobile = width < 600;
      const context = await browser.newContext({ offline: true, viewport: { width, height: mobile ? 844 : 1000 },
        isMobile: mobile, hasTouch: mobile, colorScheme: 'light' });
      const page = await context.newPage(), errors = [], network = [];
      page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
      page.on('console', message => { if (message.type() === 'error') console.error(message.text()); });
      page.on('request', req => { if (/^https?:/.test(req.url())) network.push(req.url()); });
      await page.goto(pathToFileURL(output).href);
      await page.locator('[data-focus-diagram]').first().scrollIntoViewIfNeeded();
      const activeSvg = page.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg');
      await activeSvg.waitFor({ state: 'visible' });
      assert.equal(await page.title(), await page.locator('h1').innerText());
      assert.equal(await page.locator('.focus-glossary summary').innerText(), 'Glossaire (1 terme)');
      assert.equal(await page.locator('.focus-glossary').evaluate(el => el.open), false);
      assert.equal(await page.locator('img').count(), 0);
      assert.match(await page.locator('main').innerText(), /<img src=x onerror=alert\(1\)>/);
      assert.ok(await page.locator('h1').evaluate(el => parseFloat(getComputedStyle(el).fontSize) <= 20));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal page overflow');
      await page.getByRole('button', { name: /Fichier portable/ }).click();
      assert.equal(await page.getByRole('button', { name: /Fichier portable/ }).getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: /Page hébergée/ }).focus();
      await page.keyboard.press('Enter');
      assert.equal(await page.getByRole('button', { name: /Page hébergée/ }).getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: 'Thème sombre' }).click();
      assert.equal(await page.locator('.focus-page').getAttribute('data-mode'), 'dark');
      assert.equal(await page.locator('.st-card').first().evaluate(el => getComputedStyle(el).borderTopWidth), '1px');
      assert.ok(await activeSvg.locator('[data-scene-connectors] [data-scene-edge]').count() > 0, 'DS connectors rendered');
      assert.ok(await activeSvg.locator('[data-scene-occurrence]').count() > 0, 'DS nodes rendered');
      await page.getByRole('button', { name: 'Thème clair' }).click();
      const box = await activeSvg.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `DS diagram has non-zero rendered bounds`);
      assert.deepEqual(errors, [], 'no browser runtime errors');
      assert.deepEqual(network, [], 'no network requests');
      console.log(`${mobile ? `phone ${width}px` : "desktop"}: DS diagram, cards, keyboard, themes, offline OK`);
      await context.close();
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('presents all option sets with their question and resolves labels across sets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'focus-options-browser-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const question = doc.sections.find(s => s.kind === 'question');
    const set = doc.sections.find(s => s.kind === 'optionSet');
    question.recommendedAnswer = 'Ce choix facilite le partage et la lecture hors connexion.';
    const secondQuestion = { ...question, id: 'timing', targetRef: 'timing', question: 'Quand préparer le dossier ?',
      recommendedOptionId: 'today', recommendedAnswer: "Aujourd’hui, pour préparer la réunion." };
    const secondSet = { ...set, id: 'timing-options', targetRef: 'timing-options', questionId: 'timing', title: 'Calendrier',
      options: [{ ...set.options[0], id: 'today', targetRef: 'today', label: 'Aujourd’hui' },
        { ...set.options[1], id: 'later', targetRef: 'later', label: 'Demain' }] };
    const firstSet = { ...set, options: [set.options[0]] };
    const splitSet = { ...set, id: 'other-formats', targetRef: 'other-formats', options: [set.options[1]] };
    doc.sections = [doc.sections.find(s => s.kind === 'diagram'), question, secondQuestion, secondSet, firstSet, splitSet];
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html');
    writeFileSync(input, JSON.stringify(doc));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../dist/bin.js', import.meta.url)), 'focus', 'build', input, '-o', output], {
      encoding: 'utf8', cwd: root, env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
        XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'h2a') },
    });
    assert.equal(result.status, 0, result.stderr);
    browser = await chromium.launch({ headless: true, env: { ...process.env, XDG_RUNTIME_DIR: root } });
    const context = await browser.newContext({ offline: true, viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(output).href);
    await page.locator('[data-focus-diagram]').first().scrollIntoViewIfNeeded();
    await page.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg').waitFor({ state: 'visible' });
    await t.test('selection in one set is named in all sets of the same question', async () => {
      for (const label of ['Fichier portable', 'Page hébergée']) {
        await page.getByRole('button', { name: new RegExp(label) }).click();
        for (const id of ['formats', 'other-formats']) {
          assert.match(await page.locator(`#${id} .selection`).innerText(), new RegExp(`Sélection locale : ${label}\\.`));
        }
        assert.match(await page.locator('#timing-options .selection').innerText(), /Sélectionne une option/);
      }
    });
    await t.test('linked sets follow their question once regardless of input order', async () => {
      // The dossier opens with its diagram, so the option-set order is read after it.
      assert.deepEqual(await page.locator('.dossier-section').evaluateAll(nodes =>
        nodes.map(n => n.id).filter(id => id !== 'ecosystem')), ['format', 'formats', 'other-formats', 'timing', 'timing-options']);
      assert.equal(await page.locator('#formats').count(), 1);
      assert.equal(await page.locator('#other-formats').count(), 1);
    });
    await t.test('recommendation names its option once before the reason', async () => {
      assert.match(await page.locator('#format .recommendation').innerText(), /Fichier portable — Ce choix/);
      assert.equal((await page.locator('#timing .recommendation').innerText()).match(/Aujourd’hui/g).length, 1);
    });
    assert.deepEqual(errors, []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('the browser shows the build-time DS drawing of an embedded scene and never lays out a scene itself', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-no-views-browser-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const semantic = JSON.parse(readFileSync(new URL('../../../focus/tests/diagram-core-generic.fixture.json', import.meta.url), 'utf8'));
    doc.sections.find(s => s.kind === 'diagram').scene = semantic;
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html');
    writeFileSync(input, JSON.stringify(doc));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../dist/bin.js', import.meta.url)), 'focus', 'build', input, '-o', output], {
      encoding: 'utf8', cwd: root, env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
        XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'h2a') },
    });
    assert.equal(result.status, 0, result.stderr);
    const html = readFileSync(output, 'utf8');
    const block = /<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/.exec(html);
    const built = JSON.parse(block[1]);
    // A store that keeps only the built document and its build stamp injects no views.
    const inject = (name, payload) => {
      const file = join(root, name);
      writeFileSync(file, html.replace(block[0], () => `<script type="application/json" data-focus-document>${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`));
      return pathToFileURL(file).href;
    };
    // A store that keeps only the document and its build stamp has no drawing: the page says so
    // instead of laying out the scene with another engine.
    const withoutDrawings = inject('no-drawings.html', { document: built.document, build: built.build });
    browser = await chromium.launch({ headless: true, env: { ...process.env, XDG_RUNTIME_DIR: root } });
    const context = await browser.newContext({ offline: true, viewport: { width: 1366, height: 1000 } });
    const page = await context.newPage(), errors = [], network = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => { if (/^https?:/.test(req.url())) network.push(req.url()); });
    await page.goto(pathToFileURL(output).href);
    const activeSvg = page.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg');
    await activeSvg.waitFor({ state: 'visible' });
    assert.equal(await activeSvg.locator('g[data-scene-occurrence]').count(), Object.keys(semantic.entities).length);
    for (const entityId of Object.keys(semantic.entities)) {
      const node = activeSvg.locator(`g[data-scene-occurrence="occurrence:e.${entityId.slice('entity:'.length)}"]`);
      const box = await node.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${entityId} is not an empty 0x0 node`);
    }
    assert.equal(await page.locator('[role="alert"]').count(), 0);
    await page.goto(withoutDrawings);
    const alert = page.locator('[role="alert"]');
    await alert.waitFor({ timeout: 10000 });
    assert.match(await alert.innerText(), /Diagramme absent du fichier/);
    assert.equal(await page.locator('[data-focus-diagram] svg').count(), 0, 'no engine draws the scene in the page');
    assert.deepEqual(errors, [], 'no browser runtime errors');
    assert.deepEqual(network, [], 'no network requests');
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('artifact fragment renders at 390 and 800 px inside an artifact shell with a live DS diagram', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-artifact-shell-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const { buildFocusDossier } = await import('../../dist/focus-build.js');
    const fragment = buildFocusDossier(doc, { target: 'artifact' });
    assert.doesNotMatch(fragment.replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1</script>'), /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i);
    // Minimal artifact-shell stub: the host owns the document shell and the CSP.
    const shell = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shell</title></head><body><div class="artifact-panel" style="max-width:60rem;margin:0 auto">${fragment}</div></body></html>`;
    const file = join(root, 'shell.html');
    writeFileSync(file, shell);
    browser = await chromium.launch({ headless: true, env: { ...process.env, XDG_RUNTIME_DIR: root } });
    for (const width of [390, 800]) {
      const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(pathToFileURL(file).href);
      await page.locator('[data-focus-diagram]').first().scrollIntoViewIfNeeded();
      const active = page.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg');
      await active.waitFor({ state: 'visible' });
      assert.equal(await page.locator('h1').innerText(), doc.title);
      assert.equal(await page.locator('.focus-glossary summary').innerText(), 'Glossaire (1 terme)');
      assert.equal(await page.locator('.focus-glossary').evaluate(el => el.open), false);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no horizontal page overflow at ${width}px`);
      const box = await active.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `DS diagram has non-zero rendered bounds at ${width}px`);
      assert.ok(box.width <= width, `diagram keeps its natural size at ${width}px`);
      assert.deepEqual(errors, [], 'no browser runtime errors');
      await context.close();
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

// Owner regression « trop de marge sur le côté »: the DS Container owns the only side gutter
// (max-inline-size lg + 1rem padding), main only centers and pads vertically. A doubled gutter
// would put 16 px of main padding on top of the 16 px container gutter.
test('the DS container owns a single side gutter: main content is 358 px at 390 and 992 px at 1440', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const root = mkdtempSync(join(tmpdir(), 'focus-gutter-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const output = join(root, 'gutter.html');
    writeFileSync(output, buildFocusDossier(doc));
    browser = await chromium.launch({ headless: true });
    for (const [width, mainWidth] of [[390, 358], [1440, 992]]) {
      const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(pathToFileURL(output).href);
      await page.locator('main').waitFor();
      const measured = await page.evaluate(() => {
        const main = document.querySelector('main');
        const style = getComputedStyle(main);
        const box = main.getBoundingClientRect();
        const first = main.querySelector('.reading-meta');
        const gap = first.getBoundingClientRect().left - box.left;
        return { mainWidth: box.width, padLeft: style.paddingLeft, padRight: style.paddingRight, gap };
      });
      assert.equal(Math.round(measured.mainWidth), mainWidth, `${width}px viewport: DS lg content width`);
      assert.equal(measured.padLeft, '0px', `${width}px viewport: main adds no side padding`);
      assert.equal(measured.padRight, '0px', `${width}px viewport: main adds no side padding`);
      assert.ok(Math.abs(measured.gap) < 1, `${width}px viewport: text starts at the container edge (gap ${measured.gap})`);
      assert.deepEqual(errors, [], 'no browser runtime errors');
      await context.close();
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

// Untyped 4-step LR flowchart now renders as process@1 simple boxes (scale >= 0.9, TB on 390/800 and
// LR at 1.0 on 1440), while explicit diagramType "architecture" keeps reduced generic@1 cards.
test('the takeaway marker carried by legacy dossiers is not displayed', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const { withoutTakeawayMarker } = await import('../src/takeaway.js');
  assert.equal(withoutTakeawayMarker('En bref : le fichier suffit. Il se partage.'), 'Le fichier suffit. Il se partage.');
  assert.equal(withoutTakeawayMarker('In short: écrire court.\nEn bref :  Déjà en capitale.'), 'Écrire court.\nDéjà en capitale.');
  assert.equal(withoutTakeawayMarker('Fichier portable — En bref : il se lit hors connexion.'), 'Fichier portable — Il se lit hors connexion.');
  assert.equal(withoutTakeawayMarker('Le résumé, en bref : inchangé.'), 'Le résumé, en bref : inchangé.');
  assert.equal(withoutTakeawayMarker(undefined), undefined);
  const root = mkdtempSync(join(tmpdir(), 'focus-takeaway-'));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    for (const name of ['decision', 'evidence']) {
      const doc = JSON.parse(readFileSync(new URL(`./fixtures/renderer-parity/${name}.input.json`, import.meta.url), 'utf8'));
      // Fixtures and templates are clean since the requirement was dropped: inject one legacy marker.
      const prose = doc.sections.find(s => s.kind === 'prose');
      prose.markdown = `En bref : ${prose.markdown.charAt(0).toLowerCase()}${prose.markdown.slice(1)}`;
      const marked = JSON.stringify(doc).match(/En bref\s*:|In short:/g)?.length ?? 0;
      assert.equal(marked, 1, `${name}: the legacy marker was injected`);
      const html = buildFocusDossier(doc), output = join(root, `${name}.html`);
      assert.equal(html.match(/data-focus-document>([\s\S]*?)<\/script>/)[1].match(/En bref\s*:|In short:/g).length, marked,
        `${name}: the embedded document keeps every marker`);
      writeFileSync(output, html);
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, offline: true }), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(pathToFileURL(output).href);
      await page.locator('.dossier-section').first().waitFor();
      for (const details of await page.locator('details').all()) await details.evaluate(el => { el.open = true; });
      const text = await page.locator('body').innerText();
      assert.doesNotMatch(text, /En bref\s*:|In short:/, `${name}: no marker in the displayed text`);
      assert.match(await page.locator('p.prose').first().innerText(), /^\p{Lu}/u, `${name}: the takeaway sentence starts with a capital`);
      assert.deepEqual(errors, [], `${name}: the document still validates at load`);
      await page.close();
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('inlined theme CSS with :root and [data-theme] overrides ThemeProvider tokens offline under strict CSP', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const root = mkdtempSync(join(tmpdir(), 'focus-theme-browser-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const css = `:root, [data-theme="devmtl"] {\n  --st-semantic-surface-default: rgb(18, 24, 38);\n  --st-semantic-text-primary: rgb(245, 247, 250);\n}\n`;
    const html = buildFocusDossier(doc, { themeCss: css, themeId: 'devmtl' });
    const output = join(root, 'devmtl.html');
    writeFileSync(output, html);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage(), errors = [], cspViolations = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations = (window.__cspViolations || []);
        window.__cspViolations.push(`${e.violatedDirective}:${e.blockedURI}`);
      });
    });
    await page.goto(pathToFileURL(output).href);
    await page.locator('.focus-page').waitFor({ state: 'visible' });
    const observed = await page.evaluate(() => {
      const pageEl = document.querySelector('.focus-page');
      const style = getComputedStyle(pageEl);
      return {
        rootTheme: document.documentElement.getAttribute('data-theme'),
        bg: style.backgroundColor,
        color: style.color,
        violations: window.__cspViolations || [],
      };
    });
    cspViolations.push(...observed.violations);
    assert.equal(observed.rootTheme, 'devmtl');
    assert.equal(observed.bg, 'rgb(18, 24, 38)');
    assert.equal(observed.color, 'rgb(245, 247, 250)');
    assert.deepEqual(cspViolations, []);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('artifact target with <body> and <script> comments in theme CSS keeps scripts inert and applies tokens in host shell', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const root = mkdtempSync(join(tmpdir(), 'focus-theme-artifact-browser-'));
  let browser;
  try {
    const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
    const css = [
      '/* <body> */',
      '/* <script>window.__injected = "theme-css-script-ran"</script> */',
      ':root{--st-semantic-feedback-info:#4a4f8f;--st-semantic-surface-default:rgb(18, 24, 38)}',
    ].join('\n');
    const fragment = buildFocusDossier(doc, { target: 'artifact', themeCss: css, themeId: 'devmtl' });
    const shell = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Artifact Host</title></head><body>${fragment}</body></html>`;
    const output = join(root, 'artifact-shell.html');
    writeFileSync(output, shell);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(output).href);
    await page.locator('.focus-page').waitFor({ state: 'visible' });
    const observed = await page.evaluate(() => {
      const pageEl = document.querySelector('.focus-page');
      return {
        injected: window.__injected ?? null,
        themeCount: document.querySelectorAll('style[data-focus-theme]').length,
        info: getComputedStyle(pageEl).getPropertyValue('--st-semantic-feedback-info').trim(),
        bg: getComputedStyle(pageEl).backgroundColor,
      };
    });
    assert.equal(observed.injected, null);
    assert.equal(observed.themeCount, 1);
    assert.equal(observed.info, '#4a4f8f');
    assert.equal(observed.bg, 'rgb(18, 24, 38)');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a Mermaid workflow uses the desktop column with centred 16:9 cards', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
  const section = doc.sections.find(s => s.kind === 'diagram');
  section.source = 'flowchart LR\na["Préparer"]\nb["Vérifier"]\nc["Corriger"]\nd["Publier"]\na -->|puis| b\nb -->|puis| c\nc -->|puis| d';
  const html = buildFocusDossier(doc);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
    await page.setContent(html);
    const svg = page.locator('#ecosystem .focus-diagram-expanded > .focus-diagram-view:visible > svg');
    await svg.waitFor();
    const metrics = await svg.evaluate(el => ({
      width: el.getBoundingClientRect().width,
      column: el.closest('figure').clientWidth,
      scale: el.getScreenCTM().a,
      cards: [...el.querySelectorAll('.st-diagramProcessBox')].map(card => {
        const face = card.querySelector('rect').getBoundingClientRect();
        const title = card.querySelector('text:not([data-process-step-badge])').getBoundingClientRect();
        return { x: face.x, y: face.y, ratio: face.width / face.height,
          centre: Math.abs(title.x + title.width / 2 - face.x - face.width / 2),
          icons: card.querySelectorAll('[data-diagram-icon]').length };
      }),
    }));
    assert.equal(metrics.cards.length, 4);
    assert.ok(metrics.width >= metrics.column * 0.9, JSON.stringify(metrics));
    assert.ok(metrics.scale >= 0.8 && metrics.scale <= 1.25, JSON.stringify(metrics));
    for (const [i, card] of metrics.cards.entries()) {
      if (i) assert.ok(card.x > metrics.cards[i - 1].x, JSON.stringify(metrics));
      assert.ok(Math.abs(card.y - metrics.cards[0].y) < 1, JSON.stringify(metrics));
      assert.ok(Math.abs(card.ratio - 16 / 9) < 0.02, JSON.stringify(card));
      assert.ok(card.centre < 1, JSON.stringify(card));
      assert.equal(card.icons, 0);
    }
  } finally { await browser.close(); }
});

test('the comment field uses informal French and lines up with its label in the body font', async () => {
  const { buildFocusDossier } = await import('../../dist/focus-build.js');
  const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, offline: true });
    await page.setContent(buildFocusDossier(doc));
    const field = page.getByRole('textbox', { name: /Commentaire pour/ }).first();
    assert.equal(await field.getAttribute('placeholder'), 'Précise ta réponse en une phrase.');
    await field.fill('Une précision');
    assert.match(await page.locator('.comment-pending').innerText(), /^Sélectionne une option/);
    const { labelLeft, fieldLeft, labelBottom, fieldTop, font, bodyFont } = await field.evaluate(el => {
      const range = document.createRange();
      range.selectNode(el.labels[0].firstChild);
      const label = range.getBoundingClientRect();
      const field = el.getBoundingClientRect();
      return { labelLeft: label.left, fieldLeft: field.left, labelBottom: label.bottom, fieldTop: field.top,
        font: getComputedStyle(el, '::placeholder').fontFamily, bodyFont: getComputedStyle(document.body).fontFamily };
    });
    assert.ok(Math.abs(labelLeft - fieldLeft) < 1);
    assert.ok(fieldTop >= labelBottom);
    assert.equal(font, bodyFont);
  } finally { await browser.close(); }
});
