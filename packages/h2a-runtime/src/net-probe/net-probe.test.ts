import { describe, expect, it, vi } from 'vitest';
import { parseLink, parseStationDump } from './parse.js';
import { createWifiSampler } from './sample.js';

const salt = 'fictional probe salt';
const peer = '02:00:00:00:00:01';
const iface = 'wlan-fiction';
const link = `Connected to ${peer} (on ${iface})
	SSID: Fictional Lab
	freq: 5180
	signal: -53 dBm
	tx bitrate: 720.6 MBit/s 80MHz HE-MCS 7 HE-NSS 2
`;
const station = `Station ${peer} (on ${iface})
	signal: -52 [-54, -56] dBm
	signal avg: -55 dBm
	last ack signal: -58 dBm
	RX bitrate: 8.6 MBit/s HE-MCS 0 HE-NSS 1
	TX bitrate: 720.6 MBit/s 80MHz HE-MCS 7 HE-NSS 2
	RX bytes: 200000
	TX bytes: 100000
	RX packets: 180
	TX packets: 110
	TX retries: 20
	TX failed: 3
	beacon loss: 4
	RX drop misc: 5
	RX duration: 50000 us
	TX duration: 25000 us
	connected time: 47 seconds
`;

describe('fictional iw output', () => {
  it('should parse HE data without retaining wireless identifiers', () => {
    const association = parseLink(link, salt)!;
    expect(association).toMatchObject({ frequencyMhz: 5180, band: '5 GHz', signalDbm: -53 });
    expect(association.txRate).toMatchObject({ mbps: 720.6, family: 'HE', mcs: 7, streams: 2, widthMhz: 80 });
    const data = parseStationDump(station, salt, association.networkHash)!;
    expect(data.rxRate).toMatchObject({ mbps: 8.6, family: 'HE', mcs: 0, streams: 1, widthMhz: 20 });
    expect(data.txRate).toEqual(association.txRate);
    expect(data).toMatchObject({
      signalDbm: -52, signalAvgDbm: -55, ackSignalDbm: -58, txRetries: 20, txFailed: 3,
      beaconLoss: 4, rxDropMisc: 5, rxBytes: 200000, txBytes: 100000, rxPackets: 180,
      txPackets: 110, rxDurationUs: 50000, txDurationUs: 25000, associationAgeSeconds: 47,
    });
    expect(JSON.stringify([association, data])).not.toMatch(/Fictional Lab|02:00:00:00:00:01/);
    expect(parseLink(link, 'different salt')?.networkHash).not.toEqual(association.networkHash);
  });

  it('should decode HT streams and report missing driver counters', () => {
    const association = parseLink(link.replace('5180', '2437'), salt)!;
    const data = parseStationDump(`Station ${peer} (on ${iface})
	RX bitrate: 130.0 MBit/s MCS 15
	TX bitrate: 13.5 MBit/s 40MHz MCS 0
	RX duration: unknown
`, salt, association.networkHash)!;
    expect(association.band).toBe('2.4 GHz');
    expect(data.rxRate).toMatchObject({ mbps: 130, family: 'HT', mcs: 15, streams: 2, widthMhz: 20 });
    expect(data.txRate).toMatchObject({ family: 'HT', mcs: 0, streams: 1, widthMhz: 40 });
    expect(data.rxDurationUs).toBeNull();
    expect(data.missingFields).toContain('rxDurationUs');
    expect(parseStationDump(station.replace(peer, '02:00:00:00:00:02'), salt, association.networkHash)).toBeNull();
    expect(parseLink('Not connected.\n', salt)).toBeNull();
  });

  it('should report both components of an 80+80 MHz VHT channel', () => {
    const output = link.replace('80MHz HE-MCS 7 HE-NSS 2', '80P80MHz VHT-MCS 7 VHT-NSS 2');
    expect(parseLink(output, salt)?.txRate).toMatchObject({ family: 'VHT', mcs: 7, widthMhz: 160, streams: 2 });
  });
});

describe('Wi-Fi sampler', () => {
  it('should derive ratios, radio rates and throughput from consecutive readings', async () => {
    const nextStation = station.replace('RX bytes: 200000', 'RX bytes: 400000')
      .replace('TX bytes: 100000', 'TX bytes: 220000').replace('TX packets: 110', 'TX packets: 160')
      .replace('TX retries: 20', 'TX retries: 35').replace('RX duration: 50000', 'RX duration: 150000')
      .replace('TX duration: 25000', 'TX duration: 65000').replace('connected time: 47', 'connected time: 49');
    const readIw = vi.fn()
      .mockResolvedValueOnce(link).mockResolvedValueOnce(station)
      .mockResolvedValueOnce(link).mockResolvedValueOnce(nextStation)
      .mockResolvedValueOnce(link).mockResolvedValueOnce(nextStation.replace('connected time: 49', 'connected time: 51'));
    let time = 1000;
    const sample = createWifiSampler(iface, salt, 5000, readIw, () => time);
    const first = await sample();
    expect(first.metrics.retryRatio).toBeNull();
    expect(first.metrics.missingFields).toContain('retryRatio');
    time = 3000;
    expect(await sample()).toMatchObject({
      epoch: 0, rxBitrateConfidence: 'normal',
      metrics: { retryRatio: 0.3, rxEffectiveMbps: 16, txEffectiveMbps: 24, airtimeShare: 0.07,
        rxThroughputMbps: 0.8, txThroughputMbps: 0.48 },
    });
    time = 5000;
    expect(await sample()).toMatchObject({
      rxBitrateConfidence: 'low-confidence', metrics: { retryRatio: null, rxEffectiveMbps: null, rxThroughputMbps: 0 },
    });
    expect(readIw).toHaveBeenCalledWith(['dev', iface, 'link'], 2000);
    expect(readIw).toHaveBeenCalledWith(['dev', iface, 'station', 'dump'], 2000);
  });

  it('should reject an overlapping sample whose station reading would finish first', async () => {
    const firstRead = Promise.withResolvers<string>();
    const secondRead = Promise.withResolvers<string>();
    const readIw = vi.fn()
      .mockResolvedValueOnce(link).mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce(link).mockReturnValueOnce(secondRead.promise);
    let time = 0;
    const sample = createWifiSampler(iface, salt, 5000, readIw, () => time);
    const first = sample();
    const overlap = sample().catch(error => error);
    const nextStation = station.replace('RX bytes: 200000', 'RX bytes: 400000')
      .replace('connected time: 47', 'connected time: 49');
    secondRead.resolve(nextStation);
    const outcome = await overlap;
    firstRead.resolve(station);
    await first;
    expect(outcome).toBeInstanceOf(Error);
    expect(readIw).toHaveBeenCalledTimes(2);
    time = 2000;
    expect(await sample()).toMatchObject({ epoch: 0, metrics: { rxThroughputMbps: 0.8 } });
  });

  it('should time station acquisitions and suppress deltas with excessive uncertainty', async () => {
    const laterStation = station.replace('RX bytes: 200000', 'RX bytes: 400000')
      .replace('RX duration: 50000', 'RX duration: 150000').replace('connected time: 47', 'connected time: 49');
    let time = 0;
    const readIw = vi.fn()
      .mockResolvedValueOnce(link).mockResolvedValueOnce(station)
      .mockResolvedValueOnce(link).mockImplementationOnce(async () => { time += 200; return laterStation; })
      .mockResolvedValueOnce(link).mockImplementationOnce(async () => { time += 1800; return laterStation; });
    const sample = createWifiSampler(iface, salt, 5000, readIw, () => time);
    await sample();
    time = 1900;
    expect(await sample()).toMatchObject({ epoch: 0, metrics: { rxThroughputMbps: 0.8, airtimeShare: 0.05 } });
    time = 3000;
    expect(await sample()).toMatchObject({
      epoch: 0, rxBitrateConfidence: null,
      metrics: { rxThroughputMbps: null, airtimeShare: null, rxEffectiveMbps: null },
    });
  });

  it('should start a new epoch when the same BSSID has aged less than elapsed time', async () => {
    const reassociated = station.replace('connected time: 47', 'connected time: 48')
      .replace('RX bytes: 200000', 'RX bytes: 400000').replace('TX bytes: 100000', 'TX bytes: 200000')
      .replace('RX duration: 50000', 'RX duration: 150000').replace('TX duration: 25000', 'TX duration: 65000')
      .replace('TX retries: 20', 'TX retries: 35').replace('TX packets: 110', 'TX packets: 160');
    const readIw = vi.fn()
      .mockResolvedValueOnce(link).mockResolvedValueOnce(station)
      .mockResolvedValueOnce(link).mockResolvedValueOnce(reassociated)
      .mockResolvedValueOnce(link).mockResolvedValueOnce(reassociated.replace('connected time: 48', 'connected time: 53'));
    let time = 0;
    const sample = createWifiSampler(iface, salt, 5000, readIw, () => time);
    await sample();
    time = 5000;
    expect(await sample()).toMatchObject({
      epoch: 1, rxBitrateConfidence: null,
      metrics: { retryRatio: null, rxEffectiveMbps: null, txEffectiveMbps: null, airtimeShare: null,
        rxThroughputMbps: null, txThroughputMbps: null },
    });
    time = 10000;
    expect(await sample()).toMatchObject({ epoch: 1, metrics: { rxThroughputMbps: 0 } });
  });

  it('should preserve epoch boundaries through failed reads and omit reset deltas', async () => {
    const otherPeer = '02:00:00:00:00:02';
    const readIw = vi.fn()
      .mockResolvedValueOnce(link).mockResolvedValueOnce(station)
      .mockRejectedValueOnce(Object.assign(new Error('private output'), { code: 'ENOENT' }))
      .mockRejectedValueOnce(Object.assign(new Error('private output'), { killed: true }))
      .mockResolvedValueOnce(link.replace(peer, otherPeer)).mockResolvedValueOnce(station.replace(peer, otherPeer))
      .mockResolvedValueOnce(link.replace(peer, otherPeer))
      .mockResolvedValueOnce(station.replace(peer, otherPeer).replace('RX bytes: 200000', 'RX bytes: 20')
        .replace('connected time: 47', 'connected time: 1'));
    const sample = createWifiSampler(iface, salt, 5000, readIw);
    await sample();
    const missing = await sample();
    expect(missing).toMatchObject({ link: null, station: null, linkReason: 'iw unavailable', stationReason: 'iw timed out' });
    expect(JSON.stringify(missing)).not.toContain('private output');
    expect(await sample()).toMatchObject({ epoch: 1, metrics: { rxEffectiveMbps: null } });
    expect(await sample()).toMatchObject({ metrics: { rxThroughputMbps: null, retryRatio: null } });
  });
});
