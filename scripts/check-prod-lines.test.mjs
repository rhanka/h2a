// Tests for scripts/check-prod-lines.mjs (increment A0, ticket #826).
// Run: node --test scripts/check-prod-lines.test.mjs (wired in CI, zero-python job style).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scopedMkdtemp } from '../packages/h2a-runtime/src/scoped-temp.mjs';
import {
  MAX_PRODUCTION_LINES,
  evaluate,
  isProductionPath,
  parseNumstatZ,
} from './check-prod-lines.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'check-prod-lines.mjs');

const PRODUCTION = [
  'packages/h2a/src/admission.js',
  'packages/h2a-runtime/src/central/guard.ts',
  'apps/control-plane/src/routes/x.ts',
  'scripts/check-prod-lines.mjs',
  'scripts/some-tool.mjs',
  '.github/workflows/ci.yml',
  'packages/h2a/bin/cli.js',
  'src\\win\\path.js',
  'packages/focus/src/index.ts',
];

const EXCLUDED = [
  // tests
  'packages/h2a/test/send.test.js',
  'packages/h2a-runtime/src/host.test.ts',
  'apps/control-plane/src/index.spec.ts',
  'scripts/check-prod-lines.test.mjs',
  'scripts/check-no-python.test.mjs',
  'test/helper.js',
  'packages/x/tests/helper.js',
  'src/__tests__/x.js',
  'scripts/test-harness.mjs',
  'src/foo-test.js',
  'src/test_foo.js',
  '__snapshots__/x.snap',
  'src/__snapshots__/x.snap',
  // fixtures
  'packages/x/tests/fixtures/data.json',
  'packages/h2a-runtime/src/fixtures/a.txt',
  'src/__fixtures__/a.json',
  'fixtures/data.json',
  // docs
  'README.md',
  'docs/ci-job-budget.md',
  'packages/x/README.md',
  'docs/plan/note.markdown',
  'docs/page.mdx',
  'docs/spec.rst',
  'docs/uat/probe.sh',
  // generated bundles and build output
  'packages/x/dist/index.js',
  'apps/x/build/app.js',
  'packages/h2a/src/vendor/harness/x.js',
  'vendor/lib.js',
  'src/generated/proto.ts',
  'web/app.min.js',
  'web/app.min.css',
  'web/app.js.map',
  'web/app.bundle.js',
  'src/proto.generated.ts',
  'package-lock.json',
  'packages/x/package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'tsconfig.tsbuildinfo',
  'node_modules/dep/index.js',
  'coverage/lcov.info',
  // generated focus-vendor copy of packages/focus/src
  'packages/track/src/focus-vendor/index.ts',
];

describe('isProductionPath', () => {
  for (const p of PRODUCTION) {
    it(`counts ${p}`, () => assert.equal(isProductionPath(p), true, p));
  }
  for (const p of EXCLUDED) {
    it(`excludes ${p}`, () => assert.equal(isProductionPath(p), false, p));
  }
  it('normalizes a leading ./ and rejects empty paths', () => {
    assert.equal(isProductionPath('./src/a.js'), true);
    assert.equal(isProductionPath(''), false);
  });
});

describe('parseNumstatZ', () => {
  it('parses additions, binary rows and renames (destination path)', () => {
    const text = [
      '3\t1\tsrc/a.js', '',
      '-\t-\tassets/logo.png', '',
      '0\t0\t', 'old name.js', 'new name.js', '',
      '2\t0\tsp ace.js', '',
    ].join('\0');
    assert.deepEqual(parseNumstatZ(text), [
      { path: 'src/a.js', oldPath: null, additions: 3 },
      { path: 'assets/logo.png', oldPath: null, additions: 0 },
      { path: 'new name.js', oldPath: 'old name.js', additions: 0 },
      { path: 'sp ace.js', oldPath: null, additions: 2 },
    ]);
  });
  it('parses empty output as no entries', () => {
    assert.deepEqual(parseNumstatZ(''), []);
  });
});

describe('evaluate', () => {
  const entries = [
    { path: 'src/a.js', additions: 100 },
    { path: 'src/b.js', additions: 50 },
    { path: 'src/c.test.js', additions: 999 },
    { path: 'docs/x.md', additions: 999 },
    { path: 'src/fixtures/x.json', additions: 999 },
    { path: 'web/x.min.js', additions: 999 },
  ];
  it('sums production additions only, at the 150 limit exactly it passes', () => {
    const r = evaluate(entries);
    assert.equal(r.limit, 150);
    assert.equal(r.total, 150);
    assert.equal(r.ok, true);
    assert.deepEqual(r.files.map((f) => f.path), ['src/a.js', 'src/b.js']);
  });
  it('one production line above the limit fails', () => {
    const r = evaluate([...entries, { path: 'src/d.js', additions: 1 }]);
    assert.equal(r.total, 151);
    assert.equal(r.ok, false);
  });
  it('exports the design limit of 150', () => {
    assert.equal(MAX_PRODUCTION_LINES, 150);
  });
});

describe('CLI against a throwaway git lab', () => {
  function git(cwd, args) {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  }
  function labWith(baseFiles, headFiles) {
    const lab = scopedMkdtemp('check-prod-lines-', process.cwd(), 'tests');
    git(lab, ['init', '-q', '-b', 'main']);
    for (const [p, n] of baseFiles) {
      mkdirSync(join(lab, dirname(p)), { recursive: true });
      writeFileSync(join(lab, p), 'base\n'.repeat(Math.max(n, 1)));
    }
    git(lab, ['add', '-A']);
    git(lab, ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid', 'commit', '-qm', 'base']);
    const base = git(lab, ['rev-parse', 'HEAD']);
    for (const [p, lines] of headFiles) {
      mkdirSync(join(lab, dirname(p)), { recursive: true });
      writeFileSync(join(lab, p), `${lines}\n`.repeat(1) + 'x\n'.repeat(lines - 1));
    }
    git(lab, ['add', '-A']);
    git(lab, ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid', 'commit', '-qm', 'head']);
    return { lab, base };
  }
  function run(lab, args) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: lab, encoding: 'utf8' });
  }
  function writeLines(lab, p, content) {
    mkdirSync(join(lab, dirname(p)), { recursive: true });
    writeFileSync(join(lab, p), content);
  }
  function commitAll(lab, message) {
    git(lab, ['add', '-A']);
    git(lab, ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid', 'commit', '-qm', message]);
    return git(lab, ['rev-parse', 'HEAD']);
  }
  function renameLab(from, to, lines) {
    const lab = scopedMkdtemp('check-prod-lines-', process.cwd(), 'tests');
    git(lab, ['init', '-q', '-b', 'main']);
    writeLines(lab, from, 'x\n'.repeat(lines));
    const base = commitAll(lab, 'base');
    mkdirSync(join(lab, dirname(to)), { recursive: true });
    git(lab, ['mv', from, to]);
    commitAll(lab, 'rename');
    return { lab, base };
  }

  it('passes at exactly 150 production lines, ignoring tests and docs', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 150], ['src/a.test.js', 400], ['docs/n.md', 400]],
    );
    try {
      const r = run(lab, ['--base', base]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /150/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails above 150 production lines', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 151]],
    );
    try {
      const r = run(lab, ['--base', base]);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stdout + r.stderr, /151/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails closed (exit 2) on an unknown base and on unknown flags', () => {
    const { lab } = labWith([['src/a.js', 1]], [['src/a.js', 2]]);
    try {
      assert.equal(run(lab, ['--base', 'no-such-ref']).status, 2);
      assert.equal(run(lab, ['--bogus']).status, 2);
      assert.equal(run(lab, ['--limit', '0']).status, 2);
      assert.equal(run(lab, ['--limit', 'abc']).status, 2);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('counts from the merge-base (three-dot): diverging target changes do not count', () => {
    const lab = scopedMkdtemp('check-prod-lines-', process.cwd(), 'tests');
    git(lab, ['init', '-q', '-b', 'main']);
    writeLines(lab, 'src/a.js', 'x\n'.repeat(200));
    commitAll(lab, 'ancestor');
    const ancestor = git(lab, ['rev-parse', 'HEAD']);
    // Target branch diverges: shrinking a.js would read as +200 added lines
    // on a direct base..head diff, but the PR itself only adds 10 lines.
    writeLines(lab, 'src/a.js', 'm\n');
    const baseTip = commitAll(lab, 'main advances');
    git(lab, ['checkout', '-q', ancestor]);
    writeLines(lab, 'src/b.js', 'y\n'.repeat(10));
    const headTip = commitAll(lab, 'pr');
    try {
      const r = run(lab, ['--base', baseTip, '--head', headTip]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /added: 10/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('counts every destination line when a rename moves an excluded file into production', () => {
    const { lab, base } = renameLab('fixtures/seed.txt', 'src/seed.js', 200);
    try {
      const r = run(lab, ['--base', base]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /200/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('does not penalize a rename between production files', () => {
    const { lab, base } = renameLab('src/old.js', 'src/new.js', 200);
    try {
      const r = run(lab, ['--base', base]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /added: 0/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
});
