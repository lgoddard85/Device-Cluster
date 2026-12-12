import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMdnsAnnouncementPacket,
  buildMdnsQueryPacket,
  isMdnsPtrQueryForService,
  parseMdnsAnnouncementPacket,
  POCKETGRID_SERVICE_TYPE,
} from './mdns.ts';

test('mDNS packet encoder and parser round-trip _pocketgrid._tcp.local records and TTL-0 goodbye', () => {
  const pkt = buildMdnsAnnouncementPacket({
    instanceName: 'chromebook-grid-01',
    hostName: 'chromebook.local',
    ip: '192.168.1.42',
    port: 3000,
    clusterId: 'LAB-CLUSTER',
    fingerprint: 'A1:B2:C3:D4:E5:F6',
  });

  const parsed = parseMdnsAnnouncementPacket(pkt);
  assert.ok(parsed);
  assert.equal(parsed.instanceName, 'chromebook-grid-01');
  assert.equal(parsed.port, 3000);
  assert.equal(parsed.clusterId, 'LAB-CLUSTER');
  assert.equal(parsed.fingerprint, 'A1:B2:C3:D4:E5:F6');
  assert.equal(parsed.host, '192.168.1.42');

  const goodbye = buildMdnsAnnouncementPacket({
    instanceName: 'chromebook-grid-01',
    hostName: 'chromebook.local',
    ip: '192.168.1.42',
    port: 3000,
    clusterId: 'LAB-CLUSTER',
    fingerprint: 'A1:B2:C3:D4:E5:F6',
    ttl: 0,
  });
  assert.ok(goodbye.length > 20);
});

test('mDNS query packet encodes _pocketgrid._tcp.local PTR query and detector recognizes it', () => {
  const query = buildMdnsQueryPacket(POCKETGRID_SERVICE_TYPE);
  assert.ok(query.length > 20);
  assert.equal(query.readUInt16BE(4), 1); // QDCOUNT = 1
  assert.equal(isMdnsPtrQueryForService(query), true);

  const announce = buildMdnsAnnouncementPacket({
    instanceName: 'host',
    hostName: 'host.local',
    ip: '127.0.0.1',
    port: 3000,
    clusterId: 'HOME-GRID',
    fingerprint: 'AA:BB',
  });
  assert.equal(isMdnsPtrQueryForService(announce), false);
});
