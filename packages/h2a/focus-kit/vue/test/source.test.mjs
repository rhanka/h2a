import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parse, compileScript } from '@vue/compiler-sfc';

test('all application templates compile as Vapor without handwritten render functions', () => {
  for (const filename of ['App.vue', 'Canvas.vue', 'Citation.vue', 'Evidence.vue', 'SourceViewer.vue', 'Prose.vue', 'InlineProse.vue']) {
    const source = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
    const { descriptor, errors } = parse(source, { filename });
    assert.deepEqual(errors, []); assert.equal(descriptor.vapor, true);
    assert.doesNotMatch(source, /\bh\s*\(|v-html/);
    const compiled = compileScript(descriptor, { id: filename, inlineTemplate: true });
    assert.match(compiled.content, /__vapor: true/);
  }
});
