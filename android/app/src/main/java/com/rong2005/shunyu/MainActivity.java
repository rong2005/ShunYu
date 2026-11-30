package com.rong2005.shunyu;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.text.TextUtils;
import android.util.LruCache;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.VideoView;

import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 瞬羽 (ShunYu) Android Native Client — 100% Feature, Protocol, and Visual Parity with HarmonyOS NEXT.
 */
public class MainActivity extends Activity {

    private static final int REQ_QR_SCAN = 201;
    private static final int REQ_PICK_FILES = 202;
    private static final int REQ_PICK_MEDIA = 203;
    private static final int REQ_SAVE_AS = 204;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService ioPool = Executors.newCachedThreadPool();
    private final LruCache<String, Bitmap> imageCache = new LruCache<>(24);

    // Core services
    private DiscoveryService discovery;
    private LocalReceiveService localReceiver;
    private TransferClient client;

    // App state
    private String deviceId = "an-init";
    private String deviceName;
    private int currentTab = 0;
    private boolean servicesStarted = false;
    private boolean connected = false;
    private String connectedServerName = "";
    private boolean localReceiverOn = false;
    private boolean scanningLan = false;
    private String localWifiIp = "";

    private final List<Models.PeerDevice> peers = new ArrayList<>();
    private final List<Models.ChatMessage> messages = new ArrayList<>();
    private final List<Models.ReceivedFileItem> receivedFiles = new ArrayList<>();
    private final List<Models.FileItemInfo> pickupFiles = new ArrayList<>();
    private String pickupCodeActive = "";
    private int pickupQuerySeq = 0;

    private final List<Uri> pendingShareUris = new ArrayList<>();
    private String pendingShareText = "";
    private Models.ReceivedFileItem pendingSaveAsItem = null;

    // UI References
    private FrameLayout rootStack;
    private ScrollView discoverTabView;
    private LinearLayout transferTabView;
    private ScrollView settingsTabView;
    private TextView[] tabBarBtns = new TextView[3];

    // Discover tab widgets
    private TextView peersHeaderText;
    private TextView localWifiIpText;
    private View scanProgressRow;
    private TextView scanTriggerBtn;
    private LinearLayout peersListContainer;
    private EditText pickupCodeInput;
    private LinearLayout pickupHeaderRow;
    private TextView pickupHeaderLabel;
    private LinearLayout pickupListContainer;
    private LinearLayout discoverReceivedCard;
    private TextView discoverReceivedTitle;
    private LinearLayout discoverReceivedList;
    private EditText manualIpInput;
    private EditText manualPortInput;
    private EditText manualPinInput;

    // Transfer tab widgets
    private View connDot;
    private TextView connStatusText;
    private TextView disconnectBtn;
    private LinearLayout shareBanner;
    private TextView shareBannerText;
    private EditText textDraftInput;
    private Button broadcastTextBtn;
    private LinearLayout progressCard;
    private TextView progressTitleText;
    private TextView progressStatsText;
    private TextView progressSubText;
    private ProgressBar progressBar;
    private LinearLayout transferReceivedBar;
    private TextView transferReceivedTitle;
    private TextView transferReceivedLoc;
    private LinearLayout feedListContainer;

    // Settings tab widgets
    private EditText deviceNameInput;
    private Switch localReceiverSwitch;

    // Overlays
    private FrameLayout videoOverlay;
    private VideoView streamingVideoView;
    private FrameLayout privacyConsentOverlay;
    private FrameLayout fullPrivacyOverlay;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String brand = Build.MANUFACTURER != null ? Build.MANUFACTURER : "Android";
        String model = Build.MODEL != null ? Build.MODEL : "设备";
        deviceName = model.toLowerCase().startsWith(brand.toLowerCase()) ? model : (brand + " " + model);

        buildRootUi();
        initServices();
        captureIncomingShareIntent(getIntent());
        checkPrivacyAndBoot();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIncomingShareIntent(intent);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (discovery != null) discovery.stop();
        if (localReceiver != null) localReceiver.stop();
        if (client != null) client.disconnect();
        ioPool.shutdownNow();
    }

    private void initServices() {
        client = new TransferClient(this, deviceId, deviceName, new TransferClient.Callbacks() {
            @Override
            public void onConnectionChange(boolean isConn, String serverName) {
                ui.post(() -> {
                    connected = isConn;
                    connectedServerName = serverName != null ? serverName : "";
                    if (isConn) {
                        if (discovery != null) discovery.abortScan();
                        scanningLan = false;
                        updateScanIndicator();
                        switchTab(1);
                    }
                    updateConnectionBanner();
                });
            }

            @Override
            public void onMessagesInit(List<Models.ChatMessage> list) {
                ui.post(() -> {
                    messages.clear();
                    messages.addAll(list);
                    renderMessagesFeed();
                });
            }

            @Override
            public void onMessageNew(Models.ChatMessage msg) {
                ui.post(() -> {
                    messages.add(0, msg);
                    renderMessagesFeed();
                });
            }

            @Override
            public void onMessagesClear() {
                ui.post(() -> {
                    messages.clear();
                    renderMessagesFeed();
                });
            }

            @Override
            public void onIncomingTransfer(Models.TransferInfo transfer) {
                ui.post(() -> showIncomingTransferDialog(transfer));
            }

            @Override
            public void onProgress(Models.TransferProgressState st) {
                ui.post(() -> updateProgressCard(st));
            }
        });

        discovery = new DiscoveryService(this, deviceId, deviceName, list -> ui.post(() -> {
            peers.clear();
            peers.addAll(list);
            renderPeersList();
            updateBroadcastBtnVisibility();
        }));

        localReceiver = new LocalReceiveService(deviceId, deviceName, msg -> ui.post(() -> {
            messages.add(0, msg);
            renderMessagesFeed();
            showToast("收到局域网直发文字：" + msg.senderName);
        }));
    }

    private void checkPrivacyAndBoot() {
        List<Models.ReceivedFileItem> saved = client.loadReceivedFiles();
        receivedFiles.clear();
        receivedFiles.addAll(saved);
        renderReceivedFiles();

        if (client.isPrivacyAccepted()) {
            privacyConsentOverlay.setVisibility(View.GONE);
            startNetworkServices();
        } else {
            privacyConsentOverlay.setVisibility(View.VISIBLE);
        }
    }

    private void startNetworkServices() {
        if (servicesStarted) return;
        servicesStarted = true;

        String stableId = client.getOrCreateDeviceId();
        deviceId = stableId;
        discovery.setDeviceId(stableId);
        localReceiver.setDeviceId(stableId);

        localWifiIp = discovery.getLocalIp();
        updateLocalIpLabel();
        discovery.start();

        ioPool.execute(() -> {
            boolean ok = localReceiver.start(Models.HTTP_PORT);
            ui.post(() -> {
                localReceiverOn = ok;
                if (localReceiverSwitch != null) localReceiverSwitch.setChecked(ok);
            });
            tryAutoReconnect();
            runActiveLanScan(true);
        });
    }

    private void tryAutoReconnect() {
        Models.SavedHostProfile saved = client.loadSavedHost();
        if (saved != null && !saved.ip.isEmpty() && !saved.token.isEmpty()) {
            ui.post(() -> {
                manualIpInput.setText(saved.ip);
                manualPortInput.setText(String.valueOf(saved.port));
            });
            Models.PairResponse res = client.pairAndConnect(saved.ip, saved.port, "", saved.token);
            if (res.ok) {
                ui.post(() -> showToast("已自动重连至 " + (saved.serverName != null && !saved.serverName.isEmpty() ? saved.serverName : saved.ip)));
            }
        }
    }

    private void runActiveLanScan(boolean silent) {
        if (scanningLan) return;
        scanningLan = true;
        ui.post(() -> {
            localWifiIp = discovery.getLocalIp();
            updateLocalIpLabel();
            updateScanIndicator();
            if (!silent) {
                showToast(!localWifiIp.isEmpty()
                        ? ("正在深度扫描 " + localWifiIp + " 同网段…")
                        : "正在全网段深度扫描局域网…");
            }
        });
        ioPool.execute(() -> {
            String hint = manualIpInput != null ? manualIpInput.getText().toString().trim() : "";
            List<Models.PeerDevice> found = discovery.activeScanBlocking(hint);
            ui.post(() -> {
                scanningLan = false;
                updateScanIndicator();
                if (!silent) {
                    if (found != null && !found.isEmpty()) {
                        showToast("扫描完成，发现 " + found.size() + " 台设备");
                    } else {
                        showToast("未搜到设备：请右键电脑托盘点「放行 Windows 防火墙端口」");
                    }
                }
            });
        });
    }

    private void connectToHost(String ip, int port, String pin) {
        if (ip == null || ip.trim().isEmpty()) {
            showToast("请输入 Windows 电脑的局域网 IP");
            return;
        }
        showToast("正在连接 " + ip.trim() + "…");
        ioPool.execute(() -> {
            Models.PairResponse res = client.pairAndConnect(ip.trim(), port, pin != null ? pin.trim() : "", "");
            ui.post(() -> {
                if (res.ok) {
                    showToast("已连接到 " + (res.serverName != null ? res.serverName : ip) + "（下次自动免密重连）");
                } else {
                    showToast(res.message != null && !res.message.isEmpty() ? res.message : "连接失败");
                }
            });
        });
    }

    private void captureIncomingShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (text != null && !text.trim().isEmpty()) {
                pendingShareText = text.trim();
            }
            Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) {
                pendingShareUris.add(uri);
            }
            updateShareBanner();
            if (connected) switchTab(1);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> uris = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (uris != null) {
                pendingShareUris.addAll(uris);
            }
            updateShareBanner();
            if (connected) switchTab(1);
        }
    }

    private void sendPendingSystemShare() {
        if (!connected) {
            showToast("请先连接到 Windows 电脑后再发送分享内容");
            switchTab(0);
            return;
        }
        final String txt = pendingShareText;
        final List<Uri> uris = new ArrayList<>(pendingShareUris);
        pendingShareText = "";
        pendingShareUris.clear();
        updateShareBanner();

        ioPool.execute(() -> {
            if (!txt.isEmpty()) {
                boolean ok = client.sendText(txt);
                ui.post(() -> showToast(ok ? "已发送系统分享文字" : "发送失败"));
            }
            if (!uris.isEmpty()) {
                String res = client.sendFilesFromUris(uris);
                ui.post(() -> showToast("OK".equals(res) ? ("已发送 " + uris.size() + " 个系统分享文件") : res));
            }
        });
    }

    private void handlePickupLookup() {
        String ip = manualIpInput.getText().toString().trim();
        if (ip.isEmpty() && !peers.isEmpty()) ip = peers.get(0).ip;
        int port = Models.HTTP_PORT;
        try {
            port = Integer.parseInt(manualPortInput.getText().toString().trim());
        } catch (Exception ignored) {
        }
        if (ip.isEmpty()) {
            showToast("请先等待自动发现电脑，或填写电脑 IP");
            return;
        }
        String code = pickupCodeInput.getText().toString().trim();
        if (code.isEmpty()) {
            showToast("请输入 4 位取件码");
            return;
        }
        // Clear previous pickup list immediately before querying new code
        pickupFiles.clear();
        pickupCodeActive = "";
        renderPickupList();

        final String targetIp = ip;
        final int targetPort = port;
        ioPool.execute(() -> {
            Models.PickupResponse res = client.lookupPickup(targetIp, targetPort, code);
            ui.post(() -> {
                if (res.ok && res.pickup != null && !res.pickup.files.isEmpty()) {
                    pickupQuerySeq += 1;
                    pickupCodeActive = !res.pickup.code.isEmpty() ? res.pickup.code : code;
                    pickupFiles.clear();
                    pickupFiles.addAll(res.pickup.files);
                    manualIpInput.setText(targetIp);
                    renderPickupList();
                    showToast("取件码 " + pickupCodeActive + "：找到 " + pickupFiles.size() + " 个文件");
                } else {
                    pickupFiles.clear();
                    pickupCodeActive = "";
                    renderPickupList();
                    showToast(res.error != null && !res.error.isEmpty() ? res.error : "取件码不存在或已过期");
                }
            });
        });
    }

    private void finalizeReceivedFileAsync(File localFile, String displayName, long knownSize, String source, boolean showDialog) {
        long size = localFile.length() > 0 ? localFile.length() : knownSize;
        PublicFileHelper.ExportResult exp = PublicFileHelper.exportToPublicDownloads(this, localFile, displayName);

        Models.ReceivedFileItem item = new Models.ReceivedFileItem();
        item.id = "rf-" + System.currentTimeMillis() + "-" + (int) (Math.random() * 10000);
        item.name = displayName;
        item.size = size;
        item.localPath = localFile.getAbsolutePath();
        item.publicUri = exp.publicUri;
        item.locationLabel = exp.locationLabel;
        item.source = source;
        item.savedAt = System.currentTimeMillis();

        ui.post(() -> {
            receivedFiles.add(0, item);
            client.saveReceivedFiles(receivedFiles);
            renderReceivedFiles();
            if (showDialog) {
                showFileSavedDialog(item);
            }
        });
    }

    private void startSaveAsPicker(Models.ReceivedFileItem item) {
        pendingSaveAsItem = item;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(Models.guessMimeFromName(item.name));
        intent.putExtra(Intent.EXTRA_TITLE, Models.sanitizeFileName(item.name));
        try {
            startActivityForResult(intent, REQ_SAVE_AS);
        } catch (Exception e) {
            showToast("当前设备不支持另存选择器");
        }
    }

    private void deleteReceivedItem(Models.ReceivedFileItem item) {
        try {
            if (item.localPath != null && !item.localPath.isEmpty()) {
                new File(item.localPath).delete();
            }
        } catch (Exception ignored) {
        }
        receivedFiles.remove(item);
        client.saveReceivedFiles(receivedFiles);
        renderReceivedFiles();
        showToast("已从列表移除：" + item.name);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK || data == null) return;

        if (requestCode == REQ_QR_SCAN) {
            String raw = data.getStringExtra(QrScanActivity.EXTRA_QR_RESULT);
            Models.ParsedQrTarget parsed = Models.parseQrUrl(raw);
            if (parsed == null) {
                showToast("未识别到有效的瞬羽配对二维码");
                return;
            }
            manualIpInput.setText(parsed.ip);
            manualPortInput.setText(String.valueOf(parsed.port));
            manualPinInput.setText(parsed.pin);
            connectToHost(parsed.ip, parsed.port, parsed.pin);
            return;
        }

        if (requestCode == REQ_PICK_FILES || requestCode == REQ_PICK_MEDIA) {
            List<Uri> uris = extractUrisFromIntent(data);
            if (uris.isEmpty()) return;
            ioPool.execute(() -> {
                if (requestCode == REQ_PICK_MEDIA && uris.size() == 1) {
                    String name = PublicFileHelper.queryDisplayName(this, uris.get(0));
                    String mime = Models.guessMimeFromName(name);
                    if (!mime.startsWith("video/")) {
                        boolean ok = client.sendImageFromUri(uris.get(0));
                        ui.post(() -> showToast(ok ? "已发送相册媒体到电脑" : "发送失败"));
                        return;
                    }
                }
                String res = client.sendFilesFromUris(uris);
                ui.post(() -> showToast("OK".equals(res) ? ("已高速发送 " + uris.size() + " 个文件") : res));
            });
            return;
        }

        if (requestCode == REQ_SAVE_AS && pendingSaveAsItem != null && data.getData() != null) {
            final Models.ReceivedFileItem targetItem = pendingSaveAsItem;
            pendingSaveAsItem = null;
            final Uri destUri = data.getData();
            ioPool.execute(() -> {
                File src = new File(targetItem.localPath);
                boolean ok = src.exists() && PublicFileHelper.copyFileToUri(this, src, destUri);
                ui.post(() -> {
                    if (ok) {
                        targetItem.publicUri = destUri.toString();
                        targetItem.locationLabel = "已另存到您选择的文件管理目录";
                        client.saveReceivedFiles(receivedFiles);
                        renderReceivedFiles();
                        showToast("已保存「" + targetItem.name + "」到文件管理");
                    } else {
                        showToast("写入文件管理失败，请重试");
                    }
                });
            });
        }
    }

    private List<Uri> extractUrisFromIntent(Intent data) {
        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        return uris;
    }

    private void openPrivacyInBrowser() {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(Models.PRIVACY_POLICY_URL));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            fullPrivacyOverlay.setVisibility(View.VISIBLE);
            showToast("已为您在应用内打开完整隐私政策");
        }
    }

    // ==================== UI CONSTRUCTION (100% HarmonyOS Visual Parity) ====================

    private void buildRootUi() {
        rootStack = new FrameLayout(this);
        rootStack.setBackgroundColor(Color.parseColor("#F1F3F5"));

        LinearLayout mainCol = new LinearLayout(this);
        mainCol.setOrientation(LinearLayout.VERTICAL);
        rootStack.addView(mainCol, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        FrameLayout tabContainer = new FrameLayout(this);
        mainCol.addView(tabContainer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        discoverTabView = buildDiscoverTab();
        transferTabView = buildTransferTab();
        settingsTabView = buildSettingsTab();

        tabContainer.addView(discoverTabView, matchParent());
        tabContainer.addView(transferTabView, matchParent());
        tabContainer.addView(settingsTabView, matchParent());

        // Bottom 3-Tab Navigation Bar
        View divider = new View(this);
        divider.setBackgroundColor(Color.parseColor("#E2E8F0"));
        mainCol.addView(divider, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1));

        LinearLayout tabBar = new LinearLayout(this);
        tabBar.setOrientation(LinearLayout.HORIZONTAL);
        tabBar.setBackgroundColor(Color.WHITE);
        tabBar.setPadding(0, dp(8), 0, dp(10));
        String[] labels = {"📡 发现", "⚡ 传输", "⚙️ 设置"};
        for (int i = 0; i < 3; i++) {
            final int idx = i;
            TextView tv = new TextView(this);
            tv.setText(labels[i]);
            tv.setTextSize(14);
            tv.setGravity(Gravity.CENTER);
            tv.setPadding(0, dp(6), 0, dp(6));
            tv.setOnClickListener(v -> switchTab(idx));
            tabBarBtns[i] = tv;
            tabBar.addView(tv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        mainCol.addView(tabBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Streaming Video Player Overlay
        videoOverlay = buildVideoOverlay();
        videoOverlay.setVisibility(View.GONE);
        rootStack.addView(videoOverlay, matchParent());

        // First-launch Privacy Consent Overlay
        privacyConsentOverlay = buildPrivacyConsentOverlay();
        privacyConsentOverlay.setVisibility(View.GONE);
        rootStack.addView(privacyConsentOverlay, matchParent());

        // Full Native In-App Privacy Policy Overlay (always above consent overlay!)
        fullPrivacyOverlay = buildFullPrivacyOverlay();
        fullPrivacyOverlay.setVisibility(View.GONE);
        rootStack.addView(fullPrivacyOverlay, matchParent());

        setContentView(rootStack);
        switchTab(0);
    }

    private void switchTab(int idx) {
        currentTab = idx;
        discoverTabView.setVisibility(idx == 0 ? View.VISIBLE : View.GONE);
        transferTabView.setVisibility(idx == 1 ? View.VISIBLE : View.GONE);
        settingsTabView.setVisibility(idx == 2 ? View.VISIBLE : View.GONE);
        for (int i = 0; i < 3; i++) {
            tabBarBtns[i].setTextColor(Color.parseColor(i == idx ? "#0A59F7" : "#64748B"));
            tabBarBtns[i].setTypeface(null, i == idx ? Typeface.BOLD : Typeface.NORMAL);
        }
    }

    private ScrollView buildDiscoverTab() {
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        LinearLayout outer = centeredTabletWrapper();
        outer.setPadding(dp(16), dp(14), dp(16), dp(24));

        // Top Header Row
        LinearLayout topRow = hRow();
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titleCol = vCol();
        TextView brand = text("瞬羽 v3.0", 23, "#0F172A", true);
        TextView sub = text("轻若蜂鸟之羽 · 局域网极速直传", 13, "#64748B", false);
        titleCol.addView(brand);
        titleCol.addView(sub);
        topRow.addView(titleCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button qrBtn = pillButton("扫码直连", "#0A59F7", "#FFFFFF", 20);
        qrBtn.setOnClickListener(v -> startActivityForResult(new Intent(this, QrScanActivity.class), REQ_QR_SCAN));
        topRow.addView(qrBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(38)));
        outer.addView(topRow, marginBottom(14));

        // Discovered Peers Card
        LinearLayout peersCard = whiteCard();
        LinearLayout peersHeader = hRow();
        peersHeader.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout leftCol = vCol();
        peersHeaderText = text("局域网自动发现 (0)", 14, "#475569", true);
        localWifiIpText = text("", 11.5f, "#94A3B8", false);
        localWifiIpText.setVisibility(View.GONE);
        leftCol.addView(peersHeaderText);
        leftCol.addView(localWifiIpText);
        peersHeader.addView(leftCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout progRow = hRow();
        progRow.setGravity(Gravity.CENTER_VERTICAL);
        ProgressBar spinner = new ProgressBar(this);
        progRow.addView(spinner, new LinearLayout.LayoutParams(dp(18), dp(18)));
        TextView scanningLbl = text(" 深度扫描中…", 12.5f, "#0A59F7", false);
        progRow.addView(scanningLbl);
        progRow.setVisibility(View.GONE);
        scanProgressRow = progRow;
        peersHeader.addView(progRow);

        scanTriggerBtn = text("🔍 深度扫描", 13, "#0A59F7", true);
        scanTriggerBtn.setPadding(dp(8), dp(4), dp(4), dp(4));
        scanTriggerBtn.setOnClickListener(v -> runActiveLanScan(false));
        peersHeader.addView(scanTriggerBtn);

        peersCard.addView(peersHeader, marginBottom(10));
        peersListContainer = vCol();
        peersCard.addView(peersListContainer);
        outer.addView(peersCard, marginBottom(14));

        // 4-Digit Pickup Code Card
        LinearLayout pickupCard = whiteCard();
        pickupCard.addView(text("🎫 4 位取件码免配对直下", 14, "#475569", true), marginBottom(10));
        LinearLayout pkRow = hRow();
        pickupCodeInput = roundedInput("输入电脑端 4 位取件码", InputType.TYPE_CLASS_NUMBER);
        pkRow.addView(pickupCodeInput, new LinearLayout.LayoutParams(0, dp(42), 1f));
        Button pkBtn = pillButton("取件", "#10B981", "#FFFFFF", 12);
        LinearLayout.LayoutParams pkBtnLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42));
        pkBtnLp.leftMargin = dp(8);
        pkBtn.setOnClickListener(v -> handlePickupLookup());
        pkRow.addView(pkBtn, pkBtnLp);
        pickupCard.addView(pkRow, marginBottom(8));

        pickupHeaderRow = hRow();
        pickupHeaderRow.setVisibility(View.GONE);
        pickupHeaderLabel = text("", 12, "#10B981", true);
        pickupHeaderRow.addView(pickupHeaderLabel, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView clearPk = text("清空", 12, "#94A3B8", false);
        clearPk.setPadding(dp(8), dp(2), dp(2), dp(2));
        clearPk.setOnClickListener(v -> {
            pickupFiles.clear();
            pickupCodeActive = "";
            renderPickupList();
        });
        pickupHeaderRow.addView(clearPk);
        pickupCard.addView(pickupHeaderRow, marginBottom(6));

        pickupListContainer = vCol();
        pickupCard.addView(pickupListContainer);
        outer.addView(pickupCard, marginBottom(14));

        // Received Files Card (visible in Discover Tab right under Pickup!)
        discoverReceivedCard = whiteCard();
        discoverReceivedCard.setVisibility(View.GONE);
        LinearLayout drHdr = hRow();
        discoverReceivedTitle = text("📂 已接收文件 (0)", 14, "#0F172A", true);
        drHdr.addView(discoverReceivedTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        drHdr.addView(text("支持直接打开或另存", 11.5f, "#64748B", false));
        discoverReceivedCard.addView(drHdr, marginBottom(10));
        discoverReceivedList = vCol();
        discoverReceivedCard.addView(discoverReceivedList);
        outer.addView(discoverReceivedCard, marginBottom(14));

        // Manual IP Connection Card
        LinearLayout manualCard = whiteCard();
        manualCard.addView(text("手动输入地址连接", 14, "#475569", true), marginBottom(10));
        LinearLayout ipRow = hRow();
        manualIpInput = roundedInput("电脑 IP，如 192.168.1.6", InputType.TYPE_CLASS_TEXT);
        ipRow.addView(manualIpInput, new LinearLayout.LayoutParams(0, dp(42), 2f));
        manualPortInput = roundedInput("端口", InputType.TYPE_CLASS_NUMBER);
        manualPortInput.setText("45889");
        LinearLayout.LayoutParams portLp = new LinearLayout.LayoutParams(0, dp(42), 1f);
        portLp.leftMargin = dp(8);
        ipRow.addView(manualPortInput, portLp);
        manualCard.addView(ipRow, marginBottom(8));

        LinearLayout pinRow = hRow();
        manualPinInput = roundedInput("4 位 PIN 配对码（若已开启）", InputType.TYPE_CLASS_NUMBER);
        pinRow.addView(manualPinInput, new LinearLayout.LayoutParams(0, dp(42), 1f));
        Button connBtn = pillButton("配对连接", "#0A59F7", "#FFFFFF", 12);
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42));
        cLp.leftMargin = dp(8);
        connBtn.setOnClickListener(v -> {
            int p = Models.HTTP_PORT;
            try {
                p = Integer.parseInt(manualPortInput.getText().toString().trim());
            } catch (Exception ignored) {
            }
            connectToHost(manualIpInput.getText().toString(), p, manualPinInput.getText().toString());
        });
        pinRow.addView(connBtn, cLp);
        manualCard.addView(pinRow);
        outer.addView(manualCard);

        FrameLayout centerHost = new FrameLayout(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL);
        centerHost.addView(outer, lp);
        sv.addView(centerHost);
        renderPeersList();
        return sv;
    }

    private LinearLayout buildTransferTab() {
        LinearLayout col = vCol();
        col.setBackgroundColor(Color.parseColor("#F1F3F5"));

        // Connection Banner
        LinearLayout banner = hRow();
        banner.setBackgroundColor(Color.WHITE);
        banner.setGravity(Gravity.CENTER_VERTICAL);
        banner.setPadding(dp(16), dp(14), dp(16), dp(12));

        connDot = new View(this);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(Color.parseColor("#EF4444"));
        connDot.setBackground(dotBg);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(9), dp(9));
        dotLp.rightMargin = dp(8);
        banner.addView(connDot, dotLp);

        connStatusText = text("未连接电脑（请先发现或扫码）", 14, "#0F172A", true);
        banner.addView(connStatusText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        disconnectBtn = text("断开", 13, "#EF4444", true);
        disconnectBtn.setPadding(dp(8), dp(4), dp(4), dp(4));
        disconnectBtn.setVisibility(View.GONE);
        disconnectBtn.setOnClickListener(v -> client.disconnect());
        banner.addView(disconnectBtn);
        col.addView(banner, marginBottom(10));

        // System Share Banner
        shareBanner = hRow();
        shareBanner.setGravity(Gravity.CENTER_VERTICAL);
        shareBanner.setBackground(roundedRect("#EBF3FF", 14));
        shareBanner.setPadding(dp(12), dp(10), dp(12), dp(10));
        shareBanner.setVisibility(View.GONE);
        shareBannerText = text("📤 已接收到系统分享内容", 13, "#0A59F7", true);
        shareBanner.addView(shareBannerText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button sendShareBtn = pillButton("立即发给电脑", "#0A59F7", "#FFFFFF", 14);
        sendShareBtn.setOnClickListener(v -> sendPendingSystemShare());
        shareBanner.addView(sendShareBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));
        LinearLayout.LayoutParams sbLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sbLp.setMargins(dp(14), 0, dp(14), dp(10));
        col.addView(shareBanner, sbLp);

        // 3 Action Tiles: 传文件 / 传相册·视频 / 秒发剪贴板
        LinearLayout tilesRow = hRow();
        tilesRow.setPadding(dp(14), 0, dp(14), 0);

        LinearLayout tileFile = actionTile("📁", "传文件");
        tileFile.setOnClickListener(v -> {
            if (!connected) { showToast("请先连接 Windows 电脑"); return; }
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(intent, REQ_PICK_FILES);
        });
        tilesRow.addView(tileFile, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout tileMedia = actionTile("🎬", "传相册/视频");
        tileMedia.setOnClickListener(v -> {
            if (!connected) { showToast("请先连接 Windows 电脑"); return; }
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*"});
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(intent, REQ_PICK_MEDIA);
        });
        LinearLayout.LayoutParams tmLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        tmLp.leftMargin = dp(10);
        tmLp.rightMargin = dp(10);
        tilesRow.addView(tileMedia, tmLp);

        LinearLayout tileClip = actionTile("📋", "秒发剪贴板");
        tileClip.setOnClickListener(v -> {
            if (!connected) { showToast("请先连接电脑"); return; }
            String clip = client.readFromClipboard();
            if (clip == null || clip.trim().isEmpty()) {
                showToast("剪贴板为空");
                return;
            }
            ioPool.execute(() -> {
                boolean ok = client.sendText(clip);
                ui.post(() -> showToast(ok ? "已粘贴并发送到电脑" : "发送失败"));
            });
        });
        tilesRow.addView(tileClip, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        col.addView(tilesRow, marginBottom(10));

        // Quick Text Bar
        LinearLayout textBar = hRow();
        textBar.setPadding(dp(14), 0, dp(14), 0);
        textDraftInput = roundedInput("输入文字、链接，瞬间同步到电脑剪贴板…", InputType.TYPE_CLASS_TEXT);
        textDraftInput.setBackground(roundedRect("#FFFFFF", 14));
        textBar.addView(textDraftInput, new LinearLayout.LayoutParams(0, dp(42), 1f));

        Button sendTxtBtn = pillButton("发送", "#0A59F7", "#FFFFFF", 14);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42));
        stLp.leftMargin = dp(8);
        sendTxtBtn.setOnClickListener(v -> {
            String txt = textDraftInput.getText().toString().trim();
            if (txt.isEmpty()) return;
            if (connected) {
                ioPool.execute(() -> {
                    boolean ok = client.sendText(txt);
                    ui.post(() -> {
                        if (ok) textDraftInput.setText("");
                        else showToast("发送失败");
                    });
                });
            } else if (!peers.isEmpty()) {
                List<Models.PeerDevice> snapshot = new ArrayList<>(peers);
                ioPool.execute(() -> {
                    int cnt = client.broadcastTextToPeers(snapshot, txt);
                    ui.post(() -> {
                        if (cnt > 0) {
                            textDraftInput.setText("");
                            showToast("已群发至 " + cnt + " 台局域网设备");
                        } else {
                            showToast("请先连接或配对目标电脑");
                        }
                    });
                });
            } else {
                showToast("请先连接电脑");
            }
        });
        textBar.addView(sendTxtBtn, stLp);

        broadcastTextBtn = pillButton("群发", "#10B981", "#FFFFFF", 14);
        LinearLayout.LayoutParams btLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42));
        btLp.leftMargin = dp(6);
        broadcastTextBtn.setVisibility(View.GONE);
        broadcastTextBtn.setOnClickListener(v -> {
            String txt = textDraftInput.getText().toString().trim();
            if (txt.isEmpty()) return;
            List<Models.PeerDevice> snapshot = new ArrayList<>(peers);
            ioPool.execute(() -> {
                int cnt = client.broadcastTextToPeers(snapshot, txt);
                ui.post(() -> {
                    if (cnt > 0) {
                        textDraftInput.setText("");
                        showToast("已并发群发至 " + cnt + " 台设备");
                    } else {
                        showToast("目标设备需要 PIN 配对后才能接收");
                    }
                });
            });
        });
        textBar.addView(broadcastTextBtn, btLp);
        col.addView(textBar, marginBottom(10));

        // Progress Card
        progressCard = whiteCard();
        progressCard.setVisibility(View.GONE);
        LinearLayout pRow = hRow();
        progressTitleText = text("", 13, "#0F172A", true);
        pRow.addView(progressTitleText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        progressStatsText = text("", 12, "#0A59F7", true);
        pRow.addView(progressStatsText);
        progressCard.addView(pRow, marginBottom(4));
        progressSubText = text("", 12, "#64748B", false);
        progressCard.addView(progressSubText, marginBottom(6));
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressCard.addView(progressBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(8)));
        LinearLayout.LayoutParams pcLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pcLp.setMargins(dp(14), 0, dp(14), dp(10));
        col.addView(progressCard, pcLp);

        // Quick Received Files Bar
        transferReceivedBar = hRow();
        transferReceivedBar.setBackground(roundedRect("#FFFFFF", 14));
        transferReceivedBar.setGravity(Gravity.CENTER_VERTICAL);
        transferReceivedBar.setPadding(dp(12), dp(10), dp(12), dp(10));
        transferReceivedBar.setVisibility(View.GONE);
        LinearLayout trInfo = vCol();
        transferReceivedTitle = text("", 12.5f, "#0F172A", true);
        transferReceivedTitle.setSingleLine(true);
        transferReceivedTitle.setEllipsize(TextUtils.TruncateAt.END);
        transferReceivedLoc = text("", 11, "#0A59F7", false);
        transferReceivedLoc.setSingleLine(true);
        transferReceivedLoc.setEllipsize(TextUtils.TruncateAt.END);
        trInfo.addView(transferReceivedTitle);
        trInfo.addView(transferReceivedLoc);
        transferReceivedBar.addView(trInfo, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button openLatestBtn = pillButton("打开", "#0A59F7", "#FFFFFF", 10);
        openLatestBtn.setOnClickListener(v -> {
            if (!receivedFiles.isEmpty()) {
                if (!PublicFileHelper.openReceivedItem(this, receivedFiles.get(0))) {
                    showToast("请点「另存」保存至文件管理查看");
                }
            }
        });
        LinearLayout.LayoutParams olLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(30));
        olLp.leftMargin = dp(8);
        transferReceivedBar.addView(openLatestBtn, olLp);

        Button saveLatestBtn = pillButton("另存", "#EBF3FF", "#0A59F7", 10);
        saveLatestBtn.setOnClickListener(v -> {
            if (!receivedFiles.isEmpty()) startSaveAsPicker(receivedFiles.get(0));
        });
        LinearLayout.LayoutParams slLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(30));
        slLp.leftMargin = dp(6);
        transferReceivedBar.addView(saveLatestBtn, slLp);
        LinearLayout.LayoutParams trLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        trLp.setMargins(dp(14), 0, dp(14), dp(10));
        col.addView(transferReceivedBar, trLp);

        // Messages Feed ScrollView
        ScrollView feedScroll = new ScrollView(this);
        feedListContainer = vCol();
        feedListContainer.setPadding(dp(14), 0, dp(14), dp(16));
        feedScroll.addView(feedListContainer);
        col.addView(feedScroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        return col;
    }

    private ScrollView buildSettingsTab() {
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        LinearLayout outer = centeredTabletWrapper();
        outer.setPadding(dp(16), dp(14), dp(16), dp(24));

        outer.addView(text("设置", 22, "#0F172A", true), marginBottom(14));

        // Device Name Card
        LinearLayout nameCard = whiteCard();
        nameCard.addView(text("本机显示名称", 13, "#64748B", false), marginBottom(8));
        deviceNameInput = roundedInput("本机名称", InputType.TYPE_CLASS_TEXT);
        deviceNameInput.setText(deviceName);
        nameCard.addView(deviceNameInput, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(42)));
        Button saveNameBtn = pillButton("保存名称", "#0A59F7", "#FFFFFF", 12);
        LinearLayout.LayoutParams snLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(42));
        snLp.topMargin = dp(10);
        saveNameBtn.setOnClickListener(v -> {
            String n = deviceNameInput.getText().toString().trim();
            if (!n.isEmpty()) {
                deviceName = n;
                discovery.setDeviceName(n);
                localReceiver.setDeviceName(n);
                client.setDeviceName(n);
                showToast("已更新设备名称");
            }
        });
        nameCard.addView(saveNameBtn, snLp);
        outer.addView(nameCard, marginBottom(14));

        // Local Receiver Toggle + Clear Token Card
        LinearLayout srvCard = whiteCard();
        LinearLayout swRow = hRow();
        swRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout swTextCol = vCol();
        swTextCol.addView(text("开启本机局域网接收模式", 14, "#0F172A", true));
        swTextCol.addView(text("监听 TCP 45889，支持其他设备发现并直发文字到本机", 12, "#64748B", false));
        swRow.addView(swTextCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        localReceiverSwitch = new Switch(this);
        localReceiverSwitch.setChecked(localReceiverOn);
        localReceiverSwitch.setOnCheckedChangeListener((btn, isChecked) -> {
            if (!btn.isPressed()) return;
            ioPool.execute(() -> {
                if (isChecked) {
                    boolean ok = localReceiver.start(Models.HTTP_PORT);
                    ui.post(() -> {
                        localReceiverOn = ok;
                        localReceiverSwitch.setChecked(ok);
                        showToast(ok ? "已开启本机局域网接收服务" : "开启失败（端口可能被占用）");
                    });
                } else {
                    localReceiver.stop();
                    ui.post(() -> {
                        localReceiverOn = false;
                        showToast("已关闭本机接收服务");
                    });
                }
            });
        });
        swRow.addView(localReceiverSwitch);
        srvCard.addView(swRow, marginBottom(12));

        Button clearTokenBtn = pillButton("清除已记住的电脑配对令牌", "#FEE2E2", "#EF4444", 12);
        clearTokenBtn.setOnClickListener(v -> {
            client.clearSavedHost();
            client.disconnect();
            showToast("已清除配对缓存，下次需重新扫码或输 PIN");
        });
        srvCard.addView(clearTokenBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(42)));
        outer.addView(srvCard, marginBottom(14));

        // About & Privacy Card
        LinearLayout aboutCard = whiteCard();
        aboutCard.addView(text("瞬羽 v3.0.1", 14, "#0F172A", true), marginBottom(6));
        aboutCard.addView(text("• 轻若蜂鸟之羽，纯局域网单 TCP 流满速互传，零云端中转、零广告", 12.5f, "#64748B", false), marginBottom(4));
        aboutCard.addView(text("• 自动记住配对设备，接入系统分享菜单与一键剪贴板直达", 12.5f, "#64748B", false), marginBottom(4));
        aboutCard.addView(text("• 4 位取件码 · 局域网流式视频播放 · 文件直存文件管理", 12.5f, "#64748B", false), marginBottom(10));

        Button viewPrivacyBtn = pillButton("查看《瞬羽 完整隐私政策》", "#EBF3FF", "#0A59F7", 12);
        viewPrivacyBtn.setOnClickListener(v -> fullPrivacyOverlay.setVisibility(View.VISIBLE));
        aboutCard.addView(viewPrivacyBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(42)));
        outer.addView(aboutCard);

        FrameLayout centerHost = new FrameLayout(this);
        centerHost.addView(outer, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
        sv.addView(centerHost);
        return sv;
    }

    private FrameLayout buildVideoOverlay() {
        FrameLayout overlay = new FrameLayout(this);
        overlay.setBackgroundColor(Color.parseColor("#DD000000"));
        overlay.setClickable(true);

        LinearLayout box = vCol();
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(16), dp(24), dp(16), dp(24));

        streamingVideoView = new VideoView(this);
        MediaController mc = new MediaController(this);
        mc.setAnchorView(streamingVideoView);
        streamingVideoView.setMediaController(mc);
        box.addView(streamingVideoView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(280)));

        Button closeBtn = pillButton("关闭播放", "#FFFFFF", "#0F172A", 18);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40));
        lp.topMargin = dp(16);
        closeBtn.setOnClickListener(v -> {
            try { streamingVideoView.stopPlayback(); } catch (Exception ignored) {}
            videoOverlay.setVisibility(View.GONE);
        });
        box.addView(closeBtn, lp);

        overlay.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));
        return overlay;
    }

    private FrameLayout buildPrivacyConsentOverlay() {
        FrameLayout overlay = new FrameLayout(this);
        overlay.setBackgroundColor(Color.parseColor("#990F172A"));
        overlay.setClickable(true);

        LinearLayout modal = whiteCard();
        modal.setPadding(dp(20), dp(20), dp(20), dp(20));

        modal.addView(text("欢迎使用 瞬羽", 18, "#0F172A", true), marginBottom(10));

        ScrollView sc = new ScrollView(this);
        LinearLayout content = vCol();
        content.addView(text("我们高度重视您的隐私安全。在您开始使用前，请仔细阅读以下隐私声明：", 13, "#334155", false), marginBottom(8));
        content.addView(text("1. 纯局域网传输，零云端采集：您选择发送的文件、图片、视频和文字仅通过当前局域网（Wi-Fi）直接发送给您配对授权的目标设备，绝不上传至任何远程服务器。", 12.5f, "#475569", false), marginBottom(8));
        content.addView(text("2. 权限使用说明：本应用仅使用基础网络与 Wi-Fi 网段信息权限用于发现并连接局域网设备；扫码功能仅在您主动点击“扫码直连”时按需申请相机权限，不接入任何第三方广告或统计 SDK。", 12.5f, "#475569", false), marginBottom(8));
        content.addView(text("3. 按次授权安全组件：相册/文件选择、文件保存与剪贴板发送均仅在您主动点击操作时执行，绝不在后台静默访问。", 12.5f, "#475569", false), marginBottom(10));

        TextView fullLink = text("👉 点击阅读《瞬羽 完整隐私政策》（应用内全文）", 13, "#0A59F7", true);
        fullLink.setPaintFlags(fullLink.getPaintFlags() | Paint.UNDERLINE_TEXT_FLAG);
        fullLink.setPadding(0, dp(4), 0, dp(6));
        fullLink.setOnClickListener(v -> fullPrivacyOverlay.setVisibility(View.VISIBLE));
        content.addView(fullLink);

        TextView webLink = text("🌐 在线隐私政策：" + Models.PRIVACY_POLICY_URL, 12, "#0A59F7", false);
        webLink.setPaintFlags(webLink.getPaintFlags() | Paint.UNDERLINE_TEXT_FLAG);
        webLink.setPadding(0, dp(4), 0, dp(6));
        webLink.setOnClickListener(v -> openPrivacyInBrowser());
        content.addView(webLink);

        sc.addView(content);
        modal.addView(sc, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(250)));

        LinearLayout btnRow = hRow();
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        brLp.topMargin = dp(14);

        Button rejectBtn = pillButton("不同意并退出", "#E2E8F0", "#334155", 12);
        rejectBtn.setOnClickListener(v -> finish());
        btnRow.addView(rejectBtn, new LinearLayout.LayoutParams(0, dp(42), 1f));

        Button acceptBtn = pillButton("同意并继续", "#0A59F7", "#FFFFFF", 12);
        LinearLayout.LayoutParams acLp = new LinearLayout.LayoutParams(0, dp(42), 1f);
        acLp.leftMargin = dp(10);
        acceptBtn.setOnClickListener(v -> {
            client.setPrivacyAccepted(true);
            privacyConsentOverlay.setVisibility(View.GONE);
            startNetworkServices();
        });
        btnRow.addView(acceptBtn, acLp);
        modal.addView(btnRow, brLp);

        FrameLayout.LayoutParams mlp = new FrameLayout.LayoutParams(
                Math.min(dp(460), getResources().getDisplayMetrics().widthPixels - dp(40)),
                ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        overlay.addView(modal, mlp);
        return overlay;
    }

    private FrameLayout buildFullPrivacyOverlay() {
        FrameLayout overlay = new FrameLayout(this);
        overlay.setBackgroundColor(Color.parseColor("#B00F172A"));
        overlay.setClickable(true);

        LinearLayout modal = whiteCard();
        modal.setPadding(dp(20), dp(20), dp(20), dp(20));

        LinearLayout hdr = hRow();
        hdr.addView(text("《瞬羽 完整隐私政策》", 18, "#0F172A", true), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView closeLbl = text("关闭", 14, "#0A59F7", true);
        closeLbl.setOnClickListener(v -> fullPrivacyOverlay.setVisibility(View.GONE));
        hdr.addView(closeLbl);
        modal.addView(hdr, marginBottom(10));

        ScrollView sc = new ScrollView(this);
        LinearLayout body = vCol();
        body.addView(text("应用名称：瞬羽 ｜ 更新日期：2026年11月30日 ｜ 开发者：个人开发者（rong2005）", 12, "#64748B", false), marginBottom(8));
        body.addView(text("感谢您使用“瞬羽”（以下简称“本应用”）。本应用是一款纯粹的本地局域网点对点（P2P）极速轻巧传输工具，不包含任何远程云端服务器、不接入第三方广告或统计 SDK、不收集或上传您的任何个人身份信息。", 13, "#334155", false), marginBottom(10));

        body.addView(text("一、我们如何处理您的信息", 14, "#0A59F7", true), marginBottom(4));
        body.addView(text("1. 文件、照片、视频与文本：仅在您主动选择并发送后，通过当前本地局域网（Wi-Fi）直接传输至您扫码或 PIN 码配对授权的目标设备，绝不经过第三方服务器。\n2. 本地存储记录：仅在您设备本地保存自定义显示名称、随机设备标识、您主动连接过的局域网主机令牌以及已接收文件记录。接收的文件将保存至系统「文件管理 > Download > 瞬羽」，您可随时在“设置”中一键清除配对缓存，或卸载应用彻底删除。\n3. 剪贴板：仅在您主动点击“秒发剪贴板”或“一键复制”时读取/写入，绝不在后台静默读取。", 12.5f, "#475569", false), marginBottom(10));

        body.addView(text("二、权限使用说明", 14, "#0A59F7", true), marginBottom(4));
        body.addView(text("• 网络与 Wi-Fi 状态权限：用于识别当前局域网网段并建立本地高速连接，不收集或上传 Wi-Fi 名称、MAC 地址或位置信息。\n• 相机权限：仅在您点击“扫码直连”时按需申请，用于本地离线识别配对二维码，不上传任何图像。\n• 系统文件选择器：选文件、选相册媒体及另存文件均通过系统安全选择器按次授权完成。", 12.5f, "#475569", false), marginBottom(10));

        body.addView(text("三、数据共享与第三方 SDK", 14, "#0A59F7", true), marginBottom(4));
        body.addView(text("本应用不集成任何第三方统计、推送、广告或商业 SDK，不向任何第三方共享、转让或公开披露您的个人数据。", 12.5f, "#475569", false), marginBottom(10));

        body.addView(text("四、未成年人保护与联系我们", 14, "#0A59F7", true), marginBottom(4));
        body.addView(text("本应用不提供账号注册与联网社交服务，不收集未成年人信息。在线版隐私政策地址：" + Models.PRIVACY_POLICY_URL, 12.5f, "#475569", false));

        sc.addView(body);
        modal.addView(sc, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(340)));

        LinearLayout btnRow = hRow();
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        brLp.topMargin = dp(12);

        Button webBtn = pillButton("浏览器打开在线版", "#EBF3FF", "#0A59F7", 12);
        webBtn.setOnClickListener(v -> openPrivacyInBrowser());
        btnRow.addView(webBtn, new LinearLayout.LayoutParams(0, dp(40), 1f));

        Button backBtn = pillButton("返回", "#0A59F7", "#FFFFFF", 12);
        LinearLayout.LayoutParams bkLp = new LinearLayout.LayoutParams(0, dp(40), 1f);
        bkLp.leftMargin = dp(10);
        backBtn.setOnClickListener(v -> fullPrivacyOverlay.setVisibility(View.GONE));
        btnRow.addView(backBtn, bkLp);
        modal.addView(btnRow, brLp);

        FrameLayout.LayoutParams mlp = new FrameLayout.LayoutParams(
                Math.min(dp(500), getResources().getDisplayMetrics().widthPixels - dp(32)),
                ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        overlay.addView(modal, mlp);
        return overlay;
    }

    // ==================== DYNAMIC RENDERING ====================

    private void updateLocalIpLabel() {
        if (localWifiIp != null && !localWifiIp.isEmpty()) {
            localWifiIpText.setText("本机 Wi-Fi IP：" + localWifiIp);
            localWifiIpText.setVisibility(View.VISIBLE);
        } else {
            localWifiIpText.setVisibility(View.GONE);
        }
    }

    private void updateScanIndicator() {
        scanProgressRow.setVisibility(scanningLan ? View.VISIBLE : View.GONE);
        scanTriggerBtn.setVisibility(scanningLan ? View.GONE : View.VISIBLE);
    }

    private void updateConnectionBanner() {
        GradientDrawable d = (GradientDrawable) connDot.getBackground();
        d.setColor(Color.parseColor(connected ? "#10B981" : "#EF4444"));
        connStatusText.setText(connected ? ("已连接：" + connectedServerName) : "未连接电脑（请先发现或扫码）");
        disconnectBtn.setVisibility(connected ? View.VISIBLE : View.GONE);
    }

    private void updateShareBanner() {
        boolean hasShare = !pendingShareUris.isEmpty() || !pendingShareText.isEmpty();
        shareBanner.setVisibility(hasShare ? View.VISIBLE : View.GONE);
        if (hasShare) {
            shareBannerText.setText(pendingShareUris.isEmpty()
                    ? "📤 已接收到系统分享文字"
                    : ("📤 已接收到 " + pendingShareUris.size() + " 个系统分享文件"));
        }
    }

    private void updateBroadcastBtnVisibility() {
        broadcastTextBtn.setVisibility(peers.size() > 1 ? View.VISIBLE : View.GONE);
    }

    private void updateProgressCard(Models.TransferProgressState st) {
        if (!st.active) {
            progressCard.setVisibility(View.GONE);
            return;
        }
        progressCard.setVisibility(View.VISIBLE);
        progressTitleText.setText(st.title);
        progressStatsText.setText(st.percent + "% · " + Models.formatBytes(st.speedBps) + "/s");
        progressSubText.setText(st.subtitle + " (" + Models.formatBytes(st.loaded) + " / " + Models.formatBytes(st.total) + ")");
        progressBar.setProgress(st.percent);
    }

    private void renderPeersList() {
        peersHeaderText.setText("局域网自动发现 (" + peers.size() + ")");
        peersListContainer.removeAllViews();

        if (peers.isEmpty()) {
            LinearLayout empty = vCol();
            empty.setBackground(roundedRect("#F8FAFC", 14));
            empty.setPadding(dp(16), dp(18), dp(16), dp(18));
            empty.setGravity(Gravity.CENTER_HORIZONTAL);
            empty.addView(text("正在搜寻同一局域网下的 Windows 电脑…", 13.5f, "#64748B", false), marginBottom(4));
            empty.addView(text("首次扫码配对后自动记住，下次打开直接免密秒连", 12, "#94A3B8", false));
            peersListContainer.addView(empty);
            return;
        }

        for (Models.PeerDevice peer : peers) {
            LinearLayout row = hRow();
            row.setBackground(roundedRect("#F8FAFC", 14));
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(12), dp(12), dp(12), dp(12));

            TextView icon = text("windows".equals(peer.platform) ? "💻" : "📱", 20, "#0F172A", false);
            icon.setGravity(Gravity.CENTER);
            icon.setBackground(roundedRect("#EBF3FF", 12));
            LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(dp(42), dp(42));
            icLp.rightMargin = dp(12);
            row.addView(icon, icLp);

            LinearLayout info = vCol();
            info.addView(text(peer.deviceName, 14.5f, "#0F172A", true));
            info.addView(text(peer.ip + ":" + peer.port + (peer.requirePin ? " · 需 PIN 码" : ""), 12, "#64748B", false));
            row.addView(info, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            Button btn = pillButton("连接", "#0A59F7", "#FFFFFF", 16);
            btn.setOnClickListener(v -> {
                if (peer.requirePin) {
                    showPinDialog(peer);
                } else {
                    connectToHost(peer.ip, peer.port, "");
                }
            });
            row.addView(btn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));
            peersListContainer.addView(row, marginBottom(8));
        }
    }

    private void renderPickupList() {
        pickupListContainer.removeAllViews();
        if (pickupFiles.isEmpty()) {
            pickupHeaderRow.setVisibility(View.GONE);
            return;
        }
        pickupHeaderRow.setVisibility(View.VISIBLE);
        pickupHeaderLabel.setText("当前取件码：" + pickupCodeActive + "（共 " + pickupFiles.size() + " 个文件）");

        final String curCode = pickupCodeActive;
        final String curIp = manualIpInput.getText().toString().trim();
        final String curPort = manualPortInput.getText().toString().trim().isEmpty() ? "45889" : manualPortInput.getText().toString().trim();

        for (Models.FileItemInfo f : pickupFiles) {
            LinearLayout row = hRow();
            row.setBackground(roundedRect("#F8FAFC", 12));
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(10), dp(10), dp(10), dp(10));

            LinearLayout info = vCol();
            TextView nameTv = text(f.name, 13, "#0F172A", true);
            nameTv.setSingleLine(true);
            nameTv.setEllipsize(TextUtils.TruncateAt.END);
            info.addView(nameTv);
            info.addView(text(Models.formatBytes(f.size), 11, "#64748B", false));
            row.addView(info, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            Button dlBtn = pillButton("下载", "#0A59F7", "#FFFFFF", 12);
            dlBtn.setOnClickListener(v -> {
                String url = "http://" + curIp + ":" + curPort + (f.downloadUrl != null ? f.downloadUrl : "");
                showToast("开始下载：" + f.name);
                ioPool.execute(() -> {
                    File saveDir = new File(getFilesDir(), "Received");
                    File saved = client.downloadUrlToDisk(url, f.name, saveDir);
                    if (saved != null) {
                        finalizeReceivedFileAsync(saved, f.name, f.size, "取件码 " + curCode, true);
                    } else {
                        ui.post(() -> showToast("下载失败"));
                    }
                });
            });
            row.addView(dlBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(30)));
            pickupListContainer.addView(row, marginBottom(8));
        }
    }

    private void renderReceivedFiles() {
        discoverReceivedList.removeAllViews();
        if (receivedFiles.isEmpty()) {
            discoverReceivedCard.setVisibility(View.GONE);
            transferReceivedBar.setVisibility(View.GONE);
            return;
        }
        discoverReceivedCard.setVisibility(View.VISIBLE);
        discoverReceivedTitle.setText("📂 已接收文件 (" + receivedFiles.size() + ")");

        Models.ReceivedFileItem latest = receivedFiles.get(0);
        transferReceivedBar.setVisibility(View.VISIBLE);
        transferReceivedTitle.setText("📂 已接收 " + receivedFiles.size() + " 个文件（最新：" + latest.name + "）");
        transferReceivedLoc.setText(latest.locationLabel);

        for (Models.ReceivedFileItem rf : receivedFiles) {
            LinearLayout card = vCol();
            card.setBackground(roundedRect("#F8FAFC", 12));
            card.setPadding(dp(12), dp(10), dp(12), dp(10));

            TextView nameTv = text(rf.name, 13.5f, "#0F172A", true);
            nameTv.setSingleLine(true);
            nameTv.setEllipsize(TextUtils.TruncateAt.END);
            card.addView(nameTv);
            card.addView(text(Models.formatBytes(rf.size) + " · " + rf.source, 11.5f, "#64748B", false), marginBottom(2));
            card.addView(text("保存位置：" + rf.locationLabel, 11, "#0A59F7", false), marginBottom(8));

            LinearLayout btnRow = hRow();
            Button openBtn = pillButton("立即打开", "#0A59F7", "#FFFFFF", 10);
            openBtn.setOnClickListener(v -> {
                if (!PublicFileHelper.openReceivedItem(this, rf)) {
                    showToast("当前设备暂无默认应用打开此格式，请点「另存到文件管理」");
                }
            });
            btnRow.addView(openBtn, new LinearLayout.LayoutParams(0, dp(32), 1f));

            Button saveAsBtn = pillButton("另存到文件管理", "#EBF3FF", "#0A59F7", 10);
            saveAsBtn.setOnClickListener(v -> startSaveAsPicker(rf));
            LinearLayout.LayoutParams saLp = new LinearLayout.LayoutParams(0, dp(32), 1f);
            saLp.leftMargin = dp(6);
            saLp.rightMargin = dp(6);
            btnRow.addView(saveAsBtn, saLp);

            Button delBtn = pillButton("删除", "#FEE2E2", "#EF4444", 10);
            delBtn.setOnClickListener(v -> deleteReceivedItem(rf));
            btnRow.addView(delBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));

            card.addView(btnRow);
            discoverReceivedList.addView(card, marginBottom(8));
        }
    }

    private void renderMessagesFeed() {
        feedListContainer.removeAllViews();
        for (Models.ChatMessage msg : messages) {
            LinearLayout card = whiteCard();
            card.setPadding(dp(14), dp(12), dp(14), dp(12));

            LinearLayout top = hRow();
            String prefix = "windows".equals(msg.platform) ? "💻 " : "📱 ";
            top.addView(text(prefix + msg.senderName, 12, "#475569", true), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            String typeLabel = "text".equals(msg.type) ? "文字" : ("image".equals(msg.type) ? "图片" : "文件");
            top.addView(text(typeLabel, 11, "#0A59F7", true));
            card.addView(top, marginBottom(8));

            if ("text".equals(msg.type) && msg.content != null && !msg.content.isEmpty()) {
                TextView body = text(msg.content, 14, "#0F172A", false);
                body.setBackground(roundedRect("#F8FAFC", 10));
                body.setPadding(dp(10), dp(10), dp(10), dp(10));
                card.addView(body, marginBottom(8));

                Button copyBtn = pillButton("一键复制", "#EBF3FF", "#0A59F7", 10);
                copyBtn.setOnClickListener(v -> {
                    client.copyToClipboard(msg.content);
                    showToast("已复制到剪贴板");
                });
                card.addView(copyBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(30)));
            } else if ("image".equals(msg.type) && msg.url != null && !msg.url.isEmpty()) {
                ImageView iv = new ImageView(this);
                iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
                iv.setBackground(roundedRect("#F1F5F9", 12));
                card.addView(iv, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(180)));
                loadRemoteImage(client.getAuthMediaUrl(msg.url), iv);
                TextView meta = text((msg.fileName != null && !msg.fileName.isEmpty() ? msg.fileName : "图片") + " · " + Models.formatBytes(msg.size), 12, "#64748B", false);
                meta.setPadding(0, dp(6), 0, 0);
                card.addView(meta);
            } else if ("file".equals(msg.type) && msg.files != null) {
                for (Models.FileItemInfo f : msg.files) {
                    LinearLayout fRow = hRow();
                    fRow.setBackground(roundedRect("#F8FAFC", 10));
                    fRow.setGravity(Gravity.CENTER_VERTICAL);
                    fRow.setPadding(dp(10), dp(10), dp(10), dp(10));

                    LinearLayout fInfo = vCol();
                    String displayName = (f.relativePath != null && f.relativePath.contains("/")) ? f.relativePath : f.name;
                    TextView fn = text(displayName, 13, "#0F172A", true);
                    fn.setSingleLine(true);
                    fn.setEllipsize(TextUtils.TruncateAt.END);
                    fInfo.addView(fn);
                    fInfo.addView(text(Models.formatBytes(f.size), 11, "#64748B", false));
                    fRow.addView(fInfo, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                    if ("video".equals(f.previewKind) && f.url != null && !f.url.isEmpty()) {
                        Button playBtn = pillButton("▶️ 播放", "#EBF3FF", "#0A59F7", 10);
                        playBtn.setOnClickListener(v -> playStreamingVideo(client.getAuthMediaUrl(f.url)));
                        fRow.addView(playBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(30)));
                    }
                    card.addView(fRow, marginBottom(6));
                }
            }
            feedListContainer.addView(card, marginBottom(10));
        }
    }

    private void playStreamingVideo(String authUrl) {
        videoOverlay.setVisibility(View.VISIBLE);
        try {
            streamingVideoView.setVideoURI(Uri.parse(authUrl));
            streamingVideoView.start();
        } catch (Exception e) {
            showToast("视频播放失败");
            videoOverlay.setVisibility(View.GONE);
        }
    }

    private void loadRemoteImage(String urlStr, ImageView target) {
        Bitmap cached = imageCache.get(urlStr);
        if (cached != null) {
            target.setImageBitmap(cached);
            return;
        }
        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(10000);
                if (conn.getResponseCode() == 200) {
                    try (InputStream in = conn.getInputStream()) {
                        Bitmap bmp = BitmapFactory.decodeStream(in);
                        if (bmp != null) {
                            imageCache.put(urlStr, bmp);
                            ui.post(() -> target.setImageBitmap(bmp));
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    // ==================== DIALOGS ====================

    private void showPinDialog(Models.PeerDevice peer) {
        EditText input = roundedInput("4 位数字 PIN", InputType.TYPE_CLASS_NUMBER);
        LinearLayout box = vCol();
        box.setPadding(dp(20), dp(12), dp(20), dp(4));
        box.addView(text("请输入电脑端显示的 4 位 PIN 配对码", 13, "#64748B", false), marginBottom(10));
        box.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(44)));

        new AlertDialog.Builder(this)
                .setTitle("连接到 " + peer.deviceName)
                .setView(box)
                .setNegativeButton("取消", null)
                .setPositiveButton("连接", (d, w) -> connectToHost(peer.ip, peer.port, input.getText().toString()))
                .show();
    }

    private void showIncomingTransferDialog(Models.TransferInfo transfer) {
        String msg = transfer.senderName + " 请求发送 " + transfer.files.size()
                + " 个文件（共 " + Models.formatBytes(transfer.totalSize) + "）";
        new AlertDialog.Builder(this)
                .setTitle("📥 收到电脑发来的文件")
                .setMessage(msg)
                .setCancelable(false)
                .setNegativeButton("拒绝", (d, w) -> client.rejectIncomingTransfer(transfer.transferId))
                .setPositiveButton("接收并保存", (d, w) -> {
                    ioPool.execute(() -> {
                        File saveDir = new File(getFilesDir(), "Received");
                        List<File> saved = client.downloadIncomingTransfer(transfer, saveDir);
                        if (!saved.isEmpty()) {
                            for (int i = 0; i < saved.size(); i++) {
                                File f = saved.get(i);
                                String fName = i < transfer.files.size() ? transfer.files.get(i).name : f.getName();
                                long fSize = i < transfer.files.size() ? transfer.files.get(i).size : f.length();
                                finalizeReceivedFileAsync(f, fName, fSize, "来自 " + transfer.senderName, i == saved.size() - 1);
                            }
                            ui.post(() -> showToast("已保存 " + saved.size() + " 个文件至「文件管理 > Download > 瞬羽」"));
                        }
                    });
                })
                .show();
    }

    private void showFileSavedDialog(Models.ReceivedFileItem item) {
        new AlertDialog.Builder(this)
                .setTitle("✅ 文件已接收并保存")
                .setMessage(item.name + "（" + Models.formatBytes(item.size) + "）\n\n保存位置：" + item.locationLabel)
                .setPositiveButton("立即打开", (d, w) -> {
                    if (!PublicFileHelper.openReceivedItem(this, item)) {
                        showToast("暂无默认应用打开此格式，请点「另存到文件管理」");
                    }
                })
                .setNeutralButton("另存到文件管理", (d, w) -> startSaveAsPicker(item))
                .setNegativeButton("知道了", null)
                .show();
    }

    // ==================== SMALL UI HELPERS ====================

    private void showToast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    private LinearLayout centeredTabletWrapper() {
        LinearLayout col = vCol();
        int screenW = getResources().getDisplayMetrics().widthPixels;
        int maxW = dp(720);
        if (screenW > maxW) {
            col.setLayoutParams(new FrameLayout.LayoutParams(maxW, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
        }
        return col;
    }

    private LinearLayout vCol() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    private LinearLayout hRow() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.HORIZONTAL);
        return l;
    }

    private LinearLayout whiteCard() {
        LinearLayout c = vCol();
        c.setBackground(roundedRect("#FFFFFF", 20));
        c.setPadding(dp(16), dp(14), dp(16), dp(14));
        return c;
    }

    private LinearLayout actionTile(String emoji, String label) {
        LinearLayout c = vCol();
        c.setBackground(roundedRect("#FFFFFF", 18));
        c.setGravity(Gravity.CENTER);
        c.setPadding(dp(10), dp(14), dp(10), dp(14));
        TextView e = text(emoji, 22, "#0F172A", false);
        e.setGravity(Gravity.CENTER);
        TextView l = text(label, 12.5f, "#0F172A", true);
        l.setGravity(Gravity.CENTER);
        l.setPadding(0, dp(4), 0, 0);
        c.addView(e);
        c.addView(l);
        return c;
    }

    private TextView text(String s, float sp, String colorHex, boolean bold) {
        TextView tv = new TextView(this);
        tv.setText(s);
        tv.setTextSize(sp);
        tv.setTextColor(Color.parseColor(colorHex));
        if (bold) tv.setTypeface(null, Typeface.BOLD);
        return tv;
    }

    private EditText roundedInput(String hint, int inputType) {
        EditText et = new EditText(this);
        et.setHint(hint);
        et.setHintTextColor(Color.parseColor("#94A3B8"));
        et.setTextColor(Color.parseColor("#0F172A"));
        et.setTextSize(14);
        et.setSingleLine(true);
        et.setInputType(inputType);
        et.setBackground(roundedRect("#F1F3F5", 12));
        et.setPadding(dp(12), dp(8), dp(12), dp(8));
        return et;
    }

    private Button pillButton(String label, String bgHex, String textHex, int radiusDp) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(Color.parseColor(textHex));
        b.setTextSize(13);
        b.setAllCaps(false);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(14), dp(4), dp(14), dp(4));
        b.setBackground(roundedRect(bgHex, radiusDp));
        b.setStateListAnimator(null);
        return b;
    }

    private GradientDrawable roundedRect(String colorHex, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(Color.parseColor(colorHex));
        d.setCornerRadius(dp(radiusDp));
        return d;
    }

    private FrameLayout.LayoutParams matchParent() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    private LinearLayout.LayoutParams marginBottom(int dpVal) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(dpVal);
        return lp;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
