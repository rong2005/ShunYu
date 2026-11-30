<div align="center">

# 🪶 瞬羽 · ShunYu

**轻若蜂鸟之羽，瞬息局域直达**

一款专为 **Windows**、**HarmonyOS NEXT（纯血鸿蒙）** 与 **Android** 打造的极致轻量化局域网满速互传工具。  
零公网中转 · 零广告追踪 · 免注册登录 · 单 TCP 流跑满 Wi-Fi / 千兆局域网带宽

[![Release](https://img.shields.io/github/v/release/rong2005/LanDrop?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=0A59F7)](https://github.com/rong2005/LanDrop/releases)
[![License](https://img.shields.io/badge/License-MIT-10B981.svg)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platform-Windows%20%7C%20HarmonyOS%20NEXT%20%7C%20Android-2563EB.svg)](#%E4%B8%89%E7%AB%AF%E6%9E%81%E8%87%B4%E8%BD%BB%E9%87%8F%E4%BD%93%E7%A7%AF)

[📥 下载最新安装包 (Releases)](https://github.com/rong2005/LanDrop/releases/latest) · [📖 协议规范](./docs/PROTOCOL.md) · [🔒 隐私政策](https://rong2005.github.io/LanDrop/privacy.html)

</div>

---

## 三端极致轻量体积

告别动辄 50–100 MB 的 Electron / 跨平台壳子，三端均采用各自平台原生底层 API 编写，不塞入多余依赖：

| 平台 | 构建产物 | 安装包体积 | 运行环境要求 |
| --- | --- | --- | --- |
| **Windows 桌面端** | `ShunYu-Setup-3.0.1.exe` | **~162 KB**（核心主程序 193 KB） | Windows 10 / 11 原生运行（复用系统 .NET 4.8 与 Edge 应用窗口） |
| **HarmonyOS NEXT** | `ShunYu-3.0.1-release-signed.app` | **~200 KB** | HarmonyOS 5.0+（API 12+），支持手机与平板，零第三方依赖 |
| **Android 原生端** | `ShunYu-Android-3.0.1.apk` | **~369 KB** | Android 7.0 – 15（纯原生 Java + 离线扫码，零 Google Play 依赖） |
| **手机免装 Web 端** | 内置 `/m` 与取件页 `/p` | 随 Windows 内置 | 同 Wi-Fi 下任意手机浏览器扫码即用 |

---

## 核心特性

- **三层高可靠局域网自动发现**
  - 物理网卡直绑 UDP 45888 定向广播（自动绕过 Clash / Mihomo / VPN 等虚拟 TUN 网卡）+ 组播 `224.0.0.167` + 32 并发 `/24` 跨子网 HTTP 深度扫描（兼容二级路由双层 NAT）+ 反向注册通知 + 离线二维码扫码直连（支持相册选码）。
- **单条 Raw TCP 满速流式管线**
  - 鸿蒙端与安卓端均通过底层 `Socket` 单连接 **512 KB** 流水线直传（开启 `TCP_NODELAY` + 1 MB 发送缓冲），彻底绕开常规 HTTP 框架的大文件内存瓶颈，数 GB 4K 视频峰值内存占用极低；
  - 断线自动查询 `/offset` 字节级断点续传，极端网络自动回退 2 MB HTTP 分片续传；
  - 下载采用纯流式直写磁盘，Windows 端 2 MB TCP 收发缓冲 + 1 MB 顺序盘 I/O，本机实测 50 MB 吞吐超 **1.5 GB/s**。
- **三端无缝互联 & 多设备并发群发**
  - 支持 **Windows ⇄ 鸿蒙**、**Windows ⇄ 安卓**、**Windows ⇄ Windows 同端直传** 以及手机端本地 TCP 45889 接收模式；
  - 设备列表支持多选与并发群发，一次操作同步推送文字、图片与文件至多台在线设备。
- **高频无感联动体验**
  - **接收文件直存系统文件管理**：鸿蒙与安卓端接收及取件文件均直接导出至系统公共下载目录，并内置持久化「📂 已接收文件」列表，支持一键打开或另存；
  - **4 位局域网取件码（`/p`）**：同 Wi-Fi 下任意设备无需配对输入 4 位数字即可极速下载；
  - **剪贴板与快捷键联动**：Windows 全局快捷键 `Ctrl+Alt+S` 秒发文字/截图、收到手机文字自动写入剪贴板、资源管理器右键「用 瞬羽 发送」零拷贝直发文件夹；
  - **零下载流式播放**：支持 HTTP `206 Range` 局域网在线流式播放电脑端高清视频，接入鸿蒙/安卓系统分享菜单。
- **隐私透明 · 安全可控**
  - 4 位动态 PIN 配对 + 本地持久化免密重连 + 接收文件前确认弹窗 + 路径穿越防护；
  - **纯局域网架构**：无云端服务器、无广告、无第三方统计 SDK，首次启动完整明示隐私政策。

---

## 仓库结构

```text
.
├── docs/
│   ├── PROTOCOL.md                     # 统一局域网发现、配对与流式传输协议规范
│   └── privacy.html                    # 瞬羽隐私政策页（GitHub Pages）
├── windows/
│   ├── native/                         # v3.0+ 纯原生 C# 超轻引擎 (Models/QrCode/Discovery/PeerPusher/HttpWsServer/Program)
│   ├── installer/landrop.nsi           # NSIS LZMA 极简中文安装向导脚本
│   ├── build-native-installer.ps1      # 一键编译 193 KB 主程序并打包 162 KB 安装包
│   ├── public/                         # 桌面端 UI (index.html) / 手机 Web 端 (mobile.html) / 取件页 (pickup.html)
│   ├── src/                            # Node.js 备用服务端实现
│   ├── electron/                       # Electron 备用封装（可选）
│   ├── test/                           # 端到端 & 多端并发满速压测套件
│   └── setup-firewall.bat              # 一键放行 Windows 防火墙 (TCP 45889 / UDP 45888)
├── harmonyos/                          # HarmonyOS NEXT (Stage 模型 / API 12+ / ArkTS) 原生工程
│   ├── build-profile.example.json5     # 无敏感信息的构建配置模板
│   ├── AppScope/
│   └── entry/src/main/ets/
│       ├── entryability/               # 接入鸿蒙系统分享菜单 (ohos.want.action.sendData)
│       ├── model/                      # 协议数据模型
│       ├── service/                    # DiscoveryService / TransferClient (Raw TCP + 分片 + 流式下载) / LocalReceiveService
│       └── pages/Index.ets             # ArkUI 原生界面（发现 / 扫码 / 取件码 / 已接收文件 / 快传 / 流式视频 / 设置）
└── android/                            # Android 7.0+ (API 24–34) 超轻原生 Java 工程（与鸿蒙端 100% 功能对齐）
    ├── build-apk.ps1                   # 一键编译并签名 369 KB Release APK (aapt2 + javac + d8 + zipalign + apksigner)
    └── app/src/main/java/com/rong2005/shunyu/
        ├── DiscoveryService.java       # 三层局域网发现 + 跨子网深度扫描 + 反向 announce
        ├── TransferClient.java         # 单 TCP 512KB 满速流式直传 + 断点续传 + 零内存下载
        ├── SimpleWebSocketClient.java  # 零依赖 RFC 6455 WebSocket 客户端
        ├── LocalReceiveService.java    # 本机 TCP 45889 接收服务
        ├── PublicFileHelper.java       # 系统公共 Download/瞬羽 导出 + 文件管理另存与打开
        ├── QrScanActivity.java         # 离线相机扫码 + 相册识码
        └── MainActivity.java           # 与鸿蒙端一致的三标签界面、隐私合规弹窗、流式视频播放与系统分享接入
```

---

## 本地构建指南

### 1. 构建 Windows 超轻 `.exe` 安装包（约 2 秒）
无需安装 Visual Studio，Windows 10/11 自带 `.NET Framework 4.8` 编译器即可直接构建：
```powershell
cd windows
powershell -ExecutionPolicy Bypass -File .\build-native-installer.ps1
```
产物输出在 `windows/dist/ShunYu-Setup-3.0.1.exe`（约 162 KB）。

### 2. 构建 HarmonyOS NEXT 原生应用
1. 将 `harmonyos/build-profile.example.json5` 复制为 `harmonyos/build-profile.json5`。
2. 使用 **DevEco Studio 5.0+ (API 12+)** 打开 `harmonyos/` 目录。
3. 在 `File -> Project Structure -> Signing Configs` 中配置签名后即可运行或打包 `.app`。

### 3. 构建 Android 超轻 `.apk` 安装包（约 5 秒）
无需打开 Android Studio，具备 JDK 17 与 Android SDK 34 build-tools 即可一键构建并签名：
```powershell
cd android
powershell -ExecutionPolicy Bypass -File .\build-apk.ps1
```
产物输出在 `android/dist/ShunYu-Android-3.0.1.apk`（约 369 KB）。

---

## License

[MIT](./LICENSE)
