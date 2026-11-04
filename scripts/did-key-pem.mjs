#!/usr/bin/env node
// Print the PEM public key of a P-256 did:key, for `cosign verify --key`.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const did = process.argv[2] ?? '';
assert.ok(did.startsWith('did:key:z'), 'Usage: did-key-pem.mjs did:key:z...');

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
let n = 0n;
for (const char of did.slice('did:key:z'.length)) {
  const digit = alphabet.indexOf(char);
  assert.ok(digit >= 0, `Not base58btc: ${char}`);
  n = n * 58n + BigInt(digit);
}
const hex = n.toString(16);
const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');

// Multicodec p256-pub (0x1200, varint 0x80 0x24), then the compressed point.
assert.ok(bytes.length === 35 && bytes[0] === 0x80 && bytes[1] === 0x24, 'Not a P-256 did:key');
const point = crypto.ECDH.convertKey(
  bytes.subarray(2),
  'prime256v1',
  undefined,
  undefined,
  'uncompressed'
);
const key = crypto.createPublicKey({
  key: {
    kty: 'EC',
    crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url'),
  },
  format: 'jwk',
});
process.stdout.write(key.export({ type: 'spki', format: 'pem' }));
