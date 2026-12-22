/**
 * Import a moved runtime module from a built image or payload. The image holds
 * its own cluster-mesh instance, so its own h2a registers the host seams first,
 * and `cli.js` supplies the synchronous `runMcpServe` that central attachments
 * need (before the move, `runtime/mcp-central` imported it statically).
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { movedPath } from '../../../../scripts/moved-source.mjs';

export async function importImageRuntime(image, file, core = 'node_modules/@sentropic/h2a') {
  for (const host of ['cm-injections.js', 'cli.js']) await import(pathToFileURL(join(image, core, 'dist', host)).href);
  return import(pathToFileURL(movedPath(file, image)).href);
}
