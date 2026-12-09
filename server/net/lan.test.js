'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickAddress, lanAddresses } = require('./lan');

test('prefers the Windows hotspot address, then other private ranges', () => {
  const list = [
    { name: 'eth', address: '10.0.0.5' },
    { name: 'wifi', address: '192.168.1.20' },
    { name: 'hotspot', address: '192.168.137.1' },
  ];
  assert.equal(pickAddress(list).address, '192.168.137.1');
  assert.equal(pickAddress(list.slice(0, 2)).address, '192.168.1.20');
  assert.equal(pickAddress([{ name: 'x', address: '172.20.0.3' }, { name: 'y', address: '10.1.1.1' }]).address, '10.1.1.1');
});

test('returns null when there is no LAN address', () => {
  assert.equal(pickAddress([]), null);
});

test('lanAddresses lists only external IPv4 addresses', () => {
  for (const a of lanAddresses()) {
    assert.match(a.address, /^\d+\.\d+\.\d+\.\d+$/);
    assert.notEqual(a.address, '127.0.0.1');
  }
});
