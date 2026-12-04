# Sarto wire protocols

What a Sarto server and its clients say to each other: the relay that joins devices to hosts, the
push gateway, the daily price snapshot, end-to-end encrypted sync, problem reports and the idle
game. Each section states the messages, limits and checks a conforming side follows.

All text is UTF-8. "base64url" is RFC 4648 section 5 without padding; a decoder refuses any other
character and any length whose remainder by 4 is 1.

## 1. Relay, protocol 1

### 1.1 Discovery

`GET /v1` answers JSON:

```json
{
  "relay": "sarto",
  "protocol": 1,
  "regions": [{ "id": "main", "url": "https://..." }],
  "features": ["hosts"]
}
```

- `relay` is the literal `sarto` and `protocol` is `1`; clients refuse anything else.
- A region `id` matches `^[a-z0-9][a-z0-9-]{0,31}$`, its `url` is an http or https origin, and a
  client reads at most 8 regions.
- `features` holds at most 8 strings of 1 to 32 characters. Defined features:
  - `hosts`: the relay accepts host profiles and lists them on `GET /v1/hosts`
  - `drain`: the relay tells sockets that asked when the region is being emptied
  - `relay-tokens`: the relay accepts relay tokens from the account service as access tokens
  - `sarto-sync`: the server also offers Sarto sync (section 4)
- A server may also include an optional `serverVersion` string (for diagnostics only); clients ignore unknown discovery fields and never use software versions for wire compatibility.

An origin is the scheme, host and port of an `http:` or `https:` URL without credentials. A socket
URL is the origin with `http` replaced by `ws` (so `https` becomes `wss`) followed by the path.

### 1.2 Identities

A host holds an Ed25519 key. Its relay id is the first 16 bytes of the SHA-256 of the 32-byte raw
public key, in lowercase RFC 4648 base32 without padding: 26 characters of `[a-z2-7]`.

Tokens and nonces the relay hands out are 32 random bytes in base64url; a received one matches
`^[A-Za-z0-9_-]{16,128}$`. An access token is any non-empty string of at most 4096 characters.

### 1.3 Sockets and paths

| Path                               | Opened by | Purpose                                                         |
| ---------------------------------- | --------- | --------------------------------------------------------------- |
| `GET /v1`                          | any       | discovery document (`relay`, `protocol`, `regions`, `features`) |
| `GET /v1/regions`                  | any       | region list with WebSocket URLs (`{"regions":[{"id","url"}]}`)  |
| `GET /v1/ping`                     | any       | reachability / RTT probe (`204 No Content`)                     |
| `WS /v1/hosts/<id>`                | host      | control socket                                                  |
| `WS /v1/hosts/<id>/connect`        | device    | asks to be joined to the host                                   |
| `WS /v1/hosts/<id>/accept/<token>` | host      | the host's end of one device's tunnel                           |
| `GET /v1/hosts`                    | device    | lists the account's hosts (bearer auth)                         |

Every text message is one JSON object of at most 65536 bytes. Any socket may send the text `ping`,
which the relay answers with `pong`. Binary messages on a joined tunnel pass unchanged in both
directions and are at most 65536 bytes; a larger message closes the socket with 1009.

### 1.4 Host sign-in

1. The relay sends `{"type":"challenge","nonce":<token>}`.
2. Within 10 s the host sends `{"type":"sign-in","publicKey":<b64url 32 bytes>,"signature":<b64url 64 bytes>,"token":<access token>}`.
3. The signature is Ed25519 over the four lines `sarto-relay/1`, the relay origin, the host id and
   the nonce, joined by `\n` with no trailing newline. The relay checks that the key hashes to the
   id in the path, that the signature verifies, and that the token belongs to a signed-in account.
4. The relay answers `{"type":"ready"}`. A second sign-in for the same id replaces the first, which
   receives `{"type":"replaced"}` and is closed with 4409.

After `ready` the host may send:

- `{"type":"token","token":<access token>}` to renew its token in place. A lapsed token is still
  accepted for 5 minutes past its expiry.
- `{"type":"profile","profile":<profile>|null}` to be listed to its account's devices, or to stop.

A profile is `{"key","name","platform"}`: `key` is the host's X25519 channel key, 32 bytes in
base64url; `name` is 1 to 64 characters, already trimmed, with no C0, C1 or DEL control character;
`platform` matches `^[a-z0-9_-]{1,32}$`. A host builds its name by removing control characters,
trimming, keeping whole characters up to 64 UTF-16 units and trimming again.

### 1.5 Device connect

1. The device opens `/v1/hosts/<id>/connect` and within 10 s sends
   `{"type":"connect","token":<access token>,"features":["drain"]}`. `features` is optional; the
   relay keeps at most 8 strings of 1 to 32 characters.
2. The relay checks the token is for the host's account and sends the host
   `{"type":"incoming","token":<one-time token>}`.
3. Within 10 s the host opens `/v1/hosts/<id>/accept/<token>`. The relay joins the two sockets and
   sends the device `{"type":"joined"}`.
4. At most 16 devices are joined to one host at once.

A relay with `drain` may send `{"type":"drain"}` to a ready host or to a joined device that asked.

### 1.6 Close codes

| Code | Reason       | Meaning                                                          |
| ---- | ------------ | ---------------------------------------------------------------- |
| 4400 | malformed    | a message is malformed or out of turn                            |
| 4401 | unauthorized | wrong key, bad signature, lapsed token or removed device         |
| 4403 | forbidden    | the device's token is missing or for another account             |
| 4404 | offline      | the host is not signed in, did not accept, or the token is wrong |
| 4408 | timeout      | no sign-in or connect in time                                    |
| 4409 | replaced     | another sign-in took this one's place                            |
| 1009 | too_big      | a message over 65536 bytes                                       |
| 4429 | too_many     | too many connections at once or in a minute                      |

### 1.7 Host list

`GET /v1/hosts` with `Authorization: Bearer <access token>` answers `{"hosts":[...]}` with at most
64 entries, each a profile plus its `id`. A client refuses the whole answer if any entry is invalid.

## 2. Push gateway

A host posts `POST /v1/push` (or its compatibility alias `POST /v1/push/notify`) with:

- `Authorization: Bearer <access token>`
- `Content-Type: application/json`
- `Sarto-Host-Key`: the host's Ed25519 public key, base64url
- `Sarto-Signature`: Ed25519 over the four lines `sarto-push-request/1`, the gateway origin, the
  host id and the exact request body, joined by `\n`

The body is at most 8192 bytes of JSON:

```json
{ "time": 1760000000000, "token": "<hex>", "environment": "production", "push": { ... } }
```

- `time` is a non-negative safe integer in ms since the epoch, within 5 minutes of the gateway's clock.
- `token` is an APNs device or Live Activity token: 16 to 200 bytes as lowercase hex.
- `environment` is `production` or `sandbox`.
- `push` is one of the following. `sealed` and `attributes` are base64url of at most 3000 characters.
  `collapse` matches `^[A-Za-z0-9_-]{1,64}$`. Optional `ttl` is an integer in `[60, 86400]` seconds
  and maps to APNs `apns-expiration` (gateway epoch seconds + `ttl`). Optional `staleAfter` is an
  integer in `[60, 28800]` seconds and maps to `aps["stale-date"]` (gateway epoch seconds +
  `staleAfter`) on `start` and `update`. On `event: "end"`, the gateway sets `aps["dismissal-date"]`
  to dismiss the Live Activity immediately and ignores any `staleAfter` field.
  - `{"type":"alert","sealed","collapse","ttl"?}`
  - `{"type":"background","sealed"}`
  - `{"type":"liveactivity","event":"start","sealed","attributes","staleAfter"?}`
  - `{"type":"liveactivity","event":"update","sealed","staleAfter"?}`
  - `{"type":"liveactivity","event":"end","sealed"}`

A refusal answers `{"error":<reason>}`: 400 `malformed`, 401 `unauthorized`, 403 `signed_out`,
410 `unregistered`, 413 `too_big`, 429 `too_many`, 502 `apns`, 503 `unavailable`.

The gateway never opens `sealed` or `attributes`: they are sealed by the host to the device's
X25519 key, or for Live Activity envelopes to a dedicated Live Activity X25519 key (`activity.key`)
advertised by the device when present.

## 3. Price snapshot

`GET /v1/prices` answers the day's snapshot of API list prices:

```json
{
  "asOf": "2026-11-24",
  "models": {
    "<model key>": { "input": 0.000003, "output": 0.000015, "cacheRead": 0, "cacheWrite": 0 }
  }
}
```

- `asOf` is `YYYY-MM-DD`.
- `models` holds 100 to 20000 entries, keyed by non-empty strings of at most 200 characters.
- Each price is dollars per token, a finite number in `[0, 1)`: `input`, `output`, `cacheRead`,
  `cacheWrite`, and optionally `cacheWrite1h`.

The server cuts the snapshot from LiteLLM's `model_prices_and_context_window.json`:

- Only entries whose `mode` is `chat` and that have numeric `input_cost_per_token` and
  `output_cost_per_token` are taken. `cache_read_input_token_cost` and
  `cache_creation_input_token_cost` default to 0; `cache_creation_input_token_cost_above_1hr`
  becomes `cacheWrite1h` when it is a finite number.
- The model key is derived from the entry name. Lowercase and trim it. Drop one trailing `[...]`
  group. Split on `/` and drop empty parts. If more than one part remains and the last is an
  effort (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `none`), drop it. Keep the last part.
  Drop a trailing `-YYYYMMDD` or `-YYYY-MM-DD` date. An empty key is skipped.
- When two names give the same key, a name without `/` beats one with `/`. Between two of the same
  kind, the one that sorts first by UTF-16 code units wins.
- Keys appear in sorted order.

## 4. Sync

The sync types and checks are in [`src/sync.ts`](./src/sync.ts), which is the normative definition:
scopes, encrypted envelopes, Keybag v2, device and recovery key wraps, approvals, manifests
and records. The server stores envelopes as opaque ciphertext and validates only their shape.

The server is not trusted with the sync master key (SMK). It stores and relays everything below,
and a device never takes an SMK, nor hands one out, on the server's word alone.

### 4.1 Approving a device

A device (N) that has signed in to an account whose keybag (v2) does not hold it asks a device that
does (A) to seal the SMK to N's X25519 sync key. Both show a code, which the user compares on both;
the exchange below lets neither the server nor anyone else choose a key whose code matches.

1. N picks 32 random bytes `nN` and posts `POST /v1/sync/approvals` with its `deviceId`,
   `devicePublicKey`, `deviceName`, `platform`, optional `targetApproverDeviceId` (when the user
   picked a specific existing device to approve it) and `commitment` = SHA-256(`sarto-approval-v2/commit`,
   LF, `devicePublicKey`, LF, base64url(`nN`)). Posting the same commitment again refreshes the
   request; another commitment starts the request over, dropping any answer and reveal.
2. A, holding the SMK (and matching `targetApproverDeviceId` when set), picks 32 random bytes `nA` and posts
   `POST /v1/sync/approvals/<deviceId>/answer` with `approverDeviceId`, `approverPublicKey` (A's
   X25519 sync key), `approverName` and `nonce` = base64url(`nA`). The server keeps the first
   answer; only the same approver may answer again, and only before the reveal.
3. N, once it reads an answer, posts `POST /v1/sync/approvals/<deviceId>/reveal` with `nonce` =
   base64url(`nN`). N reveals `nN` for one answer only: an answer that changes afterwards starts a
   new request with a new nonce. A checks the reveal against the commitment it answered.
4. Both show the code: the first 40 bits of SHA-256(`sarto-approval-v2/code`, LF, account id, LF,
   N's key, LF, A's key, LF, base64url(`nN`), LF, base64url(`nA`)), as 8 Crockford base32 characters
   in two groups of four. The user confirms on N that the codes match, and approves on A.
5. A seals the SMK to N's key and adds `approval` to the wrap (section 4.2) before posting it to
   `POST /v1/sync/keybag/devices`. N takes the SMK only from a wrap whose `approval` names the key of
   the device the user confirmed on N.

The server sends `sync.approval.updated` with the `deviceId` on the account's sync stream when an
answer or a reveal arrives. A request without a commitment is one from an earlier client, which a
device holding the SMK does not approve.

### 4.2 Wrap approvals

`approval` = `{approverDeviceId, approverPublicKey, mac}`. The MAC key is HKDF-SHA256 over the
X25519 shared secret of the approver's and the wrap device's sync keys, with the salt
`sarto-keybag-v2/approval-salt` and the info `sarto-keybag-v2/approval`, LF, `approverPublicKey`,
LF, `devicePublicKey`. `mac` = HMAC-SHA256 over `sarto-keybag-v2/approval`, LF, account id, LF,
`deviceId`, LF, `keyEpoch`, LF, `ephemeralPublicKey`, LF, `iv`, LF, `wrappedKey`. Only the
approver and the wrap's device can compute it. A device sealing the SMK to itself names its own key
as the approver.

### 4.3 Blobs

Blobs are content-addressed ciphertext an envelope refers to, such as a skill's archive:
`PUT`, `HEAD` and `GET /v1/sync/blobs/<sha256>`, the SHA-256 of the bytes in lowercase hex. They
count against the account's quota. A device approved for the keybag removes a blob nothing refers
to any more with `DELETE /v1/sync/blobs/<sha256>`: `204` once the account no longer holds it, `404`
when it held none by that hash, `403` from a device not in the keybag. The server cannot read
envelopes, so it never removes a blob by itself: the devices do, and a device that refers to a blob
again first checks with `HEAD` that it is still there, uploading it again when it is not.

### 4.4 Reset

The account's owner may reset sync on the server's own pages, as when every device has left and the
recovery key is lost. The server then removes the account's keybag, scopes, items, approvals and
blobs, and sends `{"type": "sync.reset"}` on the account's sync stream. A device that gets it, or
finds the manifest's `keybag` null while it holds a key, forgets the key and its replica, and sync
starts over as on a new account: the first device to set it up makes a new keybag, and the others
ask it for approval.

## 5. Problem Reports

Types, limits and helpers live in [`src/reports.ts`](./src/reports.ts).

| Endpoint                             | Auth                                  | Purpose                                              |
| ------------------------------------ | ------------------------------------- | ---------------------------------------------------- |
| `POST /api/v1/reports`               | Bearer `access`, web session, or none | Submits a report (`multipart/form-data` or JSON)     |
| `GET /api/v1/reports`                | Bearer `access` or web session        | Lists the account's reports (`scope=all` for owner)  |
| `GET /api/v1/reports/<id>`           | Bearer `access` or web session        | Reads report detail, timeline and comments           |
| `GET /api/v1/reports/<id>/bundle`    | Bearer `access` or web session        | Downloads the private ZIP bundle (reporter or owner) |
| `POST /api/v1/reports/<id>/comments` | Bearer `access` or web session        | Posts a comment on the report                        |
| `PATCH /api/v1/reports/<id>`         | Owner only                            | Updates status, `issueUrl`, `fixedInVersion`, `note` |
| `DELETE /api/v1/reports/<id>`        | Reporter or owner                     | Deletes the report and its stored ZIP bundle         |

- Report IDs match `^SR-[A-Z0-9]{6}$` (excluding `0/O/1/I/L`).
- ZIP bundles are at most 50 MiB, with at most 500 entries and entry names of at most 260 characters;
  the server inspects the Central Directory without decompressing any member and rejects empty
  entry names, entry names over 260 characters, control characters (C0, DEL and C1), backslashes
  (`\`), absolute paths (leading `/`, `\`, or drive prefixes such as `C:`), and `..` path steps.
- An invalid or expired `Authorization` header on `POST /api/v1/reports` always answers `401`
  `{"error":"unauthorized"}` so signed-in clients refresh and retry; only requests with no
  `Authorization` header and no web session are accepted as anonymous (`accountId = "anonymous"`),
  which only maintainers (`role = "owner"`) may inspect or delete.

## 6. Game, protocol 1

The idle game runs on its own service and origin. `game.ts` holds every type and validator.

- **Tokens.** The account service issues them on the official cloud only:
  `POST /api/v1/game/token` with an access token and `{ kind }` (`daemon`, `app`, `ios` or `web`;
  `daemon` by default, `web` for the website's sessions) answers `{ token, expiresAt, expiresIn, url }`. The token is
  `g1.<payload>.<HMAC-SHA256>`, lives 15 minutes and carries the account id, the OAuth family id,
  the kind and the display name, never the email. `url` is the game service's base URL. A server
  without the game answers `503 game_not_configured`. Development game services also accept
  `dev.<account>.<kind>`.
- **Who talks to it.** A daemon connects over `WS /v1/stream` with a game token for its account
  and device. Apps and iOS connect the same way as viewers. `POST /v1/facts`, `POST /v1/actions`,
  `GET /v1/state`, `GET /v1/export` and `DELETE /v1/me` mirror the socket.
- **Merge preview.** `POST /v1/merge/preview` with a game token and `{ cardIds }`, the three ids a
  `merge` would take (`parseMergePreview`), answers `{ ok: true, before, after }`: the effective
  power now and after the merge (reflecting its compute cost, with the forged card in the first
  slot the three held and the other freed slots refilled from the bench as the merge does). It
  changes nothing and validates card eligibility and max tier without checking compute or material
  balances; an ineligible merge answers `409` with `{ ok: false, error }`.
- **Naming the hero.** `POST /v1/registration/ticket` with a game token answers
  `{ ticket, expiresAt, path }`; the client opens `<url><path>#ticket=<ticket>` in a browser, so the
  ticket stays out of request lines and logs. That page, served by the game service, reads `GET /v1/registration/session?ticket=` (or `POST` with
  `{ ticket }`) for `{ registered, hero }`, and sends `POST /v1/registration/complete` with
  `{ ticket, name, avatar }`. Names are 2 to 20 characters (`parseHeroNickname`), unique without
  regard to case together with a tag the service assigns; `avatar` is a `HeroAvatar` or omitted. A
  ticket lasts 15 minutes and is used up by a completed registration.
- **Leaderboard.** Authenticated with a game token (`Authorization: Bearer <game token>`):
  - `GET /v1/leaderboard?period=<day|week|month>&metric=<tokens|cache|thought|active|fleet>&limit=<1..100>`
    (`parseLeaderboardPeriod`, `parseLeaderboardMetric`, `parseLeaderboardLimit`; defaults `week`,
    `tokens`, `50`, clamped to `1..100`) answers `LeaderboardResponse`:
    `{ period, metric, generatedAt, cacheMinTokens, summary, entries, me }`.
    - `entries` contains ranked public rows for registered, unflagged, non-hidden players with at
      least one turn in the rolling window (`24h`, `7d` or `30d`). Each row carries an opaque
      12-character hex `id` (never the raw account id), `rank`, `isMe`, `hero`, `tokens`,
      `cacheHitRate`, `cacheQualified`, `activeMinutes`, `turns`, `okRate`, `sessions`,
      `mainHarness`, `fleet`, `workMix`, `topModels` and `plansCompleted`.
    - `me` reports `{ registered, flagged, hidden, rank, entry }` for the caller; when the player is
      hidden and has turns in the period, `rank` is `null` and `entry` carries `hidden: true` so
      private self-telemetry remains visible without appearing in `entries`.
  - `POST /v1/leaderboard/visibility` with `{ hidden: boolean }` (`parseLeaderboardVisibility`, body
    at most 1024 bytes) toggles whether the caller appears on public leaderboards and answers
    `200` `{ ok: true, hidden }`. Errors: `400` (`bad body` or `hidden boolean required`), `401`
    unauthorized, `404` (`registration required`), `413` (`body too large`), `429` (`slow down`).
  - On the official cloud console, `GET /api/v1/console/game/leaderboard` and
    `POST /api/v1/console/game/visibility` proxy these endpoints using a short-lived `web` game
    token.
- **Facts.** Only a daemon sends them. There are two kinds:
  - `turn`: work and waiting intervals, seconds per work kind, success, and token counts per model.
    The model name is `custom` unless it is in the public price snapshot.
  - `todo`: an opaque plan reference, its version and a step index.

  Facts never carry text, paths or ids that mean anything outside the account. Each has a unique
  `id` and a per-device `seq`. Past a daily quota of stored facts per account, further facts come back in
  `rejected` with the reason `fact quota`; drop them rather than send them again.

- **Frames from the service.** `hello`, `state`, `battle` (events in game time, computed live by
  the service), `notice`, `factsResult`, `commandResult` and `error`.
- **Close codes.** `4001`: the account's game data was deleted; do not reconnect. `4002`: the
  socket was idle too long. A token of kind `daemon`, which may send facts, is never issued to the
  website's sessions.
- **Commands** carry `actionId`, which makes them idempotent, `actor`, and optionally
  `expectedRevision`, which refuses a command made against a stale state. `Command` in `game.ts`
  is the full list:
  - loadout: `equipMain`, `equipAttackVfx`, `equipCard`, `unequipCard`, `swapSlots`,
    `reorderSlots`;
  - cards and the workshop: `merge`, `craftCard`, `applyPatch`, `salvageCard`, `salvageBulk`,
    `openTodoCrate`, `pickTodoCrate`, `buyShopChip`, `rerollShop`, `openPack`, `revealPack`,
    `pickPackCard`, `dustPack`, `claimBounty`;
  - weapon tuning: `tune { useSnapshot? }`, one attempt rolled on the service, from the player
    only. It fails with `tuning maxed`, `not enough sparks`, or `no snapshot` when `useSnapshot`
    asks for a snapshot that would help but none is held; a snapshot that cannot help is not
    spent;
  - battle and choices: `challengeBoss`, `retryPush`, `castUlt`, `setUltMode`, `pick`, `setPolicy`,
    `claim`;
  - runs (Hackathon and the Arcade Challenge): `runStart`, `runChoose`, `runPick`, `runBuy`,
    `runCoffee`, `runSkipFight`, `runSwapSlots`, `runSellSlot`, `runReroll`, `runAdvance`,
    `runShopAction`, `runMemory`, `runAbandon`;
  - `devAdvance`, on development services only.

  A command from the `agent` actor never mints or spends anything. A repeated `actionId` answers with the first
  result and the current state for a day after a command succeeded; failures are not kept.

- **State additions.** Fields added to `GameStateView` after protocol 1 shipped are optional, and
  older clients ignore them: `tuning` (`TuningView`: level, stars, sparks, snapshots, the next
  attempt's cost, rates and pity, the power multipliers, today's clears and the last roll; the
  service sets every number, the maximum multiplier included, so clients show them as sent),
  `power.tuningMultiplier`, and `legendaryPackChance` on each pack offer, the percent chance that
  the next pack of that kind holds at least one legendary. `packShop.acePity` counts Ace Packs
  since the last legendary.
