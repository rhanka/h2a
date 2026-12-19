import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium } from '../node_modules/playwright/index.mjs';
import { buildFocusDossier } from '../../dist/focus-build.js';
import { checkFocusArtifact } from '../validator.mjs';
import { evidenceFixture } from './evidence-fixtures.mjs';

// Pages resolves stable comment anchors strictly through [data-anchor-id] inside a sandboxed
// iframe; every manifest anchor must therefore resolve to exactly one rendered element.
const decision = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
const cases = [['decision', decision], ['evidence', evidenceFixture()]];
const FAMILIES = ['section', 'option', 'source', 'citation', 'evidenceGroup', 'annex'];

async function serve(html) {
  const parent = '<!doctype html><title>pages fixture</title><iframe sandbox="allow-scripts allow-same-origin" src="/index.html"></iframe>';
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/index.html' ? html : parent);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

test('should resolve every manifest anchor via data-anchor-id in a sandboxed iframe for both renderers', async () => {
  const families = new Set();
  const browser = await chromium.launch({ headless: true });
  try {
    for (const renderer of ['svelte', 'vue']) {
      for (const [name, doc] of cases) {
        const checked = checkFocusArtifact(doc);
        assert.equal(checked.ok, true, `${name} fixture must validate`);
        checked.anchors.forEach(anchor => families.add(anchor.family));
        const { server, url } = await serve(buildFocusDossier(doc, { renderer }));
        try {
          const page = await browser.newPage();
          await page.goto(url);
          const frame = page.frames().find(f => f.url().endsWith('/index.html'));
          assert.ok(frame, 'sandboxed iframe loaded');
          await frame.waitForSelector('.focus-page');
          const counts = await frame.evaluate(ids => ids.map(id =>
            [id, document.querySelectorAll(`[data-anchor-id="${CSS.escape(id)}"]`).length]), checked.anchors.map(a => a.id));
          assert.deepEqual(counts.filter(([, n]) => n !== 1), [], `${renderer}/${name}: anchors not resolved exactly once`);
          await page.close();
        } finally { server.close(); }
      }
    }
  } finally { await browser.close(); }
  assert.deepEqual(FAMILIES.filter(f => !families.has(f)), [], 'all six anchor families are exercised');
});
