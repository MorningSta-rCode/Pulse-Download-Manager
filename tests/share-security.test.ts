import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isLanPeerIp,
  validSharePort,
  verifyOrPinCertFingerprint
} from '../src/main/shareSecurity.js'

test('isLanPeerIp permits RFC1918/CGNAT/LAN peers and blocks loopback, metadata, multicast, and public IPs', () => {
  for (const ok of ['192.168.1.42', '10.0.0.5', '172.16.0.10', '100.64.1.2', '169.254.10.20', '::ffff:192.168.1.5', 'fe80::1%en0', 'fd12:3456::1']) {
    assert.equal(isLanPeerIp(ok), true, `expected ${ok} to be allowed`)
  }
  for (const bad of ['127.0.0.1', '::1', '::', '169.254.169.254', '224.0.0.167', '255.255.255.255', '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isLanPeerIp(bad), false, `expected ${bad} to be blocked`)
  }
})

test('validSharePort requires unprivileged TCP/UDP port range 1024..65535', () => {
  assert.equal(validSharePort(53317), 53317)
  assert.equal(validSharePort(1024), 1024)
  assert.equal(validSharePort(65535), 65535)
  assert.equal(validSharePort(80), null)
  assert.equal(validSharePort(443), null)
  assert.equal(validSharePort(0), null)
  assert.equal(validSharePort(70000), null)
  assert.equal(validSharePort('53317'), null)
})

test('verifyOrPinCertFingerprint pins on first use and rejects mismatches', () => {
  const pinned = new Map<string, string>()
  const fpA = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
  const fpB = '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00'

  assert.equal(verifyOrPinCertFingerprint(pinned, '192.168.1.20:53317', fpA).ok, true)
  assert.equal(verifyOrPinCertFingerprint(pinned, '192.168.1.20:53317', fpA).ok, true)
  const mismatch = verifyOrPinCertFingerprint(pinned, '192.168.1.20:53317', fpB)
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.reason || '', /MITM|changed/i)
  assert.equal(verifyOrPinCertFingerprint(pinned, '192.168.1.21:53317', undefined).ok, false)
})
