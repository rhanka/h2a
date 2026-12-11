import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseLink, parseStationDump, withMissingFields } from './parse.js';
type Station = NonNullable<ReturnType<typeof parseStationDump>>;
type ReadIw = (args: string[], timeoutMs: number) => Promise<string>;
const exec = promisify(execFile);
const readIw: ReadIw = async (args, timeout) => (await exec('iw', args, { timeout, killSignal: 'SIGKILL' })).stdout;
const lowConfidenceRxBytes = 1024;
const maxRelativeTimingUncertainty = 0.1;
const ratio = (numerator: number | null, denominator: number | null) =>
  numerator !== null && denominator !== null && denominator > 0 ? numerator / denominator : null;
function derive(current: Station | null, previous: Station | null, elapsedUs: number) {
  const diff = (key: 'rxBytes' | 'txBytes' | 'rxDurationUs' | 'txDurationUs' | 'txRetries' | 'txPackets') => {
    const value = current?.[key], baseline = previous?.[key];
    return value != null && baseline != null && value >= baseline ? value - baseline : null;
  };
  const rxBytes = diff('rxBytes'), txBytes = diff('txBytes');
  const rxUs = diff('rxDurationUs'), txUs = diff('txDurationUs');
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

export function createWifiSampler(iface: string, salt: string, intervalMs: number, reader = readIw, now = () => performance.now()) {
  if (!Number.isFinite(intervalMs) || intervalMs < 2 || !salt) throw new RangeError('A salt and interval of at least 2 ms are required');
  const timeoutMs = Math.min(2000, Math.floor(intervalMs / 2));
  let networkHash: string | undefined;
  let previous: { station: Station | null; time: number; uncertainty: number } | undefined;
  let epoch = 0, sampling = false;
  async function read(args: string[]) {
    try {
      return { output: await reader(['dev', iface, ...args], timeoutMs), reason: null };
    } catch (error) {
      const failure = error as { code?: string; killed?: boolean } | null;
      return { output: '', reason: failure?.code === 'ENOENT' ? 'iw unavailable' : failure?.killed ? 'iw timed out' : 'iw failed' };
    }
  }
  async function sample() {
    const pendingLink = read(['link']);
    const start = now();
    const stationRead = await read(['station', 'dump']);
    const uncertainty = (now() - start) / 2, time = start + uncertainty;
    const linkRead = await pendingLink;
    const link = parseLink(linkRead.output, salt);
    const station = link && parseStationDump(stationRead.output, salt, link.networkHash);
    const elapsed = time - (previous?.time ?? time), error = uncertainty + (previous?.uncertainty ?? 0);
    const age = station?.associationAgeSeconds, previousAge = previous?.station?.associationAgeSeconds;
    const reassociated = age != null && previousAge != null && (age < previousAge ||
      Math.abs(age - previousAge - elapsed / 1000) > 1 + error / 1000);
    const changedNetwork = link && networkHash !== undefined && link.networkHash !== networkHash;
    if (changedNetwork || reassociated) epoch++;
    if (link) networkHash = link.networkHash;
    const reliable = elapsed > 0 && error <= elapsed * maxRelativeTimingUncertainty;
    const baseline = reliable && !changedNetwork && !reassociated ? previous?.station ?? null : null;
    const { metrics, rxBytes } = derive(station, baseline, elapsed * 1000);
    previous = { station, time, uncertainty };
    const rxBitrateConfidence = rxBytes === null || !(station?.rxRate ?? link?.rxRate)
      ? null : rxBytes < lowConfidenceRxBytes ? 'low-confidence' : 'normal';
    return { interface: iface, epoch, link, station, metrics, rxBitrateConfidence,
      rxBitrateConfidenceReason: rxBitrateConfidence === null ? 'RX bitrate or byte delta unavailable' : null,
      linkReason: link ? null : linkRead.reason ?? 'no Wi-Fi association',
      stationReason: station ? null : stationRead.reason ?? 'associated station unavailable' };
  }
  return async () => {
    if (sampling) throw new Error('Wi-Fi sample already in progress');
    sampling = true;
    return sample().finally(() => { sampling = false; });
  };
}
