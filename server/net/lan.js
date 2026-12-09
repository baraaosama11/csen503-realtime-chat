// Finds the laptop's LAN IPv4 address and prints the join URL + QR code for the phones.
const os = require('os');
const qrcode = require('qrcode-terminal');

function lanAddresses() {
  const result = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) result.push({ name, address: a.address });
    }
  }
  return result;
}

function rank(address) {
  if (address.startsWith('192.168.137.')) return 0;
  if (address.startsWith('192.168.')) return 1;
  if (address.startsWith('10.')) return 2;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 3;
  return 4;
}

function pickAddress(list) {
  if (list.length === 0) return null;
  return [...list].sort((a, b) => rank(a.address) - rank(b.address))[0];
}

function printJoinInfo(port) {
  const list = lanAddresses();
  const best = pickAddress(list);
  console.log(`\nServer listening on 0.0.0.0:${port}`);
  console.log(`  this laptop: http://localhost:${port}`);
  for (const a of list) console.log(`  ${a.name}: http://${a.address}:${port}`);
  if (!best) {
    console.log('\nNo LAN address found. Connect the laptop to Wi-Fi or turn on its hotspot.');
    return;
  }
  const url = `http://${best.address}:${port}`;
  console.log(`\nScan with a phone on the same Wi-Fi / hotspot: ${url}\n`);
  qrcode.generate(url, { small: true });
  console.log(`Metrics: ${url}/metrics.html\n`);
}

module.exports = { lanAddresses, pickAddress, printJoinInfo };
