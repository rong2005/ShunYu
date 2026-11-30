package com.rong2005.shunyu;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Handles saving received files directly into the system public Downloads/瞬羽
 * folder (visible immediately in system File Manager), SAF "Save As", and opening files.
 */
public final class PublicFileHelper {

    public static class ExportResult {
        public String publicUri = "";
        public String locationLabel = "应用已接收列表（点击下方可打开或另存到文件管理）";
    }

    public static ExportResult exportToPublicDownloads(Context ctx, File localFile, String displayName) {
        ExportResult res = new ExportResult();
        String safeName = Models.sanitizeFileName(displayName);
        String mime = Models.guessMimeFromName(safeName);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                ContentResolver cr = ctx.getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, mime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/瞬羽");
                values.put(MediaStore.Downloads.IS_PENDING, 1);

                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri != null) {
                    try (InputStream in = new FileInputStream(localFile);
                         OutputStream out = cr.openOutputStream(uri)) {
                        if (out != null) {
                            copyStream(in, out);
                        }
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    cr.update(uri, done, null, null);
                    res.publicUri = uri.toString();
                    res.locationLabel = "文件管理 > Download > 瞬羽";
                    return res;
                }
            } catch (Exception ignored) {
            }
        } else {
            try {
                File pubDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "瞬羽");
                if (!pubDir.exists()) pubDir.mkdirs();
                File dst = uniqueFile(pubDir, safeName);
                try (InputStream in = new FileInputStream(localFile);
                     OutputStream out = new FileOutputStream(dst)) {
                    copyStream(in, out);
                }
                res.publicUri = Uri.fromFile(dst).toString();
                res.locationLabel = "文件管理 > Download > 瞬羽";
                return res;
            } catch (Exception ignored) {
            }
        }
        return res;
    }

    public static boolean copyFileToUri(Context ctx, File srcFile, Uri destUri) {
        try (InputStream in = new FileInputStream(srcFile);
             OutputStream out = ctx.getContentResolver().openOutputStream(destUri, "w")) {
            if (out == null) return false;
            copyStream(in, out);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public static boolean openReceivedItem(Context ctx, Models.ReceivedFileItem item) {
        String mime = Models.guessMimeFromName(item.name);
        Uri targetUri = null;
        if (item.publicUri != null && item.publicUri.startsWith("content://")) {
            targetUri = Uri.parse(item.publicUri);
        }
        if (targetUri == null && item.localPath != null && !item.localPath.isEmpty()) {
            File f = new File(item.localPath);
            if (f.exists()) {
                targetUri = ShunYuFileProvider.getUriForFile(ctx, f);
            }
        }
        if (targetUri == null) return false;

        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(targetUri, mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            return true;
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Intent.ACTION_VIEW);
                fallback.setDataAndType(targetUri, "*/*");
                fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(fallback);
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }

    public static String queryDisplayName(Context ctx, Uri uri) {
        if (uri == null) return "file_" + System.currentTimeMillis();
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = ctx.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String n = c.getString(0);
                    if (n != null && !n.trim().isEmpty()) return n;
                }
            } catch (Exception ignored) {
            }
        }
        String last = uri.getLastPathSegment();
        if (last != null && last.contains("/")) {
            last = last.substring(last.lastIndexOf('/') + 1);
        }
        return (last != null && !last.trim().isEmpty()) ? last : ("file_" + System.currentTimeMillis());
    }

    public static long queryFileSize(Context ctx, Uri uri) {
        if (uri == null) return 0L;
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = ctx.getContentResolver().query(uri, new String[]{OpenableColumns.SIZE}, null, null, null)) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) {
                    long sz = c.getLong(0);
                    if (sz > 0) return sz;
                }
            } catch (Exception ignored) {
            }
            try (android.content.res.AssetFileDescriptor afd = ctx.getContentResolver().openAssetFileDescriptor(uri, "r")) {
                if (afd != null && afd.getLength() > 0) return afd.getLength();
            } catch (Exception ignored) {
            }
        } else if ("file".equals(uri.getScheme()) && uri.getPath() != null) {
            return new File(uri.getPath()).length();
        }
        return 0L;
    }

    public static File uniqueFile(File dir, String safeName) {
        File candidate = new File(dir, safeName);
        if (!candidate.exists()) return candidate;
        int dot = safeName.lastIndexOf('.');
        String base = dot > 0 ? safeName.substring(0, dot) : safeName;
        String ext = dot > 0 ? safeName.substring(dot) : "";
        for (int i = 1; i < 999; i++) {
            File f = new File(dir, base + "_" + i + ext);
            if (!f.exists()) return f;
        }
        return candidate;
    }

    public static void copyStream(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[262144];
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
        }
        out.flush();
    }
}
