package com.rong2005.shunyu;

import android.util.Base64;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Zero-dependency RFC 6455 WebSocket client for instant bidirectional LAN sync.
 */
public class SimpleWebSocketClient {

    public interface Listener {
        void onOpen();
        void onMessage(String text);
        void onClose();
        void onError(String message);
    }

    private final String wsUrl;
    private final Listener listener;
    private volatile boolean closed = false;
    private Socket socket;
    private OutputStream out;
    private final Object sendLock = new Object();
    private final SecureRandom rng = new SecureRandom();
    private final ExecutorService sendExec = Executors.newSingleThreadExecutor();

    public SimpleWebSocketClient(String wsUrl, Listener listener) {
        this.wsUrl = wsUrl;
        this.listener = listener;
    }

    public void connect() {
        Thread t = new Thread(this::runLoop, "ShunYu-WS");
        t.setDaemon(true);
        t.start();
    }

    private void runLoop() {
        try {
            URI uri = URI.create(wsUrl);
            String host = uri.getHost();
            int port = uri.getPort() > 0 ? uri.getPort() : 80;
            String path = uri.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            if (uri.getRawQuery() != null && !uri.getRawQuery().isEmpty()) {
                path += "?" + uri.getRawQuery();
            }

            Socket s = new Socket();
            s.setTcpNoDelay(true);
            s.setKeepAlive(true);
            s.connect(new InetSocketAddress(host, port), 6000);
            this.socket = s;
            this.out = s.getOutputStream();

            byte[] keyBytes = new byte[16];
            rng.nextBytes(keyBytes);
            String secKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP);

            String handshake =
                    "GET " + path + " HTTP/1.1\r\n" +
                    "Host: " + host + ":" + port + "\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: " + secKey + "\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n";

            synchronized (sendLock) {
                out.write(handshake.getBytes(StandardCharsets.UTF_8));
                out.flush();
            }

            DataInputStream dis = new DataInputStream(new BufferedInputStream(s.getInputStream(), 65536));
            String statusLine = readAsciiLine(dis);
            if (statusLine == null || !statusLine.contains("101")) {
                throw new IOException("WS handshake failed: " + statusLine);
            }
            while (true) {
                String hdr = readAsciiLine(dis);
                if (hdr == null || hdr.isEmpty()) break;
            }

            listener.onOpen();

            ByteArrayOutputStream fragBuf = new ByteArrayOutputStream();
            while (!closed) {
                int b0 = dis.read();
                if (b0 < 0) break;
                int b1 = dis.read();
                if (b1 < 0) break;

                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7F;
                if (len == 126) {
                    len = dis.readUnsignedShort();
                } else if (len == 127) {
                    len = dis.readLong();
                }
                if (len > 16 * 1024 * 1024) {
                    throw new IOException("WS frame too large: " + len);
                }
                byte[] maskKey = null;
                if (masked) {
                    maskKey = new byte[4];
                    dis.readFully(maskKey);
                }
                byte[] payload = new byte[(int) len];
                dis.readFully(payload);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) {
                        payload[i] = (byte) (payload[i] ^ maskKey[i & 3]);
                    }
                }

                if (opcode == 0x8) { // Close
                    break;
                } else if (opcode == 0x9) { // Ping -> reply Pong
                    sendFrame(0xA, payload);
                } else if (opcode == 0xA) { // Pong
                    // keepalive ok
                } else if (opcode == 0x1 || opcode == 0x0) { // Text / continuation
                    fragBuf.write(payload);
                    if (fin) {
                        String text = new String(fragBuf.toByteArray(), StandardCharsets.UTF_8);
                        fragBuf.reset();
                        listener.onMessage(text);
                    }
                }
            }
        } catch (Exception e) {
            if (!closed) {
                listener.onError(e.getMessage() != null ? e.getMessage() : "WS error");
            }
        } finally {
            boolean wasClosed = closed;
            closeQuietly();
            if (!wasClosed) {
                listener.onClose();
            }
        }
    }

    public void sendText(String text) {
        if (closed) return;
        sendExec.execute(() -> {
            try {
                sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) {
            }
        });
    }

    private void sendFrame(int opcode, byte[] payload) throws IOException {
        OutputStream os = this.out;
        if (os == null || closed) return;
        byte[] mask = new byte[4];
        rng.nextBytes(mask);
        ByteArrayOutputStream frame = new ByteArrayOutputStream(payload.length + 14);
        frame.write(0x80 | (opcode & 0x0F));
        if (payload.length <= 125) {
            frame.write(0x80 | payload.length);
        } else if (payload.length <= 65535) {
            frame.write(0x80 | 126);
            frame.write((payload.length >>> 8) & 0xFF);
            frame.write(payload.length & 0xFF);
        } else {
            frame.write(0x80 | 127);
            long l = payload.length;
            for (int i = 7; i >= 0; i--) {
                frame.write((int) ((l >>> (8 * i)) & 0xFF));
            }
        }
        frame.write(mask);
        for (int i = 0; i < payload.length; i++) {
            frame.write(payload[i] ^ mask[i & 3]);
        }
        synchronized (sendLock) {
            os.write(frame.toByteArray());
            os.flush();
        }
    }

    public void close() {
        closed = true;
        closeQuietly();
        sendExec.shutdownNow();
    }

    private void closeQuietly() {
        try {
            if (socket != null) socket.close();
        } catch (Exception ignored) {
        }
        socket = null;
        out = null;
    }

    private static String readAsciiLine(DataInputStream dis) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int prev = -1;
        while (true) {
            int b = dis.read();
            if (b < 0) return baos.size() == 0 ? null : baos.toString("ISO-8859-1");
            if (b == '\n') {
                byte[] arr = baos.toByteArray();
                int len = (prev == '\r' && arr.length > 0) ? arr.length - 1 : arr.length;
                return new String(arr, 0, len, StandardCharsets.ISO_8859_1);
            }
            baos.write(b);
            prev = b;
        }
    }
}
