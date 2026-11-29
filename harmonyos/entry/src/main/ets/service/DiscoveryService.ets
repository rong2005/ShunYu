import { http, socket } from '@kit.NetworkKit';
import { wifiManager } from '@kit.ConnectivityKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { DiscoveryPacket, PeerDevice } from '../model/LanDropModels';

const DOMAIN = 0x0001;
const TAG = 'LanDropDiscovery';
const DISCOVERY_PORT = 45888;
const HTTP_PORT = 45889;
const MULTICAST_ADDR = '224.0.0.167';
const PEER_TTL_MS = 30000;

interface RemoteInfoResp {
  deviceId?: string;
  deviceName?: string;
  platform?: string;
  ip?: string;
  port?: number;
  requirePin?: boolean;
  requireConfirm?: boolean;
}

interface AnnounceBody {
  deviceId: string;
  deviceName: string;
  platform: string;
  ip: string;
  port: number;
  requirePin: boolean;
  requireConfirm: boolean;
}

export class DiscoveryService {
  private udpSocket: socket.UDPSocket | null = null;
  private deviceId: string;
  private deviceName: string;
  private localIp: string = '';
  private subnetBroadcast: string = '';
  private peers: Map<string, PeerDevice> = new Map();
  private heartbeatTimer: number = -1;
  private cleanupTimer: number = -1;
  private scanning: boolean = false;
  private scanAborted: boolean = false;
  private onPeersChange: (peers: PeerDevice[]) => void;

  constructor(deviceId: string, deviceName: string, onPeersChange: (peers: PeerDevice[]) => void) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.onPeersChange = onPeersChange;
  }

  public getLocalIp(): string {
    this.refreshWifiNetwork();
    return this.localIp;
  }

  public setDeviceId(id: string): void {
    if (id.length > 0) {
      this.deviceId = id;
    }
  }

  public setDeviceName(name: string): void {
    this.deviceName = name;
    this.broadcastPacket('LANDROP_HELLO');
  }

  private intToIpBigEndian(num: number): string {
    const a: number = (num >>> 24) & 255;
    const b: number = (num >>> 16) & 255;
    const c: number = (num >>> 8) & 255;
    const d: number = num & 255;
    return `${a}.${b}.${c}.${d}`;
  }

  private intToIpLittleEndian(num: number): string {
    const a: number = num & 255;
    const b: number = (num >>> 8) & 255;
    const c: number = (num >>> 16) & 255;
    const d: number = (num >>> 24) & 255;
    return `${a}.${b}.${c}.${d}`;
  }

  private isPrivateLanIp(ip: string): boolean {
    return ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.');
  }

  public refreshWifiNetwork(): void {
    try {
      const info = wifiManager.getIpInfo();
      const rawIp: number = info.ipAddress;
      if (rawIp && rawIp !== 0) {
        const beIp: string = this.intToIpBigEndian(rawIp);
        const leIp: string = this.intToIpLittleEndian(rawIp);
        const picked: string = this.isPrivateLanIp(beIp) ? beIp : (this.isPrivateLanIp(leIp) ? leIp : beIp);
        this.localIp = picked;

        const parts: string[] = picked.split('.');
        if (parts.length === 4) {
          this.subnetBroadcast = `${parts[0]}.${parts[1]}.${parts[2]}.255`;
        }
      }
    } catch {
      // Previewer or Wi-Fi unavailable
    }
  }

  public async start(): Promise<void> {
    this.refreshWifiNetwork();
    if (this.udpSocket === null) {
      await this.initUdpSocket();
    }

    this.probe();
    this.broadcastPacket('LANDROP_HELLO');

    if (this.heartbeatTimer === -1) {
      this.heartbeatTimer = setInterval(() => {
        this.refreshWifiNetwork();
        this.broadcastPacket('LANDROP_HELLO');
      }, 3000);
    }

    if (this.cleanupTimer === -1) {
      this.cleanupTimer = setInterval(() => {
        this.pruneStale();
      }, 4000);
    }
  }

  private async initUdpSocket(): Promise<void> {
    try {
      const sock = socket.constructUDPSocketInstance();
      try {
        await sock.bind({ address: '0.0.0.0', port: DISCOVERY_PORT, family: 1 });
      } catch {
        // Fallback to ephemeral port so probes still work even if 45888 is busy
        await sock.bind({ address: '0.0.0.0', port: 0, family: 1 });
      }
      try {
        await sock.setExtraOptions({ broadcast: true });
      } catch {}

      sock.on('message', (value: socket.SocketMessageInfo) => {
        this.handleIncoming(value);
      });

      sock.on('error', (err) => {
        hilog.warn(DOMAIN, TAG, 'UDP socket error: %{public}s', JSON.stringify(err));
      });

      this.udpSocket = sock;
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'UDP init failed (will rely on HTTP scan): %{public}s', JSON.stringify(err));
    }
  }

  public stop(): void {
    if (this.heartbeatTimer !== -1) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = -1;
    }
    if (this.cleanupTimer !== -1) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = -1;
    }
    if (this.udpSocket !== null) {
      this.broadcastPacket('LANDROP_BYE');
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
    }
  }

  public probe(): void {
    this.refreshWifiNetwork();
    this.broadcastPacket('LANDROP_PROBE');
  }

  /**
   * 3-Layer Active Discovery:
   * 1) UDP directed subnet broadcast + multicast + 255.255.255.255
   * 2) Fast parallel HTTP /24 subnet scan on port 45889 (/api/info)
   * 3) Mutual announce (/api/discovery/announce) so Windows immediately sees this HarmonyOS device!
   */
  public abortScan(): void {
    this.scanAborted = true;
  }

  public async activeScan(hintIp: string = ''): Promise<PeerDevice[]> {
    this.refreshWifiNetwork();
    this.probe();
    this.broadcastPacket('LANDROP_HELLO');

    if (this.scanning) {
      return this.getPeerList();
    }
    this.scanning = true;
    this.scanAborted = false;

    try {
      const baseIp: string = this.localIp || hintIp.trim();
      const parts: string[] = baseIp.split('.');
      const prefixes: string[] = [];

      if (parts.length === 4 && this.isPrivateLanIp(baseIp)) {
        prefixes.push(`${parts[0]}.${parts[1]}.${parts[2]}.`);
      }

      // Also scan common sibling/upstream home router subnets (handles Double-NAT: e.g. Wi-Fi 192.168.0.x -> PC on 192.168.1.x!)
      const commonSubnets: string[] = ['192.168.1.', '192.168.0.', '192.168.3.', '192.168.31.'];
      for (const sub of commonSubnets) {
        if (!prefixes.includes(sub)) {
          // Always scan 192.168.1. and 192.168.0. as secondary upstream subnets
          if (sub === '192.168.1.' || sub === '192.168.0.' || prefixes.length === 0) {
            prefixes.push(sub);
          }
        }
      }

      // Phase 1 (Ultra-Fast <0.5s): Scan DHCP low range (.1 .. .40) across primary + upstream subnets first!
      const priorityTargets: string[] = [];
      const remainingTargets: string[] = [];

      if (hintIp.trim().length > 0 && hintIp.trim() !== this.localIp) {
        priorityTargets.push(hintIp.trim());
      }

      for (const prefix of prefixes) {
        for (let last = 1; last <= 254; last++) {
          const candidate: string = `${prefix}${last}`;
          if (candidate === this.localIp || candidate === hintIp.trim()) {
            continue;
          }
          if (last <= 40) {
            priorityTargets.push(candidate);
          } else {
            remainingTargets.push(candidate);
          }
        }
      }

      const allTargets: string[] = priorityTargets.concat(remainingTargets);
      const batchSize: number = 32;
      for (let start = 0; start < allTargets.length; start += batchSize) {
        if (this.scanAborted) {
          break;
        }
        const batch: string[] = allTargets.slice(start, start + batchSize);
        const tasks: Promise<void>[] = [];
        for (const ip of batch) {
          tasks.push(this.probeHttpHost(ip, HTTP_PORT));
        }
        await Promise.all(tasks);
      }
      return this.getPeerList();
    } finally {
      this.scanning = false;
    }
  }

  private async probeHttpHost(ip: string, port: number): Promise<void> {
    const req = http.createHttp();
    try {
      const resp = await req.request(`http://${ip}:${port}/api/info`, {
        method: http.RequestMethod.GET,
        connectTimeout: 260,
        readTimeout: 350
      });
      if (resp.responseCode === 200) {
        const info: RemoteInfoResp = JSON.parse(String(resp.result || '{}')) as RemoteInfoResp;
        if (info && info.deviceId && info.deviceId !== this.deviceId) {
          const peer: PeerDevice = {
            deviceId: info.deviceId,
            deviceName: info.deviceName || `Windows (${ip})`,
            platform: info.platform || 'windows',
            ip: ip,
            port: info.port || port,
            requirePin: Boolean(info.requirePin),
            requireConfirm: Boolean(info.requireConfirm),
            lastSeen: Date.now()
          };
          this.peers.set(peer.deviceId, peer);
          this.emitPeers();
          // Announce ourselves back so Windows immediately lists this HarmonyOS phone!
          this.announceToHost(ip, peer.port);
        }
      }
    } catch {
      // Unreachable IP, ignore quickly
    } finally {
      req.destroy();
    }
  }

  private async announceToHost(ip: string, port: number): Promise<void> {
    const req = http.createHttp();
    try {
      const body: AnnounceBody = {
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: 'harmonyos',
        ip: this.localIp,
        port: HTTP_PORT,
        requirePin: false,
        requireConfirm: true
      };
      await req.request(`http://${ip}:${port}/api/discovery/announce`, {
        method: http.RequestMethod.POST,
        header: { 'Content-Type': 'application/json' },
        extraData: JSON.stringify(body),
        connectTimeout: 1200,
        readTimeout: 1500
      });
    } catch {
      // Optional best-effort mutual announce
    } finally {
      req.destroy();
    }
  }

  private broadcastPacket(type: string, singleTarget: string = ''): void {
    if (this.udpSocket === null) {
      return;
    }
    const packet: DiscoveryPacket = {
      type: type,
      version: 1,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: 'harmonyos',
      ip: this.localIp,
      port: HTTP_PORT,
      requirePin: false,
      requireConfirm: true,
      capabilities: ['file', 'text', 'image', 'clipboard'],
      ts: Date.now()
    };
    const payload: string = JSON.stringify(packet);
    const targets: string[] = [];

    if (singleTarget.length > 0) {
      targets.push(singleTarget);
    } else {
      if (this.subnetBroadcast.length > 0) {
        targets.push(this.subnetBroadcast);
      }
      targets.push(MULTICAST_ADDR);
      targets.push('255.255.255.255');
    }

    for (const targetIp of targets) {
      try {
        this.udpSocket.send({
          address: { address: targetIp, port: DISCOVERY_PORT, family: 1 },
          data: payload
        });
      } catch {}
    }
  }

  private handleIncoming(info: socket.SocketMessageInfo): void {
    try {
      const decoder = util.TextDecoder.create('utf-8');
      const text: string = decoder.decodeToString(new Uint8Array(info.message));
      const packet: DiscoveryPacket = JSON.parse(text) as DiscoveryPacket;
      if (!packet || !packet.deviceId || packet.deviceId === this.deviceId) {
        return;
      }

      if (packet.type === 'LANDROP_PROBE') {
        this.broadcastPacket('LANDROP_HELLO', info.remoteInfo.address);
        if (packet.deviceName) {
          this.recordPeer(packet, info.remoteInfo.address);
        }
        return;
      }

      if (packet.type === 'LANDROP_BYE') {
        if (this.peers.delete(packet.deviceId)) {
          this.emitPeers();
        }
        return;
      }

      if (packet.type === 'LANDROP_HELLO') {
        this.recordPeer(packet, info.remoteInfo.address);
      }
    } catch {
      // Ignore unrelated UDP packets
    }
  }

  private recordPeer(packet: DiscoveryPacket, remoteAddr: string): void {
    const peer: PeerDevice = {
      deviceId: packet.deviceId,
      deviceName: packet.deviceName || 'Windows 电脑',
      platform: packet.platform || 'windows',
      ip: remoteAddr || packet.ip,
      port: packet.port || HTTP_PORT,
      requirePin: Boolean(packet.requirePin),
      requireConfirm: Boolean(packet.requireConfirm),
      lastSeen: Date.now()
    };
    this.peers.set(peer.deviceId, peer);
    this.emitPeers();
  }

  private pruneStale(): void {
    const now: number = Date.now();
    let changed: boolean = false;
    this.peers.forEach((peer: PeerDevice, id: string) => {
      if (now - peer.lastSeen > PEER_TTL_MS) {
        this.peers.delete(id);
        changed = true;
      }
    });
    if (changed) {
      this.emitPeers();
    }
  }

  private getPeerList(): PeerDevice[] {
    const list: PeerDevice[] = [];
    this.peers.forEach((peer: PeerDevice) => {
      list.push(peer);
    });
    return list;
  }

  private emitPeers(): void {
    this.onPeersChange(this.getPeerList());
  }
}
