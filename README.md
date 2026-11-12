# BREACH voice relay

Lobby voice for the VoiceLink plugin (`Breach/Plugins/VoiceLink`). Party and private-lobby players
send Opus frames here over UDP and the relay forwards them to the rest of the room. It never
decodes audio. Match voice does **not** come here: it rides the dedicated game server connection.

## Run locally

```
npm start            # UDP 7778; loads .env; dev mode when PLAYFAB_SECRET_KEY is unset
npm test             # protocol + relay tests with real UDP sockets
```

### The secret key (player verification)

With `PLAYFAB_SECRET_KEY` set, every player's PlayFab session ticket is checked and must belong to the
account id they claim; without it the relay runs in **dev mode** and trusts anyone. The startup log
says which: `DEV MODE: session tickets are NOT checked` means it is NOT set.

To set it by hand:

1. Copy `.env.example` to `.env` (same folder as `package.json`).
2. Put the key after `PLAYFAB_SECRET_KEY=` (no quotes, no spaces). The key is in PlayFab Game Manager
   > Title settings > Secret Keys.
3. Restart the relay (`Ctrl+C`, then `npm start`).

`.env` is git-ignored; never commit it, and never put this key in the game's config (it would ship in
every APK). On a server you can skip the file and set the environment variable instead
(`export PLAYFAB_SECRET_KEY=...`, or `set PLAYFAB_SECRET_KEY=...` in a Windows cmd window before
`npm start`).

Point the game at it in `Config/DefaultGame.ini`:

```
[/Script/VoiceLinkCore.VoiceLinkSettings]
RelayHost=impairment-needles.tun.ply.gg   ; playit tunnel -> local UDP 7778
RelayPort=51499
```

or per launch with `-VoiceRelay=host:port`. The playit tunnel must be a **UDP** tunnel.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `VOICE_PORT` / `PORT` | `7778` | UDP port |
| `VOICE_HOST` | `0.0.0.0` | bind address |
| `PLAYFAB_TITLE_ID` | `189456` | title for ticket checks |
| `PLAYFAB_SECRET_KEY` | *(empty)* | enables ticket checks; empty = **dev mode** (trusts the claimed id) |
| `VOICE_MAX_ROOM` | `16` | players per room |
| `VOICE_SESSION_TIMEOUT` | `20` | seconds of silence before a session is dropped |
| `NODE_ENV=production` | | refuses to start in dev mode |

## How it works

1. **Hello**: the client sends its PlayFab session ticket and PlayFab id. The relay checks the
   ticket with `Server/AuthenticateSessionTicket` (cached 10 min) and requires the ids to match,
   then hands back an 8-byte session token. One session per account; a new hello replaces the old.
2. **Join**: the room is the party id or private-lobby id (they contain a GUID, so only people who
   were told the id can join). Everyone in the room gets a roster with per-room slot numbers.
3. **Voice**: `[0x04][token][frame]` in, `[0x84][slot][frame]` out to every other member who has
   not muted that slot or switched their speaker off. 60 packets/s per session cap; malformed
   frames are dropped.
4. **Keepalive**: the client pings every 5 s (also keeps mobile NAT mappings open). An unknown token
   gets `Reset`, and the client says hello again, so a relay restart heals itself.

The token, not the source address, identifies a session, so a phone switching between Wi-Fi and
mobile data keeps talking.

## Costs

Speech at 16 kbps Opus in 40 ms packets is about 2.3 KB/s per talker, sent only while someone is
actually talking (voice activity or push to talk). A 4-player party where one person talks costs
~7 KB/s of relay egress. Any small VPS (1 vCPU) handles thousands of sessions; Heroku cannot be
used because it has no UDP.

## Deploy (when ready)

Any Linux VPS with a public UDP port: `npm ci --omit=dev`, set `PLAYFAB_SECRET_KEY` and
`NODE_ENV=production`, run `npm start` under systemd or pm2, open the UDP port in the firewall,
and set `RelayHost`/`RelayPort` in `DefaultGame.ini`.

Known limits: the token travels in clear UDP (same exposure as the existing ws:// relay); room ids
are capability secrets rather than checked memberships. See the relay-auth TODO in the main project.
