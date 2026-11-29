(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function detectDeviceName() {
    const saved = localStorage.getItem('landrop-mobile-name');
    if (saved) return saved;
    const ua = navigator.userAgent || '';
    if (/HarmonyOS|OpenHarmony/i.test(ua)) return 'HarmonyOS 手机';
    if (/HUAWEI/i.test(ua)) return '华为手机';
    if (/HONOR/i.test(ua)) return '荣耀手机';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return '手机设备';
    return '鸿蒙/移动设备';
  }

  function getOrCreateDeviceId() {
    let id = localStorage.getItem('landrop-mobile-id');
    if (!id) {
      id = 'hmw-' + Math.random().toString(16).slice(2, 10);
      localStorage.setItem('landrop-mobile-id', id);
    }
    return id;
  }

  const state = {
    deviceId: getOrCreateDeviceId(),
    deviceName: detectDeviceName(),
    token: localStorage.getItem('landrop-token-v2') || '',
    serverInfo: null,
    messages: [],
    ws: null,
    incomingTransfer: null
  };

  $('mDeviceName').textContent = state.deviceName;

  if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 2500);
  }

  function authHeaders(extra = {}) {
    return Object.assign(state.token ? { 'X-LanDrop-Token': state.token } : {}, extra);
  }

  function withToken(url) {
    if (!state.token) return url;
    return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
  }

  // ===== Auto-Reconnect & Pairing Flow =====
  async function boot() {
    try {
      const res = await fetch('/api/info');
      state.serverInfo = await res.json();
      $('mPcName').textContent = state.serverInfo.deviceName || 'Windows 电脑';

      const params = new URLSearchParams(location.search);
      const urlPin = params.get('pin');

      // 1. Try remembered token first for instant zero-PIN reconnect!
      if (state.token) {
        const reOk = await doPair('', true, state.token);
        if (reOk) return;
        localStorage.removeItem('landrop-token-v2');
        state.token = '';
      }

      if (!state.serverInfo.requirePin) {
        await doPair('', true);
      } else if (urlPin) {
        const ok = await doPair(urlPin, true);
        if (!ok) showPinGate('二维码中的配对码已过期，请输入电脑端最新的 4 位 PIN 码');
      } else {
        showPinGate();
      }
    } catch {
      $('mPcName').textContent = '无法连接到电脑服务';
    }
  }

  function showPinGate(hint) {
    $('pinGate').style.display = 'flex';
    $('mobileMain').style.display = 'none';
    if (hint) $('pinGateHint').textContent = hint;
  }

  async function doPair(pin, silent = false, existingToken = '') {
    $('pinError').textContent = '';
    const res = await fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin,
        token: existingToken,
        deviceId: state.deviceId,
        deviceName: state.deviceName,
        platform: 'harmonyos',
        remember: true
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      if (!silent) $('pinError').textContent = data.message || 'PIN 码错误';
      return false;
    }
    state.token = data.token;
    localStorage.setItem('landrop-token-v2', data.token);
    enterMain();
    return true;
  }

  function enterMain() {
    $('pinGate').style.display = 'none';
    $('mobileMain').style.display = 'flex';
    connectWs();
  }

  $('pairSubmitBtn').addEventListener('click', () => doPair($('pinInput').value.trim()));
  $('pinInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPair($('pinInput').value.trim());
  });

  // ===== WebSocket =====
  function connectWs() {
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams({
      role: 'peer',
      token: state.token,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      platform: 'harmonyos'
    });
    const ws = new WebSocket(`${proto}//${location.host}/ws?${qs.toString()}`);
    state.ws = ws;

    ws.onopen = () => $('mConnDot').classList.remove('offline');
    ws.onclose = (ev) => {
      $('mConnDot').classList.add('offline');
      if (ev.code === 4403) {
        localStorage.removeItem('landrop-token-v2');
        state.token = '';
        showPinGate('设备授权已失效，请重新输入电脑端 PIN 码');
      } else {
        setTimeout(connectWs, 2500);
      }
    };

    ws.onmessage = (ev) => {
      let parsed;
      try { parsed = JSON.parse(ev.data); } catch { return; }
      const { event, data } = parsed;

      if (event === 'init') {
        state.messages = data.messages || [];
        renderFeed();
      } else if (event === 'message:new') {
        state.messages.unshift(data);
        renderFeed();
      } else if (event === 'messages:clear') {
        state.messages = [];
        renderFeed();
      } else if (event === 'transfer:incoming') {
        showIncomingModal(data);
      }
    };
  }

  function sendWs(event, data) {
    if (state.ws && state.ws.readyState === 1) {
      state.ws.send(JSON.stringify({ event, data }));
    }
  }

  // ===== Rename Device =====
  $('mEditNameBtn').addEventListener('click', () => {
    const next = prompt('设置本机在电脑端显示的名称：', state.deviceName);
    if (next && next.trim()) {
      state.deviceName = next.trim().slice(0, 32);
      localStorage.setItem('landrop-mobile-name', state.deviceName);
      $('mDeviceName').textContent = state.deviceName;
      sendWs('peer:rename', { deviceName: state.deviceName });
      toast('已更新设备名称');
    }
  });

  // ===== Send Text =====
  $('mFocusTextBtn').addEventListener('click', () => $('mTextInput').focus());

  $('mPasteBtn').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) $('mTextInput').value = txt;
    } catch {
      toast('请在输入框长按粘贴');
    }
  });

  $('mSendTextBtn').addEventListener('click', async () => {
    const content = $('mTextInput').value.trim();
    if (!content) return;
    const res = await fetch('/api/messages/text', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        content,
        senderId: state.deviceId,
        senderName: state.deviceName,
        platform: 'harmonyos'
      })
    });
    if (res.ok) {
      $('mTextInput').value = '';
      toast('文字已发送到电脑');
    } else {
      toast('发送失败');
    }
  });

  // ===== Send Photos =====
  $('mPickPhotoBtn').addEventListener('click', () => $('mPhotoInput').click());
  $('mPhotoInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      showTransferProgress(`正在发送图片 (${i + 1}/${files.length})`, f.name, 0, f.size, 0);
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const t0 = Date.now();
        xhr.open('POST', '/api/messages/image');
        if (state.token) xhr.setRequestHeader('X-LanDrop-Token', state.token);
        xhr.setRequestHeader('Content-Type', f.type || 'image/jpeg');
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(f.name || `photo_${Date.now()}.jpg`));
        xhr.setRequestHeader('X-Mime-Type', f.type || 'image/jpeg');
        xhr.setRequestHeader('X-Sender-Id', state.deviceId);
        xhr.setRequestHeader('X-Sender-Name', encodeURIComponent(state.deviceName));
        xhr.setRequestHeader('X-Platform', 'harmonyos');
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            const elapsed = Math.max(0.1, (Date.now() - t0) / 1000);
            showTransferProgress(`正在发送图片 (${i + 1}/${files.length})`, f.name, ev.loaded, ev.total, ev.loaded / elapsed);
          }
        };
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('失败')));
        xhr.onerror = () => reject(new Error('网络错误'));
        xhr.send(f);
      });
    }
    hideTransferProgress();
    toast(`已发送 ${files.length} 张图片到电脑`);
  });

  // ===== Upload single file with automatic Resume support =====
  async function uploadSingleFileResumable(transferId, uploadToken, fileIndex, file, completedPrev, totalSize, startAll, totalCount) {
    let attempts = 0;
    while (attempts < 4) {
      attempts += 1;
      let offset = 0;
      if (attempts > 1) {
        try {
          const offRes = await fetch(`/api/transfer/${transferId}/file/${fileIndex}/offset`, { headers: authHeaders() });
          const offData = await offRes.json();
          offset = Math.min(file.size, Number(offData.offset) || 0);
          toast(`正在从 ${formatBytes(offset)} 处自动断点续传…`);
        } catch {
          offset = 0;
        }
      }

      const slice = offset > 0 ? file.slice(offset) : file;
      try {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `/api/transfer/${transferId}/file/${fileIndex}`);
          if (state.token) xhr.setRequestHeader('X-LanDrop-Token', state.token);
          xhr.setRequestHeader('X-Upload-Token', uploadToken);
          xhr.setRequestHeader('X-Upload-Offset', String(offset));
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          xhr.upload.onprogress = (ev) => {
            const sent = completedPrev + offset + ev.loaded;
            const elapsed = Math.max(0.1, (Date.now() - startAll) / 1000);
            showTransferProgress(
              `${offset > 0 ? '断点续传中' : '高速发送中'} (${fileIndex + 1}/${totalCount})`,
              file.webkitRelativePath || file.name,
              sent,
              totalSize,
              sent / elapsed
            );
          };
          xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`HTTP ${xhr.status}`)));
          xhr.onerror = () => reject(new Error('网络中断'));
          xhr.send(slice);
        });
        return;
      } catch (err) {
        if (attempts >= 4) throw err;
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }

  async function uploadFileBatch(files) {
    if (!files.length) return;
    try {
      const totalSize = files.reduce((s, f) => s + f.size, 0);
      showTransferProgress('正在请求电脑确认接收…', `${files.length} 个文件`, 0, totalSize, 0);

      const reqRes = await fetch('/api/transfer/request', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          senderId: state.deviceId,
          senderName: state.deviceName,
          platform: 'harmonyos',
          files: files.map((f) => ({
            name: f.name,
            size: f.size,
            mime: f.type,
            relativePath: f.webkitRelativePath || ''
          }))
        })
      });
      const reqData = await reqRes.json();
      if (!reqRes.ok) throw new Error(reqData.error || '发起传输失败');

      let status = reqData.status;
      while (status === 'pending') {
        await new Promise((r) => setTimeout(r, 600));
        const stRes = await fetch(`/api/transfer/${reqData.transferId}/status`, { headers: authHeaders() });
        const stData = await stRes.json();
        status = stData.status;
        if (status === 'rejected') throw new Error('电脑端拒绝了此次传输');
        if (status === 'cancelled') throw new Error('传输已取消');
      }

      let completedPrev = 0;
      const startAll = Date.now();
      for (let i = 0; i < files.length; i++) {
        await uploadSingleFileResumable(reqData.transferId, reqData.uploadToken, i, files[i], completedPrev, totalSize, startAll, files.length);
        completedPrev += files[i].size;
      }

      showTransferProgress('传输完成', `${files.length} 个文件已保存到电脑`, totalSize, totalSize, 0, true);
      toast('文件传输完成');
      setTimeout(hideTransferProgress, 3000);
    } catch (err) {
      hideTransferProgress();
      toast(err.message);
    }
  }

  $('mPickFileBtn').addEventListener('click', () => $('mFileInput').click());
  $('mPickFolderBtn').addEventListener('click', () => $('mFolderInput').click());

  $('mFileInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    uploadFileBatch(files);
  });

  $('mFolderInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    uploadFileBatch(files);
  });

  function showTransferProgress(title, sub, loaded, total, speedBps, done = false) {
    const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 1000) / 10) : (done ? 100 : 0);
    const box = $('mTransferBox');
    box.style.display = 'flex';
    box.innerHTML = `
      <div class="transfer-card">
        <div class="transfer-head">
          <div class="transfer-title">${escapeHtml(title)}</div>
          <div class="transfer-stats">
            ${speedBps > 0 ? `<strong>${formatBytes(speedBps)}/s</strong>` : ''}
            <span>${pct}%</span>
          </div>
        </div>
        <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(sub)} · ${formatBytes(loaded)} / ${formatBytes(total)}</div>
        <div class="progress-track">
          <div class="progress-fill ${done ? 'done' : ''}" style="width:${pct}%"></div>
        </div>
      </div>
    `;
  }

  function hideTransferProgress() {
    $('mTransferBox').style.display = 'none';
    $('mTransferBox').innerHTML = '';
  }

  // ===== Streaming Media Lightbox =====
  function openMediaPreview(url, name, kind) {
    const body = $('mLightboxBody');
    if (kind === 'video') {
      body.innerHTML = `<video src="${escapeHtml(url)}" controls playsinline autoplay style="max-width:92vw;max-height:74vh;border-radius:14px;background:#000;"></video>`;
    } else if (kind === 'audio') {
      body.innerHTML = `<div class="modal-box" style="min-width:290px;align-items:center;"><div style="font-weight:700;">🎵 ${escapeHtml(name)}</div><audio src="${escapeHtml(url)}" controls autoplay style="width:100%;"></audio></div>`;
    } else if (kind === 'pdf') {
      body.innerHTML = `<iframe src="${escapeHtml(url)}" style="width:90vw;height:76vh;border:none;border-radius:14px;background:#fff;"></iframe>`;
    } else {
      body.innerHTML = `<img class="lightbox-img" src="${escapeHtml(url)}" alt="${escapeHtml(name)}" />`;
    }
    $('mLightboxSave').href = url + (url.includes('?') ? '&' : '?') + 'download=1';
    $('mLightboxSave').download = name || 'file';
    $('mLightbox').classList.add('show');
  }

  function closeMediaPreview() {
    $('mLightbox').classList.remove('show');
    $('mLightboxBody').innerHTML = '';
  }

  $('mLightboxClose').addEventListener('click', closeMediaPreview);
  $('mLightbox').addEventListener('click', (e) => {
    if (e.target === $('mLightbox')) closeMediaPreview();
  });

  // ===== Incoming Files from PC =====
  function showIncomingModal(transfer) {
    state.incomingTransfer = transfer;
    $('mIncSender').textContent = transfer.senderName || 'Windows 电脑';
    $('mIncSize').textContent = formatBytes(transfer.totalSize);
    $('mIncFiles').innerHTML = (transfer.files || []).map((f) => `
      <div class="msg-file-row" style="padding:8px 10px;">
        <span style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(f.relativePath || f.name)}</span>
        <span style="font-size:12px;color:var(--text-muted);flex-shrink:0;">${formatBytes(f.size)}</span>
      </div>
    `).join('');
    $('mIncomingModal').classList.add('show');
  }

  $('mIncRejectBtn').addEventListener('click', () => {
    if (state.incomingTransfer) {
      sendWs('transfer:client-decision', { transferId: state.incomingTransfer.transferId, action: 'reject' });
      state.incomingTransfer = null;
    }
    $('mIncomingModal').classList.remove('show');
  });

  $('mIncAcceptBtn').addEventListener('click', async () => {
    const t = state.incomingTransfer;
    state.incomingTransfer = null;
    $('mIncomingModal').classList.remove('show');
    if (!t) return;

    sendWs('transfer:client-decision', { transferId: t.transferId, action: 'accept' });
    const files = t.files || [];
    let downloadedPrev = 0;
    const t0 = Date.now();

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const url = withToken(`/api/transfer/${t.transferId}/download/${i}`);
      if (f.size > 80 * 1024 * 1024) {
        const a = document.createElement('a');
        a.href = url;
        a.download = f.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        downloadedPrev += f.size;
        sendWs('transfer:client-progress', {
          transferId: t.transferId,
          status: i === files.length - 1 ? 'completed' : 'transferring',
          transferredBytes: downloadedPrev,
          fileIndex: i,
          fileStatus: 'completed'
        });
        toast(`已唤起浏览器高速下载：${f.name}`);
        continue;
      }

      try {
        const resp = await fetch(url);
        const reader = resp.body.getReader();
        const chunks = [];
        let received = 0;
        let lastReport = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          const now = Date.now();
          if (now - lastReport > 150) {
            lastReport = now;
            const totalLoaded = downloadedPrev + received;
            const speed = totalLoaded / Math.max(0.1, (now - t0) / 1000);
            showTransferProgress(`正在接收 (${i + 1}/${files.length})`, f.name, totalLoaded, t.totalSize, speed);
            sendWs('transfer:client-progress', {
              transferId: t.transferId,
              status: 'transferring',
              transferredBytes: totalLoaded,
              speedBps: Math.round(speed),
              fileIndex: i,
              fileStatus: 'transferring'
            });
          }
        }
        const blob = new Blob(chunks, { type: f.mime || 'application/octet-stream' });
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = f.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 8000);
        downloadedPrev += received;
      } catch {
        toast(`下载失败：${f.name}`);
      }
    }

    sendWs('transfer:client-progress', {
      transferId: t.transferId,
      status: 'completed',
      transferredBytes: t.totalSize
    });
    hideTransferProgress();
    toast('文件接收完成');
  });

  // ===== Render Feed =====
  function renderFeed() {
    $('mFeedCount').textContent = `${state.messages.length} 条`;
    const list = $('mFeedList');
    if (state.messages.length === 0) {
      list.innerHTML = `
        <div class="empty-state" style="padding:30px 16px;">
          <div class="emoji">✨</div>
          <div style="font-weight:600;">已连接！开始互传文件、文件夹、图片或文字</div>
        </div>
      `;
      return;
    }

    list.innerHTML = state.messages.map((m) => {
      const timeStr = new Date(m.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const icon = m.platform === 'windows' ? '💻' : '📱';
      let contentHtml = '';

      if (m.type === 'text') {
        contentHtml = `
          <div class="msg-text-body">${escapeHtml(m.content)}</div>
          <div class="msg-actions">
            <button class="btn btn-secondary btn-sm" data-copy="${escapeHtml(m.id)}">📋 复制文字</button>
          </div>
        `;
      } else if (m.type === 'image') {
        const imgUrl = withToken(m.url);
        contentHtml = `
          <img class="msg-image-thumb" style="max-width:100%;" src="${escapeHtml(imgUrl)}" data-preview="${escapeHtml(imgUrl)}" data-kind="image" data-name="${escapeHtml(m.fileName || 'image.png')}" alt="图片" />
          <div class="msg-actions">
            <a class="btn btn-primary btn-sm" href="${escapeHtml(withToken(m.url + '?download=1'))}" download>⬇️ 保存原图 (${formatBytes(m.size)})</a>
          </div>
        `;
      } else if (m.type === 'file') {
        contentHtml = `<div class="msg-file-list">` + (m.files || []).map((f) => {
          const kind = f.previewKind || (f.isImage ? 'image' : 'none');
          const streamUrl = withToken(f.url);
          const label = kind === 'video' ? '▶️ 播放' : kind === 'audio' ? '🎵 试听' : kind === 'pdf' ? '📄 预览' : '👁️ 预览';
          const disp = f.relativePath && f.relativePath.includes('/') ? f.relativePath : f.name;
          return `
            <div class="msg-file-row">
              <div style="min-width:0;flex:1;">
                <div class="msg-file-name">${escapeHtml(disp)}</div>
                <div class="msg-file-size">${formatBytes(f.size)}</div>
              </div>
              <div class="msg-actions">
                ${kind !== 'none' ? `<button class="btn btn-secondary btn-sm" data-preview="${escapeHtml(streamUrl)}" data-kind="${escapeHtml(kind)}" data-name="${escapeHtml(f.name)}">${label}</button>` : ''}
                <a class="btn btn-primary btn-sm" href="${escapeHtml(withToken(f.url + '?download=1'))}" download>下载</a>
              </div>
            </div>
          `;
        }).join('') + `</div>`;
      }

      return `
        <article class="msg-card">
          <div class="msg-header">
            <span class="msg-sender">${icon} ${escapeHtml(m.senderName)}</span>
            <span>${timeStr}</span>
          </div>
          ${contentHtml}
        </article>
      `;
    }).join('');

    list.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const found = state.messages.find((x) => x.id === btn.dataset.copy);
        if (!found) return;
        try {
          await navigator.clipboard.writeText(found.content);
          toast('已复制到剪贴板');
        } catch {
          toast('请长按文本复制');
        }
      });
    });

    list.querySelectorAll('[data-preview]').forEach((el) => {
      el.addEventListener('click', () => {
        openMediaPreview(el.dataset.preview, el.dataset.name, el.dataset.kind || 'image');
      });
    });
  }

  boot();
})();
