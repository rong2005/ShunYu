'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { getUniqueFilePath, guessMime, isImageFile, getPreviewKind, sanitizeFilename } = require('./store');

class TransferManager extends EventEmitter {
  constructor(config, store) {
    super();
    this.config = config;
    this.store = store;
    this.transfers = new Map();
    this.trustedDevices = new Set();
    this.activeStreams = new Map();

    // Pre-trust remembered paired peers
    for (const p of config.rememberedPeers || []) {
      if (p && p.deviceId) this.trustedDevices.add(p.deviceId);
    }
  }

  isTrusted(deviceId) {
    return Boolean(deviceId && this.trustedDevices.has(deviceId));
  }

  trustDevice(deviceId) {
    if (deviceId) this.trustedDevices.add(deviceId);
  }

  untrustDevice(deviceId) {
    if (deviceId) this.trustedDevices.delete(deviceId);
  }

  getTransfer(transferId) {
    return this.transfers.get(transferId) || null;
  }

  getActiveTransfers() {
    return Array.from(this.transfers.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 40)
      .map((t) => this.serialize(t));
  }

  serialize(t) {
    const percent = t.totalSize > 0
      ? Math.min(100, Math.round((t.transferredBytes / t.totalSize) * 1000) / 10)
      : (t.status === 'completed' ? 100 : 0);
    return {
      transferId: t.transferId,
      direction: t.direction,
      status: t.status,
      senderId: t.senderId,
      senderName: t.senderName,
      platform: t.platform,
      targetDeviceId: t.targetDeviceId || null,
      targetDeviceName: t.targetDeviceName || null,
      zeroCopy: Boolean(t.zeroCopy),
      totalSize: t.totalSize,
      transferredBytes: t.transferredBytes,
      percent,
      speedBps: t.speedBps || 0,
      etaSeconds: t.etaSeconds || 0,
      error: t.error || null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      files: t.files.map((f, idx) => ({
        index: idx,
        name: f.name,
        relativePath: f.relativePath || '',
        savedName: f.savedName || f.name,
        size: f.size,
        mime: f.mime,
        isImage: isImageFile(f.name, f.mime),
        previewKind: getPreviewKind(f.name, f.mime),
        transferredBytes: f.transferredBytes || 0,
        status: f.status,
        mediaId: f.mediaId || null,
        downloadUrl: f.mediaId ? `/api/media/${f.mediaId}` : `/api/transfer/${t.transferId}/download/${idx}`
      }))
    };
  }

  _getPartialPath(transferId, fileIndex) {
    return path.join(this.store.getPartialDir(), `${transferId}_${fileIndex}.landrop.part`);
  }

  getResumeOffset(transferId, fileIndex) {
    const transfer = this.transfers.get(transferId);
    if (!transfer || !transfer.files[fileIndex]) return 0;
    const partPath = this._getPartialPath(transferId, fileIndex);
    if (!fs.existsSync(partPath)) return 0;
    try {
      return fs.statSync(partPath).size;
    } catch {
      return 0;
    }
  }

  createInboundRequest({ senderId, senderName, platform, files, isLocalhost = false }) {
    const transferId = 'tx-' + crypto.randomBytes(6).toString('hex');
    const uploadToken = 'ut-' + crypto.randomBytes(12).toString('hex');

    const normalizedFiles = (files || []).map((f, idx) => ({
      index: idx,
      name: sanitizeFilename(f.name || `file_${idx + 1}`),
      relativePath: String(f.relativePath || ''),
      size: Math.max(0, Number(f.size) || 0),
      mime: f.mime || guessMime(f.name),
      transferredBytes: 0,
      status: 'queued',
      savedPath: null,
      savedName: null,
      mediaId: null
    }));

    const totalSize = normalizedFiles.reduce((sum, f) => sum + f.size, 0);
    const needConfirm = !isLocalhost && this.config.requireConfirm && !this.isTrusted(senderId);

    const transfer = {
      transferId,
      uploadToken,
      direction: 'inbound',
      status: needConfirm ? 'pending' : 'accepted',
      senderId: senderId || 'remote',
      senderName: senderName || '局域网设备',
      platform: platform || 'harmonyos',
      files: normalizedFiles,
      totalSize,
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: null,
      _windowBytes: 0,
      _windowTs: Date.now()
    };

    this.transfers.set(transferId, transfer);

    if (needConfirm) {
      this.emit('request', this.serialize(transfer));
    } else {
      this.emit('update', this.serialize(transfer));
    }

    return {
      transferId,
      status: transfer.status,
      uploadToken
    };
  }

  decideInbound(transferId, { action, trustDevice = false }) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return null;
    if (transfer.status !== 'pending') return this.serialize(transfer);

    if (action === 'accept') {
      transfer.status = 'accepted';
      if (trustDevice && transfer.senderId) {
        this.trustDevice(transfer.senderId);
      }
    } else {
      transfer.status = 'rejected';
      transfer.error = '接收方已拒绝此次传输';
    }
    transfer.updatedAt = Date.now();
    const payload = this.serialize(transfer);
    this.emit('decision', payload);
    this.emit('update', payload);
    return payload;
  }

  async receiveFileStream(transferId, fileIndex, req, uploadToken, requestedOffset = 0) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) {
      throw Object.assign(new Error('传输任务不存在'), { statusCode: 404 });
    }
    if (transfer.uploadToken !== uploadToken) {
      throw Object.assign(new Error('无效的上传令牌'), { statusCode: 403 });
    }
    if (transfer.status === 'pending') {
      throw Object.assign(new Error('等待接收方确认'), { statusCode: 409 });
    }
    if (transfer.status === 'rejected' || transfer.status === 'cancelled') {
      throw Object.assign(new Error('传输已取消或被拒绝'), { statusCode: 409 });
    }

    const fileRec = transfer.files[fileIndex];
    if (!fileRec) {
      throw Object.assign(new Error('文件索引超出范围'), { statusCode: 400 });
    }

    const hasRelFolder = fileRec.relativePath && fileRec.relativePath.includes('/');
    const baseDir = (!hasRelFolder && isImageFile(fileRec.name, fileRec.mime))
      ? this.store.getImagesDir()
      : this.config.saveDir;

    const tempPath = this._getPartialPath(transferId, fileIndex);
    const existingSize = fs.existsSync(tempPath) ? fs.statSync(tempPath).size : 0;
    const isResuming = requestedOffset > 0 && requestedOffset === existingSize;
    let fileBytes = isResuming ? existingSize : 0;

    transfer.status = 'transferring';
    transfer.error = null;
    if (!transfer.startedAt) transfer.startedAt = Date.now();
    fileRec.status = 'transferring';
    fileRec.transferredBytes = fileBytes;

    let lastEmit = 0;
    const baseCompletedBytes = transfer.files
      .filter((_, i) => i !== fileIndex)
      .reduce((sum, f) => sum + (f.transferredBytes || 0), 0);

    transfer._windowTs = Date.now();
    transfer._windowBytes = 0;

    return new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tempPath, { flags: isResuming ? 'a' : 'w' });
      this.activeStreams.set(transferId, { req, ws, tempPath });

      let finished = false;
      const cleanupPartial = () => {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch {}
      };

      const fail = (err, statusCode = 500, keepPartForResume = false) => {
        if (finished) return;
        finished = true;
        this.activeStreams.delete(transferId);
        try { ws.destroy(); } catch {}
        if (!keepPartForResume) cleanupPartial();
        fileRec.status = transfer.status === 'cancelled' ? 'cancelled' : (keepPartForResume ? 'paused' : 'failed');
        if (transfer.status !== 'cancelled') {
          transfer.status = keepPartForResume ? 'paused' : 'failed';
          transfer.error = err.message;
        }
        transfer.speedBps = 0;
        transfer.updatedAt = Date.now();
        this.emit('update', this.serialize(transfer));
        reject(Object.assign(err, { statusCode }));
      };

      req.on('aborted', () => {
        // Keep partial file on unexpected network drop so client can resume!
        const keep = transfer.status !== 'cancelled';
        fail(new Error(keep ? '连接中断（已保留断点，可继续续传）' : '传输已取消'), 499, keep);
      });

      req.on('error', (err) => fail(err, 500, true));
      ws.on('error', (err) => fail(err, 500, false));

      req.on('data', (chunk) => {
        if (transfer.status === 'cancelled') {
          req.destroy();
          return;
        }
        fileBytes += chunk.length;
        fileRec.transferredBytes = fileBytes;
        transfer.transferredBytes = baseCompletedBytes + fileBytes;
        transfer._windowBytes += chunk.length;

        const now = Date.now();
        const elapsed = now - transfer._windowTs;
        if (elapsed >= 250) {
          transfer.speedBps = Math.round((transfer._windowBytes / elapsed) * 1000);
          transfer._windowBytes = 0;
          transfer._windowTs = now;
          const remaining = Math.max(0, transfer.totalSize - transfer.transferredBytes);
          transfer.etaSeconds = transfer.speedBps > 0 ? Math.ceil(remaining / transfer.speedBps) : 0;
        }

        if (now - lastEmit >= 120) {
          lastEmit = now;
          transfer.updatedAt = now;
          this.emit('update', this.serialize(transfer));
        }
      });

      ws.on('finish', () => {
        if (finished) return;
        finished = true;
        this.activeStreams.delete(transferId);

        const { filePath, fileName, relativePath } = getUniqueFilePath(baseDir, fileRec.name, fileRec.relativePath);
        try {
          fs.renameSync(tempPath, filePath);
        } catch {
          // Cross-device rename fallback
          try {
            fs.copyFileSync(tempPath, filePath);
            cleanupPartial();
          } catch (copyErr) {
            cleanupPartial();
            return reject(copyErr);
          }
        }

        fileRec.size = fileBytes;
        fileRec.transferredBytes = fileBytes;
        fileRec.status = 'completed';
        fileRec.savedName = fileName;
        fileRec.savedPath = filePath;
        fileRec.relativePath = relativePath;

        const media = this.store.registerMedia({
          filePath,
          fileName,
          relativePath,
          mime: fileRec.mime,
          size: fileBytes
        });
        fileRec.mediaId = media.id;

        transfer.transferredBytes = transfer.files.reduce((sum, f) => sum + (f.transferredBytes || 0), 0);
        if (transfer.transferredBytes > transfer.totalSize) {
          transfer.totalSize = transfer.transferredBytes;
        }

        const allDone = transfer.files.every((f) => f.status === 'completed');
        if (allDone) {
          transfer.status = 'completed';
          const totalElapsedSec = Math.max(0.1, (Date.now() - transfer.startedAt) / 1000);
          transfer.speedBps = Math.round(transfer.transferredBytes / totalElapsedSec);
          transfer.etaSeconds = 0;
          this._recordTransferMessage(transfer);
        }

        transfer.updatedAt = Date.now();
        const serialized = this.serialize(transfer);
        this.emit('update', serialized);
        resolve({
          ok: true,
          resumed: isResuming,
          file: serialized.files[fileIndex],
          transfer: serialized
        });
      });

      req.pipe(ws);
    });
  }

  _recordTransferMessage(transfer) {
    const isSingleImage = transfer.files.length === 1 &&
      !transfer.files[0].relativePath?.includes('/') &&
      isImageFile(transfer.files[0].name, transfer.files[0].mime);

    const msg = this.store.addMessage({
      type: isSingleImage ? 'image' : 'file',
      direction: transfer.direction,
      senderId: transfer.senderId,
      senderName: transfer.senderName,
      platform: transfer.platform,
      transferId: transfer.transferId,
      zeroCopy: Boolean(transfer.zeroCopy),
      totalSize: transfer.totalSize,
      files: transfer.files.map((f, idx) => ({
        index: idx,
        name: f.savedName || f.name,
        relativePath: f.relativePath || '',
        size: f.size,
        mime: f.mime,
        isImage: isImageFile(f.name, f.mime),
        previewKind: getPreviewKind(f.name, f.mime),
        mediaId: f.mediaId,
        url: f.mediaId ? `/api/media/${f.mediaId}` : `/api/transfer/${transfer.transferId}/download/${idx}`,
        savedPath: f.savedPath
      })),
      ...(isSingleImage ? {
        mediaId: transfer.files[0].mediaId,
        fileName: transfer.files[0].savedName || transfer.files[0].name,
        size: transfer.files[0].size,
        url: `/api/media/${transfer.files[0].mediaId}`,
        savedPath: transfer.files[0].savedPath
      } : {})
    });
    this.emit('message', msg);
  }

  // ===== Outbound Transfers (Windows -> HarmonyOS / Connected Peer) =====

  createOutboundTransfer({ targetDeviceId = 'all', targetDeviceName = '所有已连接设备', files, zeroCopy = false }) {
    const transferId = 'tx-' + crypto.randomBytes(6).toString('hex');
    const normalizedFiles = (files || []).map((f, idx) => ({
      index: idx,
      name: sanitizeFilename(f.name || `file_${idx + 1}`),
      relativePath: String(f.relativePath || ''),
      size: Math.max(0, Number(f.size) || 0),
      mime: f.mime || guessMime(f.name),
      transferredBytes: 0,
      status: zeroCopy ? 'ready' : 'staging',
      savedPath: f.localPath || null,
      savedName: sanitizeFilename(f.name || `file_${idx + 1}`),
      mediaId: null
    }));

    const totalSize = normalizedFiles.reduce((sum, f) => sum + f.size, 0);

    const transfer = {
      transferId,
      uploadToken: 'out-' + crypto.randomBytes(8).toString('hex'),
      direction: 'outbound',
      zeroCopy: Boolean(zeroCopy),
      status: zeroCopy ? 'waiting_peer' : 'staging',
      senderId: this.config.deviceId,
      senderName: this.config.deviceName,
      platform: 'windows',
      targetDeviceId,
      targetDeviceName,
      files: normalizedFiles,
      totalSize,
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: Date.now()
    };

    this.transfers.set(transferId, transfer);
    if (!zeroCopy) {
      this.emit('update', this.serialize(transfer));
    }
    return this.serialize(transfer);
  }

  async stageOutboundFile(transferId, fileIndex, req) {
    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.direction !== 'outbound') {
      throw Object.assign(new Error('外发任务不存在'), { statusCode: 404 });
    }
    const fileRec = transfer.files[fileIndex];
    if (!fileRec) {
      throw Object.assign(new Error('文件索引错误'), { statusCode: 400 });
    }

    const dir = this.store.getOutboundDir();
    const { filePath, fileName } = getUniqueFilePath(dir, fileRec.name);

    let bytes = 0;
    return new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(filePath);
      req.on('data', (chunk) => { bytes += chunk.length; });
      req.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => {
        fileRec.savedPath = filePath;
        fileRec.savedName = fileName;
        fileRec.size = bytes;
        fileRec.status = 'ready';
        const media = this.store.registerMedia({
          filePath,
          fileName: fileRec.name,
          relativePath: fileRec.relativePath,
          mime: fileRec.mime,
          size: bytes
        });
        fileRec.mediaId = media.id;
        transfer.totalSize = transfer.files.reduce((sum, f) => sum + f.size, 0);
        transfer.updatedAt = Date.now();
        resolve({ ok: true, mediaId: media.id, size: bytes });
      });
      req.pipe(ws);
    });
  }

  finalizeOutboundAndNotify(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.direction !== 'outbound') return null;

    for (const f of transfer.files) {
      if (f.savedPath && !f.mediaId && fs.existsSync(f.savedPath)) {
        const stat = fs.statSync(f.savedPath);
        f.size = stat.size;
        f.status = 'ready';
        const media = this.store.registerMedia({
          filePath: f.savedPath,
          fileName: f.name,
          relativePath: f.relativePath,
          mime: f.mime,
          size: stat.size
        });
        f.mediaId = media.id;
      }
    }

    transfer.totalSize = transfer.files.reduce((sum, f) => sum + f.size, 0);
    transfer.status = 'waiting_peer';
    transfer.updatedAt = Date.now();

    this._recordTransferMessage(transfer);
    const serialized = this.serialize(transfer);
    this.emit('update', serialized);
    this.emit('outbound-ready', serialized);
    return serialized;
  }

  updateOutboundProgress(transferId, { status, transferredBytes, speedBps, fileIndex, fileStatus, error }) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;

    if (typeof transferredBytes === 'number') {
      transfer.transferredBytes = Math.min(transfer.totalSize, Math.max(0, transferredBytes));
    }
    if (typeof speedBps === 'number') {
      transfer.speedBps = speedBps;
      const rem = Math.max(0, transfer.totalSize - transfer.transferredBytes);
      transfer.etaSeconds = speedBps > 0 ? Math.ceil(rem / speedBps) : 0;
    }
    if (typeof fileIndex === 'number' && transfer.files[fileIndex] && fileStatus) {
      transfer.files[fileIndex].status = fileStatus;
    }
    if (status) {
      transfer.status = status;
      if (status === 'completed') {
        transfer.transferredBytes = transfer.totalSize;
        transfer.etaSeconds = 0;
        transfer.files.forEach((f) => { f.status = 'completed'; });
      }
    }
    if (error) transfer.error = error;
    transfer.updatedAt = Date.now();
    this.emit('update', this.serialize(transfer));
  }

  cancelTransfer(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return null;
    transfer.status = 'cancelled';
    transfer.error = '传输已取消';
    transfer.speedBps = 0;
    transfer.updatedAt = Date.now();

    const active = this.activeStreams.get(transferId);
    if (active) {
      try { active.req.destroy(); } catch {}
      try { active.ws.destroy(); } catch {}
      try { if (fs.existsSync(active.tempPath)) fs.unlinkSync(active.tempPath); } catch {}
      this.activeStreams.delete(transferId);
    }

    // Clean up any partial files for cancelled transfer
    transfer.files.forEach((_, idx) => {
      const partPath = this._getPartialPath(transferId, idx);
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
    });

    const serialized = this.serialize(transfer);
    this.emit('update', serialized);
    return serialized;
  }
}

module.exports = { TransferManager };
