"use strict";

const dgram = require("node:dgram");
const crypto = require("node:crypto");
const P = require("./protocol");

// A dumb, fast forwarder. It never decodes audio: a voice packet costs one map lookup, one
// header check and one send per listener.
//
// Identity is the 8-byte session token handed out in Welcome, not the source address, so a phone
// switching from Wi-Fi to mobile data (new IP and port) carries on: the next packet with the
// token re-binds the session to the new endpoint.

class TokenBucket {
  constructor(rate, burst) {
    this.rate = rate;
    this.burst = burst;
    this.tokens = burst;
    this.last = Date.now();
  }

  take(now = Date.now()) {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

class VoiceRelay {
  constructor({ port, host = "0.0.0.0", auth, log, maxRoom = 16, sessionTimeoutSeconds = 20, keepaliveSeconds = 5, voiceRate = 60 }) {
    this.port = port;
    this.host = host;
    this.auth = auth;
    this.log = log;
    this.maxRoom = maxRoom;
    this.sessionTimeoutMs = sessionTimeoutSeconds * 1000;
    this.keepaliveSeconds = keepaliveSeconds;
    this.voiceRate = voiceRate;

    this.sessions = new Map(); // bigint token -> session
    this.byAccount = new Map(); // accountId -> session
    this.rooms = new Map(); // room -> { members: Map<slot, session> }
    this.helloBuckets = new Map(); // ip -> TokenBucket
    this.pendingHello = new Set(); // `${ip}:${port}:${nonce}`

    this.stats = { in: 0, out: 0, bytesIn: 0, bytesOut: 0, voiceIn: 0, dropped: 0 };
    this.socket = null;
    this.timers = [];
  }

  start() {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: "udp4", recvBufferSize: 1 << 20, sendBufferSize: 1 << 20 });
      this.socket = socket;
      socket.on("message", (msg, rinfo) => this.onMessage(msg, rinfo));
      socket.on("error", (err) => {
        this.log.error(`socket error: ${err.message}`);
        reject(err);
      });
      socket.bind(this.port, this.host, () => {
        this.port = socket.address().port;
        this.timers.push(setInterval(() => this.sweep(), 2000));
        this.timers.push(setInterval(() => this.logStats(), 60000));
        resolve(this.port);
      });
    });
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.socket) this.socket.close();
    this.socket = null;
  }

  send(buf, port, address) {
    if (!this.socket) return;
    this.stats.out++;
    this.stats.bytesOut += buf.length;
    this.socket.send(buf, port, address);
  }

  sessionFor(msg, rinfo) {
    if (msg.length < 1 + P.TOKEN_BYTES) return null;
    const session = this.sessions.get(msg.readBigUInt64BE(1));
    if (!session) {
      // We do not know this token (relay restarted, or the session timed out): say hello again.
      this.send(P.reset(1), rinfo.port, rinfo.address);
      return null;
    }
    session.lastSeen = Date.now();
    if (session.address !== rinfo.address || session.port !== rinfo.port) {
      session.address = rinfo.address;
      session.port = rinfo.port;
    }
    return session;
  }

  onMessage(msg, rinfo) {
    this.stats.in++;
    this.stats.bytesIn += msg.length;
    if (msg.length < 1) return;

    switch (msg[0]) {
      case P.T.VOICE:
        return this.onVoice(msg, rinfo);
      case P.T.HELLO:
        return this.onHello(msg, rinfo);
      case P.T.JOIN:
        return this.onJoin(msg, rinfo);
      case P.T.PING: {
        const s = this.sessionFor(msg, rinfo);
        if (s && msg.length >= 1 + P.TOKEN_BYTES + 4) {
          this.send(P.pong(msg.readUInt32BE(1 + P.TOKEN_BYTES)), rinfo.port, rinfo.address);
        }
        return;
      }
      case P.T.PREFS:
        return this.onPrefs(msg, rinfo);
      case P.T.BYE: {
        const s = this.sessionFor(msg, rinfo);
        if (s) this.removeSession(s, "bye");
        return;
      }
      default:
        this.stats.dropped++;
    }
  }

  async onHello(msg, rinfo) {
    const hello = P.parseHello(msg);
    if (!hello) return;

    let bucket = this.helloBuckets.get(rinfo.address);
    if (!bucket) {
      bucket = new TokenBucket(5, 10);
      this.helloBuckets.set(rinfo.address, bucket);
    }
    if (!bucket.take()) return;

    if (hello.proto !== P.PROTOCOL_VERSION) {
      this.send(P.denied(hello.nonce, P.DENIED.VERSION), rinfo.port, rinfo.address);
      return;
    }

    // The client resends Hello every second until answered; one PlayFab check per attempt is plenty.
    const key = `${rinfo.address}:${rinfo.port}:${hello.nonce}`;
    if (this.pendingHello.has(key)) return;
    this.pendingHello.add(key);

    let accountId = null;
    try {
      accountId = await this.auth.verify(hello.ticket, hello.accountId);
    } finally {
      this.pendingHello.delete(key);
    }

    if (!accountId) {
      this.send(P.denied(hello.nonce, P.DENIED.BAD_TICKET), rinfo.port, rinfo.address);
      return;
    }

    // One session per account: a second device (or a reconnect) replaces the first.
    const previous = this.byAccount.get(accountId);
    if (previous) this.removeSession(previous, "replaced");

    const tokenBuf = crypto.randomBytes(P.TOKEN_BYTES);
    const session = {
      token: tokenBuf.readBigUInt64BE(0),
      tokenBuf,
      accountId,
      name: hello.name.slice(0, 32),
      address: rinfo.address,
      port: rinfo.port,
      room: "",
      slot: 0,
      deafened: false,
      muted: new Set(),
      voiceBucket: new TokenBucket(this.voiceRate, this.voiceRate),
      lastSeen: Date.now(),
    };
    this.sessions.set(session.token, session);
    this.byAccount.set(accountId, session);
    this.send(P.welcome(hello.nonce, tokenBuf, this.keepaliveSeconds), rinfo.port, rinfo.address);
    this.log.info(`hello ${accountId} (${session.name}) from ${rinfo.address}:${rinfo.port}`);
  }

  onJoin(msg, rinfo) {
    const s = this.sessionFor(msg, rinfo);
    if (!s) return;
    const parsed = P.readString8(msg, 1 + P.TOKEN_BYTES);
    if (!parsed) return;
    const room = parsed[0].slice(0, P.MAX_ROOM_BYTES);

    if (room === s.room) {
      // Retransmitted join: just answer it.
      if (room) this.sendRoster(this.rooms.get(room), s);
      return;
    }

    if (room) {
      const target = this.rooms.get(room);
      if (target && target.members.size >= this.maxRoom) {
        this.send(P.denied(0, P.DENIED.ROOM_FULL), rinfo.port, rinfo.address);
        return;
      }
    }

    this.leaveRoom(s);
    if (!room) return;

    let target = this.rooms.get(room);
    if (!target) {
      target = { members: new Map() };
      this.rooms.set(room, target);
    }
    let slot = 1;
    while (target.members.has(slot)) slot++;
    s.room = room;
    s.slot = slot;
    s.muted.clear();
    target.members.set(slot, s);
    this.log.info(`${s.accountId} joined room ${room} as slot ${slot} (${target.members.size} in room)`);
    this.broadcastRoster(room);
  }

  onPrefs(msg, rinfo) {
    const s = this.sessionFor(msg, rinfo);
    if (!s) return;
    let offset = 1 + P.TOKEN_BYTES;
    if (msg.length < offset + 2) return;
    s.deafened = (msg[offset] & 1) === 1;
    const count = msg[offset + 1];
    offset += 2;
    s.muted.clear();
    for (let i = 0; i < count && offset + 2 <= msg.length; i++, offset += 2) {
      s.muted.add(msg.readUInt16BE(offset));
    }
  }

  onVoice(msg, rinfo) {
    const s = this.sessionFor(msg, rinfo);
    if (!s || !s.room) return;
    const frameOffset = 1 + P.TOKEN_BYTES;
    if (!P.isValidFrame(msg, frameOffset) || !s.voiceBucket.take()) {
      this.stats.dropped++;
      return;
    }
    this.stats.voiceIn++;

    const room = this.rooms.get(s.room);
    if (!room || room.members.size < 2) return;

    const out = P.voiceOut(s.slot, msg, frameOffset);
    for (const [slot, member] of room.members) {
      if (slot === s.slot || member.deafened || member.muted.has(s.slot)) continue;
      this.send(out, member.port, member.address);
    }
  }

  leaveRoom(s) {
    if (!s.room) return;
    const name = s.room;
    const room = this.rooms.get(name);
    s.room = "";
    s.slot = 0;
    if (!room) return;
    for (const [slot, member] of room.members) {
      if (member === s) room.members.delete(slot);
    }
    if (room.members.size === 0) {
      this.rooms.delete(name);
    } else {
      this.broadcastRoster(name);
    }
  }

  removeSession(s, reason) {
    this.leaveRoom(s);
    this.sessions.delete(s.token);
    if (this.byAccount.get(s.accountId) === s) this.byAccount.delete(s.accountId);
    this.log.info(`session ${s.accountId} closed (${reason})`);
  }

  sendRoster(room, to) {
    if (!room) return;
    const members = [...room.members.values()].map((m) => ({ slot: m.slot, accountId: m.accountId, name: m.name }));
    this.send(P.roster(to.room, to.slot, members), to.port, to.address);
  }

  broadcastRoster(name) {
    const room = this.rooms.get(name);
    if (!room) return;
    for (const member of room.members.values()) this.sendRoster(room, member);
  }

  sweep() {
    const now = Date.now();
    for (const s of [...this.sessions.values()]) {
      if (now - s.lastSeen > this.sessionTimeoutMs) this.removeSession(s, "timeout");
    }
    if (this.helloBuckets.size > 10000) this.helloBuckets.clear();
  }

  logStats() {
    const st = this.stats;
    this.log.info(`stats: ${this.sessions.size} session(s), ${this.rooms.size} room(s), ` +
      `in ${st.in} pkt/${(st.bytesIn / 1024).toFixed(1)} KB, out ${st.out} pkt/${(st.bytesOut / 1024).toFixed(1)} KB, ` +
      `voice ${st.voiceIn}, dropped ${st.dropped} (last minute)`);
    this.stats = { in: 0, out: 0, bytesIn: 0, bytesOut: 0, voiceIn: 0, dropped: 0 };
  }
}

module.exports = { VoiceRelay, TokenBucket };
