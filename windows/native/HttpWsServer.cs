using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace LanDrop
{
    public class WsClient
    {
        public TcpClient Tcp;
        public NetworkStream Stream;
        public SemaphoreSlim SendLock = new SemaphoreSlim(1, 1);
        public string Role;
        public bool IsLocal;
        public string Ip;
        public string DeviceId;
        public string DeviceName;
        public string Platform;
        public bool Closed;

        public async Task SendTextAsync(string text)
        {
            if (Closed) return;
            var payload = Encoding.UTF8.GetBytes(text);
            await SendLock.WaitAsync();
            try
            {
                if (Closed) return;
                byte[] header;
                if (payload.Length < 126)
                {
                    header = new byte[] { 0x81, (byte)payload.Length };
                }
                else if (payload.Length <= 65535)
                {
                    header = new byte[] { 0x81, 126, (byte)((payload.Length >> 8) & 0xFF), (byte)(payload.Length & 0xFF) };
                }
                else
                {
                    header = new byte[10];
                    header[0] = 0x81;
                    header[1] = 127;
                    ulong len = (ulong)payload.Length;
                    for (int i = 0; i < 8; i++) header[9 - i] = (byte)((len >> (8 * i)) & 0xFF);
                }
                await Stream.WriteAsync(header, 0, header.Length);
                await Stream.WriteAsync(payload, 0, payload.Length);
            }
            catch
            {
                Closed = true;
            }
            finally
            {
                SendLock.Release();
            }
        }

        public void Close()
        {
            Closed = true;
            try { Tcp.Close(); } catch { }
        }
    }

    public interface IDesktopHost
    {
        void OnInboundText(string senderName, string content);
        string ReadClipboardText();
        List<string> PickFiles();
        List<string> PickFolder();
        bool SetContextMenu(bool enable);
        void OpenExternal(string url);
        void NotifyBalloon(string title, string text);
    }

    public class LanDropServer
    {
        public readonly AppConfig Config;
        public readonly string LocalAdminToken;
        public readonly string PublicDir;
        public readonly DiscoveryEngine Discovery;
        public readonly PeerPusher Pusher;
        private readonly IDesktopHost _host;

        private TcpListener _listener;
        private CancellationTokenSource _cts;

        private readonly ConcurrentDictionary<WsClient, byte> _wsClients = new ConcurrentDictionary<WsClient, byte>();
        private readonly ConcurrentDictionary<string, RememberedPeer> _sessions = new ConcurrentDictionary<string, RememberedPeer>();
        private readonly ConcurrentDictionary<string, byte> _trustedInbound = new ConcurrentDictionary<string, byte>();
        private readonly ConcurrentDictionary<string, MediaRecord> _media = new ConcurrentDictionary<string, MediaRecord>();
        private readonly ConcurrentDictionary<string, TransferRecord> _transfers = new ConcurrentDictionary<string, TransferRecord>();
        private readonly ConcurrentDictionary<string, PickupRecord> _pickups = new ConcurrentDictionary<string, PickupRecord>();
        private readonly List<Dictionary<string, object>> _messages = new List<Dictionary<string, object>>();
        private readonly object _msgLock = new object();
        private readonly object _wsRegLock = new object();

        public LanDropServer(AppConfig config, string publicDir, IDesktopHost host)
        {
            Config = config;
            PublicDir = Path.GetFullPath(publicDir);
            _host = host;
            LocalAdminToken = "adm-" + Helpers.RandomHex(16);
            Discovery = new DiscoveryEngine(config, BroadcastPeers);
            Pusher = new PeerPusher(config, this);

            foreach (var p in config.rememberedPeers ?? new List<RememberedPeer>())
            {
                if (!string.IsNullOrEmpty(p.token) && !string.IsNullOrEmpty(p.deviceId))
                {
                    _sessions[p.token] = p;
                    _trustedInbound[p.deviceId] = 1;
                }
            }
        }

        public string LocalUrl { get { return "http://127.0.0.1:" + Config.port; } }
        public string LanUrl
        {
            get
            {
                string ip = NetworkUtil.GetPrimaryIp(Config.selectedIp);
                return string.Format("http://{0}:{1}/m{2}", ip, Config.port, Config.requirePin ? ("?pin=" + Config.pin) : "");
            }
        }

        public void Start()
        {
            _cts = new CancellationTokenSource();
            _listener = new TcpListener(IPAddress.Any, Config.port);
            _listener.Start(128);
            Discovery.Start();
            Task.Run(() => AcceptLoop(_cts.Token));
            Task.Run(() => WsKeepAliveLoop(_cts.Token));
        }

        private async Task WsKeepAliveLoop(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try { await Task.Delay(15000, ct); } catch { break; }
                bool pruned = false;
                var pingFrame = new byte[] { 0x89, 0x00 };
                foreach (var ws in _wsClients.Keys.ToArray())
                {
                    if (ws.Closed)
                    {
                        byte b;
                        if (_wsClients.TryRemove(ws, out b)) pruned = true;
                        continue;
                    }
                    try
                    {
                        await ws.SendLock.WaitAsync(ct);
                        try
                        {
                            if (!ws.Closed) await ws.Stream.WriteAsync(pingFrame, 0, pingFrame.Length, ct);
                        }
                        finally { ws.SendLock.Release(); }
                    }
                    catch
                    {
                        ws.Close();
                        byte b;
                        if (_wsClients.TryRemove(ws, out b)) pruned = true;
                    }
                }
                if (pruned) BroadcastPeers();
            }
        }

        public void Stop()
        {
            try { Discovery.Stop(); } catch { }
            try { if (_cts != null) _cts.Cancel(); } catch { }
            try { if (_listener != null) _listener.Stop(); } catch { }
            foreach (var ws in _wsClients.Keys.ToList()) ws.Close();
            _wsClients.Clear();
        }

        // ===== Storage Directories =====
        public string GetImagesDir() { string d = Path.Combine(Config.saveDir, "Images"); Directory.CreateDirectory(d); return d; }
        public string GetOutboundDir() { string d = Path.Combine(Config.saveDir, ".outbound"); Directory.CreateDirectory(d); return d; }
        public string GetPartialDir() { string d = Path.Combine(Config.saveDir, ".partial"); Directory.CreateDirectory(d); return d; }
        private string GetPartialPath(string txId, int idx) { return Path.Combine(GetPartialDir(), txId + "_" + idx + ".landrop.part"); }

        public MediaRecord RegisterMedia(string filePath, string fileName, string mime, long size, string relativePath = "")
        {
            string m = string.IsNullOrEmpty(mime) ? Helpers.GuessMime(fileName) : mime;
            var rec = new MediaRecord
            {
                id = "m-" + Helpers.RandomHex(6),
                filePath = filePath,
                fileName = fileName,
                relativePath = relativePath ?? "",
                mime = m,
                previewKind = Helpers.GetPreviewKind(fileName, m),
                size = size,
                createdAt = Helpers.NowMs()
            };
            _media[rec.id] = rec;
            return rec;
        }

        private Dictionary<string, object> AddMessage(Dictionary<string, object> msg)
        {
            if (!msg.ContainsKey("id")) msg["id"] = "msg-" + Helpers.RandomHex(6);
            if (!msg.ContainsKey("ts")) msg["ts"] = Helpers.NowMs();
            lock (_msgLock)
            {
                _messages.Insert(0, msg);
                if (_messages.Count > 200) _messages.RemoveRange(200, _messages.Count - 200);
            }
            Broadcast("message:new", msg);
            return msg;
        }

        private List<Dictionary<string, object>> GetMessagesSnapshot()
        {
            lock (_msgLock) { return new List<Dictionary<string, object>>(_messages); }
        }

        // ===== Peers Merging & Target Resolution =====
        public List<PeerDevice> GetMergedPeers()
        {
            var map = new Dictionary<string, PeerDevice>();
            foreach (var p in Discovery.GetPeers())
            {
                map[p.deviceId] = new PeerDevice
                {
                    deviceId = p.deviceId,
                    deviceName = p.deviceName,
                    platform = p.platform,
                    ip = p.ip,
                    port = p.port,
                    requirePin = p.requirePin,
                    requireConfirm = p.requireConfirm,
                    connected = false,
                    via = p.via ?? "udp",
                    source = p.source ?? "udp",
                    lastSeen = p.lastSeen
                };
            }

            foreach (var ws in _wsClients.Keys.ToArray())
            {
                if (ws.Closed || ws.Role == "desktop") continue;
                PeerDevice existing;
                map.TryGetValue(ws.DeviceId, out existing);

                // Collapse any existing entry matching this same physical device (whether discovery-only or older WS)
                foreach (var kv in map.ToArray())
                {
                    if (kv.Key == ws.DeviceId) continue;
                    bool sameIp = !string.IsNullOrEmpty(ws.Ip) && kv.Value.ip == ws.Ip && kv.Value.platform == ws.Platform && kv.Value.deviceName == ws.DeviceName;
                    bool sameNameDisc = !kv.Value.connected && !string.IsNullOrEmpty(ws.DeviceName) && kv.Value.deviceName == ws.DeviceName && kv.Value.platform == ws.Platform;
                    if (sameIp || sameNameDisc)
                    {
                        if (existing == null) existing = kv.Value;
                        map.Remove(kv.Key);
                    }
                }

                map[ws.DeviceId] = new PeerDevice
                {
                    deviceId = ws.DeviceId,
                    deviceName = ws.DeviceName,
                    platform = ws.Platform,
                    ip = !string.IsNullOrEmpty(ws.Ip) ? ws.Ip : (existing != null ? existing.ip : ""),
                    port = existing != null ? existing.port : 0,
                    requirePin = existing != null && existing.requirePin,
                    requireConfirm = existing != null && existing.requireConfirm,
                    connected = true,
                    via = existing != null ? "udp+ws" : "ws",
                    source = existing != null ? existing.source : "ws",
                    lastSeen = Helpers.NowMs()
                };
            }

            return map.Values.OrderByDescending(p => p.connected).ThenBy(p => p.deviceName).ToList();
        }

        private List<PeerDevice> ResolveHttpTargetPeers(List<string> targetIds)
        {
            var all = GetMergedPeers();
            bool sendAll = targetIds == null || targetIds.Count == 0 || targetIds.Contains("all");
            return all.Where(p =>
            {
                // HTTP P2P targets are discovered peers that have an IP + port AND are NOT solely a phone WS browser session
                if (string.IsNullOrEmpty(p.ip) || p.port <= 0) return false;
                if (p.connected && p.platform != "windows") return false; // WS-connected HarmonyOS already gets WS broadcast
                if (sendAll) return p.platform == "windows"; // "all" includes all Windows PCs + all WS peers!
                return targetIds.Contains(p.deviceId);
            }).ToList();
        }

        private List<string> ResolveWsTargetIds(List<string> targetIds)
        {
            if (targetIds == null || targetIds.Count == 0 || targetIds.Contains("all"))
                return new List<string> { "all" };
            var wsPeers = new HashSet<string>(_wsClients.Keys.Where(w => !w.Closed && w.Role != "desktop").Select(w => w.DeviceId));
            return targetIds.Where(id => wsPeers.Contains(id)).ToList();
        }

        // ===== Programmatic Actions (Tray / Hotkey / Explorer Context Menu) =====
        public async Task SendLocalTextAsync(string content, List<string> targetIds = null)
        {
            string trimmed = (content ?? "").Trim();
            if (string.IsNullOrEmpty(trimmed)) return;
            AddMessage(new Dictionary<string, object>
            {
                { "type", "text" },
                { "direction", "outbound" },
                { "senderId", Config.deviceId },
                { "senderName", Config.deviceName },
                { "platform", "windows" },
                { "content", trimmed }
            });
            var httpPeers = ResolveHttpTargetPeers(targetIds);
            if (httpPeers.Count > 0)
                await Pusher.PushTextToHttpPeersAsync(httpPeers, trimmed);
        }

        public async Task SendLocalImageBytesAsync(byte[] pngBytes, string rawName, List<string> targetIds = null)
        {
            var tup = Helpers.GetUniqueFilePath(GetImagesDir(), rawName);
            File.WriteAllBytes(tup.Item1, pngBytes);
            var media = RegisterMedia(tup.Item1, tup.Item2, "image/png", pngBytes.Length);
            AddMessage(new Dictionary<string, object>
            {
                { "type", "image" },
                { "direction", "outbound" },
                { "senderId", Config.deviceId },
                { "senderName", Config.deviceName },
                { "platform", "windows" },
                { "mediaId", media.id },
                { "fileName", media.fileName },
                { "mime", media.mime },
                { "size", pngBytes.Length },
                { "url", "/api/media/" + media.id },
                { "savedPath", tup.Item1 }
            });
            var httpPeers = ResolveHttpTargetPeers(targetIds);
            if (httpPeers.Count > 0)
                await Pusher.PushImageToHttpPeersAsync(httpPeers, tup.Item1, tup.Item2, "image/png");
        }

        public async Task<Dictionary<string, object>> SendLocalPathsMultiPeerAsync(List<string> paths, List<string> targetIds, string targetLabel = "已选设备")
        {
            var expanded = Helpers.ExpandLocalPaths(paths);
            if (expanded.Count == 0) return null;

            // Register media once for zero-copy sharing
            foreach (var f in expanded)
            {
                var m = RegisterMedia(f.savedPath, f.name, f.mime, f.size, f.relativePath);
                f.mediaId = m.id;
            }

            var wsTargets = ResolveWsTargetIds(targetIds);
            var httpPeers = ResolveHttpTargetPeers(targetIds);
            bool hasWsClients = _wsClients.Keys.Any(w => !w.Closed && w.Role != "desktop");

            TransferRecord wsTx = null;
            // 1. Dispatch to WS-connected HarmonyOS / Web peers (or share pool if no HTTP peers selected)
            if ((wsTargets.Count > 0 && hasWsClients) || httpPeers.Count == 0)
            {
                wsTx = CreateOutboundTransferRecord(
                    wsTargets.Count == 1 ? wsTargets[0] : "all",
                    httpPeers.Count > 0 ? "已连接手机设备" : targetLabel,
                    expanded,
                    true);
                wsTx.status = "waiting_peer";
                EmitTransferUpdate(wsTx);
                RecordTransferMessage(wsTx);
                foreach (var tid in (wsTargets.Count > 0 ? wsTargets : new List<string> { "all" }))
                    BroadcastToTargetPeer(tid, "transfer:incoming", SerializeTransfer(wsTx));
            }

            // 2. Dispatch in PARALLEL to every selected Windows / HTTP peer!
            var pushResults = new List<PeerPushResult>();
            if (httpPeers.Count > 0)
            {
                if (wsTx == null)
                {
                    // Record outbound message card once in feed
                    var feedTx = CreateOutboundTransferRecord("multi", string.Join(", ", httpPeers.Select(p => p.deviceName)), expanded, true);
                    RecordTransferMessage(feedTx);
                    TransferRecord tmp;
                    _transfers.TryRemove(feedTx.transferId, out tmp);
                }

                var tasks = httpPeers.Select(peer =>
                {
                    var clonedFiles = expanded.Select((f, idx) => new TransferFileItem
                    {
                        index = idx,
                        name = f.name,
                        relativePath = f.relativePath,
                        savedName = f.savedName,
                        savedPath = f.savedPath,
                        size = f.size,
                        mime = f.mime,
                        status = "queued",
                        mediaId = f.mediaId
                    }).ToList();
                    var tracker = CreateOutboundTransferRecord(peer.deviceId, peer.deviceName, clonedFiles, true);
                    tracker.status = "waiting_peer";
                    EmitTransferUpdate(tracker);
                    return Pusher.PushFilesToSingleHttpPeerAsync(peer, clonedFiles, tracker);
                }).ToArray();

                pushResults = (await Task.WhenAll(tasks)).ToList();
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "zeroCopy", true },
                { "fileCount", expanded.Count },
                { "totalSize", expanded.Sum(f => f.size) },
                { "httpPeerCount", httpPeers.Count },
                { "results", pushResults },
                { "transfer", wsTx != null ? SerializeTransfer(wsTx) : null }
            };
        }

        // ===== WebSocket Broadcast Helpers =====
        public void Broadcast(string ev, object data)
        {
            string json = JsonUtil.Serialize(new Dictionary<string, object> { { "event", ev }, { "data", data } });
            foreach (var ws in _wsClients.Keys.ToArray())
                if (!ws.Closed) ws.SendTextAsync(json);
        }

        public void BroadcastToLocal(string ev, object data)
        {
            string json = JsonUtil.Serialize(new Dictionary<string, object> { { "event", ev }, { "data", data } });
            foreach (var ws in _wsClients.Keys.ToArray())
                if (!ws.Closed && ws.Role == "desktop") ws.SendTextAsync(json);
        }

        public void BroadcastToTargetPeer(string targetId, string ev, object data)
        {
            string json = JsonUtil.Serialize(new Dictionary<string, object> { { "event", ev }, { "data", data } });
            foreach (var ws in _wsClients.Keys.ToArray())
            {
                if (ws.Closed || ws.Role == "desktop") continue;
                if (string.IsNullOrEmpty(targetId) || targetId == "all" || ws.DeviceId == targetId)
                    ws.SendTextAsync(json);
            }
        }

        public void BroadcastPeers() { Broadcast("peers:update", GetMergedPeers()); }
        public void EmitTransferUpdate(TransferRecord t) { Broadcast("transfer:update", SerializeTransfer(t)); }

        // ===== Transfer Helpers =====
        private TransferRecord CreateOutboundTransferRecord(string targetId, string targetName, List<TransferFileItem> files, bool zeroCopy)
        {
            var t = new TransferRecord
            {
                transferId = "tx-" + Helpers.RandomHex(6),
                uploadToken = "out-" + Helpers.RandomHex(8),
                direction = "outbound",
                zeroCopy = zeroCopy,
                status = zeroCopy ? "waiting_peer" : "staging",
                senderId = Config.deviceId,
                senderName = Config.deviceName,
                platform = "windows",
                targetDeviceId = targetId,
                targetDeviceName = targetName,
                files = files,
                totalSize = files.Sum(f => f.size),
                createdAt = Helpers.NowMs(),
                updatedAt = Helpers.NowMs(),
                startedAt = Helpers.NowMs()
            };
            _transfers[t.transferId] = t;
            return t;
        }

        public Dictionary<string, object> SerializeTransfer(TransferRecord t)
        {
            double pct = t.totalSize > 0
                ? Math.Min(100.0, Math.Round((t.transferredBytes / (double)t.totalSize) * 1000.0) / 10.0)
                : (t.status == "completed" ? 100.0 : 0.0);
            return new Dictionary<string, object>
            {
                { "transferId", t.transferId },
                { "direction", t.direction },
                { "status", t.status },
                { "senderId", t.senderId },
                { "senderName", t.senderName },
                { "platform", t.platform },
                { "targetDeviceId", t.targetDeviceId },
                { "targetDeviceName", t.targetDeviceName },
                { "zeroCopy", t.zeroCopy },
                { "totalSize", t.totalSize },
                { "transferredBytes", t.transferredBytes },
                { "percent", pct },
                { "speedBps", t.speedBps },
                { "etaSeconds", t.etaSeconds },
                { "error", t.error },
                { "createdAt", t.createdAt },
                { "updatedAt", t.updatedAt },
                { "files", t.files.Select((f, idx) => new Dictionary<string, object>
                {
                    { "index", idx },
                    { "name", f.name },
                    { "relativePath", f.relativePath ?? "" },
                    { "savedName", f.savedName ?? f.name },
                    { "size", f.size },
                    { "mime", f.mime },
                    { "isImage", Helpers.IsImage(f.name, f.mime) },
                    { "previewKind", Helpers.GetPreviewKind(f.name, f.mime) },
                    { "transferredBytes", f.transferredBytes },
                    { "status", f.status },
                    { "mediaId", f.mediaId },
                    { "downloadUrl", !string.IsNullOrEmpty(f.mediaId) ? ("/api/media/" + f.mediaId) : string.Format("/api/transfer/{0}/download/{1}", t.transferId, idx) }
                }).ToList() }
            };
        }

        private void RecordTransferMessage(TransferRecord t)
        {
            bool singleImg = t.files.Count == 1 &&
                string.IsNullOrEmpty(Helpers.SanitizeRelativeDir(t.files[0].relativePath)) &&
                Helpers.IsImage(t.files[0].name, t.files[0].mime);

            var msg = new Dictionary<string, object>
            {
                { "type", singleImg ? "image" : "file" },
                { "direction", t.direction },
                { "senderId", t.senderId },
                { "senderName", t.senderName },
                { "platform", t.platform },
                { "transferId", t.transferId },
                { "zeroCopy", t.zeroCopy },
                { "totalSize", t.totalSize },
                { "files", t.files.Select((f, idx) => new Dictionary<string, object>
                {
                    { "index", idx },
                    { "name", f.savedName ?? f.name },
                    { "relativePath", f.relativePath ?? "" },
                    { "size", f.size },
                    { "mime", f.mime },
                    { "isImage", Helpers.IsImage(f.name, f.mime) },
                    { "previewKind", Helpers.GetPreviewKind(f.name, f.mime) },
                    { "mediaId", f.mediaId },
                    { "url", !string.IsNullOrEmpty(f.mediaId) ? ("/api/media/" + f.mediaId) : string.Format("/api/transfer/{0}/download/{1}", t.transferId, idx) }
                }).ToList() }
            };

            if (singleImg)
            {
                msg["mediaId"] = t.files[0].mediaId;
                msg["fileName"] = t.files[0].savedName ?? t.files[0].name;
                msg["size"] = t.files[0].size;
                msg["url"] = "/api/media/" + t.files[0].mediaId;
            }
            AddMessage(msg);
        }

        private List<Dictionary<string, object>> GetActiveTransfers()
        {
            return _transfers.Values.OrderByDescending(t => t.createdAt).Take(40).Select(SerializeTransfer).ToList();
        }

        private List<Dictionary<string, object>> GetRememberedPeersSafe()
        {
            return (Config.rememberedPeers ?? new List<RememberedPeer>()).Select(p => new Dictionary<string, object>
            {
                { "deviceId", p.deviceId },
                { "deviceName", p.deviceName },
                { "platform", p.platform },
                { "lastSeen", p.lastSeen }
            }).ToList();
        }

        // ===== Raw HTTP/1.1 + WebSocket Connection Loop =====
        private async Task AcceptLoop(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    var tcp = await _listener.AcceptTcpClientAsync();
                    tcp.NoDelay = true;
                    tcp.ReceiveBufferSize = 2 * 1024 * 1024;
                    tcp.SendBufferSize = 2 * 1024 * 1024;
                    Task.Run(() => HandleTcpClientAsync(tcp));
                }
                catch
                {
                    if (ct.IsCancellationRequested) break;
                }
            }
        }

        private async Task HandleTcpClientAsync(TcpClient tcp)
        {
            bool keepOpen = false;
            try
            {
                var stream = tcp.GetStream();
                var remoteEp = tcp.Client.RemoteEndPoint as IPEndPoint;
                string remoteIp = remoteEp != null ? remoteEp.Address.ToString() : "127.0.0.1";
                if (remoteIp.StartsWith("::ffff:")) remoteIp = remoteIp.Substring(7);
                bool isLocal = remoteIp == "127.0.0.1" || remoteIp == "::1";

                // Read HTTP headers up to \r\n\r\n
                var headerBuf = new MemoryStream();
                var tmp = new byte[4096];
                int headerEnd = -1;
                byte[] leftover = null;

                while (headerEnd < 0)
                {
                    int n = await stream.ReadAsync(tmp, 0, tmp.Length);
                    if (n <= 0) return;
                    headerBuf.Write(tmp, 0, n);
                    var arr = headerBuf.ToArray();
                    headerEnd = FindHeaderEnd(arr);
                    if (headerEnd >= 0)
                    {
                        int bodyStart = headerEnd + 4;
                        if (bodyStart < arr.Length)
                        {
                            leftover = new byte[arr.Length - bodyStart];
                            Buffer.BlockCopy(arr, bodyStart, leftover, 0, leftover.Length);
                        }
                        break;
                    }
                    if (headerBuf.Length > 65536) return;
                }

                string headerText = Encoding.UTF8.GetString(headerBuf.ToArray(), 0, headerEnd);
                var lines = headerText.Split(new[] { "\r\n" }, StringSplitOptions.None);
                if (lines.Length == 0) return;
                var reqParts = lines[0].Split(' ');
                if (reqParts.Length < 2) return;
                string method = reqParts[0].ToUpperInvariant();
                string rawUrl = reqParts[1];

                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 1; i < lines.Length; i++)
                {
                    int colon = lines[i].IndexOf(':');
                    if (colon > 0)
                        headers[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim();
                }

                // WebSocket Upgrade?
                string upgrade;
                if (method == "GET" && headers.TryGetValue("Upgrade", out upgrade) &&
                    upgrade.Equals("websocket", StringComparison.OrdinalIgnoreCase))
                {
                    keepOpen = true;
                    await HandleWebSocketAsync(tcp, stream, rawUrl, headers, remoteIp, isLocal);
                    return;
                }

                await HandleHttpRequestAsync(stream, method, rawUrl, headers, leftover ?? new byte[0], remoteIp, isLocal);
            }
            catch { }
            finally
            {
                if (!keepOpen)
                    try { tcp.Close(); } catch { }
            }
        }

        private static int FindHeaderEnd(byte[] buf)
        {
            for (int i = 0; i <= buf.Length - 4; i++)
                if (buf[i] == 13 && buf[i + 1] == 10 && buf[i + 2] == 13 && buf[i + 3] == 10)
                    return i;
            return -1;
        }

        private static Dictionary<string, string> ParseQuery(string query)
        {
            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(query)) return dict;
            string q = query.StartsWith("?") ? query.Substring(1) : query;
            foreach (var part in q.Split('&'))
            {
                if (string.IsNullOrEmpty(part)) continue;
                int eq = part.IndexOf('=');
                if (eq >= 0)
                    dict[Uri.UnescapeDataString(part.Substring(0, eq))] = Uri.UnescapeDataString(part.Substring(eq + 1).Replace('+', ' '));
                else
                    dict[Uri.UnescapeDataString(part)] = "";
            }
            return dict;
        }

        private static string GetHeader(Dictionary<string, string> h, string key, string def = "")
        {
            string v;
            return h.TryGetValue(key, out v) ? v : def;
        }

        private async Task<byte[]> ReadBodyBytesAsync(NetworkStream stream, Dictionary<string, string> headers, byte[] leftover, int maxBytes = 8 * 1024 * 1024)
        {
            long contentLen = 0;
            long.TryParse(GetHeader(headers, "Content-Length", "0"), out contentLen);
            if (contentLen <= 0) return leftover;
            if (contentLen > maxBytes) throw new Exception("请求体过大");

            var ms = new MemoryStream((int)contentLen);
            if (leftover.Length > 0) ms.Write(leftover, 0, Math.Min(leftover.Length, (int)contentLen));
            var buf = new byte[65536];
            while (ms.Length < contentLen)
            {
                int need = (int)Math.Min(buf.Length, contentLen - ms.Length);
                int n = await stream.ReadAsync(buf, 0, need);
                if (n <= 0) break;
                ms.Write(buf, 0, n);
            }
            return ms.ToArray();
        }

        private async Task<long> StreamBodyToFileAsync(
            NetworkStream stream, Dictionary<string, string> headers, byte[] leftover,
            FileStream outStream, Action<long> onChunk, Func<bool> isCancelled)
        {
            long contentLen = -1;
            if (headers.ContainsKey("Content-Length"))
                long.TryParse(headers["Content-Length"], out contentLen);
            bool chunked = GetHeader(headers, "Transfer-Encoding").IndexOf("chunked", StringComparison.OrdinalIgnoreCase) >= 0;

            long written = 0;
            if (chunked)
            {
                // Simple chunked reader over buffered stream
                var reader = new PrefixedStream(leftover, stream);
                while (true)
                {
                    string lenLine = await ReadLineAsciiAsync(reader);
                    if (lenLine == null) break;
                    int semi = lenLine.IndexOf(';');
                    if (semi >= 0) lenLine = lenLine.Substring(0, semi);
                    int chunkSize = Convert.ToInt32(lenLine.Trim(), 16);
                    if (chunkSize == 0) { await ReadLineAsciiAsync(reader); break; }
                    int rem = chunkSize;
                    var buf = new byte[131072];
                    while (rem > 0)
                    {
                        if (isCancelled != null && isCancelled()) throw new OperationCanceledException("已取消");
                        int n = await reader.ReadAsync(buf, 0, Math.Min(buf.Length, rem));
                        if (n <= 0) throw new IOException("连接中断");
                        await outStream.WriteAsync(buf, 0, n);
                        written += n;
                        rem -= n;
                        if (onChunk != null) onChunk(n);
                    }
                    await ReadLineAsciiAsync(reader); // trailing CRLF
                }
                return written;
            }

            if (leftover.Length > 0)
            {
                int take = contentLen >= 0 ? (int)Math.Min(leftover.Length, contentLen) : leftover.Length;
                await outStream.WriteAsync(leftover, 0, take);
                written += take;
                if (onChunk != null) onChunk(take);
            }

            var rbuf = new byte[1048576];
            while (contentLen < 0 || written < contentLen)
            {
                if (isCancelled != null && isCancelled()) throw new OperationCanceledException("已取消");
                int need = contentLen >= 0 ? (int)Math.Min(rbuf.Length, contentLen - written) : rbuf.Length;
                int n = await stream.ReadAsync(rbuf, 0, need);
                if (n <= 0)
                {
                    if (contentLen >= 0 && written < contentLen) throw new IOException("连接中断（已保留断点，可继续续传）");
                    break;
                }
                await outStream.WriteAsync(rbuf, 0, n);
                written += n;
                if (onChunk != null) onChunk(n);
            }
            return written;
        }

        private class PrefixedStream : Stream
        {
            private readonly byte[] _prefix;
            private int _pos;
            private readonly Stream _inner;
            public PrefixedStream(byte[] prefix, Stream inner) { _prefix = prefix ?? new byte[0]; _inner = inner; }
            public override int Read(byte[] buffer, int offset, int count)
            {
                if (_pos < _prefix.Length)
                {
                    int take = Math.Min(count, _prefix.Length - _pos);
                    Buffer.BlockCopy(_prefix, _pos, buffer, offset, take);
                    _pos += take;
                    return take;
                }
                return _inner.Read(buffer, offset, count);
            }
            public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct)
            {
                if (_pos < _prefix.Length)
                {
                    int take = Math.Min(count, _prefix.Length - _pos);
                    Buffer.BlockCopy(_prefix, _pos, buffer, offset, take);
                    _pos += take;
                    return take;
                }
                return await _inner.ReadAsync(buffer, offset, count, ct);
            }
            public override bool CanRead { get { return true; } }
            public override bool CanSeek { get { return false; } }
            public override bool CanWrite { get { return false; } }
            public override long Length { get { throw new NotSupportedException(); } }
            public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
            public override void Flush() { }
            public override long Seek(long o, SeekOrigin or) { throw new NotSupportedException(); }
            public override void SetLength(long v) { throw new NotSupportedException(); }
            public override void Write(byte[] b, int o, int c) { throw new NotSupportedException(); }
        }

        private static async Task<string> ReadLineAsciiAsync(Stream s)
        {
            var sb = new StringBuilder();
            var b = new byte[1];
            while (true)
            {
                int n = await s.ReadAsync(b, 0, 1);
                if (n <= 0) return sb.Length > 0 ? sb.ToString() : null;
                if (b[0] == '\n') break;
                if (b[0] != '\r') sb.Append((char)b[0]);
            }
            return sb.ToString();
        }

        private async Task SendRawResponseAsync(NetworkStream stream, int status, string reason, string contentType, byte[] body, Dictionary<string, string> extraHeaders = null)
        {
            var sb = new StringBuilder();
            sb.AppendFormat("HTTP/1.1 {0} {1}\r\n", status, reason);
            sb.AppendFormat("Content-Type: {0}\r\n", contentType);
            sb.AppendFormat("Content-Length: {0}\r\n", body.Length);
            sb.Append("Access-Control-Allow-Origin: *\r\n");
            sb.Append("Access-Control-Allow-Headers: Content-Type, X-LanDrop-Token, X-LanDrop-Pin, X-Upload-Token, X-Upload-Offset, X-Upload-Final, X-File-Name, X-Mime-Type, X-Sender-Id, X-Sender-Name, X-Platform\r\n");
            sb.Append("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n");
            sb.Append("Cache-Control: no-store\r\n");
            sb.Append("Connection: close\r\n");
            if (extraHeaders != null)
                foreach (var kv in extraHeaders) sb.AppendFormat("{0}: {1}\r\n", kv.Key, kv.Value);
            sb.Append("\r\n");
            var head = Encoding.UTF8.GetBytes(sb.ToString());
            await stream.WriteAsync(head, 0, head.Length);
            if (body.Length > 0) await stream.WriteAsync(body, 0, body.Length);
        }

        private Task SendJsonAsync(NetworkStream stream, int status, object data)
        {
            string reason = status == 200 ? "OK" : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : status == 400 ? "Bad Request" : "Error";
            return SendRawResponseAsync(stream, status, reason, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(JsonUtil.Serialize(data)));
        }

        private async Task StreamFileWithRangeAsync(NetworkStream stream, Dictionary<string, string> headers, string filePath, string fileName, string mime, bool forceDownload)
        {
            if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
            {
                await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "文件不存在或已被移除" } });
                return;
            }
            var fi = new FileInfo(filePath);
            long total = fi.Length;
            string encName = Uri.EscapeDataString(fileName);
            string disp = forceDownload
                ? string.Format("attachment; filename=\"download\"; filename*=UTF-8''{0}", encName)
                : string.Format("inline; filename=\"file\"; filename*=UTF-8''{0}", encName);

            long start = 0, end = total - 1;
            int status = 200;
            string range = GetHeader(headers, "Range");
            if (!string.IsNullOrEmpty(range) && range.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase))
            {
                var parts = range.Substring(6).Split('-');
                if (long.TryParse(parts[0], out start))
                {
                    if (parts.Length > 1 && !string.IsNullOrEmpty(parts[1])) long.TryParse(parts[1], out end);
                    else end = total - 1;
                    if (start < 0 || start >= total || end >= total || start > end)
                    {
                        await SendRawResponseAsync(stream, 416, "Range Not Satisfiable", "text/plain", new byte[0],
                            new Dictionary<string, string> { { "Content-Range", "bytes */" + total } });
                        return;
                    }
                    status = 206;
                }
            }

            long length = total == 0 ? 0 : (end - start + 1);
            var sb = new StringBuilder();
            sb.AppendFormat("HTTP/1.1 {0} {1}\r\n", status, status == 206 ? "Partial Content" : "OK");
            sb.AppendFormat("Content-Type: {0}\r\n", string.IsNullOrEmpty(mime) ? Helpers.GuessMime(fileName) : mime);
            sb.AppendFormat("Content-Length: {0}\r\n", length);
            sb.AppendFormat("Content-Disposition: {0}\r\n", disp);
            sb.Append("Accept-Ranges: bytes\r\n");
            if (status == 206) sb.AppendFormat("Content-Range: bytes {0}-{1}/{2}\r\n", start, end, total);
            sb.Append("Access-Control-Allow-Origin: *\r\n");
            sb.Append("Connection: close\r\n\r\n");

            var head = Encoding.UTF8.GetBytes(sb.ToString());
            await stream.WriteAsync(head, 0, head.Length);

            if (length > 0)
            {
                using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 1048576, FileOptions.SequentialScan))
                {
                    if (start > 0) fs.Seek(start, SeekOrigin.Begin);
                    var buf = new byte[1048576];
                    long rem = length;
                    while (rem > 0)
                    {
                        int n = await fs.ReadAsync(buf, 0, (int)Math.Min(buf.Length, rem));
                        if (n <= 0) break;
                        await stream.WriteAsync(buf, 0, n);
                        rem -= n;
                    }
                }
            }
        }

        private bool IsAuthorized(Dictionary<string, string> headers, Dictionary<string, string> query, bool isLocal)
        {
            if (isLocal) return true;
            string token = GetHeader(headers, "X-LanDrop-Token");
            if (string.IsNullOrEmpty(token) && query.ContainsKey("token")) token = query["token"];
            if (!string.IsNullOrEmpty(token) && (token == LocalAdminToken || _sessions.ContainsKey(token))) return true;
            if (!Config.requirePin) return true;
            string pin = GetHeader(headers, "X-LanDrop-Pin");
            if (string.IsNullOrEmpty(pin) && query.ContainsKey("pin")) pin = query["pin"];
            return !string.IsNullOrEmpty(pin) && pin == Config.pin;
        }

        // ===== HTTP Router =====
        private async Task HandleHttpRequestAsync(
            NetworkStream stream, string method, string rawUrl,
            Dictionary<string, string> headers, byte[] leftover, string remoteIp, bool isLocal)
        {
            if (method == "OPTIONS")
            {
                await SendRawResponseAsync(stream, 204, "No Content", "text/plain", new byte[0]);
                return;
            }

            int qIdx = rawUrl.IndexOf('?');
            string pathname = qIdx >= 0 ? rawUrl.Substring(0, qIdx) : rawUrl;
            var query = qIdx >= 0 ? ParseQuery(rawUrl.Substring(qIdx)) : new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string errMsg = null;

            try
            {
                // Static Web Pages
                if (method == "GET" && !pathname.StartsWith("/api/"))
                {
                    string rel = pathname;
                    if (rel == "/" || rel == "") rel = "/index.html";
                    if (rel == "/m" || rel == "/mobile") rel = "/mobile.html";
                    if (rel == "/p" || rel == "/pickup") rel = "/pickup.html";
                    string safeRel = rel.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
                    string full = Path.GetFullPath(Path.Combine(PublicDir, safeRel));
                    if (!full.StartsWith(PublicDir, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
                    {
                        await SendRawResponseAsync(stream, 404, "Not Found", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Not Found"));
                        return;
                    }
                    await SendRawResponseAsync(stream, 200, "OK", Helpers.GuessMime(full), File.ReadAllBytes(full));
                    return;
                }

                // Public Pickup Code GET
                var pkInfoM = Regex.Match(pathname, @"^/api/pickup/(\d{4,6})$");
                if (method == "GET" && pkInfoM.Success)
                {
                    PickupRecord pk;
                    if (!_pickups.TryGetValue(pkInfoM.Groups[1].Value, out pk))
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "取件码不存在或已失效" } });
                        return;
                    }
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "pickup", pk } });
                    return;
                }

                var pkDlM = Regex.Match(pathname, @"^/api/pickup/(\d{4,6})/download/(\d+)$");
                if (method == "GET" && pkDlM.Success)
                {
                    PickupRecord pk;
                    int idx = int.Parse(pkDlM.Groups[2].Value);
                    if (!_pickups.TryGetValue(pkDlM.Groups[1].Value, out pk) || idx < 0 || idx >= pk.files.Count)
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "取件码无效" } });
                        return;
                    }
                    MediaRecord m;
                    if (!_media.TryGetValue(pk.files[idx].mediaId, out m))
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "文件已被移除" } });
                        return;
                    }
                    bool forceDl = !(query.ContainsKey("inline") && query["inline"] == "1");
                    await StreamFileWithRangeAsync(stream, headers, m.filePath, m.fileName, m.mime, forceDl);
                    return;
                }

                // /api/info
                if (method == "GET" && pathname == "/api/info")
                {
                    string ip = NetworkUtil.GetPrimaryIp(Config.selectedIp);
                    var resp = new Dictionary<string, object>
                    {
                        { "deviceId", Config.deviceId },
                        { "deviceName", Config.deviceName },
                        { "platform", "windows" },
                        { "engine", "native" },
                        { "ip", ip },
                        { "port", Config.port },
                        { "discoveryPort", Config.discoveryPort },
                        { "requirePin", Config.requirePin },
                        { "requireConfirm", Config.requireConfirm },
                        { "autoSaveImages", Config.autoSaveImages },
                        { "autoCopyText", Config.autoCopyText },
                        { "hotkeySendClipboard", Config.hotkeySendClipboard },
                        { "contextMenuEnabled", Config.contextMenuEnabled },
                        { "url", string.Format("http://{0}:{1}", ip, Config.port) },
                        { "pickupUrl", string.Format("http://{0}:{1}/p", ip, Config.port) },
                        { "mobileUrl", string.Format("http://{0}:{1}/m{2}", ip, Config.port, Config.requirePin ? ("?pin=" + Config.pin) : "") }
                    };
                    if (isLocal)
                    {
                        resp["saveDir"] = Config.saveDir;
                        resp["pin"] = Config.pin;
                        resp["localToken"] = LocalAdminToken;
                        resp["interfaces"] = NetworkUtil.GetInterfaces();
                        resp["rememberedPeers"] = GetRememberedPeersSafe();
                        resp["pickups"] = _pickups.Values.OrderByDescending(p => p.createdAt).ToList();
                    }
                    await SendJsonAsync(stream, 200, resp);
                    return;
                }

                // /api/pair
                if (method == "POST" && pathname == "/api/pair")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string pin = JsonUtil.GetStr(body, "pin").Trim();
                    string tok = JsonUtil.GetStr(body, "token").Trim();
                    string devId = JsonUtil.GetStr(body, "deviceId", "dev-" + Helpers.RandomHex(5));
                    string devName = JsonUtil.GetStr(body, "deviceName", "鸿蒙设备");
                    string platform = JsonUtil.GetStr(body, "platform", "harmonyos");

                    RememberedPeer existingSess;
                    if (!string.IsNullOrEmpty(tok) && _sessions.TryGetValue(tok, out existingSess))
                    {
                        existingSess.deviceName = devName;
                        existingSess.platform = platform;
                        existingSess.lastSeen = Helpers.NowMs();
                        ConfigManager.Save(Config);
                        await SendJsonAsync(stream, 200, new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "reconnected", true },
                            { "token", tok },
                            { "deviceId", existingSess.deviceId },
                            { "server", new Dictionary<string, object>
                            {
                                { "deviceId", Config.deviceId },
                                { "deviceName", Config.deviceName },
                                { "platform", "windows" },
                                { "requireConfirm", Config.requireConfirm }
                            } }
                        });
                        return;
                    }

                    if (Config.requirePin && pin != Config.pin)
                    {
                        await SendJsonAsync(stream, 403, new Dictionary<string, object> { { "ok", false }, { "error", "PIN_INVALID" }, { "message", "配对码错误，请核对电脑端显示的 4 位 PIN 码" } });
                        return;
                    }

                    var old = Config.rememberedPeers.FirstOrDefault(p => p.deviceId == devId);
                    string newToken = old != null && !string.IsNullOrEmpty(old.token) ? old.token : ("st-" + Helpers.RandomHex(16));
                    var entry = new RememberedPeer
                    {
                        deviceId = devId,
                        deviceName = devName,
                        platform = platform,
                        token = newToken,
                        createdAt = old != null ? old.createdAt : Helpers.NowMs(),
                        lastSeen = Helpers.NowMs()
                    };
                    _sessions[newToken] = entry;
                    if (JsonUtil.GetBool(body, "remember", true))
                    {
                        Config.rememberedPeers.RemoveAll(p => p.deviceId == devId);
                        Config.rememberedPeers.Insert(0, entry);
                        ConfigManager.Save(Config);
                        BroadcastToLocal("trusted:update", GetRememberedPeersSafe());
                    }

                    await SendJsonAsync(stream, 200, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "token", newToken },
                        { "deviceId", devId },
                        { "server", new Dictionary<string, object>
                        {
                            { "deviceId", Config.deviceId },
                            { "deviceName", Config.deviceName },
                            { "platform", "windows" },
                            { "requireConfirm", Config.requireConfirm }
                        } }
                    });
                    return;
                }

                // /api/qr (Localhost)
                if (method == "GET" && pathname == "/api/qr")
                {
                    if (!isLocal) { await SendJsonAsync(stream, 403, new Dictionary<string, object> { { "error", "仅允许本机访问" } }); return; }
                    string ip = query.ContainsKey("ip") && !string.IsNullOrEmpty(query["ip"]) ? query["ip"] : NetworkUtil.GetPrimaryIp(Config.selectedIp);
                    string mobileUrl = string.Format("http://{0}:{1}/m{2}", ip, Config.port, Config.requirePin ? ("?pin=" + Config.pin) : "");
                    string dataUrl = QrCodeGenerator.ToPngDataUrl(mobileUrl, 8, 2);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object>
                    {
                        { "ip", ip },
                        { "port", Config.port },
                        { "pin", Config.pin },
                        { "requirePin", Config.requirePin },
                        { "url", mobileUrl },
                        { "pickupUrl", string.Format("http://{0}:{1}/p", ip, Config.port) },
                        { "dataUrl", dataUrl }
                    });
                    return;
                }

                // /api/discovery/announce (Public mutual announce)
                if (method == "POST" && pathname == "/api/discovery/announce")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string devId = JsonUtil.GetStr(body, "deviceId");
                    if (!string.IsNullOrEmpty(devId))
                    {
                        Discovery.UpsertPeer(new PeerDevice
                        {
                            deviceId = devId,
                            deviceName = JsonUtil.GetStr(body, "deviceName", "局域网设备"),
                            platform = JsonUtil.GetStr(body, "platform", "harmonyos"),
                            ip = JsonUtil.GetStr(body, "ip", remoteIp),
                            port = (int)JsonUtil.GetLong(body, "port", 45889),
                            requirePin = JsonUtil.GetBool(body, "requirePin"),
                            requireConfirm = JsonUtil.GetBool(body, "requireConfirm", true),
                            source = "announce",
                            via = "http"
                        });
                    }
                    await SendJsonAsync(stream, 200, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "deviceId", Config.deviceId },
                        { "deviceName", Config.deviceName },
                        { "platform", "windows" },
                        { "ip", NetworkUtil.GetPrimaryIp(Config.selectedIp) },
                        { "port", Config.port },
                        { "requirePin", Config.requirePin },
                        { "requireConfirm", Config.requireConfirm }
                    });
                    return;
                }

                // /api/discovery/probe (Fresh scan: prunes stale offline devices that didn't respond!)
                if (method == "POST" && pathname == "/api/discovery/probe")
                {
                    long scanStart = Helpers.NowMs();
                    Discovery.Probe();
                    Discovery.BroadcastHello();
                    bool deep = !(query.ContainsKey("deep") && query["deep"] == "0");
                    if (deep) await Discovery.ScanSubnetHttpAsync();
                    else await Task.Delay(350);

                    // Keep only devices that responded during this scan OR are actively WS-connected!
                    var activeWsIds = new HashSet<string>(_wsClients.Keys.Where(w => !w.Closed && w.Role != "desktop").Select(w => w.DeviceId));
                    Discovery.PruneNotSeenSince(scanStart, activeWsIds);
                    BroadcastPeers();
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "peers", GetMergedPeers() } });
                    return;
                }

                // Localhost Native Helper Endpoints
                if (isLocal && method == "POST" && pathname == "/api/peers/add")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string ip = JsonUtil.GetStr(body, "ip").Trim();
                    int port = (int)JsonUtil.GetLong(body, "port", 45889);
                    var peer = await Discovery.ProbeSingleHostAsync(ip, port, 1500);
                    if (peer == null)
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "无法连接到 " + ip + ":" + port + "，请检查 IP 与对方防火墙" } });
                        return;
                    }
                    peer.source = "manual";
                    Discovery.UpsertPeer(peer);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "peer", peer }, { "peers", GetMergedPeers() } });
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/p2p/pair-peer")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string devId = JsonUtil.GetStr(body, "deviceId");
                    string pin = JsonUtil.GetStr(body, "pin");
                    var peer = GetMergedPeers().FirstOrDefault(p => p.deviceId == devId);
                    if (peer == null) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "设备不在线" } }); return; }
                    var pr = await Pusher.PairWithPeerAsync(peer, pin);
                    await SendJsonAsync(stream, pr.ok ? 200 : 403, pr);
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/local/pick-files")
                {
                    var paths = _host != null ? _host.PickFiles() : new List<string>();
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "paths", paths } });
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/local/pick-folder")
                {
                    var paths = _host != null ? _host.PickFolder() : new List<string>();
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "paths", paths } });
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/local/open-external")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string u = JsonUtil.GetStr(body, "url");
                    if (_host != null && (u.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || u.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
                        _host.OpenExternal(u);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true } });
                    return;
                }

                if (isLocal && method == "GET" && pathname == "/api/clipboard")
                {
                    string txt = _host != null ? _host.ReadClipboardText() : "";
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "text", txt } });
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/open-folder")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string mid = JsonUtil.GetStr(body, "mediaId");
                    string target = Config.saveDir;
                    bool sel = false;
                    MediaRecord rec;
                    if (!string.IsNullOrEmpty(mid) && _media.TryGetValue(mid, out rec) && File.Exists(rec.filePath))
                    {
                        target = rec.filePath;
                        sel = true;
                    }
                    Directory.CreateDirectory(Config.saveDir);
                    Process.Start("explorer.exe", sel ? ("/select,\"" + target + "\"") : ("\"" + target + "\""));
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "path", target } });
                    return;
                }

                if (isLocal && method == "POST" && pathname == "/api/settings")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string dn = JsonUtil.GetStr(body, "deviceName").Trim();
                    if (!string.IsNullOrEmpty(dn)) Config.deviceName = dn.Length > 48 ? dn.Substring(0, 48) : dn;
                    if (body.ContainsKey("requirePin")) Config.requirePin = JsonUtil.GetBool(body, "requirePin");
                    if (body.ContainsKey("requireConfirm")) Config.requireConfirm = JsonUtil.GetBool(body, "requireConfirm");
                    if (body.ContainsKey("autoCopyText")) Config.autoCopyText = JsonUtil.GetBool(body, "autoCopyText");
                    if (body.ContainsKey("selectedIp")) Config.selectedIp = JsonUtil.GetStr(body, "selectedIp");
                    string sd = JsonUtil.GetStr(body, "saveDir").Trim();
                    if (!string.IsNullOrEmpty(sd)) { Directory.CreateDirectory(sd); Config.saveDir = sd; }
                    if (body.ContainsKey("contextMenuEnabled") && _host != null)
                        Config.contextMenuEnabled = _host.SetContextMenu(JsonUtil.GetBool(body, "contextMenuEnabled"));
                    if (JsonUtil.GetBool(body, "refreshPin")) Config.pin = Helpers.GeneratePin();
                    ConfigManager.Save(Config);
                    Discovery.BroadcastHello();
                    Broadcast("settings:update", new Dictionary<string, object> { { "deviceName", Config.deviceName } });
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "pin", Config.pin }, { "config", Config } });
                    return;
                }

                var revM = Regex.Match(pathname, @"^/api/trusted-devices/([^/]+)$");
                if (isLocal && method == "DELETE" && revM.Success)
                {
                    string devId = Uri.UnescapeDataString(revM.Groups[1].Value);
                    foreach (var r in Config.rememberedPeers.Where(p => p.deviceId == devId).ToList())
                    {
                        RememberedPeer tmp;
                        _sessions.TryRemove(r.token, out tmp);
                    }
                    Config.rememberedPeers.RemoveAll(p => p.deviceId == devId);
                    byte btmp;
                    _trustedInbound.TryRemove(devId, out btmp);
                    ConfigManager.Save(Config);
                    foreach (var ws in _wsClients.Keys.ToArray())
                        if (ws.DeviceId == devId && ws.Role != "desktop") ws.Close();
                    BroadcastToLocal("trusted:update", GetRememberedPeersSafe());
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "rememberedPeers", GetRememberedPeersSafe() } });
                    return;
                }

                // Pickup Code Create / Delete (Localhost)
                if (isLocal && method == "POST" && pathname == "/api/pickup/create")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    var files = new List<PickupFileEntry>();
                    foreach (var mid in JsonUtil.GetStrList(body, "mediaIds"))
                    {
                        MediaRecord rec;
                        if (_media.TryGetValue(mid, out rec))
                            files.Add(new PickupFileEntry { index = files.Count, name = rec.fileName, relativePath = rec.relativePath, size = rec.size, mime = rec.mime, previewKind = rec.previewKind, mediaId = rec.id });
                    }
                    foreach (var item in Helpers.ExpandLocalPaths(JsonUtil.GetStrList(body, "paths")))
                    {
                        var m = RegisterMedia(item.savedPath, item.name, item.mime, item.size, item.relativePath);
                        files.Add(new PickupFileEntry { index = files.Count, name = item.name, relativePath = item.relativePath, size = item.size, mime = item.mime, previewKind = m.previewKind, mediaId = m.id });
                    }
                    if (files.Count == 0) { await SendJsonAsync(stream, 400, new Dictionary<string, object> { { "error", "没有可生成取件码的文件" } }); return; }
                    string code = Helpers.GeneratePin();
                    while (_pickups.ContainsKey(code)) code = Helpers.GeneratePin();
                    for (int i = 0; i < files.Count; i++) files[i].downloadUrl = string.Format("/api/pickup/{0}/download/{1}", code, i);
                    var pk = new PickupRecord { code = code, createdAt = Helpers.NowMs(), totalSize = files.Sum(f => f.size), files = files };
                    _pickups[code] = pk;
                    BroadcastToLocal("pickups:update", _pickups.Values.OrderByDescending(p => p.createdAt).ToList());
                    string ip = NetworkUtil.GetPrimaryIp(Config.selectedIp);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "pickup", pk }, { "url", string.Format("http://{0}:{1}/p?code={2}", ip, Config.port, code) } });
                    return;
                }

                if (isLocal && method == "DELETE" && pkInfoM.Success)
                {
                    PickupRecord tmp;
                    _pickups.TryRemove(pkInfoM.Groups[1].Value, out tmp);
                    BroadcastToLocal("pickups:update", _pickups.Values.OrderByDescending(p => p.createdAt).ToList());
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true } });
                    return;
                }

                // ===== Auth Gate =====
                if (!IsAuthorized(headers, query, isLocal))
                {
                    await SendJsonAsync(stream, 403, new Dictionary<string, object> { { "error", "PIN_REQUIRED" }, { "message", "请先输入 4 位 PIN 码完成配对" } });
                    return;
                }

                if (method == "GET" && pathname == "/api/peers")
                {
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "peers", GetMergedPeers() } });
                    return;
                }

                if (method == "GET" && pathname == "/api/messages")
                {
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "messages", GetMessagesSnapshot() }, { "transfers", GetActiveTransfers() } });
                    return;
                }

                if (isLocal && method == "DELETE" && pathname == "/api/messages")
                {
                    lock (_msgLock) { _messages.Clear(); }
                    Broadcast("messages:clear", new Dictionary<string, object>());
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true } });
                    return;
                }

                // POST /api/messages/text (supports multi-peer targetDeviceIds when called from desktop!)
                if (method == "POST" && pathname == "/api/messages/text")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    string content = JsonUtil.GetStr(body, "content").Trim();
                    if (string.IsNullOrEmpty(content)) { await SendJsonAsync(stream, 400, new Dictionary<string, object> { { "error", "内容不能为空" } }); return; }

                    bool isRemoteSender = !isLocal || (!string.IsNullOrEmpty(JsonUtil.GetStr(body, "senderId")) && JsonUtil.GetStr(body, "senderId") != Config.deviceId);
                    var msg = AddMessage(new Dictionary<string, object>
                    {
                        { "type", "text" },
                        { "direction", isRemoteSender ? "inbound" : "outbound" },
                        { "senderId", JsonUtil.GetStr(body, "senderId", isLocal ? Config.deviceId : "remote") },
                        { "senderName", JsonUtil.GetStr(body, "senderName", isLocal ? Config.deviceName : "鸿蒙设备") },
                        { "platform", JsonUtil.GetStr(body, "platform", isLocal ? "windows" : "harmonyos") },
                        { "content", content }
                    });

                    List<PeerPushResult> p2pResults = null;
                    if (!isRemoteSender)
                    {
                        var targetIds = JsonUtil.GetStrList(body, "targetDeviceIds");
                        var httpPeers = ResolveHttpTargetPeers(targetIds);
                        if (httpPeers.Count > 0) p2pResults = await Pusher.PushTextToHttpPeersAsync(httpPeers, content);
                    }
                    else if (Config.autoCopyText && _host != null)
                    {
                        _host.OnInboundText(msg["senderName"].ToString(), content);
                    }

                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "message", msg }, { "results", p2pResults } });
                    return;
                }

                // POST /api/messages/image
                if (method == "POST" && pathname == "/api/messages/image")
                {
                    string rawName = Uri.UnescapeDataString(GetHeader(headers, "X-File-Name", "image_" + Helpers.NowMs() + ".png"));
                    string mime = GetHeader(headers, "X-Mime-Type", GetHeader(headers, "Content-Type", Helpers.GuessMime(rawName, "image/png")));
                    string senderId = GetHeader(headers, "X-Sender-Id", isLocal ? Config.deviceId : "remote");
                    string senderName = Uri.UnescapeDataString(GetHeader(headers, "X-Sender-Name", isLocal ? Config.deviceName : "鸿蒙设备"));
                    string platform = GetHeader(headers, "X-Platform", isLocal ? "windows" : "harmonyos");
                    bool isRemoteSender = !isLocal || senderId != Config.deviceId;

                    var tup = Helpers.GetUniqueFilePath(GetImagesDir(), rawName);
                    long bytes;
                    using (var fs = new FileStream(tup.Item1, FileMode.Create, FileAccess.Write, FileShare.None, 131072))
                    {
                        bytes = await StreamBodyToFileAsync(stream, headers, leftover, fs, null, null);
                    }
                    var media = RegisterMedia(tup.Item1, tup.Item2, mime, bytes);
                    var msg = AddMessage(new Dictionary<string, object>
                    {
                        { "type", "image" },
                        { "direction", isRemoteSender ? "inbound" : "outbound" },
                        { "senderId", senderId },
                        { "senderName", senderName },
                        { "platform", platform },
                        { "mediaId", media.id },
                        { "fileName", media.fileName },
                        { "mime", media.mime },
                        { "size", bytes },
                        { "url", "/api/media/" + media.id }
                    });

                    List<PeerPushResult> p2pResults = null;
                    if (!isRemoteSender)
                    {
                        string tHdr = query.ContainsKey("targets") ? query["targets"] : "";
                        var tIds = string.IsNullOrEmpty(tHdr) ? null : tHdr.Split(',').ToList();
                        var httpPeers = ResolveHttpTargetPeers(tIds);
                        if (httpPeers.Count > 0) p2pResults = await Pusher.PushImageToHttpPeersAsync(httpPeers, tup.Item1, tup.Item2, mime);
                    }
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "message", msg }, { "results", p2pResults } });
                    return;
                }

                // GET /api/media/:id
                var mediaM = Regex.Match(pathname, @"^/api/media/([^/]+)$");
                if (method == "GET" && mediaM.Success)
                {
                    MediaRecord rec;
                    if (!_media.TryGetValue(mediaM.Groups[1].Value, out rec))
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "媒体文件不存在" } });
                        return;
                    }
                    bool forceDl = query.ContainsKey("download") && query["download"] == "1";
                    await StreamFileWithRangeAsync(stream, headers, rec.filePath, rec.fileName, rec.mime, forceDl);
                    return;
                }

                // Inbound File Transfer API
                if (method == "POST" && pathname == "/api/transfer/request")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    object filesObj;
                    var rawFiles = (body.TryGetValue("files", out filesObj) && filesObj is object[]) ? (object[])filesObj : new object[0];
                    if (rawFiles.Length == 0) { await SendJsonAsync(stream, 400, new Dictionary<string, object> { { "error", "文件列表不能为空" } }); return; }

                    string senderId = JsonUtil.GetStr(body, "senderId", "remote");
                    string senderName = JsonUtil.GetStr(body, "senderName", "局域网设备");
                    string platform = JsonUtil.GetStr(body, "platform", "harmonyos");

                    var items = new List<TransferFileItem>();
                    for (int i = 0; i < rawFiles.Length; i++)
                    {
                        var fd = rawFiles[i] as Dictionary<string, object> ?? new Dictionary<string, object>();
                        string fname = Helpers.SanitizeFilename(JsonUtil.GetStr(fd, "name", "file_" + (i + 1)));
                        items.Add(new TransferFileItem
                        {
                            index = i,
                            name = fname,
                            relativePath = JsonUtil.GetStr(fd, "relativePath"),
                            size = Math.Max(0, JsonUtil.GetLong(fd, "size", 0)),
                            mime = JsonUtil.GetStr(fd, "mime", Helpers.GuessMime(fname)),
                            status = "queued"
                        });
                    }

                    bool isRemote = !isLocal || senderId != Config.deviceId;
                    bool needConfirm = isRemote && Config.requireConfirm && !_trustedInbound.ContainsKey(senderId);

                    var tx = new TransferRecord
                    {
                        transferId = "tx-" + Helpers.RandomHex(6),
                        uploadToken = "ut-" + Helpers.RandomHex(12),
                        direction = "inbound",
                        status = needConfirm ? "pending" : "accepted",
                        senderId = senderId,
                        senderName = senderName,
                        platform = platform,
                        files = items,
                        totalSize = items.Sum(f => f.size),
                        createdAt = Helpers.NowMs(),
                        updatedAt = Helpers.NowMs()
                    };
                    _transfers[tx.transferId] = tx;

                    if (needConfirm)
                    {
                        BroadcastToLocal("transfer:request", SerializeTransfer(tx));
                        if (_host != null) _host.NotifyBalloon("收到文件传输请求", senderName + " 请求发送 " + items.Count + " 个文件");
                    }
                    EmitTransferUpdate(tx);

                    await SendJsonAsync(stream, 200, new Dictionary<string, object>
                    {
                        { "transferId", tx.transferId },
                        { "status", tx.status },
                        { "uploadToken", tx.uploadToken }
                    });
                    return;
                }

                var stM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/status$");
                if (method == "GET" && stM.Success)
                {
                    TransferRecord tx;
                    if (!_transfers.TryGetValue(stM.Groups[1].Value, out tx)) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "不存在" } }); return; }
                    await SendJsonAsync(stream, 200, SerializeTransfer(tx));
                    return;
                }

                var offM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/file/(\d+)/offset$");
                if (method == "GET" && offM.Success)
                {
                    string partPath = GetPartialPath(offM.Groups[1].Value, int.Parse(offM.Groups[2].Value));
                    long off = File.Exists(partPath) ? new FileInfo(partPath).Length : 0;
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "offset", off } });
                    return;
                }

                var decM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/decision$");
                if (isLocal && method == "POST" && decM.Success)
                {
                    TransferRecord tx;
                    if (!_transfers.TryGetValue(decM.Groups[1].Value, out tx)) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "不存在" } }); return; }
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    if (tx.status == "pending")
                    {
                        if (JsonUtil.GetStr(body, "action") == "accept")
                        {
                            tx.status = "accepted";
                            if (JsonUtil.GetBool(body, "trustDevice")) _trustedInbound[tx.senderId] = 1;
                        }
                        else
                        {
                            tx.status = "rejected";
                            tx.error = "接收方已拒绝此次传输";
                        }
                        tx.updatedAt = Helpers.NowMs();
                        Broadcast("transfer:decision", SerializeTransfer(tx));
                        EmitTransferUpdate(tx);
                    }
                    await SendJsonAsync(stream, 200, SerializeTransfer(tx));
                    return;
                }

                var upM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/file/(\d+)$");
                if (method == "POST" && upM.Success)
                {
                    string tid = upM.Groups[1].Value;
                    int fIdx = int.Parse(upM.Groups[2].Value);
                    TransferRecord tx;
                    if (!_transfers.TryGetValue(tid, out tx)) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "传输任务不存在" } }); return; }
                    string upTok = GetHeader(headers, "X-Upload-Token", query.ContainsKey("uploadToken") ? query["uploadToken"] : "");
                    if (tx.uploadToken != upTok) { await SendJsonAsync(stream, 403, new Dictionary<string, object> { { "error", "无效的上传令牌" } }); return; }
                    if (tx.status == "pending" || tx.status == "rejected" || tx.cancelled) { await SendJsonAsync(stream, 409, new Dictionary<string, object> { { "error", "传输状态不允许上传" } }); return; }
                    if (fIdx < 0 || fIdx >= tx.files.Count) { await SendJsonAsync(stream, 400, new Dictionary<string, object> { { "error", "索引越界" } }); return; }

                    var fRec = tx.files[fIdx];
                    string partPath = GetPartialPath(tid, fIdx);
                    long reqOff = 0;
                    long.TryParse(GetHeader(headers, "X-Upload-Offset", "0"), out reqOff);
                    bool isFinalChunk = GetHeader(headers, "X-Upload-Final", "1") != "0";
                    long existSize = File.Exists(partPath) ? new FileInfo(partPath).Length : 0;
                    bool resuming = reqOff > 0 && reqOff == existSize;
                    if (reqOff > 0 && reqOff != existSize)
                    {
                        await SendJsonAsync(stream, 409, new Dictionary<string, object> { { "error", "分片偏移不匹配" }, { "expectedOffset", existSize } });
                        return;
                    }
                    long fileBytes = resuming ? existSize : 0;
                    long basePrev = tx.files.Where((_, i) => i != fIdx).Sum(f => f.transferredBytes);

                    tx.status = "transferring";
                    tx.error = null;
                    if (tx.startedAt == 0) tx.startedAt = Helpers.NowMs();
                    fRec.status = "transferring";
                    fRec.transferredBytes = fileBytes;

                    long lastEmit = 0;
                    long winBytes = 0;
                    long winTs = Helpers.NowMs();

                    try
                    {
                        using (var fs = new FileStream(partPath, resuming ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.None, 1048576, FileOptions.SequentialScan))
                        {
                            await StreamBodyToFileAsync(stream, headers, leftover, fs, (delta) =>
                            {
                                fileBytes += delta;
                                fRec.transferredBytes = fileBytes;
                                tx.transferredBytes = basePrev + fileBytes;
                                winBytes += delta;
                                long now = Helpers.NowMs();
                                if (now - winTs >= 250)
                                {
                                    tx.speedBps = (long)(winBytes * 1000.0 / (now - winTs));
                                    winBytes = 0;
                                    winTs = now;
                                    long rem = Math.Max(0, tx.totalSize - tx.transferredBytes);
                                    tx.etaSeconds = tx.speedBps > 0 ? (int)Math.Ceiling(rem / (double)tx.speedBps) : 0;
                                }
                                if (now - lastEmit >= 120)
                                {
                                    lastEmit = now;
                                    tx.updatedAt = now;
                                    EmitTransferUpdate(tx);
                                }
                            }, () => tx.cancelled);
                        }
                    }
                    catch (Exception ex)
                    {
                        tx.status = tx.cancelled ? "cancelled" : "paused";
                        tx.error = ex.Message;
                        tx.speedBps = 0;
                        tx.updatedAt = Helpers.NowMs();
                        if (tx.cancelled) try { File.Delete(partPath); } catch { }
                        EmitTransferUpdate(tx);
                    }
                    if (tx.status == "cancelled" || tx.status == "paused")
                    {
                        await SendJsonAsync(stream, 500, new Dictionary<string, object> { { "error", tx.error ?? "上传中断" } });
                        return;
                    }

                    // Intermediate chunk (X-Upload-Final: 0) -> update progress and wait for next chunk!
                    if (!isFinalChunk)
                    {
                        double elapsedNow = Math.Max(0.1, (Helpers.NowMs() - tx.startedAt) / 1000.0);
                        tx.speedBps = (long)(tx.transferredBytes / elapsedNow);
                        tx.updatedAt = Helpers.NowMs();
                        EmitTransferUpdate(tx);
                        await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "partial", true }, { "received", fileBytes } });
                        return;
                    }

                    bool hasFolder = !string.IsNullOrEmpty(fRec.relativePath) && fRec.relativePath.Contains("/");
                    string baseDir = (!hasFolder && Helpers.IsImage(fRec.name, fRec.mime)) ? GetImagesDir() : Config.saveDir;
                    var dest = Helpers.GetUniqueFilePath(baseDir, fRec.name, fRec.relativePath);
                    File.Move(partPath, dest.Item1);

                    fRec.size = fileBytes;
                    fRec.transferredBytes = fileBytes;
                    fRec.status = "completed";
                    fRec.savedPath = dest.Item1;
                    fRec.savedName = dest.Item2;
                    fRec.relativePath = dest.Item3;
                    var media = RegisterMedia(dest.Item1, dest.Item2, fRec.mime, fileBytes, dest.Item3);
                    fRec.mediaId = media.id;

                    tx.transferredBytes = tx.files.Sum(f => f.transferredBytes);
                    if (tx.transferredBytes > tx.totalSize) tx.totalSize = tx.transferredBytes;
                    if (tx.files.All(f => f.status == "completed"))
                    {
                        tx.status = "completed";
                        double elapsed = Math.Max(0.1, (Helpers.NowMs() - tx.startedAt) / 1000.0);
                        tx.speedBps = (long)(tx.transferredBytes / elapsed);
                        tx.etaSeconds = 0;
                        RecordTransferMessage(tx);
                    }
                    tx.updatedAt = Helpers.NowMs();
                    EmitTransferUpdate(tx);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "resumed", resuming }, { "transfer", SerializeTransfer(tx) } });
                    return;
                }

                var canM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/cancel$");
                if (method == "POST" && canM.Success)
                {
                    TransferRecord tx;
                    if (!_transfers.TryGetValue(canM.Groups[1].Value, out tx)) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "不存在" } }); return; }
                    tx.cancelled = true;
                    tx.status = "cancelled";
                    tx.error = "传输已取消";
                    tx.speedBps = 0;
                    tx.updatedAt = Helpers.NowMs();
                    for (int i = 0; i < tx.files.Count; i++)
                        try { File.Delete(GetPartialPath(tx.transferId, i)); } catch { }
                    EmitTransferUpdate(tx);
                    await SendJsonAsync(stream, 200, SerializeTransfer(tx));
                    return;
                }

                var dlM = Regex.Match(pathname, @"^/api/transfer/([^/]+)/download/(\d+)$");
                if (method == "GET" && dlM.Success)
                {
                    TransferRecord tx;
                    int idx = int.Parse(dlM.Groups[2].Value);
                    if (!_transfers.TryGetValue(dlM.Groups[1].Value, out tx) || idx < 0 || idx >= tx.files.Count)
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "文件不存在" } });
                        return;
                    }
                    var f = tx.files[idx];
                    bool forceDl = !(query.ContainsKey("inline") && query["inline"] == "1");
                    await StreamFileWithRangeAsync(stream, headers, f.savedPath, f.name, f.mime, forceDl);
                    return;
                }

                // Outbound Zero-Copy & Multi-Peer Push (Localhost)
                if (isLocal && method == "POST" && pathname == "/api/outbound/create-local")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    var paths = JsonUtil.GetStrList(body, "paths");
                    var targetIds = JsonUtil.GetStrList(body, "targetDeviceIds");
                    if (targetIds.Count == 0)
                    {
                        string single = JsonUtil.GetStr(body, "targetDeviceId", "all");
                        targetIds.Add(single);
                    }
                    string label = JsonUtil.GetStr(body, "targetDeviceName", "已选设备");
                    var result = await SendLocalPathsMultiPeerAsync(paths, targetIds, label);
                    if (result == null) { await SendJsonAsync(stream, 400, new Dictionary<string, object> { { "error", "未找到有效文件" } }); return; }
                    await SendJsonAsync(stream, 200, result);
                    return;
                }

                // Outbound Staged Upload (Browser drag-and-drop fallback + Multi-Peer fan-out!)
                if (isLocal && method == "POST" && pathname == "/api/outbound/create")
                {
                    var body = JsonUtil.ParseDict(Encoding.UTF8.GetString(await ReadBodyBytesAsync(stream, headers, leftover)));
                    object filesObj;
                    var rawFiles = (body.TryGetValue("files", out filesObj) && filesObj is object[]) ? (object[])filesObj : new object[0];
                    var items = new List<TransferFileItem>();
                    for (int i = 0; i < rawFiles.Length; i++)
                    {
                        var fd = rawFiles[i] as Dictionary<string, object> ?? new Dictionary<string, object>();
                        string fname = Helpers.SanitizeFilename(JsonUtil.GetStr(fd, "name", "file_" + (i + 1)));
                        items.Add(new TransferFileItem
                        {
                            index = i,
                            name = fname,
                            relativePath = JsonUtil.GetStr(fd, "relativePath"),
                            size = Math.Max(0, JsonUtil.GetLong(fd, "size", 0)),
                            mime = JsonUtil.GetStr(fd, "mime", Helpers.GuessMime(fname)),
                            status = "staging"
                        });
                    }
                    var targetIds = JsonUtil.GetStrList(body, "targetDeviceIds");
                    string tid = targetIds.Count > 0 ? string.Join(",", targetIds) : JsonUtil.GetStr(body, "targetDeviceId", "all");
                    var tx = CreateOutboundTransferRecord(tid, JsonUtil.GetStr(body, "targetDeviceName", "已选设备"), items, false);
                    EmitTransferUpdate(tx);
                    await SendJsonAsync(stream, 200, SerializeTransfer(tx));
                    return;
                }

                var stgM = Regex.Match(pathname, @"^/api/outbound/([^/]+)/stage/(\d+)$");
                if (isLocal && method == "POST" && stgM.Success)
                {
                    TransferRecord tx;
                    int idx = int.Parse(stgM.Groups[2].Value);
                    if (!_transfers.TryGetValue(stgM.Groups[1].Value, out tx) || idx < 0 || idx >= tx.files.Count)
                    {
                        await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "任务不存在" } });
                        return;
                    }
                    var f = tx.files[idx];
                    var dest = Helpers.GetUniqueFilePath(GetOutboundDir(), f.name);
                    long bytes;
                    using (var fs = new FileStream(dest.Item1, FileMode.Create, FileAccess.Write, FileShare.None, 262144))
                    {
                        bytes = await StreamBodyToFileAsync(stream, headers, leftover, fs, null, null);
                    }
                    f.savedPath = dest.Item1;
                    f.savedName = dest.Item2;
                    f.size = bytes;
                    f.status = "ready";
                    var m = RegisterMedia(dest.Item1, f.name, f.mime, bytes, f.relativePath);
                    f.mediaId = m.id;
                    tx.totalSize = tx.files.Sum(x => x.size);
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "mediaId", m.id }, { "size", bytes } });
                    return;
                }

                var notM = Regex.Match(pathname, @"^/api/outbound/([^/]+)/notify$");
                if (isLocal && method == "POST" && notM.Success)
                {
                    TransferRecord tx;
                    if (!_transfers.TryGetValue(notM.Groups[1].Value, out tx)) { await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "不存在" } }); return; }
                    var targetIds = (tx.targetDeviceId ?? "all").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries).ToList();
                    var httpPeers = ResolveHttpTargetPeers(targetIds);
                    var wsTargets = ResolveWsTargetIds(targetIds);

                    tx.status = "waiting_peer";
                    tx.updatedAt = Helpers.NowMs();
                    RecordTransferMessage(tx);
                    EmitTransferUpdate(tx);
                    foreach (var wt in (wsTargets.Count > 0 ? wsTargets : new List<string> { "all" }))
                        BroadcastToTargetPeer(wt, "transfer:incoming", SerializeTransfer(tx));

                    List<PeerPushResult> results = new List<PeerPushResult>();
                    if (httpPeers.Count > 0)
                    {
                        var tasks = httpPeers.Select(peer =>
                        {
                            var cloned = tx.files.Select((f, i) => new TransferFileItem
                            {
                                index = i, name = f.name, relativePath = f.relativePath, savedName = f.savedName,
                                savedPath = f.savedPath, size = f.size, mime = f.mime, status = "queued", mediaId = f.mediaId
                            }).ToList();
                            var trk = CreateOutboundTransferRecord(peer.deviceId, peer.deviceName, cloned, false);
                            EmitTransferUpdate(trk);
                            return Pusher.PushFilesToSingleHttpPeerAsync(peer, cloned, trk);
                        }).ToArray();
                        results = (await Task.WhenAll(tasks)).ToList();
                    }
                    await SendJsonAsync(stream, 200, new Dictionary<string, object> { { "ok", true }, { "transfer", SerializeTransfer(tx) }, { "results", results } });
                    return;
                }

                await SendJsonAsync(stream, 404, new Dictionary<string, object> { { "error", "API 路径不存在" } });
            }
            catch (Exception ex)
            {
                errMsg = ex.Message;
            }
            if (errMsg != null)
            {
                try { await SendJsonAsync(stream, 500, new Dictionary<string, object> { { "error", errMsg } }); } catch { }
            }
        }

        // ===== RFC 6455 WebSocket Handler =====
        private async Task HandleWebSocketAsync(
            TcpClient tcp, NetworkStream stream, string rawUrl,
            Dictionary<string, string> headers, string remoteIp, bool isLocal)
        {
            int qIdx = rawUrl.IndexOf('?');
            var query = qIdx >= 0 ? ParseQuery(rawUrl.Substring(qIdx)) : new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            string token = query.ContainsKey("token") ? query["token"] : "";
            string role = query.ContainsKey("role") ? query["role"] : (isLocal ? "desktop" : "peer");

            if (!isLocal && Config.requirePin)
            {
                string pin = query.ContainsKey("pin") ? query["pin"] : "";
                if (token != LocalAdminToken && !_sessions.ContainsKey(token) && pin != Config.pin)
                {
                    await SendRawResponseAsync(stream, 403, "Forbidden", "text/plain", Encoding.UTF8.GetBytes("PIN_REQUIRED"));
                    tcp.Close();
                    return;
                }
            }

            string wsKey = GetHeader(headers, "Sec-WebSocket-Key");
            byte[] hash;
            using (var sha1 = SHA1.Create())
                hash = sha1.ComputeHash(Encoding.UTF8.GetBytes(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
            string accept = Convert.ToBase64String(hash);

            string resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
            var respBytes = Encoding.ASCII.GetBytes(resp);
            await stream.WriteAsync(respBytes, 0, respBytes.Length);

            RememberedPeer sess;
            _sessions.TryGetValue(token, out sess);
            var client = new WsClient
            {
                Tcp = tcp,
                Stream = stream,
                Role = role,
                IsLocal = isLocal,
                Ip = remoteIp,
                DeviceId = query.ContainsKey("deviceId") && !string.IsNullOrEmpty(query["deviceId"]) ? query["deviceId"] : (sess != null ? sess.deviceId : (isLocal ? Config.deviceId : "web-" + Helpers.RandomHex(4))),
                DeviceName = query.ContainsKey("deviceName") && !string.IsNullOrEmpty(query["deviceName"]) ? query["deviceName"] : (sess != null ? sess.deviceName : (isLocal ? Config.deviceName : "鸿蒙设备")),
                Platform = query.ContainsKey("platform") && !string.IsNullOrEmpty(query["platform"]) ? query["platform"] : (sess != null ? sess.platform : (isLocal ? "windows" : "harmonyos"))
            };

            // Atomically evict any previous stale/duplicate WebSocket connection from the SAME remote device!
            lock (_wsRegLock)
            {
                if (client.Role != "desktop")
                {
                    foreach (var old in _wsClients.Keys.ToArray())
                    {
                        if (old.Role == "desktop") continue;
                        bool sameId = old.DeviceId == client.DeviceId;
                        bool sameDevice = !string.IsNullOrEmpty(client.DeviceName) && old.DeviceName == client.DeviceName && old.Platform == client.Platform && old.Ip == client.Ip;
                        if (sameId || sameDevice)
                        {
                            byte b;
                            _wsClients.TryRemove(old, out b);
                            old.Close();
                        }
                    }
                }
                _wsClients[client] = 1;
            }

            try
            {
                var initData = new Dictionary<string, object>
                {
                    { "self", new Dictionary<string, object>
                    {
                        { "deviceId", Config.deviceId },
                        { "deviceName", Config.deviceName },
                        { "platform", "windows" },
                        { "requirePin", Config.requirePin },
                        { "requireConfirm", Config.requireConfirm },
                        { "autoCopyText", Config.autoCopyText },
                        { "ip", NetworkUtil.GetPrimaryIp(Config.selectedIp) },
                        { "port", Config.port }
                    } },
                    { "peers", GetMergedPeers() },
                    { "messages", GetMessagesSnapshot() },
                    { "transfers", GetActiveTransfers() },
                    { "pickups", role == "desktop" ? _pickups.Values.OrderByDescending(p => p.createdAt).ToList() : null }
                };
                await client.SendTextAsync(JsonUtil.Serialize(new Dictionary<string, object> { { "event", "init" }, { "data", initData } }));
                BroadcastPeers();

                while (!client.Closed)
                {
                    var frame = await ReadWsFrameAsync(stream);
                    if (frame == null) break;
                    if (frame.Item1 == 8) break; // Close
                    if (frame.Item1 == 9) // Ping -> Pong
                    {
                        var pong = new byte[] { 0x8A, 0x00 };
                        await stream.WriteAsync(pong, 0, pong.Length);
                        continue;
                    }
                    if (frame.Item1 == 1)
                    {
                        HandleWsMessage(client, frame.Item2);
                    }
                }
            }
            catch { }
            finally
            {
                byte tmp;
                _wsClients.TryRemove(client, out tmp);
                client.Close();
                BroadcastPeers();
            }
        }

        private async Task<Tuple<int, string>> ReadWsFrameAsync(NetworkStream stream)
        {
            var head = new byte[2];
            if (!await ReadExactAsync(stream, head, 2)) return null;
            int opcode = head[0] & 0x0F;
            bool masked = (head[1] & 0x80) != 0;
            long len = head[1] & 0x7F;
            if (len == 126)
            {
                var b2 = new byte[2];
                if (!await ReadExactAsync(stream, b2, 2)) return null;
                len = (b2[0] << 8) | b2[1];
            }
            else if (len == 127)
            {
                var b8 = new byte[8];
                if (!await ReadExactAsync(stream, b8, 8)) return null;
                len = 0;
                for (int i = 0; i < 8; i++) len = (len << 8) | b8[i];
            }
            if (len > 2 * 1024 * 1024) return null;
            byte[] mask = null;
            if (masked)
            {
                mask = new byte[4];
                if (!await ReadExactAsync(stream, mask, 4)) return null;
            }
            var payload = new byte[len];
            if (len > 0 && !await ReadExactAsync(stream, payload, (int)len)) return null;
            if (masked)
                for (int i = 0; i < payload.Length; i++) payload[i] ^= mask[i & 3];
            return Tuple.Create(opcode, opcode == 1 ? Encoding.UTF8.GetString(payload) : "");
        }

        private static async Task<bool> ReadExactAsync(Stream s, byte[] buf, int count)
        {
            int off = 0;
            while (off < count)
            {
                int n = await s.ReadAsync(buf, off, count - off);
                if (n <= 0) return false;
                off += n;
            }
            return true;
        }

        private void HandleWsMessage(WsClient ws, string raw)
        {
            var d = JsonUtil.ParseDict(raw);
            string ev = JsonUtil.GetStr(d, "event");
            var data = d.ContainsKey("data") ? (d["data"] as Dictionary<string, object>) : null;
            if (ev == "ping")
            {
                ws.SendTextAsync(JsonUtil.Serialize(new Dictionary<string, object> { { "event", "pong" }, { "data", new Dictionary<string, object> { { "ts", Helpers.NowMs() } } } }));
                return;
            }
            if (ev == "peer:rename" && data != null)
            {
                string n = JsonUtil.GetStr(data, "deviceName").Trim();
                if (!string.IsNullOrEmpty(n)) { ws.DeviceName = n; BroadcastPeers(); }
                return;
            }
            if (ev == "transfer:client-decision" && data != null)
            {
                TransferRecord tx;
                if (_transfers.TryGetValue(JsonUtil.GetStr(data, "transferId"), out tx))
                {
                    string act = JsonUtil.GetStr(data, "action");
                    tx.status = act == "accept" ? "transferring" : "rejected";
                    if (act == "reject") tx.error = ws.DeviceName + " 拒绝了接收";
                    tx.updatedAt = Helpers.NowMs();
                    EmitTransferUpdate(tx);
                }
                return;
            }
            if (ev == "transfer:client-progress" && data != null)
            {
                TransferRecord tx;
                if (_transfers.TryGetValue(JsonUtil.GetStr(data, "transferId"), out tx))
                {
                    string st = JsonUtil.GetStr(data, "status");
                    if (!string.IsNullOrEmpty(st)) tx.status = st;
                    long tb = JsonUtil.GetLong(data, "transferredBytes", -1);
                    if (tb >= 0) tx.transferredBytes = Math.Min(tx.totalSize, tb);
                    long sp = JsonUtil.GetLong(data, "speedBps", -1);
                    if (sp >= 0) tx.speedBps = sp;
                    if (tx.status == "completed") { tx.transferredBytes = tx.totalSize; tx.etaSeconds = 0; }
                    tx.updatedAt = Helpers.NowMs();
                    EmitTransferUpdate(tx);
                }
            }
        }
    }
}
