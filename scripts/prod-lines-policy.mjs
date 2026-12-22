// Path policy for the sota-150 pilot (increment G2, design r2 section 3). Structural low-risk
// eligibility only: no checker consumes it yet, so no gate relaxation. Root-anchored, case-sensitive
// globs: braces are finite alternatives, `*` stays within one component, `**` is zero or more components.
import { spawnSync } from 'node:child_process';

// G3: Git blob of the reviewed scripts/prod-lines-exemptions.json; --ci refuses any other bytes.
export const EXEMPTIONS_BLOB = '698c4ab00c32976eecb89c9feacab676ea8153e6';

// Reviewed hand merges of PR #1255 (thin h2a on cluster-mesh), accepted by exact full commit SHA only:
// the SHA binds the tree and both parents, so an amended, rebased or redone merge is refused again.
// Evidence: PROD-LINES-PROOF.md (h2a-1255 review, verdict NOTHING LOST against cluster-mesh 0.48.1;
// 0.48.2 only spot-checked) and prod-lines-files.md. Never add a pattern, a range or a short SHA.
export const ACCEPTED_MERGES = Object.freeze([
  '1b93d8503f9ac9c0719c225dfc0e68870eed5182',
  '0366983993c23de7c7fe83e12918b04114c949bb',
]);

const WORDS = '{trust,security,protocol,identity,signing,signature,policy}';
export const SENSITIVE = [
  `**/*${WORDS}*`, `**/*${WORDS}*/**`,
  // Conductor trust and grants
  'packages/h2a/src/runtime/{trust,governance,enrollment,subcontractors}/**', 'packages/h2a/src/runtime/onboarding-core.ts',
  'packages/h2a-runtime/src/{trust-*,agy-*,onboarding-core.ts}',
  // Identity and possession
  'packages/h2a/src/{identity*,nhi*}', 'packages/h2a/src/runtime/{identity,local-files}/**', 'packages/h2a-runtime/src/identity-cull/**',
  'packages/h2a-runtime/src/{identity*,proc-identity*,upgrade-watch-identity*}', 'packages/agent-stats/src/{identity,redact}.ts',
  // Signing, artifacts and protocol vocabulary
  'packages/h2a/src/{authority,canonical,signature,envelope,types,session,artifacts,comprehension-attestation,confiance,journal,replay}.ts',
  'packages/h2a/src/runtime/{send,cluster-mesh-messaging}.ts', 'packages/h2a/src/runtime/{sysml,drive}/**',
  // Governance and policy inputs
  'packages/h2a/src/{policy-*,governance-*,contractual.ts,disclosure.ts,jurisdiction.ts}',
  'packages/h2a/{delegation-router,src/delegation-router,hooks,skills}/**', 'packages/track/skills/**', 'org.h2a.yaml',
  // Remote protocol and effect authority
  'packages/{remote-protocol,remote-k8s-orchestrator}/**', 'packages/h2a/src/runtime/{remote,remote-agent,handover,upgrade}/**',
  'packages/h2a/src/runtime/unmanaged-handover.ts', 'packages/h2a-runtime/src/{remote-*,protocol-*}',
  // MCP, admission and host integrations
  'packages/h2a/src/{mcp.ts,cli-contract.ts,cli-command-map.ts}', 'packages/h2a/src/runtime/mcp*', 'packages/h2a/src/runtime/mcp*/**',
  'packages/h2a/{registry,schema,src/registry,src/hosts,src/memory,src/runtime/memory}/**', 'docs/contracts/**',
  // Runtime confinement, sessions and identity protocols
  'packages/h2a-runtime/src/{admission-*,auth-*,cage-*,cli-upgrade-*,d2-*,lane-*,launch-*,session-*,secrets.ts,central-mcp.ts,config.ts,index.ts}',
  'packages/h2a-runtime/src/{desktop-github,gateway-host,human-intent,native-terminal,sentropic,session-proxy}/**',
  // Service and deployment boundaries
  'apps/control-plane/**', 'apps/focus/src/{lib/server,routes}/**', 'packages/cli/src/agent/**', 'deploy/**',
  // Track integrity and presentation security
  '.track/**', 'packages/track/src/{accept,branch,capture,events,journal,lease,mcp,registry}/**',
  'packages/track/src/{workspace-id,write-policy,report/format}.ts', 'packages/focus/{schemas,src/artifact,src/validation}/**',
  'packages/focus/src/render/theme.ts', 'packages/h2a/focus-kit/**',
  // Enforcement and supply chain
  '.github/**', '.githooks/**', '.security/**', '.gitattributes', '**/.gitattributes', 'CODEOWNERS', 'docs/CODEOWNERS', 'scripts/**',
  '**/package.json', '**/package-lock.json', '**/Dockerfile',
];
// Positive low-risk families: eligible sources and same-family companions (companions must also be
// excluded by isProductionPath). Shared companions apply to every family.
export const FAMILIES = {
  'runtime-help': {
    sources: ['packages/h2a-runtime/src/cli-help-groups.ts', 'packages/h2a-runtime/src/human-output/catalog-{en,fr}.ts'],
    companions: ['packages/h2a-runtime/src/human-output.test.ts', 'packages/h2a/test/cli-command-map.test.js'],
  },
  'track-display': {
    sources: ['packages/track/src/report/{friendly,owner-table-strings,stage-status-lexicon}.ts'],
    companions: ['packages/track/src/report/*.test.ts'],
  },
  'focus-terminal': {
    sources: ['packages/focus/src/render/terminal.ts'],
    companions: ['packages/focus/tests/*.spec.ts', 'packages/track/src/focus-vendor/render/terminal.{js,js.map,d.ts,d.ts.map}'],
  },
};
const SHARED = ['BRANCH.md', 'plan/*-BRANCH_*.md', 'docs/**/*.md'];

const expand = (g) => {
  const m = /\{([^{}]*)\}/.exec(g);
  return m ? m[1].split(',').flatMap((alt) => expand(g.slice(0, m.index) + alt + g.slice(m.index + m[0].length))) : [g];
};
const segment = (s) => new RegExp(`^${s.split('*').map((x) => x.replace(/[.+?^$()|[\]\\{}]/g, '\\$&')).join('[^/]*')}$`, 's');
const compile = (globs) => globs.flatMap(expand).map((g) => g.split('/').map((s) => (s === '**' ? s : segment(s))));
function walk(pat, parts, i = 0, j = 0) {
  if (i === pat.length) return j === parts.length;
  if (pat[i] === '**') return walk(pat, parts, i + 1, j) || (j < parts.length && walk(pat, parts, i, j + 1));
  return j < parts.length && pat[i].test(parts[j]) && walk(pat, parts, i + 1, j + 1);
}
const matcher = (globs) => { const pats = compile(globs); return (path) => pats.some((p) => walk(p, path.split('/'))); };

export const isSensitive = matcher(SENSITIVE);
const isShared = matcher(SHARED);
const FAMILY = Object.entries(FAMILIES).map(([name, f]) => ({ name, source: matcher(f.sources), companion: matcher(f.companions) }));
// Fail closed on any name outside printable ASCII (controls incl. C1, DEL, Unicode case folding and
// normalization aliases) and on backslashes; ASCII case aliases are checked below.
const UNSAFE = /[^\x20-\x7e]|\\/;
const canonical = (p) => p.split('/').every((s) => s && s !== '.' && s !== '..');

/** Mode lookup on the verified base B: path -> mode string, or null when absent from B's tree. */
export function readBaseModes(base, { cwd = process.cwd() } = {}) {
  const r = spawnSync('git', ['ls-tree', '-r', '-z', '--full-tree', base], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`cannot read base tree ${base}`);
  const modes = new Map(r.stdout.split('\0').map((e) => /^(\d{6}) \w+ [0-9a-f]+\t(.+)$/s.exec(e)).filter(Boolean).map((m) => [m[2], m[1]]));
  return (path) => modes.get(path) ?? null;
}

/** Classify a full diff inventory (rows from readInventory) once for the whole PR. Order: any sensitive
 * endpoint; unsafe names (backslash, non-printable-ASCII, lossy, noncanonical, case alias); a rename across
 * roles or families (mixed); a row that is not a modified regular non-executable text file on both sides
 * and on the verified base B (`baseMode(path)`, see readBaseModes); an unknown path; no eligible source;
 * more than one family. Returns { eligible, family, reason, paths } with the decisive paths. */
export function classifyPaths(rows, { isProductionPath, baseMode } = {}) {
  if (typeof isProductionPath !== 'function') throw new Error('classifyPaths requires an isProductionPath classifier');
  if (typeof baseMode !== 'function') throw new Error('classifyPaths requires a baseMode lookup on the verified base');
  const fail = (reason, paths = []) => ({ eligible: false, family: null, reason, paths });
  const ends = rows.flatMap((r) => [r.oldPath, r.path].filter((p) => p !== null && p !== undefined));
  const sensitive = ends.filter((p) => isSensitive(p));
  if (sensitive.length) return fail('sensitive', [...new Set(sensitive)]);
  const aliases = new Map();
  for (const p of new Set(ends)) {
    const key = p.toLowerCase();
    aliases.set(key, [...(aliases.get(key) ?? []), p]);
  }
  const unsafe = rows.filter((r) => r.lossy).map((r) => r.path).concat(ends.filter((p) => UNSAFE.test(p) || !canonical(p)),
    [...aliases.values()].filter((list) => list.length > 1).flat());
  if (unsafe.length) return fail('unsafe-path', [...new Set(unsafe)]);
  const roleOf = (path) => {
    const source = FAMILY.find((f) => f.source(path));
    if (source) return { path, family: source.name, source: true };
    if (isProductionPath(path)) return { path, family: undefined };
    return { path, family: isShared(path) ? null : FAMILY.find((f) => f.companion(path))?.name };
  };
  const key = (p) => { const r = roleOf(p); return `${!!r.source}:${r.family}`; };
  const crossed = rows.filter((r) => r.oldPath && key(r.oldPath) !== key(r.path)).flatMap((r) => [r.oldPath, r.path]);
  if (crossed.length) return fail('mixed', [...new Set(crossed)]);
  const irregular = rows.filter((r) => r.status !== 'M' || r.oldMode !== '100644' || r.newMode !== '100644' || r.binary || r.oldPath
    || baseMode(r.path) !== '100644');
  if (irregular.length) return fail('not-modified-regular', irregular.map((r) => r.path));
  const roles = rows.map(({ path }) => roleOf(path));
  const unknown = roles.filter((r) => r.family === undefined).map((r) => r.path);
  if (unknown.length) return fail('unknown', unknown);
  const family = roles.find((r) => r.source)?.family;
  if (!family) return fail('no-source');
  const mixed = roles.filter((r) => r.family !== null && r.family !== family).map((r) => r.path);
  return mixed.length ? fail('mixed', mixed) : { eligible: true, family, reason: 'eligible', paths: [] };
}
