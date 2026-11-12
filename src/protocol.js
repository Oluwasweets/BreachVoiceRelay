"use strict";

// Datagram layouts. Keep in step with Plugins/VoiceLink/Source/VoiceLinkCore/Public/VoiceLinkWire.h.
// Big-endian throughout.

const PROTOCOL_VERSION = 1;

const T = Object.freeze({
  HELLO: 0x01,
  JOIN: 0x02,
  VOICE: 0x04,
  PING: 0x05,
  PREFS: 0x06,
  BYE: 0x07,

  WELCOME: 0x81,
  DENIED: 0x82,
  ROSTER: 0x83,
  VOICE_OUT: 0x84,
  PONG: 0x85,
  RESET: 0x86,
});

const DENIED = Object.freeze({ BAD_TICKET: 1, VERSION: 2, BUSY: 3, ROOM_FULL: 4 });

const TOKEN_BYTES = 8;
const FRAME_HEADER_BYTES = 3;
const MAX_FRAME_BYTES = 503;
const MAX_ROOM_BYTES = 120;

/** Reads a u8-length-prefixed UTF-8 string. Returns [value, nextOffset] or null. */
function readString8(buf, offset) {
  if (offset >= buf.length) return null;
  const len = buf[offset];
  const start = offset + 1;
  if (start + len > buf.length) return null;
  return [buf.toString("utf8", start, start + len), start + len];
}

/** Encodes a string as u8 length + UTF-8, truncated to maxBytes on a character boundary. */
function string8(value, maxBytes = 255) {
  let bytes = Buffer.from(String(value || ""), "utf8");
  if (bytes.length > maxBytes) {
    let end = maxBytes;
    // Do not cut a multi-byte character in half.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    bytes = bytes.subarray(0, end);
  }
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

/** Frame = [u8 flags][u16 seq][opus]. Flags bits 4..7 hold the duration in 20 ms units (1..3). */
function isValidFrame(buf, offset) {
  const len = buf.length - offset;
  if (len <= FRAME_HEADER_BYTES || len > MAX_FRAME_BYTES) return false;
  const units = (buf[offset] >> 4) & 0x0f;
  return units >= 1 && units <= 3;
}

function parseHello(buf) {
  // [01][u8 proto][u32 nonce][u16 n][ticket][u8 n][account][u8 n][name]
  if (buf.length < 1 + 1 + 4 + 2) return null;
  const proto = buf[1];
  const nonce = buf.readUInt32BE(2);
  const ticketLen = buf.readUInt16BE(6);
  let offset = 8;
  if (offset + ticketLen > buf.length) return null;
  const ticket = buf.toString("utf8", offset, offset + ticketLen);
  offset += ticketLen;
  const account = readString8(buf, offset);
  if (!account) return null;
  const name = readString8(buf, account[1]);
  if (!name) return null;
  return { proto, nonce, ticket, accountId: account[0], name: name[0] };
}

function welcome(nonce, token, keepaliveSeconds) {
  const out = Buffer.alloc(1 + 4 + TOKEN_BYTES + 2);
  out[0] = T.WELCOME;
  out.writeUInt32BE(nonce >>> 0, 1);
  token.copy(out, 5);
  out.writeUInt16BE(keepaliveSeconds, 5 + TOKEN_BYTES);
  return out;
}

function denied(nonce, reason) {
  const out = Buffer.alloc(6);
  out[0] = T.DENIED;
  out.writeUInt32BE(nonce >>> 0, 1);
  out[5] = reason;
  return out;
}

function reset(reason = 1) {
  return Buffer.from([T.RESET, reason]);
}

function pong(clientMs) {
  const out = Buffer.alloc(5);
  out[0] = T.PONG;
  out.writeUInt32BE(clientMs >>> 0, 1);
  return out;
}

/** [83][room][u16 your slot][u8 count]{[u16 slot][id][name]} */
function roster(room, yourSlot, members) {
  const parts = [Buffer.from([T.ROSTER]), string8(room, MAX_ROOM_BYTES)];
  const head = Buffer.alloc(3);
  head.writeUInt16BE(yourSlot, 0);
  head[2] = members.length;
  parts.push(head);
  for (const m of members) {
    const slot = Buffer.alloc(2);
    slot.writeUInt16BE(m.slot, 0);
    parts.push(slot, string8(m.accountId, 64), string8(m.name, 32));
  }
  return Buffer.concat(parts);
}

/** Wraps a client's frame for the room: [84][u16 slot][frame]. */
function voiceOut(slot, buf, frameOffset) {
  const out = Buffer.allocUnsafe(3 + buf.length - frameOffset);
  out[0] = T.VOICE_OUT;
  out.writeUInt16BE(slot, 1);
  buf.copy(out, 3, frameOffset);
  return out;
}

module.exports = {
  PROTOCOL_VERSION,
  T,
  DENIED,
  TOKEN_BYTES,
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES,
  MAX_ROOM_BYTES,
  readString8,
  string8,
  isValidFrame,
  parseHello,
  welcome,
  denied,
  reset,
  pong,
  roster,
  voiceOut,
};
