# 🪶 瞬羽（ShunYu）— 超轻量 Windows & HarmonyOS NEXT 局域网满速互传

**「轻若蜂鸟之羽，瞬息局域直达」**  
一款专为 **Windows** 与 **HarmonyOS NEXT（纯血鸿蒙）** 打造的极致轻量化局域网文件、文件夹、视频、图片与剪贴板互传工具。  
**零公网中转、零第三方重依赖、免登录、跑满局域网带宽**，同时支持 **Windows ⇄ 鸿蒙**、**Windows ⇄ Windows 同端直传** 以及 **多端并发群发**。

| 平台 | 构建产物 | 体积 | 依赖要求 |
| --- | --- | --- | --- |
| **Windows 安装包** | `ShunYu-Setup-3.0.1.exe` | **~162 KB**（核心主程序 193 KB） | Windows 10/11 原生运行（复用系统 .NET 4.8 与 Edge 窗口） |
| **HarmonyOS NEXT** | `ShunYu-3.0.1-release-signed.app` | **~200 KB** | HarmonyOS 5.0+ (API 12+)，零第三方依赖 |
| **Android 安装包** | `ShunYu-Android-3.0.1.apk` | **~369 KB** | Android 7.0 – 15（纯原生 Java + 离线扫码，零 Google Play 依赖） |
| **手机免装 Web 端** | 内置 `/m` 与取件码页 `/p` | 随 Windows 内置 | 任意手机浏览器扫码即用 |

---

## 核心特性

- **三层高可靠局域网发现**：物理网卡直绑 UDP 定向广播（绕过 Clash/Mihomo TUN 等虚拟网卡）+ 组播 `224.0.0.167` + `/24` 全网段并发 HTTP 深度扫描（兼容二级路由跨网段）+ 二维码扫码直连。
- **单条 Raw TCP 满速流式管线**：
  - 鸿蒙端通过 `@kit.NetworkKit` `TCPSocket` 单连接 512 KB 流水线直推 + `requestInStream()` 零内存流式下载，彻底突破 `http.request` 5 MB 限制，数 GB 4K 视频峰值内存 < 1 MB；
  - 断线自动查询 `/offset` 断点续传，极端网络自动回退 2 MB 分片续传；
  - Windows 端 2 MB TCP 收发缓冲 + 1 MB 顺序盘 I/O，本机实测 50 MB 吞吐超 1.5 GB/s。
- **Windows 同端直传 & 多端并发群发**：设备列表支持多选（全选 / 仅 Windows / 仅鸿蒙 / 手动添加 IP），一次操作并行直发多台电脑与手机。
- **高频无感联动**：
  - 收到手机文字自动写入 Windows 剪贴板（可开关），URL 自动提供浏览器一键直达；
  - 全局快捷键 `Ctrl+Alt+S` 随时秒发剪贴板文字或 `Win+Shift+S` 截图；
  - 资源管理器右键「用 LanDrop 局传发送」零拷贝直发文件与整个文件夹（保留目录结构）；
  - 局域网 4 位临时取件码（`/p`），同 Wi-Fi 任意设备免配对直下；
  - 手机端支持视频/音频/PDF 零下载在线流式播放（HTTP `206 Range`）。
- **安全与隐私**：4 位动态 PIN 配对 + 持久化免密重连 + 接收文件前确认弹窗 + 信任设备管理 + 路径穿越防护。

---

## 仓库结构

```text
landrop/
├── docs/
│   └── PROTOCOL.md                 # 统一局域网发现与流式传输协议规范
├── windows/
│   ├── native/                     # v3.0 纯原生 C# 超轻引擎 (Models/QrCode/Discovery/PeerPusher/HttpWsServer/Program)
│   ├── installer/landrop.nsi       # NSIS LZMA 极简中文安装向导脚本
│   ├── build-native-installer.ps1  # 一键编译 193 KB LanDrop.exe 并生成 162 KB 安装包
│   ├── public/                     # 桌面端 UI (index.html) / 鸿蒙 Web 端 (mobile.html) / 取件码页 (pickup.html)
│   ├── src/                        # Node.js 备用服务端实现
│   ├── electron/                   # Electron 备用封装（可选）
│   ├── test/                       # 端到端 & 多端并发压测套件
│   └── setup-firewall.bat          # 一键放行 Windows 防火墙 (TCP 45889 / UDP 45888)
└── harmonyos/                      # HarmonyOS NEXT (Stage 模型 / API 12+ / ArkTS) 原生工程
    ├── build-profile.example.json5 # 构建配置模板（复制为 build-profile.json5 后配置自动签名）
    ├── AppScope/
    └── entry/src/main/ets/
        ├── entryability/           # 接入系统分享入口 (ohos.want.action.sendData)
        ├── model/                  # 协议数据模型
        ├── service/                # DiscoveryService / TransferClient (Raw TCP + 分片 + requestInStream) / LocalReceiveService
        └── pages/Index.ets         # ArkUI 原生界面（发现 / 扫码 / 取件码 / 快传 / 免权 PasteButton / 视频流式播放 / 设置）
└── android/                        # Android 7.0+ (API 24–34) 超轻原生 Java 工程（与鸿蒙端 100% 功能对齐）
    ├── build-apk.ps1               # 一键编译打包 369 KB Release APK (aapt2 + javac + d8 + zipalign + apksigner)
    └── app/src/main/java/com/rong2005/shunyu/
        ├── DiscoveryService.java   # 三层局域网发现 + 跨子网深度扫描 + 反向 announce
        ├── TransferClient.java     # 单 TCP 512KB 满速流式直传 + 断点续传 + 零内存下载
        ├── SimpleWebSocketClient.java # 零依赖 RFC 6455 WebSocket 客户端
        ├── LocalReceiveService.java   # 本机 TCP 45889 接收服务
        ├── PublicFileHelper.java   # 系统公共 Download/瞬羽 导出 + 文件管理另存与系统打开
        ├── QrScanActivity.java     # 离线相机扫码 + 相册识码
        └── MainActivity.java       # 与鸿蒙端一致的三标签界面、隐私合规弹窗、流式视频播放与系统分享接入
```

---

## 本地构建指南

### 1. 构建 Windows 超轻 `.exe` 安装包（约 2 秒）
无需安装 Visual Studio，Windows 10/11 自带 `.NET Framework 4.8` 编译器即可直接构建：
```powershell
cd windows
powershell -ExecutionPolicy Bypass -File .\build-native-installer.ps1
```
产物输出在 `windows/dist/LanDrop-Setup-3.0.0.exe`（约 162 KB）。

### 2. 构建 HarmonyOS NEXT 原生应用
1. 将 `harmonyos/build-profile.example.json5` 复制为 `harmonyos/build-profile.json5`。
2. 使用 **DevEco Studio 5.0+ (API 12+)** 打开 `harmonyos/` 目录。
3. 在 `File -> Project Structure -> Signing Configs` 中勾选自动签名，连接鸿蒙真机点击 Run 即可。

---

## License

[MIT](./LICENSE)
