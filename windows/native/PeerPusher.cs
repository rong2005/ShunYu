using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace LanDrop
{
    public class PeerPushResult
    {
        public string deviceId { get; set; }
        public string deviceName { get; set; }
        public bool ok { get; set; }
        public bool needPin { get; set; }
        public string error { get; set; }
    }

    /// <summary>
    /// Direct Windows -> Windows (and Multi-Device simultaneous) HTTP P2P transfer engine.
    /// Streams files straight from local disk to multiple target PCs in parallel with real-time progress.
    /// </summary>
    public class PeerPusher
    {
        private readonly AppConfig _config;
        private readonly LanDropServer _server;
        private static readonly HttpClient SharedHttp = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };

        public PeerPusher(AppConfig config, LanDropServer server)
        {
            _config = config;
            _server = server;
            ServicePointManager.DefaultConnectionLimit = 64;
            ServicePointManager.Expect100Continue = false;
        }

        public string GetSavedRemoteToken(string deviceId, string ip, int port)
        {
            if (_config.remotePeerTokens == null) return "";
            var rec = _config.remotePeerTokens.FirstOrDefault(r =>
                (!string.IsNullOrEmpty(deviceId) && r.deviceId == deviceId) ||
                (r.ip == ip && r.port == port));
            return rec != null ? (rec.token ?? "") : "";
        }

        public void SaveRemoteToken(PeerDevice peer, string token)
        {
            if (string.IsNullOrEmpty(token)) return;
            if (_config.remotePeerTokens == null) _config.remotePeerTokens = new List<RemotePeerAuth>();
            _config.remotePeerTokens.RemoveAll(r => r.deviceId == peer.deviceId || (r.ip == peer.ip && r.port == peer.port));
            _config.remotePeerTokens.Insert(0, new RemotePeerAuth
            {
                deviceId = peer.deviceId,
                ip = peer.ip,
                port = peer.port,
                token = token,
                deviceName = peer.deviceName
            });
            ConfigManager.Save(_config);
        }

        public async Task<PeerPushResult> PairWithPeerAsync(PeerDevice peer, string pin)
        {
            string url = string.Format("http://{0}:{1}/api/pair", peer.ip, peer.port);
            string body = JsonUtil.Serialize(new Dictionary<string, object>
            {
                { "pin", pin ?? "" },
                { "token", GetSavedRemoteToken(peer.deviceId, peer.ip, peer.port) },
                { "deviceId", _config.deviceId },
                { "deviceName", _config.deviceName },
                { "platform", "windows" },
                { "remember", true }
            });

            try
            {
                using (var req = new HttpRequestMessage(HttpMethod.Post, url))
                {
                    req.Content = new StringContent(body, Encoding.UTF8, "application/json");
                    using (var resp = await SharedHttp.SendAsync(req))
                    {
                        string respStr = await resp.Content.ReadAsStringAsync();
                        var d = JsonUtil.ParseDict(respStr);
                        if (resp.IsSuccessStatusCode && JsonUtil.GetBool(d, "ok"))
                        {
                            string tok = JsonUtil.GetStr(d, "token");
                            SaveRemoteToken(peer, tok);
                            return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = true };
                        }
                        bool isPinErr = (int)resp.StatusCode == 403;
                        return new PeerPushResult
                        {
                            deviceId = peer.deviceId,
                            deviceName = peer.deviceName,
                            ok = false,
                            needPin = isPinErr,
                            error = JsonUtil.GetStr(d, "message", JsonUtil.GetStr(d, "error", "配对失败"))
                        };
                    }
                }
            }
            catch (Exception ex)
            {
                return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = ex.Message };
            }
        }

        private async Task<Tuple<string, PeerPushResult>> EnsureTokenAsync(PeerDevice peer, string providedPin)
        {
            string tok = GetSavedRemoteToken(peer.deviceId, peer.ip, peer.port);
            if (!string.IsNullOrEmpty(tok) && string.IsNullOrEmpty(providedPin))
                return Tuple.Create(tok, (PeerPushResult)null);

            if (!peer.requirePin || !string.IsNullOrEmpty(providedPin))
            {
                var pr = await PairWithPeerAsync(peer, providedPin ?? "");
                if (pr.ok) return Tuple.Create(GetSavedRemoteToken(peer.deviceId, peer.ip, peer.port), (PeerPushResult)null);
                return Tuple.Create("", pr);
            }

            return Tuple.Create("", new PeerPushResult
            {
                deviceId = peer.deviceId,
                deviceName = peer.deviceName,
                ok = false,
                needPin = true,
                error = "需要输入对方电脑的 4 位 PIN 码"
            });
        }

        public async Task<List<PeerPushResult>> PushTextToHttpPeersAsync(List<PeerDevice> peers, string content)
        {
            var tasks = peers.Select(async peer =>
            {
                try
                {
                    var auth = await EnsureTokenAsync(peer, "");
                    if (auth.Item2 != null) return auth.Item2;
                    string token = auth.Item1;

                    string url = string.Format("http://{0}:{1}/api/messages/text", peer.ip, peer.port);
                    string body = JsonUtil.Serialize(new Dictionary<string, object>
                    {
                        { "content", content },
                        { "senderId", _config.deviceId },
                        { "senderName", _config.deviceName },
                        { "platform", "windows" }
                    });
                    using (var req = new HttpRequestMessage(HttpMethod.Post, url))
                    {
                        if (!string.IsNullOrEmpty(token)) req.Headers.Add("X-LanDrop-Token", token);
                        req.Content = new StringContent(body, Encoding.UTF8, "application/json");
                        using (var resp = await SharedHttp.SendAsync(req))
                        {
                            if ((int)resp.StatusCode == 403)
                            {
                                return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, needPin = true, error = "需要重新输入对方 PIN 码" };
                            }
                            return new PeerPushResult
                            {
                                deviceId = peer.deviceId,
                                deviceName = peer.deviceName,
                                ok = resp.IsSuccessStatusCode,
                                error = resp.IsSuccessStatusCode ? null : ("HTTP " + (int)resp.StatusCode)
                            };
                        }
                    }
                }
                catch (Exception ex)
                {
                    return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = ex.Message };
                }
            }).ToArray();

            return (await Task.WhenAll(tasks)).ToList();
        }

        public async Task<List<PeerPushResult>> PushImageToHttpPeersAsync(List<PeerDevice> peers, string filePath, string fileName, string mime)
        {
            var tasks = peers.Select(async peer =>
            {
                try
                {
                    var auth = await EnsureTokenAsync(peer, "");
                    if (auth.Item2 != null) return auth.Item2;
                    string token = auth.Item1;

                    string url = string.Format("http://{0}:{1}/api/messages/image", peer.ip, peer.port);
                    using (var fs = File.OpenRead(filePath))
                    using (var req = new HttpRequestMessage(HttpMethod.Post, url))
                    {
                        if (!string.IsNullOrEmpty(token)) req.Headers.Add("X-LanDrop-Token", token);
                        req.Headers.Add("X-File-Name", Uri.EscapeDataString(fileName));
                        req.Headers.Add("X-Mime-Type", mime);
                        req.Headers.Add("X-Sender-Id", _config.deviceId);
                        req.Headers.Add("X-Sender-Name", Uri.EscapeDataString(_config.deviceName));
                        req.Headers.Add("X-Platform", "windows");
                        req.Content = new StreamContent(fs, 131072);
                        req.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(mime.Split(';')[0].Trim());
                        using (var resp = await SharedHttp.SendAsync(req))
                        {
                            if ((int)resp.StatusCode == 403)
                                return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, needPin = true, error = "需要输入对方 PIN 码" };
                            return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = resp.IsSuccessStatusCode };
                        }
                    }
                }
                catch (Exception ex)
                {
                    return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = ex.Message };
                }
            }).ToArray();

            return (await Task.WhenAll(tasks)).ToList();
        }

        public async Task<PeerPushResult> PushFilesToSingleHttpPeerAsync(PeerDevice peer, List<TransferFileItem> localFiles, TransferRecord localTracker)
        {
            try
            {
                var auth = await EnsureTokenAsync(peer, "");
                if (auth.Item2 != null)
                {
                    localTracker.status = "failed";
                    localTracker.error = auth.Item2.error;
                    localTracker.updatedAt = Helpers.NowMs();
                    _server.EmitTransferUpdate(localTracker);
                    return auth.Item2;
                }
                string token = auth.Item1;

                // 1. Request transfer on remote peer
                string reqUrl = string.Format("http://{0}:{1}/api/transfer/request", peer.ip, peer.port);
                var filesMeta = localFiles.Select(f => new Dictionary<string, object>
                {
                    { "name", f.name },
                    { "relativePath", f.relativePath ?? "" },
                    { "size", f.size },
                    { "mime", f.mime }
                }).ToArray();

                string reqBody = JsonUtil.Serialize(new Dictionary<string, object>
                {
                    { "senderId", _config.deviceId },
                    { "senderName", _config.deviceName },
                    { "platform", "windows" },
                    { "files", filesMeta }
                });

                string remoteTxId = "";
                string uploadToken = "";
                string status = "pending";

                using (var req = new HttpRequestMessage(HttpMethod.Post, reqUrl))
                {
                    if (!string.IsNullOrEmpty(token)) req.Headers.Add("X-LanDrop-Token", token);
                    req.Content = new StringContent(reqBody, Encoding.UTF8, "application/json");
                    using (var resp = await SharedHttp.SendAsync(req))
                    {
                        string respStr = await resp.Content.ReadAsStringAsync();
                        var d = JsonUtil.ParseDict(respStr);
                        if ((int)resp.StatusCode == 403)
                        {
                            localTracker.status = "failed";
                            localTracker.error = "需要输入对方电脑的 PIN 码";
                            _server.EmitTransferUpdate(localTracker);
                            return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, needPin = true, error = "需要输入对方 PIN 码" };
                        }
                        if (!resp.IsSuccessStatusCode)
                        {
                            string err = JsonUtil.GetStr(d, "error", "对方拒绝了请求");
                            localTracker.status = "failed";
                            localTracker.error = err;
                            _server.EmitTransferUpdate(localTracker);
                            return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = err };
                        }
                        remoteTxId = JsonUtil.GetStr(d, "transferId");
                        uploadToken = JsonUtil.GetStr(d, "uploadToken");
                        status = JsonUtil.GetStr(d, "status", "pending");
                    }
                }

                // 2. Wait for remote confirmation if pending
                localTracker.status = status == "pending" ? "waiting_peer" : "transferring";
                localTracker.updatedAt = Helpers.NowMs();
                _server.EmitTransferUpdate(localTracker);

                long deadline = Helpers.NowMs() + 60000;
                while (status == "pending" && Helpers.NowMs() < deadline && !localTracker.cancelled)
                {
                    await Task.Delay(500);
                    string stUrl = string.Format("http://{0}:{1}/api/transfer/{2}/status", peer.ip, peer.port, remoteTxId);
                    using (var req = new HttpRequestMessage(HttpMethod.Get, stUrl))
                    {
                        if (!string.IsNullOrEmpty(token)) req.Headers.Add("X-LanDrop-Token", token);
                        using (var resp = await SharedHttp.SendAsync(req))
                        {
                            var d = JsonUtil.ParseDict(await resp.Content.ReadAsStringAsync());
                            status = JsonUtil.GetStr(d, "status", "pending");
                        }
                    }
                }

                if (localTracker.cancelled)
                {
                    try
                    {
                        using (var req = new HttpRequestMessage(HttpMethod.Post, string.Format("http://{0}:{1}/api/transfer/{2}/cancel", peer.ip, peer.port, remoteTxId)))
                        {
                            if (!string.IsNullOrEmpty(token)) req.Headers.Add("X-LanDrop-Token", token);
                            await SharedHttp.SendAsync(req);
                        }
                    }
                    catch { }
                    return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = "已取消" };
                }

                if (status != "accepted" && status != "transferring")
                {
                    localTracker.status = status == "rejected" ? "rejected" : "failed";
                    localTracker.error = status == "rejected" ? (peer.deviceName + " 拒绝了接收") : "等待对方确认超时";
                    localTracker.updatedAt = Helpers.NowMs();
                    _server.EmitTransferUpdate(localTracker);
                    return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = localTracker.error };
                }

                // 3. Stream each file directly from disk with zero temp copy + live progress!
                localTracker.status = "transferring";
                localTracker.startedAt = Helpers.NowMs();
                long completedPrev = 0;
                long startAll = Helpers.NowMs();

                for (int i = 0; i < localFiles.Count; i++)
                {
                    if (localTracker.cancelled) break;
                    var f = localFiles[i];
                    var tf = localTracker.files[i];
                    tf.status = "transferring";

                    bool fileOk = false;
                    string lastErr = "";
                    for (int attempt = 1; attempt <= 3 && !fileOk && !localTracker.cancelled; attempt++)
                    {
                        long offset = 0;
                        if (attempt > 1)
                        {
                            try
                            {
                                using (var offReq = new HttpRequestMessage(HttpMethod.Get, string.Format("http://{0}:{1}/api/transfer/{2}/file/{3}/offset", peer.ip, peer.port, remoteTxId, i)))
                                {
                                    if (!string.IsNullOrEmpty(token)) offReq.Headers.Add("X-LanDrop-Token", token);
                                    using (var offResp = await SharedHttp.SendAsync(offReq))
                                    {
                                        var od = JsonUtil.ParseDict(await offResp.Content.ReadAsStringAsync());
                                        offset = Math.Min(f.size, Math.Max(0, JsonUtil.GetLong(od, "offset", 0)));
                                    }
                                }
                            }
                            catch { offset = 0; }
                        }

                        try
                        {
                            using (var tcp = new System.Net.Sockets.TcpClient())
                            {
                                tcp.NoDelay = true;
                                tcp.SendBufferSize = 2 * 1024 * 1024;
                                tcp.ReceiveBufferSize = 65536;
                                await tcp.ConnectAsync(peer.ip, peer.port);
                                var ns = tcp.GetStream();
                                long toSend = Math.Max(0, f.size - offset);
                                var hdrSb = new StringBuilder();
                                hdrSb.AppendFormat("POST /api/transfer/{0}/file/{1} HTTP/1.1\r\n", remoteTxId, i);
                                hdrSb.AppendFormat("Host: {0}:{1}\r\n", peer.ip, peer.port);
                                hdrSb.Append("Content-Type: application/octet-stream\r\n");
                                if (!string.IsNullOrEmpty(token)) hdrSb.AppendFormat("X-LanDrop-Token: {0}\r\n", token);
                                hdrSb.AppendFormat("X-Upload-Token: {0}\r\n", uploadToken);
                                hdrSb.AppendFormat("X-Upload-Offset: {0}\r\n", offset);
                                hdrSb.Append("X-Upload-Final: 1\r\n");
                                hdrSb.AppendFormat("Content-Length: {0}\r\n", toSend);
                                hdrSb.Append("Connection: close\r\n\r\n");
                                var hdrBytes = Encoding.UTF8.GetBytes(hdrSb.ToString());
                                await ns.WriteAsync(hdrBytes, 0, hdrBytes.Length);

                                using (var fs = new FileStream(f.savedPath, FileMode.Open, FileAccess.Read, FileShare.Read, 1048576, FileOptions.SequentialScan))
                                {
                                    if (offset > 0) fs.Seek(offset, SeekOrigin.Begin);
                                    var buf = new byte[1048576];
                                    long sentFile = offset;
                                    long lastEmit = 0;
                                    int n;
                                    while ((n = await fs.ReadAsync(buf, 0, buf.Length)) > 0)
                                    {
                                        if (localTracker.cancelled) throw new OperationCanceledException("已取消");
                                        await ns.WriteAsync(buf, 0, n);
                                        sentFile += n;
                                        tf.transferredBytes = sentFile;
                                        localTracker.transferredBytes = completedPrev + sentFile;
                                        long now = Helpers.NowMs();
                                        if (now - lastEmit >= 120)
                                        {
                                            lastEmit = now;
                                            double sec = Math.Max(0.1, (now - startAll) / 1000.0);
                                            localTracker.speedBps = (long)(localTracker.transferredBytes / sec);
                                            long rem = Math.Max(0, localTracker.totalSize - localTracker.transferredBytes);
                                            localTracker.etaSeconds = localTracker.speedBps > 0 ? (int)Math.Ceiling(rem / (double)localTracker.speedBps) : 0;
                                            localTracker.updatedAt = now;
                                            _server.EmitTransferUpdate(localTracker);
                                        }
                                    }
                                }

                                // Read HTTP status line from peer response
                                var respBuf = new byte[4096];
                                int rn = await ns.ReadAsync(respBuf, 0, respBuf.Length);
                                string statusLine = rn > 0 ? Encoding.ASCII.GetString(respBuf, 0, rn) : "";
                                if (statusLine.StartsWith("HTTP/1.1 200") || statusLine.StartsWith("HTTP/1.0 200"))
                                {
                                    fileOk = true;
                                    tf.status = "completed";
                                    tf.transferredBytes = f.size;
                                }
                                else
                                {
                                    lastErr = "对方返回异常响应";
                                }
                            }
                        }
                        catch (Exception ex)
                        {
                            lastErr = ex.Message;
                        }
                        if (!fileOk && attempt < 3 && !localTracker.cancelled) await Task.Delay(800);
                    }

                    if (!fileOk)
                    {
                        localTracker.status = localTracker.cancelled ? "cancelled" : "failed";
                        localTracker.error = lastErr;
                        localTracker.speedBps = 0;
                        localTracker.updatedAt = Helpers.NowMs();
                        _server.EmitTransferUpdate(localTracker);
                        return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = lastErr };
                    }
                    completedPrev += f.size;
                }

                localTracker.status = "completed";
                localTracker.transferredBytes = localTracker.totalSize;
                double totalSec = Math.Max(0.1, (Helpers.NowMs() - startAll) / 1000.0);
                localTracker.speedBps = (long)(localTracker.totalSize / totalSec);
                localTracker.etaSeconds = 0;
                localTracker.updatedAt = Helpers.NowMs();
                _server.EmitTransferUpdate(localTracker);
                return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = true };
            }
            catch (Exception ex)
            {
                localTracker.status = "failed";
                localTracker.error = ex.Message;
                localTracker.updatedAt = Helpers.NowMs();
                _server.EmitTransferUpdate(localTracker);
                return new PeerPushResult { deviceId = peer.deviceId, deviceName = peer.deviceName, ok = false, error = ex.Message };
            }
        }
    }
}
