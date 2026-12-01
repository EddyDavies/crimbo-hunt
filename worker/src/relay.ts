import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

/**
 * WebSocket relay for the single-file PeerJS game (index.html), so phones never
 * need a direct WebRTC path to the host's laptop. One instance per room code.
 *
 * Host socket:  /api/relay/:room?host=1
 *   receives {_r:'open',cid} | {_r:'data',cid,m} | {_r:'close',cid} | {_r:'err',type:'unavailable-id'}
 *   sends    {_r:'send',cid,m} | {_r:'kick',cid}
 * Peer socket:  /api/relay/:room?peer=<cid>
 *   receives {_r:'ok'} once linked, then raw messages from the host, or {_r:'err',type:'peer-unavailable'}
 *   sends    raw messages for the host
 */
export class Relay extends DurableObject<Env> {
  private host: WebSocket | null = null;
  private peers = new Map<string, WebSocket>();

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const url = new URL(req.url);
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    if (url.searchParams.has('host')) this.addHost(server);
    else this.addPeer(server, (url.searchParams.get('peer') ?? '').slice(0, 64) || crypto.randomUUID());
    return new Response(null, { status: 101, webSocket: client });
  }

  private addHost(ws: WebSocket) {
    if (this.host) {
      ws.send(JSON.stringify({ _r: 'err', type: 'unavailable-id' }));
      ws.close(4000, 'room taken');
      return;
    }
    this.host = ws;
    ws.addEventListener('message', (e) => {
      let msg: { _r?: string; cid?: string; m?: unknown };
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const peer = msg.cid ? this.peers.get(msg.cid) : undefined;
      if (!peer) return;
      if (msg._r === 'send') safeSend(peer, JSON.stringify(msg.m));
      else if (msg._r === 'kick') safeClose(peer);
    });
    const gone = () => {
      if (this.host !== ws) return;
      this.host = null;
      // Players reconnect and rejoin with their saved id once the host is back.
      for (const p of this.peers.values()) safeClose(p);
      this.peers.clear();
    };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  private addPeer(ws: WebSocket, cid: string) {
    if (!this.host) {
      ws.send(JSON.stringify({ _r: 'err', type: 'peer-unavailable' }));
      ws.close(4004, 'no host');
      return;
    }
    const old = this.peers.get(cid);
    if (old) safeClose(old);
    this.peers.set(cid, ws);
    safeSend(this.host, JSON.stringify({ _r: 'open', cid }));
    ws.send(JSON.stringify({ _r: 'ok' }));
    ws.addEventListener('message', (e) => {
      if (this.host) safeSend(this.host, `{"_r":"data","cid":${JSON.stringify(cid)},"m":${String(e.data)}}`);
    });
    const gone = () => {
      if (this.peers.get(cid) !== ws) return;
      this.peers.delete(cid);
      if (this.host) safeSend(this.host, JSON.stringify({ _r: 'close', cid }));
    };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }
}

function safeSend(ws: WebSocket, data: string) {
  try {
    ws.send(data);
  } catch {}
}
function safeClose(ws: WebSocket) {
  try {
    ws.close(1000, 'closed');
  } catch {}
}
