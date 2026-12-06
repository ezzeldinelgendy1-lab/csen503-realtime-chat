/**
 * server/network.js — Network/link layer helpers: find the laptop's LAN address.
 * Owner: Person 1
 *
 * Phones on the same Wi-Fi/hotspot reach the server at http://<laptop LAN IPv4>:<port>.
 * We list every non-internal IPv4 address and put the most likely Wi-Fi/hotspot one first:
 *   192.168.137.x  Windows "Mobile hotspot" (laptop is the access point)
 *   172.20.10.x    iPhone hotspot
 *   192.168.x.x / 10.x.x.x  normal home or phone hotspots
 * Virtual adapters (VirtualBox, VMware, WSL, Hyper-V) are pushed to the end.
 */
const os = require('os');
const QRCode = require('qrcode');

const VIRTUAL_IFACE_RE = /virtual|vmware|vbox|vethernet|wsl|hyper-v|docker|loopback/i;

function lanAddresses() {
  const found = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) found.push({ iface, address: a.address });
    }
  }
  const score = ({ iface, address }) => {
    if (VIRTUAL_IFACE_RE.test(iface)) return 9;
    if (address.startsWith('192.168.137.')) return 0;
    if (address.startsWith('172.20.10.')) return 1;
    if (address.startsWith('192.168.')) return 2;
    if (address.startsWith('10.')) return 3;
    return 5;
  };
  return found.sort((a, b) => score(a) - score(b));
}

async function joinInfo(port) {
  const list = lanAddresses();
  return Promise.all(
    list.map(async ({ iface, address }) => {
      const url = `http://${address}:${port}`;
      return { iface, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 280 }) };
    }),
  );
}

async function printJoinInfo(port) {
  const list = lanAddresses();
  console.log('\n=== LAN Chat server is running ===');
  console.log(`  On this laptop:  http://localhost:${port}`);
  for (const { iface, address } of list) console.log(`  Phones (${iface}):  http://${address}:${port}`);
  console.log(`  Metrics:         http://localhost:${port}/metrics.html`);
  console.log(`  QR code page:    http://localhost:${port}/join.html`);
  if (list.length) {
    console.log(`\nScan to join (${list[0].iface}):`);
    console.log(await QRCode.toString(`http://${list[0].address}:${port}`, { type: 'terminal', small: true }));
  } else {
    console.log('\n  No LAN address found — connect the laptop to Wi-Fi or turn on its hotspot.');
  }
}

module.exports = { lanAddresses, joinInfo, printJoinInfo };
