"use strict";

// Who is saying hello. With a PlayFab secret key the session ticket is checked against PlayFab
// (Server/AuthenticateSessionTicket) and the account id the client claims must match the one
// PlayFab returns. Without a key the relay runs in dev mode and trusts the claim - for local
// testing only; NODE_ENV=production refuses to start that way.

class TicketAuth {
  constructor({ titleId, secretKey, dev, fetchImpl = globalThis.fetch, cacheSeconds = 600, timeoutMs = 5000, log }) {
    this.titleId = titleId;
    this.secretKey = secretKey;
    this.dev = dev;
    this.fetch = fetchImpl;
    this.cacheMs = cacheSeconds * 1000;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.cache = new Map(); // ticket -> { playFabId, expires }
    this.inflight = new Map(); // ticket -> Promise
  }

  /** Resolves to the verified account id, or null when refused. Never rejects. */
  async verify(ticket, claimedAccountId) {
    if (!claimedAccountId) return null;
    if (this.dev) return claimedAccountId;
    if (!ticket) return null;

    const now = Date.now();
    const cached = this.cache.get(ticket);
    if (cached && cached.expires > now) {
      return cached.playFabId === claimedAccountId ? claimedAccountId : null;
    }

    let pending = this.inflight.get(ticket);
    if (!pending) {
      pending = this.lookup(ticket).finally(() => this.inflight.delete(ticket));
      this.inflight.set(ticket, pending);
    }
    const playFabId = await pending;
    return playFabId && playFabId === claimedAccountId ? claimedAccountId : null;
  }

  async lookup(ticket) {
    try {
      const response = await this.fetch(`https://${this.titleId}.playfabapi.com/Server/AuthenticateSessionTicket`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-SecretKey": this.secretKey },
        body: JSON.stringify({ SessionTicket: ticket }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const root = await response.json().catch(() => null);
      const data = root && root.data;
      if (response.status !== 200 || !data || data.IsSessionTicketExpired || !data.UserInfo || !data.UserInfo.PlayFabId) {
        this.log.warn(`ticket refused (HTTP ${response.status}${root && root.errorMessage ? ` ${root.errorMessage}` : ""})`);
        return null;
      }
      const playFabId = data.UserInfo.PlayFabId;
      this.cache.set(ticket, { playFabId, expires: Date.now() + this.cacheMs });
      if (this.cache.size > 5000) this.prune();
      return playFabId;
    } catch (err) {
      this.log.warn(`ticket check failed: ${(err && err.message) || err}`);
      return null;
    }
  }

  prune() {
    const now = Date.now();
    for (const [ticket, entry] of this.cache) {
      if (entry.expires <= now) this.cache.delete(ticket);
    }
  }
}

module.exports = { TicketAuth };
