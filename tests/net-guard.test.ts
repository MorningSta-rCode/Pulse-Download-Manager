import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertSafePublicUrl,
  isPrivateOrReservedIp,
  isSafePublicUrl,
  sanitizeMagnetUri
} from '../src/main/engines/netGuard.js'

test('isPrivateOrReservedIp blocks loopback, private, link-local, CGNAT, and IPv4-mapped IPv6', () => {
  const blocked = [
    '127.0.0.1',
    '127.255.0.1',
    '0.0.0.0',
    '0.177.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '100.64.0.1',
    '169.254.169.254',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '[::1]',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1%en0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::127.0.0.1'
  ]
  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} to be blocked`)
  }
})

test('isPrivateOrReservedIp allows public IPv4 and IPv6 addresses', () => {
  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '::ffff:1.1.1.1']
  for (const ip of allowed) {
    assert.equal(isPrivateOrReservedIp(ip), false, `expected ${ip} to be allowed`)
  }
})

test('isSafePublicUrl rejects localhost, metadata, hex/octal/integer loopback URLs', () => {
  const unsafe = [
    'http://localhost:8080/announce',
    'http://sub.localhost/announce',
    'http://printer.local/announce',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://127.0.0.1:6969/announce',
    'http://0177.0.0.1/announce',
    'http://0x7f000001/announce',
    'http://2130706433/announce',
    'http://[::ffff:7f00:1]:8080/announce',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'ftp://tracker.example.org/announce'
  ]
  for (const url of unsafe) {
    assert.equal(isSafePublicUrl(url, ['udp:', 'http:', 'https:']).ok, false, `expected ${url} to fail`)
  }
  assert.equal(isSafePublicUrl('udp://tracker.opentrackr.org:1337/announce', ['udp:', 'http:', 'https:']).ok, true)
  assert.equal(isSafePublicUrl('https://tracker.tamersunion.org:443/announce', ['udp:', 'http:', 'https:']).ok, true)
})

test('assertSafePublicUrl blocks loopback via DNS resolution check', async () => {
  await assert.rejects(() => assertSafePublicUrl('http://localhost/test.torrent', ['http:', 'https:'], { resolveDns: true }))
  await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1/test.torrent', ['http:', 'https:'], { resolveDns: true }))
})

test('sanitizeMagnetUri strips private/internal trackers and webseeds while preserving valid ones', () => {
  const input =
    'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' +
    '&dn=Ubuntu+ISO' +
    '&tr=http%3A%2F%2F127.0.0.1%3A8080%2Fannounce' +
    '&tr=http%3A%2F%2F169.254.169.254%2Flatest' +
    '&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce' +
    '&ws=http%3A%2F%2F192.168.1.1%2Fadmin' +
    '&ws=https%3A%2F%2Fmirror.example.org%2Fubuntu.iso'
  const out = sanitizeMagnetUri(input)
  assert.ok(out.includes('xt=urn:btih:0123456789abcdef0123456789abcdef01234567'))
  assert.ok(out.includes('dn=Ubuntu+ISO'))
  assert.ok(out.includes('tracker.opentrackr.org'))
  assert.ok(out.includes('mirror.example.org'))
  assert.ok(!out.includes('127.0.0.1'))
  assert.ok(!out.includes('169.254.169.254'))
  assert.ok(!out.includes('192.168.1.1'))
})
