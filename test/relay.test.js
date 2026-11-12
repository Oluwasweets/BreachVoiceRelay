"use strict";

const test = require("node:test");
const assert = require("node:assert");
const dgram = require("node:dgram");
const P = require("../src/protocol");
const { VoiceRelay } = require("../src/relay");
const { TicketAuth } = require("../src/auth");

const quiet = { info() {}, warn() {}, error() {} };

/** A minimal VoiceLink client speaking the same bytes as FVoiceRelayClient. */
class Client {
  constructor(port) {
    this.port = port;
    this.socket = dgram.createSocket("udp4");
    this.inbox = [];
    this.waiters = [];
    this.socket.on("message", (msg) => {
      const i = this.waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) {
        const [w] = this.waiters.splice(i, 1);
        w.resolve(msg);
      } else {
        this.inbox.push(msg);
      }
    });
  }

  ready() {
    return new Promise((r) => this.socket.bind(0, "127.0.0.1", r));
  }

  send(buf) {
    this.socket.send(buf, this.port, "127.0.0.1");
  }

  next(type, timeoutMs = 1000) {
    const pred = (m) => m[0] === type;
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error(`timed out waiting for 0x${type.toString(16)}`));
        }
      }, timeoutMs);
    });
  }

  async nothing(type, ms = 200) {
    await new Promise((r) => setTimeout(r, ms));
    assert.ok(!this.inbox.some((m) => m[0] === type), `unexpected 0x${type.toString(16)}`);
  }

  hello(accountId, name, ticket = "", nonce = 7) {
    const t = Buffer.from(ticket, "utf8");
    const head = Buffer.alloc(8);
    head[0] = P.T.HELLO;
    head[1] = P.PROTOCOL_VERSION;
    head.writeUInt32BE(nonce, 2);
    head.writeUInt16BE(t.length, 6);
    this.send(Buffer.concat([head, t, P.string8(accountId), P.string8(name)]));
  }

  async login(accountId, name, ticket) {
    this.hello(accountId, name, ticket);
    const w = await this.next(P.T.WELCOME);
    this.token = w.subarray(5, 5 + P.TOKEN_BYTES);
    return w;
  }

  join(room) {
    this.send(Buffer.concat([Buffer.from([P.T.JOIN]), this.token, P.string8(room)]));
  }

  voice(seq, payload = Buffer.from([1, 2, 3, 4])) {
    const head = Buffer.alloc(3);
    head[0] = 0x20; // 40 ms
    head.writeUInt16BE(seq, 1);
    this.send(Buffer.concat([Buffer.from([P.T.VOICE]), this.token, head, payload]));
  }

  prefs(deafened, mutedSlots = []) {
    const body = Buffer.alloc(2 + mutedSlots.length * 2);
    body[0] = deafened ? 1 : 0;
    body[1] = mutedSlots.length;
    mutedSlots.forEach((s, i) => body.writeUInt16BE(s, 2 + i * 2));
    this.send(Buffer.concat([Buffer.from([P.T.PREFS]), this.token, body]));
  }

  close() {
    this.socket.close();
  }
}

function parseRoster(buf) {
  const [room, o1] = P.readString8(buf, 1);
  const yourSlot = buf.readUInt16BE(o1);
  const count = buf[o1 + 2];
  let o = o1 + 3;
  const members = [];
  for (let i = 0; i < count; i++) {
    const slot = buf.readUInt16BE(o);
    const [id, o2] = P.readString8(buf, o + 2);
    const [name, o3] = P.readString8(buf, o2);
    members.push({ slot, id, name });
    o = o3;
  }
  return { room, yourSlot, members };
}

async function withRelay(opts, fn) {
  const relay = new VoiceRelay({ port: 0, host: "127.0.0.1", log: quiet, ...opts });
  const port = await relay.start();
  const clients = [];
  const make = async () => {
    const c = new Client(port);
    await c.ready();
    clients.push(c);
    return c;
  };
  try {
    await fn({ relay, make });
  } finally {
    clients.forEach((c) => c.close());
    relay.stop();
  }
}

const devAuth = () => new TicketAuth({ dev: true, log: quiet });

test("two players join a party room and hear each other", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    const b = await make();
    await a.login("PF_A", "Alpha");
    await b.login("PF_B", "Bravo");

    a.join("party_1");
    const r1 = parseRoster(await a.next(P.T.ROSTER));
    assert.equal(r1.room, "party_1");
    assert.equal(r1.members.length, 1);

    b.join("party_1");
    const rb = parseRoster(await b.next(P.T.ROSTER));
    assert.equal(rb.members.length, 2);
    const ra = parseRoster(await a.next(P.T.ROSTER));
    assert.deepEqual(ra.members.map((m) => m.id).sort(), ["PF_A", "PF_B"]);
    assert.equal(ra.members.find((m) => m.id === "PF_B").name, "Bravo");

    a.voice(5, Buffer.from("opus!"));
    const v = await b.next(P.T.VOICE_OUT);
    assert.equal(v.readUInt16BE(1), ra.yourSlot, "speaker slot is A's slot");
    assert.equal(v[3], 0x20);
    assert.equal(v.readUInt16BE(4), 5);
    assert.equal(v.subarray(6).toString(), "opus!");

    // Nothing echoes back to the speaker.
    await a.nothing(P.T.VOICE_OUT);
  });
});

test("rooms are isolated", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    const c = await make();
    await a.login("PF_A", "A");
    await c.login("PF_C", "C");
    a.join("party_1");
    c.join("party_2");
    await a.next(P.T.ROSTER);
    await c.next(P.T.ROSTER);
    a.voice(1);
    await c.nothing(P.T.VOICE_OUT);
  });
});

test("mute and deafen stop forwarding at the relay", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    const b = await make();
    await a.login("PF_A", "A");
    await b.login("PF_B", "B");
    a.join("room");
    await a.next(P.T.ROSTER);
    b.join("room");
    const rb = parseRoster(await b.next(P.T.ROSTER));
    const aSlot = rb.members.find((m) => m.id === "PF_A").slot;

    b.prefs(false, [aSlot]);
    await new Promise((r) => setTimeout(r, 50));
    a.voice(1);
    await b.nothing(P.T.VOICE_OUT);

    b.prefs(true, []);
    await new Promise((r) => setTimeout(r, 50));
    a.voice(2);
    await b.nothing(P.T.VOICE_OUT);

    b.prefs(false, []);
    await new Promise((r) => setTimeout(r, 50));
    a.voice(3);
    const v = await b.next(P.T.VOICE_OUT);
    assert.equal(v.readUInt16BE(4), 3);
  });
});

test("malformed frames are dropped", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    const b = await make();
    await a.login("PF_A", "A");
    await b.login("PF_B", "B");
    a.join("room");
    b.join("room");
    await b.next(P.T.ROSTER);
    // Duration bits 0: not a frame.
    a.send(Buffer.concat([Buffer.from([P.T.VOICE]), a.token, Buffer.from([0x00, 0, 1, 9, 9])]));
    await b.nothing(P.T.VOICE_OUT);
  });
});

test("unknown token gets Reset so the client says hello again", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    a.token = Buffer.alloc(8, 0xab);
    a.join("room");
    const r = await a.next(P.T.RESET);
    assert.equal(r[0], P.T.RESET);
  });
});

test("room capacity is enforced", async () => {
  await withRelay({ auth: devAuth(), maxRoom: 2 }, async ({ make }) => {
    const [a, b, c] = [await make(), await make(), await make()];
    await a.login("A", "A");
    await b.login("B", "B");
    await c.login("C", "C");
    a.join("r");
    b.join("r");
    await b.next(P.T.ROSTER);
    c.join("r");
    const d = await c.next(P.T.DENIED);
    assert.equal(d[5], P.DENIED.ROOM_FULL);
  });
});

test("leaving a room updates everyone's roster", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const a = await make();
    const b = await make();
    await a.login("PF_A", "A");
    await b.login("PF_B", "B");
    a.join("r");
    await a.next(P.T.ROSTER);
    b.join("r");
    await b.next(P.T.ROSTER);
    await a.next(P.T.ROSTER);
    b.send(Buffer.concat([Buffer.from([P.T.BYE]), b.token]));
    const r = parseRoster(await a.next(P.T.ROSTER));
    assert.deepEqual(r.members.map((m) => m.id), ["PF_A"]);
  });
});

test("PlayFab ticket must match the claimed account", async () => {
  const fakeFetch = async (url, init) => {
    const { SessionTicket } = JSON.parse(init.body);
    assert.equal(init.headers["X-SecretKey"], "secret");
    const ok = SessionTicket === "good-ticket";
    return {
      status: ok ? 200 : 400,
      json: async () => (ok ? { data: { IsSessionTicketExpired: false, UserInfo: { PlayFabId: "PF_REAL" } } } : { errorMessage: "Invalid ticket" }),
    };
  };
  const auth = new TicketAuth({ titleId: "T", secretKey: "secret", dev: false, fetchImpl: fakeFetch, log: quiet });

  await withRelay({ auth }, async ({ make }) => {
    const good = await make();
    await good.login("PF_REAL", "Real", "good-ticket");

    const liar = await make();
    liar.hello("PF_REAL_IMPOSTOR", "X", "good-ticket", 9);
    assert.equal((await liar.next(P.T.DENIED))[5], P.DENIED.BAD_TICKET);

    const bad = await make();
    bad.hello("PF_REAL", "X", "bad-ticket", 10);
    assert.equal((await bad.next(P.T.DENIED))[5], P.DENIED.BAD_TICKET);
  });
});

test("a second hello for the same account replaces the first session", async () => {
  await withRelay({ auth: devAuth() }, async ({ make }) => {
    const first = await make();
    await first.login("PF_A", "A");
    first.join("r");
    await first.next(P.T.ROSTER);

    const second = await make();
    await second.login("PF_A", "A");
    first.join("r2");
    await first.next(P.T.RESET);
  });
});
