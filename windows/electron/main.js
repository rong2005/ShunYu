'use strict';

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  shell,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain
} = require('electron');
const { startServer } = require('../src/server');
const { saveConfig } = require('../src/config');

let mainWindow = null;
let tray = null;
let serverHandle = null;
let isQuitting = false;
let hasShownTrayHint = false;

function getIconPath(name) {
  return path.join(__dirname, '..', 'build', name);
}

function getAppIcon() {
  const icon = nativeImage.createFromPath(getIconPath('icon.png'));
  if (!icon.isEmpty()) return icon;
  return nativeImage.createEmpty();
}

function getTrayIcon() {
  const icon = nativeImage.createFromPath(getIconPath('tray.png'));
  if (!icon.isEmpty()) return icon.resize({ width: 16, height: 16 });
  return getAppIcon().resize({ width: 16, height: 16 });
}

function notifyBalloon(title, content) {
  if (tray) {
    try {
      tray.displayBalloon({ title, content });
    } catch {}
  }
}

function setupFirewallRule() {
  const exe = process.execPath;
  const psScript = [
    'netsh advfirewall firewall delete rule name="LanDrop HTTP Transfer (TCP 45889)" | Out-Null',
    'netsh advfirewall firewall delete rule name="LanDrop UDP Discovery (UDP 45888)" | Out-Null',
    'netsh advfirewall firewall delete rule name="LanDrop App" | Out-Null',
    'netsh advfirewall firewall add rule name="LanDrop HTTP Transfer (TCP 45889)" dir=in action=allow protocol=TCP localport=45889 profile=any | Out-Null',
    'netsh advfirewall firewall add rule name="LanDrop UDP Discovery (UDP 45888)" dir=in action=allow protocol=UDP localport=45888 profile=any | Out-Null',
    `netsh advfirewall firewall add rule name="LanDrop App" dir=in action=allow program="${exe}" profile=any | Out-Null`
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  execFile(
    'powershell.exe',
    ['-NoProfile', '-Command', `Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'`],
    (err) => {
      if (err) {
        dialog.showErrorBox('防火墙放行失败', '请点击 UAC 提示中的「是」，或右键管理员运行 setup-firewall.bat。');
      } else {
        notifyBalloon('LanDrop 防火墙已放行', '已允许所有网络（专用/公用）访问 45888/45889 端口');
      }
    }
  );
}

function runReg(args) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true }, (err) => resolve(!err));
  });
}

async function setExplorerContextMenu(enable) {
  if (process.platform !== 'win32') return false;
  const exePath = process.execPath;
  const keys = [
    'HKCU\\Software\\Classes\\*\\shell\\LanDropSend',
    'HKCU\\Software\\Classes\\Directory\\shell\\LanDropSend'
  ];

  if (enable) {
    const commandVal = app.isPackaged
      ? `"${exePath}" --send "%1"`
      : `"${exePath}" "${path.join(__dirname, '..')}" --send "%1"`;
    for (const k of keys) {
      await runReg(['add', k, '/ve', '/d', '用 LanDrop 局传发送', '/f']);
      await runReg(['add', k, '/v', 'Icon', '/d', exePath, '/f']);
      await runReg(['add', `${k}\\command`, '/ve', '/d', commandVal, '/f']);
    }
    return true;
  } else {
    for (const k of keys) {
      await runReg(['delete', k, '/f']);
    }
    return false;
  }
}

function extractSendPathsFromArgv(argv) {
  const paths = [];
  for (let i = 0; i < (argv || []).length; i++) {
    if (argv[i] === '--send' && argv[i + 1]) {
      const p = argv[i + 1];
      if (fs.existsSync(p)) paths.push(p);
      i += 1;
    }
  }
  return paths;
}

function handleExternalSendPaths(paths) {
  if (!serverHandle || !paths || paths.length === 0) return;
  const ready = serverHandle.actions.sendLocalPathsZeroCopy(paths);
  if (ready) {
    notifyBalloon(
      'LanDrop 零拷贝快传',
      `已极速推送 ${ready.files.length} 个文件，手机端确认后即可下载`
    );
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  }
}

function sendClipboardViaHotkey() {
  if (!serverHandle) return;
  const img = clipboard.readImage();
  if (img && !img.isEmpty()) {
    const png = img.toPNG();
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
    serverHandle.actions.sendLocalImageBuffer(png, `快捷截图_${stamp}.png`);
    notifyBalloon('LanDrop 快捷键快传', '已发送剪贴板截图至鸿蒙设备');
    return;
  }
  const text = clipboard.readText();
  if (text && text.trim()) {
    serverHandle.actions.sendLocalText(text);
    const preview = text.trim().slice(0, 40) + (text.trim().length > 40 ? '…' : '');
    notifyBalloon('LanDrop 快捷键快传', `已发送剪贴板文字：${preview}`);
    return;
  }
  notifyBalloon('LanDrop 局传', '当前剪贴板为空，没有可发送的文字或截图');
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  const accel = serverHandle?.config?.hotkeySendClipboard || 'CommandOrControl+Alt+S';
  try {
    globalShortcut.register(accel, () => sendClipboardViaHotkey());
  } catch (err) {
    console.warn('[Hotkey] Failed to register', accel, err.message);
  }
}

function refreshTrayMenu() {
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function buildTrayMenu() {
  const loginSettings = app.getLoginItemSettings();
  const cfg = serverHandle?.config || {};
  return Menu.buildFromTemplate([
    {
      label: '打开 LanDrop 主界面',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: '⚡ 立即发送剪贴板 (Ctrl+Alt+S)',
      click: () => sendClipboardViaHotkey()
    },
    {
      label: '打开文件保存目录',
      click: () => {
        if (serverHandle) shell.openPath(serverHandle.config.saveDir);
      }
    },
    {
      label: '复制手机扫码链接',
      click: () => {
        if (serverHandle) {
          clipboard.writeText(serverHandle.lanUrl);
          notifyBalloon('LanDrop 局传', `已复制连接地址：${serverHandle.lanUrl}`);
        }
      }
    },
    { type: 'separator' },
    {
      label: '收到手机文字自动复制进剪贴板',
      type: 'checkbox',
      checked: Boolean(cfg.autoCopyText),
      click: (item) => {
        if (serverHandle) {
          serverHandle.config.autoCopyText = item.checked;
          saveConfig(serverHandle.config);
        }
      }
    },
    {
      label: '资源管理器右键「用 LanDrop 发送」',
      type: 'checkbox',
      checked: Boolean(cfg.contextMenuEnabled),
      click: async (item) => {
        const res = await setExplorerContextMenu(item.checked);
        if (serverHandle) {
          serverHandle.config.contextMenuEnabled = res;
          saveConfig(serverHandle.config);
        }
        refreshTrayMenu();
        notifyBalloon('LanDrop 局传', res ? '已添加到 Windows 右键菜单' : '已移除右键菜单');
      }
    },
    {
      label: '放行 Windows 防火墙端口',
      click: () => setupFirewallRule()
    },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: Boolean(loginSettings.openAtLogin),
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked });
      }
    },
    { type: 'separator' },
    {
      label: '退出 LanDrop',
      click: async () => {
        isQuitting = true;
        globalShortcut.unregisterAll();
        if (serverHandle) await serverHandle.stop();
        app.quit();
      }
    }
  ]);
}

function registerIpcHandlers() {
  ipcMain.handle('landrop:pick-files', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要发送的文件（零拷贝极速推送）',
      properties: ['openFile', 'multiSelections']
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('landrop:pick-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要整目录发送的文件夹',
      properties: ['openDirectory']
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('landrop:open-external', async (_ev, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });
}

async function createWindow() {
  registerIpcHandlers();

  try {
    serverHandle = await startServer({
      desktopHooks: {
        readClipboardText: () => clipboard.readText() || '',
        setContextMenu: (enable) => setExplorerContextMenu(enable),
        onInboundText: (msg) => {
          if (msg?.content) {
            clipboard.writeText(msg.content);
            const preview = msg.content.slice(0, 48) + (msg.content.length > 48 ? '…' : '');
            notifyBalloon(`已自动复制来自 ${msg.senderName} 的文字`, preview);
          }
        }
      }
    });
  } catch (err) {
    dialog.showErrorBox(
      'LanDrop 启动失败',
      `无法启动局域网传输服务（端口 45889 可能已被占用）：\n${err.message}`
    );
    app.quit();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 840,
    minHeight: 620,
    title: 'LanDrop 局传 v2.0',
    icon: getAppIcon(),
    backgroundColor: '#f3f6fb',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    const initialPaths = extractSendPathsFromArgv(process.argv);
    if (initialPaths.length > 0) {
      setTimeout(() => handleExternalSendPaths(initialPaths), 400);
    }
  });

  mainWindow.loadURL(serverHandle.localUrl);

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
      if (!hasShownTrayHint && tray) {
        hasShownTrayHint = true;
        notifyBalloon(
          'LanDrop 局传正在后台运行',
          '按 Ctrl+Alt+S 可随时秒发剪贴板，右键托盘图标可退出。'
        );
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  tray = new Tray(getTrayIcon());
  tray.setToolTip(`LanDrop 局传 (${serverHandle.config.deviceName})`);
  refreshTrayMenu();
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  registerHotkeys();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const sendPaths = extractSendPathsFromArgv(argv);
    if (sendPaths.length > 0) {
      handleExternalSendPaths(sendPaths);
      return;
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(createWindow);

  app.on('before-quit', async () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (serverHandle) {
      await serverHandle.stop();
      serverHandle = null;
    }
  });
}
