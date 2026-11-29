'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const { loadConfig, saveConfig } = require('./config');
const { getPrimaryIp } = require('./network');
const { DiscoveryService } = require('./discovery');
const { DataStore, expandLocalPaths, getUniqueFilePath } = require('./store');
const { TransferManager } = require('./transferManager');
const { createRequestHandler } = require('./routes');

class RealtimeHub {
  constructor(config, discovery, store, transferManager, localAdminToken) {
    this.config = config;
    this.discovery = discovery;
    this.store = store;
    this.transferManager = transferManager;
    this.localAdminToken = localAdminToken;
    this.clients = new Set();
    this.sessions = new Map(); // token -> { deviceId, deviceName, platform, createdAt, lastSeen }
    this.wss = null;

    // Hydrate persistent remembered devices from disk
    for (const p of config.rememberedPeers || []) {
      if (p && p.token && p.deviceId) {
        this.sessions.set(p.token, {
          deviceId: p.deviceId,
          deviceName: p.deviceName || '鸿蒙设备',
          platform: p.platform || 'harmonyos',
          createdAt: p.createdAt || Date.now(),
          lastSeen: p.lastSeen || Date.now()
        });
      }
    }
  }

  attach(server) {
    this.wss = new WebSocketServer({ server, path: '/ws' });

    this.wss.on('connection', (ws, req) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const remoteAddr = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1';
      const token = urlObj.searchParams.get('token') || '';
      const role = urlObj.searchParams.get('role') || (isLocal ? 'desktop' : 'peer');

      if (!isLocal && this.config.requirePin) {
        const pin = urlObj.searchParams.get('pin') || '';
        if (!this.isValidSessionToken(token) && token !== this.localAdminToken && pin !== String(this.config.pin)) {
          ws.close(4403, 'PIN_REQUIRED');
          return;
        }
      }

      const session = this.sessions.get(token);
      ws.meta = {
        role,
        isLocal,
        ip: remoteAddr,
        deviceId: urlObj.searchParams.get('deviceId') || session?.deviceId || (isLocal ? this.config.deviceId : 'web-' + crypto.randomBytes(4).toString('hex')),
        deviceName: decodeURIComponent(urlObj.searchParams.get('deviceName') || session?.deviceName || (isLocal ? this.config.deviceName : '鸿蒙设备')),
        platform: urlObj.searchParams.get('platform') || session?.platform || (isLocal ? 'windows' : 'harmonyos'),
        connectedAt: Date.now()
      };

      this.clients.add(ws);

      this.send(ws, 'init', {
        self: {
          deviceId: this.config.deviceId,
          deviceName: this.config.deviceName,
          platform: 'windows',
          requirePin: this.config.requirePin,
          requireConfirm: this.config.requireConfirm,
          autoCopyText: this.config.autoCopyText,
          ip: getPrimaryIp(this.config.selectedIp),
          port: this.config.port
        },
        peers: this.getMergedPeers(),
        messages: this.store.getMessages(),
        transfers: this.transferManager.getActiveTransfers(),
        pickups: role === 'desktop' ? this.store.listPickups() : undefined
      });

      this.broadcastPeers();

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        this._handleClientEvent(ws, msg);
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        this.broadcastPeers();
      });

      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });

    this.discovery.on('change', () => this.broadcastPeers());

    this.transferManager.on('request', (transfer) => {
      this.broadcastToLocal('transfer:request', transfer);
      this.broadcast('transfer:update', transfer);
    });

    this.transferManager.on('decision', (transfer) => {
      this.broadcast('transfer:decision', transfer);
    });

    this.transferManager.on('update', (transfer) => {
      this.broadcast('transfer:update', transfer);
    });

    this.transferManager.on('message', (message) => {
      this.broadcast('message:new', message);
    });

    this.transferManager.on('outbound-ready', (transfer) => {
      this.broadcastToTargetPeer(transfer.targetDeviceId, 'transfer:incoming', transfer);
    });
  }

  issueSessionToken({ deviceId, deviceName, platform, remember = true }) {
    // Reuse existing remembered token for the same deviceId if present
    const existing = (this.config.rememberedPeers || []).find((p) => p.deviceId === deviceId);
    const token = existing?.token || ('st-' + crypto.randomBytes(16).toString('hex'));
    const entry = {
      deviceId,
      deviceName,
      platform,
      token,
      createdAt: existing?.createdAt || Date.now(),
      lastSeen: Date.now()
    };
    this.sessions.set(token, entry);

    if (remember) {
      const rest = (this.config.rememberedPeers || []).filter((p) => p.deviceId !== deviceId);
      this.config.rememberedPeers = [entry, ...rest].slice(0, 30);
      saveConfig(this.config);
      this.broadcastToLocal('trusted:update', this.getRememberedPeers());
    }
    return token;
  }

  touchRememberedSession(token, { deviceName, platform }) {
    const s = this.sessions.get(token);
    if (!s) return null;
    if (deviceName) s.deviceName = deviceName;
    if (platform) s.platform = platform;
    s.lastSeen = Date.now();
    const rec = (this.config.rememberedPeers || []).find((p) => p.token === token);
    if (rec) {
      rec.deviceName = s.deviceName;
      rec.platform = s.platform;
      rec.lastSeen = s.lastSeen;
      saveConfig(this.config);
    }
    return s;
  }

  getRememberedPeers() {
    return (this.config.rememberedPeers || []).map((p) => ({
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      platform: p.platform,
      lastSeen: p.lastSeen
    }));
  }

  revokeRememberedDevice(deviceId) {
    const removed = (this.config.rememberedPeers || []).filter((p) => p.deviceId === deviceId);
    for (const r of removed) {
      this.sessions.delete(r.token);
    }
    this.config.rememberedPeers = (this.config.rememberedPeers || []).filter((p) => p.deviceId !== deviceId);
    this.transferManager.untrustDevice(deviceId);
    saveConfig(this.config);
    // Disconnect any active WS belonging to that device
    for (const ws of this.clients) {
      if (ws.meta?.deviceId === deviceId && ws.meta?.role !== 'desktop') {
        try { ws.close(4403, 'REVOKED'); } catch {}
      }
    }
    this.broadcastToLocal('trusted:update', this.getRememberedPeers());
  }

  isValidSessionToken(token) {
    return Boolean(token && this.sessions.has(token));
  }

  getMergedPeers() {
    const map = new Map();

    for (const p of this.discovery.getPeers()) {
      map.set(p.deviceId, { ...p, connected: false, via: 'udp' });
    }

    for (const ws of this.clients) {
      if (ws.readyState !== 1) continue;
      if (ws.meta.role === 'desktop') continue;
      const existing = map.get(ws.meta.deviceId);
      map.set(ws.meta.deviceId, {
        deviceId: ws.meta.deviceId,
        deviceName: ws.meta.deviceName,
        platform: ws.meta.platform,
        ip: ws.meta.ip || existing?.ip || '',
        port: existing?.port || 0,
        connected: true,
        via: existing ? 'udp+ws' : 'ws',
        lastSeen: Date.now()
      });
    }

    return Array.from(map.values());
  }

  send(ws, event, data) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ event, data }));
    }
  }

  broadcast(event, data) {
    const payload = JSON.stringify({ event, data });
    for (const ws of this.clients) {
      if (ws.readyState === 1) ws.send(payload);
    }
  }

  broadcastToLocal(event, data) {
    const payload = JSON.stringify({ event, data });
    for (const ws of this.clients) {
      if (ws.readyState === 1 && ws.meta.role === 'desktop') {
        ws.send(payload);
      }
    }
  }

  broadcastToTargetPeer(targetDeviceId, event, data) {
    const payload = JSON.stringify({ event, data });
    for (const ws of this.clients) {
      if (ws.readyState !== 1 || ws.meta.role === 'desktop') continue;
      if (!targetDeviceId || targetDeviceId === 'all' || ws.meta.deviceId === targetDeviceId) {
        ws.send(payload);
      }
    }
  }

  broadcastPeers() {
    this.broadcast('peers:update', this.getMergedPeers());
  }

  _handleClientEvent(ws, msg) {
    const { event, data } = msg || {};
    if (event === 'ping') {
      return this.send(ws, 'pong', { ts: Date.now() });
    }
    if (event === 'peer:rename' && data?.deviceName) {
      ws.meta.deviceName = String(data.deviceName).trim().slice(0, 40) || ws.meta.deviceName;
      this.broadcastPeers();
    }
    if (event === 'transfer:client-decision' && data?.transferId) {
      const status = data.action === 'accept' ? 'transferring' : 'rejected';
      this.transferManager.updateOutboundProgress(data.transferId, {
        status,
        error: data.action === 'reject' ? `${ws.meta.deviceName} 拒绝了接收` : null
      });
    }
    if (event === 'transfer:client-progress' && data?.transferId) {
      this.transferManager.updateOutboundProgress(data.transferId, {
        status: data.status,
        transferredBytes: data.transferredBytes,
        speedBps: data.speedBps,
        fileIndex: data.fileIndex,
        fileStatus: data.fileStatus,
        error: data.error
      });
    }
  }
}

function openDesktopWindow(url) {
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ];
  const browser = edgePaths.find((p) => fs.existsSync(p));
  if (browser) {
    const child = spawn(browser, [`--app=${url}`, '--window-size=1200,800'], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
  } else {
    const child = spawn('cmd', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
  }
}

function startServer(options = {}) {
  const config = loadConfig();
  if (options.port) config.port = options.port;
  if (options.discoveryPort) config.discoveryPort = options.discoveryPort;
  const localAdminToken = 'adm-' + crypto.randomBytes(16).toString('hex');

  const store = new DataStore(config);
  const transferManager = new TransferManager(config, store);
  const discovery = new DiscoveryService(config);
  const hub = new RealtimeHub(config, discovery, store, transferManager, localAdminToken);
  const desktopHooks = options.desktopHooks || {};

  const requestHandler = createRequestHandler({
    config,
    store,
    transferManager,
    discovery,
    hub,
    localAdminToken,
    desktopHooks
  });

  const server = http.createServer(requestHandler);
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  hub.attach(server);

  // Programmatic helpers for Electron main process (hotkey, Explorer context menu)
  const actions = {
    sendLocalText(content) {
      const trimmed = String(content || '').trim();
      if (!trimmed) return null;
      const msg = store.addMessage({
        type: 'text',
        direction: 'outbound',
        senderId: config.deviceId,
        senderName: config.deviceName,
        platform: 'windows',
        content: trimmed
      });
      hub.broadcast('message:new', msg);
      return msg;
    },
    sendLocalImageBuffer(pngBuffer, rawName = `截图_${Date.now()}.png`) {
      const dir = store.getImagesDir();
      const { filePath, fileName } = getUniqueFilePath(dir, rawName);
      fs.writeFileSync(filePath, pngBuffer);
      const media = store.registerMedia({ filePath, fileName, mime: 'image/png', size: pngBuffer.length });
      const msg = store.addMessage({
        type: 'image',
        direction: 'outbound',
        senderId: config.deviceId,
        senderName: config.deviceName,
        platform: 'windows',
        mediaId: media.id,
        fileName: media.fileName,
        mime: media.mime,
        size: pngBuffer.length,
        url: `/api/media/${media.id}`,
        savedPath: filePath
      });
      hub.broadcast('message:new', msg);
      return msg;
    },
    sendLocalPathsZeroCopy(paths, targetDeviceId = 'all', targetDeviceName = '所有已连接设备') {
      const expanded = expandLocalPaths(paths);
      if (expanded.length === 0) return null;
      const created = transferManager.createOutboundTransfer({
        targetDeviceId,
        targetDeviceName,
        files: expanded,
        zeroCopy: true
      });
      return transferManager.finalizeOutboundAndNotify(created.transferId);
    }
  };

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(config.port, '0.0.0.0', () => {
      discovery.start();
      const ip = getPrimaryIp(config.selectedIp);
      const localUrl = `http://127.0.0.1:${config.port}`;
      const lanUrl = `http://${ip}:${config.port}/m${config.requirePin ? `?pin=${config.pin}` : ''}`;

      console.log('======================================================');
      console.log(`  LanDrop (局传) v2.0 已启动!`);
      console.log(`  本机窗口: ${localUrl}`);
      console.log(`  手机扫码: ${lanUrl}`);
      console.log(`  取件码页: http://${ip}:${config.port}/p`);
      console.log(`  当前 PIN: ${config.requirePin ? config.pin : '已关闭'}`);
      console.log(`  保存目录: ${config.saveDir}`);
      console.log('======================================================');

      resolve({
        server,
        config,
        discovery,
        store,
        transferManager,
        hub,
        actions,
        localUrl,
        lanUrl,
        stop: () => new Promise((done) => {
          discovery.stop();
          server.close(() => done());
        })
      });
    });
  });
}

if (require.main === module) {
  const noOpen = process.argv.includes('--no-open');
  startServer()
    .then(({ localUrl, stop }) => {
      if (!noOpen) {
        openDesktopWindow(localUrl);
      }
      const shutdown = () => {
        stop().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[LanDrop] 启动失败:', err);
      process.exit(1);
    });
}

module.exports = { startServer, openDesktopWindow };
