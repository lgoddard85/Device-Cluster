import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSasCode,
  generateNodeIdentity,
  signDiscoveryBeacon,
  verifyDiscoveryBeacon,
  type DiscoveryBeaconPayload,
} from './p2pCrypto';

test('ECDSA beacon signing verifies authentic payloads and rejects tampering', async () => {
  const alice = await generateNodeIdentity();
  const payload: DiscoveryBeaconPayload = {
    nodeId: 'node-alice',
    name: 'Chromebook Plus',
    platform: 'chromebook',
    cores: 8,
    clusterId: 'HOME-GRID',
    signingPublicJwk: alice.signingPublicJwk,
    ecdhPublicJwk: alice.ecdhPublicJwk,
    fingerprint: alice.fingerprint,
    autoApproveSameCluster: true,
    timestamp: 1734000000000,
  };

  const sig = await signDiscoveryBeacon(payload, alice.signingPrivateKey);
  assert.equal(await verifyDiscoveryBeacon(payload, sig), true);

  // Tampering with device name or clusterId invalidates signature
  const tampered: DiscoveryBeaconPayload = { ...payload, name: 'Spoofed Device' };
  assert.equal(await verifyDiscoveryBeacon(tampered, sig), false);
});

test('ECDH P-256 Short Authentication String matches identically on both peers', async () => {
  const chromebook = await generateNodeIdentity();
  const android = await generateNodeIdentity();

  const sasFromChromebook = await deriveSasCode(
    chromebook.ecdhPrivateKey,
    android.ecdhPublicJwk,
    chromebook.fingerprint,
    android.fingerprint,
  );
  const sasFromAndroid = await deriveSasCode(
    android.ecdhPrivateKey,
    chromebook.ecdhPublicJwk,
    android.fingerprint,
    chromebook.fingerprint,
  );

  assert.match(sasFromChromebook, /^\d{3}-\d{3}$/);
  assert.equal(sasFromChromebook, sasFromAndroid);
});
