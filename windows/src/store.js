'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureDir } = require('./config');

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.apk': 'application/vnd.android.package-archive',
  '.hap': 'application/octet-stream',
  '.exe': 'application/octet-stream'
};

function guessMime(filename, fallback = 'application/octet-stream') {
  const ext = path.extname(filename || '').toLowerCase();
  return MIME_MAP[ext] || fallback;
}

function isImageFile(filename, mime = '') {
  if (mime && mime.startsWith('image/')) return true;
  const ext = path.extname(filename || '').toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(ext);
}

function getPreviewKind(filename, mime = '') {
  const m = (mime || guessMime(filename)).toLowerCase();
  if (isImageFile(filename, m)) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  return 'none';
}

function sanitizeFilename(rawName) {
  let name = String(rawName || 'file').trim();
  name = path.basename(name.replace(/\\/g, '/'));
  name = name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
  if (!name || name === '.' || name === '..') {
    name = `file_${Date.now()}`;
  }
  if (name.length > 200) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, 180) + ext;
  }
  return name;
}

/**
 * Sanitize a relative folder path (e.g. "Photos/2026/a.jpg") against traversal.
 * Returns normalized POSIX-style relative directory segments (excluding filename) or "".
 */
function sanitizeRelativeDir(rawRelPath) {
  if (!rawRelPath) return '';
  const normalized = String(rawRelPath).replace(/\\/g, '/').trim();
  const parts = normalized.split('/').filter((seg) => seg && seg !== '.' && seg !== '..');
  if (parts.length <= 1) return '';
  // Remove filename at end, sanitize each folder segment
  const dirSegments = parts.slice(0, -1).map((seg) =>
    seg.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 80)
  ).filter(Boolean);
  return dirSegments.join(path.sep);
}

function getUniqueFilePath(baseDir, rawName, relativePath = '') {
  const relDir = sanitizeRelativeDir(relativePath);
  const targetDir = relDir ? path.join(baseDir, relDir) : baseDir;
  ensureDir(targetDir);

  const safeName = sanitizeFilename(rawName);
  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext);

  let candidate = path.join(targetDir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(targetDir, `${base} (${counter})${ext}`);
    counter += 1;
  }
  return {
    filePath: candidate,
    fileName: path.basename(candidate),
    relativePath: relDir ? path.join(relDir, path.basename(candidate)).replace(/\\/g, '/') : path.basename(candidate)
  };
}

/**
 * Recursively expand local paths (files or folders) for zero-copy outbound sharing.
 */
function expandLocalPaths(entries) {
  const result = [];
  const walk = (absPath, relPrefix) => {
    if (!fs.existsSync(absPath)) return;
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      const folderName = path.basename(absPath);
      const nextPrefix = relPrefix ? `${relPrefix}/${folderName}` : folderName;
      for (const child of fs.readdirSync(absPath)) {
        walk(path.join(absPath, child), nextPrefix);
      }
    } else if (stat.isFile()) {
      const name = path.basename(absPath);
      const relativePath = relPrefix ? `${relPrefix}/${name}` : '';
      result.push({
        name,
        size: stat.size,
        mime: guessMime(name),
        localPath: absPath,
        relativePath
      });
    }
  };

  for (const item of entries || []) {
    if (typeof item === 'string') {
      walk(item, '');
    } else if (item && item.localPath) {
      if (fs.existsSync(item.localPath) && fs.statSync(item.localPath).isDirectory()) {
        walk(item.localPath, '');
      } else if (fs.existsSync(item.localPath)) {
        const stat = fs.statSync(item.localPath);
        const name = item.name || path.basename(item.localPath);
        result.push({
          name,
          size: stat.size,
          mime: item.mime || guessMime(name),
          localPath: item.localPath,
          relativePath: item.relativePath || ''
        });
      }
    }
  }
  return result;
}

class DataStore {
  constructor(config) {
    this.config = config;
    this.messages = [];
    this.mediaMap = new Map();
    this.pickups = new Map(); // 4-digit code -> { code, createdAt, files: [{ name, size, mime, mediaId, url }] }
    this.maxMessages = 200;
  }

  getImagesDir() {
    const dir = path.join(this.config.saveDir, 'Images');
    ensureDir(dir);
    return dir;
  }

  getOutboundDir() {
    const dir = path.join(this.config.saveDir, '.outbound');
    ensureDir(dir);
    return dir;
  }

  getPartialDir() {
    const dir = path.join(this.config.saveDir, '.partial');
    ensureDir(dir);
    return dir;
  }

  registerMedia({ filePath, fileName, mime, size, relativePath = '' }) {
    const id = 'm-' + crypto.randomBytes(6).toString('hex');
    const resolvedMime = mime || guessMime(fileName);
    const record = {
      id,
      filePath,
      fileName,
      relativePath,
      mime: resolvedMime,
      previewKind: getPreviewKind(fileName, resolvedMime),
      size: Number(size) || 0,
      createdAt: Date.now()
    };
    this.mediaMap.set(id, record);
    return record;
  }

  getMedia(id) {
    return this.mediaMap.get(id) || null;
  }

  createPickup(files) {
    let code = String(crypto.randomInt(1000, 10000));
    let tries = 0;
    while (this.pickups.has(code) && tries < 20) {
      code = String(crypto.randomInt(1000, 10000));
      tries += 1;
    }
    const totalSize = files.reduce((s, f) => s + (f.size || 0), 0);
    const entry = {
      code,
      createdAt: Date.now(),
      totalSize,
      files: files.map((f, idx) => ({
        index: idx,
        name: f.name,
        relativePath: f.relativePath || '',
        size: f.size,
        mime: f.mime,
        previewKind: getPreviewKind(f.name, f.mime),
        mediaId: f.mediaId,
        downloadUrl: `/api/pickup/${code}/download/${idx}`
      }))
    };
    this.pickups.set(code, entry);
    return entry;
  }

  getPickup(code) {
    return this.pickups.get(String(code || '').trim()) || null;
  }

  listPickups() {
    return Array.from(this.pickups.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  deletePickup(code) {
    return this.pickups.delete(String(code || '').trim());
  }

  addMessage(msg) {
    const fullMsg = {
      id: msg.id || ('msg-' + crypto.randomBytes(6).toString('hex')),
      type: msg.type,
      senderId: msg.senderId || 'unknown',
      senderName: msg.senderName || '未知设备',
      platform: msg.platform || 'unknown',
      direction: msg.direction || 'inbound',
      ts: msg.ts || Date.now(),
      ...msg
    };
    this.messages.unshift(fullMsg);
    if (this.messages.length > this.maxMessages) {
      this.messages.length = this.maxMessages;
    }
    return fullMsg;
  }

  getMessages() {
    return this.messages;
  }

  clearMessages() {
    this.messages = [];
  }
}

module.exports = {
  DataStore,
  guessMime,
  isImageFile,
  getPreviewKind,
  sanitizeFilename,
  sanitizeRelativeDir,
  getUniqueFilePath,
  expandLocalPaths
};
