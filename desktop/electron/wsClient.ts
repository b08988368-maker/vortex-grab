// Minimal RFC 6455 WebSocket client for the Electron main process.
// Electron 33 bundles Node 20.18, which has no global WebSocket - this file
// gives us a zero-dependency text-frame client built on node:http/node:crypto.
//
// RFC 6455 conformance notes (this client is deliberate about them):
//   - The TCP stream is accumulated in `rxBuf`; every complete frame is
//     drained in a `while` loop, so MULTIPLE frames arriving in one TCP
//     packet AND a single frame split across packets both decode correctly.
//   - Any bytes that trail the HTTP 101 handshake (`head`) are pushed into
//     `rxBuf` and parsed immediately. The backend sends `connected` and
//     `downloads:snapshot` the instant the socket opens - without this the
//     first frames would be lost or corrupt the stream.
//   - FIN/RSV/opcode handling: text 0x1, continuation 0x0, binary 0x2,
//     close 0x8, ping 0x9 (answered with a masked pong 0xA), pong 0xA.
//   - Payload lengths: < 126 inline, 126 -> UInt16BE, 127 -> BigUInt64BE.
//   - Server->client frames must be unmasked, but a masked server frame is
//     unmasked anyway rather than corrupting the parser.
//   - Control frames interleaved inside a fragmented message are handled.
//   - Outgoing client frames are always masked, per RFC 6455 §5.3.

import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WsLike extends EventEmitter {
  close(): void;
  send(data: string): void;
  readonly readyState: number;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

export class NodeWebSocket extends EventEmitter implements WsLike {
  readyState = 0; // 0 connecting, 1 open, 2 closing, 3 closed
  private socket: import('node:net').Socket | null = null;
  private req: http.ClientRequest | null = null;
  /** Accumulated TCP bytes not yet consumed as complete frames. */
  private rxBuf: Buffer = Buffer.alloc(0);
  /** Fragmented application message being reassembled (RFC 6455 §5.4). */
  private fragments: Buffer[] = [];
  private fragmentOpcode: number | null = null;
  private closed = false;

  constructor(private url: string) {
    super();
    const parsed = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
        path: parsed.pathname + parsed.search,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      },
      (res) => {
        // Non-101 response - server refused the upgrade.
        const err = new Error(`ws upgrade failed: HTTP ${res.statusCode}`);
        this.destroy();
        this.emit('error', err);
      }
    );
    this.req = req;

    req.on('upgrade', (res, socket, head) => {
      // Validate the handshake accept token (best-effort; a hard failure to
      // verify means the peer is not speaking RFC 6455 - treat as an error).
      const secAccept = String(res.headers['sec-websocket-accept'] ?? '');
      const expectedAccept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (secAccept && secAccept !== expectedAccept) {
        this.destroy();
        this.emit('error', new Error('ws handshake Sec-WebSocket-Accept mismatch'));
        return;
      }
      this.socket = socket;
      this.readyState = 1;
      socket.on('data', (chunk: Buffer) => this.onData(chunk));
      socket.on('error', (err: Error) => {
        if (!this.closed) this.emit('error', err);
        this.destroy();
      });
      socket.on('close', () => {
        this.readyState = 3;
        this.emit('close');
      });
      // CRITICAL: bytes after the \r\n\r\n that ended the 101 response are
      // already WebSocket frames. Feed them straight into the rx buffer and
      // run the frame loop NOW - the backend fires `connected` +
      // `downloads:snapshot` immediately after the upgrade and those frames
      // must never be dropped.
      if (head && head.length > 0) {
        this.rxBuf = Buffer.concat([this.rxBuf, head]);
        this.processRxBuf();
      }
      this.emit('open');
    });

    req.on('error', (err) => {
      this.destroy();
      this.emit('error', err);
    });

    req.end();
  }

  send(data: string): void {
    if (this.readyState !== 1 || !this.socket) return;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(data, 'utf8')));
    } catch (err) {
      this.emit('error', err);
    }
  }

  close(): void {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 2;
    try {
      if (this.socket) {
        this.socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      }
    } catch (err) {
      this.emit('error', err);
    }
    this.destroy();
  }

  private destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    try {
      this.socket?.destroy();
    } catch (err) {
      this.emit('error', err);
    }
    try {
      this.req?.destroy();
    } catch (err) {
      this.emit('error', err);
    }
  }

  /** Append raw TCP bytes and drain every complete frame. */
  private onData(chunk: Buffer): void {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    this.processRxBuf();
  }

  /**
   * The single frame pump. `rxBuf` is the authoritative stream state; this
   * loop keeps parsing frames until the buffer holds fewer bytes than the
   * next frame needs, which correctly handles:
   *   - several small frames batched into one TCP packet,
   *   - a large frame split across many TCP packets,
   *   - the handshake `head` bytes that arrive with the 101 response.
   */
  private processRxBuf(): void {
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;
      this.handleFrame(frame.opcode, frame.payload, frame.fin);
      if (this.closed || this.readyState !== 1) return;
    }
  }

  private readFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const buf = this.rxBuf;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null; // partial: 2-byte length pending
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null; // partial: 8-byte length pending
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(64 * 1024 * 1024)) {
        // Refuse absurd frames instead of allocating gigabytes.
        this.close();
        return null;
      }
      len = Number(big);
      offset += 8;
    }
    let maskKey: Buffer | null = null;
    if (masked) {
      if (buf.length < offset + 4) return null; // partial: mask key pending
      maskKey = Buffer.from(buf.subarray(offset, offset + 4));
      offset += 4;
    }
    if (buf.length < offset + len) return null; // partial: payload still arriving
    let payload = Buffer.from(buf.subarray(offset, offset + len));
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }
    this.rxBuf = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  private handleFrame(opcode: number, payload: Buffer, fin: boolean): void {
    if (opcode === 0x1 || opcode === 0x2) {
      // text or binary message start
      this.fragments.push(payload);
      this.fragmentOpcode = opcode;
      if (fin) {
        const message = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        this.fragmentOpcode = null;
        this.emit('message', { data: message });
      }
      return;
    }
    if (opcode === 0x0) {
      // continuation of a fragmented message
      if (this.fragmentOpcode === null) return; // stray continuation - ignore
      this.fragments.push(payload);
      if (fin) {
        const message = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        this.fragmentOpcode = null;
        this.emit('message', { data: message });
      }
      return;
    }
    if (opcode === 0x9) {
      // ping -> pong (unmasked is illegal from a client, so mask it)
      try {
        this.socket?.write(encodeFrame(0xa, payload));
      } catch (err) {
        this.emit('error', err);
      }
      return;
    }
    if (opcode === 0xa) {
      // pong to our ping - nothing to do
      return;
    }
    if (opcode === 0x8) {
      this.close();
    }
  }
}

export function createWebSocket(url: string): WsLike {
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function') {
    return new (globalThis as unknown as { WebSocket: new (u: string) => WsLike }).WebSocket(url);
  }
  return new NodeWebSocket(url);
}
