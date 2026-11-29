'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const QRCode = require('qrcode');
const { saveConfig, generatePin, ensureDir } = require('./config');
const { getNetworkInterfaces, getPrimaryIp } = require('./network');
const { getUniqueFilePath, guessMime, expandLocalPaths } = require('./store');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

function isLoopback(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-LanDrop-Token, X-LanDrop-Pin, X-Upload-Token, X-Upload-Offset, X-File-Name, X-Mime-Type, X-Sender-Id, X-Sender-Name, X-Platform',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON 格式错误'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function streamFileWithRange(req, res, filePath, fileName, mime, forceDownload = false) {
  if (!filePath || !fs.existsSync(filePath)) {
    return sendJson(res, 404, { error: '文件不存在或已被移除' });
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const encodedName = encodeURIComponent(fileName);
  const disposition = forceDownload
    ? `attachment; filename="download"; filename*=UTF-8''${encodedName}`
    : `inline; filename="file"; filename*=UTF-8''${encodedName}`;

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    if (Number.isNaN(start) || start >= total || end >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mime || guessMime(fileName),
      'Content-Disposition': disposition,
      'Access-Control-Allow-Origin': '*'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': mime || guessMime(fileName),
      'Content-Disposition': disposition,
      'Access-Control-Allow-Origin': '*'
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

function createRequestHandler(ctx) {
  const { config, store, transferManager, discovery, hub, localAdminToken, desktopHooks } = ctx;

  function isAuthorized(req, urlObj) {
    if (isLoopback(req)) return true;
    const token = req.headers['x-landrop-token'] || urlObj.searchParams.get('token');
    if (token && (token === localAdminToken || hub.isValidSessionToken(token))) {
      return true;
    }
    if (!config.requirePin) return true;
    const pin = req.headers['x-landrop-pin'] || urlObj.searchParams.get('pin');
    if (pin && String(pin) === String(config.pin)) {
      return true;
    }
    return false;
  }

  return async function handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-LanDrop-Token, X-LanDrop-Pin, X-Upload-Token, X-Upload-Offset, X-File-Name, X-Mime-Type, X-Sender-Id, X-Sender-Name, X-Platform',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
      });
      return res.end();
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    try {
      // ===== Static Web Pages =====
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        let relPath = pathname;
        if (relPath === '/' || relPath === '') relPath = '/index.html';
        if (relPath === '/m' || relPath === '/mobile') relPath = '/mobile.html';
        if (relPath === '/p' || relPath === '/pickup') relPath = '/pickup.html';

        const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
        const filePath = path.join(PUBLIC_DIR, safeRel);
        if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Not Found');
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache'
        });
        return fs.createReadStream(filePath).pipe(res);
      }

      // ===== Public LAN Pickup Code API (No PIN needed, gated by 4-digit code) =====
      const pickupInfoMatch = pathname.match(/^\/api\/pickup\/(\d{4,6})$/);
      if (req.method === 'GET' && pickupInfoMatch) {
        const entry = store.getPickup(pickupInfoMatch[1]);
        if (!entry) return sendJson(res, 404, { error: '取件码不存在或已失效' });
        return sendJson(res, 200, { ok: true, pickup: entry });
      }

      const pickupDlMatch = pathname.match(/^\/api\/pickup\/(\d{4,6})\/download\/(\d+)$/);
      if (req.method === 'GET' && pickupDlMatch) {
        const entry = store.getPickup(pickupDlMatch[1]);
        if (!entry) return sendJson(res, 404, { error: '取件码不存在或已失效' });
        const f = entry.files[parseInt(pickupDlMatch[2], 10)];
        if (!f) return sendJson(res, 404, { error: '文件索引错误' });
        const rec = store.getMedia(f.mediaId);
        if (!rec) return sendJson(res, 404, { error: '文件已被移除' });
        const forceDownload = urlObj.searchParams.get('inline') !== '1';
        return streamFileWithRange(req, res, rec.filePath, rec.fileName, rec.mime, forceDownload);
      }

      // ===== Device Info =====
      if (req.method === 'GET' && pathname === '/api/info') {
        const local = isLoopback(req);
        const interfaces = getNetworkInterfaces();
        const primaryIp = getPrimaryIp(config.selectedIp);
        return sendJson(res, 200, {
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          platform: 'windows',
          ip: primaryIp,
          port: config.port,
          discoveryPort: config.discoveryPort,
          requirePin: config.requirePin,
          requireConfirm: config.requireConfirm,
          autoSaveImages: config.autoSaveImages,
          autoCopyText: config.autoCopyText,
          hotkeySendClipboard: config.hotkeySendClipboard,
          contextMenuEnabled: config.contextMenuEnabled,
          saveDir: local ? config.saveDir : undefined,
          pin: local ? config.pin : undefined,
          localToken: local ? localAdminToken : undefined,
          interfaces: local ? interfaces : undefined,
          rememberedPeers: local ? hub.getRememberedPeers() : undefined,
          pickups: local ? store.listPickups() : undefined,
          url: `http://${primaryIp}:${config.port}`,
          pickupUrl: `http://${primaryIp}:${config.port}/p`,
          mobileUrl: `http://${primaryIp}:${config.port}/m${config.requirePin ? `?pin=${config.pin}` : ''}`
        });
      }

      // ===== Pair with PIN (or Remembered Token) =====
      if (req.method === 'POST' && pathname === '/api/pair') {
        const body = await readJsonBody(req);
        const providedPin = String(body.pin || '').trim();
        const providedToken = String(body.token || '').trim();
        const deviceId = body.deviceId || ('dev-' + crypto.randomBytes(5).toString('hex'));
        const deviceName = body.deviceName || '鸿蒙设备';
        const platform = body.platform || 'harmonyos';

        // Allow instant auto-reconnect for remembered devices!
        if (providedToken && hub.isValidSessionToken(providedToken)) {
          const updated = hub.touchRememberedSession(providedToken, { deviceName, platform });
          return sendJson(res, 200, {
            ok: true,
            reconnected: true,
            token: providedToken,
            deviceId: updated?.deviceId || deviceId,
            server: {
              deviceId: config.deviceId,
              deviceName: config.deviceName,
              platform: 'windows',
              requireConfirm: config.requireConfirm
            }
          });
        }

        if (config.requirePin && providedPin !== String(config.pin)) {
          return sendJson(res, 403, { ok: false, error: 'PIN_INVALID', message: '配对码错误，请核对电脑端显示的 4 位 PIN 码' });
        }

        const token = hub.issueSessionToken({ deviceId, deviceName, platform, remember: body.remember !== false });
        return sendJson(res, 200, {
          ok: true,
          token,
          deviceId,
          server: {
            deviceId: config.deviceId,
            deviceName: config.deviceName,
            platform: 'windows',
            requireConfirm: config.requireConfirm
          }
        });
      }

      // ===== QR Code (Localhost only) =====
      if (req.method === 'GET' && pathname === '/api/qr') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机访问' });
        const ip = urlObj.searchParams.get('ip') || getPrimaryIp(config.selectedIp);
        const mobileUrl = `http://${ip}:${config.port}/m${config.requirePin ? `?pin=${config.pin}` : ''}`;
        const dataUrl = await QRCode.toDataURL(mobileUrl, {
          width: 320,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' }
        });
        return sendJson(res, 200, {
          ip,
          port: config.port,
          pin: config.pin,
          requirePin: config.requirePin,
          url: mobileUrl,
          pickupUrl: `http://${ip}:${config.port}/p`,
          dataUrl
        });
      }

      // ===== Remembered Devices Management (Localhost only) =====
      const revokeMatch = pathname.match(/^\/api\/trusted-devices\/([^/]+)$/);
      if (req.method === 'DELETE' && revokeMatch) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机操作' });
        hub.revokeRememberedDevice(decodeURIComponent(revokeMatch[1]));
        return sendJson(res, 200, { ok: true, rememberedPeers: hub.getRememberedPeers() });
      }

      // ===== Pickup Management (Localhost only) =====
      if (req.method === 'GET' && pathname === '/api/pickups') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机访问' });
        return sendJson(res, 200, { pickups: store.listPickups() });
      }

      if (req.method === 'POST' && pathname === '/api/pickup/create') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机创建取件码' });
        const body = await readJsonBody(req);
        const mediaIds = Array.isArray(body.mediaIds) ? body.mediaIds : [];
        const localPaths = Array.isArray(body.paths) ? body.paths : [];

        const files = [];
        for (const mid of mediaIds) {
          const rec = store.getMedia(mid);
          if (rec) {
            files.push({
              name: rec.fileName,
              relativePath: rec.relativePath || '',
              size: rec.size,
              mime: rec.mime,
              mediaId: rec.id
            });
          }
        }

        if (localPaths.length > 0) {
          const expanded = expandLocalPaths(localPaths);
          for (const item of expanded) {
            const media = store.registerMedia({
              filePath: item.localPath,
              fileName: item.name,
              relativePath: item.relativePath,
              mime: item.mime,
              size: item.size
            });
            files.push({
              name: item.name,
              relativePath: item.relativePath,
              size: item.size,
              mime: item.mime,
              mediaId: media.id
            });
          }
        }

        if (files.length === 0) return sendJson(res, 400, { error: '没有可生成取件码的文件' });
        const entry = store.createPickup(files);
        const ip = getPrimaryIp(config.selectedIp);
        hub.broadcastToLocal('pickups:update', store.listPickups());
        return sendJson(res, 200, {
          ok: true,
          pickup: entry,
          url: `http://${ip}:${config.port}/p?code=${entry.code}`
        });
      }

      if (req.method === 'DELETE' && pickupInfoMatch) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机删除取件码' });
        store.deletePickup(pickupInfoMatch[1]);
        hub.broadcastToLocal('pickups:update', store.listPickups());
        return sendJson(res, 200, { ok: true, pickups: store.listPickups() });
      }

      // ===== Settings (Localhost only) =====
      if (req.method === 'POST' && pathname === '/api/settings') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机修改设置' });
        const body = await readJsonBody(req);
        if (typeof body.deviceName === 'string' && body.deviceName.trim()) {
          config.deviceName = body.deviceName.trim().slice(0, 48);
        }
        if (typeof body.requirePin === 'boolean') config.requirePin = body.requirePin;
        if (typeof body.requireConfirm === 'boolean') config.requireConfirm = body.requireConfirm;
        if (typeof body.autoSaveImages === 'boolean') config.autoSaveImages = body.autoSaveImages;
        if (typeof body.autoCopyText === 'boolean') config.autoCopyText = body.autoCopyText;
        if (typeof body.selectedIp === 'string') config.selectedIp = body.selectedIp;
        if (typeof body.saveDir === 'string' && body.saveDir.trim()) {
          const target = body.saveDir.trim();
          ensureDir(target);
          config.saveDir = target;
        }
        if (typeof body.contextMenuEnabled === 'boolean' && desktopHooks?.setContextMenu) {
          config.contextMenuEnabled = await desktopHooks.setContextMenu(body.contextMenuEnabled);
        }
        if (body.refreshPin) {
          config.pin = generatePin();
        } else if (typeof body.pin === 'string' && /^\d{4,6}$/.test(body.pin)) {
          config.pin = body.pin;
        }
        saveConfig(config);
        discovery.broadcastHello();
        hub.broadcast('settings:update', {
          deviceName: config.deviceName,
          requirePin: config.requirePin,
          requireConfirm: config.requireConfirm,
          autoCopyText: config.autoCopyText,
          contextMenuEnabled: config.contextMenuEnabled,
          saveDir: config.saveDir,
          selectedIp: getPrimaryIp(config.selectedIp)
        });
        return sendJson(res, 200, { ok: true, pin: config.pin, config });
      }

      // ===== Open Folder / Reveal File (Localhost only) =====
      if (req.method === 'POST' && pathname === '/api/open-folder') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机调用' });
        const body = await readJsonBody(req);
        let targetPath = config.saveDir;
        let selectFile = false;
        if (body.mediaId) {
          const rec = store.getMedia(body.mediaId);
          if (rec && fs.existsSync(rec.filePath)) {
            targetPath = rec.filePath;
            selectFile = true;
          }
        }
        ensureDir(config.saveDir);
        const args = selectFile ? ['/select,', targetPath] : [targetPath];
        execFile('explorer.exe', args, () => {});
        return sendJson(res, 200, { ok: true, path: targetPath });
      }

      // ===== Read Windows Clipboard Text (Localhost only) =====
      if (req.method === 'GET' && pathname === '/api/clipboard') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机调用' });
        if (desktopHooks?.readClipboardText) {
          return sendJson(res, 200, { ok: true, text: desktopHooks.readClipboardText() });
        }
        const text = await new Promise((resolve) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
            { timeout: 3000 },
            (err, stdout) => resolve(err ? '' : String(stdout || '').replace(/\r\n$/, ''))
          );
        });
        return sendJson(res, 200, { ok: true, text });
      }

      // ===== Mutual Peer Announce (Called by HarmonyOS after HTTP subnet scan finds Windows!) =====
      if (req.method === 'POST' && pathname === '/api/discovery/announce') {
        const body = await readJsonBody(req);
        const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        if (body && body.deviceId) {
          discovery.upsertPeer({
            deviceId: body.deviceId,
            deviceName: body.deviceName || '鸿蒙设备',
            platform: body.platform || 'harmonyos',
            ip: body.ip || remoteIp,
            port: Number(body.port) || config.port,
            requirePin: Boolean(body.requirePin),
            requireConfirm: Boolean(body.requireConfirm),
            source: 'announce'
          });
        }
        return sendJson(res, 200, {
          ok: true,
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          platform: 'windows',
          ip: getPrimaryIp(config.selectedIp),
          port: config.port,
          requirePin: config.requirePin,
          requireConfirm: config.requireConfirm
        });
      }

      // ===== Trigger Active Discovery (UDP Per-NIC Broadcast + Multicast + Fast /24 HTTP Scan) =====
      if (req.method === 'POST' && pathname === '/api/discovery/probe') {
        discovery.probe();
        discovery.broadcastHello();
        const doHttpScan = urlObj.searchParams.get('deep') !== '0';
        if (doHttpScan) {
          await discovery.scanSubnetHttp();
        }
        return sendJson(res, 200, { ok: true, peers: hub.getMergedPeers() });
      }

      // ===== Auth Gate for Transfer & Message APIs =====
      if (!isAuthorized(req, urlObj)) {
        return sendJson(res, 403, { error: 'PIN_REQUIRED', message: '请先输入 4 位 PIN 码完成配对' });
      }

      // ===== Peers =====
      if (req.method === 'GET' && pathname === '/api/peers') {
        return sendJson(res, 200, { peers: hub.getMergedPeers() });
      }

      // ===== Messages =====
      if (req.method === 'GET' && pathname === '/api/messages') {
        return sendJson(res, 200, {
          messages: store.getMessages(),
          transfers: transferManager.getActiveTransfers()
        });
      }

      if (req.method === 'DELETE' && pathname === '/api/messages') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机清空记录' });
        store.clearMessages();
        hub.broadcast('messages:clear', {});
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/messages/text') {
        const body = await readJsonBody(req);
        const content = String(body.content || '').trim();
        if (!content) return sendJson(res, 400, { error: '内容不能为空' });
        const local = isLoopback(req);
        const msg = store.addMessage({
          type: 'text',
          direction: local ? 'outbound' : 'inbound',
          senderId: body.senderId || (local ? config.deviceId : 'remote'),
          senderName: body.senderName || (local ? config.deviceName : '鸿蒙设备'),
          platform: body.platform || (local ? 'windows' : 'harmonyos'),
          content
        });
        hub.broadcast('message:new', msg);
        if (!local && config.autoCopyText && desktopHooks?.onInboundText) {
          desktopHooks.onInboundText(msg);
        }
        return sendJson(res, 200, { ok: true, message: msg });
      }

      if (req.method === 'POST' && pathname === '/api/messages/image') {
        const local = isLoopback(req);
        const rawName = decodeURIComponent(req.headers['x-file-name'] || `image_${Date.now()}.png`);
        const mime = req.headers['x-mime-type'] || req.headers['content-type'] || guessMime(rawName, 'image/png');
        const senderId = req.headers['x-sender-id'] || (local ? config.deviceId : 'remote');
        const senderName = decodeURIComponent(req.headers['x-sender-name'] || (local ? config.deviceName : '鸿蒙设备'));
        const platform = req.headers['x-platform'] || (local ? 'windows' : 'harmonyos');

        const dir = store.getImagesDir();
        const { filePath, fileName } = getUniqueFilePath(dir, rawName);

        let bytes = 0;
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(filePath);
          req.on('data', (chunk) => { bytes += chunk.length; });
          req.on('error', reject);
          ws.on('error', reject);
          ws.on('finish', resolve);
          req.pipe(ws);
        });

        const media = store.registerMedia({ filePath, fileName, mime, size: bytes });
        const msg = store.addMessage({
          type: 'image',
          direction: local ? 'outbound' : 'inbound',
          senderId,
          senderName,
          platform,
          mediaId: media.id,
          fileName: media.fileName,
          mime: media.mime,
          size: bytes,
          url: `/api/media/${media.id}`,
          savedPath: filePath
        });
        hub.broadcast('message:new', msg);
        return sendJson(res, 200, { ok: true, message: msg });
      }

      // ===== Media Serve / Download (Supports Range streaming for Video/Audio/PDF!) =====
      const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
      if (req.method === 'GET' && mediaMatch) {
        const rec = store.getMedia(mediaMatch[1]);
        if (!rec) return sendJson(res, 404, { error: '媒体文件不存在' });
        const forceDownload = urlObj.searchParams.get('download') === '1';
        return streamFileWithRange(req, res, rec.filePath, rec.fileName, rec.mime, forceDownload);
      }

      // ===== Inbound File Transfers (Peer -> Windows, supports Folder tree + Resume!) =====
      if (req.method === 'POST' && pathname === '/api/transfer/request') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.files) || body.files.length === 0) {
          return sendJson(res, 400, { error: '文件列表不能为空' });
        }
        const result = transferManager.createInboundRequest({
          senderId: body.senderId,
          senderName: body.senderName,
          platform: body.platform,
          files: body.files,
          isLocalhost: isLoopback(req)
        });
        return sendJson(res, 200, result);
      }

      const statusMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/status$/);
      if (req.method === 'GET' && statusMatch) {
        const t = transferManager.getTransfer(statusMatch[1]);
        if (!t) return sendJson(res, 404, { error: '传输任务不存在' });
        return sendJson(res, 200, transferManager.serialize(t));
      }

      const offsetMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/file\/(\d+)\/offset$/);
      if (req.method === 'GET' && offsetMatch) {
        const offset = transferManager.getResumeOffset(offsetMatch[1], parseInt(offsetMatch[2], 10));
        return sendJson(res, 200, { offset });
      }

      const decisionMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/decision$/);
      if (req.method === 'POST' && decisionMatch) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机审批入站请求' });
        const body = await readJsonBody(req);
        const updated = transferManager.decideInbound(decisionMatch[1], {
          action: body.action === 'accept' ? 'accept' : 'reject',
          trustDevice: Boolean(body.trustDevice)
        });
        if (!updated) return sendJson(res, 404, { error: '传输任务不存在' });
        return sendJson(res, 200, updated);
      }

      const uploadMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/file\/(\d+)$/);
      if (req.method === 'POST' && uploadMatch) {
        const transferId = uploadMatch[1];
        const fileIndex = parseInt(uploadMatch[2], 10);
        const uploadToken = req.headers['x-upload-token'] || urlObj.searchParams.get('uploadToken');
        const offset = Math.max(0, parseInt(req.headers['x-upload-offset'] || '0', 10) || 0);
        const result = await transferManager.receiveFileStream(transferId, fileIndex, req, uploadToken, offset);
        return sendJson(res, 200, result);
      }

      const cancelMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const updated = transferManager.cancelTransfer(cancelMatch[1]);
        if (!updated) return sendJson(res, 404, { error: '传输任务不存在' });
        return sendJson(res, 200, updated);
      }

      const downloadMatch = pathname.match(/^\/api\/transfer\/([^/]+)\/download\/(\d+)$/);
      if (req.method === 'GET' && downloadMatch) {
        const t = transferManager.getTransfer(downloadMatch[1]);
        if (!t) return sendJson(res, 404, { error: '传输任务不存在' });
        const f = t.files[parseInt(downloadMatch[2], 10)];
        if (!f || !f.savedPath) return sendJson(res, 404, { error: '文件未就绪' });
        const forceDownload = urlObj.searchParams.get('inline') !== '1';
        return streamFileWithRange(req, res, f.savedPath, f.name, f.mime, forceDownload);
      }

      // ===== Outbound File Transfers (Zero-Copy Local Paths OR Staged Upload) =====
      if (req.method === 'POST' && pathname === '/api/outbound/create-local') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机发起零拷贝推送' });
        const body = await readJsonBody(req);
        const expanded = expandLocalPaths(body.paths || []);
        if (expanded.length === 0) {
          return sendJson(res, 400, { error: '未找到有效的本地文件或文件夹为空' });
        }
        const created = transferManager.createOutboundTransfer({
          targetDeviceId: body.targetDeviceId || 'all',
          targetDeviceName: body.targetDeviceName || '所有已连接设备',
          files: expanded,
          zeroCopy: true
        });
        const ready = transferManager.finalizeOutboundAndNotify(created.transferId);
        return sendJson(res, 200, ready);
      }

      if (req.method === 'POST' && pathname === '/api/outbound/create') {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机发起推送' });
        const body = await readJsonBody(req);
        if (!Array.isArray(body.files) || body.files.length === 0) {
          return sendJson(res, 400, { error: '请选择至少一个文件' });
        }
        const created = transferManager.createOutboundTransfer({
          targetDeviceId: body.targetDeviceId || 'all',
          targetDeviceName: body.targetDeviceName || '所有已连接设备',
          files: body.files,
          zeroCopy: false
        });
        return sendJson(res, 200, created);
      }

      const stageMatch = pathname.match(/^\/api\/outbound\/([^/]+)\/stage\/(\d+)$/);
      if (req.method === 'POST' && stageMatch) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机操作' });
        const result = await transferManager.stageOutboundFile(stageMatch[1], parseInt(stageMatch[2], 10), req);
        return sendJson(res, 200, result);
      }

      const notifyMatch = pathname.match(/^\/api\/outbound\/([^/]+)\/notify$/);
      if (req.method === 'POST' && notifyMatch) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '仅允许本机操作' });
        const ready = transferManager.finalizeOutboundAndNotify(notifyMatch[1]);
        if (!ready) return sendJson(res, 404, { error: '任务不存在' });
        return sendJson(res, 200, ready);
      }

      return sendJson(res, 404, { error: 'API 路径不存在' });
    } catch (err) {
      const status = err.statusCode || 500;
      console.error(`[HTTP] ${req.method} ${pathname} -> ${status}: ${err.message}`);
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || '服务器内部错误' });
      }
    }
  };
}

module.exports = { createRequestHandler };
