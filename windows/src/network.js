'use strict';

const os = require('os');

const VIRTUAL_PATTERNS = [
  /vethernet/i,
  /wsl/i,
  /hyper-v/i,
  /vmware/i,
  /virtualbox/i,
  /vbox/i,
  /docker/i,
  /tailscale/i,
  /zerotier/i,
  /wireguard/i,
  /clash/i,
  /mihomo/i,
  /sing-box/i,
  /meta/i,
  /tun/i,
  /tap/i,
  /vpn/i,
  /loopback/i,
  /bluetooth/i,
  /radmin/i,
  /hamachi/i
];

const PREFERRED_PATTERNS = [
  /wi-?fi/i,
  /wlan/i,
  /无线/,
  /以太网/,
  /ethernet/i,
  /local area/i,
  /lan/i
];

function ipToInt(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + parseInt(octet, 10)) >>> 0, 0);
}

function intToIp(int) {
  return [
    (int >>> 24) & 255,
    (int >>> 16) & 255,
    (int >>> 8) & 255,
    int & 255
  ].join('.');
}

function calcBroadcast(ip, netmask) {
  try {
    const ipInt = ipToInt(ip);
    const maskInt = ipToInt(netmask);
    const bcastInt = (ipInt | (~maskInt >>> 0)) >>> 0;
    return intToIp(bcastInt);
  } catch {
    return '255.255.255.255';
  }
}

function isPrivateLanIp(ip) {
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function scoreInterface(name, ip) {
  let score = 0;

  if (ip.startsWith('192.168.')) score += 60;
  else if (ip.startsWith('10.')) score += 45;
  else if (isPrivateLanIp(ip)) score += 35;
  else if (ip.startsWith('169.254.')) score -= 100; // APIPA
  else if (ip.startsWith('198.18.')) score -= 90;  // Fake-IP proxy TUN
  else if (ip.startsWith('100.')) score -= 40;     // CGNAT / Tailscale

  if (PREFERRED_PATTERNS.some((re) => re.test(name))) {
    score += 40;
  }
  if (VIRTUAL_PATTERNS.some((re) => re.test(name))) {
    score -= 80;
  }

  return score;
}

function getNetworkInterfaces() {
  const ifaces = os.networkInterfaces();
  const list = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      const score = scoreInterface(name, entry.address);
      list.push({
        name,
        ip: entry.address,
        netmask: entry.netmask,
        broadcast: calcBroadcast(entry.address, entry.netmask),
        mac: entry.mac,
        score,
        isVirtual: VIRTUAL_PATTERNS.some((re) => re.test(name)) || entry.address.startsWith('198.18.')
      });
    }
  }

  list.sort((a, b) => b.score - a.score);
  return list;
}

function getPrimaryIp(preferredIp) {
  const list = getNetworkInterfaces();
  if (preferredIp && list.some((item) => item.ip === preferredIp)) {
    return preferredIp;
  }
  return list.length > 0 ? list[0].ip : '127.0.0.1';
}

function getBroadcastAddresses() {
  const list = getNetworkInterfaces();
  const set = new Set(['255.255.255.255']);
  for (const item of list) {
    if (!item.isVirtual && item.broadcast) {
      set.add(item.broadcast);
    }
  }
  return Array.from(set);
}

module.exports = {
  getNetworkInterfaces,
  getPrimaryIp,
  getBroadcastAddresses,
  isPrivateLanIp
};
