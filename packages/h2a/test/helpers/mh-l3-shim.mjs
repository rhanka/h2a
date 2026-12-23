// Launch the byte-identical compiled shim from the test image. No routing or
// machine-state substitutions; this executable and its input are test-only.
import { pathToFileURL } from 'node:url';
const [modulePath, root, runtimeBase] = process.argv.slice(2);
// The shim ships in cluster-mesh; like dist/bin.js, the h2a package installed
// next to it registers the host seams first.
await import(new URL('../../../../../../h2a/dist/cm-injections.js', pathToFileURL(modulePath)));
const { runCentralShim } = await import(modulePath);
process.exitCode = await runCentralShim({ host: 'claude', ...(process.argv[5] === 'identity-disabled' ? {} : { 'auto-open': 'true' }), 'runtime-base': runtimeBase }, root);
