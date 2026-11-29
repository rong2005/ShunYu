# LanDrop (局传) — 局域网传输协议规范 v1

Windows 端与 HarmonyOS NEXT 原生端、以及手机免装 Web 端共用同一套开放局域网协议。

## 1. 端口分配

| 服务 | 协议 | 默认端口 | 说明 |
| --- | --- | --- | --- |
| 设备发现 | UDP Broadcast | `45888` | 广播与监听同局域网在线设备 |
| 传输与信令 | HTTP / WebSocket | `45889` | REST API、流式文件上传/下载、实时消息与审批通知 |

---

## 2. UDP 局域网设备发现协议

两端均绑定 UDP `45888`（启用 `SO_REUSEADDR` / `SO_BROADCAST`），每隔 `3000ms` 向所有活跃局域网网段的广播地址（如 `192.168.1.255`）及 `255.255.255.255` 发送 JSON 报文：

```json
{
  "type": "LANDROP_HELLO",
  "version": 1,
  "deviceId": "win-9f2a1c4e",
  "deviceName": "DESKTOP-WORK",
  "platform": "windows",
  "ip": "192.168.1.105",
  "port": 45889,
  "requirePin": true,
  "requireConfirm": true,
  "capabilities": ["file", "text", "image", "clipboard"],
  "ts": 1764384600000
}
```

- 收到其他设备的 `LANDROP_HELLO` 后更新在线设备列表；若 `10000ms` 未收到心跳则标记离线并移除。
- 收到 `LANDROP_BYE` 报文时立即移除该设备。
- 新设备上线时可发送 `LANDROP_PROBE`，收到方立即回发一次 `LANDROP_HELLO` 以实现毫秒级发现。

---

## 3. 安全与认证机制

1. **PIN 配对码**：服务端生成 4 位数字 PIN（可随时刷新或关闭）。
2. **扫码一键配对**：二维码内容为：
   ```
   http://<IP>:45889/m?pin=<PIN>&device=<deviceId>
   ```
   - 手机浏览器扫码：直接打开内置鸿蒙风格 Web 端，自动校验 PIN 并换取会话令牌 `sessionToken`。
   - 鸿蒙原生 APP 扫码：解析出 `ip`、`port`、`pin`，自动调用 `POST /api/pair` 完成安全配对并建立 WebSocket 连接。
3. **接收确认弹窗**：当 `requireConfirm = true` 且发送方不在本次会话信任名单内时，文件传输请求进入 `pending` 状态，接收端弹窗由用户点击「接受 / 始终信任 / 拒绝」。

---

## 4. HTTP REST API

所有需要鉴权的接口支持 Header `X-LanDrop-Token: <sessionToken>` 或 `X-LanDrop-Pin: <pin>`（本机 `127.0.0.1` 桌面 UI 自动携带本机管理令牌）。

### 4.1 设备信息与配对
- `GET /api/info` — 获取本机设备信息、在线网卡列表、当前端口、是否需要 PIN/确认（不暴露真实 PIN 给外部设备，仅本机返回）。
- `POST /api/pair` — 校验 PIN 并登记连接设备：
  - Request: `{ "pin": "4829", "deviceId": "hm-xxxx", "deviceName": "HUAWEI Mate 70", "platform": "harmonyos" }`
  - Response: `{ "ok": true, "token": "<sessionToken>", "server": { ... } }`
- `GET /api/peers` — 获取所有在线设备（UDP 发现的局域网设备 + WebSocket 已连接设备）。
- `GET /api/qr?ip=<selectedIp>` — 获取二维码 DataURL 与配对链接（本机调用）。

### 4.2 文件传输（设备 -> 服务端，流式零内存缓冲）
- `POST /api/transfer/request`
  - Request:
    ```json
    {
      "senderId": "hm-1234",
      "senderName": "HUAWEI Mate 70",
      "platform": "harmonyos",
      "files": [
        { "name": "IMG_001.jpg", "size": 3145728, "mime": "image/jpeg" }
      ]
    }
    ```
  - Response:
    ```json
    {
      "transferId": "tx-abcd1234",
      "status": "pending", // 或 "accepted"（免确认/已信任时）
      "uploadToken": "ut-xxxx"
    }
    ```
- `GET /api/transfer/:transferId/status` — 查询审批与传输状态。
- `POST /api/transfer/:transferId/decision` — 接收方审批（`{ "action": "accept" | "reject", "trustDevice": true }`）。
- `POST /api/transfer/:transferId/file/:index` — **原始二进制流式上传**（`Content-Type: application/octet-stream`），携带 `X-Upload-Token`，直接流式写入磁盘并实时广播速度与进度。
- `POST /api/transfer/:transferId/cancel` — 取消传输并清理临时文件。
- `GET /api/transfer/:transferId/download/:index` — **流式下载文件**（支持 HTTP `Range` 断点续传与下载进度上报）。

### 4.3 服务端主动推送文件给目标设备（Windows -> 鸿蒙）
- `POST /api/push/upload` — 本机桌面 UI 上传/登记待发送文件（支持多文件，流式写入临时共享池或直接登记本地路径），携带目标 `targetDeviceId`（或 `"all"`）。
- 服务端通过 WebSocket 向目标设备推送 `transfer:incoming` 事件，目标设备审批后通过 `GET /api/transfer/:transferId/download/:index` 高速拉取，并回传进度事件 `transfer:client-progress`。

### 4.4 文字、剪贴板与图片快传
- `GET /api/messages` — 获取本次会话的文字、图片、文件历史流。
- `POST /api/messages/text` — 发送文本/链接/剪贴板内容：`{ "content": "...", "senderId": "...", "senderName": "...", "platform": "..." }`。
- `POST /api/messages/image` — 发送图片（原始二进制流 + `X-File-Name`、`X-Mime-Type`、`X-Sender-Name`），自动保存到下载目录并在两端即时渲染缩略图与原图预览。
- `GET /api/media/:id` — 获取已传输的图片/文件预览或下载。

---

## 5. WebSocket 实时通道 (`/ws`)

连接地址：`ws://<IP>:45889/ws?token=<token>&deviceId=<id>&deviceName=<name>&platform=<platform>`

### 服务端推送事件
- `init` — 初始状态（设备信息、在线设备、历史消息、活跃传输）
- `peers:update` — 在线设备列表变化
- `message:new` — 新文字/图片/文件消息
- `transfer:request` — 新的入站文件传输审批请求（接收端弹出确认框）
- `transfer:incoming` — 服务端推送给客户端的文件通知（客户端弹出确认并下载）
- `transfer:update` — 传输状态、实时速率（bytes/s）、百分比、剩余时间更新
- `settings:update` — PIN/安全设置更新

### 客户端上报事件
- `ping` -> `pong`
- `transfer:client-progress` — 客户端拉取文件时上报下载进度，双向同步进度条
- `transfer:client-decision` — 客户端同意/拒绝 Windows 推送来的文件
