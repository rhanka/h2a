import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { centralHeapFlag } from '../src/runtime/handover/launch.js';
import { centralDaemonEnvironment } from '../dist/runtime/mcp-central-start.js';

const flagOf = (value) => centralHeapFlag(value === undefined ? {} : { H2A_CENTRAL_MAX_OLD_SPACE_MB: value });
const source = (name) => fs.readFileSync(new URL(`../src/runtime/${name}`, import.meta.url), 'utf8');

test('central heap flag defaults to 1024 MB when the variable is unset or empty', () => {
  for (const environment of [undefined, {}, { H2A_CENTRAL_MAX_OLD_SPACE_MB: '' }, { H2A_CENTRAL_MAX_OLD_SPACE_MB: '  ' }]) {
    assert.deepEqual(centralHeapFlag(environment), { flag: '--max-old-space-size=1024', invalid: undefined });
  }
});

test('central heap flag takes a valid override, bounds included', () => {
  for (const [value, expected] of [['256', 256], ['2048', 2048], ['4096', 4096], [' 768 ', 768]]) {
    assert.deepEqual(flagOf(value), { flag: `--max-old-space-size=${expected}`, invalid: undefined });
  }
});

test('central heap flag falls back to 1024 MB and reports an out-of-range or garbage value', () => {
  for (const value of ['255', '4097', '0', '-512', '99999999999', '1024.5', '1e3', '0x400', '512M', 'lots', '1024 --inspect']) {
    assert.deepEqual(flagOf(value), { flag: '--max-old-space-size=1024', invalid: value });
  }
});

test('central heap flag stays accepted by the managed launcher and image execution profiles', () => {
  const image = /^--max-old-space-size=[0-9]+$/, launcher = /^(?:--max-old-space-size=[0-9]+\s*)+$/;
  assert.ok(source('upgrade/image-execution.js').includes(`const memory = ${image};`));
  assert.ok(source('upgrade/managed-launcher.js').includes(`!${launcher}.test(options)`));
  for (const value of [undefined, '256', '4096', 'garbage', '1024 --inspect']) {
    const { flag } = flagOf(value);
    assert.match(flag, image);
    assert.match(flag, launcher);
  }
});

test('central daemon environment carries the heap variable to handover successors', () => {
  assert.equal(centralDaemonEnvironment({ H2A_CENTRAL_MAX_OLD_SPACE_MB: '2048', UNRELATED: '1' }).H2A_CENTRAL_MAX_OLD_SPACE_MB, '2048');
});
