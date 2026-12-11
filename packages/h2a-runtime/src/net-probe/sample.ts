import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseLink, parseStationDump, withMissingFields } from './parse.js';
type Station = NonNullable<ReturnType<typeof parseStationDump>>;
type ReadIw = (args: string[], timeoutMs: number) => Promise<string>;
type Counter = 'rxBytes' | 'txBytes' | 'rxDurationUs' | 'txDurationUs' | 'txRetries' | 'txPackets';
const exec = promisify(execFile);
const readIw: ReadIw = async (args, timeout) => (await exec('iw', args, { timeout, killSignal: 'SIGKILL' })).stdout;
const lowConfidenceRxBytes = 1024;

function delta(current: number | null, previous: number | null) {
  return current !== null && previous !== null && current >= previous ? current - previous : null;
}
function ratio(numerator: number | null, denominator: number | null) {
  return numerator !== null && denominator !== null && denominator > 0 ? numerator / denominator : null;
}

function derive(current: Station | null, previous: Station | null, elapsedUs: number) {
  if (current?.associationAgeSeconds != null && previous?.associationAgeSeconds != null &&
      current.associationAgeSeconds < previous.associationAgeSeconds) previous = null;
  const diff = (key: Counter) => delta(current?.[key] ?? null, previous?.[key] ?? null);
  const rxBytes = diff('rxBytes');
  const txBytes = diff('txBytes');
  const rxUs = diff('rxDurationUs');
  const txUs = diff('txDurationUs');
  const metrics = withMissingFields({
    retryRatio: ratio(diff('txRetries'), diff('txPackets')),
    rxEffectiveMbps: ratio(rxBytes === null ? null : rxBytes * 8, rxUs),
    txEffectiveMbps: ratio(txBytes === null ? null : txBytes * 8, txUs),
    airtimeShare: ratio(rxUs === null || txUs === null ? null : rxUs + txUs, elapsedUs),
    rxThroughputMbps: ratio(rxBytes === null ? null : rxBytes * 8, elapsedUs),
    txThroughputMbps: ratio(txBytes === null ? null : txBytes * 8, elapsedUs),
  }, 'missing baseline or counter, counter reset, or zero denominator');
  return { metrics, rxBytes };
}

export function createWifiSampler(
  iface: string, salt: string, intervalMs: number, reader = readIw, now = () => performance.now(),
) {
  if (!Number.isFinite(intervalMs) || intervalMs < 2 || !salt) throw new RangeError('A salt and interval of at least 2 ms are required');
  const timeoutMs = Math.min(2000, Math.floor(intervalMs / 2));
  let networkHash: string | undefined;
  let previous: Station | null = null;
  let previousTime = 0;
  let epoch = 0;
  async function read(args: string[]) {
    try {
      return { output: await reader(['dev', iface, ...args], timeoutMs), reason: null };
    } catch (error) {
      const failure = error as { code?: string; killed?: boolean } | null;
      const reason = failure?.code === 'ENOENT' ? 'iw unavailable' : failure?.killed ? 'iw timed out' : 'iw failed';
      return { output: '', reason };
    }
  }
  return async function sample() {
    const time = now();
    const [linkRead, stationRead] = await Promise.all([read(['link']), read(['station', 'dump'])]);
    const link = parseLink(linkRead.output, salt);
    const station = link && parseStationDump(stationRead.output, salt, link.networkHash);
    if (link && networkHash !== undefined && link.networkHash !== networkHash) {
      epoch++;
      previous = null;
    }
    if (link) networkHash = link.networkHash;
    const { metrics, rxBytes } = derive(station, previous, (time - previousTime) * 1000);
    previous = station;
    previousTime = time;
    const rxBitrateConfidence = rxBytes === null || !(station?.rxRate ?? link?.rxRate)
      ? null : rxBytes < lowConfidenceRxBytes ? 'low-confidence' : 'normal';
    return { interface: iface, epoch, link, station, metrics, rxBitrateConfidence,
      rxBitrateConfidenceReason: rxBitrateConfidence === null ? 'RX bitrate or byte delta unavailable' : null,
      linkReason: link ? null : linkRead.reason ?? 'no Wi-Fi association',
      stationReason: station ? null : stationRead.reason ?? 'associated station unavailable' };
  };
}
