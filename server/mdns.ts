import dgram from 'dgram';
import os from 'os';

export const MDNS_MULTICAST_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;
export const POCKETGRID_SERVICE_TYPE = '_pocketgrid._tcp.local';

export interface MdnsDiscoveredService {
  instanceName: string;
  host: string;
  port: number;
  clusterId: string;
  fingerprint: string;
  protocol: string;
  lastSeenAt: number;
}

export interface MdnsStatus {
  mode: 'multicast-active' | 'beacon-only';
  serviceType: string;
  instanceName: string;
  localIp: string;
  port: number;
  clusterId: string;
  peers: MdnsDiscoveredService[];
}

export function getPrimaryLanIpv4(): string {
  const nets = os.networkInterfaces();
  const candidates: Array<{ name: string; address: string; score: number }> = [];

  for (const name of Object.keys(nets)) {
    const addrs = nets[name];
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual =
      /^(docker|veth|br-|virbr|tun|tap|utun|wg|tailscale|zt|vboxnet|vmnet)/.test(lower);
    const isPreferredNic = /^(en|eth|wl|wlan)/.test(lower);

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      let score = 0;
      if (addr.address.startsWith('192.168.')) score += 40;
      else if (addr.address.startsWith('10.')) score += 30;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)) score += 20;
      else if (addr.address.startsWith('169.254.')) score -= 25; // Link-local APIPA
      else if (addr.address.startsWith('100.')) score -= 10; // CGNAT / Tailscale overlay

      if (isPreferredNic) score += 25;
      if (isVirtual) score -= 50;

      candidates.push({ name, address: addr.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address ?? '127.0.0.1';
}

export function encodeDnsName(name: string): Buffer {
  const parts = name.replace(/\.$/, '').split('.').filter(Boolean);
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const label = Buffer.from(part, 'utf8');
    chunks.push(Buffer.from([label.length]), label);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

export function decodeDnsName(buf: Buffer, offset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let cursor = offset;
  let jumped = false;
  let endOffset = offset;
  let guard = 0;

  while (cursor < buf.length && guard++ < 64) {
    const len = buf[cursor];
    if (len === 0) {
      if (!jumped) endOffset = cursor + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (cursor + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[cursor + 1];
      if (!jumped) endOffset = cursor + 2;
      jumped = true;
      cursor = ptr;
      continue;
    }
    cursor++;
    if (cursor + len > buf.length) break;
    labels.push(buf.toString('utf8', cursor, cursor + len));
    cursor += len;
    if (!jumped) endOffset = cursor;
  }

  return { name: labels.join('.'), nextOffset: endOffset };
}

export function buildMdnsQueryPacket(serviceType = POCKETGRID_SERVICE_TYPE): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID 0
  header.writeUInt16BE(0, 2); // Standard Query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(serviceType);
  const qmeta = Buffer.alloc(4);
  qmeta.writeUInt16BE(12, 0); // QTYPE = PTR
  qmeta.writeUInt16BE(1, 2); // QCLASS = IN
  return Buffer.concat([header, qname, qmeta]);
}

export function isMdnsPtrQueryForService(
  packet: Buffer,
  serviceType = POCKETGRID_SERVICE_TYPE,
): boolean {
  if (packet.length < 12) return false;
  const flags = packet.readUInt16BE(2);
  if ((flags & 0x8000) !== 0) return false; // Response, not Query
  const qdCount = packet.readUInt16BE(4);
  let offset = 12;
  for (let i = 0; i < qdCount && offset < packet.length; i++) {
    const q = decodeDnsName(packet, offset);
    offset = q.nextOffset;
    if (offset + 4 > packet.length) break;
    const qtype = packet.readUInt16BE(offset);
    offset += 4;
    if (q.name === serviceType && (qtype === 12 || qtype === 255)) {
      return true;
    }
  }
  return false;
}

export function buildMdnsAnnouncementPacket(opts: {
  instanceName: string;
  hostName: string;
  ip: string;
  port: number;
  clusterId: string;
  fingerprint: string;
  ttl?: number;
}): Buffer {
  const serviceName = POCKETGRID_SERVICE_TYPE;
  const fullInstance = `${opts.instanceName}.${serviceName}`;
  const fullHost = opts.hostName.endsWith('.local') ? opts.hostName : `${opts.hostName}.local`;

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID
  header.writeUInt16BE(0x8400, 2); // Authoritative Response
  header.writeUInt16BE(0, 4); // QDCOUNT
  header.writeUInt16BE(4, 6); // ANCOUNT = 4 (PTR, SRV, TXT, A)

  const ttl = Math.max(0, Math.floor(opts.ttl ?? 120));

  // 1. PTR record: _pocketgrid._tcp.local -> <instance>._pocketgrid._tcp.local
  const ptrRdata = encodeDnsName(fullInstance);
  const ptrHeader = Buffer.alloc(10);
  ptrHeader.writeUInt16BE(12, 0); // PTR
  ptrHeader.writeUInt16BE(1, 2); // IN
  ptrHeader.writeUInt32BE(ttl, 4);
  ptrHeader.writeUInt16BE(ptrRdata.length, 8);
  const ptrRecord = Buffer.concat([encodeDnsName(serviceName), ptrHeader, ptrRdata]);

  // 2. SRV record
  const srvTarget = encodeDnsName(fullHost);
  const srvMeta = Buffer.alloc(6);
  srvMeta.writeUInt16BE(0, 0); // priority
  srvMeta.writeUInt16BE(0, 2); // weight
  srvMeta.writeUInt16BE(opts.port, 4);
  const srvRdata = Buffer.concat([srvMeta, srvTarget]);
  const srvHeader = Buffer.alloc(10);
  srvHeader.writeUInt16BE(33, 0); // SRV
  srvHeader.writeUInt16BE(0x8001, 2); // IN + cache-flush
  srvHeader.writeUInt32BE(ttl, 4);
  srvHeader.writeUInt16BE(srvRdata.length, 8);
  const srvRecord = Buffer.concat([encodeDnsName(fullInstance), srvHeader, srvRdata]);

  // 3. TXT record
  const txtEntries = [
    `cluster=${opts.clusterId}`,
    `fp=${opts.fingerprint}`,
    'proto=webrtc-ws',
  ];
  const txtRdata = Buffer.concat(
    txtEntries.map((entry) => {
      const b = Buffer.from(entry, 'utf8');
      return Buffer.concat([Buffer.from([b.length]), b]);
    }),
  );
  const txtHeader = Buffer.alloc(10);
  txtHeader.writeUInt16BE(16, 0); // TXT
  txtHeader.writeUInt16BE(0x8001, 2);
  txtHeader.writeUInt32BE(ttl, 4);
  txtHeader.writeUInt16BE(txtRdata.length, 8);
  const txtRecord = Buffer.concat([encodeDnsName(fullInstance), txtHeader, txtRdata]);

  // 4. A record
  const ipOctets = opts.ip.split('.').map((n) => Math.max(0, Math.min(255, Number(n) || 0)));
  const aRdata = Buffer.from(ipOctets.length === 4 ? ipOctets : [127, 0, 0, 1]);
  const aHeader = Buffer.alloc(10);
  aHeader.writeUInt16BE(1, 0); // A
  aHeader.writeUInt16BE(0x8001, 2);
  aHeader.writeUInt32BE(ttl, 4);
  aHeader.writeUInt16BE(4, 8);
  const aRecord = Buffer.concat([encodeDnsName(fullHost), aHeader, aRdata]);

  return Buffer.concat([header, ptrRecord, srvRecord, txtRecord, aRecord]);
}

export function parseMdnsAnnouncementPacket(packet: Buffer): Partial<MdnsDiscoveredService> | null {
  if (packet.length < 12) return null;
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);
  const arCount = packet.readUInt16BE(10);
  const totalRr = anCount + arCount;
  if (totalRr === 0) return null;

  let offset = 12;
  for (let i = 0; i < qdCount && offset < packet.length; i++) {
    const q = decodeDnsName(packet, offset);
    offset = q.nextOffset + 4;
  }

  let instanceName: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let clusterId = 'HOME-GRID';
  let fingerprint = '';
  let protocol = 'webrtc-ws';
  let matchesService = false;

  for (let i = 0; i < totalRr && offset + 10 <= packet.length; i++) {
    const rrName = decodeDnsName(packet, offset);
    offset = rrName.nextOffset;
    if (offset + 10 > packet.length) break;

    const rtype = packet.readUInt16BE(offset);
    const rdLength = packet.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdLength > packet.length) break;

    if (rrName.name.includes('_pocketgrid._tcp')) {
      matchesService = true;
    }

    if (rtype === 12 && rrName.name === POCKETGRID_SERVICE_TYPE) {
      const target = decodeDnsName(packet, offset);
      instanceName = target.name.replace(`.${POCKETGRID_SERVICE_TYPE}`, '');
      matchesService = true;
    } else if (rtype === 33 && rdLength >= 6) {
      port = packet.readUInt16BE(offset + 4);
      const srvHost = decodeDnsName(packet, offset + 6);
      host = srvHost.name;
    } else if (rtype === 16) {
      let tCursor = offset;
      const tEnd = offset + rdLength;
      while (tCursor < tEnd) {
        const sLen = packet[tCursor++];
        if (tCursor + sLen > tEnd) break;
        const txt = packet.toString('utf8', tCursor, tCursor + sLen);
        tCursor += sLen;
        if (txt.startsWith('cluster=')) clusterId = txt.slice(8);
        else if (txt.startsWith('fp=')) fingerprint = txt.slice(3);
        else if (txt.startsWith('proto=')) protocol = txt.slice(6);
      }
    } else if (rtype === 1 && rdLength === 4) {
      host = `${packet[offset]}.${packet[offset + 1]}.${packet[offset + 2]}.${packet[offset + 3]}`;
    }

    offset += rdLength;
  }

  if (!matchesService || !instanceName) return null;
  return {
    instanceName,
    host: host || 'local',
    port: port || 3000,
    clusterId,
    fingerprint,
    protocol,
    lastSeenAt: Date.now(),
  };
}

export class MdnsDiscoveryBroadcaster {
  private socket: dgram.Socket | null = null;
  private mode: 'multicast-active' | 'beacon-only' = 'beacon-only';
  private peers = new Map<string, MdnsDiscoveredService>();
  private timer: NodeJS.Timeout | null = null;
  private readonly instanceName: string;
  private readonly localIp: string;
  private readonly port: number;
  private readonly fingerprint: string;
  private clusterId: string;

  constructor(opts: {
    instanceName: string;
    port: number;
    fingerprint: string;
    clusterId?: string;
  }) {
    this.instanceName = opts.instanceName;
    this.port = opts.port;
    this.fingerprint = opts.fingerprint;
    this.clusterId = opts.clusterId ?? 'HOME-GRID';
    this.localIp = getPrimaryLanIpv4();
  }

  setClusterId(clusterId: string) {
    const cleaned = clusterId.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
    if (cleaned && cleaned !== this.clusterId) {
      this.clusterId = cleaned;
      this.sendAnnouncement(120);
    }
  }

  private buildPacket(ttl = 120): Buffer {
    return buildMdnsAnnouncementPacket({
      instanceName: this.instanceName,
      hostName: os.hostname().replace(/[^a-zA-Z0-9-]/g, '') || 'pocketgrid-host',
      ip: this.localIp,
      port: this.port,
      clusterId: this.clusterId,
      fingerprint: this.fingerprint,
      ttl,
    });
  }

  private sendAnnouncement(ttl = 120) {
    if (!this.socket || this.mode !== 'multicast-active') return;
    try {
      const announce = this.buildPacket(ttl);
      this.socket.send(announce, 0, announce.length, MDNS_PORT, MDNS_MULTICAST_ADDR);
    } catch {
      // ignore transient multicast errors
    }
  }

  start() {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;

      sock.on('error', () => {
        this.mode = 'beacon-only';
        try {
          sock.close();
        } catch {
          // ignore
        }
        this.socket = null;
      });

      sock.on('message', (msg, rinfo) => {
        if (isMdnsPtrQueryForService(msg)) {
          this.sendAnnouncement(120);
          return;
        }
        const parsed = parseMdnsAnnouncementPacket(msg);
        if (!parsed || !parsed.instanceName) return;
        if (parsed.instanceName === this.instanceName) return;

        this.peers.set(parsed.instanceName, {
          instanceName: parsed.instanceName,
          host: parsed.host && parsed.host !== 'local' ? parsed.host : rinfo.address,
          port: parsed.port ?? 3000,
          clusterId: parsed.clusterId ?? 'HOME-GRID',
          fingerprint: parsed.fingerprint ?? '',
          protocol: parsed.protocol ?? 'webrtc-ws',
          lastSeenAt: Date.now(),
        });
      });

      sock.bind(MDNS_PORT, () => {
        try {
          sock.addMembership(MDNS_MULTICAST_ADDR);
          sock.setMulticastTTL(255);
          sock.setMulticastLoopback(false);
          this.mode = 'multicast-active';
          this.broadcastOnce();
          this.timer = setInterval(() => this.broadcastOnce(), 10_000);
        } catch {
          this.mode = 'beacon-only';
        }
      });
    } catch {
      this.mode = 'beacon-only';
    }
  }

  broadcastOnce() {
    if (!this.socket || this.mode !== 'multicast-active') return;
    try {
      this.sendAnnouncement(120);
      const query = buildMdnsQueryPacket();
      this.socket.send(query, 0, query.length, MDNS_PORT, MDNS_MULTICAST_ADDR);
    } catch {
      // ignore transient multicast errors
    }
  }

  getStatus(): MdnsStatus {
    const now = Date.now();
    for (const [k, v] of this.peers.entries()) {
      if (now - v.lastSeenAt > 60_000) this.peers.delete(k);
    }
    return {
      mode: this.mode,
      serviceType: POCKETGRID_SERVICE_TYPE,
      instanceName: this.instanceName,
      localIp: this.localIp,
      port: this.port,
      clusterId: this.clusterId,
      peers: Array.from(this.peers.values()),
    };
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.socket && this.mode === 'multicast-active') {
      this.sendAnnouncement(0); // TTL=0 goodbye packet
    }
    try {
      this.socket?.close();
    } catch {
      // ignore
    }
    this.socket = null;
  }
}
