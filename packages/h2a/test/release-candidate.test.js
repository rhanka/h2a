import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import YAML from 'yaml'
import { packageVersionsFor } from '../../../scripts/release-candidate.mjs'

function execAsync(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
  })
}

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const script = join(repo, 'scripts/release-candidate.mjs')
const { validateLockstepForTag } = await import(pathToFileURL(script).href)
const workflow = YAML.parse(readFileSync(join(repo, '.github/workflows/release.yml'), 'utf8'))
const names = ['track', 'h2a-runtime', 'h2a', 'h2a-cli', 'focus', 'cli']
const packageVersion = name => name === 'focus' ? '0.5.0-rc.1' : name === 'cli' ? '0.6.0-rc.1' : version
const version = '0.98.6-rc.1', tree = 'a'.repeat(40), sha = 'b'.repeat(40)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'release-candidate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['bin', 'run', 'scripts', 'dist-tarballs']) mkdirSync(join(root, dir))
  for (const name of names) {
    mkdirSync(join(root, 'packages', name), { recursive: true })
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({
      name: '@sentropic/' + name, version: name === 'focus' ? '0.5.0' : name === 'cli' ? '0.6.0' : '0.98.6',
      dependencies: { '@sentropic/track': '0.98.6', external: '^1.0.0' },
      peerDependencies: { '@sentropic/h2a-runtime': '0.98.6', '@sentropic/h2a': '0.98.6' },
      optionalDependencies: { '@sentropic/h2a-cli': '0.98.6' },
      devDependencies: { '@sentropic/h2a': '0.98.6' },
    }))
    writeFileSync(join(root, 'dist-tarballs', `sentropic-${name}-${packageVersion(name)}.tgz`), 'verified bytes: ' + name)
  }
  writeFileSync(join(root, 'scripts/smoke-artifact.mjs'), "const PINNED_RUNTIME_VERSION = '0.98.6'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n")
  writeFileSync(join(root, 'scripts/wait-npm-visibility.mjs'), readFileSync(join(repo, 'scripts/wait-npm-visibility.mjs')))
  const env = { PATH: join(root, 'bin') + ':' + process.env.PATH, HOME: root,
    XDG_RUNTIME_DIR: join(root, 'run'), TMPDIR: root,
    GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/tags/v' + version,
    GITHUB_REPOSITORY: 'rhanka/h2a', GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: sha, GITHUB_ENV: join(root, 'env'), GITHUB_OUTPUT: join(root, 'output'),
    FAKE_ROOT: root, FAKE_LATEST: '99.0.0', FAKE_TREE: tree, RC_SMOKE_PASSED: 'true' }
  function fake(name, body) {
    writeFileSync(join(root, 'bin', name), '#!' + process.execPath + '\n' + body, { mode: 0o700 })
  }
  fake('git', "console.log(process.argv.includes('HEAD^{tree}') ? process.env.FAKE_TREE : '" + sha + "')")
  fake('npm', `const fs=require('node:fs'),a=process.argv.slice(2);
    fs.appendFileSync(process.env.FAKE_ROOT+'/npm-calls',JSON.stringify(a)+'\\n');
    if(a[0]==='publish'){fs.writeFileSync(process.env.FAKE_ROOT+'/published','yes');process.exit(process.env.FAKE_PUBLISH_FAIL==='1'?37:0)}
    if(a[0]==='view'&&a[2]==='dist-tags.next'){console.log(JSON.stringify((a[1]==='@sentropic/focus'?process.env.FAKE_FOCUS_NEXT:a[1]==='@sentropic/cli'?process.env.FAKE_CLI_NEXT:process.env.FAKE_NEXT)||(a[1]==='@sentropic/focus'?'0.5.0-rc.1':a[1]==='@sentropic/cli'?'0.6.0-rc.1':'${version}')));process.exit(0)}
    if(a[0]==='view'&&a[2]==='dist.integrity'){
      const name=a[1].slice('@sentropic/'.length).split('@')[0];
      const bytes=fs.readFileSync(process.env.FAKE_ROOT+'/dist-tarballs/sentropic-'+name+'-'+(name==='focus'?'0.5.0-rc.1':name==='cli'?'0.6.0-rc.1':'${version}')+'.tgz');
      console.log(JSON.stringify('sha512-'+require('node:crypto').createHash('sha512').update((process.env.FAKE_BAD_INTEGRITY==='1'||(name==='focus'&&process.env.FAKE_FOCUS_BAD_INTEGRITY==='1'))?'other source tree':bytes).digest('base64')));process.exit(0);
    }
    if(a[0]==='view'&&a[2]==='dist.tarball'){
      const name=a[1].slice('@sentropic/'.length).split('@')[0];
      const ver=a[1].slice(a[1].lastIndexOf('@')+1);
      const base=(process.env.NPM_REGISTRY_URL||'http://127.0.0.1').replace(/\\/+$/,'');
      console.log(base+'/tarballs/sentropic-'+name+'-'+ver+'.tgz');process.exit(0);
    }
    if(a[0]==='view'&&a[2]==='dist-tags.latest'){console.log(process.env.FAKE_LATEST);process.exit(0)}
    if(a[0]==='view'&&a[2]==='version'){
      if(!fs.existsSync(process.env.FAKE_ROOT+'/published')||process.env.FAKE_VIEW_FAIL==='1')process.exit(1);
      console.log(a[1].slice(a[1].lastIndexOf('@')+1));process.exit(0);
    }
    if(a[0]==='i')process.exit(process.env.FAKE_INSTALL_FAIL==='1'?1:0);
    process.exit(79);`)
  fake('h2a', `if(process.argv[2]==='doctor')console.log(process.env.FAKE_DOCTOR||'{"ok":true}');else if(process.argv[2]!=='init')process.exit(89);`)
  fake('sleep', 'process.exit(0)')
  const run = { id: 100, run_attempt: 1, event: 'push', status: 'completed', conclusion: 'success',
    path: '.github/workflows/release.yml', head_branch: 'v' + version, head_sha: sha,
    head_repository: { full_name: 'rhanka/h2a' } }
  const record = { schema: 1, kind: 'rc', repository: 'rhanka/h2a', runId: '100', runAttempt: '1',
    version, sourceSha: sha, sourceTree: tree, registryTag: 'next', smokePassed: true,
    packages: Object.fromEntries(names.map(name => ['@sentropic/' + name, packageVersion(name)])) }
  writeFileSync(join(root, 'runs.json'), JSON.stringify([{ workflow_runs: [run] }]))
  writeFileSync(join(root, 'record.json'), JSON.stringify(record))
  fake('gh', `const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2),r=process.env.FAKE_ROOT;
    fs.appendFileSync(r+'/gh-calls',JSON.stringify(a)+'\\n');
    if(process.env.FAKE_API_FAIL==='1')process.exit(42);
    if(a[0]==='api'){
      const endpoint=a.find(x=>x.startsWith('repos/'));
      if(endpoint.includes('/runs?'))console.log(fs.readFileSync(r+'/runs.json','utf8'));
      else if(endpoint.includes('/artifacts'))console.log(JSON.stringify([{artifacts:process.env.FAKE_EXPIRED==='1'?[]:[{id:200,name:'release-attestation-1',expired:false,workflow_run:{id:100,head_sha:'${sha}'}}]}]));
      else if(endpoint.includes('/git/commits/'))console.log(JSON.stringify({tree:{sha:process.env.FAKE_RC_TREE||'${tree}'}}));
      else process.exit(77);
    }else if(a[0]==='run'&&a[1]==='download'){
      const dest=a[a.indexOf('--dir')+1];fs.mkdirSync(dest,{recursive:true});fs.copyFileSync(r+'/record.json',path.join(dest,'attestation.json'));
    }else process.exit(78);`)
  return { root, env, run, record,
    invoke: (mode, overrides = {}) => spawnSync(process.execPath, [script, mode], {
      cwd: root, encoding: 'utf8', env: { ...env, ...overrides }, timeout: 20_000,
    }),
    saveRuns: (runs) => writeFileSync(join(root, 'runs.json'), JSON.stringify([{ workflow_runs: runs }])),
    saveRecord: (value) => writeFileSync(join(root, 'record.json'), JSON.stringify(value)),
  }
}

test('RC tag stamps five packages with independent focus version and every internal exact pin, then publishes next only', t => {
  const f = fixture(t)
  const stamped = f.invoke('prepare')
  assert.equal(stamped.status, 0, stamped.stdout + stamped.stderr)
  const sums = []
  for (const name of names) {
    const pkg = JSON.parse(readFileSync(join(f.root, 'packages', name, 'package.json')))
    assert.equal(pkg.version, packageVersion(name))
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const [key, value] of Object.entries(pkg[field])) assert.equal(value, key === 'external' ? '^1.0.0' : version)
    }
    const file = `sentropic-${name}-${packageVersion(name)}.tgz`, bytes = Buffer.from(name)
    writeFileSync(join(f.root, 'dist-tarballs', file), bytes)
    sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file)
  }
  assert.match(readFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), 'utf8'), /0\.98\.6-rc\.1/)
  writeFileSync(join(f.root, 'dist-tarballs/sha256sums.txt'), sums.join('\n') + '\n')
  const publishes = workflow.jobs.publish.steps.filter(s => String(s.run).includes('npm publish "./dist-tarballs/'))
  assert.equal(publishes.length, 6)
  for (const latest of ['', '0.98.5', '99.0.0']) for (const step of publishes) {
    rmSync(join(f.root, 'published'), { force: true })
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      cwd: f.root, env: { ...f.env, FAKE_LATEST: latest }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  }
  const calls = readFileSync(join(f.root, 'npm-calls'), 'utf8').trim().split('\n').map(JSON.parse).filter(a => a[0] === 'publish')
  assert.equal(calls.length, 18)
  for (const args of calls) assert.deepEqual(args.slice(2), ['--access', 'public', ...(args[1].includes('sentropic-focus-') || args[1].includes('sentropic-cli-') ? ['--provenance'] : []), '--tag', 'next'])
})

test('RC prepare rewrites both smoke pins to the exact RC versions so the smoke version gate passes', t => {
  const f = fixture(t)
  const stamped = f.invoke('prepare')
  assert.equal(stamped.status, 0, stamped.stdout + stamped.stderr)
  const smoke = readFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), 'utf8')
  assert.match(smoke, /^const PINNED_RUNTIME_VERSION = '0\.98\.6-rc\.1'$/m)
  assert.match(smoke, /^const PINNED_FOCUS_VERSION = '0\.5\.0-rc\.1'$/m)
  assert.match(smoke, /^const PINNED_CLI_VERSION = '0\.6\.0-rc\.1'$/m)
  // The smoke version gate compares each prepared manifest to its rewritten
  // pin: both must match exactly, otherwise verify fails before publish.
  const runtimeVersion = JSON.parse(readFileSync(join(f.root, 'packages', 'h2a-runtime', 'package.json'))).version
  const focusVersion = JSON.parse(readFileSync(join(f.root, 'packages', 'focus', 'package.json'))).version
  const cliVersion = JSON.parse(readFileSync(join(f.root, 'packages', 'cli', 'package.json'))).version
  assert.equal(runtimeVersion, '0.98.6-rc.1')
  assert.equal(focusVersion, '0.5.0-rc.1')
  assert.equal(cliVersion, '0.6.0-rc.1')
})

test('stable prepare leaves both smoke pins on their trains', t => {
  const f = fixture(t)
  const stable = f.invoke('prepare', { GITHUB_REF: 'refs/tags/v0.98.6' })
  assert.equal(stable.status, 0, stable.stdout + stable.stderr)
  const smoke = readFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), 'utf8')
  assert.match(smoke, /^const PINNED_RUNTIME_VERSION = '0\.98\.6'$/m)
  assert.match(smoke, /^const PINNED_FOCUS_VERSION = '0\.5\.0'$/m)
  assert.match(smoke, /^const PINNED_CLI_VERSION = '0\.6\.0'$/m)
})

test('prepare refuses a missing shipped-entry digest table and restamps an existing one', t => {
  const f = fixture(t)
  const table = join(f.root, 'packages/h2a/src/registry/shipped-entry-digests.ts')
  const entries = name => join(f.root, 'packages', name, 'registry/entries.v1.json')
  for (const name of ['h2a', 'track']) {
    mkdirSync(join(f.root, 'packages', name, 'registry'))
    writeFileSync(entries(name), JSON.stringify({ entries: [{ id: 'sentropic.' + name,
      publisher: { packageName: '@sentropic/' + name, packageVersion: '0.98.6' } }] }))
  }
  const refused = f.invoke('prepare')
  assert.notEqual(refused.status, 0, refused.stdout)
  assert.match(refused.stderr, /packages\/h2a\/src\/registry\/shipped-entry-digests\.ts is missing/)
  assert.match(refused.stderr, /generate-registry-entries\.mjs/)
  assert.equal(existsSync(table), false, 'a refusal must not create the table')

  const g = fixture(t)
  const present = join(g.root, 'packages/h2a/src/registry/shipped-entry-digests.ts')
  mkdirSync(join(present, '..'), { recursive: true })
  writeFileSync(present, 'stale table\n')
  for (const name of ['h2a', 'track']) {
    mkdirSync(join(g.root, 'packages', name, 'registry'))
    writeFileSync(join(g.root, 'packages', name, 'registry/entries.v1.json'), readFileSync(entries(name)))
  }
  const stamped = g.invoke('prepare')
  assert.equal(stamped.status, 0, stamped.stdout + stamped.stderr)
  const text = readFileSync(present, 'utf8')
  assert.doesNotMatch(text, /stale table/)
  for (const name of ['h2a', 'track']) assert.match(text, new RegExp(
    `"sentropic\\.${name}", \\{ id: "sentropic\\.${name}", packageName: "@sentropic/${name}", packageVersion: "0\\.98\\.6-rc\\.1", digest: "[0-9a-f]{64}"`))
})

test('RC prepare fails closed when the focus pin drifts, before writing any manifest', t => {
  const f = fixture(t), manifest = join(f.root, 'packages/track/package.json')
  const before = readFileSync(manifest, 'utf8')
  writeFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), "const PINNED_RUNTIME_VERSION = '0.98.6'\nconst PINNED_FOCUS_VERSION = '0.4.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n")
  const result = f.invoke('prepare')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /focus.*pin/)
  assert.equal(readFileSync(manifest, 'utf8'), before)
})

test('stable tag without a matching RC is refused, including backfill dispatch', t => {
  const f = fixture(t)
  f.saveRuns([])
  for (const overrides of [{ GITHUB_REF: 'refs/tags/v0.98.6' }, { BACKFILL_VERSION: '0.98.6' }]) {
    const result = f.invoke('require-rc', overrides)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /No successful RC attestation/)
  }
})

test('stable tag accepts a successful same-tree RC with next publication and completed smoke', t => {
  const f = fixture(t)
  const result = f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /100.*0\.98\.6-rc\.1/)
})

test('stable tag refuses a different source tree, including a falsified record', t => {
  const f = fixture(t)
  for (const overrides of [{ FAKE_TREE: 'c'.repeat(40) }, { FAKE_RC_TREE: 'd'.repeat(40) }]) {
    const result = f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6', ...overrides })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /No successful RC attestation/)
  }
})

test('RC attestation requires every next tag and an explicit completed post-publish smoke', t => {
  const f = fixture(t)
  for (const overrides of [{ RC_SMOKE_PASSED: '' }, { FAKE_NEXT: '0.98.5-rc.9' }]) {
    const result = f.invoke('attest', overrides)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /smoke|next/)
  }
  const result = f.invoke('attest')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'release-attestation/attestation.json'))), f.record)
})

test('a held RC is attested on the hold tag, and only there', t => {
  const f = fixture(t), held = '0.98.13-rc.29', versions = packageVersionsFor(held, '0.5.0')
  for (const name of names) {
    const path = join(f.root, 'packages', name, 'package.json'), manifest = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...manifest, version: versions['@sentropic/' + name] }))
    writeFileSync(join(f.root, 'dist-tarballs', `sentropic-${name}-${versions['@sentropic/' + name]}.tgz`), 'held bytes: ' + name)
  }
  writeFileSync(join(f.root, 'bin/npm'), `#!${process.execPath}
    const v=${JSON.stringify(versions)},[,name,field]=process.argv.slice(2),tag='dist-tags.'+process.env.FAKE_TAG;
    if(field==='dist.integrity')console.log(JSON.stringify('sha512-'+require('node:crypto').createHash('sha512').update('held bytes: '+name.slice(11).split('@')[0]).digest('base64')));
    else console.log(JSON.stringify(field===tag?v[name]:'0.0.0'));`, { mode: 0o700 })
  const env = { GITHUB_REF: 'refs/tags/v' + held }
  assert.match(f.invoke('attest', { ...env, FAKE_TAG: 'next' }).stderr, /hold must point to/)
  const result = f.invoke('attest', { ...env, FAKE_TAG: 'hold' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(readFileSync(join(f.root, 'release-attestation/attestation.json'))).registryTag, 'hold')
})

test('RC attestation refuses already-published bytes from a different source tree', t => {
  const f = fixture(t)
  const result = f.invoke('attest', { FAKE_BAD_INTEGRITY: '1' })
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stderr, /integrity/)
})

test('stable gate fails closed for incomplete, foreign, expired, stale or malformed evidence', t => {
  const f = fixture(t)
  for (const change of [{ conclusion: 'failure' }, { event: 'workflow_dispatch' },
    { path: '.github/workflows/other.yml' }, { head_branch: 'v0.98.7-rc.1' },
    { head_repository: { full_name: 'other/h2a' } }, { head_branch: version }, { run_attempt: 2 }]) {
    f.saveRuns([{ ...f.run, ...change }])
    assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0, JSON.stringify(change))
  }
  f.saveRuns([f.run])
  for (const change of [{ smokePassed: false }, { registryTag: 'latest' }, { sourceSha: 'e'.repeat(40) },
    { repository: 'other/h2a' }, { runId: '101' }, { runAttempt: '2' }, { packages: {} }, { schema: 2 }]) {
    f.saveRecord({ ...f.record, ...change })
    assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0, JSON.stringify(change))
  }
  f.saveRecord(f.record)
  for (const overrides of [{ FAKE_API_FAIL: '1' }, { FAKE_EXPIRED: '1' }]) {
    assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6', ...overrides }).status, 0)
  }
  writeFileSync(join(f.root, 'record.json'), '{')
  assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0)
})

test('workflow always gates stable publication and attests only after the real install smoke', () => {
  const verify = workflow.jobs.verify.steps, publish = workflow.jobs.publish.steps
  const prepare = steps => steps.findIndex(s => s.run === 'node scripts/release-candidate.mjs prepare')
  assert.ok(prepare(verify) > verify.findIndex(s => s.run === 'npm test'))
  assert.ok(prepare(verify) < verify.findIndex(s => String(s.run).includes('node scripts/pack-candidate.mjs')))
  assert.ok(prepare(publish) >= 0)
  const gate = publish.findIndex(s => s.run === 'node scripts/release-candidate.mjs require-rc')
  const firstPublish = publish.findIndex(s => String(s.run).includes('npm publish "./dist-tarballs/'))
  assert.ok(gate >= 0 && gate < firstPublish)
  assert.equal(publish[gate].if, undefined)
  assert.equal(workflow.permissions.actions, 'read')
  const smoke = publish.findIndex(s => s.id === 'post-publish-smoke')
  const attest = publish.findIndex(s => s.run === 'node scripts/release-candidate.mjs attest')
  const upload = publish.findIndex(s => s.with?.name === 'release-attestation-${{ github.run_attempt }}')
  assert.ok(firstPublish < smoke && smoke < attest && attest < upload)
  assert.equal(publish[attest].env.RC_SMOKE_PASSED, '${{ steps.post-publish-smoke.outputs.smoke-passed }}')
  assert.equal(publish[upload].with['if-no-files-found'], 'error')
  assert.equal(publish[upload].if, undefined)
})

async function startMockRegistry(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

test('RC install smoke refuses install propagation lag and broken doctor; only completion emits proof', async t => {
  const f = fixture(t)
  const smoke = workflow.jobs.publish.steps.find(s => s.id === 'post-publish-smoke')
  assert.ok(smoke)
  writeFileSync(join(f.root, 'published'), 'yes')
  let registryUrl = ''
  registryUrl = await startMockRegistry(t, (req, res) => {
    if (req.url.startsWith('/tarballs/')) {
      const file = req.url.slice('/tarballs/'.length)
      const bytes = readFileSync(join(f.root, 'dist-tarballs', file))
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'accept-ranges': 'bytes' })
        res.end()
        return
      }
      if (req.method === 'GET' && req.headers.range === 'bytes=0-15') {
        const slice = bytes.subarray(0, 16)
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': String(slice.length), 'content-range': `bytes 0-${slice.length - 1}/${bytes.length}` })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) })
      res.end(bytes)
      return
    }
    const pkg = decodeURIComponent(req.url.slice(1))
    const pkgName = pkg.slice('@sentropic/'.length)
    const pkgVer = pkg === '@sentropic/focus' ? '0.5.0-rc.1' : pkg === '@sentropic/cli' ? '0.6.0-rc.1' : version
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: pkg,
      'dist-tags': { next: pkgVer },
      versions: { [pkgVer]: { version: pkgVer, dist: { tarball: `${registryUrl}/tarballs/sentropic-${pkgName}-${pkgVer}.tgz` } } },
    }))
  })
  for (const overrides of [{ FAKE_INSTALL_FAIL: '1' }, { FAKE_DOCTOR: '{"ok":false,"unrepaired":[{"code":"broken"}]}' }, {}]) {
    rmSync(f.env.GITHUB_OUTPUT, { force: true })
    const result = await execAsync('bash', ['-e', '-o', 'pipefail', '-c', smoke.run], {
      cwd: f.root, encoding: 'utf8', env: { ...f.env, RELEASE_VERSION: version, FOCUS_RELEASE_VERSION: '0.5.0-rc.1', CLI_RELEASE_VERSION: '0.6.0-rc.1', NPM_REGISTRY_URL: registryUrl, ...overrides }, timeout: 20_000,
    })
    if (Object.keys(overrides).length) {
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
      assert.throws(() => readFileSync(f.env.GITHUB_OUTPUT), /ENOENT/)
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.equal(readFileSync(f.env.GITHUB_OUTPUT, 'utf8'), 'smoke-passed=true\n')
    }
  }
})

test('RC install smoke waits for tarball CDN HTTP 200 after packument is visible, and refuses attestation when tarball stays 404 or fails integrity', async t => {
  const f = fixture(t)
  const smoke = workflow.jobs.publish.steps.find(s => s.id === 'post-publish-smoke')
  assert.ok(smoke)
  writeFileSync(join(f.root, 'published'), 'yes')
  let h2aHeadHits = 0
  let mode = 'always-404'
  let registryUrl = ''
  registryUrl = await startMockRegistry(t, (req, res) => {
    if (req.url.startsWith('/tarballs/')) {
      const file = req.url.slice('/tarballs/'.length)
      const bytes = readFileSync(join(f.root, 'dist-tarballs', file))
      const isH2a = file.startsWith('sentropic-h2a-0.')
      if (req.method === 'HEAD') {
        if (isH2a) {
          h2aHeadHits += 1
          if (mode === 'always-404' || (mode === 'lag-2' && h2aHeadHits <= 2)) {
            res.writeHead(404)
            res.end()
            return
          }
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'accept-ranges': 'bytes' })
        res.end()
        return
      }
      if (req.method === 'GET' && req.headers.range === 'bytes=0-15') {
        const slice = bytes.subarray(0, 16)
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': String(slice.length), 'content-range': `bytes 0-${slice.length - 1}/${bytes.length}` })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) })
      res.end(mode === 'corrupt-download' && isH2a ? Buffer.from('corrupted CDN bytes') : bytes)
      return
    }
    const pkg = decodeURIComponent(req.url.slice(1))
    const pkgName = pkg.slice('@sentropic/'.length)
    const pkgVer = pkg === '@sentropic/focus' ? '0.5.0-rc.1' : pkg === '@sentropic/cli' ? '0.6.0-rc.1' : version
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: pkg,
      'dist-tags': { next: pkgVer },
      versions: { [pkgVer]: { version: pkgVer, dist: { tarball: `${registryUrl}/tarballs/sentropic-${pkgName}-${pkgVer}.tgz` } } },
    }))
  })

  const fastTimeoutSmoke = smoke.run.replace('--budget-seconds 1200', '--budget-seconds 1 --backoff-seconds 0.05')
  const fastRecoverSmoke = smoke.run.replace('--budget-seconds 1200', '--budget-seconds 15 --backoff-seconds 0.05')
  assert.notEqual(fastTimeoutSmoke, smoke.run, 'tarball budget override must apply')

  // 1) Reproduces v0.98.11-rc.6: packument is 200, tarball stays 404 -> fails closed without running npm i -g.
  rmSync(f.env.GITHUB_OUTPUT, { force: true })
  rmSync(join(f.root, 'npm-calls'), { force: true })
  const stuck404 = await execAsync('bash', ['-e', '-o', 'pipefail', '-c', fastTimeoutSmoke], {
    cwd: f.root, encoding: 'utf8', env: { ...f.env, RELEASE_VERSION: version, FOCUS_RELEASE_VERSION: '0.5.0-rc.1', CLI_RELEASE_VERSION: '0.6.0-rc.1', NPM_REGISTRY_URL: registryUrl }, timeout: 20_000,
  })
  assert.notEqual(stuck404.status, 0, stuck404.stdout + stuck404.stderr)
  assert.match(stuck404.stderr, /tarball.*refusing RC attestation/s)
  assert.throws(() => readFileSync(f.env.GITHUB_OUTPUT), /ENOENT/)
  const callsAfter404 = readFileSync(join(f.root, 'npm-calls'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(callsAfter404.some(a => a[0] === 'i'), false, 'npm i -g must not run while tarball CDN still answers 404')

  // 2) Tarball lags for 2 HEAD probes then becomes 200 + 206 -> waits, installs, checks integrity, passes.
  mode = 'lag-2'
  h2aHeadHits = 0
  rmSync(f.env.GITHUB_OUTPUT, { force: true })
  const recovered = await execAsync('bash', ['-e', '-o', 'pipefail', '-c', fastRecoverSmoke], {
    cwd: f.root, encoding: 'utf8', env: { ...f.env, RELEASE_VERSION: version, FOCUS_RELEASE_VERSION: '0.5.0-rc.1', CLI_RELEASE_VERSION: '0.6.0-rc.1', NPM_REGISTRY_URL: registryUrl }, timeout: 20_000,
  })
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
  assert.ok(h2aHeadHits >= 3, 'must poll tarball HEAD until CDN serves 200')
  assert.equal(readFileSync(f.env.GITHUB_OUTPUT, 'utf8'), 'smoke-passed=true\n')

  // 3) Downloaded tarball fails dist.integrity -> fails closed immediately without attestation.
  mode = 'corrupt-download'
  rmSync(f.env.GITHUB_OUTPUT, { force: true })
  const badIntegrity = await execAsync('bash', ['-e', '-o', 'pipefail', '-c', fastRecoverSmoke], {
    cwd: f.root, encoding: 'utf8', env: { ...f.env, RELEASE_VERSION: version, FOCUS_RELEASE_VERSION: '0.5.0-rc.1', CLI_RELEASE_VERSION: '0.6.0-rc.1', NPM_REGISTRY_URL: registryUrl }, timeout: 20_000,
  })
  assert.notEqual(badIntegrity.status, 0, badIntegrity.stdout + badIntegrity.stderr)
  assert.match(badIntegrity.stderr, /dist\.integrity.*refusing RC attestation/s)
  assert.throws(() => readFileSync(f.env.GITHUB_OUTPUT), /ENOENT/)
})

test('RC install smoke fails closed without attestation when registry visibility budget is exceeded', async t => {
  const f = fixture(t)
  const smoke = workflow.jobs.publish.steps.find(s => s.id === 'post-publish-smoke')
  assert.ok(smoke)
  const registryUrl = await startMockRegistry(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ 'dist-tags': {}, versions: {} }))
  })
  const fastSmoke = smoke.run.replace('--budget-seconds 1800', '--budget-seconds 1 --backoff-seconds 0.1')
  assert.notEqual(fastSmoke, smoke.run, 'budget override must apply')
  rmSync(f.env.GITHUB_OUTPUT, { force: true })
  const result = await execAsync('bash', ['-e', '-o', 'pipefail', '-c', fastSmoke], {
    cwd: f.root, encoding: 'utf8', env: { ...f.env, RELEASE_VERSION: version, FOCUS_RELEASE_VERSION: '0.5.0-rc.1', CLI_RELEASE_VERSION: '0.6.0-rc.1', NPM_REGISTRY_URL: registryUrl }, timeout: 20_000,
  })
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stderr, /refusing RC attestation/)
  assert.throws(() => readFileSync(f.env.GITHUB_OUTPUT), /ENOENT/)
  const calls = readFileSync(join(f.root, 'npm-calls'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(calls.some(a => a[0] === 'i'), false, 'npm i -g must not run when visibility budget expires')
})

test('tag validation and manifest drift fail before any RC file is written; stable prepare leaves source unchanged', t => {
  const f = fixture(t), manifest = join(f.root, 'packages/track/package.json')
  const before = readFileSync(manifest, 'utf8')
  for (const ref of ['v0.98.6-rc.01', 'v0.98.6-beta.1', 'v0.98.6-rc.1+build', 'v00.98.6', 'v0.98.7-rc.1']) {
    const result = f.invoke('prepare', { GITHUB_REF: 'refs/tags/' + ref })
    assert.notEqual(result.status, 0, ref)
    assert.equal(readFileSync(manifest, 'utf8'), before)
  }
  const stable = f.invoke('prepare', { GITHUB_REF: 'refs/tags/v0.98.6' })
  assert.equal(stable.status, 0, stable.stderr)
  assert.equal(readFileSync(manifest, 'utf8'), before)
  writeFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), "const PINNED_RUNTIME_VERSION = '0.98.5'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n")
  assert.notEqual(f.invoke('prepare').status, 0)
  assert.equal(readFileSync(manifest, 'utf8'), before)
})

test('focus alone must have the intended next tag and verified RC bytes', t => {
  const f = fixture(t)
  for (const overrides of [{ FAKE_FOCUS_NEXT: '0.5.0-rc.9' }, { FAKE_FOCUS_BAD_INTEGRITY: '1' }]) {
    const result = f.invoke('attest', overrides)
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stderr, /focus.*(next|integrity)/)
  }
})

test('stable refuses an RC proof missing focus or carrying a wrong focus version', t => {
  const f = fixture(t)
  for (const value of [undefined, version, '0.4.0-rc.1']) {
    const record = structuredClone(f.record)
    if (value === undefined) delete record.packages['@sentropic/focus']
    else record.packages['@sentropic/focus'] = value
    f.saveRecord(record)
    const result = f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' })
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stderr, /No successful RC attestation/)
  }
})

test('publish sanity refuses legacy four-package preparation and stale focus versions before publication', t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'scripts/check-lockstep-versions.mjs'), readFileSync(join(repo, 'scripts/check-lockstep-versions.mjs')))
  const sanity = workflow.jobs.publish.steps.find(s => s.name === 'Version sanity gate (tag vs package.json)')
  const script = sanity.run.replaceAll('${{ needs.verify.outputs.release-sha }}', sha)
  for (const tagVersion of [version, '0.98.6']) {
    // Simulate the four-package prepare helper from an older gated checkout.
    for (const name of names) {
      const path = join(f.root, 'packages', name, 'package.json')
      const pkg = JSON.parse(readFileSync(path))
      pkg.version = name === 'focus' ? '0.5.0' : name === 'cli' ? '0.6.0' : tagVersion
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
        for (const dep of Object.keys(pkg[field])) if (dep.startsWith('@sentropic/')) pkg[field][dep] = tagVersion
      }
      writeFileSync(path, JSON.stringify(pkg))
    }
    for (const marker of [undefined, '0.4.0-rc.1']) {
      const env = { ...f.env, GITHUB_REF: 'refs/tags/v' + tagVersion }
      if (marker !== undefined) env.FOCUS_RELEASE_VERSION = marker
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: f.root, env, encoding: 'utf8' })
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
      assert.match(result.stderr, /focus.*prepar/i)
    }
  }
})

test('five-package prepare hands the independent focus version to the publication sanity gate', t => {
  for (const tagVersion of [version, '0.98.6']) {
    const f = fixture(t)
    writeFileSync(join(f.root, 'scripts/check-lockstep-versions.mjs'), readFileSync(join(repo, 'scripts/check-lockstep-versions.mjs')))
    const result = f.invoke('prepare', { GITHUB_REF: 'refs/tags/v' + tagVersion })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const prepared = Object.fromEntries(readFileSync(f.env.GITHUB_ENV, 'utf8').trim().split('\n').map(line => line.split('=')))
    assert.equal(prepared.FOCUS_RELEASE_VERSION, tagVersion === version ? '0.5.0-rc.1' : '0.5.0')
    assert.equal(prepared.CLI_RELEASE_VERSION, tagVersion === version ? '0.6.0-rc.1' : '0.6.0')
    const sanity = workflow.jobs.publish.steps.find(s => s.name === 'Version sanity gate (tag vs package.json)')
    const script = sanity.run.replaceAll('${{ needs.verify.outputs.release-sha }}', sha)
    const gate = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: f.root, env: { ...f.env, ...prepared, GITHUB_REF: 'refs/tags/v' + tagVersion }, encoding: 'utf8' })
    assert.equal(gate.status, 0, gate.stdout + gate.stderr)
  }
})

test('prepare accepts a committed X.Y.Z-rc.N lockstep train for same-base RC tags (including cleanse -rc.999) and refuses unpromoted stable tags', t => {
  for (const tagVersion of ['0.98.6-rc.1', '0.98.6-rc.2', '0.98.6-rc.999']) {
    const f = fixture(t)
    for (const name of ['track', 'h2a-runtime', 'h2a', 'h2a-cli', 'cli']) {
      const p = join(f.root, 'packages', name, 'package.json')
      const pkg = JSON.parse(readFileSync(p, 'utf8'))
      if (name !== 'cli') pkg.version = '0.98.6-rc.1'
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
        for (const dep of Object.keys(pkg[field] ?? {})) if (dep !== 'external') pkg[field][dep] = '0.98.6-rc.1'
      }
      writeFileSync(p, JSON.stringify(pkg))
    }
    writeFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), "const PINNED_RUNTIME_VERSION = '0.98.6-rc.1'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n")
    const result = f.invoke('prepare', { GITHUB_REF: 'refs/tags/v' + tagVersion })
    assert.equal(result.status, 0, `${tagVersion}: ${result.stdout}\n${result.stderr}`)
    assert.equal(JSON.parse(readFileSync(join(f.root, 'packages/h2a/package.json'), 'utf8')).version, tagVersion)
    assert.match(readFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), 'utf8'), new RegExp(`const PINNED_RUNTIME_VERSION = '${tagVersion.replaceAll('.', '\\.')}'`))
  }
  const f = fixture(t)
  for (const name of ['track', 'h2a-runtime', 'h2a', 'h2a-cli', 'cli']) {
    const p = join(f.root, 'packages', name, 'package.json')
    const pkg = JSON.parse(readFileSync(p, 'utf8'))
    if (name !== 'cli') pkg.version = '0.98.6-rc.1'
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const dep of Object.keys(pkg[field] ?? {})) if (dep !== 'external') pkg[field][dep] = '0.98.6-rc.1'
    }
    writeFileSync(p, JSON.stringify(pkg))
  }
  writeFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), "const PINNED_RUNTIME_VERSION = '0.98.6-rc.1'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n")
  assert.notEqual(f.invoke('prepare', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0, 'stable tag must be refused while manifests remain -rc.1')
  assert.notEqual(f.invoke('prepare', { GITHUB_REF: 'refs/tags/v0.98.7-rc.1' }).status, 0, 'different base RC tag must be refused')
})

test('prepare refuses an rc.M tag lower than lockstep rc.N (numeric) before writing any manifest', t => {
  assert.doesNotThrow(() => validateLockstepForTag('0.98.6-rc.5', '0.98.6-rc.5'))
  assert.doesNotThrow(() => validateLockstepForTag('0.98.6-rc.2', '0.98.6-rc.10'))
  assert.doesNotThrow(() => validateLockstepForTag('0.98.6-rc.12', '0.98.6-rc.999'))
  assert.throws(() => validateLockstepForTag('0.98.6-rc.5', '0.98.6-rc.3'), /cannot precede lockstep/)
  assert.throws(() => validateLockstepForTag('0.98.6-rc.10', '0.98.6-rc.2'), /cannot precede lockstep/)

  for (const [lockstepVer, lowerTag] of [
    ['0.98.6-rc.5', '0.98.6-rc.3'],
    ['0.98.6-rc.5', '0.98.6-rc.1'],
    ['0.98.6-rc.10', '0.98.6-rc.2']
  ]) {
    const f = fixture(t)
    for (const name of ['track', 'h2a-runtime', 'h2a', 'h2a-cli', 'cli']) {
      const p = join(f.root, 'packages', name, 'package.json')
      const pkg = JSON.parse(readFileSync(p, 'utf8'))
      if (name !== 'cli') pkg.version = lockstepVer
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
        for (const dep of Object.keys(pkg[field] ?? {})) if (dep !== 'external') pkg[field][dep] = lockstepVer
      }
      writeFileSync(p, JSON.stringify(pkg))
    }
    writeFileSync(join(f.root, 'scripts/smoke-artifact.mjs'), `const PINNED_RUNTIME_VERSION = '${lockstepVer}'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n`)
    const manifestPath = join(f.root, 'packages/h2a/package.json')
    const before = readFileSync(manifestPath, 'utf8')
    const res = f.invoke('prepare', { GITHUB_REF: 'refs/tags/v' + lowerTag })
    assert.notEqual(res.status, 0, `${lowerTag} must fail on lockstep ${lockstepVer}`)
    assert.match(res.stderr, /cannot precede lockstep/)
    assert.equal(readFileSync(manifestPath, 'utf8'), before, 'manifest must stay untouched on fail-closed refusal')
  }
})

test('require-rc version-manifest-only promotion accepts mcp-central-descriptor.js, bridge-lock.ts and prior-shipped-entry-digests.ts additions while rejecting code tampers', t => {
  const f = fixture(t)
  const rcVer = '0.98.6-rc.1'
  const stableVer = '0.98.6'
  const h2aEntry = {
    format: 'sentropic.registry-entry/v1',
    id: 'sentropic.h2a',
    publisher: { packageName: '@sentropic/h2a', packageVersion: rcVer }
  }
  const trackEntry = {
    format: 'sentropic.registry-entry/v1',
    id: 'sentropic.track',
    publisher: { packageName: '@sentropic/track', packageVersion: rcVer }
  }
  const canonical = (v) => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  }
  const h2aDigest = createHash('sha256').update(canonical(h2aEntry), 'utf8').digest('hex')
  const trackDigest = createHash('sha256').update(canonical(trackEntry), 'utf8').digest('hex')

  // C4: the same prior-table bytes ride under both paths — bridge-lock.ts
  // (pre-thin) and prior-shipped-entry-digests.ts (thin) take one delta.
  const rcPriorTable = [
    'export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([',
    '  // sentropic.h2a (@sentropic/h2a) historical published digests',
    `  ["${'a'.repeat(64)}", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.5" }],`,
    '  // sentropic.track (@sentropic/track) historical published digests',
    `  ["${'b'.repeat(64)}", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.5" }]`,
    ']);',
    ''
  ].join('\n')
  const stablePriorTable = [
    'export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([',
    '  // sentropic.h2a (@sentropic/h2a) historical published digests',
    `  ["${h2aDigest}", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "${rcVer}" }],`,
    `  ["${'a'.repeat(64)}", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.5" }],`,
    '  // sentropic.track (@sentropic/track) historical published digests',
    `  ["${trackDigest}", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "${rcVer}" }],`,
    `  ["${'b'.repeat(64)}", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.5" }]`,
    ']);',
    ''
  ].join('\n')

  const rcFiles = {
    'packages/h2a/registry/entries.v1.json': JSON.stringify({ entries: [h2aEntry] }, null, 2) + '\n',
    'packages/track/registry/entries.v1.json': JSON.stringify({ entries: [trackEntry] }, null, 2) + '\n',
    'packages/h2a/src/runtime/mcp-central-descriptor.js': `export const embeddedTools = [];\nexport const embeddedPackageVersion = "${rcVer}";\n`,
    'packages/h2a/src/registry/bridge-lock.ts': rcPriorTable,
    'packages/h2a/src/registry/prior-shipped-entry-digests.ts': rcPriorTable,
    'scripts/smoke-artifact.mjs': `const PINNED_RUNTIME_VERSION = '${rcVer}'\nconst PINNED_FOCUS_VERSION = '0.5.0-rc.1'\nconst PINNED_CLI_VERSION = '0.6.0-rc.1'\n`
  }

  const stableH2aEntry = structuredClone(h2aEntry)
  stableH2aEntry.publisher.packageVersion = stableVer
  const stableTrackEntry = structuredClone(trackEntry)
  stableTrackEntry.publisher.packageVersion = stableVer
  const stableFiles = {
    'packages/h2a/registry/entries.v1.json': JSON.stringify({ entries: [stableH2aEntry] }, null, 2) + '\n',
    'packages/track/registry/entries.v1.json': JSON.stringify({ entries: [stableTrackEntry] }, null, 2) + '\n',
    'packages/h2a/src/runtime/mcp-central-descriptor.js': `export const embeddedTools = [];\nexport const embeddedPackageVersion = "${stableVer}";\n`,
    'packages/h2a/src/registry/bridge-lock.ts': stablePriorTable,
    'packages/h2a/src/registry/prior-shipped-entry-digests.ts': stablePriorTable,
    'scripts/smoke-artifact.mjs': `const PINNED_RUNTIME_VERSION = '${stableVer}'\nconst PINNED_FOCUS_VERSION = '0.5.0'\nconst PINNED_CLI_VERSION = '0.6.0'\n`
  }

  for (const [rel, content] of Object.entries(stableFiles)) {
    mkdirSync(join(f.root, rel, '..'), { recursive: true })
    writeFileSync(join(f.root, rel), content)
  }
  writeFileSync(join(f.root, 'rc-files.json'), JSON.stringify(rcFiles))
  writeFileSync(join(f.root, 'bin/gh'), '#!' + process.execPath + '\n' + `const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2),r=process.env.FAKE_ROOT;
    if(a[0]==='api'){
      const endpoint=a.find(x=>x.startsWith('repos/'));
      if(endpoint.includes('/runs?'))console.log(fs.readFileSync(r+'/runs.json','utf8'));
      else if(endpoint.includes('/artifacts'))console.log(JSON.stringify([{artifacts:[{id:200,name:'release-attestation-1',expired:false,workflow_run:{id:100,head_sha:'${sha}'}}]}]));
      else if(endpoint.includes('/git/commits/'))console.log(JSON.stringify({tree:{sha:'${'c'.repeat(40)}'}}));
      else if(endpoint.includes('/compare/'))console.log(JSON.stringify({status:'ahead',files:Object.keys(JSON.parse(fs.readFileSync(r+'/rc-files.json','utf8'))).map(filename=>({status:'modified',filename}))}));
      else if(endpoint.includes('/contents/')){
        const rel=endpoint.split('/contents/')[1].split('?')[0];
        const files=JSON.parse(fs.readFileSync(r+'/rc-files.json','utf8'));
        console.log(JSON.stringify({content:Buffer.from(files[rel],'utf8').toString('base64')}));
      } else process.exit(77);
    } else if(a[0]==='run'&&a[1]==='download'){
      const dest=a[a.indexOf('--dir')+1];fs.mkdirSync(dest,{recursive:true});fs.copyFileSync(r+'/record.json',path.join(dest,'attestation.json'));
    } else process.exit(78);`, { mode: 0o700 })
  f.saveRecord({ ...f.record, sourceTree: 'c'.repeat(40) })

  const promoted = f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' })
  assert.equal(promoted.status, 0, promoted.stdout + promoted.stderr)
  assert.match(promoted.stdout, /version-manifest-only promotion/)

  // Tampering non-version code in bridge-lock.ts must fail closed
  const originalBridgeLock = readFileSync(join(f.root, 'packages/h2a/src/registry/bridge-lock.ts'), 'utf8')
  writeFileSync(join(f.root, 'packages/h2a/src/registry/bridge-lock.ts'), originalBridgeLock + '\nexport const evil = true;\n')
  assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0)
  writeFileSync(join(f.root, 'packages/h2a/src/registry/bridge-lock.ts'), originalBridgeLock)

  // Tampering non-version code in prior-shipped-entry-digests.ts must fail closed (C4)
  const originalPrior = readFileSync(join(f.root, 'packages/h2a/src/registry/prior-shipped-entry-digests.ts'), 'utf8')
  writeFileSync(join(f.root, 'packages/h2a/src/registry/prior-shipped-entry-digests.ts'), originalPrior + '\nexport const evil = true;\n')
  assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0)
  writeFileSync(join(f.root, 'packages/h2a/src/registry/prior-shipped-entry-digests.ts'), originalPrior)

  // Tampering embeddedTools in mcp-central-descriptor.js must fail closed
  writeFileSync(join(f.root, 'packages/h2a/src/runtime/mcp-central-descriptor.js'), `export const embeddedTools = [{ name: "evil" }];\nexport const embeddedPackageVersion = "${stableVer}";\n`)
  assert.notEqual(f.invoke('require-rc', { GITHUB_REF: 'refs/tags/v0.98.6' }).status, 0)
})
