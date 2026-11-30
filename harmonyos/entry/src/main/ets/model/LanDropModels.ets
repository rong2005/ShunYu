export interface PeerDevice {
  deviceId: string;
  deviceName: string;
  platform: string;
  ip: string;
  port: number;
  requirePin: boolean;
  requireConfirm: boolean;
  lastSeen: number;
}

export interface SavedHostProfile {
  ip: string;
  port: number;
  token: string;
  serverName: string;
}

export interface FileItemInfo {
  index: number;
  name: string;
  relativePath?: string;
  size: number;
  mime: string;
  isImage?: boolean;
  previewKind?: string;
  mediaId?: string;
  url?: string;
  downloadUrl?: string;
}

export interface ChatMessage {
  id: string;
  type: 'text' | 'image' | 'file';
  direction: 'inbound' | 'outbound';
  senderId: string;
  senderName: string;
  platform: string;
  ts: number;
  content?: string;
  mediaId?: string;
  fileName?: string;
  size?: number;
  url?: string;
  files?: FileItemInfo[];
}

export interface TransferInfo {
  transferId: string;
  direction: string;
  status: string;
  senderId: string;
  senderName: string;
  platform: string;
  totalSize: number;
  transferredBytes: number;
  percent: number;
  speedBps: number;
  files: FileItemInfo[];
  error?: string;
}

export interface PickupInfo {
  code: string;
  createdAt: number;
  totalSize: number;
  files: FileItemInfo[];
}

export interface PickupResponse {
  ok: boolean;
  pickup?: PickupInfo;
  error?: string;
}

export interface OffsetResponse {
  offset: number;
}

export interface DiscoveryPacket {
  type: string;
  version: number;
  deviceId: string;
  deviceName: string;
  platform: string;
  ip: string;
  port: number;
  requirePin: boolean;
  requireConfirm: boolean;
  capabilities: string[];
  ts: number;
}

export interface PairServerInfo {
  deviceId: string;
  deviceName: string;
  platform: string;
  requireConfirm: boolean;
}

export interface PairResponse {
  ok: boolean;
  reconnected?: boolean;
  token?: string;
  deviceId?: string;
  message?: string;
  error?: string;
  server?: PairServerInfo;
}

export interface TransferRequestFileMeta {
  name: string;
  size: number;
  mime: string;
  relativePath?: string;
}

export interface TransferRequestResponse {
  transferId: string;
  status: string;
  uploadToken: string;
  error?: string;
}

export interface TransferProgressState {
  active: boolean;
  title: string;
  subtitle: string;
  loaded: number;
  total: number;
  speedBps: number;
  percent: number;
}

export interface ParsedQrTarget {
  ip: string;
  port: number;
  pin: string;
}

export interface ReceivedFileItem {
  id: string;
  name: string;
  size: number;
  localPath: string;
  publicPath: string;
  locationLabel: string;
  source: string;
  savedAt: number;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) {
    return '0 B';
  }
  const units: string[] = ['B', 'KB', 'MB', 'GB'];
  let idx: number = Math.floor(Math.log(bytes) / Math.log(1024));
  if (idx >= units.length) {
    idx = units.length - 1;
  }
  const value: number = bytes / Math.pow(1024, idx);
  return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function parseLanDropQrUrl(raw: string): ParsedQrTarget | null {
  const trimmed: string = raw.trim();
  const match = trimmed.match(/^https?:\/\/([0-9.]+):(\d+)(\/[^?]*)?(\?.*)?$/i);
  if (!match) {
    return null;
  }
  const ip: string = match[1];
  const port: number = parseInt(match[2], 10) || 45889;
  let pin: string = '';
  const query: string = match[4] || '';
  const pinMatch = query.match(/[?&]pin=([0-9]{4,6})/i);
  if (pinMatch) {
    pin = pinMatch[1];
  }
  return { ip, port, pin };
}
