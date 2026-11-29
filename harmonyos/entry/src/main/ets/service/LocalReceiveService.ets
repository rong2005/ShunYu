import { socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ChatMessage } from '../model/LanDropModels';

const DOMAIN = 0x0001;
const TAG = 'LanDropLocalServer';

interface IncomingTextBody {
  content?: string;
  senderId?: string;
  senderName?: string;
  platform?: string;
}

interface LocalInfoBody {
  ok: boolean;
  deviceId: string;
  deviceName: string;
  platform: string;
  port: number;
  requirePin: boolean;
  requireConfirm: boolean;
}

/**
 * Lightweight local HTTP/TCP receiver on HarmonyOS (port 45889):
 * - Responds to GET /api/info so Windows's HTTP subnet scanner can discover this phone too!
 * - Accepts POST /api/messages/text for direct HarmonyOS <-> HarmonyOS text push.
 */
export class LocalReceiveService {
  private server: socket.TCPSocketServer | null = null;
  private running: boolean = false;
  private deviceId: string;
  private deviceName: string;
  private onReceiveText: (msg: ChatMessage) => void;

  constructor(deviceId: string, deviceName: string, onReceiveText: (msg: ChatMessage) => void) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.onReceiveText = onReceiveText;
  }

  public setDeviceId(id: string): void {
    if (id.length > 0) {
      this.deviceId = id;
    }
  }

  public setDeviceName(name: string): void {
    this.deviceName = name;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public async start(port: number = 45889): Promise<boolean> {
    if (this.running) {
      return true;
    }
    try {
      const tcpServer = socket.constructTCPSocketServerInstance();
      await tcpServer.listen({ address: '0.0.0.0', port: port, family: 1 });
      this.server = tcpServer;
      this.running = true;

      tcpServer.on('connect', (client: socket.TCPSocketConnection) => {
        client.on('message', (info: socket.SocketMessageInfo) => {
          this.handleClientBytes(client, info.message);
        });
      });
      hilog.info(DOMAIN, TAG, 'HarmonyOS local TCP receiver started on port %{public}d', port);
      return true;
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'Local receiver start failed: %{public}s', JSON.stringify(err));
      this.running = false;
      return false;
    }
  }

  public stop(): void {
    this.running = false;
    if (this.server !== null) {
      try {
        this.server.off('connect');
      } catch {}
      this.server = null;
    }
  }

  private handleClientBytes(client: socket.TCPSocketConnection, buf: ArrayBuffer): void {
    try {
      const decoder = util.TextDecoder.create('utf-8');
      const raw: string = decoder.decodeToString(new Uint8Array(buf));
      const sepIdx: number = raw.indexOf('\r\n\r\n');
      const head: string = sepIdx >= 0 ? raw.substring(0, sepIdx) : raw;
      const bodyStr: string = sepIdx >= 0 ? raw.substring(sepIdx + 4) : '';

      if (head.startsWith('POST /api/messages/text')) {
        const body: IncomingTextBody = JSON.parse(bodyStr || '{}') as IncomingTextBody;
        if (body.content && body.content.trim().length > 0) {
          const msg: ChatMessage = {
            id: `p2p-${Date.now()}`,
            type: 'text',
            direction: 'inbound',
            senderId: body.senderId || 'peer',
            senderName: body.senderName || '局域网设备',
            platform: body.platform || 'harmonyos',
            ts: Date.now(),
            content: body.content.trim()
          };
          this.onReceiveText(msg);
        }
        const okJson: string = '{"ok":true}';
        client.send({
          data: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: ${okJson.length}\r\n\r\n${okJson}`
        });
      } else {
        const infoObj: LocalInfoBody = {
          ok: true,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: 'harmonyos',
          port: 45889,
          requirePin: false,
          requireConfirm: true
        };
        const infoJson: string = JSON.stringify(infoObj);
        const encoder = new util.TextEncoder();
        const byteLen: number = encoder.encodeInto(infoJson).length;
        client.send({
          data: `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: ${byteLen}\r\n\r\n${infoJson}`
        });
      }
    } catch {
      // Ignore malformed HTTP snippets
    } finally {
      try {
        client.close();
      } catch {}
    }
  }
}
