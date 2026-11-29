using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace LanDrop
{
    public class DiscoveryEngine
    {
        public const string MulticastAddr = "224.0.0.167";
        private const long PeerTtlMs = 20000;

        private readonly AppConfig _config;
        private readonly ConcurrentDictionary<string, PeerDevice> _peers = new ConcurrentDictionary<string, PeerDevice>();
        private readonly ConcurrentDictionary<string, UdpClient> _nicSenders = new ConcurrentDictionary<string, UdpClient>();
        private UdpClient _listener;
        private CancellationTokenSource _cts;
        private volatile bool _scanning;
        private readonly Action _onPeersChanged;

        public DiscoveryEngine(AppConfig config, Action onPeersChanged)
        {
            _config = config;
            _onPeersChanged = onPeersChanged;
        }

        public void Start()
        {
            if (_cts != null) return;
            _cts = new CancellationTokenSource();

            try
            {
                _listener = new UdpClient();
                _listener.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                _listener.Client.Bind(new IPEndPoint(IPAddress.Any, _config.discoveryPort));
                _listener.EnableBroadcast = true;
                try { _listener.MulticastLoopback = false; } catch { }

                foreach (var nic in GetRealNics())
                {
                    try
                    {
                        _listener.JoinMulticastGroup(IPAddress.Parse(MulticastAddr), IPAddress.Parse(nic.ip));
                    }
                    catch { }
                }

                Task.Run(() => ReceiveLoop(_listener, _cts.Token));
            }
            catch (Exception ex)
            {
                Console.WriteLine("[Discovery] Listen bind warning: " + ex.Message);
            }

            SyncNicSenders();
            Probe();
            BroadcastHello();

            Task.Run(async () =>
            {
                while (!_cts.Token.IsCancellationRequested)
                {
                    try
                    {
                        await Task.Delay(3000, _cts.Token);
                        SyncNicSenders();
                        BroadcastHello();
                        PruneStale();
                    }
                    catch (TaskCanceledException) { break; }
                    catch { }
                }
            });
        }

        public void Stop()
        {
            if (_cts == null) return;
            try { BroadcastBye(); } catch { }
            try { _cts.Cancel(); } catch { }
            foreach (var kv in _nicSenders)
            {
                try { kv.Value.Close(); } catch { }
            }
            _nicSenders.Clear();
            try { if (_listener != null) _listener.Close(); } catch { }
            _listener = null;
            _cts = null;
        }

        private List<NicInfo> GetRealNics()
        {
            var all = NetworkUtil.GetInterfaces();
            var real = all.Where(n => !n.isVirtual).ToList();
            return real.Count > 0 ? real : all;
        }

        private void SyncNicSenders()
        {
            var real = GetRealNics();
            var active = new HashSet<string>(real.Select(r => r.ip));

            foreach (var ip in _nicSenders.Keys.ToList())
            {
                if (!active.Contains(ip))
                {
                    UdpClient old;
                    if (_nicSenders.TryRemove(ip, out old))
                        try { old.Close(); } catch { }
                }
            }

            foreach (var nic in real)
            {
                if (_nicSenders.ContainsKey(nic.ip)) continue;
                try
                {
                    var sock = new UdpClient(new IPEndPoint(IPAddress.Parse(nic.ip), 0));
                    sock.EnableBroadcast = true;
                    try
                    {
                        sock.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastInterface, IPAddress.Parse(nic.ip).GetAddressBytes());
                    }
                    catch { }
                    _nicSenders[nic.ip] = sock;
                    if (_cts != null) Task.Run(() => ReceiveLoop(sock, _cts.Token));
                }
                catch { }
            }
        }

        private byte[] BuildPacket(string type, string overrideIp = null)
        {
            var pkt = new Dictionary<string, object>
            {
                { "type", type },
                { "version", 1 },
                { "deviceId", _config.deviceId },
                { "deviceName", _config.deviceName },
                { "platform", "windows" },
                { "ip", string.IsNullOrEmpty(overrideIp) ? NetworkUtil.GetPrimaryIp(_config.selectedIp) : overrideIp },
                { "port", _config.port },
                { "requirePin", _config.requirePin },
                { "requireConfirm", _config.requireConfirm },
                { "capabilities", new[] { "file", "text", "image", "clipboard" } },
                { "ts", Helpers.NowMs() }
            };
            return Encoding.UTF8.GetBytes(JsonUtil.Serialize(pkt));
        }

        private void BroadcastAllNics(string type)
        {
            foreach (var nic in GetRealNics())
            {
                UdpClient sock;
                if (!_nicSenders.TryGetValue(nic.ip, out sock)) sock = _listener;
                if (sock == null) continue;
                var buf = BuildPacket(type, nic.ip);
                var targets = new HashSet<string> { MulticastAddr, "255.255.255.255" };
                if (!string.IsNullOrEmpty(nic.broadcast)) targets.Add(nic.broadcast);
                foreach (var t in targets)
                {
                    try { sock.Send(buf, buf.Length, t, _config.discoveryPort); } catch { }
                }
            }
        }

        public void BroadcastHello() { BroadcastAllNics("LANDROP_HELLO"); }
        public void Probe() { SyncNicSenders(); BroadcastAllNics("LANDROP_PROBE"); }
        public void BroadcastBye() { BroadcastAllNics("LANDROP_BYE"); }

        public bool UpsertPeer(PeerDevice p)
        {
            if (p == null || string.IsNullOrEmpty(p.deviceId) || p.deviceId == _config.deviceId) return false;
            p.lastSeen = Helpers.NowMs();

            // Deduplicate: remove any stale entry representing the SAME physical device (same ip+port+platform, or same deviceName+platform)
            foreach (var kv in _peers.ToArray())
            {
                if (kv.Key == p.deviceId) continue;
                var old = kv.Value;
                bool sameEndpoint = !string.IsNullOrEmpty(p.ip) && old.ip == p.ip && old.port == p.port && old.platform == p.platform;
                bool sameIdentity = !string.IsNullOrEmpty(p.deviceName) && old.deviceName == p.deviceName && old.platform == p.platform;
                if (sameEndpoint || sameIdentity)
                {
                    PeerDevice removed;
                    _peers.TryRemove(kv.Key, out removed);
                }
            }

            PeerDevice prev;
            bool changed = !_peers.TryGetValue(p.deviceId, out prev) ||
                prev.deviceName != p.deviceName || prev.ip != p.ip || prev.port != p.port;
            _peers[p.deviceId] = p;
            if (changed && _onPeersChanged != null) _onPeersChanged();
            return true;
        }

        public void PruneNotSeenSince(long sinceMs, HashSet<string> keepDeviceIds = null)
        {
            bool removed = false;
            foreach (var kv in _peers.ToArray())
            {
                if (keepDeviceIds != null && keepDeviceIds.Contains(kv.Key)) continue;
                if (kv.Value.lastSeen < sinceMs)
                {
                    PeerDevice tmp;
                    if (_peers.TryRemove(kv.Key, out tmp)) removed = true;
                }
            }
            if (removed && _onPeersChanged != null) _onPeersChanged();
        }

        private async Task ReceiveLoop(UdpClient sock, CancellationToken token)
        {
            while (!token.IsCancellationRequested)
            {
                bool failed = false;
                try
                {
                    var res = await sock.ReceiveAsync();
                    HandlePacket(res.Buffer, res.RemoteEndPoint);
                }
                catch
                {
                    if (token.IsCancellationRequested) break;
                    failed = true;
                }
                if (failed) await Task.Delay(200);
            }
        }

        private void HandlePacket(byte[] raw, IPEndPoint remote)
        {
            string text = Encoding.UTF8.GetString(raw);
            var d = JsonUtil.ParseDict(text);
            string type = JsonUtil.GetStr(d, "type");
            string deviceId = JsonUtil.GetStr(d, "deviceId");
            if (string.IsNullOrEmpty(type) || string.IsNullOrEmpty(deviceId) || deviceId == _config.deviceId) return;

            if (type == "LANDROP_PROBE")
            {
                var reply = BuildPacket("LANDROP_HELLO");
                if (_listener != null)
                {
                    try { _listener.Send(reply, reply.Length, remote); } catch { }
                    if (remote.Port != _config.discoveryPort)
                        try { _listener.Send(reply, reply.Length, new IPEndPoint(remote.Address, _config.discoveryPort)); } catch { }
                }
                string name = JsonUtil.GetStr(d, "deviceName");
                if (!string.IsNullOrEmpty(name))
                {
                    UpsertPeer(new PeerDevice
                    {
                        deviceId = deviceId,
                        deviceName = name,
                        platform = JsonUtil.GetStr(d, "platform", "harmonyos"),
                        ip = remote.Address.ToString(),
                        port = (int)JsonUtil.GetLong(d, "port", 45889),
                        requirePin = JsonUtil.GetBool(d, "requirePin"),
                        requireConfirm = JsonUtil.GetBool(d, "requireConfirm", true),
                        source = "udp",
                        via = "udp"
                    });
                }
                return;
            }

            if (type == "LANDROP_BYE")
            {
                PeerDevice removed;
                if (_peers.TryRemove(deviceId, out removed) && _onPeersChanged != null) _onPeersChanged();
                return;
            }

            if (type == "LANDROP_HELLO")
            {
                UpsertPeer(new PeerDevice
                {
                    deviceId = deviceId,
                    deviceName = JsonUtil.GetStr(d, "deviceName", "未知设备"),
                    platform = JsonUtil.GetStr(d, "platform", "windows"),
                    ip = remote.Address.ToString(),
                    port = (int)JsonUtil.GetLong(d, "port", 45889),
                    requirePin = JsonUtil.GetBool(d, "requirePin"),
                    requireConfirm = JsonUtil.GetBool(d, "requireConfirm", true),
                    source = "udp",
                    via = "udp"
                });
            }
        }

        public async Task<PeerDevice> ProbeSingleHostAsync(string ip, int port = 45889, int timeoutMs = 600)
        {
            using (var http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) })
            {
                try
                {
                    string body = await http.GetStringAsync(string.Format("http://{0}:{1}/api/info", ip, port));
                    var d = JsonUtil.ParseDict(body);
                    string id = JsonUtil.GetStr(d, "deviceId");
                    if (!string.IsNullOrEmpty(id) && id != _config.deviceId)
                    {
                        var peer = new PeerDevice
                        {
                            deviceId = id,
                            deviceName = JsonUtil.GetStr(d, "deviceName", "设备 (" + ip + ")"),
                            platform = JsonUtil.GetStr(d, "platform", "windows"),
                            ip = ip,
                            port = (int)JsonUtil.GetLong(d, "port", port),
                            requirePin = JsonUtil.GetBool(d, "requirePin"),
                            requireConfirm = JsonUtil.GetBool(d, "requireConfirm", true),
                            source = "http-scan",
                            via = "http"
                        };
                        UpsertPeer(peer);
                        // Best-effort mutual announce so the remote PC also sees us immediately!
                        try
                        {
                            var ann = JsonUtil.Serialize(new Dictionary<string, object>
                            {
                                { "deviceId", _config.deviceId },
                                { "deviceName", _config.deviceName },
                                { "platform", "windows" },
                                { "ip", NetworkUtil.GetPrimaryIp(_config.selectedIp) },
                                { "port", _config.port },
                                { "requirePin", _config.requirePin },
                                { "requireConfirm", _config.requireConfirm }
                            });
                            await http.PostAsync(
                                string.Format("http://{0}:{1}/api/discovery/announce", ip, peer.port),
                                new StringContent(ann, Encoding.UTF8, "application/json")
                            );
                        }
                        catch { }
                        return peer;
                    }
                }
                catch { }
            }
            return null;
        }

        public async Task<List<PeerDevice>> ScanSubnetHttpAsync(int timeoutMs = 350, int concurrency = 48)
        {
            if (_scanning) return GetPeers();
            _scanning = true;
            try
            {
                string localIp = NetworkUtil.GetPrimaryIp(_config.selectedIp);
                var parts = localIp.Split('.');
                if (parts.Length != 4 || localIp == "127.0.0.1") return GetPeers();
                string prefix = parts[0] + "." + parts[1] + "." + parts[2] + ".";

                var targets = new List<string>();
                for (int last = 1; last <= 254; last++)
                {
                    string ip = prefix + last;
                    if (ip != localIp) targets.Add(ip);
                }

                int cursor = -1;
                var workers = Enumerable.Range(0, concurrency).Select(w => Task.Run(async () =>
                {
                    while (true)
                    {
                        int idx = Interlocked.Increment(ref cursor);
                        if (idx >= targets.Count) break;
                        await ProbeSingleHostAsync(targets[idx], _config.port, timeoutMs);
                    }
                })).ToArray();

                await Task.WhenAll(workers);
                return GetPeers();
            }
            finally
            {
                _scanning = false;
            }
        }

        private void PruneStale()
        {
            long now = Helpers.NowMs();
            bool removed = false;
            foreach (var kv in _peers.ToArray())
            {
                long ttl = kv.Value.source == "manual" ? 60000 : 25000;
                if (now - kv.Value.lastSeen > ttl)
                {
                    PeerDevice tmp;
                    if (_peers.TryRemove(kv.Key, out tmp)) removed = true;
                }
            }
            if (removed && _onPeersChanged != null) _onPeersChanged();
        }

        public List<PeerDevice> GetPeers()
        {
            return _peers.Values.ToList();
        }
    }
}
