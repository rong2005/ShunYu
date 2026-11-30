package com.rong2005.shunyu;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Full-speed LAN Transfer Engine (100% protocol parity with HarmonyOS TransferClient):
 * - Single-TCP 512 KB raw streaming upload (TCP_NODELAY + 1 MB sendBufferSize)
 * - Automatic /offset byte-exact resume + 2 MB HTTP chunked fallback
 * - Zero-RAM streaming download directly to disk
 * - Persistent stableDeviceId, privacy consent, saved host profile, and received files list
 */
public class TransferClient {

    public interface Callbacks {
        void onConnectionChange(boolean connected, String serverName);
        void onMessagesInit(List<Models.ChatMessage> messages);
        void onMessageNew(Models.ChatMessage message);
        void onMessagesClear();
        void onIncomingTransfer(Models.TransferInfo transfer);
        void onProgress(Models.TransferProgressState progress);
    }

    private static final String PREFS_NAME = "shunyu_prefs";

    private final Context ctx;
    private volatile String hostIp = "";
    private volatile int hostPort = Models.HTTP_PORT;
    private volatile String token = "";
    private volatile String deviceId;
    private volatile String deviceName;
    private SimpleWebSocketClient ws;
    private final Callbacks callbacks;
    private final ExecutorService broadcastPool = Executors.newCachedThreadPool();

    public TransferClient(Context ctx, String deviceId, String deviceName, Callbacks callbacks) {
        this.ctx = ctx.getApplicationContext();
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.callbacks = callbacks;
    }

    private SharedPreferences prefs() {
        return ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public boolean isPrivacyAccepted() {
        return prefs().getBoolean("privacyAccepted", false);
    }

    public void setPrivacyAccepted(boolean accepted) {
        prefs().edit().putBoolean("privacyAccepted", accepted).apply();
    }

    public String getOrCreateDeviceId() {
        String saved = prefs().getString("stableDeviceId", "");
        if (saved != null && !saved.isEmpty()) {
            this.deviceId = saved;
            return saved;
        }
        String created = "an-" + Long.toHexString(System.currentTimeMillis() & 0xFFFFFFL)
                + Integer.toHexString(new Random().nextInt(65536));
        prefs().edit().putString("stableDeviceId", created).apply();
        this.deviceId = created;
        return created;
    }

    public List<Models.ReceivedFileItem> loadReceivedFiles() {
        List<Models.ReceivedFileItem> list = new ArrayList<>();
        try {
            String raw = prefs().getString("receivedFilesJson", "[]");
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Models.ReceivedFileItem item = Models.ReceivedFileItem.fromJson(o);
                boolean exists = false;
                if (item.localPath != null && !item.localPath.isEmpty() && new File(item.localPath).exists()) {
                    exists = true;
                } else if (item.publicUri != null && !item.publicUri.isEmpty()) {
                    exists = true;
                }
                if (exists) list.add(item);
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    public void saveReceivedFiles(List<Models.ReceivedFileItem> list) {
        try {
            JSONArray arr = new JSONArray();
            int limit = Math.min(list.size(), 60);
            for (int i = 0; i < limit; i++) {
                arr.put(list.get(i).toJson());
            }
            prefs().edit().putString("receivedFilesJson", arr.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    public Models.SavedHostProfile loadSavedHost() {
        SharedPreferences p = prefs();
        String ip = p.getString("hostIp", "");
        int port = p.getInt("hostPort", Models.HTTP_PORT);
        String tk = p.getString("token", "");
        String name = p.getString("serverName", "");
        if (ip != null && !ip.isEmpty() && tk != null && !tk.isEmpty()) {
            Models.SavedHostProfile prof = new Models.SavedHostProfile();
            prof.ip = ip;
            prof.port = port;
            prof.token = tk;
            prof.serverName = name;
            return prof;
        }
        return null;
    }

    public void saveHost(String ip, int port, String tk, String serverName) {
        prefs().edit()
                .putString("hostIp", ip)
                .putInt("hostPort", port)
                .putString("token", tk)
                .putString("serverName", serverName)
                .apply();
    }

    public void clearSavedHost() {
        prefs().edit().remove("token").apply();
    }

    public void setDeviceName(String name) {
        this.deviceName = name;
        try {
            JSONObject data = new JSONObject();
            data.put("deviceName", name);
            sendWs("peer:rename", data);
        } catch (Exception ignored) {
        }
    }

    public String getBaseUrl() {
        return "http://" + hostIp + ":" + hostPort;
    }

    public String getAuthMediaUrl(String path) {
        String sep = path.contains("?") ? "&" : "?";
        return getBaseUrl() + path + sep + "token=" + urlEncode(token);
    }

    public Models.PairResponse pairAndConnect(String ip, int port, String pin, String existingToken) {
        this.hostIp = ip != null ? ip.trim() : "";
        this.hostPort = port > 0 ? port : Models.HTTP_PORT;
        Models.PairResponse result = new Models.PairResponse();

        HttpURLConnection conn = null;
        try {
            URL url = new URL(getBaseUrl() + "/api/pair");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Content-Type", "application/json");

            JSONObject body = new JSONObject();
            body.put("pin", pin != null ? pin.trim() : "");
            body.put("token", existingToken != null ? existingToken.trim() : "");
            body.put("deviceId", deviceId);
            body.put("deviceName", deviceName);
            body.put("platform", "android");
            body.put("remember", true);

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            String respText = readResponseBody(conn);
            JSONObject parsed = new JSONObject(respText.isEmpty() ? "{}" : respText);

            if (code >= 200 && code < 300 && parsed.optBoolean("ok", false) && !parsed.optString("token", "").isEmpty()) {
                this.token = parsed.optString("token", "");
                JSONObject srv = parsed.optJSONObject("server");
                String serverName = srv != null && !srv.optString("deviceName", "").isEmpty()
                        ? srv.optString("deviceName")
                        : (this.hostIp + ":" + this.hostPort);

                saveHost(this.hostIp, this.hostPort, this.token, serverName);
                connectWebSocket(serverName);

                result.ok = true;
                result.token = this.token;
                result.serverName = serverName;
                result.reconnected = parsed.optBoolean("reconnected", false);
                return result;
            }
            result.ok = false;
            String msg = parsed.optString("message", "");
            if (msg.isEmpty()) msg = parsed.optString("error", "连接失败 (" + code + ")");
            result.message = msg;
            return result;
        } catch (Exception e) {
            result.ok = false;
            result.message = "无法连接 " + this.hostIp + ":" + this.hostPort + "，请确认在同一局域网且已放行防火墙";
            return result;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public void disconnect() {
        if (ws != null) {
            ws.close();
            ws = null;
        }
        callbacks.onConnectionChange(false, "");
    }

    private void connectWebSocket(String serverName) {
        if (ws != null) {
            ws.close();
            ws = null;
        }
        String wsUrl = "ws://" + hostIp + ":" + hostPort + "/ws?role=peer"
                + "&token=" + urlEncode(token)
                + "&deviceId=" + urlEncode(deviceId)
                + "&deviceName=" + urlEncode(deviceName)
                + "&platform=android";

        SimpleWebSocketClient client = new SimpleWebSocketClient(wsUrl, new SimpleWebSocketClient.Listener() {
            @Override
            public void onOpen() {
                callbacks.onConnectionChange(true, serverName);
            }

            @Override
            public void onMessage(String text) {
                try {
                    JSONObject env = new JSONObject(text);
                    String event = env.optString("event", "");
                    if ("init".equals(event)) {
                        JSONObject data = env.optJSONObject("data");
                        List<Models.ChatMessage> list = new ArrayList<>();
                        if (data != null) {
                            JSONArray arr = data.optJSONArray("messages");
                            if (arr != null) {
                                for (int i = 0; i < arr.length(); i++) {
                                    JSONObject mo = arr.optJSONObject(i);
                                    if (mo != null) list.add(Models.ChatMessage.fromJson(mo));
                                }
                            }
                        }
                        callbacks.onMessagesInit(list);
                    } else if ("message:new".equals(event)) {
                        JSONObject data = env.optJSONObject("data");
                        if (data != null) callbacks.onMessageNew(Models.ChatMessage.fromJson(data));
                    } else if ("messages:clear".equals(event)) {
                        callbacks.onMessagesClear();
                    } else if ("transfer:incoming".equals(event)) {
                        JSONObject data = env.optJSONObject("data");
                        if (data != null) callbacks.onIncomingTransfer(Models.TransferInfo.fromJson(data));
                    }
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onClose() {
                callbacks.onConnectionChange(false, "");
            }

            @Override
            public void onError(String message) {
                callbacks.onConnectionChange(false, "");
            }
        });
        this.ws = client;
        client.connect();
    }

    public void sendWs(String event, JSONObject data) {
        SimpleWebSocketClient c = this.ws;
        if (c == null) return;
        try {
            JSONObject env = new JSONObject();
            env.put("event", event);
            env.put("data", data);
            c.sendText(env.toString());
        } catch (Exception ignored) {
        }
    }

    public boolean sendText(String content) {
        String trimmed = content != null ? content.trim() : "";
        if (trimmed.isEmpty() || token.isEmpty()) return false;
        HttpURLConnection conn = null;
        try {
            URL url = new URL(getBaseUrl() + "/api/messages/text");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-LanDrop-Token", token);
            JSONObject body = new JSONObject();
            body.put("content", trimmed);
            body.put("senderId", deviceId);
            body.put("senderName", deviceName);
            body.put("platform", "android");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public int broadcastTextToPeers(List<Models.PeerDevice> peers, String content) {
        String trimmed = content != null ? content.trim() : "";
        if (trimmed.isEmpty() || peers == null || peers.isEmpty()) return 0;
        List<Future<Boolean>> futures = new ArrayList<>();
        for (Models.PeerDevice p : peers) {
            futures.add(broadcastPool.submit(() -> postTextToSinglePeer(p, trimmed)));
        }
        int okCount = 0;
        for (Future<Boolean> f : futures) {
            try {
                if (Boolean.TRUE.equals(f.get())) okCount++;
            } catch (Exception ignored) {
            }
        }
        return okCount;
    }

    private boolean postTextToSinglePeer(Models.PeerDevice peer, String content) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://" + peer.ip + ":" + peer.port + "/api/messages/text");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(3000);
            conn.setRequestProperty("Content-Type", "application/json");
            if (peer.ip.equals(hostIp) && !token.isEmpty()) {
                conn.setRequestProperty("X-LanDrop-Token", token);
            }
            JSONObject body = new JSONObject();
            body.put("content", content);
            body.put("senderId", deviceId);
            body.put("senderName", deviceName);
            body.put("platform", "android");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public boolean sendImageFromUri(Uri uri) {
        if (token.isEmpty() || uri == null) return false;
        String name = PublicFileHelper.queryDisplayName(ctx, uri);
        long size = PublicFileHelper.queryFileSize(ctx, uri);
        String mime = Models.guessMimeFromName(name);

        if (mime.startsWith("video/") || size > 2L * 1024 * 1024 || size <= 0) {
            List<Uri> one = new ArrayList<>();
            one.add(uri);
            return "OK".equals(sendFilesFromUris(one));
        }

        HttpURLConnection conn = null;
        try {
            emitProgress(true, "正在发送图片", name, 0, size, 0, 20);
            ByteArrayOutputStream baos = new ByteArrayOutputStream((int) size);
            try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
                if (in == null) return false;
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) baos.write(buf, 0, n);
            }
            byte[] imgBytes = baos.toByteArray();

            URL url = new URL(getBaseUrl() + "/api/messages/image");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(imgBytes.length);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("Content-Type", mime);
            conn.setRequestProperty("X-LanDrop-Token", token);
            conn.setRequestProperty("X-File-Name", urlEncode(name));
            conn.setRequestProperty("X-Mime-Type", mime);
            conn.setRequestProperty("X-Sender-Id", deviceId);
            conn.setRequestProperty("X-Sender-Name", urlEncode(deviceName));
            conn.setRequestProperty("X-Platform", "android");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(imgBytes);
            }
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
            clearProgress();
        }
    }

    public String sendFilesFromUris(List<Uri> uris) {
        if (token.isEmpty() || uris == null || uris.isEmpty()) {
            return "请先连接电脑";
        }
        try {
            JSONArray filesMeta = new JSONArray();
            List<String> names = new ArrayList<>();
            List<Long> sizes = new ArrayList<>();
            long totalSize = 0L;

            for (Uri uri : uris) {
                String name = PublicFileHelper.queryDisplayName(ctx, uri);
                long sz = PublicFileHelper.queryFileSize(ctx, uri);
                if (sz <= 0) {
                    // Fallback exact count via stream if provider doesn't expose size
                    try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
                        if (in != null) {
                            byte[] tmp = new byte[65536];
                            int n;
                            while ((n = in.read(tmp)) > 0) sz += n;
                        }
                    }
                }
                names.add(name);
                sizes.add(sz);
                totalSize += sz;

                JSONObject m = new JSONObject();
                m.put("name", name);
                m.put("size", sz);
                m.put("mime", Models.guessMimeFromName(name));
                filesMeta.put(m);
            }

            emitProgress(true, "等待电脑确认接收…", "共 " + uris.size() + " 个文件", 0, totalSize, 0, 0);

            String transferId;
            String uploadToken;
            String status;
            HttpURLConnection reqConn = null;
            try {
                URL url = new URL(getBaseUrl() + "/api/transfer/request");
                reqConn = (HttpURLConnection) url.openConnection();
                reqConn.setRequestMethod("POST");
                reqConn.setDoOutput(true);
                reqConn.setConnectTimeout(8000);
                reqConn.setReadTimeout(10000);
                reqConn.setRequestProperty("Content-Type", "application/json");
                reqConn.setRequestProperty("X-LanDrop-Token", token);
                JSONObject reqBody = new JSONObject();
                reqBody.put("senderId", deviceId);
                reqBody.put("senderName", deviceName);
                reqBody.put("platform", "android");
                reqBody.put("files", filesMeta);
                try (OutputStream os = reqConn.getOutputStream()) {
                    os.write(reqBody.toString().getBytes(StandardCharsets.UTF_8));
                }
                int code = reqConn.getResponseCode();
                JSONObject parsed = new JSONObject(readResponseBody(reqConn));
                if (code < 200 || code >= 300 || parsed.optString("transferId", "").isEmpty()) {
                    clearProgress();
                    return parsed.optString("error", "发起传输失败");
                }
                transferId = parsed.optString("transferId");
                uploadToken = parsed.optString("uploadToken", "");
                status = parsed.optString("status", "pending");
            } finally {
                if (reqConn != null) reqConn.disconnect();
            }

            long deadline = System.currentTimeMillis() + 60000L;
            while ("pending".equals(status) && System.currentTimeMillis() < deadline) {
                Thread.sleep(600);
                HttpURLConnection stConn = null;
                try {
                    URL url = new URL(getBaseUrl() + "/api/transfer/" + transferId + "/status");
                    stConn = (HttpURLConnection) url.openConnection();
                    stConn.setRequestProperty("X-LanDrop-Token", token);
                    stConn.setConnectTimeout(5000);
                    stConn.setReadTimeout(5000);
                    JSONObject st = new JSONObject(readResponseBody(stConn));
                    status = st.optString("status", status);
                    if ("rejected".equals(status)) {
                        clearProgress();
                        return "电脑端拒绝了此次传输";
                    }
                    if ("cancelled".equals(status)) {
                        clearProgress();
                        return "传输已取消";
                    }
                } finally {
                    if (stConn != null) stConn.disconnect();
                }
            }
            if ("pending".equals(status)) {
                clearProgress();
                return "等待确认超时";
            }

            long sentPrev = 0L;
            long t0 = System.currentTimeMillis();
            for (int i = 0; i < uris.size(); i++) {
                Uri uri = uris.get(i);
                String fName = names.get(i);
                long fSize = sizes.get(i);

                boolean ok = false;
                for (int attempt = 1; attempt <= 2 && !ok; attempt++) {
                    long resumeOffset = attempt > 1 ? Math.min(fSize, queryResumeOffset(transferId, i)) : 0L;
                    ok = uploadFileOverRawTcp(uri, fName, fSize, transferId, i, uploadToken, resumeOffset, sentPrev, totalSize, t0, uris.size());
                    if (!ok && attempt < 2) Thread.sleep(400);
                }
                if (!ok) {
                    ok = uploadFileHttpChunkedFallback(uri, fName, fSize, transferId, i, uploadToken, sentPrev, totalSize, t0, uris.size());
                }
                if (!ok) {
                    clearProgress();
                    return "文件 " + fName + " 发送失败";
                }
                sentPrev += fSize;
            }
            clearProgress();
            return "OK";
        } catch (Exception e) {
            clearProgress();
            return "发送失败：" + (e.getMessage() != null ? e.getMessage() : "网络中断");
        }
    }

    private long queryResumeOffset(String transferId, int fileIndex) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(getBaseUrl() + "/api/transfer/" + transferId + "/file/" + fileIndex + "/offset");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestProperty("X-LanDrop-Token", token);
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                JSONObject o = new JSONObject(readResponseBody(conn));
                return Math.max(0L, o.optLong("offset", 0L));
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return 0L;
    }

    /**
     * Line-rate single-TCP 512 KB streaming uploader (matches HarmonyOS & Windows native speeds).
     */
    private boolean uploadFileOverRawTcp(
            Uri uri, String fileName, long fileSize,
            String transferId, int fileIndex, String uploadToken,
            long startOffset, long sentPrev, long totalSize, long t0, int totalCount
    ) {
        Socket sock = null;
        try {
            sock = new Socket();
            sock.setTcpNoDelay(true);
            sock.setSendBufferSize(1024 * 1024);
            sock.setReceiveBufferSize(65536);
            sock.setSoTimeout(30000);
            sock.connect(new InetSocketAddress(hostIp, hostPort), 8000);

            long toSend = Math.max(0L, fileSize - startOffset);
            String hdr = "POST /api/transfer/" + transferId + "/file/" + fileIndex + " HTTP/1.1\r\n" +
                    "Host: " + hostIp + ":" + hostPort + "\r\n" +
                    "Content-Type: application/octet-stream\r\n" +
                    "X-LanDrop-Token: " + token + "\r\n" +
                    "X-Upload-Token: " + uploadToken + "\r\n" +
                    "X-Upload-Offset: " + startOffset + "\r\n" +
                    "X-Upload-Final: 1\r\n" +
                    "Content-Length: " + toSend + "\r\n" +
                    "Connection: close\r\n\r\n";

            OutputStream out = new BufferedOutputStream(sock.getOutputStream(), 512 * 1024);
            out.write(hdr.getBytes(StandardCharsets.ISO_8859_1));
            out.flush();

            try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
                if (in == null) return false;
                skipFully(in, startOffset);

                byte[] buf = new byte[512 * 1024];
                long offset = startOffset;
                long lastEmit = 0L;
                while (offset < fileSize) {
                    int want = (int) Math.min(buf.length, fileSize - offset);
                    int n = in.read(buf, 0, want);
                    if (n <= 0) break;
                    out.write(buf, 0, n);
                    offset += n;

                    long now = System.currentTimeMillis();
                    if (now - lastEmit >= 120 || offset >= fileSize) {
                        lastEmit = now;
                        long totalSent = sentPrev + offset;
                        double elapsed = Math.max(0.05, (now - t0) / 1000.0);
                        long speed = (long) (totalSent / elapsed);
                        int pct = totalSize > 0 ? (int) Math.min(100, (totalSent * 100L) / totalSize) : 100;
                        emitProgress(true, "⚡ 满速直传 (" + (fileIndex + 1) + "/" + totalCount + ")",
                                fileName, totalSent, totalSize, speed, pct);
                    }
                }
                out.flush();
            }

            BufferedReader br = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.ISO_8859_1));
            String statusLine = br.readLine();
            return statusLine != null && (statusLine.startsWith("HTTP/1.1 200") || statusLine.startsWith("HTTP/1.0 200"));
        } catch (Exception e) {
            return false;
        } finally {
            try {
                if (sock != null) sock.close();
            } catch (Exception ignored) {
            }
        }
    }

    private boolean uploadFileHttpChunkedFallback(
            Uri uri, String fileName, long fileSize,
            String transferId, int fileIndex, String uploadToken,
            long sentPrev, long totalSize, long t0, int totalCount
    ) {
        final int CHUNK_SIZE = 2 * 1024 * 1024;
        try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
            if (in == null) return false;
            long offset = Math.min(fileSize, queryResumeOffset(transferId, fileIndex));
            if (fileSize == 0) {
                return uploadSingleChunk(transferId, fileIndex, uploadToken, 0L, new byte[0], 0, true);
            }
            skipFully(in, offset);
            byte[] chunkBuf = new byte[CHUNK_SIZE];
            while (offset < fileSize) {
                int want = (int) Math.min(CHUNK_SIZE, fileSize - offset);
                int readTotal = 0;
                while (readTotal < want) {
                    int n = in.read(chunkBuf, readTotal, want - readTotal);
                    if (n <= 0) break;
                    readTotal += n;
                }
                if (readTotal <= 0) break;
                boolean isFinal = (offset + readTotal) >= fileSize;

                boolean ok = false;
                for (int attempt = 1; attempt <= 3 && !ok; attempt++) {
                    if (attempt > 1 && queryResumeOffset(transferId, fileIndex) >= offset + readTotal) {
                        ok = true;
                        break;
                    }
                    ok = uploadSingleChunk(transferId, fileIndex, uploadToken, offset, chunkBuf, readTotal, isFinal);
                    if (!ok && attempt < 3) Thread.sleep(500);
                }
                if (!ok) return false;

                offset += readTotal;
                long totalSent = sentPrev + offset;
                double elapsed = Math.max(0.05, (System.currentTimeMillis() - t0) / 1000.0);
                long speed = (long) (totalSent / elapsed);
                int pct = totalSize > 0 ? (int) Math.min(100, (totalSent * 100L) / totalSize) : 100;
                emitProgress(true, "分片续传中 (" + (fileIndex + 1) + "/" + totalCount + ")",
                        fileName, totalSent, totalSize, speed, pct);
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean uploadSingleChunk(
            String transferId, int fileIndex, String uploadToken,
            long offset, byte[] data, int len, boolean isFinal
    ) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(getBaseUrl() + "/api/transfer/" + transferId + "/file/" + fileIndex);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(len);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(60000);
            conn.setRequestProperty("Content-Type", "application/octet-stream");
            conn.setRequestProperty("X-LanDrop-Token", token);
            conn.setRequestProperty("X-Upload-Token", uploadToken);
            conn.setRequestProperty("X-Upload-Offset", String.valueOf(offset));
            conn.setRequestProperty("X-Upload-Final", isFinal ? "1" : "0");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(data, 0, len);
            }
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public Models.PickupResponse lookupPickup(String ip, int port, String codeStr) {
        Models.PickupResponse res = new Models.PickupResponse();
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://" + ip.trim() + ":" + (port > 0 ? port : Models.HTTP_PORT)
                    + "/api/pickup/" + urlEncode(codeStr.trim()));
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            String body = readResponseBody(conn);
            JSONObject o = new JSONObject(body.isEmpty() ? "{}" : body);
            res.ok = o.optBoolean("ok", false);
            res.error = o.optString("error", "");
            JSONObject pk = o.optJSONObject("pickup");
            if (pk != null) {
                res.pickup = Models.PickupInfo.fromJson(pk);
            }
            return res;
        } catch (Exception e) {
            res.ok = false;
            res.error = "无法连接电脑或取件码无效";
            return res;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public File downloadUrlToDisk(String urlStr, String fileName, File saveDir) {
        if (!saveDir.exists()) saveDir.mkdirs();
        File target = PublicFileHelper.uniqueFile(saveDir, Models.sanitizeFileName(fileName));
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(600000);
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                long total = conn.getContentLengthLong();
                long loaded = 0L;
                long t0 = System.currentTimeMillis();
                long lastReport = 0L;
                try (InputStream in = new BufferedInputStream(conn.getInputStream(), 262144);
                     OutputStream out = new BufferedOutputStream(new FileOutputStream(target), 262144)) {
                    byte[] buf = new byte[262144];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        loaded += n;
                        long now = System.currentTimeMillis();
                        if (now - lastReport >= 120) {
                            lastReport = now;
                            double elapsed = Math.max(0.05, (now - t0) / 1000.0);
                            long speed = (long) (loaded / elapsed);
                            int pct = total > 0 ? (int) Math.min(100, (loaded * 100L) / total) : 50;
                            emitProgress(true, "⚡ 取件高速下载", fileName, loaded, Math.max(total, loaded), speed, pct);
                        }
                    }
                }
                clearProgress();
                return target;
            }
        } catch (Exception ignored) {
            if (target.exists()) target.delete();
        } finally {
            if (conn != null) conn.disconnect();
            clearProgress();
        }
        return null;
    }

    public List<File> downloadIncomingTransfer(Models.TransferInfo transfer, File saveDir) {
        List<File> savedFiles = new ArrayList<>();
        try {
            JSONObject dec = new JSONObject();
            dec.put("transferId", transfer.transferId);
            dec.put("action", "accept");
            sendWs("transfer:client-decision", dec);
        } catch (Exception ignored) {
        }

        if (!saveDir.exists()) saveDir.mkdirs();
        long downloadedPrev = 0L;
        long t0 = System.currentTimeMillis();
        long lastReport = 0L;

        for (int i = 0; i < transfer.files.size(); i++) {
            Models.FileItemInfo f = transfer.files.get(i);
            String urlStr = getAuthMediaUrl("/api/transfer/" + transfer.transferId + "/download/" + i);
            File target = PublicFileHelper.uniqueFile(saveDir, Models.sanitizeFileName(f.name));
            HttpURLConnection conn = null;
            long fileReceived = 0L;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(600000);
                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    try (InputStream in = new BufferedInputStream(conn.getInputStream(), 262144);
                         OutputStream out = new BufferedOutputStream(new FileOutputStream(target), 262144)) {
                        byte[] buf = new byte[262144];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n);
                            fileReceived += n;
                            long now = System.currentTimeMillis();
                            if (now - lastReport >= 140) {
                                lastReport = now;
                                long loaded = downloadedPrev + fileReceived;
                                double elapsed = Math.max(0.05, (now - t0) / 1000.0);
                                long speed = (long) (loaded / elapsed);
                                int pct = transfer.totalSize > 0
                                        ? (int) Math.min(100, (loaded * 100L) / transfer.totalSize) : 100;
                                emitProgress(true, "⚡ 满速接收 (" + (i + 1) + "/" + transfer.files.size() + ")",
                                        f.name, loaded, transfer.totalSize, speed, pct);
                                try {
                                    JSONObject prog = new JSONObject();
                                    prog.put("transferId", transfer.transferId);
                                    prog.put("status", "transferring");
                                    prog.put("transferredBytes", loaded);
                                    prog.put("speedBps", speed);
                                    prog.put("fileIndex", i);
                                    prog.put("fileStatus", "transferring");
                                    sendWs("transfer:client-progress", prog);
                                } catch (Exception ignored) {
                                }
                            }
                        }
                    }
                    savedFiles.add(target);
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
            downloadedPrev += fileReceived > 0 ? fileReceived : f.size;
        }

        try {
            JSONObject done = new JSONObject();
            done.put("transferId", transfer.transferId);
            done.put("status", "completed");
            done.put("transferredBytes", transfer.totalSize);
            sendWs("transfer:client-progress", done);
        } catch (Exception ignored) {
        }
        clearProgress();
        return savedFiles;
    }

    public void rejectIncomingTransfer(String transferId) {
        try {
            JSONObject dec = new JSONObject();
            dec.put("transferId", transferId);
            dec.put("action", "reject");
            sendWs("transfer:client-decision", dec);
        } catch (Exception ignored) {
        }
    }

    public void copyToClipboard(String text) {
        ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("瞬羽", text));
        }
    }

    public String readFromClipboard() {
        ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null && cm.hasPrimaryClip()) {
            ClipData clip = cm.getPrimaryClip();
            if (clip != null && clip.getItemCount() > 0) {
                CharSequence cs = clip.getItemAt(0).coerceToText(ctx);
                return cs != null ? cs.toString() : "";
            }
        }
        return "";
    }

    private void emitProgress(boolean active, String title, String subtitle, long loaded, long total, long speed, int pct) {
        Models.TransferProgressState st = new Models.TransferProgressState();
        st.active = active;
        st.title = title;
        st.subtitle = subtitle;
        st.loaded = loaded;
        st.total = total;
        st.speedBps = speed;
        st.percent = pct;
        callbacks.onProgress(st);
    }

    private void clearProgress() {
        emitProgress(false, "", "", 0, 0, 0, 0);
    }

    private static void skipFully(InputStream in, long bytes) throws Exception {
        long rem = bytes;
        while (rem > 0) {
            long skipped = in.skip(rem);
            if (skipped <= 0) {
                if (in.read() < 0) break;
                rem--;
            } else {
                rem -= skipped;
            }
        }
    }

    private static String readResponseBody(HttpURLConnection conn) {
        try {
            InputStream stream = conn.getResponseCode() >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (stream == null) return "";
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }
}
