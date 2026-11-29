(() => {
  'use strict';

  const isElectron = Boolean(window.landropDesktop?.isElectron);
  const hasNativeDesktop = () => isElectron || state.info?.engine === 'native';

  const state = {
    info: null,
    qr: null,
    peers: [],
    messages: [],
    transfers: [],
    pickups: [],
    rememberedPeers: [],
    selectedTargetIds: new Set(['all']),
    filter: 'all',
    ws: null,
    pendingApprovalQueue: [],
    currentApproval: null,
    pastedImageFile: null,
    pendingPeerPinRetry: null
  };

  const $ = (id) => document.getElementById(id);

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return '0 KB/s';
    return formatBytes(bps) + '/s';
  }

  function formatTime(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function extractFirstUrl(text) {
    const m = String(text || '').match(/https?:\/\/[^\s<>"']+/i);
    return m ? m[0] : '';
  }

  function linkify(text) {
    const escaped = escapeHtml(text);
    return escaped.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  }

  function toast(text) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  async function api(url, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (state.info?.localToken) {
      headers['X-LanDrop-Token'] = state.info.localToken;
    }
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  }

  // ===== Theme =====
  function initTheme() {
    const saved = localStorage.getItem('landrop-theme');
    if (saved) {
      document.documentElement.setAttribute('data-theme', saved);
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
  }

  $('themeToggleBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('landrop-theme', next);
  });

  // ===== Load Info & QR =====
  async function loadInfoAndQr() {
    const info = await api('/api/info');
    state.info = info;
    state.rememberedPeers = info.rememberedPeers || [];
    state.pickups = info.pickups || [];

    $('selfNameLabel').textContent = `${info.deviceName} · ${info.ip}:${info.port}`;
    $('pinValue').textContent = info.requirePin ? info.pin : '已关闭';
    $('pickupPortalUrl').textContent = info.pickupUrl || `http://${info.ip}:${info.port}/p`;
    updateSecurityBadge();
    renderPickups();

    const sel = $('ipSelect');
    sel.innerHTML = '';
    const ifaces = info.interfaces || [{ name: 'LAN', ip: info.ip }];
    for (const iface of ifaces) {
      const opt = document.createElement('option');
      opt.value = iface.ip;
      opt.textContent = `${iface.ip} (${iface.name}${iface.isVirtual ? ' · 虚拟' : ''})`;
      if (iface.ip === info.ip) opt.selected = true;
      sel.appendChild(opt);
    }

    await refreshQr(info.ip);
  }

  async function refreshQr(ip) {
    const qr = await api(`/api/qr?ip=${encodeURIComponent(ip || state.info?.ip || '')}`);
    state.qr = qr;
    $('qrThumb').src = qr.dataUrl;
    $('qrModalImg').src = qr.dataUrl;
    $('qrModalUrl').textContent = qr.url;
    $('pinValue').textContent = qr.requirePin ? qr.pin : '已关闭';
    if (qr.pickupUrl) $('pickupPortalUrl').textContent = qr.pickupUrl;
  }

  function updateSecurityBadge() {
    if (!state.info) return;
    const parts = [];
    if (state.info.requirePin) parts.push('PIN');
    if (state.info.requireConfirm) parts.push('确认');
    if (state.info.autoCopyText) parts.push('自动剪贴板');
    const badge = $('securityBadge');
    badge.className = parts.length > 0 ? 'pill pill-green' : 'pill pill-gray';
    badge.textContent = parts.length > 0 ? `🔒 ${parts.join(' · ')}` : '🔓 极速免验证模式';
  }

  // ===== WebSocket Realtime =====
  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = state.info?.localToken || '';
    const ws = new WebSocket(`${proto}//${location.host}/ws?role=desktop&token=${encodeURIComponent(token)}`);
    state.ws = ws;

    ws.onopen = () => $('connDot').classList.remove('offline');
    ws.onclose = () => {
      $('connDot').classList.add('offline');
      setTimeout(connectWs, 2000);
    };

    ws.onmessage = (ev) => {
      let parsed;
      try { parsed = JSON.parse(ev.data); } catch { return; }
      const { event, data } = parsed;

      if (event === 'init') {
        state.peers = data.peers || [];
        state.messages = data.messages || [];
        state.transfers = data.transfers || [];
        if (data.pickups) state.pickups = data.pickups;
        renderPeers();
        renderTransfers();
        renderFeed();
        renderPickups();
      } else if (event === 'peers:update') {
        state.peers = data || [];
        renderPeers();
      } else if (event === 'message:new') {
        state.messages.unshift(data);
        renderFeed();
        if (data.direction === 'inbound') {
          if (data.type === 'text' && state.info?.autoCopyText && !isElectron) {
            navigator.clipboard?.writeText(data.content).catch(() => {});
          }
          toast(
            data.type === 'text' && state.info?.autoCopyText
              ? `已收到并自动复制来自 ${data.senderName} 的文字`
              : `收到来自 ${data.senderName} 的${data.type === 'text' ? '文字' : data.type === 'image' ? '图片' : '文件'}`
          );
        }
      } else if (event === 'messages:clear') {
        state.messages = [];
        renderFeed();
      } else if (event === 'transfer:update') {
        upsertTransfer(data);
        renderTransfers();
      } else if (event === 'transfer:request') {
        enqueueApproval(data);
      } else if (event === 'pickups:update') {
        state.pickups = data || [];
        renderPickups();
      } else if (event === 'trusted:update') {
        state.rememberedPeers = data || [];
        renderRememberedDevices();
      } else if (event === 'settings:update') {
        loadInfoAndQr();
      }
    };
  }

  function upsertTransfer(t) {
    const idx = state.transfers.findIndex((x) => x.transferId === t.transferId);
    if (idx >= 0) state.transfers[idx] = t;
    else state.transfers.unshift(t);
    state.transfers = state.transfers.slice(0, 20);
  }

  // ===== Multi-Select Peers =====
  function getTargetPayload() {
    if (state.selectedTargetIds.has('all') || state.selectedTargetIds.size === 0) {
      return { targetDeviceIds: ['all'], targetDeviceId: 'all', targetDeviceName: '全部在线设备' };
    }
    const ids = Array.from(state.selectedTargetIds);
    const names = ids.map((id) => state.peers.find((p) => p.deviceId === id)?.deviceName || id);
    return {
      targetDeviceIds: ids,
      targetDeviceId: ids[0],
      targetDeviceName: names.length > 2 ? `${names.slice(0, 2).join(', ')} 等 ${names.length} 台` : names.join(', ')
    };
  }

  function updateTargetChip() {
    const t = getTargetPayload();
    $('targetChip').textContent = `发送目标：${t.targetDeviceName}`;
  }

  function renderPeers() {
    const list = $('peersList');
    $('peerCount').textContent = String(state.peers.length);

    // Prune offline selected IDs
    if (!state.selectedTargetIds.has('all')) {
      for (const id of Array.from(state.selectedTargetIds)) {
        if (!state.peers.some((p) => p.deviceId === id)) state.selectedTargetIds.delete(id);
      }
      if (state.selectedTargetIds.size === 0) state.selectedTargetIds.add('all');
    }
    updateTargetChip();

    const isAll = state.selectedTargetIds.has('all');
    let html = `
      <div class="peer-item ${isAll ? 'active' : ''}" data-id="all">
        <div class="peer-avatar">📡</div>
        <div class="peer-info">
          <div class="peer-name">全部在线设备（多端群发）</div>
          <div class="peer-sub">${state.peers.length > 0 ? `同时发往 ${state.peers.length} 台设备` : '等待 Windows 或鸿蒙设备上线'}</div>
        </div>
        <input type="checkbox" ${isAll ? 'checked' : ''} style="pointer-events:none;" />
      </div>
    `;

    for (const p of state.peers) {
      const checked = !isAll && state.selectedTargetIds.has(p.deviceId);
      const icon = p.platform === 'harmonyos' ? '📱' : p.platform === 'windows' ? '💻' : '📲';
      const badge = p.connected
        ? '<span class="pill pill-green">已连接</span>'
        : p.platform === 'windows'
          ? '<span class="pill pill-blue">Win 同端</span>'
          : '<span class="pill pill-blue">局域网发现</span>';
      html += `
        <div class="peer-item ${checked ? 'active' : ''}" data-id="${escapeHtml(p.deviceId)}">
          <div class="peer-avatar">${icon}</div>
          <div class="peer-info">
            <div class="peer-name">${escapeHtml(p.deviceName)}</div>
            <div class="peer-sub">
              <span>${escapeHtml(p.ip || '局域网')}</span>
              ${badge}
            </div>
          </div>
          <input type="checkbox" ${checked ? 'checked' : ''} style="pointer-events:none;" />
        </div>
      `;
    }

    list.innerHTML = html;
    list.querySelectorAll('.peer-item').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        if (id === 'all') {
          state.selectedTargetIds = new Set(['all']);
        } else {
          state.selectedTargetIds.delete('all');
          if (state.selectedTargetIds.has(id)) state.selectedTargetIds.delete(id);
          else state.selectedTargetIds.add(id);
          if (state.selectedTargetIds.size === 0) state.selectedTargetIds.add('all');
        }
        renderPeers();
      });
    });
  }

  $('quickPeerFilters')?.querySelectorAll('[data-pick-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const g = btn.dataset.pickGroup;
      if (g === 'all') {
        state.selectedTargetIds = new Set(['all']);
      } else {
        const matched = state.peers.filter((p) => p.platform === g).map((p) => p.deviceId);
        if (matched.length === 0) {
          toast(`当前没有在线的 ${g === 'windows' ? 'Windows 电脑' : '鸿蒙设备'}`);
          return;
        }
        state.selectedTargetIds = new Set(matched);
      }
      renderPeers();
    });
  });

  // Manual Add Peer by IP Modal
  $('addPeerBtn')?.addEventListener('click', () => {
    $('addPeerModal').classList.add('show');
    $('addPeerIp').focus();
  });
  const closeAddPeer = () => $('addPeerModal').classList.remove('show');
  $('closeAddPeerBtn')?.addEventListener('click', closeAddPeer);
  $('cancelAddPeerBtn')?.addEventListener('click', closeAddPeer);
  $('confirmAddPeerBtn')?.addEventListener('click', async () => {
    const ip = $('addPeerIp').value.trim();
    const port = parseInt($('addPeerPort').value, 10) || 45889;
    if (!ip) return;
    const btn = $('confirmAddPeerBtn');
    btn.disabled = true;
    btn.textContent = '探测中…';
    try {
      const res = await api('/api/peers/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip, port })
      });
      state.peers = res.peers || state.peers;
      if (res.peer?.deviceId) {
        state.selectedTargetIds.delete('all');
        state.selectedTargetIds.add(res.peer.deviceId);
      }
      renderPeers();
      closeAddPeer();
      toast(`已添加设备：${res.peer?.deviceName || ip}`);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '探测并添加';
    }
  });

  // Remote Peer PIN Modal (for Windows -> Windows P2P)
  function handlePeerPushResults(results, retryFn) {
    if (!Array.isArray(results) || results.length === 0) return;
    const needPinPeer = results.find((r) => !r.ok && r.needPin);
    if (needPinPeer) {
      state.pendingPeerPinRetry = { peer: needPinPeer, retryFn };
      $('peerPinTargetName').textContent = needPinPeer.deviceName || '目标电脑';
      $('peerPinInput').value = '';
      $('peerPinModal').classList.add('show');
      $('peerPinInput').focus();
      return;
    }
    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    if (okCount > 0 && failCount === 0) {
      toast(`⚡ 已同步推送至 ${okCount} 台局域网设备`);
    } else if (failCount > 0) {
      const firstErr = results.find((r) => !r.ok);
      toast(`推送完成（成功 ${okCount} / 失败 ${failCount}：${firstErr?.error || '未知错误'}）`);
    }
  }

  const closePeerPin = () => {
    $('peerPinModal').classList.remove('show');
    state.pendingPeerPinRetry = null;
  };
  $('closePeerPinBtn')?.addEventListener('click', closePeerPin);
  $('cancelPeerPinBtn')?.addEventListener('click', closePeerPin);
  $('confirmPeerPinBtn')?.addEventListener('click', async () => {
    const ctx = state.pendingPeerPinRetry;
    const pin = $('peerPinInput').value.trim();
    if (!ctx || !pin) return;
    try {
      await api('/api/p2p/pair-peer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: ctx.peer.deviceId, pin })
      });
      const retry = ctx.retryFn;
      closePeerPin();
      toast(`已与 ${ctx.peer.deviceName} 完成配对，正在继续发送…`);
      if (retry) await retry();
    } catch (err) {
      toast('配对失败：' + err.message);
    }
  });

  // ===== Render Active Transfers =====
  function renderTransfers() {
    const panel = $('transfersPanel');
    const visible = state.transfers.filter((t) => {
      if (['completed', 'rejected', 'cancelled'].includes(t.status)) {
        return Date.now() - (t.updatedAt || t.createdAt) < 25000;
      }
      return true;
    });

    if (visible.length === 0) {
      panel.style.display = 'none';
      panel.innerHTML = '';
      return;
    }

    panel.style.display = 'flex';
    panel.innerHTML = visible.map((t) => {
      const statusMap = {
        pending: '等待确认',
        accepted: '已接受，准备传输',
        staging: '正在准备文件…',
        waiting_peer: t.zeroCopy ? '⚡ 零拷贝就绪，等待手机接收' : '已推送，等待手机接收',
        transferring: '高速传输中',
        paused: '已暂停（保留断点）',
        completed: '传输完成',
        rejected: '已拒绝',
        cancelled: '已取消',
        failed: '传输失败'
      };
      const isDone = t.status === 'completed';
      const isErr = ['rejected', 'cancelled', 'failed'].includes(t.status);
      const dirLabel = t.direction === 'inbound'
        ? `📥 来自 ${escapeHtml(t.senderName)}`
        : `📤 发往 ${escapeHtml(t.targetDeviceName || '已连接设备')}`;
      const names = (t.files || []).map((f) => f.relativePath || f.name).slice(0, 2).join(', ') +
        (t.files.length > 2 ? ` 等 ${t.files.length} 个文件` : '');

      const canCancel = ['pending', 'accepted', 'staging', 'waiting_peer', 'transferring', 'paused'].includes(t.status);
      return `
        <div class="transfer-card">
          <div class="transfer-head">
            <div class="transfer-title">
              <span>${dirLabel}</span>
              <span class="pill ${isDone ? 'pill-green' : isErr ? 'pill-gray' : 'pill-blue'}">${statusMap[t.status] || t.status}</span>
            </div>
            <div class="transfer-stats">
              <span>${formatBytes(t.transferredBytes)} / ${formatBytes(t.totalSize)}</span>
              ${t.speedBps > 0 && t.status === 'transferring' ? `<strong>${formatSpeed(t.speedBps)}</strong>` : ''}
              <span>${t.percent}%</span>
              ${canCancel ? `<button class="btn btn-danger btn-sm" data-cancel="${escapeHtml(t.transferId)}">取消</button>` : ''}
            </div>
          </div>
          <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(names)}${t.error ? ` · ${escapeHtml(t.error)}` : ''}</div>
          <div class="progress-track">
            <div class="progress-fill ${isDone ? 'done' : isErr ? 'error' : ''}" style="width:${isDone ? 100 : t.percent}%"></div>
          </div>
        </div>
      `;
    }).join('');

    panel.querySelectorAll('[data-cancel]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/transfer/${btn.dataset.cancel}/cancel`, { method: 'POST' });
          toast('已取消传输');
        } catch (err) {
          toast(err.message);
        }
      });
    });
  }

  // ===== Media Preview Lightbox (Image / Video / Audio / PDF) =====
  function openPreview(url, name, kind) {
    const body = $('lightboxBody');
    if (kind === 'video') {
      body.innerHTML = `<video src="${escapeHtml(url)}" controls autoplay style="max-width:86vw;max-height:76vh;border-radius:14px;background:#000;"></video>`;
    } else if (kind === 'audio') {
      body.innerHTML = `<div class="modal-box" style="min-width:340px;align-items:center;"><div style="font-weight:700;">🎵 ${escapeHtml(name)}</div><audio src="${escapeHtml(url)}" controls autoplay style="width:100%;"></audio></div>`;
    } else if (kind === 'pdf') {
      body.innerHTML = `<iframe src="${escapeHtml(url)}" style="width:82vw;height:78vh;border:none;border-radius:14px;background:#fff;"></iframe>`;
    } else {
      body.innerHTML = `<img class="lightbox-img" src="${escapeHtml(url)}" alt="${escapeHtml(name)}" />`;
    }
    $('lightboxDownload').href = url + (url.includes('?') ? '&' : '?') + 'download=1';
    $('lightboxDownload').download = name || 'file';
    $('lightboxModal').classList.add('show');
  }

  function closeLightbox() {
    $('lightboxModal').classList.remove('show');
    $('lightboxBody').innerHTML = '';
  }

  // ===== Render Shared Feed =====
  function renderFeed() {
    const list = $('feedList');
    const items = state.messages.filter((m) => state.filter === 'all' || m.type === state.filter);

    if (items.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="emoji">🚀</div>
          <div style="font-weight:600;margin-bottom:4px;">暂无${state.filter === 'all' ? '' : '此类'}传输记录</div>
          <div style="font-size:12.5px;">用鸿蒙手机扫码连接，或拖放文件/文件夹、按 Ctrl+V 粘贴截图开始互传</div>
        </div>
      `;
      return;
    }

    list.innerHTML = items.map((m) => {
      const dirBadge = m.direction === 'outbound'
        ? `<span class="pill pill-blue">${m.zeroCopy ? '⚡ 零拷贝发出' : '本机发出'}</span>`
        : '<span class="pill pill-green">已接收</span>';
      const platIcon = m.platform === 'harmonyos' ? '📱' : '💻';

      let bodyHtml = '';
      if (m.type === 'text') {
        const firstUrl = extractFirstUrl(m.content);
        bodyHtml = `
          <div class="msg-text-body">${linkify(m.content)}</div>
          <div class="msg-actions">
            <button class="btn btn-secondary btn-sm" data-copy-id="${escapeHtml(m.id)}">📋 一键复制</button>
            ${firstUrl ? `<button class="btn btn-primary btn-sm" data-open-url="${escapeHtml(firstUrl)}">🌐 浏览器打开</button>` : ''}
          </div>
        `;
      } else if (m.type === 'image') {
        bodyHtml = `
          <div class="msg-image-wrap">
            <img class="msg-image-thumb" src="${escapeHtml(m.url)}" data-preview="${escapeHtml(m.url)}" data-kind="image" data-name="${escapeHtml(m.fileName || 'image.png')}" alt="图片" />
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="font-weight:600;">${escapeHtml(m.fileName || '图片')}</div>
              <div style="font-size:12px;color:var(--text-muted);">${formatBytes(m.size)}</div>
              <div class="msg-actions">
                <a class="btn btn-secondary btn-sm" href="${escapeHtml(m.url)}?download=1" download>⬇️ 下载</a>
                ${m.mediaId ? `<button class="btn btn-secondary btn-sm" data-reveal="${escapeHtml(m.mediaId)}">📁 打开位置</button>` : ''}
                ${m.mediaId ? `<button class="btn btn-secondary btn-sm" data-pickup-ids="${escapeHtml(m.mediaId)}">🎫 生成取件码</button>` : ''}
              </div>
            </div>
          </div>
        `;
      } else if (m.type === 'file') {
        const allMediaIds = (m.files || []).map((f) => f.mediaId).filter(Boolean).join(',');
        const filesHtml = (m.files || []).map((f) => {
          const ext = (f.name.split('.').pop() || 'FILE').slice(0, 4);
          const displayName = f.relativePath && f.relativePath.includes('/') ? f.relativePath : f.name;
          const kind = f.previewKind || (f.isImage ? 'image' : 'none');
          const previewLabel = kind === 'video' ? '▶️ 播放' : kind === 'audio' ? '🎵 试听' : kind === 'pdf' ? '📄 预览' : '👁️ 预览';
          return `
            <div class="msg-file-row">
              <div class="msg-file-meta">
                <div class="file-ext-badge">${escapeHtml(ext)}</div>
                <div style="min-width:0;flex:1;">
                  <div class="msg-file-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
                  <div class="msg-file-size">${formatBytes(f.size)}</div>
                </div>
              </div>
              <div class="msg-actions">
                ${kind !== 'none' ? `<button class="btn btn-secondary btn-sm" data-preview="${escapeHtml(f.url)}" data-kind="${escapeHtml(kind)}" data-name="${escapeHtml(f.name)}">${previewLabel}</button>` : ''}
                ${f.mediaId ? `<button class="btn btn-secondary btn-sm" data-reveal="${escapeHtml(f.mediaId)}">📁 位置</button>` : ''}
                <a class="btn btn-secondary btn-sm" href="${escapeHtml(f.url)}?download=1" download>⬇️ 下载</a>
              </div>
            </div>
          `;
        }).join('');
        bodyHtml = `
          <div class="msg-file-list">${filesHtml}</div>
          ${allMediaIds ? `<div class="msg-actions"><button class="btn btn-secondary btn-sm" data-pickup-ids="${escapeHtml(allMediaIds)}">🎫 为这批文件生成 4 位取件码</button></div>` : ''}
        `;
      }

      return `
        <article class="msg-card">
          <div class="msg-header">
            <div class="msg-sender">
              <span>${platIcon} ${escapeHtml(m.senderName)}</span>
              ${dirBadge}
            </div>
            <span>${formatTime(m.ts)}</span>
          </div>
          ${bodyHtml}
        </article>
      `;
    }).join('');

    list.querySelectorAll('[data-copy-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const found = state.messages.find((x) => x.id === btn.dataset.copyId);
        if (!found) return;
        await navigator.clipboard.writeText(found.content);
        toast('已复制到 Windows 剪贴板');
      });
    });

    list.querySelectorAll('[data-open-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const url = btn.dataset.openUrl;
        if (isElectron && window.landropDesktop.openExternal) {
          window.landropDesktop.openExternal(url);
        } else if (state.info?.engine === 'native') {
          api('/api/local/open-external', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
          }).catch(() => window.open(url, '_blank', 'noopener'));
        } else {
          window.open(url, '_blank', 'noopener');
        }
      });
    });

    list.querySelectorAll('[data-reveal]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api('/api/open-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mediaId: btn.dataset.reveal })
        });
      });
    });

    list.querySelectorAll('[data-preview]').forEach((el) => {
      el.addEventListener('click', () => {
        openPreview(el.dataset.preview, el.dataset.name, el.dataset.kind || 'image');
      });
    });

    list.querySelectorAll('[data-pickup-ids]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mediaIds = btn.dataset.pickupIds.split(',').filter(Boolean);
        try {
          const res = await api('/api/pickup/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mediaIds })
          });
          await navigator.clipboard?.writeText(res.url).catch(() => {});
          toast(`取件码 ${res.pickup.code} 已生成并复制链接！`);
          $('pickupModal').classList.add('show');
        } catch (err) {
          toast('生成取件码失败：' + err.message);
        }
      });
    });
  }

  // ===== Pickup Codes Modal =====
  function renderPickups() {
    $('pickupCount').textContent = String(state.pickups.length);
    const box = $('pickupList');
    if (state.pickups.length === 0) {
      box.innerHTML = '<div style="text-align:center;padding:20px;color:var(--text-muted);font-size:13px;">暂无活跃取件码，点击下方按钮或文件卡片上的「生成取件码」创建</div>';
      return;
    }
    const basePortal = state.qr?.pickupUrl || state.info?.pickupUrl || `${location.origin}/p`;
    box.innerHTML = state.pickups.map((p) => `
      <div class="msg-file-row">
        <div style="display:flex;align-items:center;gap:12px;min-width:0;flex:1;">
          <span class="pin-badge" style="font-size:18px;">${escapeHtml(p.code)}</span>
          <div style="min-width:0;flex:1;">
            <div class="msg-file-name">${escapeHtml(p.files.map((f) => f.name).slice(0, 2).join(', '))}${p.files.length > 2 ? ` 等 ${p.files.length} 个` : ''}</div>
            <div class="msg-file-size">${formatBytes(p.totalSize)} · ${p.files.length} 个文件</div>
          </div>
        </div>
        <div class="msg-actions">
          <button class="btn btn-secondary btn-sm" data-copy-pickup="${escapeHtml(basePortal + '?code=' + p.code)}">复制</button>
          <button class="btn btn-danger btn-sm" data-del-pickup="${escapeHtml(p.code)}">销毁</button>
        </div>
      </div>
    `).join('');

    box.querySelectorAll('[data-copy-pickup]').forEach((b) => {
      b.addEventListener('click', async () => {
        await navigator.clipboard.writeText(b.dataset.copyPickup);
        toast('已复制取件链接');
      });
    });

    box.querySelectorAll('[data-del-pickup]').forEach((b) => {
      b.addEventListener('click', async () => {
        await api(`/api/pickup/${b.dataset.delPickup}`, { method: 'DELETE' });
        toast(`已销毁取件码 ${b.dataset.delPickup}`);
      });
    });
  }

  $('openPickupModalBtn').addEventListener('click', () => {
    renderPickups();
    $('pickupModal').classList.add('show');
  });
  $('closePickupModalBtn').addEventListener('click', () => $('pickupModal').classList.remove('show'));
  $('copyPickupPortalBtn').addEventListener('click', async () => {
    const url = $('pickupPortalUrl').textContent;
    if (url) {
      await navigator.clipboard.writeText(url);
      toast('已复制取件页地址');
    }
  });
  async function pickNativeFiles() {
    if (isElectron && window.landropDesktop.pickFiles) return window.landropDesktop.pickFiles();
    if (state.info?.engine === 'native') {
      const res = await api('/api/local/pick-files', { method: 'POST' });
      return res.paths || [];
    }
    return null;
  }

  async function pickNativeFolder() {
    if (isElectron && window.landropDesktop.pickFolder) return window.landropDesktop.pickFolder();
    if (state.info?.engine === 'native') {
      const res = await api('/api/local/pick-folder', { method: 'POST' });
      return res.paths || [];
    }
    return null;
  }

  $('newPickupFileBtn').addEventListener('click', async () => {
    const paths = await pickNativeFiles();
    if (paths === null) {
      toast('请先上传文件，再点击文件卡片上的「生成取件码」');
      return;
    }
    if (paths.length === 0) return;
    const res = await api('/api/pickup/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths })
    });
    await navigator.clipboard?.writeText(res.url).catch(() => {});
    toast(`零拷贝取件码 ${res.pickup.code} 已生成！`);
  });

  // ===== Remembered Devices List in Settings =====
  function renderRememberedDevices() {
    const box = $('rememberedDevicesList');
    if (!box) return;
    if (state.rememberedPeers.length === 0) {
      box.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:8px;">暂无已记住的设备（手机扫码连接后将自动记录）</div>';
      return;
    }
    box.innerHTML = state.rememberedPeers.map((p) => `
      <div class="msg-file-row" style="padding:8px 10px;">
        <div style="min-width:0;flex:1;">
          <div style="font-weight:600;font-size:13px;">📱 ${escapeHtml(p.deviceName)}</div>
          <div style="font-size:11.5px;color:var(--text-muted);">上次连接：${new Date(p.lastSeen).toLocaleString('zh-CN')}</div>
        </div>
        <button class="btn btn-danger btn-sm" data-revoke-id="${escapeHtml(p.deviceId)}">移除信任</button>
      </div>
    `).join('');

    box.querySelectorAll('[data-revoke-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/trusted-devices/${encodeURIComponent(btn.dataset.revokeId)}`, { method: 'DELETE' });
        toast('已移除该设备免密授权');
      });
    });
  }

  // ===== Inbound Approval Modal =====
  function enqueueApproval(transfer) {
    state.pendingApprovalQueue.push(transfer);
    if (!state.currentApproval) showNextApproval();
  }

  function showNextApproval() {
    if (state.pendingApprovalQueue.length === 0) {
      state.currentApproval = null;
      $('approvalModal').classList.remove('show');
      return;
    }
    const t = state.pendingApprovalQueue.shift();
    state.currentApproval = t;
    $('approvalSender').textContent = t.senderName;
    $('approvalPlatform').textContent = t.platform === 'harmonyos' ? 'HarmonyOS' : t.platform;
    $('approvalTotalSize').textContent = formatBytes(t.totalSize);
    $('approvalFileList').innerHTML = (t.files || []).map((f) => `
      <div class="msg-file-row" style="padding:8px 10px;">
        <span style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(f.relativePath || f.name)}</span>
        <span style="font-size:12px;color:var(--text-muted);flex-shrink:0;">${formatBytes(f.size)}</span>
      </div>
    `).join('');
    $('approvalModal').classList.add('show');
  }

  async function decideCurrentApproval(action) {
    if (!state.currentApproval) return;
    const tid = state.currentApproval.transferId;
    const trustDevice = $('approvalTrustChk').checked;
    try {
      await api(`/api/transfer/${tid}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, trustDevice })
      });
    } catch (err) {
      toast(err.message);
    }
    showNextApproval();
  }

  $('acceptTransferBtn').addEventListener('click', () => decideCurrentApproval('accept'));
  $('rejectTransferBtn').addEventListener('click', () => decideCurrentApproval('reject'));

  // ===== Sending Text, Images, Zero-Copy Multi-Peer Files & Folders =====
  async function sendText(content) {
    const trimmed = String(content || '').trim();
    if (!trimmed) return;
    const target = getTargetPayload();
    const res = await api('/api/messages/text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: trimmed, targetDeviceIds: target.targetDeviceIds })
    });
    $('textInput').value = '';
    if (res.results?.length) {
      handlePeerPushResults(res.results, () => sendText(trimmed));
    } else {
      toast('文字已发送到局域网共享流');
    }
  }

  async function sendImageFile(file) {
    const target = getTargetPayload();
    const qs = target.targetDeviceIds.length ? `?targets=${encodeURIComponent(target.targetDeviceIds.join(','))}` : '';
    const res = await fetch('/api/messages/image' + qs, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'image/png',
        'X-File-Name': encodeURIComponent(file.name || `screenshot_${Date.now()}.png`),
        'X-Mime-Type': file.type || 'image/png',
        'X-LanDrop-Token': state.info?.localToken || ''
      },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('图片发送失败');
    if (data.results?.length) {
      handlePeerPushResults(data.results, () => sendImageFile(file));
    } else {
      toast(`图片 ${file.name || '截图'} 已发送`);
    }
  }

  async function sendLocalPathsZeroCopy(paths) {
    if (!paths || paths.length === 0) return;
    const target = getTargetPayload();
    try {
      const res = await api('/api/outbound/create-local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetDeviceId: target.targetDeviceId,
          targetDeviceIds: target.targetDeviceIds,
          targetDeviceName: target.targetDeviceName,
          paths
        })
      });
      if (res.results?.length) {
        handlePeerPushResults(res.results, () => sendLocalPathsZeroCopy(paths));
      } else {
        const cnt = res.fileCount || res.files?.length || paths.length;
        toast(`⚡ 零拷贝已就绪：共 ${cnt} 个文件，目标设备即可高速接收`);
      }
    } catch (err) {
      toast('发送失败：' + err.message);
    }
  }

  async function sendFilesBatch(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    if (isElectron && window.landropDesktop.getPathForFile) {
      const localPaths = files.map((f) => window.landropDesktop.getPathForFile(f)).filter(Boolean);
      if (localPaths.length === files.length) {
        return sendLocalPathsZeroCopy(localPaths);
      }
    }

    const target = getTargetPayload();
    try {
      const created = await api('/api/outbound/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetDeviceId: target.targetDeviceId,
          targetDeviceIds: target.targetDeviceIds,
          targetDeviceName: target.targetDeviceName,
          files: files.map((f) => ({
            name: f.name,
            size: f.size,
            mime: f.type,
            relativePath: f.webkitRelativePath || ''
          }))
        })
      });

      for (let i = 0; i < files.length; i++) {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `/api/outbound/${created.transferId}/stage/${i}`);
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          if (state.info?.localToken) {
            xhr.setRequestHeader('X-LanDrop-Token', state.info.localToken);
          }
          xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('文件准备失败')));
          xhr.onerror = () => reject(new Error('网络错误'));
          xhr.send(files[i]);
        });
      }

      const notifyRes = await api(`/api/outbound/${created.transferId}/notify`, { method: 'POST' });
      if (notifyRes.results?.length) {
        handlePeerPushResults(notifyRes.results, () => api(`/api/outbound/${created.transferId}/notify`, { method: 'POST' }));
      } else {
        toast(`已推送 ${files.length} 个文件至 ${target.targetDeviceName}`);
      }
    } catch (err) {
      toast('发送失败：' + err.message);
    }
  }

  // ===== Composer & Clipboard Paste Handlers =====
  $('sendTextBtn').addEventListener('click', () => sendText($('textInput').value));

  $('textInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendText($('textInput').value);
    }
  });

  $('sendClipboardBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/clipboard');
      if (res.text && res.text.trim()) {
        await sendText(res.text);
      } else {
        toast('Windows 剪贴板当前没有文字内容');
      }
    } catch (err) {
      toast('读取剪贴板失败：' + err.message);
    }
  });

  document.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (!blob) continue;
        e.preventDefault();
        const ext = (item.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const file = new File([blob], `截图_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.${ext}`, { type: item.type });
        state.pastedImageFile = file;
        $('pastePreviewImg').src = URL.createObjectURL(file);
        $('pastePreviewName').textContent = file.name;
        $('pastePreviewSize').textContent = formatBytes(file.size) + ' · 点击按钮立即发给鸿蒙设备';
        $('pastePreview').style.display = 'flex';
        toast('已捕获剪贴板图片，点击即可发送');
        return;
      }
    }
  });

  $('sendPastedImgBtn').addEventListener('click', async () => {
    if (!state.pastedImageFile) return;
    const f = state.pastedImageFile;
    state.pastedImageFile = null;
    $('pastePreview').style.display = 'none';
    await sendImageFile(f);
  });

  $('cancelPastedImgBtn').addEventListener('click', () => {
    state.pastedImageFile = null;
    $('pastePreview').style.display = 'none';
  });

  // File, Folder & Image Pickers (Zero-Copy in Native & Electron!)
  $('pickFilesBtn').addEventListener('click', async (e) => {
    e.stopPropagation();
    const paths = await pickNativeFiles();
    if (paths !== null) {
      if (paths.length) sendLocalPathsZeroCopy(paths);
    } else {
      $('fileInput').click();
    }
  });

  $('pickFolderBtn').addEventListener('click', async (e) => {
    e.stopPropagation();
    const paths = await pickNativeFolder();
    if (paths !== null) {
      if (paths.length) sendLocalPathsZeroCopy(paths);
    } else {
      $('folderInput').click();
    }
  });

  $('pickImagesBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('imageInput').click();
  });

  $('dropStrip').addEventListener('click', () => $('pickFilesBtn').click());

  $('fileInput').addEventListener('change', (e) => {
    if (e.target.files?.length) {
      sendFilesBatch(e.target.files);
      e.target.value = '';
    }
  });

  $('folderInput').addEventListener('change', (e) => {
    if (e.target.files?.length) {
      sendFilesBatch(e.target.files);
      e.target.value = '';
    }
  });

  $('imageInput').addEventListener('change', async (e) => {
    const imgs = Array.from(e.target.files || []);
    e.target.value = '';
    for (const img of imgs) {
      await sendImageFile(img);
    }
  });

  // Drag & Drop anywhere on window (Zero-Copy in Electron, supports folders!)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth++;
    $('dragOverlay').classList.add('show');
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('dragOverlay').classList.remove('show');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('dragOverlay').classList.remove('show');
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;

    if (files.length === 1 && files[0].type && files[0].type.startsWith('image/')) {
      sendImageFile(files[0]);
      return;
    }
    sendFilesBatch(files);
  });

  // ===== Sidebar & Modal Events =====
  $('ipSelect').addEventListener('change', async (e) => {
    const ip = e.target.value;
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selectedIp: ip })
    });
    await refreshQr(ip);
    toast(`已切换局域网 IP 至 ${ip}`);
  });

  $('refreshPinBtn').addEventListener('click', async () => {
    const res = await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshPin: true })
    });
    state.info.pin = res.pin;
    await refreshQr($('ipSelect').value);
    toast(`新 PIN 码：${res.pin}`);
  });

  $('copyUrlBtn').addEventListener('click', async () => {
    if (!state.qr?.url) return;
    await navigator.clipboard.writeText(state.qr.url);
    toast('已复制配对链接');
  });

  $('qrThumbBtn').addEventListener('click', () => $('qrModal').classList.add('show'));
  $('closeQrModalBtn').addEventListener('click', () => $('qrModal').classList.remove('show'));
  $('qrModal').addEventListener('click', (e) => {
    if (e.target === $('qrModal')) $('qrModal').classList.remove('show');
  });

  $('closeLightboxBtn').addEventListener('click', closeLightbox);
  $('lightboxModal').addEventListener('click', (e) => {
    if (e.target === $('lightboxModal')) closeLightbox();
  });

  $('scanPeersBtn').addEventListener('click', async () => {
    const btn = $('scanPeersBtn');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '扫描中…';
    toast('正在全网段深度扫描局域网设备（约 2 秒）…');
    try {
      const res = await api('/api/discovery/probe', { method: 'POST' });
      state.peers = res.peers || [];
      renderPeers();
      if (state.peers.length > 0) {
        toast(`扫描完成，发现 ${state.peers.length} 台局域网设备`);
      } else {
        toast('暂未发现其他设备：请确保手机在同一 Wi-Fi 且电脑已放行防火墙');
      }
    } catch (err) {
      toast('扫描失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  $('openFolderBtn').addEventListener('click', async () => {
    await api('/api/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
  });

  // Settings Modal
  $('openSettingsBtn').addEventListener('click', () => {
    if (!state.info) return;
    $('setDeviceName').value = state.info.deviceName || '';
    $('setSaveDir').value = state.info.saveDir || '';
    $('setRequirePin').checked = Boolean(state.info.requirePin);
    $('setRequireConfirm').checked = Boolean(state.info.requireConfirm);
    $('setAutoCopyText').checked = Boolean(state.info.autoCopyText);
    if (hasNativeDesktop()) {
      $('contextMenuSettingRow').style.display = 'flex';
      $('setContextMenu').checked = Boolean(state.info.contextMenuEnabled);
    }
    renderRememberedDevices();
    $('settingsModal').classList.add('show');
  });

  const closeSettings = () => $('settingsModal').classList.remove('show');
  $('closeSettingsBtn').addEventListener('click', closeSettings);
  $('cancelSettingsBtn').addEventListener('click', closeSettings);

  $('saveSettingsBtn').addEventListener('click', async () => {
    try {
      const payload = {
        deviceName: $('setDeviceName').value.trim(),
        saveDir: $('setSaveDir').value.trim(),
        requirePin: $('setRequirePin').checked,
        requireConfirm: $('setRequireConfirm').checked,
        autoCopyText: $('setAutoCopyText').checked
      };
      if (hasNativeDesktop()) {
        payload.contextMenuEnabled = $('setContextMenu').checked;
      }
      await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      await loadInfoAndQr();
      closeSettings();
      toast('设置已保存');
    } catch (err) {
      toast('保存失败：' + err.message);
    }
  });

  // Feed Filter & Clear
  $('filterTabs').querySelectorAll('.filter-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('filterTabs').querySelectorAll('.filter-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.filter = btn.dataset.filter;
      renderFeed();
    });
  });

  $('clearFeedBtn').addEventListener('click', async () => {
    await api('/api/messages', { method: 'DELETE' });
    toast('已清空当前会话列表');
  });

  initTheme();
  loadInfoAndQr().then(connectWs).catch((err) => {
    toast('初始化失败：' + err.message);
  });
})();
