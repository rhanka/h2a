import { withIdentityFence } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/identity-fence';

await withIdentityFence(process.argv[2], async () => {
  const keepAlive = setInterval(() => {}, 10_000);
  process.send({ ready: true });
  try { await new Promise(() => {}); }
  finally { clearInterval(keepAlive); }
});
