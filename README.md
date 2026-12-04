# store

**A paid Arweave blob store, and a worked example of putting any app behind the
TOON connector.**

```
   client ──── pays ────▶ connector ──── POST /store ────▶ store ──▶ Arweave
                          g.toon.store    (payment already      returns a
                          0.001 USDC       proven)              transaction id
```

## What this is

The **store** answers NIP-90 `kind:5094` jobs: hand it bytes, it uploads them to
Arweave via Turbo and returns the transaction id.

It is a plain HTTP server that knows nothing about payment. The **connector**
sits in front as the payment proxy — it meters the request, settles it on-chain,
and only then forwards the job over the local network. By the time anything
reaches this code, the money is already collected.

That split is the interesting part, and it is why this repo is worth reading
even if you never store a blob: **`deploy/` is a complete, working deployment**
of a paid service, and swapping the store for your own app is a three-line
change.

## The contract

Everything between the connector and your app is these two halves.

**The connector's side** — one route in `connector.toml`:

```toml
[[routes]]
prefix      = "g.toon.store"                # the ILP address clients pay
handler_url = "http://store:3300/store"     # your backend — the path is literal
price       = 1000                          # smallest unit of the token (0.001 USDC)
```

**Your side** — accept a POST, do the work, answer:

```
POST /store
{ "event": { ...a signed Nostr event... } }

→ 200 { "accept": true, "txId": "8ZWWEDIHqnGcsP0KSpdPeNIDvwR9G2ntZH7Y2Y5SoFE" }
```

The connector adds `X-TOON-Payer`, `X-TOON-Amount` and `X-TOON-Chain` headers
that it has already validated. Your backend **trusts them and does not re-check
them** — claim validation lives only in the connector.

The event signature *is* still verified here, but for integrity, not
authorization: it proves the request was not tampered with in transit.
Permission was settled upstream by the payment. See
[`src/store-backend.ts`](./src/store-backend.ts) — it is 210 lines, and it is
the whole seam.

## Job kinds

`kind:5094` is always on, and so is `kind:5095` — but only half of it. The
credential gates spending, not the kind: `op=prepare` composes an unsigned
transaction and needs no key, no RPC and no $ARIO, so it runs on any store.
`op=buy` spends the operator's money, so without
`ARNS_DVM_SOLANA_SECRET_KEY` it refuses by name and says the other op is
available.

| Kind | What it does | Enabled by | Source |
|---|---|---|---|
| **5094** | Arweave blob storage | always on | [`entrypoint-store.ts`](./src/entrypoint-store.ts) |
| **5095** | ArNS brokered name buy (`op=buy`) | `ARNS_DVM_SOLANA_SECRET_KEY` | [`arns-buy-handler.ts`](./src/arns-buy-handler.ts) |
| **5095** | ANT spawn composition (`op=prepare`) | always on | [`arns-ant-prepare.ts`](./src/arns-ant-prepare.ts) |

### kind:5095 has two ops

`op=buy` is the original job and stays the default, so a caller that sends no
`op` tag is unaffected. It wants a `processId`: the MPL Core asset pubkey of an
ANT the client already owns.

Which was the problem. Spawning an ANT costs ~0.012 SOL of rent, and a TOON
client holds ILP credit, not SOL — so `kind:5095` shipped with a precondition
none of its callers could satisfy. `op=prepare` closes that. The store composes
the spawn transaction, the **client** signs it, and the **gas station**
([`g.toon.gas`](https://github.com/toon-protocol/gas-station)) pays for it and
broadcasts it. Three parties, one transaction, and this store touches no key.

```
1. client -> gas station  quote (no draft)      -> feePayer
2. client -> store        op=prepare            -> unsigned draft transaction
3. client -> gas station  quote (with draft)    -> quoteId, recentBlockhash, maxLamports
4. client -> store        op=prepare + blockhash-> the final transaction
5. client                 signs mint + owner    (in place; never recompile)
6. client -> gas station  execute               -> co-signed, broadcast
7. client -> store        op=buy processId=mint -> the name is yours
```

Steps 2 and 4 are the same call — `recentBlockhash` is optional exactly so one
implementation serves both. Two rounds are needed because the gas station
requires a *signed* draft to price the job (an unpriced quote caps at 1,000,000
lamports, and this transaction costs ~12.2M), and then requires the executed
transaction to carry the blockhash *it* chose. A client that can patch 32 bytes
into a serialized message can skip step 4.

The transaction the store composes:

```
[0] ComputeBudget::SetComputeUnitLimit(400_000)
[1] System::Transfer   feePayer -> owner, 9_242_880 lamports
[2] MPL Core CreateV1  asset=mint  authority=owner  payer=feePayer
[3] ario_ant::initialize  owner=owner
```

Instruction [1] is not a convenience. `ario_ant::initialize` has no payer
account — its `owner` is the writable signer, so the ANT's three state PDAs are
debited from the *client*. `CreateV1` does have a payer slot, so the asset's
rent comes straight off the gas wallet. A zero-SOL client can only cover the
PDA half if the fee payer hands it the lamports in the same atomic transaction.

The ACL bootstrap is deliberately left out: ~61.4M lamports against a 20M
per-job ceiling, and its instructions put the payer in an ar.io slot the gas
station refuses outright. The ANT resolves without it — it just will not appear
in "ANTs I own" registry lookups until the client bootstraps it with its own
SOL, and that registry is an eventually-consistent index, not truth.

### The gas stations moved out

`kind:5096` (Solana fee-payer co-sign) and `kind:5098` (EVM ERC-2771 relaying)
now live in **[toon-protocol/gas-station](https://github.com/toon-protocol/gas-station)**.

They were never storage. This node sells bytes it bought in bulk from Turbo; a
gas station spends its own money, at whatever a chain charges that second, on a
transaction a stranger wrote. That is a different security posture, a different
thing to fund and monitor, and — as it turned out — a much smaller box. Sharing
an image meant every store deploy was also a gas-station deploy, and the two
had no reason to move together.

A client that was paying `g.toon.store` for a gas job wants `g.toon.gas` now.

## Run it locally

```bash
pnpm install
pnpm build
NODE_NOSTR_SECRET_KEY=$(openssl rand -hex 32) pnpm start
```

Then:

```bash
curl localhost:3400/health
# {"status":"ok","handlerKinds":[5094,5095],"jobsRecent":{...},"turbo":{...},...}
```

The store takes **one** Turbo credential: `STORE_TURBO_SOLANA_KEY`, base58 of
a 64-byte Solana secret key. It signs the ANS-104 data items and therefore
**owns** every upload, and its wallet's **$ARIO** is what a paid upload
spends — this is an ar.io app; its storage is bought in ar.io's own token.
With no key, an ephemeral one (rotating every restart, unfundable) still
serves the free tier.

Payment is **per upload, on demand** (store#128). With
`STORE_TURBO_MAX_ARIO_PER_UPLOAD` set, every upload takes the paid route, whatever
its size: the store prices the actual byte count, buys what the key's raw-pubkey
Turbo account (the one the bundler debits) is short of from the wallet's $ARIO,
and throws rather than spending above the ceiling. Setting the ceiling is the spend authorization. Unset, uploads
whose *signed* data item fits Turbo's 107,520-byte free ceiling rely on the
bundler's free allowance, which is finite (an exhausted signer gets a 402), and
above-ceiling uploads are refused by name before any bytes reach Turbo. There is
no background spender and nothing to monitor.

**One job carries at most 100 MiB of data** (104,857,600 bytes of the decoded
file). The store refuses a larger one with an error that names the cap, and
uploads nothing. A chunked job is refused at the chunk that takes its total
over the cap. The cap is a constant, not a setting. A ceiling that pays for a
job that size is worked out in [`deploy/.env.example`](./deploy/.env.example).

**A job too big for one packet arrives in chunks**, and the store holds them
in memory until the last one. Every chunk is paid for at the connector before
the store sees it, so the store's rules for a chunked job are written to refuse
early and by name:

- **Two time windows.** The store drops a job when no chunk has arrived for
  **120 seconds**, and **60 minutes** after its first chunk however steadily
  they arrive. Each chunk restarts the first window and nothing restarts the
  second. A chunk for a dropped job is refused with `Upload <uploadId>
  expired ... Start again with a new uploadId`; the store remembers a dropped
  uploadId for an hour so that it can say so.
- **A chunk sent again is safe.** The same `chunkIndex` with the same bytes
  gets the same answer again (`ack:<chunkIndex>`, or the transaction id if it
  was the chunk that finished the job) and is counted once. The same
  `chunkIndex` with different bytes is refused, and the job stays open with
  the first ones.
- **`STORE_MAX_ACTIVE_UPLOADS` jobs at once, 8 by default.** The first chunk
  of one more is refused with `Server busy`; send it again later. A chunk
  whose `uploadId`, `chunkIndex` or `totalChunks` is missing or out of range is
  refused as malformed and takes no place.
- **Paid uploads off means small files only.** With no
  `STORE_TURBO_MAX_ARIO_PER_UPLOAD`, a job is refused at the chunk that takes
  its signed size over the 107,520-byte free tier, with `Paid uploads are off
  on this store`. It is not taken whole and failed at the end.
- **An upload that fails says so.** The last chunk, like a single packet, is
  answered `T00` (HTTP 502) `Arweave upload failed`, followed by the reason when
  the store wrote it (the top-up would be over the ceiling, say). The chunks
  are gone by then: the caller starts again with a new uploadId.

**Size the memory for it.** Each held job can be 100 MiB, and a job being
assembled and uploaded briefly takes its size twice. Allow 100 MiB for every
job in `STORE_MAX_ACTIVE_UPLOADS`, as much again for the ones finishing at the
same moment, and about 200 MB for the process: roughly 1 GB in ordinary use at
the default of 8, and 1.9 GB at worst. On a smaller box, lower the setting.

**What a caller pays is the connector route's `base` and `per_kib`**, charged
on every packet: `base + per_kib × ceil(payload_len / 1024)`. What an upload
costs you grows with its size, so `per_kib` has to cover Turbo's price per
byte. [`deploy/README.md` § Pricing](./deploy/README.md#pricing) has the sum
and an example price that covers a 100 MiB upload.

There is no connector in this loop — you are talking to the backend directly,
which is exactly what the connector does once it has been paid.

### With Devbox

[Devbox](https://github.com/jetify-com/devbox) pins Node 22 and pnpm 8.15.x to
the versions CI uses:

```bash
devbox shell
devbox run build && devbox run test
```

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `NODE_NOSTR_SECRET_KEY` | *required* | This node's Nostr identity (64 hex chars) |
| `HANDLER_PORT` | `3300` | The job backend the connector proxies to |
| `BLS_PORT` | `3400` | Health endpoint |
| `STORE_TURBO_SOLANA_KEY` | *(free tier)* | Base58 Solana secret key: the one Turbo credential; signs and owns uploads, pays in $ARIO |
| `STORE_TURBO_MAX_ARIO_PER_UPLOAD` | *(paid route off)* | Per-upload $ARIO ceiling for on-demand funding; setting it turns paid uploads ON. `deploy/.env.example` gives a value that pays for a 100 MiB job |
| `STORE_MAX_ACTIVE_UPLOADS` | `8` | Unfinished chunked jobs held at once; each can hold 100 MiB in memory |
| `STORE_TURBO_SOLANA_NETWORK` | `mainnet` | Which Solana network (and $ARIO mint) paid uploads spend on; mismatch with the gateway refuses to start |
| `STORE_TURBO_SOLANA_GATEWAY` | *(SDK default)* | Solana RPC for the $ARIO path; `devnet` requires one naming a devnet RPC |
| `STORE_CONFIG_JSON` / `STORE_CONFIG_PATH` | — | Full config as JSON, in place of the variables above |
| `LOG_LEVEL` | `info` | |

None of these is a price. What a job costs is the connector route's `price`
(`base` and `per_kib`), and `/health` reports no price. `FEE_PER_JOB` and `KIND_PRICING_<kind>` used
to set an advertised one: for this release the store still accepts them, does
nothing with them, and logs one warning at boot naming each one set. The next
release removes them, so delete them from your environment now.

`kind:5095`'s credential is listed in
[`deploy/.env.example`](./deploy/.env.example), which documents it and how to
generate it. It is treated as a secret: never logged, and deleted from
`process.env` after boot.

## Deploy it

[`deploy/`](./deploy) is the real thing — the six containers the TOON devnet
store box actually runs, not a sketch of them. `./bootstrap.sh` on a fresh
Ubuntu host is the entire install.

Updates are unattended: a green merge to `main` publishes
`ghcr.io/toon-protocol/store:release`, and Watchtower recreates the container
within about a minute.

**The connector half moves differently, and also on its own.** It is an
immutable pin in `deploy/docker-compose.yml` — a `rust-sha-` build or a
`rust-<release handle>` — so Watchtower has nothing to follow for it. What
moves it is a connector **release**: one human dispatch in the connector repo,
after which
[`.github/workflows/adopt-connector-release.yml`](.github/workflows/adopt-connector-release.yml)
notices within half an hour, **renders this bundle's `connector.toml` and boots
the candidate image against it**, and only then opens and auto-merges the pin
bump. A build that refused a key by name or newly required one fails that gate
and no pull request appears — connector ADR 0041's Decision 1, asked at the one
moment the candidate and this node's config are in front of the same machine.

Once merged the box applies it within five minutes:
[`deploy/auto-apply.sh`](deploy/auto-apply.sh) on a systemd timer
fast-forwards `main`, re-renders, brings the compose project up and requires
the connector to come back **healthy**. It is pull-based deliberately — no CI
job anywhere holds SSH into a node (connector ADR 0068) — and it refuses to
touch a box whose working tree is dirty. Install it once per box; see
[`deploy/README.md`](deploy/README.md) § "Following connector releases".

## Develop

```bash
pnpm build       # esbuild bundle of src/ (dependencies stay external)
pnpm test        # vitest
pnpm typecheck
pnpm lint
```

Tests live beside their source as `src/*.test.ts` and are of three kinds:
unit tests per handler; one end-to-end protocol test
(`kind-5094-encrypted-artifact.test.ts` — real events, real HTTP, real signature
verification, stubbed only at the network edge); and
`deploy-bundle-guard.test.ts`, which is not a unit test at all but a set of
lint-like assertions that the committed deployment still says what the
deployment means.

**Tests never make live-chain calls.** The network is stubbed at the edge, always.

## The on-chain ids

Deliberately not tabulated here — they rotate, and a table in a README rots
silently. Read them from the source that cannot:

- **ar.io program ids** — the `@ar.io/sdk` exports (`ARIO_*_PROGRAM_ID`), which
  `src/arns-buy-handler.ts` resolves at runtime.
- **The connector's settlement addresses** — the live `kind:10032` announce, or
  `GET /ilp/identity` on a running node.
- **What this deployment pins** — `deploy/connector.toml.template`, which is the
  only place in this repo that hardcodes an address, because it is a
  deployment, not documentation.

TOON has **no mainnet deployment**. Everything here is devnet or testnet.

## How this fits together

The store is one repo of the **TOON Protocol** — pay-to-write Nostr over
Interledger.

- **[connector](https://github.com/toon-protocol/connector)** — the payment
  engine that runs in front of this. Claim validation lives there and only
  there.
  The shared vocabulary and ADRs live there too.

This repo publishes no npm package. It is a container:
`ghcr.io/toon-protocol/store`.
