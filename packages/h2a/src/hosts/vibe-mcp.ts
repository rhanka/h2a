import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { getStaticTOMLValue, parseForESLint } from 'toml-eslint-parser';
import { semanticDigest } from './native-toml.js';

export interface VibeMcpEntry {
  name: string;
  // Mandatory Vibe discriminator (vibe/core/config/models.py: MCPServer is a
  // Pydantic union discriminated on `transport` with no default): `stdio`
  // for a spawned command, `streamable-http` for a remote `url`. An entry
  // without it crashes vibe at startup (union_tag_not_found).
  transport: 'stdio' | 'streamable-http' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  // Convergence keeps an operator-disabled block inert (see
  // `vibeMcpRepairMode`); only `host setup --host vibe --write` drops it.
  disabled?: true;
}

export const VIBE_MCP_REMOVAL_MARKER = 'vibe-mcp-direct-removed.json';

export const vibeDirectRemovalPath = (state: string): string =>
  ((): string => {
    const sep = state.endsWith('/') ? '' : '/';
    return `${state}${sep}${VIBE_MCP_REMOVAL_MARKER}`;
  })();

export function isVibeDirectRemoved(state: string): boolean {
  try {
    const raw = readFileSync(vibeDirectRemovalPath(state), 'utf8');
    const parsed = JSON.parse(raw) as { removed?: unknown };
    return parsed.removed === true;
  } catch {
    return false;
  }
}

export function setVibeDirectRemoved(state: string): void {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(
    vibeDirectRemovalPath(state),
    JSON.stringify({ removed: true, at: new Date().toISOString() }, null, 2) + '\n',
    { mode: 0o600 }
  );
}

export function clearVibeDirectRemoved(state: string): void {
  try {
    unlinkSync(vibeDirectRemovalPath(state));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export const VIBE_MCP_NAME = 'h2a';

const isH2aCommand = (command: unknown): boolean =>
  typeof command === 'string' &&
  (command === 'h2a' || /[\\/]h2a(?:\.cmd|\.exe)?$/i.test(command));

export function isVibeH2aServer(server: unknown): boolean {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false;
  const entry = server as Record<string, unknown>;
  if (entry.name === VIBE_MCP_NAME) return true;
  if (typeof entry.name === 'string' && /^h2a(?:[-_.]|$)/i.test(entry.name)) return true;
  return (
    isH2aCommand(entry.command) &&
    Array.isArray(entry.args) &&
    (entry.args as unknown[]).includes('mcp-serve')
  );
}

// A Vibe-valid enabled `h2a` entry: exact `name = "h2a"`, not disabled, and a
// usable transport target (stdio command carrying `mcp-serve`, or remote url
// without a spawned command). Anything else is degraded and repairable, while
// a valid entry with custom options (--endpoint remote, --no-wake, --root, a
// test binary) must be preserved by convergence (`setup --write` owns change).
export function isValidVibeH2aEntry(server: unknown): boolean {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false;
  const entry = server as Record<string, unknown>;
  if (entry.name !== VIBE_MCP_NAME) return false;
  if (entry.disabled === true) return false;
  if (entry.transport === 'stdio') {
    return (
      typeof entry.command === 'string' &&
      entry.command.length > 0 &&
      Array.isArray(entry.args) &&
      (entry.args as unknown[]).includes('mcp-serve')
    );
  }
  if (entry.transport === 'streamable-http' || entry.transport === 'http') {
    return typeof entry.url === 'string' && entry.url.length > 0 && entry.command === undefined;
  }
  return false;
}

/**
 * How convergence reshapes the single `h2a` block it found.
 *
 * An operator-disabled block is a selection, not drift: Vibe headless
 * delegation keeps the block inert through exactly this key
 * (packages/h2a-runtime/src/vibe-headless.ts:150), so no automatic path may
 * drop it. `editVibeMcpServers` therefore preserves a `disabled = true` block
 * by default and rewrites it in place when it is degraded; only an explicit
 * `host setup --host vibe --write` passes `preserveDisabled: false` and owns
 * re-enabling it. Absent or degraded entries stay repairable as before.
 */
export function vibeMcpRepairMode(servers: readonly unknown[]): 'preserve' | 'repair' | 'absent' {
  const entries = servers.filter(isVibeH2aServer);
  if (entries.length !== 1) return 'absent';
  const entry = entries[0] as Record<string, unknown>;
  if (entry.disabled !== true) return isValidVibeH2aEntry(entry) ? 'preserve' : 'repair';
  return isValidVibeH2aEntry({ ...entry, disabled: undefined }) ? 'preserve' : 'repair';
}

export function isDisabledVibeH2aServer(server: unknown): boolean {
  return isVibeH2aServer(server) && (server as Record<string, unknown>).disabled === true;
}

// Removal of one `[[mcp_servers]]` block must never consume the newline that
// terminates a preceding non-empty line, otherwise adjacent blocks fuse
// (`active_model = "devstral-2"[[mcp_servers]]`) and consecutive removals
// overlap by one byte. When a trailing newline exists it is consumed and the
// preceding newline only when it opens a blank line; at EOF only the
// preceding newline is consumed.
//
// A `\r\n` document uses `\r\n` as one indivisible unit: consuming only the
// `\n` leaves an isolated `\r`, which `toml-eslint-parser` tolerates but Vibe's
// Python `tomllib` rejects (`TOMLDecodeError` at startup).
function vibeBlockRemovalRange(
  source: string,
  node: { range: [number, number] },
  eol: '\n' | '\r\n'
): { start: number; end: number } {
  const length = eol.length;
  const endsLine = source.startsWith(eol, node.range[1]);
  if (endsLine) {
    const end = node.range[1] + length;
    const blankBefore =
      source.startsWith(eol, node.range[0] - length) &&
      source.startsWith(eol, node.range[0] - 2 * length);
    return { start: blankBefore ? node.range[0] - length : node.range[0], end };
  }
  return {
    start: source.startsWith(eol, node.range[0] - length) ? node.range[0] - length : node.range[0],
    end: node.range[1]
  };
}

export function renderVibeMcpEntry(entry: VibeMcpEntry, eol: '\n' | '\r\n' = '\n'): string {
  const lines = ['[[mcp_servers]]', `name = ${JSON.stringify(entry.name)}`];
  if (entry.url !== undefined) {
    lines.push(`transport = ${JSON.stringify(entry.transport ?? 'streamable-http')}`);
    lines.push(`url = ${JSON.stringify(entry.url)}`);
  } else {
    lines.push(`transport = ${JSON.stringify(entry.transport ?? 'stdio')}`);
    lines.push(`command = ${JSON.stringify(entry.command ?? 'h2a')}`);
    lines.push(`args = ${JSON.stringify(entry.args ?? ['mcp-serve'])}`);
  }
  if (entry.disabled === true) lines.push('disabled = true');
  return lines.join(eol) + eol;
}

export interface EditVibeMcpOptions {
  // Convergence writes (`doctor --repair`, `install-skills`, `host plugin`,
  // `upgrade`) default to true; only `host setup --host vibe --write` opts out.
  preserveDisabled?: boolean;
}

/**
 * Interim direct MCP writer for Vibe (`~/.vibe/config.toml`).
 *
 * Owner decision 16/10 ("Entree directe maintenant") overrides spec-astra-v9
 * section 4 / O7.2 (which forbade any Vibe MCP write) for the interim only.
 * Migration trigger: R5/R7 registry bootstrap ready -> remove this direct
 * entry (`h2a host setup --host vibe --remove`) and migrate to the
 * cluster-mesh registry path. A restored direct entry stays "non migree".
 *
 * A `disabled = true` block is re-enabled only when `preserveDisabled` is
 * explicitly false; every other caller must leave that state untouched.
 */
export function editVibeMcpServers(
  text: string,
  wanted: VibeMcpEntry | null,
  options?: EditVibeMcpOptions
): { text: string; changed: boolean; replacedH2a: boolean; removed: string[] } {
  const source = text;
  // A `\r\n` document keeps `\r\n` as one unit in every range and splice:
  // consuming only the `\n` leaves a stray `\r` that Vibe's `tomllib` rejects.
  const eol: '\n' | '\r\n' = source.includes('\r\n') ? '\r\n' : '\n';
  const ast = parseForESLint(source, { tomlVersion: '1.0.0' }).ast;
  const value = (
    source.trim().length === 0 ? {} : getStaticTOMLValue(ast)
  ) as Record<string, any>;
  const servers = value.mcp_servers ?? [];
  if (!Array.isArray(servers)) throw new Error('incompatible MCP collection');
  const nodes = (ast.body?.[0]?.body ?? []) as Array<any>;
  const tables = nodes.filter(
    (n) =>
      n.type === 'TOMLTable' &&
      n.kind === 'array' &&
      n.key.keys.length === 1 &&
      getStaticTOMLValue(n.key.keys[0]) === 'mcp_servers'
  );
  const assignment = nodes.find(
    (n) =>
      n.type === 'TOMLKeyValue' &&
      n.key.keys.length === 1 &&
      getStaticTOMLValue(n.key.keys[0]) === 'mcp_servers'
  );
  if (assignment && servers.length > 0) throw new Error('nonempty inline mcp_servers array cannot be safely edited');
  if (tables.length !== servers.length)
    throw new Error('unsupported mcp_servers table layout');

  const edits: { start: number; end: number; bytes: string }[] = [];
  const removed: string[] = [];
  let replacedH2a = false;
  let placed = false;

  // The digest covers the Vibe discriminator (`transport`) and the enabled
  // state (`disabled`): an entry missing `transport` or carrying
  // `disabled = true` never digests like the canonical wanted entry, so the
  // upsert path repairs it instead of keeping it.
  const entryDigest = (server: any): string => {
    const slim: Record<string, unknown> = { name: server.name };
    if (server.transport !== undefined) slim.transport = server.transport;
    if (server.url !== undefined) slim.url = server.url;
    if (server.command !== undefined) slim.command = server.command;
    if (server.args !== undefined) slim.args = server.args;
    if (server.disabled !== undefined) slim.disabled = server.disabled;
    return semanticDigest(slim);
  };

  if (wanted === null) {
    servers.forEach((server: any, index: number) => {
      if (!isVibeH2aServer(server)) return;
      removed.push(typeof server.name === 'string' ? server.name : `mcp_servers[${index}]`);
      replacedH2a = true;
      const node = tables[index];
      if (!node) throw new Error('unsupported mcp_servers table layout');
      const { start, end } = vibeBlockRemovalRange(source, node, eol);
      edits.push({ start, end, bytes: '' });
    });
  } else {
    // An operator-disabled block keeps its own state when rewritten unless
    // the caller owns enabling (an explicit `--write`). The flag is read from
    // every h2a block, not from the one being rewritten: deduplication keeps
    // the first h2a block, so a `disabled = true` carried by a later
    // duplicate (`h2a-old` then `h2a`) must survive the merge too.
    const preserveDisabled = options?.preserveDisabled !== false &&
      servers.some(isDisabledVibeH2aServer);
    const effective = (): VibeMcpEntry =>
      preserveDisabled ? { ...wanted, disabled: true } : wanted;
    servers.forEach((server: any, index: number) => {
      if (!isVibeH2aServer(server)) return;
      if (!placed) {
        placed = true;
        const wantedEntry = effective();
        if (entryDigest(server) !== semanticDigest(wantedEntry)) {
          replacedH2a = true;
          const node = tables[index];
          if (!node) throw new Error('unsupported mcp_servers table layout');
          edits.push({ start: node.range[0], end: node.range[1], bytes: renderVibeMcpEntry(wantedEntry, eol).trimEnd() });
        }
      } else {
        removed.push(typeof server.name === 'string' ? server.name : `mcp_servers[${index}]`);
        replacedH2a = true;
        const node = tables[index];
        if (!node) throw new Error('unsupported mcp_servers table layout');
        const { start, end } = vibeBlockRemovalRange(source, node, eol);
        edits.push({ start, end, bytes: '' });
      }
    });
    if (!placed) {
      if (assignment) edits.push({ start: (assignment as any).range[0], end: (assignment as any).range[1], bytes: '' });
      const prefix = source.length === 0 ? '' : eol;
      edits.push({ start: source.length, end: source.length, bytes: `${prefix}${renderVibeMcpEntry(wanted, eol).trimEnd()}${eol}` });
    } else if (assignment) {
      edits.push({ start: (assignment as any).range[0], end: (assignment as any).range[1], bytes: '' });
    }
  }

  if (edits.length === 0) return { text: source, changed: false, replacedH2a: false, removed: [] };
  let rendered = source;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    rendered = rendered.slice(0, edit.start) + edit.bytes + rendered.slice(edit.end);
  const after = (
    rendered.trim().length === 0 ? {} : getStaticTOMLValue(parseForESLint(rendered, { tomlVersion: '1.0.0' }).ast)
  ) as Record<string, any>;
  const strip = (v: Record<string, any>) => ({
    ...v,
    mcp_servers: ((v.mcp_servers ?? []) as any[]).filter((s: any) => !isVibeH2aServer(s))
  });
  if (semanticDigest(strip(value)) !== semanticDigest(strip(after))) throw new Error('third-party TOML changed');
  return { text: rendered, changed: true, replacedH2a, removed };
}
