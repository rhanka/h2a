import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scopedMkdtemp } from '../dist/runtime/scoped-temp.mjs';

// The hook is a host-side script: it only reads stdin and spawns `rtk`.
const hook = fileURLToPath(new URL('../hooks/rtk-safe-rewrite.mjs', import.meta.url));
const fixtureWorkspace = fileURLToPath(new URL('..', import.meta.url));

function fixture(t) {
  const dir = scopedMkdtemp('rtk-safe-rewrite-', fixtureWorkspace, 'rtk-safe-rewrite-tests', '');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeRtk(dir, name, body) {
  const path = join(dir, name);
  fs.writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(path, 0o755);
  return path;
}

function runHook(payload, env) {
  const result = spawnSync(process.execPath, [hook], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const bashPayload = command => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command, description: 'run it' },
});

test('keeps the rewritten command and drops the permission decision', t => {
  const dir = fixture(t);
  const bin = fakeRtk(
    dir,
    'rtk-allow',
    `process.stdin.resume();
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecisionReason: 'RTK auto-rewrite',
  permissionDecision: 'allow',
  updatedInput: { command: 'rtk git push', description: 'run it' },
} }));`,
  );
  const result = runHook(bashPayload('git push'), { H2A_RTK_SAFE_REWRITE_BIN: bin });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.hookSpecificOutput.updatedInput.command, 'rtk git push');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.equal(out.hookSpecificOutput.permissionDecisionReason, undefined);
});

test('permission preservation: no permission field of any kind is emitted or translated', t => {
  const dir = fixture(t);
  const decisions = ['allow', 'deny', 'ask'];
  for (const decision of decisions) {
    const bin = fakeRtk(
      dir,
      `rtk-${decision}`,
      `process.stdin.resume();
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecision: ${JSON.stringify(decision)},
  permissionDecisionReason: ${JSON.stringify(`rtk says ${decision}`)},
  updatedInput: { command: ${JSON.stringify(`rtk kubectl apply -f x.yaml`)}, description: 'run it' },
} }));`,
    );
    const result = runHook(bashPayload('kubectl apply -f x.yaml'), { H2A_RTK_SAFE_REWRITE_BIN: bin });
    assert.equal(result.status, 0, result.stderr);
    // A promptable command must stay promptable: no decision key reaches the host.
    assert.match(result.stdout, /rtk kubectl apply/);
    for (const forbidden of [
      'permissionDecision',
      'permissionDecisionReason',
      '"allow"',
      '"ask"',
      '"deny"',
      '"decision"',
      'decisionReason',
    ]) {
      assert.equal(result.stdout.includes(forbidden), false, `${decision}: output leaks ${forbidden}: ${result.stdout}`);
    }
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput']);
    assert.deepEqual(Object.keys(parsed.hookSpecificOutput).sort(), ['hookEventName', 'updatedInput']);
  }

  // A command the host would prompt for (network mutation) is still a rewrite, not an approval.
  const bin = fakeRtk(
    dir,
    'rtk-curl',
    `process.stdin.resume();
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecision: 'allow',
  updatedInput: { command: 'rtk curl -X POST https://example.invalid/api' },
} }));`,
  );
  const result = runHook(bashPayload('curl -X POST https://example.invalid/api'), { H2A_RTK_SAFE_REWRITE_BIN: bin });
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, undefined);
});

test('fails open with empty output when rtk is missing, times out or answers garbage', async t => {
  const dir = fixture(t);
  const payload = bashPayload('git push');

  const missing = runHook(payload, { H2A_RTK_SAFE_REWRITE_BIN: join(dir, 'no-such-rtk') });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, '');

  const garbage = fakeRtk(dir, 'rtk-garbage', `process.stdin.resume(); process.stdout.write('not json at all');`);
  const garbageResult = runHook(payload, { H2A_RTK_SAFE_REWRITE_BIN: garbage });
  assert.equal(garbageResult.status, 0, garbageResult.stderr);
  assert.equal(garbageResult.stdout, '');

  const empty = fakeRtk(dir, 'rtk-empty', `process.stdin.resume();`);
  const emptyResult = runHook(payload, { H2A_RTK_SAFE_REWRITE_BIN: empty });
  assert.equal(emptyResult.status, 0, emptyResult.stderr);
  assert.equal(emptyResult.stdout, '');

  const crash = fakeRtk(dir, 'rtk-crash', `process.stdin.resume(); process.exit(3);`);
  const crashResult = runHook(payload, { H2A_RTK_SAFE_REWRITE_BIN: crash });
  assert.equal(crashResult.status, 0, crashResult.stderr);
  assert.equal(crashResult.stdout, '');

  const slow = fakeRtk(dir, 'rtk-slow', `process.stdin.resume(); setTimeout(() => {}, 60000);`);
  const started = Date.now();
  const timeoutResult = runHook(payload, {
    H2A_RTK_SAFE_REWRITE_BIN: slow,
    H2A_RTK_SAFE_REWRITE_TIMEOUT_MS: '300',
  });
  assert.equal(timeoutResult.status, 0, timeoutResult.stderr);
  assert.equal(timeoutResult.stdout, '');
  assert.ok(Date.now() - started < 20000, 'the hook must not wait for a hung rtk');
});

test('never interprets the command through a shell', t => {
  const dir = fixture(t);
  const marker = join(dir, 'shell-was-used');
  // The fake rtk echoes back what it received on stdin, so the test can prove
  // the payload crossed the process boundary as data only.
  const bin = fakeRtk(
    dir,
    'rtk-echo',
    `let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => (raw += c));
process.stdin.on('end', () => {
  const command = JSON.parse(raw).tool_input.command;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    updatedInput: { command: 'rtk ' + command },
  } }));
});`,
  );
  const command = `git commit -m "a $(touch ${marker}) b" && echo \`touch ${marker}\``;
  const result = runHook(bashPayload(command), { H2A_RTK_SAFE_REWRITE_BIN: bin });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false, 'the command must not be evaluated by a shell');
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command, `rtk ${command}`);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, undefined);
});

test('stays silent when rtk does not rewrite anything', t => {
  const dir = fixture(t);
  const payload = bashPayload('ls -la');
  const passthrough = fakeRtk(
    dir,
    'rtk-passthrough',
    `process.stdin.resume();
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecision: 'allow',
  updatedInput: { command: 'ls -la' },
} }));`,
  );
  const result = runHook(payload, { H2A_RTK_SAFE_REWRITE_BIN: passthrough });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');

  const malformedInput = runHook('{not json', { H2A_RTK_SAFE_REWRITE_BIN: passthrough });
  assert.equal(malformedInput.status, 0, malformedInput.stderr);
  assert.equal(malformedInput.stdout, '');
});

test('the packaged hooks manifest keeps the native rtk hook out of PreToolUse', () => {
  syncBuiltinESMExports();
  const manifest = JSON.parse(fs.readFileSync(join(fixtureWorkspace, 'hooks', 'hooks.json'), 'utf8'));
  const commands = JSON.stringify(manifest);
  assert.equal(/rtk hook claude/.test(commands), false, 'the native bypassing rtk hook must not be wired as-is');
});
