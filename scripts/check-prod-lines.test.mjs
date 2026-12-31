// Tests for scripts/check-prod-lines.mjs (increment A0, ticket #826).
// Run: node --test scripts/check-prod-lines.test.mjs (wired in CI, zero-python job style).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scopedMkdtemp } from '../packages/h2a-runtime/src/scoped-temp.mjs';
import {
  DEFAULT_EXEMPTIONS_PATH,
  MAX_PRODUCTION_LINES,
  evaluate,
  findExemption,
  isProductionPath,
  loadExemptions,
  parseNumstatZ,
} from './check-prod-lines.mjs';
import { createHash } from 'node:crypto';
import { readNumstatZ } from './prod-lines-diff.mjs';
import * as diff from './prod-lines-diff.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'check-prod-lines.mjs');
// Fixture-side Git blob SHA-1 (`git hash-object` without filters), independent of the checker exports.
const gitBlobSha = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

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

describe('readNumstatZ (G1a strict Git stream)', () => {
  it('reads rich rows: spaces, tabs, newlines, renames and agreeing binary columns', () => {
    const text = ['3\t1\tsrc/sp ace.js', '2\t0\tsrc/t\tab.js', '1\t4\tsrc/new\nline.js',
      '-\t-\tassets/logo.png', '5\t2\t', 'old\tname.js', 'new\nname.js', ''].join('\0');
    assert.deepEqual(readNumstatZ(text), [
      { path: 'src/sp ace.js', oldPath: null, additions: 3, deletions: 1, binary: false },
      { path: 'src/t\tab.js', oldPath: null, additions: 2, deletions: 0, binary: false },
      { path: 'src/new\nline.js', oldPath: null, additions: 1, deletions: 4, binary: false },
      { path: 'assets/logo.png', oldPath: null, additions: 0, deletions: 0, binary: true },
      { path: 'new\nname.js', oldPath: 'old\tname.js', additions: 5, deletions: 2, binary: false },
    ]);
    assert.deepEqual(readNumstatZ(''), []);
  });
  const malformed = {
    'truncated record (no terminating NUL)': '3\t1\tsrc/a.js',
    'truncated after a full record': '3\t1\tsrc/a.js\x002\t0\tsrc/b',
    'interior empty record': '3\t1\tsrc/a.js\0\x002\t0\tsrc/b.js\0',
    'separator padding': '3\t1\tsrc/a.js\0\0',
    'lone NUL': '\0',
    'non-numeric count': 'x\t1\tsrc/a.js\0',
    'missing path column': '3\t1\0',
    'binary additions only': '-\t1\tsrc/a.bin\0',
    'binary deletions only': '1\t-\tsrc/a.bin\0',
    'overflowing additions': '9007199254740993\t0\tsrc/a.js\0',
    'overflowing deletions': '0\t99999999999999999999\tsrc/a.js\0',
    'missing rename destination': '0\t0\t\0old.js\0',
    'empty rename destination': '0\t0\t\0old.js\0\0',
    'empty rename source': '0\t0\t\0\0new.js\0',
  };
  for (const [name, text] of Object.entries(malformed)) {
    it(`rejects ${name}`, () => assert.throws(() => readNumstatZ(text), /numstat/));
  }
});

describe('parseNumstatZ compatibility wrapper (G1a)', () => {
  it('projects exactly { path, oldPath, additions } with no rich fields', () => {
    const rows = parseNumstatZ('1\t2\tsrc/a.js\0-\t-\tb.png\0');
    assert.deepEqual(rows.map((r) => Object.keys(r)), [['path', 'oldPath', 'additions'], ['path', 'oldPath', 'additions']]);
  });
  for (const text of ['x\t1\tsrc/a.js\0', '-\t1\tsrc/a.bin\0', '0\t0\t\0old.js\0', '3\t1\tsrc/a.js']) {
    it(`throws on malformed nonempty input ${JSON.stringify(text)}`, () => assert.throws(() => parseNumstatZ(text), /numstat/));
  }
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

  it('exits 2 when the Git numstat stream is malformed or padded (strict CLI input, G1a)', () => {
    const { lab, base } = labWith([['src/a.js', 1]], [['src/a.js', 2]]);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const shimDir = join(lab, 'shim');
    mkdirSync(shimDir);
    try {
      for (const stream of ['9\\t0\\tsrc/a.js\\0\\0', 'x\\t0\\tsrc/a.js\\0', '-\\t9\\tsrc/a.js\\0']) {
        writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nif [ "$1" = diff ]; then printf '%b' '${stream}'; exit 0; fi\nexec "${realGit}" "$@"\n`);
        chmodSync(join(shimDir, 'git'), 0o755);
        const r = spawnSync(process.execPath, [SCRIPT, '--base', base], {
          cwd: lab, encoding: 'utf8', env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
        });
        assert.equal(r.status, 2, `${stream}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /numstat/);
      }
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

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

  it('warns (::warning::) and passes above 150 production lines (D1 advisory-commit)', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 151]],
    );
    try {
      const r = run(lab, ['--base', base]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Production lines added: 151 \(limit 150\)/);
      assert.match(r.stderr, /::warning::Commit [0-9a-f]{12} adds 151 production lines \(limit 150, \+1\); split the commit \(ticket rhanka\/h2a#826, G0\)\./);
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
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /200/);
      assert.match(r.stderr, /::warning::Commit [0-9a-f]{12} adds 200 production lines/);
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

  function writeExemptions(lab, exemptions) {
    const file = join(lab, 'exemptions.json');
    writeFileSync(file, JSON.stringify({ exemptions }, null, 2));
    return file;
  }

  function exemptionEntry(headSha, overrides = {}) {
    return {
      pr: 1019,
      lot: 'CLI1',
      headSha,
      paths: ['src/a.js', 'src/b.js'],
      ceiling: 200,
      review: 'review-test Astra GO pending exemption',
      ...overrides,
    };
  }

  it('passes and prints an audit line on an exact PR, SHA, path-set and ceiling match', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 120], ['src/b.js', 80]],
    );
    try {
      const head = git(lab, ['rev-parse', 'HEAD']);
      const file = writeExemptions(lab, [exemptionEntry(head)]);
      const r = run(lab, ['--base', base, '--head', head, '--pr', '1019', '--exemptions', file]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Exemption applied:/);
      assert.match(r.stdout, /PR #1019/);
      assert.match(r.stdout, /CLI1/);
      assert.match(r.stdout, new RegExp(head));
      assert.match(r.stdout, /200\/200/);
      assert.match(r.stdout, /review-test Astra GO pending exemption/);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('does not apply exemption and warns for another PR number even when SHA, paths and count match', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 120], ['src/b.js', 80]],
    );
    try {
      const head = git(lab, ['rev-parse', 'HEAD']);
      const file = writeExemptions(lab, [exemptionEntry(head)]);
      const r = run(lab, ['--base', base, '--head', head, '--pr', '1020', '--exemptions', file]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /Exemption applied:/);
      assert.match(r.stderr, /::warning::Commit /);
      const noPr = run(lab, ['--base', base, '--head', head, '--exemptions', file]);
      assert.equal(noPr.status, 0, noPr.stdout + noPr.stderr);
      assert.doesNotMatch(noPr.stdout, /Exemption applied:/);
      assert.match(noPr.stderr, /::warning::Commit /);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('does not apply exemption and warns for another head SHA even when PR, paths and count match', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 120], ['src/b.js', 80]],
    );
    try {
      const approvedHead = git(lab, ['rev-parse', 'HEAD']);
      writeLines(lab, 'docs/note.md', 'extra commit changes SHA\n');
      const newHead = commitAll(lab, 'docs touch');
      assert.notEqual(newHead, approvedHead);
      const file = writeExemptions(lab, [exemptionEntry(approvedHead)]);
      const r = run(lab, ['--base', base, '--head', newHead, '--pr', '1019', '--exemptions', file]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /Exemption applied:/);
      assert.match(r.stderr, /::warning::Commit /);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('does not apply exemption and warns when an extra production path is added even under the ceiling', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 100], ['src/b.js', 80], ['src/c.js', 10]],
    );
    try {
      const head = git(lab, ['rev-parse', 'HEAD']);
      const file = writeExemptions(lab, [exemptionEntry(head, { ceiling: 200 })]);
      const r = run(lab, ['--base', base, '--head', head, '--pr', '1019', '--exemptions', file]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /Exemption applied:/);
      assert.match(r.stderr, /::warning::Commit /);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('does not apply exemption and warns when the counted production lines exceed the entry ceiling', () => {
    const { lab, base } = labWith(
      [['src/a.js', 1]],
      [['src/a.js', 121], ['src/b.js', 80]],
    );
    try {
      const head = git(lab, ['rev-parse', 'HEAD']);
      const file = writeExemptions(lab, [exemptionEntry(head, { ceiling: 200 })]);
      const r = run(lab, ['--base', base, '--head', head, '--pr', '1019', '--exemptions', file]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /Exemption applied:/);
      assert.match(r.stderr, /::warning::Commit /);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('fails closed (exit 2) on invalid --pr or malformed exemptions file', () => {
    const { lab, base } = labWith([['src/a.js', 1]], [['src/a.js', 2]]);
    try {
      assert.equal(run(lab, ['--base', base, '--pr', '0']).status, 2);
      assert.equal(run(lab, ['--base', base, '--pr', 'abc']).status, 2);
      const bad = join(lab, 'bad.json');
      writeFileSync(bad, '{"exemptions":[{"pr":1019,"headSha":"short"}]}');
      assert.equal(run(lab, ['--base', base, '--pr', '1019', '--exemptions', bad]).status, 2);
      assert.equal(run(lab, ['--base', base, '--exemptions', join(lab, 'missing.json')]).status, 2);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  // C4a: the locked `--ci` entrypoint (fixed 150, event-verified inputs).
  // r3 amendment: --base is B, the first parent of the event merge M (GITHUB_SHA);
  // the event base E is audit-only and may differ from B once main has moved.
  const REPO = 'example-org/fixture-repo';
  const ID = ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid'];
  function commitTree(lab, parents, tree = parents[parents.length - 1] ?? 'HEAD') {
    const treeSha = git(lab, ['rev-parse', `${tree}^{tree}`]);
    return git(lab, [...ID, 'commit-tree', treeSha, ...parents.flatMap((p) => ['-p', p]), '-m', 'merge']);
  }
  function ciLab(lines) {
    const { lab, base } = labWith([['src/a.js', 1]], lines);
    const head = git(lab, ['rev-parse', 'HEAD']);
    const merge = commitTree(lab, [base, head]);
    git(lab, ['checkout', '-q', '--detach', base]);
    return { lab, base, head, merge };
  }
  function eventFile(lab, { base, head, pr, ref = 'main', repo = REPO }) {
    const file = join(lab, 'event.json');
    const pullRequest = { number: pr, base: { sha: base, ref, repo: { full_name: repo } }, head: { sha: head } };
    writeFileSync(file, JSON.stringify({ pull_request: pullRequest }));
    return file;
  }
  function runCi(lab, args, event, { sha, script = SCRIPT, repo = REPO, cwd = lab } = {}) {
    const env = {
      ...process.env, GITHUB_BASE_SHA: '', PROD_LINES_BASE: '', GITHUB_EVENT_PATH: event ?? '',
      GITHUB_SHA: sha ?? '', GITHUB_REPOSITORY: repo ?? '',
    };
    return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env });
  }
  // G3: B's trusted policy pins B's exemptions blob; a reviewed edit updates both together.
  function pinGate(dir, entries, pin, space) {
    const text = JSON.stringify({ exemptions: entries }, null, space);
    const policy = readFileSync(join(HERE, 'prod-lines-policy.mjs'), 'utf8');
    const pinned = policy.replace(/EXEMPTIONS_BLOB = '[0-9a-f]{40}'/, `EXEMPTIONS_BLOB = '${pin ?? gitBlobSha(Buffer.from(text))}'`);
    writeLines(dir, 'gate/prod-lines-policy.mjs', pinned);
    writeLines(dir, 'gate/prod-lines-exemptions.json', text);
  }
  function copyGate(dir, entries) {
    writeLines(dir, 'gate/check-prod-lines.mjs', readFileSync(SCRIPT, 'utf8'));
    writeLines(dir, 'gate/prod-lines-diff.mjs', readFileSync(join(HERE, 'prod-lines-diff.mjs'), 'utf8'));
    pinGate(dir, entries);
    return join(dir, 'gate', 'check-prod-lines.mjs');
  }

  it('--ci passes at 150 and warns (non-blocking) at 151 with event-verified base, head and PR (legacy E = B)', () => {
    for (const [n, warns] of [[150, false], [151, true]]) {
      const { lab, base, head, merge } = ciLab([['src/a.js', n]]);
      try {
        const ev = eventFile(lab, { base, head, pr: 7 });
        const r = runCi(lab, ['--ci', '--base', base, '--head', head, '--pr', '7'], ev, { sha: merge });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, new RegExp(`added: ${n} \\(limit 150\\)`));
        if (warns) assert.match(r.stderr, /::warning::Commit [0-9a-f]{12} adds 151 production lines/);
        else assert.doesNotMatch(r.stderr, /::warning::/);
      } finally { rmSync(lab, { recursive: true, force: true }); }
    }
  });

  it('--ci rejects overrides, duplicates, missing inputs, unknown flags and event mismatches with exit 2', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 200]]);
    try {
      const ev = eventFile(lab, { base, head, pr: 7 });
      const ok = ['--base', base, '--head', head, '--pr', '7'];
      const exFile = writeExemptions(lab, [exemptionEntry(head, { pr: 7, paths: ['src/a.js'], ceiling: 300 })]);
      const cases = [
        [...ok, '--limit', '300'],
        [...ok, '--exemptions', exFile],
        [...ok, '--base', base],
        [...ok, '--ci'],
        [...ok, '--bogus', 'x'],
        ['--base', base, '--head', head],
        ['--base', base, '--pr', '7'],
        ['--head', head, '--pr', '7'],
        ['--base', 'main', '--head', head, '--pr', '7'],
        ['--base', base, '--head', head, '--pr', '0'],
        ['--base', base, '--head', head, '--pr', '8'],
      ];
      for (const args of cases) {
        const r = runCi(lab, ['--ci', ...args], ev, { sha: merge });
        assert.equal(r.status, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
        assert.doesNotMatch(r.stdout, /Production lines added/, args.join(' '));
      }
      const badEvents = [
        { base, head: base, pr: 7 },
        { base: 'main', head, pr: 7 },
        { base, head, pr: 7, ref: 'develop' },
        { base, head, pr: 7, repo: 'example-org/fork' },
      ];
      for (const bad of badEvents) {
        const r = runCi(lab, ['--ci', ...ok], eventFile(lab, bad), { sha: merge });
        assert.equal(r.status, 2, `event ${JSON.stringify(bad)}\n${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /do not match the pull_request event/);
      }
      eventFile(lab, { base, head, pr: 7 });
      assert.equal(runCi(lab, ['--ci', ...ok], ev, { sha: merge, repo: '' }).status, 2, 'missing GITHUB_REPOSITORY');
      assert.equal(runCi(lab, ['--ci', ...ok], ev, { sha: merge, repo: 'example-org/fork' }).status, 2, 'other repository');
      assert.equal(runCi(lab, ['--ci', ...ok], undefined, { sha: merge }).status, 2, 'missing event payload');
      assert.equal(runCi(lab, ['--ci', ...ok], join(lab, 'absent.json'), { sha: merge }).status, 2, 'unreadable event payload');
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('--ci rejects non-string event fields that coerce to a valid value (array, number, object, nested) with exit 2', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 150]]);
    try {
      const ok = ['--ci', '--base', base, '--head', head, '--pr', '7'];
      assert.equal(runCi(lab, ok, eventFile(lab, { base, head, pr: 7 }), { sha: merge }).status, 0, 'control: valid payload passes');
      const badEvents = {
        'base.sha array': { base: [base], head, pr: 7 },
        'base.sha nested array': { base: [[base]], head, pr: 7 },
        'base.sha number': { base: 1234567890123456789012345678901234567890, head, pr: 7 },
        'base.sha object': { base: { sha: base }, head, pr: 7 },
        'base.ref array': { base, head, pr: 7, ref: ['main'] },
        'base.repo.full_name array': { base, head, pr: 7, repo: [REPO] },
        'head.sha array': { base, head: [head], pr: 7 },
        'number string': { base, head, pr: '7' },
        'number array': { base, head, pr: [7] },
      };
      for (const [label, bad] of Object.entries(badEvents)) {
        const r = runCi(lab, ok, eventFile(lab, bad), { sha: merge });
        assert.equal(r.status, 2, `${label}\n${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /do not match the pull_request event/, label);
        assert.doesNotMatch(r.stdout, /Production lines added/, label);
      }
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('--ci rejects a forged, reordered, missing or extra merge parent, a bad GITHUB_SHA and a worktree HEAD other than --base', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 150]]);
    try {
      const ev = eventFile(lab, { base, head, pr: 7 });
      const ok = ['--ci', '--base', base, '--head', head, '--pr', '7'];
      assert.equal(runCi(lab, ok, ev, { sha: merge }).status, 0, 'control: M = (B, H) passes');
      const offMain = commitTree(lab, [base], base);
      const shas = {
        reversed: commitTree(lab, [head, base]),
        'forged first parent': commitTree(lab, [offMain, head]),
        'wrong second parent': commitTree(lab, [base, offMain]),
        'missing second parent': commitTree(lab, [base], head),
        'extra parent': commitTree(lab, [base, head, offMain]),
        'head is not a merge': head,
        'unknown commit': 'f'.repeat(40),
        'malformed sha': 'HEAD',
        'missing sha': '',
      };
      for (const [label, sha] of Object.entries(shas)) {
        const r = runCi(lab, ok, ev, { sha });
        assert.equal(r.status, 2, `${label}\n${r.stdout}${r.stderr}`);
        assert.doesNotMatch(r.stdout, /Production lines added/, label);
      }
      git(lab, ['checkout', '-q', '--detach', head]);
      const wrongTree = runCi(lab, ok, ev, { sha: merge });
      assert.equal(wrongTree.status, 2, wrongTree.stdout + wrongTree.stderr);
      assert.match(wrongTree.stderr, /worktree HEAD/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  // B wins: E, B and T carry distinct policies (exemption files beside the checker).
  // moved: E -> B -> T on main, H branches at E. stale: B -> E -> T, H branches before B,
  // so B is an older main commit than E and still passes with B's own policy.
  for (const shape of ['moved', 'stale']) {
    it(`--ci accepts the merge-derived base B != E (${shape} main) and applies B's policy`, () => {
      const lab = scopedMkdtemp('check-prod-lines-', process.cwd(), 'tests');
      const tree = scopedMkdtemp('check-prod-lines-wt-', process.cwd(), 'tests');
      const gate = (entries) => pinGate(lab, entries);
      try {
        git(lab, ['init', '-q', '-b', 'main']);
        writeLines(lab, 'src/a.js', 'base\n');
        // The fork precedes H, so its E-policy cannot name H: a visibly distinct, non-matching ceiling.
        copyGate(lab, [exemptionEntry('e'.repeat(40), { pr: 7, lot: 'E-policy', paths: ['src/a.js'], ceiling: 400 })]);
        const fork = commitAll(lab, 'fork');
        git(lab, ['checkout', '-q', '-b', 'feature']);
        writeLines(lab, 'src/a.js', 'x\n'.repeat(200));
        const head = commitAll(lab, 'head');
        git(lab, ['checkout', '-q', 'main']);
        const policy = (lot) => [exemptionEntry(head, { pr: 7, lot, paths: ['src/a.js'], ceiling: 300 })];
        const shas = {};
        const steps = shape === 'moved'
          ? [['B', policy('B-policy')], ['T', policy('T-policy')]]
          : [['B', policy('B-policy')], ['E', policy('E-policy')], ['T', policy('T-policy')]];
        if (shape === 'moved') shas.E = fork;
        for (const [name, entries] of steps) {
          gate(entries);
          writeLines(lab, `main-${name}.txt`, `${name}\n`);
          shas[name] = commitAll(lab, name);
        }
        const { E, B, T } = shas;
        assert.notEqual(E, B);
        const merge = commitTree(lab, [B, head]);
        git(lab, ['worktree', 'add', '-q', '--detach', tree, B]);
        const script = join(tree, 'gate', 'check-prod-lines.mjs');
        const ev = eventFile(lab, { base: E, head, pr: 7 });
        const r = runCi(lab, ['--ci', '--base', B, '--head', head, '--pr', '7'], ev, { sha: merge, script, cwd: tree });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /added: 200 \(limit 150\)/);
        assert.match(r.stdout, /Exemption applied: PR #7 lot B-policy/);
        for (const sub of [E, T]) {
          const cli = runCi(lab, ['--ci', '--base', sub, '--head', head, '--pr', '7'], ev, { sha: merge, script, cwd: tree });
          assert.equal(cli.status, 2, `CLI base ${sub}\n${cli.stdout}${cli.stderr}`);
          git(tree, ['checkout', '-q', '--detach', sub]);
          const moved = runCi(lab, ['--ci', '--base', sub, '--head', head, '--pr', '7'], ev, { sha: merge, script, cwd: tree });
          assert.equal(moved.status, 2, `checkout ${sub}\n${moved.stdout}${moved.stderr}`);
          assert.doesNotMatch(moved.stdout, /Production lines added/);
          git(tree, ['checkout', '-q', '--detach', B]);
        }
      } finally {
        spawnSync('git', ['-C', lab, 'worktree', 'remove', '--force', tree], { encoding: 'utf8' });
        rmSync(tree, { recursive: true, force: true });
        rmSync(lab, { recursive: true, force: true });
      }
    });
  }

  it('--ci preserves a legacy exact match from the exemptions file beside the script', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 120], ['src/b.js', 80]]);
    try {
      const script = copyGate(lab, [exemptionEntry(head, { pr: 7 })]);
      const r = runCi(lab, ['--ci', '--base', base, '--head', head, '--pr', '7'], eventFile(lab, { base, head, pr: 7 }), { sha: merge, script });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Exemption applied: PR #7/);
      const miss = runCi(lab, ['--ci', '--base', base, '--head', head, '--pr', '8'], eventFile(lab, { base, head, pr: 8 }), { sha: merge, script });
      assert.equal(miss.status, 0, miss.stdout + miss.stderr);
      assert.doesNotMatch(miss.stdout, /Exemption applied:/);
      assert.match(miss.stderr, /::warning::Commit /);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('--ci exits 2 when the exemptions beside the base checker drift from its pinned blob or are missing', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 120], ['src/b.js', 80]]);
    try {
      const script = copyGate(lab, [exemptionEntry(head, { pr: 7 })]);
      const args = ['--ci', '--base', base, '--head', head, '--pr', '7'];
      const ev = eventFile(lab, { base, head, pr: 7 });
      assert.equal(runCi(lab, args, ev, { sha: merge, script }).status, 0, 'control: pinned match passes');
      const reviewed = gitBlobSha(Buffer.from(JSON.stringify({ exemptions: [exemptionEntry(head, { pr: 7 })] })));
      const drift = {
        'candidate ninth row': [exemptionEntry(head, { pr: 7 }), exemptionEntry(head, { pr: 8 })],
        'raised ceiling': [exemptionEntry(head, { pr: 7, ceiling: 900 })],
        'other head': [exemptionEntry('c'.repeat(40), { pr: 7 })],
        'altered path set': [exemptionEntry(head, { pr: 7, paths: ['src/a.js', 'src/b.js', 'src/c.js'] })],
        'whitespace only': [exemptionEntry(head, { pr: 7 })],
      };
      for (const [label, entries] of Object.entries(drift)) {
        pinGate(lab, entries, reviewed, label === 'whitespace only' ? 2 : undefined);
        const r = runCi(lab, args, ev, { sha: merge, script });
        assert.equal(r.status, 2, `${label}\n${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /blob/, label);
        assert.doesNotMatch(r.stdout, /Exemption applied/, label);
      }
      rmSync(join(lab, 'gate', 'prod-lines-exemptions.json'));
      assert.equal(runCi(lab, args, ev, { sha: merge, script }).status, 2, 'missing exemptions file');
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('--ci exits 2 on a non-string exemption path even when the fixture pin matches its own bytes', () => {
    const { lab, base, head, merge } = ciLab([['src/a.js', 120], ['42', 80]]);
    try {
      const script = copyGate(lab, [exemptionEntry(head, { pr: 7, paths: ['src/a.js', 42] })]);
      const r = runCi(lab, ['--ci', '--base', base, '--head', head, '--pr', '7'], eventFile(lab, { base, head, pr: 7 }), { sha: merge, script });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /paths/);
      assert.doesNotMatch(r.stdout, /Exemption applied/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
});

describe('exemption allowlist and matching', () => {
  const sha = 'a'.repeat(40);
  const entry = {
    pr: 1019,
    lot: 'CLI1',
    headSha: sha,
    paths: ['src/a.js', 'src/b.js'],
    ceiling: 200,
    review: 'review-1019-r2 Astra GO pending exemption',
  };

  it('matches only on exact PR, exact head SHA, and exact path set (order-independent)', () => {
    assert.deepEqual(
      findExemption([entry], { pr: 1019, headSha: sha, paths: ['src/b.js', 'src/a.js'] }),
      entry,
    );
    assert.equal(findExemption([entry], { pr: 1020, headSha: sha, paths: ['src/a.js', 'src/b.js'] }), null);
    assert.equal(findExemption([entry], { pr: 1019, headSha: 'b'.repeat(40), paths: ['src/a.js', 'src/b.js'] }), null);
    assert.equal(
      findExemption([entry], { pr: 1019, headSha: sha, paths: ['src/a.js', 'src/b.js', 'src/c.js'] }),
      null,
    );
    assert.equal(findExemption([entry], { pr: 1019, headSha: sha, paths: ['src/a.js'] }), null);
    assert.equal(findExemption([entry], { pr: null, headSha: sha, paths: ['src/a.js', 'src/b.js'] }), null);
  });

  it('evaluate applies an exemption only up to its ceiling', () => {
    const entries = [
      { path: 'src/a.js', additions: 120 },
      { path: 'src/b.js', additions: 80 },
    ];
    const ok = evaluate(entries, MAX_PRODUCTION_LINES, { pr: 1019, headSha: sha, exemptions: [entry] });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.exemption, entry);
    const over = evaluate(
      [{ path: 'src/a.js', additions: 121 }, { path: 'src/b.js', additions: 80 }],
      MAX_PRODUCTION_LINES,
      { pr: 1019, headSha: sha, exemptions: [entry] },
    );
    assert.equal(over.ok, false);
    assert.equal(over.exemption, null);
  });

  it('checked-in scripts/prod-lines-exemptions.json seeds the PR 1019 CLI1 entry and approved entries', () => {
    const exemptions = loadExemptions(DEFAULT_EXEMPTIONS_PATH);
    assert.equal(exemptions.length, 8);
    const seed = exemptions.find((e) => e.pr === 1019 && e.lot === 'CLI1');
    assert.ok(seed);
    assert.equal(seed.pr, 1019);
    assert.equal(seed.lot, 'CLI1');
    assert.equal(seed.headSha, '2c548fc29b0a40bab89a449f9f7d8da9041d1aa3');
    assert.equal(seed.ceiling, 890);
    assert.equal(seed.review, 'review-1019-r2 Astra GO pending exemption');
    assert.deepEqual([...seed.paths].sort(), [
      'packages/agent-stats/src/cli.ts',
      'packages/cli/bin/stp.mjs',
      'packages/cli/package.json',
      'packages/cli/src/index.mjs',
      'packages/cli/src/inventory.mjs',
      'packages/cli/src/surface-cli.mjs',
      'packages/cli/src/surface/build.mjs',
      'packages/cli/src/surface/manifest.mjs',
    ]);
    const pr1019Merged = exemptions.find(
      (e) => e.pr === 1019 && e.headSha === '63c779e8d469f76a0c72fb4fbb95852cc87d094f',
    );
    assert.ok(pr1019Merged);
    assert.equal(pr1019Merged.lot, 'CLI1 umbrella CLI (merge of main after 0.98.13-rc.1)');
    assert.equal(pr1019Merged.ceiling, 890);
    assert.deepEqual([...pr1019Merged.paths].sort(), [...seed.paths].sort());
    const pr1023 = exemptions.find((e) => e.pr === 1023);
    assert.ok(pr1023);
    assert.equal(pr1023.lot, 'RUN-SCOPE-01 base');
    assert.equal(pr1023.headSha, 'afa96d051509369242aceb2520cf9e1fd988459d');
    assert.equal(pr1023.ceiling, 500);
    const pr1000 = exemptions.find((e) => e.pr === 1000);
    assert.ok(pr1000);
    assert.equal(pr1000.lot, 'CM-VAULT V02+V03 grouped');
    assert.equal(pr1000.headSha, '62f482c39076fffa9e4e42f084f16d5dfb7f31b0');
    assert.equal(pr1000.ceiling, 365);
    const pr1015 = exemptions.find((e) => e.pr === 1015);
    assert.ok(pr1015);
    assert.equal(pr1015.lot, 'AGY-CAGE C5 lifecycle');
    assert.equal(pr1015.headSha, '6a6095b12bd8aebbccb51f2327d133fcaa75d9de');
    assert.equal(pr1015.ceiling, 600);
    assert.deepEqual([...pr1015.paths].sort(), [
      'packages/h2a-runtime/src/agy-cage-lifecycle.ts',
      'packages/h2a-runtime/src/index.ts',
    ]);
    const pr1050 = exemptions.find((e) => e.pr === 1050);
    assert.ok(pr1050);
    assert.equal(pr1050.lot, 'cond5 PR1 H1a+H1b+H8');
    assert.equal(pr1050.headSha, 'ef9c3d659d5262489be2dc5a77f90e5d0fd66839');
    assert.equal(pr1050.ceiling, 260);
    const pr1051 = exemptions.find((e) => e.pr === 1051);
    assert.ok(pr1051);
    assert.equal(pr1051.headSha, '96a4f962b02b4f7ee8a926df53b4d72aec553d5d');
    assert.equal(pr1051.ceiling, 1206);
    assert.equal(pr1051.paths.length, 18);
    const pr1058 = exemptions.find((e) => e.pr === 1058);
    assert.ok(pr1058);
    assert.equal(pr1058.lot, 'cond5 PR2 H2 + H3 + H4');
    assert.equal(pr1058.headSha, 'e76d8731e43705ebc612c1f8949a9d946c14ee1e');
    assert.equal(pr1058.ceiling, 700);
    assert.deepEqual([...pr1058.paths].sort(), [
      'packages/h2a/src/runtime/remote-agent/index.ts',
      'packages/h2a/src/runtime/remote-agent/native-effect-gate.ts',
      'packages/h2a/src/runtime/remote-agent/qualified-clock-anchor.ts',
      'packages/h2a/src/runtime/remote-agent/qualified-native-clock.ts',
      'packages/h2a/src/runtime/remote-agent/runner-authority.ts',
      'packages/h2a/src/runtime/remote-agent/status.ts',
      'packages/h2a/src/runtime/remote-agent/trunk-client.ts',
      'packages/h2a/src/runtime/remote-agent/up-native-effects.ts',
      'packages/h2a/src/runtime/remote-agent/up-runner.ts',
    ]);
  });
});

describe('G1b full diff inventory (raw join, endpoints, T, modes, status)', () => {
  const ID = ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid'];
  function git(cwd, args) {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  }
  function write(lab, p, content) {
    mkdirSync(join(lab, dirname(p)), { recursive: true });
    writeFileSync(join(lab, p), content);
  }
  function commit(lab, message) {
    git(lab, ['add', '-A']);
    git(lab, [...ID, 'commit', '-qm', message]);
    return git(lab, ['rev-parse', 'HEAD']);
  }
  function newLab() {
    const lab = scopedMkdtemp('prod-lines-inventory-', process.cwd(), 'tests');
    git(lab, ['init', '-q', '-b', 'main']);
    return lab;
  }
  const Z = '0'.repeat(40), S = 'a'.repeat(40);

  it('reads git diff --raw -z records: status, modes and both rename endpoints', () => {
    const text = [`:100644 100755 ${S} ${S} M`, 'bin/run.sh', `:100644 000000 ${S} ${Z} D`, 'src/signer.ts',
      `:100644 100644 ${S} ${S} R087`, 'src/old name.ts', 'src/new\nname.ts', ''].join('\0');
    assert.deepEqual(diff.readRawZ(text), [
      { path: 'bin/run.sh', oldPath: null, status: 'M', oldMode: '100644', newMode: '100755', oldId: S, newId: S },
      { path: 'src/signer.ts', oldPath: null, status: 'D', oldMode: '100644', newMode: '000000', oldId: S, newId: Z },
      { path: 'src/new\nname.ts', oldPath: 'src/old name.ts', status: 'R', oldMode: '100644', newMode: '100644', oldId: S, newId: S },
    ]);
    assert.deepEqual(diff.readRawZ(''), []);
  });
  it('accepts every valid tree-to-tree raw header shape (A, D, M, T, R, gitlink, SHA-256)', () => {
    const L = 'b'.repeat(64), Z64 = '0'.repeat(64);
    const ok = [`:000000 100644 ${Z} ${S} A`, 'a', `:160000 160000 ${S} ${S} M`, 'g', `:100644 120000 ${S} ${S} T`, 't',
      `:100755 100644 ${S} ${S} R000`, 'r1', 'r2', `:120000 000000 ${L} ${Z64} D`, 'd', ''].join('\0');
    assert.deepEqual(diff.readRawZ(ok).map((r) => r.status), ['A', 'M', 'T', 'R', 'D']);
  });
  const malformedRaw = {
    truncated: `:100644 100644 ${S} ${S} M\0src/a.js`,
    'missing path': `:100644 100644 ${S} ${S} M\0`,
    'bad header': `100644 100644 ${S} ${S} M\0src/a.js\0`,
    'unknown status': `:100644 100644 ${S} ${S} Q\0src/a.js\0`,
    'missing rename destination': `:100644 100644 ${S} ${S} R100\0src/a.js\0`,
    'empty rename source': `:100644 100644 ${S} ${S} R100\0\0src/b.js\0`,
    'interior empty record': `:100644 100644 ${S} ${S} M\0src/a.js\0\0`,
    'invalid mode': `:999999 100644 ${S} ${S} M\0src/a.js\0`,
    'tree mode': `:040000 040000 ${S} ${S} M\0src/a.js\0`,
    'abbreviated object id': `:100644 100644 a a M\0src/a.js\0`,
    'mixed object id lengths': `:100644 100644 ${S} ${'b'.repeat(64)} M\0src/a.js\0`,
    'live mode with a null object': `:100644 100644 ${Z} ${S} M\0src/a.js\0`,
    'null mode with a live object': `:000000 100644 ${S} ${S} A\0src/a.js\0`,
    'deletion with a live destination': `:100644 100644 ${S} ${S} D\0src/a.js\0`,
    'addition with a live source': `:100644 100644 ${S} ${S} A\0src/a.js\0`,
    'addition with a score': `:000000 100644 ${Z} ${S} A100\0src/a.js\0`,
    'modification with a score': `:100644 100644 ${S} ${S} M050\0src/a.js\0`,
    'rename without a score': `:100644 100644 ${S} ${S} R\0src/a.js\0src/b.js\0`,
    'rename score above 100': `:100644 100644 ${S} ${S} R101\0src/a.js\0src/b.js\0`,
    'two-digit rename score': `:100644 100644 ${S} ${S} R87\0src/a.js\0src/b.js\0`,
    'rename from a null source': `:000000 100644 ${Z} ${S} R100\0src/a.js\0src/b.js\0`,
    'type change without a type change': `:100644 100755 ${S} ${S} T\0src/a.js\0`,
    'modification across a type change': `:100644 120000 ${S} ${S} M\0src/a.js\0`,
    'copy status (copies are not detected)': `:100644 100644 ${S} ${S} C100\0src/a.js\0src/b.js\0`,
    'unmerged status': `:100644 100644 ${S} ${S} U\0src/a.js\0`,
    'unknown X status': `:100644 100644 ${S} ${S} X\0src/a.js\0`,
    'regular-file to symlink rename': `:100644 120000 ${S} ${S} R100\0src/a.js\0src/b.js\0`,
    'symlink to regular-file rename': `:120000 100644 ${S} ${S} R090\0src/a.js\0src/b.js\0`,
    'rename with identical source and destination': `:100644 100644 ${S} ${S} R100\0src/a.js\0src/a.js\0`,
    'noncanonical .. segment': `:000000 100644 ${Z} ${S} A\0src/../a.ts\0`,
    'noncanonical . segment': `:100644 100644 ${S} ${S} M\0./src/a.ts\0`,
    'noncanonical leading slash': `:100644 000000 ${S} ${Z} D\0/src/a.ts\0`,
    'noncanonical trailing slash': `:100644 100644 ${S} ${S} M\0src/a.ts/\0`,
    'noncanonical double slash': `:100644 100644 ${S} ${S} M\0src//a.ts\0`,
    'noncanonical bare ..': `:100644 100644 ${S} ${S} M\0..\0`,
    'noncanonical rename source': `:100644 100644 ${S} ${S} R100\0src/./a.js\0src/b.js\0`,
    'noncanonical rename destination': `:100644 100644 ${S} ${S} R100\0src/a.js\0src/../b.js\0`,
  };
  for (const [name, text] of Object.entries(malformedRaw)) {
    it(`rejects a raw stream with ${name}`, () => assert.throws(() => diff.readRawZ(text), /raw diff/));
  }

  it('compares endpoints as raw bytes, never after lossy decoding; keeps lossy evidence', () => {
    const p = (b) => Buffer.concat([Buffer.from('src/'), Buffer.from([b]), Buffer.from('.ts')]);
    const num = (...bs) => Buffer.concat(bs.flatMap((b) => [Buffer.from('1\t0\t'), p(b), Buffer.from([0])]));
    const raw = (...bs) => Buffer.concat(bs.flatMap((b) => [Buffer.from(`:000000 100644 ${Z} ${S} A\0`), p(b), Buffer.from([0])]));
    const join = (n, r) => diff.joinInventory(diff.readNumstatZ(n, { bytes: true }), diff.readRawZ(r, { bytes: true }));
    assert.throws(() => join(num(0xfe), raw(0xff)), /inventory/);
    const [row] = join(num(0xff), raw(0xff));
    assert.deepEqual([row.path, row.oldPath, row.lossy], ['src/\ufffd.ts', null, true]);
    assert.deepEqual(join(num(0xfe, 0xff), raw(0xfe, 0xff)).map((r) => r.lossy), [true, true]);
    assert.equal(join(num(0x41), raw(0x41))[0].lossy, false);
    assert.equal(diff.readNumstatZ(Buffer.from('1\t0\tsrc/\u00e9.ts\0'))[0].path, 'src/\u00e9.ts');
  });

  it('rejects inventory disagreement between the numstat and raw streams', () => {
    const num = [{ path: 'src/b.ts', oldPath: 'src/a.ts', additions: 1, deletions: 0, binary: false }];
    const raw = [{ path: 'src/b.ts', oldPath: 'src/a.ts', status: 'R', oldMode: '100644', newMode: '100644' }];
    assert.equal(diff.joinInventory(num, raw)[0].status, 'R');
    assert.throws(() => diff.joinInventory(num, []), /inventory/);
    assert.throws(() => diff.joinInventory(num, [{ ...raw[0], oldPath: null }]), /inventory/);
    assert.throws(() => diff.joinInventory(num, [{ ...raw[0], path: 'src/c.ts' }]), /inventory/);
    assert.throws(() => diff.joinInventory([...num, num[0]], [...raw, raw[0]]), /inventory/);
  });

  it('retains deleted, renamed, reverse-moved, mode, type and binary rows with raw T', () => {
    const lab = newLab();
    try {
      write(lab, 'bin/run.sh', 'a\nb\n');
      write(lab, 'src/signer.ts', 'sign\n');
      write(lab, 'src/link', 'l\n');
      write(lab, 'fixtures/seed.txt', '1\n2\n3');
      write(lab, 'src/keys.ts', 'p\nq\nr\ns\n');
      write(lab, 'src/old.ts', 'o\n'.repeat(20));
      const base = commit(lab, 'base');
      chmodSync(join(lab, 'bin/run.sh'), 0o755);
      unlinkSync(join(lab, 'src/signer.ts'));
      unlinkSync(join(lab, 'src/link'));
      symlinkSync('../bin/run.sh', join(lab, 'src/link'));
      git(lab, ['mv', 'fixtures/seed.txt', 'src/seed.js']);
      mkdirSync(join(lab, 'docs'));
      git(lab, ['mv', 'src/keys.ts', 'docs/keys.ts']);
      git(lab, ['mv', 'src/old.ts', 'src/new.ts']);
      write(lab, 'assets/logo.bin', '\0\x01\x02');
      const head = commit(lab, 'head');
      const inv = diff.readInventory(base, head, { cwd: lab, isProductionPath });
      assert.equal(inv.mergeBase, base);
      const byPath = Object.fromEntries(inv.rows.map((r) => [r.path, r]));
      assert.deepEqual(Object.keys(byPath).sort(), ['assets/logo.bin', 'bin/run.sh', 'docs/keys.ts',
        'src/link', 'src/new.ts', 'src/seed.js', 'src/signer.ts']);
      const ids = ({ oldId, newId, ...rest }) => (assert.match(oldId + newId, /^[0-9a-f]{80}$/), rest);
      assert.equal(byPath['src/signer.ts'].newId, Z);
      assert.deepEqual(ids(byPath['src/signer.ts']), { path: 'src/signer.ts', oldPath: null, status: 'D', oldMode: '100644',
        newMode: '000000', additions: 0, rawAdditions: 0, deletions: 1, binary: false, lossy: false });
      assert.deepEqual(ids(byPath['bin/run.sh']), { path: 'bin/run.sh', oldPath: null, status: 'M', oldMode: '100644',
        newMode: '100755', additions: 0, rawAdditions: 0, deletions: 0, binary: false, lossy: false });
      assert.equal(byPath['src/link'].status, 'T');
      assert.equal(byPath['src/link'].newMode, '120000');
      // Excluded-to-production move without a final newline: the full destination blob counts, T stays raw.
      assert.deepEqual([byPath['src/seed.js'].oldPath, byPath['src/seed.js'].status], ['fixtures/seed.txt', 'R']);
      assert.deepEqual([byPath['src/seed.js'].additions, byPath['src/seed.js'].rawAdditions], [3, 0]);
      // Reverse move keeps the production source endpoint for risk; ordinary rename adds nothing.
      assert.deepEqual([byPath['docs/keys.ts'].oldPath, byPath['docs/keys.ts'].additions], ['src/keys.ts', 0]);
      assert.deepEqual([byPath['src/new.ts'].oldPath, byPath['src/new.ts'].additions], ['src/old.ts', 0]);
      assert.deepEqual([byPath['assets/logo.bin'].binary, byPath['assets/logo.bin'].status, byPath['assets/logo.bin'].additions], [true, 'A', 0]);
      const result = evaluate(inv.rows);
      // P = 3 (moved seed) + 1 (symlink target line). T = raw additions plus deletions over all rows:
      // symlink +1/-1 and deleted signer -1 (the move correction never changes T).
      assert.deepEqual([result.total, result.rawTotal], [4, 3]);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('T counts deletions; a deletion-only diff is not T=0 and an aggregate overflow fails', () => {
    assert.equal(evaluate([{ path: 'src/a.ts', oldPath: null, additions: 0, rawAdditions: 0, deletions: 5 }]).rawTotal, 5);
    assert.equal(evaluate([{ path: 'docs/a.md', additions: 2, rawAdditions: 2, deletions: 3 }, { path: 'src/b.ts', additions: 1 }]).rawTotal, 6);
    const big = { path: 'docs/a.md', additions: 0, rawAdditions: 0, deletions: Number.MAX_SAFE_INTEGER };
    assert.throws(() => evaluate([big, { ...big, path: 'docs/b.md' }]), /overflow/);
  });

  it('keeps distinct non-UTF-8 path bytes distinct in a real Git inventory (lossy evidence)', () => {
    const lab = newLab();
    try {
      write(lab, 'README.md', 'r\n');
      const base = commit(lab, 'base');
      for (const b of [0xfe, 0xff]) writeFileSync(Buffer.concat([Buffer.from(`${lab}/src-`), Buffer.from([b]), Buffer.from('.ts')]), 'x\n');
      const head = commit(lab, 'head');
      const inv = diff.readInventory(base, head, { cwd: lab, isProductionPath });
      assert.deepEqual(inv.rows.map((r) => [r.path, r.status, r.lossy]), [['src-\ufffd.ts', 'A', true], ['src-\ufffd.ts', 'A', true]]);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('inventories only the PR side of divergent branches, from the unique merge base', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.ts', 'x\n'.repeat(50));
      write(lab, 'src/gone.ts', 'g\n');
      const ancestor = commit(lab, 'ancestor');
      unlinkSync(join(lab, 'src/gone.ts'));
      write(lab, 'src/a.ts', 'm\n');
      const baseTip = commit(lab, 'main advances');
      git(lab, ['checkout', '-q', ancestor]);
      write(lab, 'src/b.ts', 'y\n'.repeat(4));
      const head = commit(lab, 'pr');
      const inv = diff.readInventory(baseTip, head, { cwd: lab, isProductionPath });
      assert.equal(inv.mergeBase, ancestor);
      assert.deepEqual(inv.rows.map((r) => [r.path, r.status, r.additions]), [['src/b.ts', 'A', 4]]);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('rejects an ambiguous (criss-cross) merge base, in the reader and the CLI (exit 2)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/r.ts', 'r\n');
      const root = commit(lab, 'root');
      write(lab, 'src/a.ts', 'a\n');
      const a1 = commit(lab, 'a1');
      git(lab, ['checkout', '-q', '-b', 'side', root]);
      write(lab, 'src/b.ts', 'b\n');
      const b1 = commit(lab, 'b1');
      git(lab, [...ID, 'merge', '-q', '--no-edit', a1]);
      const b2 = git(lab, ['rev-parse', 'HEAD']);
      git(lab, ['checkout', '-q', a1]);
      git(lab, [...ID, 'merge', '-q', '--no-edit', b1]);
      const a2 = git(lab, ['rev-parse', 'HEAD']);
      assert.throws(() => diff.readInventory(a2, b2, { cwd: lab, isProductionPath }), /merge base/);
      const r = spawnSync(process.execPath, [SCRIPT, '--base', a2, '--head', b2], { cwd: lab, encoding: 'utf8' });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /merge base/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  // Runs the CLI with a git shim whose `diff --raw` prints `forged` (printf %b escapes); numstat stays real
  // unless `numstat` forges it too.
  function runForgedRaw(lab, base, forged, numstat) {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const shimDir = join(lab, 'shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = --raw ] && { printf '%b' '${forged}'; exit 0; }; ${numstat ? `[ "$a" = --numstat ] && { printf '%b' '${numstat}'; exit 0; }; ` : ''}done\nexec "${realGit}" "$@"\n`);
    chmodSync(join(shimDir, 'git'), 0o755);
    return spawnSync(process.execPath, [SCRIPT, '--base', base], {
      cwd: lab, encoding: 'utf8', env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
    });
  }
  it('exits 2 when the raw stream disagrees with the numstat stream (CLI)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.ts', 'a\n');
      const base = commit(lab, 'base');
      write(lab, 'src/a.ts', 'a\nb\n');
      commit(lab, 'head');
      const r = runForgedRaw(lab, base, `:100644 100644 ${S} ${S} M\\0src/other.ts\\0`);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /inventory/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
  it('exits 2 on a syntactically invalid raw header even when endpoints match numstat (CLI)', () => {
    const lab = newLab();
    try {
      write(lab, 'README.md', 'r\n');
      const base = commit(lab, 'base');
      write(lab, 'src/a.ts', 'a\n');
      commit(lab, 'head');
      const r = runForgedRaw(lab, base, `:000000 100644 ${Z} ${S} A100\\0src/a.ts\\0`);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /raw diff/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
  const matchingInvalid = {
    'regular-file to symlink rename': () => [`:100644 120000 ${S} ${S} R100\\0src/a.ts\\0src/b.ts\\0`, '1\t0\t\\0src/a.ts\\0src/b.ts\\0'],
    'rename with identical endpoints': () => [`:100644 100644 ${S} ${S} R100\\0src/a.ts\\0src/a.ts\\0`, '1\t0\t\\0src/a.ts\\0src/a.ts\\0'],
    'noncanonical addition path': () => [`:000000 100644 ${Z} ${S} A\\0src/../a.ts\\0`, '1\t0\tsrc/../a.ts\\0'],
  };
  for (const [name, forge] of Object.entries(matchingInvalid)) {
    it(`exits 2 on a ${name} even when numstat endpoints match (CLI)`, () => {
      const lab = newLab();
      try {
        write(lab, 'README.md', 'r\n');
        const base = commit(lab, 'base');
        write(lab, 'src/a.ts', 'a\n');
        commit(lab, 'head');
        const [raw, numstat] = forge();
        const r = runForgedRaw(lab, base, raw, numstat);
        assert.equal(r.status, 2, r.stdout + r.stderr);
        assert.match(r.stderr, /raw diff/);
      } finally { rmSync(lab, { recursive: true, force: true }); }
    });
  }
  it('exits 2 when raw and numstat endpoints differ by one invalid UTF-8 byte (CLI)', () => {
    const lab = newLab();
    try {
      write(lab, 'README.md', 'r\n');
      const base = commit(lab, 'base');
      writeFileSync(Buffer.concat([Buffer.from(`${lab}/src-`), Buffer.from([0xff]), Buffer.from('.ts')]), 'a\n');
      commit(lab, 'head');
      const r = runForgedRaw(lab, base, `:000000 100644 ${Z} ${S} A\\0src-\\0376.ts\\0`);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /inventory/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
});

describe('G2 path policy (structural low-risk eligibility only; no gate relaxation)', () => {
  const load = () => import('./prod-lines-policy.mjs');
  const M = (path, extra = {}) => ({ path, oldPath: null, status: 'M', oldMode: '100644', newMode: '100644', binary: false, lossy: false, ...extra });
  const classify = async (rows, baseMode = () => '100644') => (await load()).classifyPaths(rows, { isProductionPath, baseMode });
  const ROOT = join(HERE, '..');
  // At least one real path per sensitive row of design r2 section 3 (several hit only their own row's rule).
  const SENSITIVE_ROWS = {
    'named boundaries': ['packages/h2a-runtime/src/trust-policy.ts', 'scripts/audit-security-debt.mjs',
      'packages/h2a-runtime/src/native-terminal/protocol.ts', 'packages/track/src/journal/identity.ts', 'packages/h2a/src/signature.ts'],
    'conductor trust': ['packages/h2a/src/runtime/trust/role-proof.ts', 'packages/h2a-runtime/src/trust-ledger.ts',
      'packages/h2a-runtime/src/agy-run-trust.ts', 'packages/h2a/src/runtime/subcontractors/grants.ts'],
    'identity and possession': ['packages/h2a/src/identity.ts', 'packages/h2a/src/runtime/identity/possession.ts',
      'packages/h2a/src/runtime/local-files/identity-fence.ts', 'packages/h2a-runtime/src/identity-cull/identity-fence.ts',
      'packages/agent-stats/src/identity.ts', 'packages/agent-stats/src/redact.ts'],
    'signing and protocol vocabulary': ['packages/h2a/src/authority.ts', 'packages/h2a/src/envelope.ts', 'packages/h2a/src/types.ts',
      'packages/h2a/src/runtime/send.ts', 'packages/h2a/src/runtime/drive/consent-tools.ts', 'packages/h2a/src/runtime/sysml/verify.ts'],
    'governance and policy inputs': ['org.h2a.yaml', 'packages/h2a/src/policy-precedence.ts', 'packages/h2a/src/governance-boundary.ts',
      'packages/h2a/src/delegation-router/policy.ts', 'packages/h2a/hooks/workspace-scope-guard.mjs'],
    'remote protocol and effect authority': ['packages/remote-protocol/src/constants.ts', 'packages/h2a/src/runtime/remote/accept.ts',
      'packages/h2a/src/runtime/remote-agent/trunk-contract.ts', 'packages/h2a/src/runtime/remote-agent/native-effect-gate.ts',
      'packages/h2a/src/runtime/handover/authentication.js', 'packages/h2a/src/runtime/unmanaged-handover.ts',
      'packages/h2a-runtime/src/remote-action-verifier.ts', 'packages/h2a-runtime/src/protocol-local.ts'],
    'MCP, admission and hosts': ['packages/h2a/src/runtime/mcp-central-policy.ts', 'packages/h2a/src/runtime/mcp-http/readonly-allowlist.ts',
      'packages/h2a/src/runtime/mcp/transport/streamable-http.ts', 'packages/h2a/src/hosts/direct-artifact-write.ts', 'docs/contracts/golden/README.md'],
    'runtime confinement and sessions': ['packages/h2a-runtime/src/cage-policy.ts', 'packages/h2a-runtime/src/admission-exclusivity.ts',
      'packages/h2a-runtime/src/cli-upgrade-policy-file.ts', 'packages/h2a-runtime/src/auth-tools.ts',
      'packages/h2a-runtime/src/human-intent/broker-protocol.ts', 'packages/h2a-runtime/src/sentropic/session-turn-wire.ts'],
    'service and deployment': ['apps/control-plane/src/auth/middleware.ts', 'apps/focus/src/routes/api/decisions/inject/+server.ts',
      'packages/cli/src/agent/gateway.mjs', 'deploy/scw/netpol-mirror.yaml'],
    'track integrity and presentation': ['.track/events.jsonl', 'packages/track/src/events/validate.ts', 'packages/track/src/write-policy.ts',
      'packages/track/src/report/format.ts', 'packages/focus/src/render/theme.ts', 'packages/h2a/focus-kit/src/Evidence.svelte'],
    'enforcement and supply chain': ['.github/workflows/ci.yml', '.githooks/commit-msg', '.security/README.md', '.gitattributes',
      'scripts/check-prod-lines.mjs', 'package.json', 'packages/h2a/package.json', 'package-lock.json'],
  };
  // Exactly the listed files that moved to @sentropic/cluster-mesh: they may be absent, but stay classified as sensitive.
  const MOVED_TO_CLUSTER_MESH = Object.freeze([
    'packages/h2a/src/runtime/trust/role-proof.ts',
    'packages/h2a/src/runtime/subcontractors/grants.ts',
    'packages/h2a/src/runtime/identity/possession.ts',
    'packages/h2a/src/runtime/local-files/identity-fence.ts',
    'packages/h2a/src/runtime/send.ts',
    'packages/h2a/src/runtime/drive/consent-tools.ts',
    'packages/h2a/src/runtime/sysml/verify.ts',
    'packages/h2a/src/runtime/remote/accept.ts',
    'packages/h2a/src/runtime/remote-agent/trunk-contract.ts',
    'packages/h2a/src/runtime/remote-agent/native-effect-gate.ts',
    'packages/h2a/src/runtime/handover/authentication.js',
    'packages/h2a/src/runtime/unmanaged-handover.ts',
    'packages/h2a/src/runtime/mcp-central-policy.ts',
    'packages/h2a/src/runtime/mcp-http/readonly-allowlist.ts',
    'packages/h2a/src/runtime/mcp/transport/streamable-http.ts',
    'packages/cli/src/agent/gateway.mjs',
  ]);
  const assertListedPathExists = (p, root = ROOT) => {
    try {
      assert.equal(readFileSync(join(root, p)).length >= 0, true, `${p} exists`);
    } catch (error) {
      if (error.code !== 'ENOENT' || !MOVED_TO_CLUSTER_MESH.includes(p)) throw error;
    }
  };
  it('tolerates absence for the moved files only: any other missing listed path still fails', () => {
    const empty = scopedMkdtemp('prod-lines-moved-', process.cwd(), 'tests');
    try {
      for (const p of Object.values(SENSITIVE_ROWS).flat()) {
        if (MOVED_TO_CLUSTER_MESH.includes(p)) assert.doesNotThrow(() => assertListedPathExists(p, empty), p);
        else assert.throws(() => assertListedPathExists(p, empty), { code: 'ENOENT' }, p);
      }
    } finally { rmSync(empty, { recursive: true, force: true }); }
  });
  for (const [row, paths] of Object.entries(SENSITIVE_ROWS)) {
    it(`classifies real ${row} paths as sensitive (150), even beside an eligible source`, async () => {
      const { isSensitive } = await load();
      for (const p of paths) {
        assertListedPathExists(p);
        assert.equal(isSensitive(p), true, p);
        const r = await classify([M('packages/track/src/report/friendly.ts'), M(p)]);
        assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'sensitive', [p]], p);
      }
    });
  }
  it('matches root-anchored, case-sensitive components only: siblings, prefixes and case changes are near misses', async () => {
    const { isSensitive } = await load();
    for (const p of ['packages/h2a/src/authority-helpers.ts', 'packages/h2a/src/runtime/sendmail.ts', 'packages/h2a/src/runtime/remotes/a.ts',
      'packages/track/src/report/formatter.ts', 'apps/control-plane-docs/a.ts', 'deployment/a.yaml', 'xscripts/a.mjs', 'packages/h2a/src/Authority.ts',
      'packages/Track/src/events/a.ts', 'packages/h2a-runtime/src/cli-help-groups.ts', 'packages/focus/src/render/terminal.ts']) {
      assert.equal(isSensitive(p), false, p);
    }
    assert.equal(isSensitive('packages/x/.gitattributes'), true);
    assert.equal(isSensitive('apps/focus/src/routes/a/b.ts'), true);
    assert.equal(isSensitive('packages/x/Trust.ts'), false);
    // Global named-boundary rule alone: a real leaf name, and a sensitive directory component over an ordinary leaf.
    assert.equal(readFileSync(join(ROOT, 'docs/governance/agent-release-policy.md')).length >= 0, true);
    for (const p of ['docs/governance/agent-release-policy.md', 'docs/plan/security/notes.md']) {
      const r = await classify([M('packages/track/src/report/friendly.ts'), M(p)]);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'sensitive', [p]], p);
    }
    for (const p of ['packages/h2a-runtime/src/cli-help-groups.tsx', 'packages/h2a-runtime/src/human-output/catalog-de.ts',
      'packages/track/src/report/friendly/a.ts', 'packages/Track/src/report/friendly.ts', 'packages/focus/src/render/terminal.ts.bak',
      'packages/h2a/src/admission.js', 'BRANCH.MD', 'plan/BRANCH_x.md']) {
      const r = await classify([M('packages/track/src/report/owner-table-strings.ts'), M(p)]);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'unknown', [p]], p);
    }
  });
  it('admits one family with its own tests, shared companions and (Focus only) the four vendored outputs', async () => {
    const cases = {
      'runtime-help': ['packages/h2a-runtime/src/cli-help-groups.ts', 'packages/h2a-runtime/src/human-output/catalog-en.ts',
        'packages/h2a-runtime/src/human-output/catalog-fr.ts', 'packages/h2a-runtime/src/human-output.test.ts', 'packages/h2a/test/cli-command-map.test.js'],
      'track-display': ['packages/track/src/report/friendly.ts', 'packages/track/src/report/owner-table-strings.ts',
        'packages/track/src/report/stage-status-lexicon.ts', 'packages/track/src/report/audit.test.ts'],
      'focus-terminal': ['packages/focus/src/render/terminal.ts', 'packages/focus/tests/bibliography.spec.ts',
        ...['js', 'js.map', 'd.ts', 'd.ts.map'].map((x) => `packages/track/src/focus-vendor/render/terminal.${x}`)],
    };
    for (const [family, paths] of Object.entries(cases)) {
      const rows = [...paths, 'BRANCH.md', 'plan/12-BRANCH_copy.md', 'docs/plan/copy.md'].map((p) => M(p));
      assert.deepEqual(await classify(rows), { eligible: true, family, reason: 'eligible', paths: [] }, family);
      assert.deepEqual(await classify([M(paths[0])]), { eligible: true, family, reason: 'eligible', paths: [] }, family);
    }
  });
  it('rejects cross-family edits, other-family tests, unknown generated files and companion-only PRs', async () => {
    const help = M('packages/h2a-runtime/src/cli-help-groups.ts');
    for (const other of ['packages/track/src/report/friendly.ts', 'packages/track/src/report/audit.test.ts',
      'packages/focus/tests/bibliography.spec.ts', 'packages/track/src/focus-vendor/render/terminal.js']) {
      assert.deepEqual(await classify([help, M(other)]), { eligible: false, family: null, reason: 'mixed', paths: [other] }, other);
    }
    for (const gen of ['packages/track/src/focus-vendor/render/other.js', 'packages/track/src/report/friendly.js.map']) {
      const r = await classify([M('packages/focus/src/render/terminal.ts'), M(gen)]);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'unknown', [gen]], gen);
    }
    for (const rows of [[], [M('BRANCH.md')], [M('packages/track/src/report/audit.test.ts')]]) {
      assert.deepEqual(await classify(rows), { eligible: false, family: null, reason: 'no-source', paths: [] });
    }
  });
  it('requires modified regular non-executable text on both sides: new, deleted, renamed, mode, binary, link and gitlink rows fail', async () => {
    const src = 'packages/track/src/report/friendly.ts', test = 'packages/track/src/report/audit.test.ts';
    for (const extra of [{ status: 'A', oldMode: '000000' }, { status: 'D', newMode: '000000' }, { newMode: '100755' },
      { binary: true }, { status: 'T', newMode: '120000' }, { oldMode: '160000', newMode: '160000' }]) {
      for (const [p, other] of [[src, test], [test, src]]) {
        const r = await classify([M(other), M(p, extra)]);
        assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'not-modified-regular', [p]], `${p} ${JSON.stringify(extra)}`);
      }
    }
    // Same-role renames (source to source, companion to companion) are still not modifications.
    for (const [p, old, other] of [[src, 'packages/track/src/report/stage-status-lexicon.ts', test], [test, 'packages/track/src/report/old.test.ts', src]]) {
      const r = await classify([M(other), M(p, { status: 'R', oldPath: old })]);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'not-modified-regular', [p]], p);
    }
  });
  it('requires every source and companion to exist on the verified base B as a regular file, whatever the diff rows say', async () => {
    const rows = [M('packages/track/src/report/friendly.ts'), M('docs/plan/notes.md')];
    assert.equal((await classify(rows)).eligible, true);
    for (const [p, mode] of [['docs/plan/notes.md', null], ['packages/track/src/report/friendly.ts', null], ['docs/plan/notes.md', '100755']]) {
      const r = await classify(rows, (x) => (x === p ? mode : '100644'));
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'not-modified-regular', [p]], p);
    }
    const { classifyPaths } = await load();
    assert.throws(() => classifyPaths(rows, { isProductionPath }), /baseMode/);
  });
  it('rejects unsafe names: backslash, control characters, lossy decode and case/Unicode alias collisions', async () => {
    const src = M('packages/track/src/report/friendly.ts');
    for (const rows of [[src, M('docs/plan/a\\b.md')], [src, M('docs/plan/a\nb.md')], [src, M('docs/plan/a\x7fb.md')],
      [src, M('docs/plan/\ufffd.md', { lossy: true })], [src, M('docs/plan/Note.md'), M('docs/plan/note.md')],
      [src, M('docs/plan/caf\u00e9.md'), M('docs/plan/cafe\u0301.md')], [src, M('docs/plan/a\u0085b.md')], [src, M('docs/plan/a\u009bb.md')],
      [src, M('docs/plan/\u03c3.md'), M('docs/plan/\u03c2.md')], [src, M('docs/plan/\u00e9t\u00e9.md')]]) {
      const r = await classify(rows);
      assert.deepEqual([r.eligible, r.reason], [false, 'unsafe-path'], JSON.stringify(rows.map((x) => x.path)));
    }
  });
  it('lets a deletion-only signer and either rename endpoint decide sensitivity', async () => {
    const src = M('packages/track/src/report/friendly.ts');
    const del = (p) => M(p, { status: 'D', newMode: '000000' });
    for (const rows of [[del('packages/h2a/src/signature.ts')], [src, del('packages/h2a/src/authority.ts')]]) {
      const r = await classify(rows);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'sensitive', [rows.at(-1).path]]);
    }
    const out = M('docs/plan/authority.md', { status: 'R', oldPath: 'packages/h2a/src/authority.ts' });
    const into = M('packages/h2a/src/envelope.ts', { status: 'R', oldPath: 'docs/plan/envelope.md' });
    assert.deepEqual((await classify([src, out])).paths, ['packages/h2a/src/authority.ts']);
    assert.deepEqual((await classify([src, into])).paths, ['packages/h2a/src/envelope.ts']);
    // A rename across families or roles is mixed and reports both endpoints.
    for (const old of ['packages/h2a-runtime/src/cli-help-groups.ts', 'packages/track/src/report/audit.test.ts', 'docs/plan/friendly.md', 'packages/track/src/report/old.ts']) {
      const cross = M('packages/track/src/report/friendly.ts', { status: 'R', oldPath: old });
      assert.deepEqual(await classify([cross]), { eligible: false, family: null, reason: 'mixed', paths: [old, cross.path] }, old);
    }
  });
  it('classifies a real Git inventory: deleted signer wins over an eligible edit; the edit alone is eligible', async () => {
    const lab = scopedMkdtemp('prod-lines-policy-', process.cwd(), 'tests');
    const g = (args) => { const r = spawnSync('git', ['-C', lab, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    const put = (p, c) => { mkdirSync(join(lab, dirname(p)), { recursive: true }); writeFileSync(join(lab, p), c); };
    try {
      g(['init', '-q', '-b', 'main']);
      put('packages/track/src/report/friendly.ts', 'a\n');
      put('packages/h2a/src/signature.ts', 's\n');
      g(['add', '-A']); g(['commit', '-qm', 'base']);
      const base = g(['rev-parse', 'HEAD']);
      put('packages/track/src/report/friendly.ts', 'a\nb\n');
      g(['commit', '-qam', 'edit']);
      const edit = g(['rev-parse', 'HEAD']);
      unlinkSync(join(lab, 'packages/h2a/src/signature.ts'));
      g(['commit', '-qam', 'delete signer']);
      const read = (head) => diff.readInventory(base, head, { cwd: lab, isProductionPath }).rows;
      const { readBaseModes } = await load();
      const onBase = readBaseModes(base, { cwd: lab });
      assert.deepEqual(await classify(read(edit), onBase), { eligible: true, family: 'track-display', reason: 'eligible', paths: [] });
      const r = await classify(read(g(['rev-parse', 'HEAD'])), onBase);
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'sensitive', ['packages/h2a/src/signature.ts']]);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
  it('moved base: B deleted a companion after the branch point; same three-dot rows, eligibility follows B (real Git)', async () => {
    const lab = scopedMkdtemp('prod-lines-policy-', process.cwd(), 'tests');
    const g = (args) => { const r = spawnSync('git', ['-C', lab, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    const put = (p, c) => { mkdirSync(join(lab, dirname(p)), { recursive: true }); writeFileSync(join(lab, p), c); };
    try {
      g(['init', '-q', '-b', 'main']);
      put('packages/track/src/report/friendly.ts', 'a\n');
      put('docs/plan/notes.md', 'n\n');
      g(['add', '-A']); g(['commit', '-qm', 'E']);
      const e = g(['rev-parse', 'HEAD']);
      g(['rm', '-q', 'docs/plan/notes.md']); g(['commit', '-qm', 'B deletes notes']);
      const b = g(['rev-parse', 'HEAD']);
      g(['checkout', '-q', '-b', 'pr', e]);
      put('packages/track/src/report/friendly.ts', 'a\nb\n'); put('docs/plan/notes.md', 'n\nm\n');
      g(['commit', '-qam', 'H']);
      const h = g(['rev-parse', 'HEAD']);
      const { readBaseModes } = await load();
      const rows = diff.readInventory(b, h, { cwd: lab, isProductionPath }).rows;
      assert.deepEqual(rows, diff.readInventory(e, h, { cwd: lab, isProductionPath }).rows);
      assert.equal((await classify(rows, readBaseModes(e, { cwd: lab }))).eligible, true);
      const r = await classify(rows, readBaseModes(b, { cwd: lab }));
      assert.deepEqual([r.eligible, r.reason, r.paths], [false, 'not-modified-regular', ['docs/plan/notes.md']]);
      assert.throws(() => readBaseModes('0'.repeat(40), { cwd: lab }), /base tree/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
});

describe('G3 exemptions contract (pinned snapshot, strict validation, historical fixtures)', () => {
  const PIN = '698c4ab00c32976eecb89c9feacab676ea8153e6';
  const bytes = () => readFileSync(DEFAULT_EXEMPTIONS_PATH);
  const pinned = () => loadExemptions(DEFAULT_EXEMPTIONS_PATH, { blob: PIN });
  const rows = (counts) => Object.entries(counts).map(([path, additions]) => ({ path, additions }));
  const lab = () => scopedMkdtemp('check-prod-lines-g3-', process.cwd(), 'tests');
  const mutate = (fn) => {
    const doc = JSON.parse(bytes().toString('utf8'));
    return `${JSON.stringify(doc, null, fn(doc) ?? 2)}\n`;
  };

  it('pins the reviewed blob in trusted policy and the checked-in bytes hash to it', async () => {
    const { EXEMPTIONS_BLOB } = await import('./prod-lines-policy.mjs');
    assert.equal(EXEMPTIONS_BLOB, PIN);
    assert.equal(gitBlobSha(bytes()), PIN);
    assert.equal(gitBlobSha(Buffer.from('')), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    assert.equal(pinned().length, 8);
  });

  const tampered = {
    'a ninth row': (d) => { d.exemptions.push({ ...d.exemptions[0], pr: 4242 }); },
    'a changed ceiling': (d) => { d.exemptions[3].ceiling = 9999; },
    'a stale head SHA': (d) => { d.exemptions[4].headSha = 'f'.repeat(40); },
    'an altered path set': (d) => { d.exemptions[3].paths.pop(); },
    'whitespace only': () => 4,
  };
  for (const [name, fn] of Object.entries(tampered)) {
    it(`rejects ${name} against the pinned blob (bytes are verified, not re-serialized)`, () => {
      const dir = lab();
      try {
        const file = join(dir, 'prod-lines-exemptions.json');
        writeFileSync(file, mutate(fn));
        assert.notEqual(gitBlobSha(readFileSync(file)), PIN);
        assert.throws(() => loadExemptions(file, { blob: PIN }), /blob/);
        if (name !== 'a ninth row' && name !== 'whitespace only') return;
        assert.ok(loadExemptions(file).length >= 8, 'offline simulations stay unpinned');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  it('rejects ambiguous duplicate PR/head keys, unexpected keys, malformed data and a missing file', () => {
    const dir = lab();
    try {
      const file = join(dir, 'x.json');
      const bad = {
        'duplicate PR/head key': (d) => { d.exemptions.push({ ...d.exemptions[0], lot: 'shadow', ceiling: 9999 }); },
        'unexpected top-level allowlist': (d) => { d.allowlist = ['packages/**']; },
        'unexpected entry key': (d) => { d.exemptions[0].anyHead = true; },
        'non-array exemptions': (d) => { d.exemptions = {}; },
        'string ceiling': (d) => { d.exemptions[0].ceiling = '890'; },
        'numeric path': (d) => { d.exemptions[0].paths[0] = 42; },
        'empty path': (d) => { d.exemptions[0].paths[0] = ''; },
        'object path': (d) => { d.exemptions[0].paths[0] = { toString: null }; },
      };
      for (const [label, fn] of Object.entries(bad)) {
        writeFileSync(file, mutate(fn));
        assert.throws(() => loadExemptions(file), /exemption/, label);
      }
      writeFileSync(file, '{"exemptions": [');
      assert.throws(() => loadExemptions(file));
      writeFileSync(file, '[]');
      assert.throws(() => loadExemptions(file), /exemptions/);
      assert.throws(() => loadExemptions(join(dir, 'missing.json'), { blob: PIN }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const CLI = [
    'packages/agent-stats/src/cli.ts', 'packages/cli/bin/stp.mjs', 'packages/cli/package.json', 'packages/cli/src/index.mjs',
    'packages/cli/src/inventory.mjs', 'packages/cli/src/surface-cli.mjs', 'packages/cli/src/surface/build.mjs', 'packages/cli/src/surface/manifest.mjs',
  ];
  it('retains both historical #1019 fixtures: each head matches its own record up to 890 only', () => {
    const ex = pinned();
    const heads = ex.filter((e) => e.pr === 1019).map((e) => e.headSha);
    assert.deepEqual(heads, ['2c548fc29b0a40bab89a449f9f7d8da9041d1aa3', '63c779e8d469f76a0c72fb4fbb95852cc87d094f']);
    const at = (n) => rows(Object.fromEntries(CLI.map((p, i) => [p, i === 0 ? n - 7 : 1])));
    for (const headSha of heads) {
      const ok = evaluate(at(890), MAX_PRODUCTION_LINES, { pr: 1019, headSha, exemptions: ex });
      assert.equal(ok.ok, true, headSha);
      assert.equal(ok.exemption.headSha, headSha);
      assert.equal(evaluate(at(891), MAX_PRODUCTION_LINES, { pr: 1019, headSha, exemptions: ex }).ok, false);
      assert.equal(evaluate(at(890), MAX_PRODUCTION_LINES, { pr: 1023, headSha, exemptions: ex }).ok, false);
    }
  });

  const DG = 'packages/h2a-runtime/src/desktop-github';
  const CASES = {
    1000: { headSha: '62f482c39076fffa9e4e42f084f16d5dfb7f31b0', ceiling: 365,
      counts: { [`${DG}/agent-env.ts`]: 24, [`${DG}/agent-launch.ts`]: 102, [`${DG}/incident.ts`]: 239, [`${DG}/README.md`]: 47 } },
    1015: { headSha: '6a6095b12bd8aebbccb51f2327d133fcaa75d9de', ceiling: 600,
      counts: { 'packages/h2a-runtime/src/agy-cage-lifecycle.ts': 588, 'packages/h2a-runtime/src/index.ts': 1 } },
  };
  for (const [prText, c] of Object.entries(CASES)) {
    const pr = Number(prText);
    it(`exercises #${pr} at its measured head and rejects every near miss`, () => {
      const ex = pinned();
      const opts = (over = {}) => ({ pr, headSha: c.headSha, exemptions: ex, ...over });
      const ok = evaluate(rows(c.counts), MAX_PRODUCTION_LINES, opts());
      assert.equal(ok.ok, true);
      assert.deepEqual([ok.exemption.pr, ok.exemption.ceiling, ok.total], [pr, c.ceiling, pr === 1000 ? 365 : 589]);
      const [first, ...rest] = Object.keys(c.counts);
      const near = {
        'wrong PR': [rows(c.counts), opts({ pr: pr === 1000 ? 1015 : 1000 })],
        // Path-set negatives keep the measured total (<= ceiling): only the exact counted set can fail them.
        'added path': [rows({ ...c.counts, [first]: c.counts[first] - 1, 'packages/h2a-runtime/src/extra.ts': 1 }), opts()],
        'removed path': [rows({ ...Object.fromEntries(rest.map((p) => [p, c.counts[p]])), [rest[0]]: c.counts[rest[0]] + c.counts[first] }), opts()],
        'docs-only new head': [rows({ ...c.counts, 'docs/note.md': 1 }), opts({ headSha: 'd'.repeat(40) })],
        'insufficient ceiling': [rows({ ...c.counts, [first]: c.counts[first] + c.ceiling }), opts()],
        'no PR': [rows(c.counts), opts({ pr: null })],
      };
      for (const [label, [entries, o]] of Object.entries(near)) {
        const r = evaluate(entries, MAX_PRODUCTION_LINES, o);
        if (label.endsWith('path')) assert.equal(r.total, ok.total, `${label} keeps the measured total`);
        assert.deepEqual([r.ok, r.exemption], [false, null], label);
      }
      const zeroRow = evaluate(rows({ ...c.counts, 'packages/h2a-runtime/src/zero.ts': 0 }), MAX_PRODUCTION_LINES, opts());
      assert.equal(zeroRow.ok, true, 'only positive counted paths enter the set');
    });
  }
});

describe('G0 per-commit production-line gate and merge-commit check', () => {
  const ID = ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid'];
  function git(cwd, args) {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  }
  function gitStatus(cwd, args) {
    return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }
  function write(lab, p, content) {
    mkdirSync(join(lab, dirname(p)), { recursive: true });
    writeFileSync(join(lab, p), content);
  }
  function commit(lab, message) {
    git(lab, ['add', '-A']);
    git(lab, [...ID, 'commit', '-qm', message]);
    return git(lab, ['rev-parse', 'HEAD']);
  }
  function newLab() {
    const lab = scopedMkdtemp('check-prod-lines-g0-', process.cwd(), 'tests');
    git(lab, ['init', '-q', '-b', 'main']);
    return lab;
  }
  function run(lab, args) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: lab, encoding: 'utf8' });
  }

  it('passes two commits of 100 production lines each (net 200 <= 150 per commit)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const base = commit(lab, 'base');
      write(lab, 'src/c1.js', 'a\n'.repeat(100));
      commit(lab, 'c1: 100 lines');
      write(lab, 'src/c2.js', 'b\n'.repeat(100));
      const head = commit(lab, 'c2: 100 lines');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Commits checked: 2/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('warns (::warning::) and passes a single commit of 160 production lines (D1 advisory-commit)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const base = commit(lab, 'base');
      write(lab, 'src/big.js', 'x\n'.repeat(160));
      const head = commit(lab, 'big: 160 lines');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /::warning::Commit [0-9a-f]{12} adds 160 production lines \(limit 150, \+10\); split the commit \(ticket rhanka\/h2a#826, G0\)\./);
      assert.doesNotMatch(r.stderr, /::error::/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('warns (::warning::) and passes a 160-line commit even when a later commit shrinks the net PR total below 150', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const base = commit(lab, 'base');
      write(lab, 'src/big.js', 'x\n'.repeat(160));
      commit(lab, 'big: 160 lines');
      write(lab, 'src/big.js', 'x\n'.repeat(110));
      const head = commit(lab, 'trim: -50 lines');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /::warning::Commit [0-9a-f]{12} adds 160 production lines/);
      assert.doesNotMatch(r.stderr, /::error::/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails a merge commit with a hand-resolved production hunk (conflict resolution)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/p.js', 'a\nb\nc\n');
      const ancestor = commit(lab, 'ancestor');
      write(lab, 'src/p.js', 'a\nMAIN\nc\n');
      const base = commit(lab, 'main changes p.js');
      git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
      write(lab, 'src/p.js', 'a\nBR\nc\n');
      commit(lab, 'branch changes p.js');
      const merged = gitStatus(lab, [...ID, 'merge', '--no-ff', base]);
      assert.equal(merged.status, 1, 'fixture must produce a real conflict');
      write(lab, 'src/p.js', 'a\nMAIN+BR\nc\n');
      const head = commit(lab, 'resolve p.js by hand');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /src\/p\.js/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails an evil merge commit that sneaks in production lines without a conflict', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const ancestor = commit(lab, 'ancestor');
      write(lab, 'src/main.js', 'm\n'.repeat(20));
      const base = commit(lab, 'main advances');
      git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
      write(lab, 'src/br.js', 'b\n'.repeat(10));
      commit(lab, 'branch commit');
      git(lab, [...ID, 'merge', '-q', '--no-commit', '--no-ff', base]);
      write(lab, 'src/evil.js', 'e\n'.repeat(20));
      const head = commit(lab, 'evil merge');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /src\/evil\.js/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('allows a clean merge of main into the branch and counts it as 0', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const ancestor = commit(lab, 'ancestor');
      write(lab, 'src/main.js', 'm\n'.repeat(200));
      const base = commit(lab, 'main adds 200 lines');
      git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
      write(lab, 'src/br.js', 'b\n'.repeat(100));
      commit(lab, 'branch adds 100 lines');
      git(lab, [...ID, 'merge', '-q', '--no-ff', '--no-edit', base]);
      const head = git(lab, ['rev-parse', 'HEAD']);
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /merge ok/);
      assert.match(r.stdout, /added: 100/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('allows a merge commit hand-resolved only on non-production files (e.g. scripts/test-inventory.json)', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      write(lab, 'scripts/test-inventory.json', '{"items":[]}\n');
      const ancestor = commit(lab, 'ancestor');
      write(lab, 'src/main.js', 'm\n'.repeat(200));
      write(lab, 'scripts/test-inventory.json', '{"items":["main"]}\n');
      const base = commit(lab, 'main advances');
      git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
      write(lab, 'src/br.js', 'b\n'.repeat(100));
      write(lab, 'scripts/test-inventory.json', '{"items":["br"]}\n');
      commit(lab, 'branch commit');
      const merged = gitStatus(lab, [...ID, 'merge', '--no-ff', base]);
      assert.equal(merged.status, 1, 'fixture must conflict on test-inventory.json');
      write(lab, 'scripts/test-inventory.json', '{"items":["main","br"]}\n');
      const head = commit(lab, 'resolve test-inventory.json by hand');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /merge ok/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails a merge commit with a modify/delete conflict on a production path even if the modified blob is kept', () => {
    const lab = newLab();
    try {
      write(lab, 'src/dm.js', 'orig\n');
      const ancestor = commit(lab, 'ancestor');
      git(lab, ['rm', '-q', 'src/dm.js']);
      const base = commit(lab, 'main deletes dm.js');
      git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
      write(lab, 'src/dm.js', 'modified\n');
      commit(lab, 'branch modifies dm.js');
      const merged = gitStatus(lab, [...ID, 'merge', '--no-ff', base]);
      assert.equal(merged.status, 1, 'fixture must conflict on dm.js');
      git(lab, ['add', 'src/dm.js']);
      const head = commit(lab, 'keep modified dm.js');
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /src\/dm\.js/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('fails closed (exit 2) on an octopus merge inside the PR range', () => {
    const lab = newLab();
    try {
      write(lab, 'src/a.js', 'base\n');
      const base = commit(lab, 'base');
      write(lab, 'src/b1.js', '1\n');
      const b1 = commit(lab, 'b1');
      git(lab, ['checkout', '-q', '-b', 's2', base]);
      write(lab, 'src/b2.js', '2\n');
      const b2 = commit(lab, 'b2');
      git(lab, ['checkout', '-q', '-b', 's3', base]);
      write(lab, 'src/b3.js', '3\n');
      commit(lab, 'b3');
      git(lab, [...ID, 'merge', '-q', '--no-edit', b1, b2]);
      const head = git(lab, ['rev-parse', 'HEAD']);
      const r = run(lab, ['--base', base, '--head', head]);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /3 parents/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  // The two reviewed merges of PR #1255 are accepted by exact SHA in the trusted policy, nothing else.
  const ACCEPTED = ['1b93d8503f9ac9c0719c225dfc0e68870eed5182', '0366983993c23de7c7fe83e12918b04114c949bb'];
  function evilMergeLab() {
    const lab = newLab();
    write(lab, 'src/a.js', 'base\n');
    const ancestor = commit(lab, 'ancestor');
    write(lab, 'src/main.js', 'm\n');
    const base = commit(lab, 'main advances');
    git(lab, ['checkout', '-q', '-b', 'br', ancestor]);
    write(lab, 'src/br.js', 'b\n');
    commit(lab, 'branch commit');
    git(lab, [...ID, 'merge', '-q', '--no-commit', '--no-ff', base]);
    write(lab, 'src/evil.js', 'e\n');
    return { lab, base, head: commit(lab, 'hand merge') };
  }
  // Copies the gate with the first accepted SHA replaced, since the real merges are not in a lab.
  function gateAccepting(lab, value) {
    const policy = readFileSync(join(HERE, 'prod-lines-policy.mjs'), 'utf8');
    assert.equal(policy.split(ACCEPTED[0]).length, 2, 'the accepted SHA appears once in the policy');
    write(lab, 'gate/prod-lines-policy.mjs', policy.replace(ACCEPTED[0], value));
    for (const name of ['check-prod-lines.mjs', 'prod-lines-diff.mjs', 'prod-lines-exemptions.json']) {
      write(lab, `gate/${name}`, readFileSync(join(HERE, name), 'utf8'));
    }
    return (base, head) => spawnSync(process.execPath, [join(lab, 'gate/check-prod-lines.mjs'), '--base', base, '--head', head],
      { cwd: lab, encoding: 'utf8' });
  }

  it('accepts exactly the two reviewed merge SHAs, in full, in a frozen list', async () => {
    const { ACCEPTED_MERGES } = await import('./prod-lines-policy.mjs');
    assert.deepEqual(ACCEPTED_MERGES, ACCEPTED);
    assert.ok(Object.isFrozen(ACCEPTED_MERGES));
    for (const sha of ACCEPTED_MERGES) assert.match(sha, /^[0-9a-f]{40}$/);
  });

  it('accepts a listed merge, still names its paths, and refuses the same merge under any other SHA', () => {
    const { lab, base, head } = evilMergeLab();
    try {
      const gate = gateAccepting(lab, head);
      const listed = gate(base, head);
      assert.equal(listed.status, 0, listed.stdout + listed.stderr);
      assert.match(listed.stdout, /merge accepted by reviewed SHA, diff: src\/evil\.js/);

      const redone = git(lab, [...ID, 'commit-tree', `${head}^{tree}`, '-p', `${head}^1`, '-p', `${head}^2`, '-m', 'redone']);
      assert.notEqual(redone, head);
      const r = gate(base, redone);
      assert.equal(r.status, 1, 'same tree and parents, other SHA: ' + r.stdout + r.stderr);
      assert.match(r.stderr, /src\/evil\.js/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('refuses another hand merge stacked on a listed one', () => {
    const { lab, base, head } = evilMergeLab();
    try {
      git(lab, ['checkout', '-q', '-b', 'side', base]);
      write(lab, 'src/side.js', 's\n');
      const side = commit(lab, 'side');
      git(lab, ['checkout', '-q', 'br']);
      git(lab, [...ID, 'merge', '-q', '--no-commit', '--no-ff', side]);
      write(lab, 'src/evil2.js', 'e\n');
      const top = commit(lab, 'second hand merge');
      const r = gateAccepting(lab, head)(base, top);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`Merge commit ${top.slice(0, 12)} .*src/evil2\\.js`));
      assert.doesNotMatch(r.stderr, new RegExp(head.slice(0, 12)));
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });

  it('refuses a merge when the list holds only a prefix, a pattern or a range for it', () => {
    const { lab, base, head } = evilMergeLab();
    try {
      for (const value of [head.slice(0, 12), head.slice(0, 39), head.toUpperCase(), '.*', '*', `${base}..${head}`]) {
        const r = gateAccepting(lab, value)(base, head);
        assert.equal(r.status, 1, value + r.stdout + r.stderr);
      }
      assert.equal(run(lab, ['--base', base, '--head', head]).status, 1, 'the shipped list refuses it');
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
});
