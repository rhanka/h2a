import { createHmac } from 'node:crypto';

const address = '[0-9a-f]{2}(?::[0-9a-f]{2}){5}';
const linkHeader = new RegExp(`^Connected to (${address})(?=\\s|$)`, 'im');
const stationHeader = new RegExp(`^Station (${address})(?=\\s|$)`, 'im');

function hashPeer(peer: string, salt: string) {
  return createHmac('sha256', salt).update(peer.toLowerCase()).digest('hex');
}

export function withMissingFields<T extends object>(fields: T, missingReason: string) {
  const missingFields = Object.keys(fields).filter(key => fields[key as keyof T] === null);
  return { ...fields, missingFields, missingReason };
}

function fieldsFrom(output: string) {
  const fields = new Map<string, string>();
  for (const [, key, value] of output.matchAll(/^[ \t]*([^:\r\n]+):[ \t]*(.*)$/gm)) {
    if (key !== undefined && value !== undefined) fields.set(key.trim().toLowerCase(), value);
  }
  return fields;
}

function numberFrom(value: string | undefined, pattern = /^(-?\d+)(?=\s|$)/) {
  const match = value?.match(pattern)?.[1];
  if (match === undefined) return null;
  const number = Number(match);
  return Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : null;
}

function parseRate(value: string | undefined) {
  const mbps = numberFrom(value, /^(\d+(?:\.\d+)?)\s+MBit\/s\b/i);
  if (mbps === null || value === undefined) return null;
  const match = value.match(/\b(?:(HT|VHT|HE|EHT|S1G)-)?MCS\s+(\d+)\b/);
  const mcs = numberFrom(match?.[2]);
  const family = match ? match[1] ?? 'HT' : null;
  const explicitStreams = numberFrom(value, /\b(?:VHT|HE|EHT|S1G)-NSS\s+(\d+)\b/);
  const htStreams = family === 'HT' && mcs !== null && mcs <= 32 ? (mcs === 32 ? 1 : Math.floor(mcs / 8) + 1) : null;
  const width = value.match(/\b(?:80[P+]80|(\d+))\s*MHz\b/i);
  const widthMhz = width && !width[1] ? 160 : numberFrom(width?.[1]) ?? (family === 'S1G' ? null : 20);
  return withMissingFields({ mbps, family, mcs, streams: explicitStreams ?? htStreams, widthMhz }, 'not reported by iw');
}

export function parseLink(output: string, salt: string) {
  const peer = output.match(linkHeader)?.[1];
  if (!peer) return null;
  const fields = fieldsFrom(output);
  const frequencyMhz = numberFrom(fields.get('freq'));
  const bands = [
    [2400, 2500, '2.4 GHz'], [4900, 5925, '5 GHz'], [5925, 7125, '6 GHz'], [57000, 71000, '60 GHz'],
  ] as const;
  const band = frequencyMhz === null ? null : bands.find(([low, high]) => frequencyMhz >= low && frequencyMhz < high)?.[2];
  return withMissingFields({
    networkHash: hashPeer(peer, salt), frequencyMhz, band: band ?? null,
    signalDbm: numberFrom(fields.get('signal')), rxRate: parseRate(fields.get('rx bitrate')),
    txRate: parseRate(fields.get('tx bitrate')),
  }, 'not reported or unrecognized in iw link');
}

export function parseStationDump(output: string, salt: string, networkHash: string) {
  for (const entry of output.split(/(?=^Station )/m)) {
    const peer = entry.match(stationHeader)?.[1];
    if (!peer || hashPeer(peer, salt) !== networkHash) continue;
    const fields = fieldsFrom(entry);
    const get = (key: string) => numberFrom(fields.get(key));
    return withMissingFields({
      rxRate: parseRate(fields.get('rx bitrate')), txRate: parseRate(fields.get('tx bitrate')),
      signalDbm: get('signal'), signalAvgDbm: get('signal avg'), ackSignalDbm: get('last ack signal') ?? get('ack signal'),
      txRetries: get('tx retries'), txFailed: get('tx failed'), beaconLoss: get('beacon loss'), rxDropMisc: get('rx drop misc'),
      rxBytes: get('rx bytes'), txBytes: get('tx bytes'), rxPackets: get('rx packets'), txPackets: get('tx packets'),
      rxDurationUs: get('rx duration'), txDurationUs: get('tx duration'), associationAgeSeconds: get('connected time'),
    }, 'not reported by iw station dump');
  }
  return null;
}
