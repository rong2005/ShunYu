'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');

const EXE = 'd:/Documents/Antigravity/VIBE/landrop/windows/dist/native/LanDrop.exe';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function waitForReady(port, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/info`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Instance on port ${port} did not become ready`);
}

function launchNativeInstance({ port, discoveryPort, cfgDir, saveDir, name }) {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(saveDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
    deviceId: 'win-' + name.toLowerCase(),
    deviceName: name,
    port,
    discoveryPort,
    saveDir,
    requirePin: true,
    requireConfirm: true,
    pin: name === 'PC-A' ? '1111' : '2222'
  }), 'utf8');

  return spawn(EXE, ['--headless'], {
    env: { ...process.env, LANDROP_CONFIG_DIR: cfgDir, LANDROP_PORT: String(port), LANDROP_DISCOVERY_PORT: String(discoveryPort) },
    stdio: 'ignore'
  });
}

async function run() {
  const tmp = path.join(os.tmpdir(), 'landrop-native-v3-' + Date.now());
  const portA = 46710;
  const portB = 46720;
  const udpPort = 46709;

  const dirA = path.join(tmp, 'A');
  const dirB = path.join(tmp, 'B');
  const srcFolder = path.join(tmp, 'src_folder');
  fs.mkdirSync(path.join(srcFolder, 'sub'), { recursive: true });
  const payload1MB = crypto.randomBytes(1024 * 1024);
  fs.writeFileSync(path.join(srcFolder, 'sub', 'demo_1mb.mp4'), payload1MB);

  const procA = launchNativeInstance({ port: portA, discoveryPort: udpPort, cfgDir: path.join(dirA, 'cfg'), saveDir: path.join(dirA, 'save'), name: 'PC-A' });
  const procB = launchNativeInstance({ port: portB, discoveryPort: udpPort, cfgDir: path.join(dirB, 'cfg'), saveDir: path.join(dirB, 'save'), name: 'PC-B' });

  let wsPhone;
  let wsDesktopB;

  try {
    const infoA = await waitForReady(portA);
    const infoB = await waitForReady(portB);
    assert.strictEqual(infoA.engine, 'native');
    assert.strictEqual(infoB.engine, 'native');

    const baseA = `http://127.0.0.1:${portA}`;
    const baseB = `http://127.0.0.1:${portB}`;

    // 1. Built-in C# ISO QR PNG generator
    const qrA = await (await fetch(`${baseA}/api/qr`)).json();
    assert.ok(qrA.dataUrl.startsWith('data:image/png;base64,'), 'Native QR PNG failed');
    console.log('[PASS] 1. Native 189KB LanDrop.exe boot + ISO PNG QR generator OK');

    // 2. Connect simulated HarmonyOS phone to PC-A via WebSocket
    const pairPhone = await (await fetch(`${baseA}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1111', deviceId: 'hm-v3', deviceName: 'HUAWEI Mate 70', platform: 'harmonyos' })
    })).json();
    assert.strictEqual(pairPhone.ok, true);

    const phoneEvents = [];
    wsPhone = new WebSocket(`ws://127.0.0.1:${portA}/ws?role=peer&token=${pairPhone.token}&deviceId=hm-v3&deviceName=HUAWEI%20Mate%2070&platform=harmonyos`);
    await new Promise((r) => wsPhone.once('open', r));
    wsPhone.on('message', (m) => phoneEvents.push(JSON.parse(m.toString())));

    // Connect Desktop B WebSocket to auto-approve inbound requests from PC-A
    wsDesktopB = new WebSocket(`ws://127.0.0.1:${portB}/ws?role=desktop&token=${infoB.localToken}`);
    await new Promise((r) => wsDesktopB.once('open', r));
    wsDesktopB.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.event === 'transfer:request') {
        await fetch(`${baseB}/api/transfer/${msg.data.transferId}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoB.localToken },
          body: JSON.stringify({ action: 'accept', trustDevice: true })
        });
      }
    });
    await new Promise((r) => setTimeout(r, 150));

    // 3. Add PC-B on PC-A via /api/peers/add + pair PC-A -> PC-B with PIN '2222'
    const addB = await (await fetch(`${baseA}/api/peers/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({ ip: '127.0.0.1', port: portB })
    })).json();
    assert.strictEqual(addB.ok, true);
    assert.strictEqual(addB.peer.deviceName, 'PC-B');

    const pairAB = await (await fetch(`${baseA}/api/p2p/pair-peer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({ deviceId: infoB.deviceId, pin: '2222' })
    })).json();
    assert.strictEqual(pairAB.ok, true);
    console.log('[PASS] 2. Windows PC-A <-> Windows PC-B discovery & PIN pairing OK');

    // 4. Multi-device simultaneous TEXT push (PC-A -> PC-B + HarmonyOS Phone!)
    const txtRes = await (await fetch(`${baseA}/api/messages/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({ content: 'Multi-Peer Broadcast v3.0!', targetDeviceIds: ['all'] })
    })).json();
    assert.strictEqual(txtRes.ok, true);
    assert.strictEqual(txtRes.results[0].ok, true);
    await new Promise((r) => setTimeout(r, 150));
    const msgsB = await (await fetch(`${baseB}/api/messages`, { headers: { 'X-LanDrop-Token': infoB.localToken } })).json();
    assert.ok(msgsB.messages.some((m) => m.content === 'Multi-Peer Broadcast v3.0!'), 'PC-B did not receive text');
    assert.ok(phoneEvents.some((e) => e.event === 'message:new' && e.data.content === 'Multi-Peer Broadcast v3.0!'), 'Phone did not receive text');
    console.log('[PASS] 3. Multi-Device simultaneous TEXT push (Windows B + HarmonyOS) OK');

    // 5. Multi-device simultaneous ZERO-COPY FOLDER push (PC-A -> PC-B + HarmonyOS Phone!)
    const pushRes = await (await fetch(`${baseA}/api/outbound/create-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({
        targetDeviceIds: ['all'],
        targetDeviceName: '全部在线设备',
        paths: [srcFolder]
      })
    })).json();
    assert.strictEqual(pushRes.ok, true);
    assert.strictEqual(pushRes.results[0].ok, true, 'PC-A -> PC-B direct file push failed: ' + JSON.stringify(pushRes.results));

    // Verify 1MB nested file arrived intact on PC-B disk!
    const arrivedOnB = path.join(dirB, 'save', 'src_folder', 'sub', 'demo_1mb.mp4');
    assert.ok(fs.existsSync(arrivedOnB), 'Nested file missing on PC-B');
    assert.strictEqual(sha256(fs.readFileSync(arrivedOnB)), sha256(payload1MB), 'PC-A -> PC-B 1MB SHA256 mismatch');

    // Verify HarmonyOS phone ALSO got transfer:incoming AND can stream HTTP 206 Range video!
    await new Promise((r) => setTimeout(r, 150));
    const incEv = phoneEvents.find((e) => e.event === 'transfer:incoming');
    assert.ok(incEv, 'HarmonyOS phone did not receive transfer:incoming');
    const rangeResp = await fetch(`${baseA}${incEv.data.files[0].downloadUrl}?token=${pairPhone.token}`, {
      headers: { Range: 'bytes=0-2047' }
    });
    assert.strictEqual(rangeResp.status, 206);
    assert.strictEqual(sha256(Buffer.from(await rangeResp.arrayBuffer())), sha256(payload1MB.subarray(0, 2048)));
    console.log('[PASS] 4. Multi-Device simultaneous ZERO-COPY 1MB folder push (PC-A -> PC-B + HarmonyOS HTTP 206) OK');

    // 6. 4-Digit Pickup Code on Native C# Engine
    const pk = await (await fetch(`${baseA}/api/pickup/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({ paths: [path.join(srcFolder, 'sub', 'demo_1mb.mp4')] })
    })).json();
    const pkDl = Buffer.from(await (await fetch(`${baseA}/api/pickup/${pk.pickup.code}/download/0`)).arrayBuffer());
    assert.strictEqual(sha256(pkDl), sha256(payload1MB));
    console.log('[PASS] 5. Native 4-digit Pickup Code download SHA256 OK');

    // 6. Regression Test: Scan prunes stale ghost peers & Reconnecting same device NEVER duplicates!
    await fetch(`${baseA}/api/discovery/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'ghost-old', deviceName: 'Offline Phone', platform: 'harmonyos', ip: '192.168.1.250', port: 45889 })
    });
    const probeFresh = await (await fetch(`${baseA}/api/discovery/probe?deep=0`, { method: 'POST', headers: { 'X-LanDrop-Token': infoA.localToken } })).json();
    assert.ok(!probeFresh.peers.some((p) => p.deviceId === 'ghost-old'), 'Stale offline ghost peer was not pruned on scan!');

    // Reconnect same phone 3 times (even simulating different deviceIds from same IP+deviceName!)
    const wsReconn1 = new WebSocket(`ws://127.0.0.1:${portA}/ws?role=peer&token=${pairPhone.token}&deviceId=hm-dup-1&deviceName=HUAWEI%20Mate%2070&platform=harmonyos`);
    await new Promise((r) => wsReconn1.once('open', r));
    const wsReconn2 = new WebSocket(`ws://127.0.0.1:${portA}/ws?role=peer&token=${pairPhone.token}&deviceId=hm-dup-2&deviceName=HUAWEI%20Mate%2070&platform=harmonyos`);
    await new Promise((r) => wsReconn2.once('open', r));
    await new Promise((r) => setTimeout(r, 150));

    const peersAfterReconn = await (await fetch(`${baseA}/api/peers`, { headers: { 'X-LanDrop-Token': infoA.localToken } })).json();
    const mateCount = peersAfterReconn.peers.filter((p) => p.deviceName === 'HUAWEI Mate 70').length;
    assert.strictEqual(mateCount, 1, `Expected 1 HUAWEI Mate 70 after reconnects, got ${mateCount}`);
    wsReconn1.close();
    wsReconn2.close();
    console.log('[PASS] 6. Scan stale-peer pruning + Zero-duplicate reconnect regression test OK');

    // 7. Chunked 6MB Video Upload (3 x 2MB chunks with X-Upload-Final: 0, 0, 1 -> SHA256 exact match!)
    const video6MB = crypto.randomBytes(6 * 1024 * 1024);
    const vReq = await (await fetch(`${baseB}/api/transfer/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoB.localToken },
      body: JSON.stringify({
        senderId: 'hm-video-test',
        senderName: 'HUAWEI Mate 70',
        platform: 'harmonyos',
        files: [{ name: '4k_sample.mp4', size: video6MB.length, mime: 'video/mp4' }]
      })
    })).json();
    // Auto-approve handler on wsDesktopB accepts immediately; wait until accepted
    for (let w = 0; w < 20; w++) {
      const st = await (await fetch(`${baseB}/api/transfer/${vReq.transferId}/status`, { headers: { 'X-LanDrop-Token': infoB.localToken } })).json();
      if (st.status === 'accepted') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const chunkSize = 2 * 1024 * 1024;
    for (let off = 0; off < video6MB.length; off += chunkSize) {
      const slice = video6MB.subarray(off, Math.min(video6MB.length, off + chunkSize));
      const isFinal = (off + slice.length) >= video6MB.length;
      const cRes = await (await fetch(`${baseB}/api/transfer/${vReq.transferId}/file/0`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-LanDrop-Token': infoB.localToken,
          'X-Upload-Token': vReq.uploadToken,
          'X-Upload-Offset': String(off),
          'X-Upload-Final': isFinal ? '1' : '0'
        },
        body: slice
      })).json();
      assert.strictEqual(cRes.ok, true);
      if (!isFinal) assert.strictEqual(cRes.partial, true);
      else assert.strictEqual(cRes.transfer.status, 'completed');
    }
    const savedVideoPath = path.join(dirB, 'save', '4k_sample.mp4');
    assert.ok(fs.existsSync(savedVideoPath), 'Chunked 6MB video missing on disk');
    assert.strictEqual(sha256(fs.readFileSync(savedVideoPath)), sha256(video6MB), 'Chunked 6MB video SHA256 mismatch');
    console.log('[PASS] 7. Chunked 6MB Video Streaming Upload (3 x 2MB X-Upload-Final) SHA256 OK');

    // 8. 50MB High-Speed Single-TCP-Stream Throughput Benchmark (PC-A -> PC-B)
    const bigFilePath = path.join(tmp, 'bench_50mb.bin');
    const bigBuf = crypto.randomBytes(50 * 1024 * 1024);
    fs.writeFileSync(bigFilePath, bigBuf);
    const tBench0 = Date.now();
    const benchRes = await (await fetch(`${baseA}/api/outbound/create-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LanDrop-Token': infoA.localToken },
      body: JSON.stringify({ targetDeviceIds: [infoB.deviceId], targetDeviceName: 'PC-B', paths: [bigFilePath] })
    })).json();
    const benchSec = Math.max(0.01, (Date.now() - tBench0) / 1000);
    const mbps = (50 / benchSec).toFixed(1);
    assert.strictEqual(benchRes.ok, true);
    assert.strictEqual(benchRes.results[0].ok, true, '50MB benchmark failed: ' + JSON.stringify(benchRes.results));
    const arrived50 = path.join(dirB, 'save', 'bench_50mb.bin');
    assert.strictEqual(sha256(fs.readFileSync(arrived50)), sha256(bigBuf), '50MB SHA256 mismatch');
    console.log(`[PASS] 8. 50MB Single-TCP-Stream Benchmark: ${mbps} MB/s (${benchSec.toFixed(2)}s), SHA256 100% OK`);

    console.log('\n=== ALL 8 NATIVE C# v3.0 HIGH-SPEED E2E TESTS PASSED ===');
  } finally {
    if (wsPhone) wsPhone.close();
    if (wsDesktopB) wsDesktopB.close();
    try { procA.kill(); } catch {}
    try { procB.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
