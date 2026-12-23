/**
 * Location of the h2a runtime that moved to `@sentropic/cluster-mesh` (P9).
 *
 * The package publishes compiled modules (`.js`, `.d.ts`, `.js.map`) and no
 * TypeScript source. Source-level guards therefore read the installed module.
 * `root` is any tree that holds the package at its top level: this checkout
 * (default), or a built image or release payload.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO = fileURLToPath(new URL('../', import.meta.url));
export const MOVED_ROOT = 'node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a';

/** `runtime/mcp/server.ts` (path under the former `packages/h2a/src`) -> installed module. */
export const movedPath = (file, root = REPO) => join(root, MOVED_ROOT, file.replace(/\.ts$/, '.js'));
export const readMoved = (file, root = REPO) => readFileSync(movedPath(file, root), 'utf8');

/**
 * Print a TypeScript or compiled module in one canonical form: types erased,
 * comments and layout dropped, code unchanged. Two copies of one module
 * compare equal whether they are read as source or as compiled output.
 */
export function canonicalModule(source) {
  const print = (text, compilerOptions) => ts.transpileModule(text, { fileName: 'module.ts', compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, ...compilerOptions } }).outputText;
  // The first pass erases types; the second reprints plain JavaScript, so both
  // origins go through the same printer.
  return print(print(source, {}), { removeComments: true, verbatimModuleSyntax: true })
    .replace(/^\/\/# sourceMappingURL=.*$/m, '').trim();
}
