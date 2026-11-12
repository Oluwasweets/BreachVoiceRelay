"use strict";

const { VoiceRelay } = require("./relay");
const { TicketAuth } = require("./auth");

function stamp() {
  return new Date().toISOString();
}

const log = {
  info: (m) => console.log(`${stamp()} [voice] ${m}`),
  warn: (m) => console.warn(`${stamp()} [voice] WARN ${m}`),
  error: (m) => console.error(`${stamp()} [voice] ERROR ${m}`),
};

function main() {
  const env = process.env;
  const argv = process.argv.slice(2);

  const port = Number(env.VOICE_PORT || env.PORT || 7778);
  const host = env.VOICE_HOST || "0.0.0.0";
  const titleId = env.PLAYFAB_TITLE_ID || "189456";
  const secretKey = env.PLAYFAB_SECRET_KEY || "";
  const dev = argv.includes("--dev") || !secretKey;

  if (dev && env.NODE_ENV === "production") {
    log.error("PLAYFAB_SECRET_KEY is required in production (dev mode trusts whatever account id a client claims).");
    process.exit(1);
  }
  if (dev) {
    log.warn("DEV MODE: session tickets are NOT checked. Set PLAYFAB_SECRET_KEY before exposing this to players.");
  }

  const auth = new TicketAuth({ titleId, secretKey, dev, log });
  const relay = new VoiceRelay({
    port,
    host,
    auth,
    log,
    maxRoom: Number(env.VOICE_MAX_ROOM || 16),
    sessionTimeoutSeconds: Number(env.VOICE_SESSION_TIMEOUT || 20),
  });

  relay.start().then((bound) => log.info(`BREACH voice relay listening on udp ${host}:${bound}`));

  const shutdown = () => {
    log.info("shutting down");
    relay.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
