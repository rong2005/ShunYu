'use strict';

const dgram = require('dgram');
const http = require('http');
const EventEmitter = require('events');
const { getNetworkInterfaces, getPrimaryIp } = require('./network');

const PEER_TTL_MS = 20000;
const HEARTBEAT_MS = 3000;
const MULTICAST_ADDR = '224.0.0.167';

class DiscoveryService extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.listenSocket = null;
    this.nicSenders = new Map(); // localIp -> dgram.Socket
    this.peers = new Map();
    this.heartbeatTimer = null;
    this.cleanupTimer = null;
    this.started = false;
    this.scanning = false;
  }

  start() {
    if (this.started) return;
    this.started = true;

    this.listenSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.listenSocket.on('error', (err) => {
      console.warn(`[Discovery] Listen socket error: ${err.message}`);
    });

    this.listenSocket.on('message', (msg, rinfo) => {
      this._handleMessage(msg, rinfo);
    });

    this.listenSocket.on('listening', () => {
      try {
        this.listenSocket.setBroadcast(true);
      } catch {}
      try {
        this.listenSocket.setMulticastTTL(2);
        this.listenSocket.setMulticastLoopback(false);
      } catch {}

      // Join multicast group on EVERY real physical NIC (bypassing Clash/Mihomo Meta TUN!)
      const realIfaces = this._getRealInterfaces();
      for (const iface of realIfaces) {
        try {
          this.listenSocket.addMembership(MULTICAST_ADDR, iface.ip);
        } catch (err) {
          console.warn(`[Discovery] addMembership(${iface.ip}) skipped: ${err.message}`);
        }
      }

      const addr = this.listenSocket.address();
      console.log(`[Discovery] UDP listening on ${addr.address}:${addr.port} (+ multicast ${MULTICAST_ADDR})`);
      this._syncNicSenders();
      this.probe();
      this.broadcastHello();
    });

    try {
      this.listenSocket.bind(this.config.discoveryPort);
    } catch (err) {
      console.warn(`[Discovery] Failed to bind UDP ${this.config.discoveryPort}: ${err.message}`);
    }

    this.heartbeatTimer = setInterval(() => {
      this._syncNicSenders();
      this.broadcastHello();
    }, HEARTBEAT_MS);

    this.cleanupTimer = setInterval(() => {
      this._pruneStalePeers();
    }, 3000);
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.broadcastBye();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);

    for (const sock of this.nicSenders.values()) {
      try { sock.close(); } catch {}
    }
    this.nicSenders.clear();

    if (this.listenSocket) {
      try { this.listenSocket.close(); } catch {}
      this.listenSocket = null;
    }
  }

  _getRealInterfaces() {
    const all = getNetworkInterfaces();
    const real = all.filter((i) => !i.isVirtual);
    return real.length > 0 ? real : all;
  }

  /**
   * Maintain a dedicated UDP sender bound to EACH real physical NIC IP so
   * packets physically leave Wi-Fi / Ethernet and are NOT hijacked by Clash Meta TUN.
   */
  _syncNicSenders() {
    const real = this._getRealInterfaces();
    const activeIps = new Set(real.map((i) => i.ip));

    for (const [ip, sock] of this.nicSenders.entries()) {
      if (!activeIps.has(ip)) {
        try { sock.close(); } catch {}
        this.nicSenders.delete(ip);
      }
    }

    for (const iface of real) {
      if (this.nicSenders.has(iface.ip)) continue;
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => this._handleMessage(msg, rinfo));
      sock.bind(0, iface.ip, () => {
        try { sock.setBroadcast(true); } catch {}
        try { sock.setMulticastInterface(iface.ip); } catch {}
        try { sock.setMulticastTTL(2); } catch {}
      });
      this.nicSenders.set(iface.ip, sock);
    }
  }

  _buildPacket(type, overrideIp) {
    return Buffer.from(JSON.stringify({
      type,
      version: 1,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      platform: 'windows',
      ip: overrideIp || getPrimaryIp(this.config.selectedIp),
      port: this.config.port,
      requirePin: this.config.requirePin,
      requireConfirm: this.config.requireConfirm,
      capabilities: ['file', 'text', 'image', 'clipboard'],
      ts: Date.now()
    }));
  }

  _broadcastAllNics(type) {
    const real = this._getRealInterfaces();
    for (const iface of real) {
      const buf = this._buildPacket(type, iface.ip);
      const sock = this.nicSenders.get(iface.ip) || this.listenSocket;
      if (!sock) continue;
      const targets = new Set([MULTICAST_ADDR, '255.255.255.255']);
      if (iface.broadcast) targets.add(iface.broadcast);
      for (const target of targets) {
        try {
          sock.send(buf, 0, buf.length, this.config.discoveryPort, target);
        } catch {}
      }
    }
  }

  broadcastHello() {
    this._broadcastAllNics('LANDROP_HELLO');
  }

  probe() {
    this._syncNicSenders();
    this._broadcastAllNics('LANDROP_PROBE');
  }

  broadcastBye() {
    this._broadcastAllNics('LANDROP_BYE');
  }

  /**
   * Register a peer announced via HTTP (/api/discovery/announce) or active HTTP subnet scan.
   */
  upsertPeer(peerData) {
    if (!peerData || !peerData.deviceId || peerData.deviceId === this.config.deviceId) return false;
    const peer = {
      deviceId: peerData.deviceId,
      deviceName: peerData.deviceName || '未知设备',
      platform: peerData.platform || 'harmonyos',
      ip: peerData.ip || '',
      port: Number(peerData.port) || 45889,
      requirePin: Boolean(peerData.requirePin),
      requireConfirm: Boolean(peerData.requireConfirm),
      capabilities: Array.isArray(peerData.capabilities) ? peerData.capabilities : ['file', 'text', 'image'],
      source: peerData.source || 'udp',
      lastSeen: Date.now()
    };
    const prev = this.peers.get(peer.deviceId);
    const changed = !prev || prev.deviceName !== peer.deviceName || prev.ip !== peer.ip || prev.port !== peer.port;
    this.peers.set(peer.deviceId, peer);
    if (changed) {
      this.emit('change', this.getPeers());
    }
    return true;
  }

  _handleMessage(raw, rinfo) {
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (!data || !data.type || !data.deviceId) return;
    if (data.deviceId === this.config.deviceId) return;

    if (data.type === 'LANDROP_PROBE') {
      const reply = this._buildPacket('LANDROP_HELLO');
      const sender = this.listenSocket;
      if (sender) {
        // Reply to BOTH caller's source port AND default discovery port!
        try { sender.send(reply, 0, reply.length, rinfo.port, rinfo.address); } catch {}
        if (rinfo.port !== this.config.discoveryPort) {
          try { sender.send(reply, 0, reply.length, this.config.discoveryPort, rinfo.address); } catch {}
        }
      }
      // Also record the prober if it included device metadata
      if (data.deviceName) {
        this.upsertPeer({ ...data, ip: rinfo.address || data.ip, source: 'udp' });
      }
      return;
    }

    if (data.type === 'LANDROP_BYE') {
      if (this.peers.delete(data.deviceId)) {
        this.emit('change', this.getPeers());
      }
      return;
    }

    if (data.type === 'LANDROP_HELLO') {
      this.upsertPeer({ ...data, ip: rinfo.address || data.ip, source: 'udp' });
    }
  }

  /**
   * Active Fast HTTP /24 Subnet Scan: probes port 45889 across the active LAN subnet.
   * Works even when Wi-Fi router drops UDP broadcast/multicast or Clash TUN interferes!
   */
  async scanSubnetHttp(timeoutMs = 380, concurrency = 48) {
    if (this.scanning) return this.getPeers();
    this.scanning = true;
    try {
      const localIp = getPrimaryIp(this.config.selectedIp);
      const parts = localIp.split('.');
      if (parts.length !== 4 || localIp === '127.0.0.1') {
        return this.getPeers();
      }
      const prefix = `${parts[0]}.${parts[1]}.${parts[2]}.`;
      const targets = [];
      for (let last = 1; last <= 254; last++) {
        const candidate = `${prefix}${last}`;
        if (candidate !== localIp) targets.push(candidate);
      }

      const probeIp = (ip) => new Promise((resolve) => {
        const req = http.get(
          {
            host: ip,
            port: this.config.port,
            path: '/api/info',
            timeout: timeoutMs,
            headers: { 'Accept': 'application/json' }
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              return resolve(null);
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
            res.on('end', () => {
              try {
                const info = JSON.parse(body);
                if (info && info.deviceId && info.deviceId !== this.config.deviceId) {
                  this.upsertPeer({
                    deviceId: info.deviceId,
                    deviceName: info.deviceName || `设备 (${ip})`,
                    platform: info.platform || 'harmonyos',
                    ip,
                    port: Number(info.port) || this.config.port,
                    requirePin: Boolean(info.requirePin),
                    requireConfirm: Boolean(info.requireConfirm),
                    source: 'http-scan'
                  });
                  return resolve(ip);
                }
              } catch {}
              resolve(null);
            });
          }
        );
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
      });

      let cursor = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < targets.length) {
          const ip = targets[cursor++];
          await probeIp(ip);
        }
      });
      await Promise.all(workers);
      return this.getPeers();
    } finally {
      this.scanning = false;
    }
  }

  _pruneStalePeers() {
    const now = Date.now();
    let removed = false;
    for (const [id, peer] of this.peers.entries()) {
      const ttl = peer.source === 'http-scan' || peer.source === 'announce' ? 45000 : PEER_TTL_MS;
      if (now - peer.lastSeen > ttl) {
        this.peers.delete(id);
        removed = true;
      }
    }
    if (removed) {
      this.emit('change', this.getPeers());
    }
  }

  getPeers() {
    return Array.from(this.peers.values());
  }
}

module.exports = { DiscoveryService, MULTICAST_ADDR };
