package com.rong2005.shunyu;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class Models {

    public static final String PRIVACY_POLICY_URL = "https://rong2005.github.io/LanDrop/privacy.html";
    public static final int DISCOVERY_PORT = 45888;
    public static final int HTTP_PORT = 45889;
    public static final String MULTICAST_ADDR = "224.0.0.167";

    public static class PeerDevice {
        public String deviceId;
        public String deviceName;
        public String platform;
        public String ip;
        public int port;
        public boolean requirePin;
        public boolean requireConfirm;
        public long lastSeen;
    }

    public static class SavedHostProfile {
        public String ip;
        public int port;
        public String token;
        public String serverName;
    }

    public static class FileItemInfo {
        public int index;
        public String name;
        public String relativePath;
        public long size;
        public String mime;
        public boolean isImage;
        public String previewKind;
        public String mediaId;
        public String url;
        public String downloadUrl;

        public static FileItemInfo fromJson(JSONObject o, int fallbackIdx) {
            FileItemInfo f = new FileItemInfo();
            f.index = o.optInt("index", fallbackIdx);
            f.name = o.optString("name", "file_" + fallbackIdx);
            f.relativePath = o.optString("relativePath", "");
            f.size = o.optLong("size", 0L);
            f.mime = o.optString("mime", "application/octet-stream");
            f.isImage = o.optBoolean("isImage", false);
            f.previewKind = o.optString("previewKind", "");
            f.mediaId = o.optString("mediaId", "");
            f.url = o.optString("url", "");
            f.downloadUrl = o.optString("downloadUrl", "");
            return f;
        }
    }

    public static class ChatMessage {
        public String id;
        public String type; // text | image | file
        public String direction; // inbound | outbound
        public String senderId;
        public String senderName;
        public String platform;
        public long ts;
        public String content;
        public String mediaId;
        public String fileName;
        public long size;
        public String url;
        public List<FileItemInfo> files = new ArrayList<>();

        public static ChatMessage fromJson(JSONObject o) {
            ChatMessage m = new ChatMessage();
            m.id = o.optString("id", "m-" + System.currentTimeMillis());
            m.type = o.optString("type", "text");
            m.direction = o.optString("direction", "inbound");
            m.senderId = o.optString("senderId", "");
            m.senderName = o.optString("senderName", "局域网设备");
            m.platform = o.optString("platform", "windows");
            m.ts = o.optLong("ts", System.currentTimeMillis());
            m.content = o.optString("content", "");
            m.mediaId = o.optString("mediaId", "");
            m.fileName = o.optString("fileName", "");
            m.size = o.optLong("size", 0L);
            m.url = o.optString("url", "");
            JSONArray arr = o.optJSONArray("files");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject fo = arr.optJSONObject(i);
                    if (fo != null) {
                        m.files.add(FileItemInfo.fromJson(fo, i));
                    }
                }
            }
            return m;
        }
    }

    public static class TransferInfo {
        public String transferId;
        public String direction;
        public String status;
        public String senderId;
        public String senderName;
        public String platform;
        public long totalSize;
        public long transferredBytes;
        public int percent;
        public long speedBps;
        public List<FileItemInfo> files = new ArrayList<>();
        public String error;

        public static TransferInfo fromJson(JSONObject o) {
            TransferInfo t = new TransferInfo();
            t.transferId = o.optString("transferId", "");
            t.direction = o.optString("direction", "inbound");
            t.status = o.optString("status", "pending");
            t.senderId = o.optString("senderId", "");
            t.senderName = o.optString("senderName", "电脑端");
            t.platform = o.optString("platform", "windows");
            t.totalSize = o.optLong("totalSize", 0L);
            t.transferredBytes = o.optLong("transferredBytes", 0L);
            t.percent = o.optInt("percent", 0);
            t.speedBps = o.optLong("speedBps", 0L);
            t.error = o.optString("error", "");
            JSONArray arr = o.optJSONArray("files");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject fo = arr.optJSONObject(i);
                    if (fo != null) {
                        t.files.add(FileItemInfo.fromJson(fo, i));
                    }
                }
            }
            return t;
        }
    }

    public static class PickupInfo {
        public String code;
        public long createdAt;
        public long totalSize;
        public List<FileItemInfo> files = new ArrayList<>();

        public static PickupInfo fromJson(JSONObject o) {
            PickupInfo p = new PickupInfo();
            p.code = o.optString("code", "");
            p.createdAt = o.optLong("createdAt", 0L);
            p.totalSize = o.optLong("totalSize", 0L);
            JSONArray arr = o.optJSONArray("files");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject fo = arr.optJSONObject(i);
                    if (fo != null) {
                        p.files.add(FileItemInfo.fromJson(fo, i));
                    }
                }
            }
            return p;
        }
    }

    public static class PickupResponse {
        public boolean ok;
        public PickupInfo pickup;
        public String error;
    }

    public static class PairResponse {
        public boolean ok;
        public boolean reconnected;
        public String token;
        public String deviceId;
        public String message;
        public String serverName;
    }

    public static class TransferProgressState {
        public boolean active;
        public String title = "";
        public String subtitle = "";
        public long loaded;
        public long total;
        public long speedBps;
        public int percent;
    }

    public static class ParsedQrTarget {
        public String ip;
        public int port;
        public String pin;
    }

    public static class ReceivedFileItem {
        public String id;
        public String name;
        public long size;
        public String localPath;
        public String publicUri;
        public String locationLabel;
        public String source;
        public long savedAt;

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("name", name);
                o.put("size", size);
                o.put("localPath", localPath == null ? "" : localPath);
                o.put("publicUri", publicUri == null ? "" : publicUri);
                o.put("locationLabel", locationLabel == null ? "" : locationLabel);
                o.put("source", source == null ? "" : source);
                o.put("savedAt", savedAt);
            } catch (Exception ignored) {
            }
            return o;
        }

        public static ReceivedFileItem fromJson(JSONObject o) {
            ReceivedFileItem r = new ReceivedFileItem();
            r.id = o.optString("id", "");
            r.name = o.optString("name", "");
            r.size = o.optLong("size", 0L);
            r.localPath = o.optString("localPath", "");
            r.publicUri = o.optString("publicUri", "");
            r.locationLabel = o.optString("locationLabel", "");
            r.source = o.optString("source", "");
            r.savedAt = o.optLong("savedAt", 0L);
            return r;
        }
    }

    public static String formatBytes(long bytes) {
        if (bytes <= 0) return "0 B";
        final String[] units = {"B", "KB", "MB", "GB"};
        int idx = (int) (Math.log(bytes) / Math.log(1024));
        if (idx < 0) idx = 0;
        if (idx >= units.length) idx = units.length - 1;
        double val = bytes / Math.pow(1024, idx);
        return idx == 0
                ? String.format(Locale.US, "%.0f %s", val, units[idx])
                : String.format(Locale.US, "%.1f %s", val, units[idx]);
    }

    public static String sanitizeFileName(String name) {
        if (name == null || name.trim().isEmpty()) {
            return "file_" + System.currentTimeMillis();
        }
        return name.replaceAll("[\\\\/:*?\"<>|]", "_");
    }

    public static String guessMimeFromName(String name) {
        if (name == null) return "application/octet-stream";
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
        if (lower.endsWith(".mov")) return "video/quicktime";
        if (lower.endsWith(".webm")) return "video/webm";
        if (lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".3gp")) return "video/3gpp";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".m4a")) return "audio/mp4";
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".txt")) return "text/plain";
        if (lower.endsWith(".zip")) return "application/zip";
        if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
        return "application/octet-stream";
    }

    private static final Pattern QR_URL_PATTERN =
            Pattern.compile("^https?://([0-9.]+):(\\d+)(/[^?]*)?(\\?.*)?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PIN_PATTERN =
            Pattern.compile("[?&]pin=([0-9]{4,6})", Pattern.CASE_INSENSITIVE);

    public static ParsedQrTarget parseQrUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        Matcher m = QR_URL_PATTERN.matcher(trimmed);
        if (!m.matches()) return null;
        ParsedQrTarget target = new ParsedQrTarget();
        target.ip = m.group(1);
        try {
            target.port = Integer.parseInt(m.group(2));
        } catch (Exception e) {
            target.port = HTTP_PORT;
        }
        String query = m.group(4);
        target.pin = "";
        if (query != null) {
            Matcher pm = PIN_PATTERN.matcher(query);
            if (pm.find()) {
                target.pin = pm.group(1);
            }
        }
        return target;
    }
}
