import { common, Want, wantConstant } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { fileIo, fileUri, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import {
  ChatMessage,
  FileItemInfo,
  PeerDevice,
  PickupInfo,
  ReceivedFileItem,
  TransferInfo,
  TransferProgressState,
  formatBytes,
  parseLanDropQrUrl
} from '../model/LanDropModels';
import { DiscoveryService } from '../service/DiscoveryService';
import { LocalReceiveService } from '../service/LocalReceiveService';
import { TransferClient } from '../service/TransferClient';

const PRIVACY_POLICY_URL: string = 'https://rong2005.github.io/LanDrop/privacy.html';

@Entry
@Component
struct Index {
  @StorageLink('pendingShareUri') pendingShareUri: string = '';
  @StorageLink('pendingShareText') pendingShareText: string = '';

  @State currentTab: number = 0;
  @State deviceName: string = deviceInfo.marketName || 'HarmonyOS 设备';
  @State peers: PeerDevice[] = [];
  @State connected: boolean = false;
  @State connectedServerName: string = '';
  @State manualIp: string = '';
  @State manualPort: string = '45889';
  @State manualPin: string = '';
  @State pickupCodeInput: string = '';
  @State pickupResult: PickupInfo | null = null;
  @State pickupFiles: FileItemInfo[] = [];
  @State pickupCodeActive: string = '';
  @State pickupQuerySeq: number = 0;
  @State textDraft: string = '';
  @State messages: ChatMessage[] = [];
  @State receivedFiles: ReceivedFileItem[] = [];
  @State lastSavedNotice: ReceivedFileItem | null = null;
  @State progress: TransferProgressState = {
    active: false,
    title: '',
    subtitle: '',
    loaded: 0,
    total: 0,
    speedBps: 0,
    percent: 0
  };
  @State pendingIncoming: TransferInfo | null = null;
  @State selectedPeerForPin: PeerDevice | null = null;
  @State dialogPinInput: string = '';
  @State streamingVideoUrl: string = '';
  @State localReceiverOn: boolean = false;
  @State scanningLan: boolean = false;
  @State localWifiIp: string = '';
  @State privacyChecked: boolean = false;
  @State privacyAccepted: boolean = false;
  @State showPrivacyDetail: boolean = false;
  @State showFullPrivacyPolicy: boolean = false;

  private servicesStarted: boolean = false;
  private cachedPublicDownloadDir: string = '';
  private deviceId: string = `hm-${Date.now().toString(16).slice(-8)}`;
  private discovery: DiscoveryService | null = null;
  private localReceiver: LocalReceiveService | null = null;
  private client: TransferClient | null = null;

  aboutToAppear(): void {
    this.discovery = new DiscoveryService(this.deviceId, this.deviceName, (list: PeerDevice[]) => {
      this.peers = list;
    });

    this.localReceiver = new LocalReceiveService(this.deviceId, this.deviceName, (msg: ChatMessage) => {
      this.messages = [msg, ...this.messages];
      this.showToast(`收到局域网直发文字：${msg.senderName}`);
    });

    this.client = new TransferClient(this.deviceId, this.deviceName, {
      onConnectionChange: (isConn: boolean, serverName: string) => {
        this.connected = isConn;
        this.connectedServerName = serverName;
        if (isConn) {
          this.discovery?.abortScan();
          this.scanningLan = false;
          this.currentTab = 1;
        }
      },
      onMessagesInit: (list: ChatMessage[]) => {
        this.messages = list;
      },
      onMessageNew: (msg: ChatMessage) => {
        this.messages = [msg, ...this.messages];
      },
      onMessagesClear: () => {
        this.messages = [];
      },
      onIncomingTransfer: (transfer: TransferInfo) => {
        this.pendingIncoming = transfer;
      },
      onProgress: (st: TransferProgressState) => {
        this.progress = st;
      }
    });

    this.checkPrivacyAndBoot();
  }

  private async checkPrivacyAndBoot(): Promise<void> {
    const ctx = this.getAbilityContext();
    const accepted = await this.client?.isPrivacyAccepted(ctx);
    const savedList = await this.client?.loadReceivedFiles(ctx);
    if (savedList && savedList.length > 0) {
      this.receivedFiles = savedList;
    }
    this.privacyAccepted = Boolean(accepted);
    this.privacyChecked = true;
    if (this.privacyAccepted) {
      await this.startNetworkServices();
    }
  }

  private async openPrivacyPolicyInBrowser(): Promise<void> {
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: PRIVACY_POLICY_URL
      };
      await this.getAbilityContext().startAbility(want);
    } catch {
      this.showFullPrivacyPolicy = true;
      this.showToast('已为您在应用内打开完整隐私政策');
    }
  }

  private copyFileByStream(srcPath: string, destPath: string): boolean {
    let srcFd: number = -1;
    let dstFd: number = -1;
    try {
      const src = fileIo.openSync(srcPath, fileIo.OpenMode.READ_ONLY);
      srcFd = src.fd;
      const dst = fileIo.openSync(destPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      dstFd = dst.fd;
      const buf = new ArrayBuffer(262144);
      let readLen: number = fileIo.readSync(srcFd, buf);
      while (readLen > 0) {
        fileIo.writeSync(dstFd, buf, { offset: 0, length: readLen });
        readLen = fileIo.readSync(srcFd, buf);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (srcFd >= 0) {
        try { fileIo.closeSync(srcFd); } catch {}
      }
      if (dstFd >= 0) {
        try { fileIo.closeSync(dstFd); } catch {}
      }
    }
  }

  private copyLocalToTargetUri(srcPath: string, destUri: string): boolean {
    let srcFd: number = -1;
    let dstFd: number = -1;
    try {
      const src = fileIo.openSync(srcPath, fileIo.OpenMode.READ_ONLY);
      srcFd = src.fd;
      const dst = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      dstFd = dst.fd;
      const buf = new ArrayBuffer(262144);
      let readLen: number = fileIo.readSync(srcFd, buf);
      while (readLen > 0) {
        fileIo.writeSync(dstFd, buf, { offset: 0, length: readLen });
        readLen = fileIo.readSync(srcFd, buf);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (srcFd >= 0) {
        try { fileIo.closeSync(srcFd); } catch {}
      }
      if (dstFd >= 0) {
        try { fileIo.closeSync(dstFd); } catch {}
      }
    }
  }

  private async ensurePublicDownloadDir(): Promise<string> {
    if (this.cachedPublicDownloadDir.length > 0) {
      try {
        if (fileIo.accessSync(this.cachedPublicDownloadDir)) {
          return this.cachedPublicDownloadDir;
        }
      } catch {}
    }
    try {
      const docPicker = new picker.DocumentViewPicker(this.getAbilityContext());
      const saveOpts = new picker.DocumentSaveOptions();
      saveOpts.pickerMode = picker.DocumentPickerMode.DOWNLOAD;
      const uris: string[] = await docPicker.save(saveOpts);
      if (uris && uris.length > 0) {
        const dirPath: string = new fileUri.FileUri(uris[0]).path;
        if (dirPath && dirPath.length > 0) {
          this.cachedPublicDownloadDir = dirPath;
          return dirPath;
        }
      }
    } catch {}
    return '';
  }

  private buildUniqueDestPath(dir: string, fileName: string): string {
    const safeName: string = fileName.replace(/[\\/:*?"<>|]/g, '_');
    const dotIdx: number = safeName.lastIndexOf('.');
    const base: string = dotIdx > 0 ? safeName.substring(0, dotIdx) : safeName;
    const ext: string = dotIdx > 0 ? safeName.substring(dotIdx) : '';
    let candidate: string = `${dir}/${safeName}`;
    let counter: number = 1;
    try {
      while (fileIo.accessSync(candidate) && counter < 999) {
        candidate = `${dir}/${base}_${counter}${ext}`;
        counter += 1;
      }
    } catch {}
    return candidate;
  }

  private async finalizeReceivedFile(
    localPath: string,
    fileName: string,
    fileSize: number,
    source: string
  ): Promise<ReceivedFileItem> {
    let actualSize: number = fileSize;
    try {
      const st = fileIo.statSync(localPath);
      if (st.size > 0) {
        actualSize = st.size;
      }
    } catch {}

    let publicPath: string = '';
    let locationLabel: string = '应用已接收列表（点击下方可打开或另存到文件管理）';
    const pubDir: string = await this.ensurePublicDownloadDir();
    if (pubDir.length > 0) {
      const dest: string = this.buildUniqueDestPath(pubDir, fileName);
      if (this.copyFileByStream(localPath, dest)) {
        publicPath = dest;
        locationLabel = '文件管理 > 浏览 > 我的手机 > Download > com.rong2005.landrop';
      }
    }

    const item: ReceivedFileItem = {
      id: `rf-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      name: fileName,
      size: actualSize,
      localPath: localPath,
      publicPath: publicPath,
      locationLabel: locationLabel,
      source: source,
      savedAt: Date.now()
    };
    this.receivedFiles = [item, ...this.receivedFiles];
    await this.client?.saveReceivedFiles(this.getAbilityContext(), this.receivedFiles);
    this.lastSavedNotice = item;
    return item;
  }

  private async openReceivedFile(item: ReceivedFileItem): Promise<void> {
    let targetPath: string = '';
    try {
      if (item.publicPath && fileIo.accessSync(item.publicPath)) {
        targetPath = item.publicPath;
      } else if (item.localPath && fileIo.accessSync(item.localPath)) {
        targetPath = item.localPath;
      }
    } catch {}
    if (!targetPath) {
      this.showToast('文件已被移动或删除');
      return;
    }
    try {
      const uri: string = fileUri.getUriFromPath(targetPath);
      const want: Want = {
        action: 'ohos.want.action.viewData',
        uri: uri,
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION | wantConstant.Flags.FLAG_AUTH_WRITE_URI_PERMISSION
      };
      await this.getAbilityContext().startAbility(want);
    } catch {
      this.showToast('当前设备暂无默认应用打开此格式，请点「另存」保存至文件管理查看');
    }
  }

  private async saveReceivedFileViaPicker(item: ReceivedFileItem): Promise<void> {
    let srcPath: string = '';
    try {
      if (item.publicPath && fileIo.accessSync(item.publicPath)) {
        srcPath = item.publicPath;
      } else if (item.localPath && fileIo.accessSync(item.localPath)) {
        srcPath = item.localPath;
      }
    } catch {}
    if (!srcPath) {
      this.showToast('源文件不存在');
      return;
    }
    try {
      const docPicker = new picker.DocumentViewPicker(this.getAbilityContext());
      const saveOpts = new picker.DocumentSaveOptions();
      saveOpts.newFileNames = [item.name.replace(/[\\/:*?"<>|]/g, '_')];
      const uris: string[] = await docPicker.save(saveOpts);
      if (!uris || uris.length === 0) {
        return;
      }
      const ok: boolean = this.copyLocalToTargetUri(srcPath, uris[0]);
      if (ok) {
        let exportedPath: string = '';
        try {
          exportedPath = new fileUri.FileUri(uris[0]).path;
        } catch {}
        const updated: ReceivedFileItem[] = this.receivedFiles.map((it: ReceivedFileItem) => {
          if (it.id === item.id) {
            const next: ReceivedFileItem = {
              id: it.id,
              name: it.name,
              size: it.size,
              localPath: it.localPath,
              publicPath: exportedPath || it.publicPath,
              locationLabel: '已另存到您选择的文件管理目录',
              source: it.source,
              savedAt: it.savedAt
            };
            return next;
          }
          return it;
        });
        this.receivedFiles = updated;
        await this.client?.saveReceivedFiles(this.getAbilityContext(), this.receivedFiles);
        this.showToast(`已保存「${item.name}」到文件管理`);
      } else {
        this.showToast('写入文件管理失败，请重试');
      }
    } catch {
      this.showToast('已取消另存');
    }
  }

  private async deleteReceivedFile(item: ReceivedFileItem): Promise<void> {
    try {
      if (item.localPath && fileIo.accessSync(item.localPath)) {
        fileIo.unlinkSync(item.localPath);
      }
    } catch {}
    this.receivedFiles = this.receivedFiles.filter((it: ReceivedFileItem) => it.id !== item.id);
    await this.client?.saveReceivedFiles(this.getAbilityContext(), this.receivedFiles);
    this.showToast(`已从列表移除：${item.name}`);
  }

  private async startNetworkServices(): Promise<void> {
    if (this.servicesStarted) {
      return;
    }
    this.servicesStarted = true;
    this.localWifiIp = this.discovery?.getLocalIp() || '';
    this.discovery?.start();
    this.localReceiver?.start(45889).then((ok: boolean) => {
      this.localReceiverOn = ok;
    });
    await this.initStableIdentityAndStart();
  }

  private async acceptPrivacyAndStart(): Promise<void> {
    await this.client?.setPrivacyAccepted(this.getAbilityContext(), true);
    this.privacyAccepted = true;
    this.showPrivacyDetail = false;
    await this.startNetworkServices();
  }

  private exitApp(): void {
    try {
      this.getAbilityContext().terminateSelf();
    } catch {}
  }

  private async initStableIdentityAndStart(): Promise<void> {
    try {
      const stableId = await this.client?.getOrCreateDeviceId(this.getAbilityContext());
      if (stableId && stableId.length > 0) {
        this.deviceId = stableId;
        this.discovery?.setDeviceId(stableId);
        this.localReceiver?.setDeviceId(stableId);
      }
    } catch {}
    await this.tryAutoReconnect();
    await this.runActiveLanScan(true);
  }

  aboutToDisappear(): void {
    this.discovery?.stop();
    this.localReceiver?.stop();
    this.client?.disconnect();
  }

  private getAbilityContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private showToast(message: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message: message, duration: 2200 });
    } catch {}
  }

  private async runActiveLanScan(silent: boolean = false): Promise<void> {
    if (this.scanningLan) {
      return;
    }
    this.scanningLan = true;
    this.localWifiIp = this.discovery?.getLocalIp() || '';
    if (!silent) {
      this.showToast(this.localWifiIp ? `正在深度扫描 ${this.localWifiIp} 同网段…` : '正在全网段深度扫描局域网…');
    }
    try {
      const found = await this.discovery?.activeScan(this.manualIp);
      if (!silent) {
        if (found && found.length > 0) {
          this.showToast(`扫描完成，发现 ${found.length} 台设备`);
        } else {
          this.showToast('未搜到设备：请右键电脑托盘点「放行 Windows 防火墙端口」');
        }
      }
    } finally {
      this.scanningLan = false;
    }
  }

  private async tryAutoReconnect(): Promise<void> {
    try {
      const ctx = this.getAbilityContext();
      const saved = await this.client?.loadSavedHost(ctx);
      if (saved && saved.ip && saved.token) {
        this.manualIp = saved.ip;
        this.manualPort = String(saved.port);
        const res = await this.client?.pairAndConnect(saved.ip, saved.port, '', saved.token, ctx);
        if (res && res.ok) {
          this.showToast(`已自动重连至 ${saved.serverName || saved.ip}`);
        }
      }
    } catch {}
  }

  private async startQrScan(): Promise<void> {
    try {
      const options: scanBarcode.ScanOptions = {
        scanTypes: [scanCore.ScanType.QR_CODE],
        enableMultiMode: false,
        enableAlbum: true
      };
      const result = await scanBarcode.startScanForResult(this.getAbilityContext(), options);
      const parsed = parseLanDropQrUrl(result.originalValue || '');
      if (!parsed) {
        this.showToast('未识别到有效的瞬羽配对二维码');
        return;
      }
      this.manualIp = parsed.ip;
      this.manualPort = String(parsed.port);
      this.manualPin = parsed.pin;
      await this.connectToHost(parsed.ip, parsed.port, parsed.pin);
    } catch {
      this.showToast('已取消扫码或设备不支持 ScanKit');
    }
  }

  private async connectToHost(ip: string, port: number, pin: string): Promise<void> {
    if (!ip.trim()) {
      this.showToast('请输入 Windows 电脑的局域网 IP');
      return;
    }
    const res = await this.client?.pairAndConnect(ip, port, pin, '', this.getAbilityContext());
    if (res && res.ok) {
      this.showToast(`已连接到 ${res.server?.deviceName || ip}（下次自动免密重连）`);
    } else {
      this.showToast(res?.message || '连接失败');
    }
  }

  private async pickAndSendFiles(): Promise<void> {
    if (!this.connected) {
      this.showToast('请先连接 Windows 电脑');
      return;
    }
    try {
      const docPicker = new picker.DocumentViewPicker(this.getAbilityContext());
      const selectOpts = new picker.DocumentSelectOptions();
      selectOpts.maxSelectNumber = 20;
      const uris: string[] = await docPicker.select(selectOpts);
      if (uris.length === 0) {
        return;
      }
      const result = await this.client?.sendFilesFromUris(uris);
      if (result === 'OK') {
        this.showToast(`成功发送 ${uris.length} 个文件`);
      } else if (result) {
        this.showToast(result);
      }
    } catch {
      this.showToast('选择文件失败');
    }
  }

  private async pickAndSendPhotos(): Promise<void> {
    if (!this.connected) {
      this.showToast('请先连接 Windows 电脑');
      return;
    }
    try {
      const photoPicker = new photoAccessHelper.PhotoViewPicker();
      const opts = new photoAccessHelper.PhotoSelectOptions();
      opts.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_VIDEO_TYPE;
      opts.maxSelectNumber = 20;
      const res = await photoPicker.select(opts);
      const uris: string[] = res.photoUris || [];
      if (uris.length === 0) {
        return;
      }
      // Route multi-select or videos cleanly through chunked streaming!
      const hasVideo: boolean = uris.some((u: string) => /\.(mp4|mov|mkv|webm|m4v|3gp)$/i.test(u));
      if (hasVideo || uris.length > 1) {
        const result = await this.client?.sendFilesFromUris(uris);
        this.showToast(result === 'OK' ? `已高速发送 ${uris.length} 个相册媒体文件` : (result || '发送失败'));
      } else {
        const ok = await this.client?.sendImageFromUri(uris[0]);
        this.showToast(ok ? '已发送相册媒体到电脑' : '发送失败');
      }
    } catch {
      this.showToast('选择相册媒体失败');
    }
  }

  private async sendPendingSystemShare(): Promise<void> {
    if (!this.connected) {
      this.showToast('请先连接到 Windows 电脑后再发送分享内容');
      this.currentTab = 0;
      return;
    }
    if (this.pendingShareText.length > 0) {
      const txt: string = this.pendingShareText;
      this.pendingShareText = '';
      const ok = await this.client?.sendText(txt);
      this.showToast(ok ? '已发送系统分享文字' : '发送失败');
    }
    if (this.pendingShareUri.length > 0) {
      const uri: string = this.pendingShareUri;
      this.pendingShareUri = '';
      const result = await this.client?.sendFilesFromUris([uri]);
      this.showToast(result === 'OK' ? '已发送系统分享文件' : (result || '发送失败'));
    }
  }

  private async handlePickupLookup(): Promise<void> {
    const targetIp: string = this.manualIp.trim() || (this.peers.length > 0 ? this.peers[0].ip : '');
    const targetPort: number = parseInt(this.manualPort, 10) || 45889;
    if (!targetIp) {
      this.showToast('请先等待自动发现电脑，或填写电脑 IP');
      return;
    }
    const cleanCode: string = this.pickupCodeInput.trim();
    if (!cleanCode) {
      this.showToast('请输入 4 位取件码');
      return;
    }
    // Always reset previous lookup state before querying a new pickup code
    this.pickupResult = null;
    this.pickupFiles = [];
    this.pickupCodeActive = '';

    const res = await this.client?.lookupPickup(targetIp, targetPort, cleanCode);
    if (res && res.ok && res.pickup) {
      this.pickupQuerySeq += 1;
      this.pickupResult = res.pickup;
      this.pickupCodeActive = res.pickup.code || cleanCode;
      this.pickupFiles = res.pickup.files.slice();
      this.manualIp = targetIp;
      this.showToast(`取件码 ${this.pickupCodeActive}：找到 ${this.pickupFiles.length} 个文件`);
    } else {
      this.pickupResult = null;
      this.pickupFiles = [];
      this.pickupCodeActive = '';
      this.showToast(res?.error || '取件码不存在或已过期');
    }
  }

  private async acceptPendingTransfer(): Promise<void> {
    const t = this.pendingIncoming;
    this.pendingIncoming = null;
    if (!t) {
      return;
    }
    const saveDir: string = `${this.getAbilityContext().filesDir}/Received`;
    const saved = await this.client?.downloadIncomingTransfer(t, saveDir);
    if (saved && saved.length > 0) {
      let exportedCount: number = 0;
      for (let i = 0; i < saved.length; i++) {
        const localPath: string = saved[i];
        const meta: FileItemInfo | undefined = t.files[i];
        const fName: string = meta ? meta.name : (localPath.split('/').pop() || 'file');
        const fSize: number = meta ? meta.size : 0;
        const rec = await this.finalizeReceivedFile(localPath, fName, fSize, `来自 ${t.senderName}`);
        if (rec.publicPath.length > 0) {
          exportedCount += 1;
        }
      }
      if (exportedCount > 0) {
        this.showToast(`已保存 ${saved.length} 个文件到「文件管理 > 下载」`);
      } else {
        this.showToast(`已接收 ${saved.length} 个文件，可在下方「已接收文件」中打开或另存`);
      }
    }
  }

  @Builder
  ReceivedFilesSection() {
    if (this.receivedFiles.length > 0) {
      Column({ space: 10 }) {
        Row() {
          Text(`📂 已接收文件 (${this.receivedFiles.length})`)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#0F172A')
          Blank()
          Text('支持直接打开或另存')
            .fontSize(11.5)
            .fontColor('#64748B')
        }
        .width('100%')

        ForEach(this.receivedFiles, (rf: ReceivedFileItem) => {
          Column({ space: 8 }) {
            Row({ space: 8 }) {
              Column({ space: 2 }) {
                Text(rf.name)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor('#0F172A')
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(`${formatBytes(rf.size)} · ${rf.source}`)
                  .fontSize(11.5)
                  .fontColor('#64748B')
                Text(`保存位置：${rf.locationLabel}`)
                  .fontSize(11)
                  .fontColor('#0A59F7')
                  .maxLines(2)
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
            }
            .width('100%')

            Row({ space: 8 }) {
              Button('立即打开')
                .height(30)
                .fontSize(12)
                .backgroundColor('#0A59F7')
                .fontColor('#FFFFFF')
                .borderRadius(10)
                .layoutWeight(1)
                .onClick(() => {
                  this.openReceivedFile(rf);
                })
              Button('另存到文件管理')
                .height(30)
                .fontSize(12)
                .backgroundColor('#EBF3FF')
                .fontColor('#0A59F7')
                .borderRadius(10)
                .layoutWeight(1)
                .onClick(() => {
                  this.saveReceivedFileViaPicker(rf);
                })
              Button('删除')
                .height(30)
                .fontSize(12)
                .backgroundColor('#FEE2E2')
                .fontColor('#EF4444')
                .borderRadius(10)
                .onClick(() => {
                  this.deleteReceivedFile(rf);
                })
            }
            .width('100%')
          }
          .width('100%')
          .padding(12)
          .backgroundColor('#F8FAFC')
          .borderRadius(12)
        }, (rf: ReceivedFileItem) => `${rf.id}-${rf.locationLabel}`)
      }
      .width('100%')
      .padding(16)
      .backgroundColor('#FFFFFF')
      .borderRadius(20)
    }
  }

  @Builder
  DiscoverTab() {
    Scroll() {
      Column({ space: 14 }) {
        Row() {
          Column({ space: 4 }) {
            Text('瞬羽 v3.0')
              .fontSize(23)
              .fontWeight(FontWeight.Bold)
              .fontColor('#0F172A')
            Text('轻若蜂鸟之羽 · 局域网极速直传')
              .fontSize(13)
              .fontColor('#64748B')
          }
          .alignItems(HorizontalAlign.Start)

          Blank()

          Button('扫码直连')
            .backgroundColor('#0A59F7')
            .fontColor('#FFFFFF')
            .borderRadius(20)
            .height(38)
            .onClick(() => {
              this.startQrScan();
            })
        }
        .width('100%')
        .padding({ top: 12, bottom: 4 })

        // Discovered Peers Card
        Column({ space: 10 }) {
          Row() {
            Column({ space: 2 }) {
              Text(`局域网自动发现 (${this.peers.length})`)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor('#475569')
              if (this.localWifiIp.length > 0) {
                Text(`本机 Wi-Fi IP：${this.localWifiIp}`)
                  .fontSize(11.5)
                  .fontColor('#94A3B8')
              }
            }
            .alignItems(HorizontalAlign.Start)

            Blank()

            if (this.scanningLan) {
              Row({ space: 6 }) {
                LoadingProgress().width(16).height(16).color('#0A59F7')
                Text('深度扫描中…').fontSize(12.5).fontColor('#0A59F7')
              }
            } else {
              Text('🔍 深度扫描')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor('#0A59F7')
                .onClick(() => {
                  this.runActiveLanScan(false);
                })
            }
          }
          .width('100%')

          if (this.peers.length === 0) {
            Column({ space: 6 }) {
              Text('正在搜寻同一局域网下的 Windows 电脑…')
                .fontSize(14)
                .fontColor('#64748B')
              Text('首次扫码配对后自动记住，下次打开直接免密秒连')
                .fontSize(12)
                .fontColor('#94A3B8')
            }
            .width('100%')
            .padding(20)
            .backgroundColor('#F8FAFC')
            .borderRadius(14)
          } else {
            ForEach(this.peers, (peer: PeerDevice) => {
              Row({ space: 12 }) {
                Column() {
                  Text(peer.platform === 'harmonyos' ? '📱' : '💻').fontSize(22)
                }
                .width(44)
                .height(44)
                .borderRadius(12)
                .backgroundColor('#EBF3FF')
                .justifyContent(FlexAlign.Center)

                Column({ space: 2 }) {
                  Text(peer.deviceName)
                    .fontSize(15)
                    .fontWeight(FontWeight.Medium)
                    .fontColor('#0F172A')
                  Text(`${peer.ip}:${peer.port}${peer.requirePin ? ' · 需 PIN 码' : ''}`)
                    .fontSize(12)
                    .fontColor('#64748B')
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)

                Button('连接')
                  .height(32)
                  .fontSize(13)
                  .backgroundColor('#0A59F7')
                  .borderRadius(16)
                  .onClick(() => {
                    if (peer.requirePin) {
                      this.selectedPeerForPin = peer;
                      this.dialogPinInput = '';
                    } else {
                      this.connectToHost(peer.ip, peer.port, '');
                    }
                  })
              }
              .width('100%')
              .padding(12)
              .backgroundColor('#F8FAFC')
              .borderRadius(14)
            }, (peer: PeerDevice) => peer.deviceId)
          }
        }
        .width('100%')
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)

        // 4-Digit LAN Pickup Code Card
        Column({ space: 10 }) {
          Text('🎫 4 位取件码免配对直下')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#475569')
            .width('100%')

          Row({ space: 8 }) {
            TextInput({ placeholder: '输入电脑端 4 位取件码', text: this.pickupCodeInput })
              .layoutWeight(1)
              .type(InputType.Number)
              .backgroundColor('#F1F3F5')
              .borderRadius(12)
              .onChange((val: string) => {
                this.pickupCodeInput = val;
              })
            Button('取件')
              .backgroundColor('#10B981')
              .borderRadius(12)
              .onClick(() => this.handlePickupLookup())
          }
          .width('100%')

          if (this.pickupFiles.length > 0) {
            Row() {
              Text(`当前取件码：${this.pickupCodeActive}（共 ${this.pickupFiles.length} 个文件）`)
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor('#10B981')
              Blank()
              Text('清空')
                .fontSize(12)
                .fontColor('#94A3B8')
                .onClick(() => {
                  this.pickupResult = null;
                  this.pickupFiles = [];
                  this.pickupCodeActive = '';
                })
            }
            .width('100%')

            ForEach(this.pickupFiles, (f: FileItemInfo) => {
              Row() {
                Column({ space: 2 }) {
                  Text(f.name)
                    .fontSize(13)
                    .fontWeight(FontWeight.Medium)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  Text(formatBytes(f.size)).fontSize(11).fontColor('#64748B')
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)

                Button('下载')
                  .height(30)
                  .fontSize(12)
                  .backgroundColor('#0A59F7')
                  .borderRadius(12)
                  .onClick(async () => {
                    const url: string = `http://${this.manualIp}:${this.manualPort}${f.downloadUrl || ''}`;
                    const saveDir: string = `${this.getAbilityContext().filesDir}/Received`;
                    const savedPath = await this.client?.downloadUrlToDisk(url, f.name, saveDir);
                    if (savedPath) {
                      const rec = await this.finalizeReceivedFile(savedPath, f.name, f.size, `取件码 ${this.pickupCodeActive}`);
                      if (rec.publicPath.length > 0) {
                        this.showToast(`已保存至「文件管理 > 下载」：${f.name}`);
                      } else {
                        this.showToast(`已下载「${f.name}」，可在下方直接打开或另存`);
                      }
                    } else {
                      this.showToast('下载失败');
                    }
                  })
              }
              .width('100%')
              .padding(10)
              .backgroundColor('#F8FAFC')
              .borderRadius(12)
            }, (f: FileItemInfo) => `pk-${this.pickupQuerySeq}-${this.pickupCodeActive}-${f.index}-${f.name}-${f.size}`)
          }
        }
        .width('100%')
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)

        // Received Files Card (immediately visible after pickup download or transfer receive!)
        this.ReceivedFilesSection()

        // Manual IP Connection Card
        Column({ space: 10 }) {
          Text('手动输入地址连接')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#475569')
            .width('100%')

          Row({ space: 8 }) {
            TextInput({ placeholder: '电脑 IP，如 192.168.1.6', text: this.manualIp })
              .layoutWeight(2)
              .backgroundColor('#F1F3F5')
              .borderRadius(12)
              .onChange((val: string) => {
                this.manualIp = val;
              })

            TextInput({ placeholder: '端口', text: this.manualPort })
              .layoutWeight(1)
              .type(InputType.Number)
              .backgroundColor('#F1F3F5')
              .borderRadius(12)
              .onChange((val: string) => {
                this.manualPort = val;
              })
          }
          .width('100%')

          Row({ space: 8 }) {
            TextInput({ placeholder: '4 位 PIN 配对码（若已开启）', text: this.manualPin })
              .layoutWeight(1)
              .type(InputType.Number)
              .backgroundColor('#F1F3F5')
              .borderRadius(12)
              .onChange((val: string) => {
                this.manualPin = val;
              })

            Button('配对连接')
              .backgroundColor('#0A59F7')
              .borderRadius(12)
              .onClick(() => {
                this.connectToHost(this.manualIp, parseInt(this.manualPort, 10) || 45889, this.manualPin);
              })
          }
          .width('100%')
        }
        .width('100%')
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)
      }
      .padding({ left: 16, right: 16, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F1F3F5')
  }

  @Builder
  TransferTab() {
    Column({ space: 12 }) {
      // Connection Banner
      Row() {
        Row({ space: 8 }) {
          Row()
            .width(9)
            .height(9)
            .borderRadius(5)
            .backgroundColor(this.connected ? '#10B981' : '#EF4444')
          Text(this.connected ? `已连接：${this.connectedServerName}` : '未连接电脑（请先发现或扫码）')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#0F172A')
        }
        Blank()
        if (this.connected) {
          Text('断开')
            .fontSize(13)
            .fontColor('#EF4444')
            .onClick(() => {
              this.client?.disconnect();
            })
        }
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 14, bottom: 10 })
      .backgroundColor('#FFFFFF')

      // System Share Banner (when invoked from HarmonyOS Share Sheet)
      if (this.pendingShareUri.length > 0 || this.pendingShareText.length > 0) {
        Row({ space: 10 }) {
          Text('📤 已接收到系统分享内容')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor('#0A59F7')
            .layoutWeight(1)
          Button('立即发给电脑')
            .height(30)
            .fontSize(12)
            .backgroundColor('#0A59F7')
            .borderRadius(14)
            .onClick(() => this.sendPendingSystemShare())
        }
        .width('92%')
        .padding(12)
        .backgroundColor('#EBF3FF')
        .borderRadius(14)
      }

      // Action Tiles + Native Zero-Permission HarmonyOS PasteButton
      Row({ space: 10 }) {
        Column({ space: 6 }) {
          Text('📁').fontSize(24)
          Text('传文件').fontSize(13).fontWeight(FontWeight.Medium)
        }
        .layoutWeight(1)
        .padding(14)
        .backgroundColor('#FFFFFF')
        .borderRadius(18)
        .onClick(() => this.pickAndSendFiles())

        Column({ space: 6 }) {
          Text('🎬').fontSize(24)
          Text('传相册/视频').fontSize(12.5).fontWeight(FontWeight.Medium)
        }
        .layoutWeight(1)
        .padding(14)
        .backgroundColor('#FFFFFF')
        .borderRadius(18)
        .onClick(() => this.pickAndSendPhotos())

        Column({ space: 6 }) {
          PasteButton({
            icon: PasteIconStyle.LINES,
            text: PasteDescription.PASTE,
            buttonType: ButtonType.Capsule
          })
            .backgroundColor('#0A59F7')
            .fontColor('#FFFFFF')
            .height(34)
            .onClick(async (_ev: ClickEvent, result: PasteButtonOnClickResult) => {
              if (result !== PasteButtonOnClickResult.SUCCESS) {
                this.showToast('粘贴授权未通过');
                return;
              }
              if (!this.connected) {
                this.showToast('请先连接电脑');
                return;
              }
              try {
                const txt = await this.client?.readFromClipboard();
                if (txt && txt.trim()) {
                  const ok = await this.client?.sendText(txt);
                  this.showToast(ok ? '已免权粘贴并发送到电脑' : '发送失败');
                } else {
                  this.showToast('剪贴板为空');
                }
              } catch {
                this.showToast('读取剪贴板失败');
              }
            })
          Text('秒发剪贴板').fontSize(12).fontColor('#64748B')
        }
        .layoutWeight(1)
        .padding(10)
        .backgroundColor('#FFFFFF')
        .borderRadius(18)
        .justifyContent(FlexAlign.Center)
      }
      .padding({ left: 14, right: 14 })

      // Quick Text Bar
      Row({ space: 8 }) {
        TextInput({ placeholder: '输入文字、链接，瞬间同步到电脑剪贴板…', text: this.textDraft })
          .layoutWeight(1)
          .backgroundColor('#FFFFFF')
          .borderRadius(14)
          .height(42)
          .onChange((v: string) => {
            this.textDraft = v;
          })

        Button('发送')
          .height(42)
          .backgroundColor('#0A59F7')
          .borderRadius(14)
          .onClick(async () => {
            if (!this.textDraft.trim()) {
              return;
            }
            const ok = await this.client?.sendText(this.textDraft);
            if (ok) {
              this.textDraft = '';
              this.showToast('文字已发送');
            } else if (this.peers.length > 0) {
              const cnt = await this.client?.broadcastTextToPeers(this.peers, this.textDraft);
              if (cnt && cnt > 0) {
                this.textDraft = '';
                this.showToast(`已群发至 ${cnt} 台局域网设备`);
              } else {
                this.showToast('请先连接或配对目标电脑');
              }
            } else {
              this.showToast('请先连接电脑');
            }
          })

        if (this.peers.length > 1) {
          Button('群发')
            .height(42)
            .backgroundColor('#10B981')
            .borderRadius(14)
            .onClick(async () => {
              if (!this.textDraft.trim()) {
                return;
              }
              const cnt = await this.client?.broadcastTextToPeers(this.peers, this.textDraft);
              if (cnt && cnt > 0) {
                this.textDraft = '';
                this.showToast(`已并发群发至 ${cnt} 台设备`);
              } else {
                this.showToast('目标设备需要 PIN 配对后才能接收');
              }
            })
        }
      }
      .padding({ left: 14, right: 14 })

      // Progress Card
      if (this.progress.active) {
        Column({ space: 6 }) {
          Row() {
            Text(this.progress.title).fontSize(13).fontWeight(FontWeight.Bold)
            Blank()
            Text(`${this.progress.percent}% · ${formatBytes(this.progress.speedBps)}/s`)
              .fontSize(12)
              .fontColor('#0A59F7')
          }.width('100%')
          Text(`${this.progress.subtitle} (${formatBytes(this.progress.loaded)} / ${formatBytes(this.progress.total)})`)
            .fontSize(12)
            .fontColor('#64748B')
            .width('100%')
          Progress({ value: this.progress.percent, total: 100, type: ProgressType.Linear })
            .color('#0A59F7')
            .width('100%')
        }
        .padding(14)
        .margin({ left: 14, right: 14 })
        .backgroundColor('#FFFFFF')
        .borderRadius(16)
      }

      // Received Files quick access card in Transfer Tab too
      if (this.receivedFiles.length > 0) {
        Row({ space: 8 }) {
          Column({ space: 2 }) {
            Text(`📂 已接收 ${this.receivedFiles.length} 个文件（最新：${this.receivedFiles[0].name}）`)
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor('#0F172A')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(this.receivedFiles[0].locationLabel)
              .fontSize(11)
              .fontColor('#0A59F7')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Button('打开')
            .height(28)
            .fontSize(12)
            .backgroundColor('#0A59F7')
            .borderRadius(10)
            .onClick(() => {
              this.openReceivedFile(this.receivedFiles[0]);
            })
          Button('另存')
            .height(28)
            .fontSize(12)
            .backgroundColor('#EBF3FF')
            .fontColor('#0A59F7')
            .borderRadius(10)
            .onClick(() => {
              this.saveReceivedFileViaPicker(this.receivedFiles[0]);
            })
        }
        .width('93%')
        .padding(12)
        .backgroundColor('#FFFFFF')
        .borderRadius(14)
      }

      // Feed List
      List({ space: 10 }) {
        ForEach(this.messages, (msg: ChatMessage) => {
          ListItem() {
            Column({ space: 8 }) {
              Row() {
                Text(`${msg.platform === 'windows' ? '💻' : '📱'} ${msg.senderName}`)
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .fontColor('#475569')
                Blank()
                Text(msg.type === 'text' ? '文字' : msg.type === 'image' ? '图片' : '文件')
                  .fontSize(11)
                  .fontColor('#0A59F7')
              }.width('100%')

              if (msg.type === 'text' && msg.content) {
                Text(msg.content)
                  .fontSize(14)
                  .fontColor('#0F172A')
                  .width('100%')
                  .padding(10)
                  .backgroundColor('#F8FAFC')
                  .borderRadius(10)

                Row() {
                  Button('一键复制')
                    .height(28)
                    .fontSize(12)
                    .backgroundColor('#EBF3FF')
                    .fontColor('#0A59F7')
                    .borderRadius(10)
                    .onClick(async () => {
                      await this.client?.copyToClipboard(msg.content || '');
                      this.showToast('已复制到鸿蒙剪贴板');
                    })
                }.width('100%')
              } else if (msg.type === 'image' && msg.url) {
                Image(this.client?.getAuthMediaUrl(msg.url) || '')
                  .width('100%')
                  .height(180)
                  .objectFit(ImageFit.Cover)
                  .borderRadius(12)
                Text(`${msg.fileName || '图片'} · ${formatBytes(msg.size || 0)}`)
                  .fontSize(12)
                  .fontColor('#64748B')
                  .width('100%')
              } else if (msg.type === 'file' && msg.files) {
                ForEach(msg.files, (f: FileItemInfo) => {
                  Row({ space: 8 }) {
                    Column({ space: 2 }) {
                      Text(f.relativePath && f.relativePath.includes('/') ? f.relativePath : f.name)
                        .fontSize(13)
                        .fontWeight(FontWeight.Medium)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                      Text(formatBytes(f.size))
                        .fontSize(11)
                        .fontColor('#64748B')
                    }
                    .alignItems(HorizontalAlign.Start)
                    .layoutWeight(1)

                    if (f.previewKind === 'video' && f.url) {
                      Button('▶️ 播放')
                        .height(28)
                        .fontSize(12)
                        .backgroundColor('#EBF3FF')
                        .fontColor('#0A59F7')
                        .borderRadius(10)
                        .onClick(() => {
                          this.streamingVideoUrl = this.client?.getAuthMediaUrl(f.url || '') || '';
                        })
                    }
                  }
                  .width('100%')
                  .padding(10)
                  .backgroundColor('#F8FAFC')
                  .borderRadius(10)
                }, (f: FileItemInfo) => `${msg.id}-${f.index}`)
              }
            }
            .width('100%')
            .padding(14)
            .backgroundColor('#FFFFFF')
            .borderRadius(16)
          }
        }, (msg: ChatMessage) => msg.id)
      }
      .layoutWeight(1)
      .padding({ left: 14, right: 14, bottom: 14 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F1F3F5')
  }

  @Builder
  SettingsTab() {
    Scroll() {
      Column({ space: 14 }) {
        Text('设置')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .width('100%')
          .padding({ top: 12 })

        Column({ space: 10 }) {
          Text('本机显示名称').fontSize(13).fontColor('#64748B').width('100%')
          TextInput({ text: this.deviceName })
            .backgroundColor('#F1F3F5')
            .borderRadius(12)
            .onChange((val: string) => {
              this.deviceName = val;
            })
          Button('保存名称')
            .backgroundColor('#0A59F7')
            .borderRadius(12)
            .width('100%')
            .onClick(() => {
              this.discovery?.setDeviceName(this.deviceName);
              this.localReceiver?.setDeviceName(this.deviceName);
              this.client?.setDeviceName(this.deviceName);
              this.showToast('已更新设备名称');
            })
        }
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)

        // HarmonyOS Peer Receive Toggle + Forget Host
        Column({ space: 12 }) {
          Row() {
            Column({ space: 2 }) {
              Text('开启本机局域网接收模式').fontSize(14).fontWeight(FontWeight.Medium)
              Text('监听 TCP 45889，支持其他设备发现并直发文字到本机').fontSize(12).fontColor('#64748B')
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)

            Toggle({ type: ToggleType.Switch, isOn: this.localReceiverOn })
              .onChange(async (isOn: boolean) => {
                if (isOn) {
                  const ok = await this.localReceiver?.start(45889);
                  this.localReceiverOn = Boolean(ok);
                  this.showToast(ok ? '已开启本机局域网接收服务' : '开启失败（端口可能被占用）');
                } else {
                  this.localReceiver?.stop();
                  this.localReceiverOn = false;
                  this.showToast('已关闭本机接收服务');
                }
              })
          }.width('100%')

          Button('清除已记住的电脑配对令牌')
            .backgroundColor('#FEE2E2')
            .fontColor('#EF4444')
            .borderRadius(12)
            .width('100%')
            .onClick(async () => {
              await this.client?.clearSavedHost(this.getAbilityContext());
              this.client?.disconnect();
              this.showToast('已清除配对缓存，下次需重新扫码或输 PIN');
            })
        }
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)

        Column({ space: 8 }) {
          Text('瞬羽 v3.0.1').fontSize(14).fontWeight(FontWeight.Medium).width('100%')
          Text('• 轻若蜂鸟之羽，纯局域网单 TCP 流满速互传，零云端中转、零广告').fontSize(12.5).fontColor('#64748B').width('100%')
          Text('• 自动记住配对设备，接入系统分享菜单与免权限剪贴板').fontSize(12.5).fontColor('#64748B').width('100%')
          Text('• 4 位取件码 · 局域网流式视频播放 · 文件直存文件管理').fontSize(12.5).fontColor('#64748B').width('100%')
          Button('查看《瞬羽 完整隐私政策》')
            .backgroundColor('#EBF3FF')
            .fontColor('#0A59F7')
            .borderRadius(12)
            .width('100%')
            .margin({ top: 4 })
            .onClick(() => {
              this.showFullPrivacyPolicy = true;
            })
        }
        .padding(16)
        .backgroundColor('#FFFFFF')
        .borderRadius(20)
      }
      .width('100%')
      .constraintSize({ maxWidth: 720 })
      .padding({ left: 16, right: 16, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .align(Alignment.Top)
    .backgroundColor('#F1F3F5')
  }

  build() {
    Stack() {
      Tabs({ barPosition: BarPosition.End, index: this.currentTab }) {
        TabContent() {
          this.DiscoverTab()
        }.tabBar('📡 发现')

        TabContent() {
          this.TransferTab()
        }.tabBar('⚡ 传输')

        TabContent() {
          this.SettingsTab()
        }.tabBar('⚙️ 设置')
      }
      .onChange((idx: number) => {
        this.currentTab = idx;
      })
      .width('100%')
      .height('100%')

      // PIN Prompt Overlay
      if (this.selectedPeerForPin !== null) {
        Column() {
          Column({ space: 12 }) {
            Text(`连接到 ${this.selectedPeerForPin.deviceName}`)
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
            Text('请输入电脑端显示的 4 位 PIN 配对码')
              .fontSize(13)
              .fontColor('#64748B')
            TextInput({ placeholder: '4 位数字 PIN', text: this.dialogPinInput })
              .type(InputType.Number)
              .backgroundColor('#F1F3F5')
              .borderRadius(12)
              .onChange((v: string) => {
                this.dialogPinInput = v;
              })
            Row({ space: 10 }) {
              Button('取消')
                .layoutWeight(1)
                .backgroundColor('#E2E8F0')
                .fontColor('#334155')
                .onClick(() => {
                  this.selectedPeerForPin = null;
                })
              Button('连接')
                .layoutWeight(1)
                .backgroundColor('#0A59F7')
                .onClick(() => {
                  const target = this.selectedPeerForPin;
                  this.selectedPeerForPin = null;
                  if (target) {
                    this.connectToHost(target.ip, target.port, this.dialogPinInput);
                  }
                })
            }.width('100%')
          }
          .width('86%')
          .constraintSize({ maxWidth: 460 })
          .padding(20)
          .backgroundColor('#FFFFFF')
          .borderRadius(20)
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(15, 23, 42, 0.45)')
        .justifyContent(FlexAlign.Center)
      }

      // Incoming File Confirmation Overlay
      if (this.pendingIncoming !== null) {
        Column() {
          Column({ space: 12 }) {
            Text('📥 收到电脑发来的文件')
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
            Text(`${this.pendingIncoming.senderName} 请求发送 ${this.pendingIncoming.files.length} 个文件（共 ${formatBytes(this.pendingIncoming.totalSize)}）`)
              .fontSize(13)
              .fontColor('#475569')
            Row({ space: 10 }) {
              Button('拒绝')
                .layoutWeight(1)
                .backgroundColor('#FEE2E2')
                .fontColor('#EF4444')
                .onClick(() => {
                  if (this.pendingIncoming) {
                    this.client?.rejectIncomingTransfer(this.pendingIncoming.transferId);
                  }
                  this.pendingIncoming = null;
                })
              Button('接收并保存')
                .layoutWeight(1)
                .backgroundColor('#0A59F7')
                .onClick(() => {
                  this.acceptPendingTransfer();
                })
            }.width('100%')
          }
          .width('86%')
          .constraintSize({ maxWidth: 460 })
          .padding(20)
          .backgroundColor('#FFFFFF')
          .borderRadius(20)
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(15, 23, 42, 0.45)')
        .justifyContent(FlexAlign.Center)
      }

      // Zero-Download Streaming Video Player Overlay
      if (this.streamingVideoUrl.length > 0) {
        Column({ space: 14 }) {
          Video({ src: this.streamingVideoUrl })
            .width('94%')
            .constraintSize({ maxWidth: 680 })
            .height(260)
            .autoPlay(true)
            .controls(true)
            .borderRadius(14)
          Button('关闭播放')
            .backgroundColor('#FFFFFF')
            .fontColor('#0F172A')
            .borderRadius(18)
            .onClick(() => {
              this.streamingVideoUrl = '';
            })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(0, 0, 0, 0.85)')
        .justifyContent(FlexAlign.Center)
      }

      // File Saved Confirmation Overlay (Immediately shows visible path + Open / Save As)
      if (this.lastSavedNotice !== null) {
        Column() {
          Column({ space: 12 }) {
            Text('✅ 文件已接收并保存')
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
              .fontColor('#0F172A')
              .width('100%')
            Text(`${this.lastSavedNotice.name}（${formatBytes(this.lastSavedNotice.size)}）`)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor('#334155')
              .width('100%')
            Text(`保存位置：${this.lastSavedNotice.locationLabel}`)
              .fontSize(12.5)
              .fontColor('#0A59F7')
              .width('100%')
              .padding(10)
              .backgroundColor('#EBF3FF')
              .borderRadius(10)
            Row({ space: 8 }) {
              Button('立即打开')
                .layoutWeight(1)
                .backgroundColor('#0A59F7')
                .fontColor('#FFFFFF')
                .borderRadius(12)
                .onClick(() => {
                  const target = this.lastSavedNotice;
                  this.lastSavedNotice = null;
                  if (target) {
                    this.openReceivedFile(target);
                  }
                })
              Button('另存到文件管理')
                .layoutWeight(1)
                .backgroundColor('#EBF3FF')
                .fontColor('#0A59F7')
                .borderRadius(12)
                .onClick(() => {
                  const target = this.lastSavedNotice;
                  this.lastSavedNotice = null;
                  if (target) {
                    this.saveReceivedFileViaPicker(target);
                  }
                })
            }.width('100%')
            Button('知道了')
              .width('100%')
              .backgroundColor('#F1F5F9')
              .fontColor('#475569')
              .borderRadius(12)
              .onClick(() => {
                this.lastSavedNotice = null;
              })
          }
          .width('86%')
          .constraintSize({ maxWidth: 460 })
          .padding(20)
          .backgroundColor('#FFFFFF')
          .borderRadius(20)
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(15, 23, 42, 0.45)')
        .justifyContent(FlexAlign.Center)
      }

      // First-Launch Privacy Consent Overlay (AppGallery Compliance)
      if ((this.privacyChecked && !this.privacyAccepted) || this.showPrivacyDetail) {
        Column() {
          Column({ space: 12 }) {
            Text(this.privacyAccepted ? '瞬羽 隐私政策摘要' : '欢迎使用 瞬羽')
              .fontSize(18)
              .fontWeight(FontWeight.Bold)
              .fontColor('#0F172A')
              .width('100%')

            Scroll() {
              Column({ space: 8 }) {
                Text('我们高度重视您的隐私安全。在您开始使用前，请仔细阅读以下隐私声明：')
                  .fontSize(13)
                  .fontColor('#334155')
                  .width('100%')
                Text('1. 纯局域网传输，零云端采集：您选择发送的文件、图片、视频和文字仅通过当前局域网（Wi-Fi）直接发送给您配对授权的目标设备，绝不上传至任何远程服务器。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
                Text('2. 权限使用说明：本应用仅使用基础网络与 Wi-Fi 网段信息权限（INTERNET / GET_NETWORK_INFO / GET_WIFI_INFO）用于发现并连接局域网设备；不申请敏感后台权限，不接入第三方广告或统计 SDK。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
                Text('3. 按次授权安全组件：相册/文件选择、文件保存、扫码与剪贴板粘贴均使用系统安全控件按次授权完成，不会在后台静默访问您的照片或剪贴板。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')

                Text('👉 点击阅读《瞬羽 完整隐私政策》（应用内全文）')
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor('#0A59F7')
                  .decoration({ type: TextDecorationType.Underline, color: '#0A59F7' })
                  .width('100%')
                  .padding({ top: 4, bottom: 4 })
                  .onClick(() => {
                    this.showFullPrivacyPolicy = true;
                  })

                Text(`🌐 在线隐私政策：${PRIVACY_POLICY_URL}`)
                  .fontSize(12)
                  .fontColor('#0A59F7')
                  .decoration({ type: TextDecorationType.Underline, color: '#0A59F7' })
                  .width('100%')
                  .padding({ top: 2, bottom: 4 })
                  .onClick(() => {
                    this.openPrivacyPolicyInBrowser();
                  })
              }
            }
            .constraintSize({ maxHeight: 300 })

            if (!this.privacyAccepted) {
              Row({ space: 10 }) {
                Button('不同意并退出')
                  .layoutWeight(1)
                  .backgroundColor('#E2E8F0')
                  .fontColor('#334155')
                  .borderRadius(12)
                  .onClick(() => {
                    this.exitApp();
                  })
                Button('同意并继续')
                  .layoutWeight(1)
                  .backgroundColor('#0A59F7')
                  .fontColor('#FFFFFF')
                  .borderRadius(12)
                  .onClick(() => {
                    this.acceptPrivacyAndStart();
                  })
              }.width('100%')
            } else {
              Button('我知道了')
                .width('100%')
                .backgroundColor('#0A59F7')
                .fontColor('#FFFFFF')
                .borderRadius(12)
                .onClick(() => {
                  this.showPrivacyDetail = false;
                })
            }
          }
          .width('88%')
          .constraintSize({ maxWidth: 480 })
          .padding(20)
          .backgroundColor('#FFFFFF')
          .borderRadius(20)
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(15, 23, 42, 0.55)')
        .justifyContent(FlexAlign.Center)
      }

      // Full Native In-App Privacy Policy Modal (Always opens reliably offline & online!)
      if (this.showFullPrivacyPolicy) {
        Column() {
          Column({ space: 12 }) {
            Row() {
              Text('《瞬羽 完整隐私政策》')
                .fontSize(18)
                .fontWeight(FontWeight.Bold)
                .fontColor('#0F172A')
              Blank()
              Text('关闭')
                .fontSize(14)
                .fontColor('#0A59F7')
                .onClick(() => {
                  this.showFullPrivacyPolicy = false;
                })
            }
            .width('100%')

            Scroll() {
              Column({ space: 10 }) {
                Text('应用名称：瞬羽 ｜ 更新日期：2026年11月30日 ｜ 开发者：个人开发者（rong2005）')
                  .fontSize(12)
                  .fontColor('#64748B')
                  .width('100%')
                Text('感谢您使用“瞬羽”（以下简称“本应用”）。本应用是一款纯粹的本地局域网点对点（P2P）极速轻巧传输工具，不包含任何远程云端服务器、不接入第三方广告或统计 SDK、不收集或上传您的任何个人身份信息。')
                  .fontSize(13)
                  .fontColor('#334155')
                  .width('100%')
                Text('一、我们如何处理您的信息')
                  .fontSize(14)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#0A59F7')
                  .width('100%')
                Text('1. 文件、照片、视频与文本：仅在您主动选择并发送后，通过当前本地局域网（Wi-Fi）直接传输至您扫码或 PIN 码配对授权的目标设备，绝不经过第三方服务器。\n2. 本地存储记录：仅在您设备本地保存自定义显示名称、随机设备标识、您主动连接过的局域网主机令牌以及已接收文件记录。您可随时在“设置”中一键清除缓存，或卸载应用彻底删除。\n3. 剪贴板：仅在您主动点击系统安全控件（PasteButton 粘贴按钮）或点击“一键复制”时读取/写入，绝不在后台静默读取。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
                Text('二、权限使用说明')
                  .fontSize(14)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#0A59F7')
                  .width('100%')
                Text('• INTERNET：用于建立局域网本地连接以互传文件、图片、视频与文字。\n• GET_NETWORK_INFO / GET_WIFI_INFO：仅用于识别当前 Wi-Fi 局域网网段以便发现局域网内其他瞬羽设备，不收集或上传 Wi-Fi 名称、MAC 地址或位置信息。\n• 系统安全组件：相册选择、文件选择、文件保存、扫码及剪贴板均调用 HarmonyOS 系统安全组件按次授权完成，无需敏感常驻权限。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
                Text('三、数据共享与第三方 SDK')
                  .fontSize(14)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#0A59F7')
                  .width('100%')
                Text('本应用不集成任何第三方统计、推送、广告或商业 SDK，不向任何第三方共享、转让或公开披露您的个人数据。')
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
                Text('四、未成年人保护与联系我们')
                  .fontSize(14)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#0A59F7')
                  .width('100%')
                Text(`本应用不提供账号注册与联网社交服务，不收集未成年人信息。如有任何疑问，请访问在线页面：${PRIVACY_POLICY_URL}`)
                  .fontSize(12.5)
                  .fontColor('#475569')
                  .width('100%')
              }
            }
            .constraintSize({ maxHeight: 380 })

            Row({ space: 10 }) {
              Button('浏览器打开在线版')
                .layoutWeight(1)
                .backgroundColor('#EBF3FF')
                .fontColor('#0A59F7')
                .borderRadius(12)
                .onClick(() => {
                  this.openPrivacyPolicyInBrowser();
                })
              Button('返回')
                .layoutWeight(1)
                .backgroundColor('#0A59F7')
                .fontColor('#FFFFFF')
                .borderRadius(12)
                .onClick(() => {
                  this.showFullPrivacyPolicy = false;
                })
            }.width('100%')
          }
          .width('90%')
          .constraintSize({ maxWidth: 520 })
          .padding(20)
          .backgroundColor('#FFFFFF')
          .borderRadius(20)
        }
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(15, 23, 42, 0.65)')
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
  }
}
