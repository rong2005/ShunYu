package com.rong2005.shunyu;

import android.content.Context;
import android.net.wifi.WifiManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * 3-Layer High-Reliability LAN Discovery (100% parity with HarmonyOS DiscoveryService):
 * 1) Physical Wi-Fi IP detection (ignores VPN/TUN) + UDP directed subnet/multicast/global broadcast
 * 2) Fast 32-thread /24 HTTP subnet scan on port 45889 (with Double-NAT upstream subnet coverage)
 * 3) Mutual /api/discovery/announce back to Windows/HarmonyOS peers + abortScan() on connect
 */
public class DiscoveryService {

    public interface PeersListener {
        void onPeersChanged(List<Models.PeerDevice> peers);
    }

    private static final long PEER_TTL_MS = 30000L;

    private final Context ctx;
    private volatile String deviceId;
    private volatile String deviceName;
    private volatile String localIp = "";
    private volatile String subnetBroadcast = "";
    private final ConcurrentHashMap<String, Models.PeerDevice> peers = new ConcurrentHashMap<>();
    private final PeersListener listener;

    private volatile boolean running = false;
    private volatile boolean scanning = false;
    private volatile boolean scanAborted = false;
    private DatagramSocket udpSocket;
    private WifiManager.MulticastLock multicastLock;
    private ScheduledExecutorService scheduler;
    private final ExecutorService scanPool = Executors.newFixedThreadPool(32);

    public DiscoveryService(Context ctx, String deviceId, String deviceName, PeersListener listener) {
        this.ctx = ctx.getApplicationContext();
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.listener = listener;
    }

    public String getLocalIp() {
        refreshWifiNetwork();
        return localIp;
    }

    public void setDeviceId(String id) {
        if (id != null && !id.isEmpty()) {
            this.deviceId = id;
        }
    }

    public void setDeviceName(String name) {
        if (name != null && !name.isEmpty()) {
            this.deviceName = name;
            sendUdpAsync("LANDROP_HELLO", "");
        }
    }

    public void abortScan() {
        this.scanAborted = true;
    }

    private static boolean isPrivateLanIp(String ip) {
        return ip != null && (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172."));
    }

    public void refreshWifiNetwork() {
        try {
            String bestIp = "";
            String bestBroadcast = "";
            Enumeration<NetworkInterface> nics = NetworkInterface.getNetworkInterfaces();
            while (nics != null && nics.hasMoreElements()) {
                NetworkInterface nic = nics.nextElement();
                if (!nic.isUp() || nic.isLoopback() || nic.isVirtual()) continue;
                String nName = nic.getName() != null ? nic.getName().toLowerCase() : "";
                if (nName.contains("tun") || nName.contains("tap") || nName.contains("ppp")
                        || nName.contains("rmnet") || nName.contains("ccmni")) {
                    continue;
                }
                for (InterfaceAddress ia : nic.getInterfaceAddresses()) {
                    InetAddress addr = ia.getAddress();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (isPrivateLanIp(ip)) {
                            boolean isWifi = nName.startsWith("wlan") || nName.startsWith("eth") || nName.startsWith("ap");
                            if (bestIp.isEmpty() || isWifi) {
                                bestIp = ip;
                                InetAddress bc = ia.getBroadcast();
                                if (bc != null) {
                                    bestBroadcast = bc.getHostAddress();
                                } else {
                                    String[] parts = ip.split("\\.");
                                    if (parts.length == 4) {
                                        bestBroadcast = parts[0] + "." + parts[1] + "." + parts[2] + ".255";
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if (!bestIp.isEmpty()) {
                this.localIp = bestIp;
                this.subnetBroadcast = bestBroadcast;
            }
        } catch (Exception ignored) {
        }
    }

    public void start() {
        if (running) return;
        running = true;
        refreshWifiNetwork();

        try {
            WifiManager wm = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                multicastLock = wm.createMulticastLock("ShunYuMulticast");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }
        } catch (Exception ignored) {
        }

        Thread udpThread = new Thread(this::udpListenLoop, "ShunYu-UDP");
        udpThread.setDaemon(true);
        udpThread.start();

        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleAtFixedRate(() -> {
            if (!running) return;
            refreshWifiNetwork();
            broadcastPacket("LANDROP_HELLO", "");
            pruneStale();
        }, 0, 3, TimeUnit.SECONDS);
    }

    private void udpListenLoop() {
        try {
            MulticastSocket ms = new MulticastSocket(null);
            ms.setReuseAddress(true);
            try {
                ms.bind(new InetSocketAddress(Models.DISCOVERY_PORT));
            } catch (Exception e) {
                ms.bind(new InetSocketAddress(0));
            }
            ms.setBroadcast(true);
            try {
                ms.joinGroup(InetAddress.getByName(Models.MULTICAST_ADDR));
            } catch (Exception ignored) {
            }
            this.udpSocket = ms;

            broadcastPacket("LANDROP_PROBE", "");
            broadcastPacket("LANDROP_HELLO", "");

            byte[] buf = new byte[4096];
            while (running) {
                DatagramPacket dp = new DatagramPacket(buf, buf.length);
                ms.receive(dp);
                String text = new String(dp.getData(), dp.getOffset(), dp.getLength(), StandardCharsets.UTF_8);
                String remoteAddr = dp.getAddress() != null ? dp.getAddress().getHostAddress() : "";
                handleIncomingUdp(text, remoteAddr);
            }
        } catch (Exception ignored) {
        }
    }

    public void stop() {
        running = false;
        scanAborted = true;
        sendUdpAsync("LANDROP_BYE", "");
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
        try {
            if (udpSocket != null) udpSocket.close();
        } catch (Exception ignored) {
        }
        udpSocket = null;
        try {
            if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
        } catch (Exception ignored) {
        }
        multicastLock = null;
    }

    public void probe() {
        refreshWifiNetwork();
        sendUdpAsync("LANDROP_PROBE", "");
    }

    public List<Models.PeerDevice> activeScanBlocking(String hintIp) {
        refreshWifiNetwork();
        long scanStart = System.currentTimeMillis();
        sendUdpAsync("LANDROP_PROBE", "");
        sendUdpAsync("LANDROP_HELLO", "");

        if (scanning) {
            return getPeerList();
        }
        scanning = true;
        scanAborted = false;

        try {
            String hint = hintIp != null ? hintIp.trim() : "";
            String baseIp = !localIp.isEmpty() ? localIp : hint;
            List<String> prefixes = new ArrayList<>();
            String[] parts = baseIp.split("\\.");
            if (parts.length == 4 && isPrivateLanIp(baseIp)) {
                prefixes.add(parts[0] + "." + parts[1] + "." + parts[2] + ".");
            }
            String[] commonSubnets = {"192.168.1.", "192.168.0.", "192.168.3.", "192.168.31."};
            for (String sub : commonSubnets) {
                if (!prefixes.contains(sub)) {
                    if ("192.168.1.".equals(sub) || "192.168.0.".equals(sub) || prefixes.isEmpty()) {
                        prefixes.add(sub);
                    }
                }
            }

            List<String> priorityTargets = new ArrayList<>();
            List<String> remainingTargets = new ArrayList<>();
            Set<String> seen = new HashSet<>();

            if (!hint.isEmpty() && !hint.equals(localIp)) {
                priorityTargets.add(hint);
                seen.add(hint);
            }
            for (String prefix : prefixes) {
                for (int last = 1; last <= 254; last++) {
                    String cand = prefix + last;
                    if (cand.equals(localIp) || seen.contains(cand)) continue;
                    seen.add(cand);
                    if (last <= 40) {
                        priorityTargets.add(cand);
                    } else {
                        remainingTargets.add(cand);
                    }
                }
            }

            List<String> allTargets = new ArrayList<>(priorityTargets.size() + remainingTargets.size());
            allTargets.addAll(priorityTargets);
            allTargets.addAll(remainingTargets);

            int batchSize = 32;
            for (int start = 0; start < allTargets.size(); start += batchSize) {
                if (scanAborted || !running) break;
                int end = Math.min(allTargets.size(), start + batchSize);
                List<Future<?>> futures = new ArrayList<>(end - start);
                for (int i = start; i < end; i++) {
                    final String ip = allTargets.get(i);
                    futures.add(scanPool.submit(() -> probeHttpHost(ip, Models.HTTP_PORT)));
                }
                for (Future<?> f : futures) {
                    try {
                        f.get(800, TimeUnit.MILLISECONDS);
                    } catch (Exception ignored) {
                    }
                }
            }

            // Prune offline peers not seen during this fresh scan
            if (!scanAborted) {
                boolean removed = false;
                for (Map.Entry<String, Models.PeerDevice> entry : peers.entrySet()) {
                    if (entry.getValue().lastSeen < scanStart) {
                        peers.remove(entry.getKey());
                        removed = true;
                    }
                }
                if (removed) emitPeers();
            }

            return getPeerList();
        } finally {
            scanning = false;
        }
    }

    private void probeHttpHost(String ip, int port) {
        if (scanAborted) return;
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://" + ip + ":" + port + "/api/info");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(260);
            conn.setReadTimeout(350);
            if (conn.getResponseCode() == 200) {
                String body = readStreamText(conn);
                JSONObject info = new JSONObject(body);
                String pid = info.optString("deviceId", "");
                if (!pid.isEmpty() && !pid.equals(deviceId)) {
                    Models.PeerDevice peer = new Models.PeerDevice();
                    peer.deviceId = pid;
                    peer.deviceName = info.optString("deviceName", "Windows (" + ip + ")");
                    peer.platform = info.optString("platform", "windows");
                    peer.ip = ip;
                    peer.port = info.optInt("port", port);
                    peer.requirePin = info.optBoolean("requirePin", false);
                    peer.requireConfirm = info.optBoolean("requireConfirm", true);
                    peer.lastSeen = System.currentTimeMillis();
                    peers.put(peer.deviceId, peer);
                    emitPeers();
                    announceToHost(ip, peer.port);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void announceToHost(String ip, int port) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://" + ip + ":" + port + "/api/discovery/announce");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(1200);
            conn.setReadTimeout(1500);
            conn.setRequestProperty("Content-Type", "application/json");
            JSONObject body = new JSONObject();
            body.put("deviceId", deviceId);
            body.put("deviceName", deviceName);
            body.put("platform", "android");
            body.put("ip", localIp);
            body.put("port", Models.HTTP_PORT);
            body.put("requirePin", false);
            body.put("requireConfirm", true);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            conn.getResponseCode();
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void sendUdpAsync(String type, String singleTarget) {
        scanPool.execute(() -> broadcastPacket(type, singleTarget));
    }

    private void broadcastPacket(String type, String singleTarget) {
        DatagramSocket sock = this.udpSocket;
        if (sock == null || sock.isClosed()) return;
        try {
            JSONObject pkt = new JSONObject();
            pkt.put("type", type);
            pkt.put("version", 1);
            pkt.put("deviceId", deviceId);
            pkt.put("deviceName", deviceName);
            pkt.put("platform", "android");
            pkt.put("ip", localIp);
            pkt.put("port", Models.HTTP_PORT);
            pkt.put("requirePin", false);
            pkt.put("requireConfirm", true);
            JSONArray caps = new JSONArray();
            caps.put("file");
            caps.put("text");
            caps.put("image");
            caps.put("clipboard");
            pkt.put("capabilities", caps);
            pkt.put("ts", System.currentTimeMillis());

            byte[] data = pkt.toString().getBytes(StandardCharsets.UTF_8);
            List<String> targets = new ArrayList<>();
            if (singleTarget != null && !singleTarget.isEmpty()) {
                targets.add(singleTarget);
            } else {
                if (!subnetBroadcast.isEmpty()) targets.add(subnetBroadcast);
                targets.add(Models.MULTICAST_ADDR);
                targets.add("255.255.255.255");
            }
            for (String target : targets) {
                try {
                    InetAddress addr = InetAddress.getByName(target);
                    DatagramPacket dp = new DatagramPacket(data, data.length, addr, Models.DISCOVERY_PORT);
                    sock.send(dp);
                } catch (Exception ignored) {
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void handleIncomingUdp(String text, String remoteAddr) {
        try {
            JSONObject pkt = new JSONObject(text);
            String type = pkt.optString("type", "");
            String pid = pkt.optString("deviceId", "");
            if (pid.isEmpty() || pid.equals(deviceId)) return;

            if ("LANDROP_PROBE".equals(type)) {
                broadcastPacket("LANDROP_HELLO", remoteAddr);
                if (!pkt.optString("deviceName", "").isEmpty()) {
                    recordPeer(pkt, remoteAddr);
                }
                return;
            }
            if ("LANDROP_BYE".equals(type)) {
                if (peers.remove(pid) != null) emitPeers();
                return;
            }
            if ("LANDROP_HELLO".equals(type)) {
                recordPeer(pkt, remoteAddr);
            }
        } catch (Exception ignored) {
        }
    }

    private void recordPeer(JSONObject pkt, String remoteAddr) {
        Models.PeerDevice peer = new Models.PeerDevice();
        peer.deviceId = pkt.optString("deviceId", "");
        peer.deviceName = pkt.optString("deviceName", "Windows 电脑");
        peer.platform = pkt.optString("platform", "windows");
        peer.ip = (remoteAddr != null && !remoteAddr.isEmpty()) ? remoteAddr : pkt.optString("ip", "");
        peer.port = pkt.optInt("port", Models.HTTP_PORT);
        peer.requirePin = pkt.optBoolean("requirePin", false);
        peer.requireConfirm = pkt.optBoolean("requireConfirm", true);
        peer.lastSeen = System.currentTimeMillis();
        peers.put(peer.deviceId, peer);
        emitPeers();
    }

    private void pruneStale() {
        long now = System.currentTimeMillis();
        boolean changed = false;
        for (Map.Entry<String, Models.PeerDevice> entry : peers.entrySet()) {
            if (now - entry.getValue().lastSeen > PEER_TTL_MS) {
                peers.remove(entry.getKey());
                changed = true;
            }
        }
        if (changed) emitPeers();
    }

    public List<Models.PeerDevice> getPeerList() {
        List<Models.PeerDevice> list = new ArrayList<>(peers.values());
        Collections.sort(list, (a, b) -> Long.compare(b.lastSeen, a.lastSeen));
        return list;
    }

    private void emitPeers() {
        if (listener != null) {
            listener.onPeersChanged(getPeerList());
        }
    }

    private static String readStreamText(HttpURLConnection conn) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
        }
        return sb.toString();
    }
}
