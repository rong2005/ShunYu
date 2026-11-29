using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace LanDrop
{
    public static class JsonUtil
    {
        private static JavaScriptSerializer Create()
        {
            var s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            return s;
        }

        public static string Serialize(object obj)
        {
            return Create().Serialize(obj);
        }

        public static Dictionary<string, object> ParseDict(string json)
        {
            if (string.IsNullOrWhiteSpace(json)) return new Dictionary<string, object>();
            try
            {
                var obj = Create().DeserializeObject(json.TrimStart('\uFEFF')) as Dictionary<string, object>;
                return obj ?? new Dictionary<string, object>();
            }
            catch
            {
                return new Dictionary<string, object>();
            }
        }

        public static string GetStr(Dictionary<string, object> d, string key, string def = "")
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return v.ToString();
            return def;
        }

        public static bool GetBool(Dictionary<string, object> d, string key, bool def = false)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                bool b;
                if (bool.TryParse(v.ToString(), out b)) return b;
            }
            return def;
        }

        public static long GetLong(Dictionary<string, object> d, string key, long def = 0)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                long n;
                if (long.TryParse(v.ToString(), out n)) return n;
            }
            return def;
        }

        public static List<string> GetStrList(Dictionary<string, object> d, string key)
        {
            var res = new List<string>();
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                var arr = v as object[];
                if (arr != null)
                {
                    foreach (var item in arr)
                        if (item != null && !string.IsNullOrWhiteSpace(item.ToString()))
                            res.Add(item.ToString());
                }
            }
            return res;
        }
    }

    public class RememberedPeer
    {
        public string deviceId { get; set; }
        public string deviceName { get; set; }
        public string platform { get; set; }
        public string token { get; set; }
        public long createdAt { get; set; }
        public long lastSeen { get; set; }
    }

    public class RemotePeerAuth
    {
        public string deviceId { get; set; }
        public string ip { get; set; }
        public int port { get; set; }
        public string token { get; set; }
        public string deviceName { get; set; }
    }

    public class AppConfig
    {
        public string deviceId { get; set; }
        public string deviceName { get; set; }
        public int port { get; set; }
        public int discoveryPort { get; set; }
        public string saveDir { get; set; }
        public bool requirePin { get; set; }
        public bool requireConfirm { get; set; }
        public string pin { get; set; }
        public string selectedIp { get; set; }
        public bool autoSaveImages { get; set; }
        public bool autoCopyText { get; set; }
        public string hotkeySendClipboard { get; set; }
        public bool contextMenuEnabled { get; set; }
        public List<RememberedPeer> rememberedPeers { get; set; }
        public List<RemotePeerAuth> remotePeerTokens { get; set; }
        public string theme { get; set; }
    }

    public class NicInfo
    {
        public string name { get; set; }
        public string ip { get; set; }
        public string netmask { get; set; }
        public string broadcast { get; set; }
        public int score { get; set; }
        public bool isVirtual { get; set; }
    }

    public class PeerDevice
    {
        public string deviceId { get; set; }
        public string deviceName { get; set; }
        public string platform { get; set; }
        public string ip { get; set; }
        public int port { get; set; }
        public bool requirePin { get; set; }
        public bool requireConfirm { get; set; }
        public bool connected { get; set; }
        public string via { get; set; }
        public string source { get; set; }
        public long lastSeen { get; set; }
    }

    public class MediaRecord
    {
        public string id { get; set; }
        public string filePath { get; set; }
        public string fileName { get; set; }
        public string relativePath { get; set; }
        public string mime { get; set; }
        public string previewKind { get; set; }
        public long size { get; set; }
        public long createdAt { get; set; }
    }

    public class TransferFileItem
    {
        public int index { get; set; }
        public string name { get; set; }
        public string relativePath { get; set; }
        public string savedName { get; set; }
        public string savedPath { get; set; }
        public long size { get; set; }
        public string mime { get; set; }
        public long transferredBytes { get; set; }
        public string status { get; set; }
        public string mediaId { get; set; }
    }

    public class TransferRecord
    {
        public string transferId { get; set; }
        public string uploadToken { get; set; }
        public string direction { get; set; }
        public bool zeroCopy { get; set; }
        public string status { get; set; }
        public string senderId { get; set; }
        public string senderName { get; set; }
        public string platform { get; set; }
        public string targetDeviceId { get; set; }
        public string targetDeviceName { get; set; }
        public List<TransferFileItem> files { get; set; }
        public long totalSize { get; set; }
        public long transferredBytes { get; set; }
        public long speedBps { get; set; }
        public int etaSeconds { get; set; }
        public string error { get; set; }
        public long createdAt { get; set; }
        public long updatedAt { get; set; }
        public long startedAt { get; set; }
        public bool cancelled { get; set; }
    }

    public class PickupFileEntry
    {
        public int index { get; set; }
        public string name { get; set; }
        public string relativePath { get; set; }
        public long size { get; set; }
        public string mime { get; set; }
        public string previewKind { get; set; }
        public string mediaId { get; set; }
        public string downloadUrl { get; set; }
    }

    public class PickupRecord
    {
        public string code { get; set; }
        public long createdAt { get; set; }
        public long totalSize { get; set; }
        public List<PickupFileEntry> files { get; set; }
    }

    public static class Helpers
    {
        private static readonly RNGCryptoServiceProvider Rng = new RNGCryptoServiceProvider();
        private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static long NowMs()
        {
            return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds;
        }

        public static string RandomHex(int bytes)
        {
            var b = new byte[bytes];
            Rng.GetBytes(b);
            return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
        }

        public static string GeneratePin()
        {
            var b = new byte[4];
            Rng.GetBytes(b);
            uint v = BitConverter.ToUInt32(b, 0);
            return (1000 + (v % 9000)).ToString();
        }

        public static string GuessMime(string fileName, string fallback = "application/octet-stream")
        {
            string ext = (Path.GetExtension(fileName ?? "") ?? "").ToLowerInvariant();
            switch (ext)
            {
                case ".png": return "image/png";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".gif": return "image/gif";
                case ".webp": return "image/webp";
                case ".bmp": return "image/bmp";
                case ".svg": return "image/svg+xml";
                case ".mp4":
                case ".m4v": return "video/mp4";
                case ".mov": return "video/quicktime";
                case ".webm": return "video/webm";
                case ".mkv": return "video/x-matroska";
                case ".mp3": return "audio/mpeg";
                case ".m4a": return "audio/mp4";
                case ".wav": return "audio/wav";
                case ".flac": return "audio/flac";
                case ".ogg": return "audio/ogg";
                case ".pdf": return "application/pdf";
                case ".txt": return "text/plain; charset=utf-8";
                case ".md": return "text/markdown; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".zip": return "application/zip";
                case ".html": return "text/html; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".js": return "application/javascript; charset=utf-8";
                case ".ico": return "image/x-icon";
                default: return fallback;
            }
        }

        public static bool IsImage(string fileName, string mime = "")
        {
            if (!string.IsNullOrEmpty(mime) && mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase)) return true;
            string ext = (Path.GetExtension(fileName ?? "") ?? "").ToLowerInvariant();
            return ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".gif" || ext == ".webp" || ext == ".bmp" || ext == ".svg";
        }

        public static string GetPreviewKind(string fileName, string mime = "")
        {
            string m = (!string.IsNullOrEmpty(mime) ? mime : GuessMime(fileName)).ToLowerInvariant();
            if (IsImage(fileName, m)) return "image";
            if (m.StartsWith("video/")) return "video";
            if (m.StartsWith("audio/")) return "audio";
            if (m == "application/pdf") return "pdf";
            return "none";
        }

        public static string SanitizeFilename(string rawName)
        {
            string name = (rawName ?? "file").Trim().Replace('\\', '/');
            int slash = name.LastIndexOf('/');
            if (slash >= 0) name = name.Substring(slash + 1);
            name = Regex.Replace(name, "[<>:\"/\\\\|?*\\x00-\\x1F]", "_");
            if (string.IsNullOrEmpty(name) || name == "." || name == "..")
                name = "file_" + NowMs();
            if (name.Length > 200)
            {
                string ext = Path.GetExtension(name);
                if (ext.Length > 20) ext = ext.Substring(0, 20);
                name = name.Substring(0, 180) + ext;
            }
            return name;
        }

        public static string SanitizeRelativeDir(string rawRelPath)
        {
            if (string.IsNullOrWhiteSpace(rawRelPath)) return "";
            var parts = rawRelPath.Replace('\\', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .Where(s => s != "." && s != "..").ToList();
            if (parts.Count <= 1) return "";
            var dirs = parts.Take(parts.Count - 1)
                .Select(s => Regex.Replace(s, "[<>:\"/\\\\|?*\\x00-\\x1F]", "_"))
                .Select(s => s.Length > 80 ? s.Substring(0, 80) : s)
                .Where(s => !string.IsNullOrEmpty(s))
                .ToArray();
            return dirs.Length > 0 ? Path.Combine(dirs) : "";
        }

        public static Tuple<string, string, string> GetUniqueFilePath(string baseDir, string rawName, string relativePath = "")
        {
            string relDir = SanitizeRelativeDir(relativePath);
            string targetDir = string.IsNullOrEmpty(relDir) ? baseDir : Path.Combine(baseDir, relDir);
            Directory.CreateDirectory(targetDir);

            string safeName = SanitizeFilename(rawName);
            string ext = Path.GetExtension(safeName);
            string baseName = Path.GetFileNameWithoutExtension(safeName);

            string candidate = Path.Combine(targetDir, safeName);
            int counter = 1;
            while (File.Exists(candidate))
            {
                candidate = Path.Combine(targetDir, string.Format("{0} ({1}){2}", baseName, counter, ext));
                counter++;
            }
            string finalName = Path.GetFileName(candidate);
            string finalRel = string.IsNullOrEmpty(relDir)
                ? finalName
                : (relDir.Replace('\\', '/') + "/" + finalName);
            return Tuple.Create(candidate, finalName, finalRel);
        }

        public static List<TransferFileItem> ExpandLocalPaths(IEnumerable<string> paths)
        {
            var result = new List<TransferFileItem>();
            Action<string, string> walk = null;
            walk = (absPath, relPrefix) =>
            {
                if (string.IsNullOrEmpty(absPath)) return;
                if (Directory.Exists(absPath))
                {
                    string folder = Path.GetFileName(absPath.TrimEnd('\\', '/'));
                    string nextPrefix = string.IsNullOrEmpty(relPrefix) ? folder : (relPrefix + "/" + folder);
                    try
                    {
                        foreach (var entry in Directory.GetFileSystemEntries(absPath))
                            walk(entry, nextPrefix);
                    }
                    catch { }
                }
                else if (File.Exists(absPath))
                {
                    var fi = new FileInfo(absPath);
                    string name = fi.Name;
                    string rel = string.IsNullOrEmpty(relPrefix) ? "" : (relPrefix + "/" + name);
                    result.Add(new TransferFileItem
                    {
                        index = result.Count,
                        name = name,
                        savedName = name,
                        savedPath = absPath,
                        relativePath = rel,
                        size = fi.Length,
                        mime = GuessMime(name),
                        status = "ready"
                    });
                }
            };
            foreach (var p in paths ?? Enumerable.Empty<string>()) walk(p, "");
            return result;
        }
    }

    public static class ConfigManager
    {
        private static readonly object LockObj = new object();

        public static string GetConfigDir()
        {
            string env = Environment.GetEnvironmentVariable("LANDROP_CONFIG_DIR");
            if (!string.IsNullOrWhiteSpace(env)) return env;
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".landrop");
        }

        public static string GetConfigFile()
        {
            return Path.Combine(GetConfigDir(), "config.json");
        }

        public static AppConfig Load()
        {
            lock (LockObj)
            {
                Directory.CreateDirectory(GetConfigDir());
                string file = GetConfigFile();
                var d = File.Exists(file) ? JsonUtil.ParseDict(File.ReadAllText(file, Encoding.UTF8)) : new Dictionary<string, object>();

                string defaultSave = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "LanDrop");
                int envPort = 0;
                int.TryParse(Environment.GetEnvironmentVariable("LANDROP_PORT") ?? "", out envPort);
                int envDisc = 0;
                int.TryParse(Environment.GetEnvironmentVariable("LANDROP_DISCOVERY_PORT") ?? "", out envDisc);

                var cfg = new AppConfig
                {
                    deviceId = JsonUtil.GetStr(d, "deviceId", "win-" + Helpers.RandomHex(6)),
                    deviceName = JsonUtil.GetStr(d, "deviceName", Environment.MachineName),
                    port = envPort > 0 ? envPort : (int)JsonUtil.GetLong(d, "port", 45889),
                    discoveryPort = envDisc > 0 ? envDisc : (int)JsonUtil.GetLong(d, "discoveryPort", 45888),
                    saveDir = JsonUtil.GetStr(d, "saveDir", defaultSave),
                    requirePin = JsonUtil.GetBool(d, "requirePin", true),
                    requireConfirm = JsonUtil.GetBool(d, "requireConfirm", true),
                    pin = JsonUtil.GetStr(d, "pin", Helpers.GeneratePin()),
                    selectedIp = JsonUtil.GetStr(d, "selectedIp", ""),
                    autoSaveImages = JsonUtil.GetBool(d, "autoSaveImages", true),
                    autoCopyText = JsonUtil.GetBool(d, "autoCopyText", true),
                    hotkeySendClipboard = JsonUtil.GetStr(d, "hotkeySendClipboard", "CommandOrControl+Alt+S"),
                    contextMenuEnabled = JsonUtil.GetBool(d, "contextMenuEnabled", false),
                    theme = JsonUtil.GetStr(d, "theme", "auto"),
                    rememberedPeers = new List<RememberedPeer>(),
                    remotePeerTokens = new List<RemotePeerAuth>()
                };

                object rpObj;
                if (d.TryGetValue("rememberedPeers", out rpObj) && rpObj is object[])
                {
                    foreach (var item in (object[])rpObj)
                    {
                        var pd = item as Dictionary<string, object>;
                        if (pd == null) continue;
                        cfg.rememberedPeers.Add(new RememberedPeer
                        {
                            deviceId = JsonUtil.GetStr(pd, "deviceId"),
                            deviceName = JsonUtil.GetStr(pd, "deviceName", "鸿蒙设备"),
                            platform = JsonUtil.GetStr(pd, "platform", "harmonyos"),
                            token = JsonUtil.GetStr(pd, "token"),
                            createdAt = JsonUtil.GetLong(pd, "createdAt", Helpers.NowMs()),
                            lastSeen = JsonUtil.GetLong(pd, "lastSeen", Helpers.NowMs())
                        });
                    }
                }

                object rtObj;
                if (d.TryGetValue("remotePeerTokens", out rtObj) && rtObj is object[])
                {
                    foreach (var item in (object[])rtObj)
                    {
                        var pd = item as Dictionary<string, object>;
                        if (pd == null) continue;
                        cfg.remotePeerTokens.Add(new RemotePeerAuth
                        {
                            deviceId = JsonUtil.GetStr(pd, "deviceId"),
                            ip = JsonUtil.GetStr(pd, "ip"),
                            port = (int)JsonUtil.GetLong(pd, "port", 45889),
                            token = JsonUtil.GetStr(pd, "token"),
                            deviceName = JsonUtil.GetStr(pd, "deviceName")
                        });
                    }
                }

                try { Directory.CreateDirectory(cfg.saveDir); } catch { cfg.saveDir = defaultSave; Directory.CreateDirectory(cfg.saveDir); }
                Save(cfg);
                return cfg;
            }
        }

        public static void Save(AppConfig cfg)
        {
            lock (LockObj)
            {
                Directory.CreateDirectory(GetConfigDir());
                string json = JsonUtil.Serialize(cfg);
                File.WriteAllText(GetConfigFile(), json, new UTF8Encoding(false));
            }
        }
    }

    public static class NetworkUtil
    {
        private static readonly Regex VirtualRe = new Regex(
            "(vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|tailscale|zerotier|wireguard|clash|mihomo|sing-box|meta|tun|tap|vpn|loopback|bluetooth|radmin|hamachi)",
            RegexOptions.IgnoreCase);

        private static readonly Regex PreferredRe = new Regex(
            "(wi-?fi|wlan|无线|以太网|ethernet|local area|lan)",
            RegexOptions.IgnoreCase);

        private static string CalcBroadcast(IPAddress ip, IPAddress mask)
        {
            try
            {
                var ipBytes = ip.GetAddressBytes();
                var maskBytes = mask.GetAddressBytes();
                var b = new byte[4];
                for (int i = 0; i < 4; i++) b[i] = (byte)(ipBytes[i] | ~maskBytes[i]);
                return new IPAddress(b).ToString();
            }
            catch
            {
                return "255.255.255.255";
            }
        }

        private static int Score(string name, string ip)
        {
            int s = 0;
            if (ip.StartsWith("192.168.")) s += 60;
            else if (ip.StartsWith("10.")) s += 45;
            else if (ip.StartsWith("172.")) s += 35;
            else if (ip.StartsWith("169.254.")) s -= 100;
            else if (ip.StartsWith("198.18.")) s -= 90;
            else if (ip.StartsWith("100.")) s -= 40;

            if (PreferredRe.IsMatch(name)) s += 40;
            if (VirtualRe.IsMatch(name)) s -= 80;
            return s;
        }

        public static List<NicInfo> GetInterfaces()
        {
            var list = new List<NicInfo>();
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    var props = ni.GetIPProperties();
                    foreach (var ua in props.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string ip = ua.Address.ToString();
                        if (ip.StartsWith("127.") || ip.StartsWith("169.254.")) continue;
                        string mask = ua.IPv4Mask != null ? ua.IPv4Mask.ToString() : "255.255.255.0";
                        bool isVirt = VirtualRe.IsMatch(ni.Name) || VirtualRe.IsMatch(ni.Description) || ip.StartsWith("198.18.");
                        list.Add(new NicInfo
                        {
                            name = ni.Name,
                            ip = ip,
                            netmask = mask,
                            broadcast = ua.IPv4Mask != null ? CalcBroadcast(ua.Address, ua.IPv4Mask) : "255.255.255.255",
                            score = Score(ni.Name + " " + ni.Description, ip),
                            isVirtual = isVirt
                        });
                    }
                }
            }
            catch { }
            list.Sort((a, b) => b.score.CompareTo(a.score));
            return list;
        }

        public static string GetPrimaryIp(string preferred)
        {
            var list = GetInterfaces();
            if (!string.IsNullOrEmpty(preferred) && list.Any(i => i.ip == preferred)) return preferred;
            return list.Count > 0 ? list[0].ip : "127.0.0.1";
        }
    }
}
