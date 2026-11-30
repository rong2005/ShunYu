package com.rong2005.shunyu;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

/**
 * Lightweight local HTTP/TCP receiver on Android (port 45889):
 * - Responds to GET /api/info so Windows/HarmonyOS HTTP subnet scanners discover this phone too!
 * - Accepts POST /api/messages/text for direct peer-to-peer text push.
 */
public class LocalReceiveService {

    public interface TextListener {
        void onReceiveText(Models.ChatMessage msg);
    }

    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private volatile String deviceId;
    private volatile String deviceName;
    private final TextListener listener;

    public LocalReceiveService(String deviceId, String deviceName, TextListener listener) {
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.listener = listener;
    }

    public void setDeviceId(String id) {
        if (id != null && !id.isEmpty()) this.deviceId = id;
    }

    public void setDeviceName(String name) {
        if (name != null && !name.isEmpty()) this.deviceName = name;
    }

    public boolean isRunning() {
        return running;
    }

    public boolean start(int port) {
        if (running) return true;
        try {
            ServerSocket ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress("0.0.0.0", port));
            this.serverSocket = ss;
            this.running = true;

            Thread acceptThread = new Thread(() -> {
                while (running) {
                    try {
                        Socket client = ss.accept();
                        Thread worker = new Thread(() -> handleClient(client), "ShunYu-LocalReq");
                        worker.setDaemon(true);
                        worker.start();
                    } catch (Exception e) {
                        if (!running) break;
                    }
                }
            }, "ShunYu-LocalServer");
            acceptThread.setDaemon(true);
            acceptThread.start();
            return true;
        } catch (Exception e) {
            running = false;
            return false;
        }
    }

    public void stop() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {
        }
        serverSocket = null;
    }

    private void handleClient(Socket client) {
        try {
            client.setSoTimeout(3000);
            InputStream in = client.getInputStream();
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int headerEnd = -1;
            int contentLength = 0;

            while (true) {
                int n = in.read(buf);
                if (n <= 0) break;
                baos.write(buf, 0, n);
                String cur = baos.toString("ISO-8859-1");
                if (headerEnd < 0) {
                    int idx = cur.indexOf("\r\n\r\n");
                    if (idx >= 0) {
                        headerEnd = idx + 4;
                        String headLower = cur.substring(0, idx).toLowerCase();
                        int clIdx = headLower.indexOf("content-length:");
                        if (clIdx >= 0) {
                            int eol = headLower.indexOf("\r\n", clIdx);
                            String val = (eol > 0 ? headLower.substring(clIdx + 15, eol) : headLower.substring(clIdx + 15)).trim();
                            try {
                                contentLength = Integer.parseInt(val);
                            } catch (Exception ignored) {
                            }
                        }
                    }
                }
                if (headerEnd >= 0 && baos.size() >= headerEnd + contentLength) {
                    break;
                }
                if (baos.size() > 512 * 1024) break;
            }

            byte[] all = baos.toByteArray();
            if (headerEnd < 0) headerEnd = all.length;
            String head = new String(all, 0, Math.min(headerEnd, all.length), StandardCharsets.ISO_8859_1);
            String bodyStr = headerEnd < all.length
                    ? new String(all, headerEnd, all.length - headerEnd, StandardCharsets.UTF_8)
                    : "";

            OutputStream out = client.getOutputStream();
            if (head.startsWith("POST /api/messages/text")) {
                JSONObject body = new JSONObject(bodyStr.isEmpty() ? "{}" : bodyStr);
                String content = body.optString("content", "").trim();
                if (!content.isEmpty() && listener != null) {
                    Models.ChatMessage msg = new Models.ChatMessage();
                    msg.id = "p2p-" + System.currentTimeMillis();
                    msg.type = "text";
                    msg.direction = "inbound";
                    msg.senderId = body.optString("senderId", "peer");
                    msg.senderName = body.optString("senderName", "局域网设备");
                    msg.platform = body.optString("platform", "android");
                    msg.ts = System.currentTimeMillis();
                    msg.content = content;
                    listener.onReceiveText(msg);
                }
                byte[] ok = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
                writeHttpJson(out, ok);
            } else {
                JSONObject info = new JSONObject();
                info.put("ok", true);
                info.put("deviceId", deviceId);
                info.put("deviceName", deviceName);
                info.put("platform", "android");
                info.put("port", Models.HTTP_PORT);
                info.put("requirePin", false);
                info.put("requireConfirm", true);
                writeHttpJson(out, info.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
        } finally {
            try {
                client.close();
            } catch (Exception ignored) {
            }
        }
    }

    private static void writeHttpJson(OutputStream out, byte[] jsonBytes) throws Exception {
        String hdr = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Content-Length: " + jsonBytes.length + "\r\n" +
                "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.ISO_8859_1));
        out.write(jsonBytes);
        out.flush();
    }
}
