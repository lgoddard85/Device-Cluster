import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSasCode,
  generateNodeIdentity,
  signDiscoveryBeacon,
  verifyDiscoveryBeacon,
  type DiscoveryBeaconPayload,
} from './p2pCrypto.ts';

test('ECDSA beacon signing verifies authentic payloads and rejects name/ECDH key tampering', async () => {
  const alice = await generateNodeIdentity({ extractable: false });
  const mallory = await generateNodeIdentity({ extractable: false });

  const payload: DiscoveryBeaconPayload = {
    nodeId: 'node-alice',
    name: 'Chromebook Plus',
    platform: 'chromebook',
    cores: 8,
    clusterId: 'HOME-GRID',
    signingPublicJwk: alice.signingPublicJwk,
    ecdhPublicJwk: alice.ecdhPublicJwk,
    fingerprint: alice.fingerprint,
    autoApproveSameCluster: false,
    timestamp: 1734000000000,
  };

  const sig = await signDiscoveryBeacon(payload, alice.signingPrivateKey);
  assert.equal(await verifyDiscoveryBeacon(payload, sig), true);

  // Tampering with device name invalidates signature
  assert.equal(
    await verifyDiscoveryBeacon({ ...payload, name: 'Spoofed Device' }, sig),
    false,
  );

  // Substituting the ECDH public key invalidates signature (prevents MITM SAS mismatch)
  assert.equal(
    await verifyDiscoveryBeacon({ ...payload, ecdhPublicJwk: mallory.ecdhPublicJwk }, sig),
    false,
  );
});

test('ECDH P-256 Short Authentication String matches identically on both peers', async () => {
  const chromebook = await generateNodeIdentity({ extractable: false });
  const android = await generateNodeIdentity({ extractable: false });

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
