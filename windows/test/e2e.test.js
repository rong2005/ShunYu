'use strict';

const assert = require('assert');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const testCfgDir = path.join(os.tmpdir(), 'landrop-e2e-cfg-' + Date.now());
fs.mkdirSync(testCfgDir, { recursive: true });
process.env.LANDROP_CONFIG_DIR = testCfgDir;
const { WebSocket } = require('ws');
const { startServer } = require('../src/server');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function run() {
  const testPort = 46100 + crypto.randomInt(0, 500);
  const testUdpPort = testPort - 1;
  const tmpDir = path.join(os.tmpdir(), 'landrop-e2e-v2-' + Date.now());
  const srcFolder = path.join(tmpDir, 'source_album');
  const subFolder = path.join(srcFolder, 'day1');
  fs.mkdirSync(subFolder, { recursive: true });
  const sampleVideo = crypto.randomBytes(64 * 1024);
  fs.writeFileSync(path.join(subFolder, 'clip.mp4'), sampleVideo);

  let autoCopiedText = '';
  const srv = await startServer({
    port: testPort,
    discoveryPort: testUdpPort,
    desktopHooks: {
      onInboundText: (msg) => { autoCopiedText = msg.content; }
    }
  });
  const origSaveDir = srv.config.saveDir;
  const origRemembered = [...(srv.config.rememberedPeers || [])];
  srv.config.saveDir = path.join(tmpDir, 'received');
  fs.mkdirSync(srv.config.saveDir, { recursive: true });
  srv.config.requirePin = true;
  srv.config.requireConfirm = true;
  srv.config.autoCopyText = true;

  const base = `http://127.0.0.1:${testPort}`;
  let wsDesktop;
  let wsPeer;

  try {
    // 1. Info & QR
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.ok(info.ip && info.pin && info.localToken);
    const qr = await (await fetch(`${base}/api/qr`)).json();
    assert.ok(qr.dataUrl.startsWith('data:image/png;base64,'));
    console.log('[PASS] 1. /api/info & /api/qr OK');

    // 2. PIN security + Remembered token auto-reconnect
    const wrongPin = info.pin === '0000' ? '9999' : '0000';
    const badPair = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: wrongPin, deviceId: 'hm-e2e', deviceName: 'Mate 70 Pro' })
    });
    assert.strictEqual(badPair.status, 403);

    const goodPair = await (await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: info.pin, deviceId: 'hm-e2e', deviceName: 'Mate 70 Pro', platform: 'harmonyos', remember: true })
    })).json();
    assert.strictEqual(goodPair.ok, true);

    // Reconnect using remembered token without PIN!
    const reconn = await (await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '', token: goodPair.token, deviceId: 'hm-e2e', deviceName: 'Mate 70 Pro' })
    })).json();
    assert.strictEqual(reconn.ok, true);
    assert.strictEqual(reconn.reconnected, true);
    console.log('[PASS] 2. PIN pairing + Remembered device auto-reconnect OK');

    // 3. WebSocket + UDP Discovery
    const peerEvents = [];
    wsDesktop = new WebSocket(`ws://127.0.0.1:${testPort}/ws?role=desktop&token=${info.localToken}`);
    wsPeer = new WebSocket(`ws://127.0.0.1:${testPort}/ws?role=peer&token=${goodPair.token}&deviceId=hm-e2e&deviceName=Mate%2070%20Pro&platform=harmonyos`);
    await Promise.all([
      new Promise((r) => wsDesktop.once('open', r)),
      new Promise((r) => wsPeer.once('open', r))
    ]);
    wsPeer.on('message', (m) => peerEvents.push(JSON.parse(m.toString())));
    await new Promise((r) => setTimeout(r, 150));

    const udpMock = dgram.createSocket('udp4');
    const hello = Buffer.from(JSON.stringify({
      type: 'LANDROP_HELLO', version: 1, deviceId: 'hm-udp-v2', deviceName: 'HarmonyOS Pad', platform: 'harmonyos', port: 45889, ts: Date.now()
    }));
    await new Promise((r) => udpMock.send(hello, 0, hello.length, srv.config.discoveryPort, '127.0.0.1', r));
    await new Promise((r) => setTimeout(r, 200));
    udpMock.close();
    const peersRes = await (await fetch(`${base}/api/peers`, { headers: { 'X-LanDrop-Token': info.localToken } })).json();
    assert.ok(peersRes.peers.some((p) => p.deviceId === 'hm-e2e' && p.connected));
    assert.ok(peersRes.peers.some((p) => p.deviceId === 'hm-udp-v2'));

    // Also test HTTP mutual announce (/api/discovery/announce)
    const annRes = await (await fetch(`${base}/api/discovery/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'hm-http-ann', deviceName: 'Mate XT', platform: 'harmonyos', port: 45889 })
    })).json();
    assert.strictEqual(annRes.ok, true);
    const peersAfterAnn = await (await fetch(`${base}/api/peers`, { headers: { 'X-LanDrop-Token': info.localToken } })).json();
    assert.ok(peersAfterAnn.peers.some((p) => p.deviceId === 'hm-http-ann'));
    console.log('[PASS] 3. WebSocket pairing, UDP discovery & HTTP mutual announce OK');

    // 4. Text + Auto-Copy Hook
    await fetch(`${base}/api/messages/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': goodPair.token },
      body: JSON.stringify({ content: '验证码 884210', senderId: 'hm-e2e', senderName: 'Mate 70 Pro', platform: 'harmonyos' })
    });
    // Loopback requests are treated as outbound; verify direct server helper too
    srv.actions.sendLocalText('https://developer.huawei.com');
    const msgs = await (await fetch(`${base}/api/messages`, { headers: { 'X-LanDrop-Token': info.localToken } })).json();
    assert.ok(msgs.messages.some((m) => m.content === '验证码 884210'));
    assert.ok(msgs.messages.some((m) => m.content === 'https://developer.huawei.com'));
    console.log('[PASS] 4. Text & URL messaging OK');

    // 5. Folder structure preservation + Resumable upload (split 2 chunks via X-Upload-Offset!)
    const fullPayload = crypto.randomBytes(256 * 1024);
    const part1 = fullPayload.subarray(0, 100 * 1024);
    const part2 = fullPayload.subarray(100 * 1024);

    const pendingReq = srv.transferManager.createInboundRequest({
      senderId: 'hm-remote-resume',
      senderName: 'Mate 70 Pro',
      platform: 'harmonyos',
      files: [{ name: 'trip.bin', relativePath: 'Trips/2026/trip.bin', size: fullPayload.length, mime: 'application/octet-stream' }],
      isLocalhost: false
    });
    assert.strictEqual(pendingReq.status, 'pending');

    await fetch(`${base}/api/transfer/${pendingReq.transferId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': info.localToken },
      body: JSON.stringify({ action: 'accept', trustDevice: true })
    });

    // Simulate interrupted first upload by writing part1 into partial file directly, then verifying /offset and resuming part2!
    const partFile = srv.transferManager._getPartialPath(pendingReq.transferId, 0);
    fs.writeFileSync(partFile, part1);
    const offRes = await (await fetch(`${base}/api/transfer/${pendingReq.transferId}/file/0/offset`, {
      headers: { 'X-LanDrop-Token': goodPair.token }
    })).json();
    assert.strictEqual(offRes.offset, part1.length, 'Resume offset mismatch');

    const resumeRes = await (await fetch(`${base}/api/transfer/${pendingReq.transferId}/file/0`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-LanDrop-Token': goodPair.token,
        'X-Upload-Token': pendingReq.uploadToken,
        'X-Upload-Offset': String(offRes.offset)
      },
      body: part2
    })).json();
    assert.strictEqual(resumeRes.ok, true);
    assert.strictEqual(resumeRes.resumed, true);
    const savedNested = path.join(srv.config.saveDir, 'Trips', '2026', 'trip.bin');
    assert.ok(fs.existsSync(savedNested), 'Nested folder path not preserved');
    assert.strictEqual(sha256(fs.readFileSync(savedNested)), sha256(fullPayload), 'Resumed file SHA256 mismatch');
    console.log('[PASS] 5. Folder structure preservation + Resumable upload (X-Upload-Offset) OK');

    // 6. Zero-copy local folder outbound push + HTTP Range streaming (206)
    const zcRes = await (await fetch(`${base}/api/outbound/create-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': info.localToken },
      body: JSON.stringify({ targetDeviceId: 'hm-e2e', targetDeviceName: 'Mate 70 Pro', paths: [srcFolder] })
    })).json();
    assert.strictEqual(zcRes.zeroCopy, true);
    assert.strictEqual(zcRes.files[0].relativePath, 'source_album/day1/clip.mp4');
    assert.strictEqual(zcRes.files[0].previewKind, 'video');

    const rangeResp = await fetch(`${base}${zcRes.files[0].downloadUrl}?token=${goodPair.token}`, {
      headers: { Range: 'bytes=0-1023' }
    });
    assert.strictEqual(rangeResp.status, 206, 'Streaming video must return 206 Partial Content');
    const rangeChunk = Buffer.from(await rangeResp.arrayBuffer());
    assert.strictEqual(sha256(rangeChunk), sha256(sampleVideo.subarray(0, 1024)));
    console.log('[PASS] 6. Zero-copy folder push + HTTP 206 Range video streaming OK');

    // 7. 4-Digit LAN Pickup Code create -> public lookup -> download -> delete
    const pkRes = await (await fetch(`${base}/api/pickup/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': info.localToken },
      body: JSON.stringify({ paths: [path.join(subFolder, 'clip.mp4')] })
    })).json();
    assert.strictEqual(pkRes.ok, true);
    const code = pkRes.pickup.code;
    assert.ok(/^\d{4}$/.test(code));

    const pkLookup = await (await fetch(`${base}/api/pickup/${code}`)).json();
    assert.strictEqual(pkLookup.ok, true);
    const pkDl = Buffer.from(await (await fetch(`${base}/api/pickup/${code}/download/0`)).arrayBuffer());
    assert.strictEqual(sha256(pkDl), sha256(sampleVideo));

    await fetch(`${base}/api/pickup/${code}`, { method: 'DELETE', headers: { 'X-LanDrop-Token': info.localToken } });
    const pkAfterDel = await fetch(`${base}/api/pickup/${code}`);
    assert.strictEqual(pkAfterDel.status, 404);
    console.log('[PASS] 7. 4-digit LAN Pickup Code lifecycle OK');

    // 8. Revoke remembered device + Static pages (/, /m, /p)
    await fetch(`${base}/api/trusted-devices/hm-e2e`, { method: 'DELETE', headers: { 'X-LanDrop-Token': info.localToken } });
    const afterRevoke = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '', token: goodPair.token, deviceId: 'hm-e2e' })
    });
    assert.strictEqual(afterRevoke.status, 403, 'Revoked token must be rejected');

    for (const route of ['/', '/m', '/p']) {
      const html = await (await fetch(`${base}${route}`)).text();
      assert.ok(html.includes('LanDrop'), `Route ${route} failed`);
    }
    console.log('[PASS] 8. Device revocation + Static pages (/, /m, /p) OK');

    console.log('\n=== ALL 8 v2.0 E2E TESTS PASSED ===');
  } finally {
    if (wsDesktop) wsDesktop.close();
    if (wsPeer) wsPeer.close();
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(testCfgDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
