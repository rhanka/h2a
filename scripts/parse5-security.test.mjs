import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// GHSA-wp8c-jm64-5g84 / CVE-2026-133245: parse5 < 8.1.1 throws RangeError on
// two consecutive low surrogates. Engram pins parse5 7.3.0; the root override
// forces the patched 8.1.1 for the engram subtree only.
const rootManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lockfile = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

test('root override pins the engram parse5 subtree to the patched release', () => {
  assert.deepEqual(rootManifest.overrides, { '@sentropic/engram': { parse5: '8.1.1' } });
  assert.equal(lockfile.packages['node_modules/parse5']?.version, '8.1.1');
  assert.equal(lockfile.packages['node_modules/entities']?.version, '9.0.0');
});

test('installed parse5 parses ordinary documents and fragments', async () => {
  const installed = JSON.parse(readFileSync(new URL('../node_modules/parse5/package.json', import.meta.url), 'utf8'));
  assert.equal(installed.version, '8.1.1');
  const { parse, parseFragment, serialize } = await import('parse5');
  const doc = parse('<!DOCTYPE html><html><head><title>T</title></head><body><noscript><p>Hi</p></noscript><div>Text</div></body></html>');
  const html = doc.childNodes.find((node) => node.tagName === 'html');
  assert.ok(html);
  assert.match(serialize(html), /<div>Text<\/div>/);
  const fragment = parseFragment('<p>Hi &amp; bye</p>', { scriptingEnabled: false });
  assert.equal(fragment.childNodes[0]?.tagName, 'p');
  assert.equal(fragment.childNodes[0]?.childNodes[0]?.value, 'Hi & bye');
});

test('installed parse5 does not throw on the GHSA low-surrogate payload', async () => {
  const { parse, parseFragment } = await import('parse5');
  const payload = `<p>${String.fromCharCode(0xdc00, 0xdc00)}</p>`;
  assert.doesNotThrow(() => parse(payload));
  assert.doesNotThrow(() => parseFragment(payload, { scriptingEnabled: false }));
});
