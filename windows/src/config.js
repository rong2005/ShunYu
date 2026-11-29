'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CONFIG_DIR = process.env.LANDROP_CONFIG_DIR || path.join(os.homedir(), '.landrop');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const DEFAULT_SAVE_DIR = path.join(os.homedir(), 'Downloads', 'LanDrop');

function generatePin() {
  return String(crypto.randomInt(1000, 10000));
}

function generateDeviceId() {
  return 'win-' + crypto.randomBytes(6).toString('hex');
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function loadConfig() {
  ensureDir(CONFIG_DIR);
  let saved = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch {
      saved = {};
    }
  }

  const config = {
    deviceId: saved.deviceId || generateDeviceId(),
    deviceName: saved.deviceName || os.hostname() || 'Windows-PC',
    port: Number(process.env.LANDROP_PORT || saved.port || 45889),
    discoveryPort: Number(process.env.LANDROP_DISCOVERY_PORT || saved.discoveryPort || 45888),
    saveDir: saved.saveDir || DEFAULT_SAVE_DIR,
    requirePin: typeof saved.requirePin === 'boolean' ? saved.requirePin : true,
    requireConfirm: typeof saved.requireConfirm === 'boolean' ? saved.requireConfirm : true,
    pin: saved.pin || generatePin(),
    selectedIp: saved.selectedIp || '',
    autoSaveImages: typeof saved.autoSaveImages === 'boolean' ? saved.autoSaveImages : true,
    autoCopyText: typeof saved.autoCopyText === 'boolean' ? saved.autoCopyText : true,
    hotkeySendClipboard: saved.hotkeySendClipboard || 'CommandOrControl+Alt+S',
    contextMenuEnabled: Boolean(saved.contextMenuEnabled),
    rememberedPeers: Array.isArray(saved.rememberedPeers) ? saved.rememberedPeers : [],
    theme: saved.theme || 'auto'
  };

  ensureDir(config.saveDir);
  saveConfig(config);
  return config;
}

function saveConfig(config) {
  ensureDir(CONFIG_DIR);
  const toPersist = {
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    port: config.port,
    discoveryPort: config.discoveryPort,
    saveDir: config.saveDir,
    requirePin: config.requirePin,
    requireConfirm: config.requireConfirm,
    pin: config.pin,
    selectedIp: config.selectedIp,
    autoSaveImages: config.autoSaveImages,
    autoCopyText: config.autoCopyText,
    hotkeySendClipboard: config.hotkeySendClipboard,
    contextMenuEnabled: config.contextMenuEnabled,
    rememberedPeers: Array.isArray(config.rememberedPeers) ? config.rememberedPeers.slice(0, 30) : [],
    theme: config.theme
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(toPersist, null, 2), 'utf8');
}

module.exports = {
  CONFIG_DIR,
  DEFAULT_SAVE_DIR,
  ensureDir,
  generatePin,
  loadConfig,
  saveConfig
};
