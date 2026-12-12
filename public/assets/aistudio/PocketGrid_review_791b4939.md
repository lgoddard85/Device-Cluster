# PocketGrid — Code Review & Bug Test

Reviewed: `pocketgrid-dec-12-2026-3-41-20-pm_0_z0kb.zip` (68 files, ~1.7 MB), extracted to `~/workspace/pocketgrid/source/`. Original zip untouched. Review only — no code was changed.

## What PocketGrid is and how it works

PocketGrid is an installable PWA (React 19 + Vite + Tailwind) plus a Node coordinator (`server.ts`, Express + `ws`, ~710 lines) that pools CPU across devices. One device (realistically the Chromebook) runs the coordinator; phones/Chromebook open the page, register as nodes over a WebSocket, and spawn a pool of Web Workers (`src/workers/computeWorker.ts`) sized by a thread slider. Anyone in the "cluster room" (a code like `HOME-GRID`, passed in the share URL `/?cluster=CODE`) can submit one of five programs from ProgramStudio:

- **Mandelbrot tiles** — image split into tiles (default 960×640, 64px tiles = 150 chunks), rendered live on a canvas with per-node ownership colors.
- **Prime search** — integer range split into chunks, trial-division primality (despite the "sieve" name).
- **Monte Carlo π** — xorshift32 dart throws, deterministic per-chunk seeds.
- **SHA-256 prefix miner** — pure-JS SHA-256 nonce search.
- **Custom JavaScript** — user-written `mapChunk(chunkIndex, totalChunks, params)` executed via `new Function` inside a Web Worker on **every** connected device, results reduced server-side (numeric fields summed).

Job lifecycle: client sends `job:submit` → server chunks it (`src/shared/scheduler.ts:createChunksForJob`) → `scheduleClusterWork` assigns chunks to nodes weighted by threads × a throughput score, up to each node's thread cap → workers compute → `chunk:complete` → server aggregates (`aggregateJobResult`) and broadcasts state. Node disconnect/power-pause reclaims in-flight chunks back to the pending queue. That's the solid core, and it genuinely works.

Around that core is a discovery/pairing layer: each client generates ECDSA + ECDH P-256 keys (`src/shared/p2pCrypto.ts`), signs a discovery beacon, and the server relays beacons between sockets it groups by subnet. Peers see each other's fingerprint and a 6-digit SAS code derived from ECDH; "Connect Peer" sends a pair request; accepting it (a) switches the accepter into the requester's cluster room and (b) opens a WebRTC DataChannel that is used **only for ping/pong RTT** — no compute ever flows peer-to-peer. The coordinator also hand-rolls mDNS (`server/mdns.ts`, raw UDP/DNS packet building) to advertise `_pocketgrid._tcp.local`, and there's a "Add Local Peer" button that spawns simulated Android peers (extra WebSocket + 2 workers each) on the same device for demo/testing.

UI: ClusterOverview (KPIs + node table), ProgramStudio, JobsView (progress, results, contribution table, Mandelbrot canvas), PairView (discovery, share link, install guide), NodeControlsPanel (rename, power mode active/charging-only/paused, thread slider, battery, screen wake lock). PWA via vite-plugin-pwa (autoUpdate, precached shell, manifest + maskable icons).

## What I actually ran vs. static-only

- ✅ **Tests**: all 13 unit tests pass under `bun test` (kernels, scheduler, p2pCrypto, mdns — 171 ms).
- ✅ **Typecheck**: `tsc --noEmit` clean (note: `strict` is off in tsconfig).
- ✅ **Production build**: `vite build` succeeds; 306 KB JS (91 KB gzip), PWA precache 16 entries / 354 KB.
- ✅ **Server boot**: coordinator starts (via `tsx`, production mode), `/api/health` and `/api/discovery/status` respond, mDNS reports `multicast-active`.
- ❌ **`npm start` is broken**: `node server.ts` crashes immediately with `ERR_MODULE_NOT_FOUND` (extensionless imports like `./server/mdns`). Same reason plain `node --test` can't run the test files. There is no `test` script in package.json at all — tests only run under bun or tsx.
- ⚠️ Everything else below is static analysis of the ~6,100 lines of source, tracing the real flows. No browser/device testing was done, so Android/ChromeOS behavior (worker throttling, wake lock, install prompts) is assessed from platform rules, not observed.

---

## Bugs

### Critical

**C1. Anyone who can reach the coordinator can run arbitrary JavaScript on every connected device.** There is no authentication anywhere on the WebSocket (`server.ts:283-285`): connect, send `node:register` with cluster `HOME-GRID` (the guessable default), send `job:submit` with `programKind: 'custom-js'` and any code — the server dispatches it to all nodes, where `computeWorker.ts:44` runs it via `new Function`. A Web Worker has no DOM, but it *can* `fetch()`, open WebSockets, use IndexedDB/Cache Storage for the origin, and burn CPU/battery indefinitely. On a trusted home LAN this is "working as designed"; the moment the coordinator is reachable beyond that — port-forward, tunnel, or an AI Studio/Cloud Run deployment URL (metadata.json + README suggest exactly that hosting) — it's remote code execution into every phone that has PocketGrid open. The pairing crypto does not gate job submission at all.

**C2. No chunk timeout — one hung worker hangs the job forever.** `assignedAt` is recorded (`server.ts:231`) and never read. A custom-js infinite loop, a frozen background tab, or a phone that sleeps mid-chunk holds its chunks permanently: job stuck at e.g. 148/150, no error, no reassignment, and that worker thread is lost until page reload. Related holes feeding the same hang: worker `onerror` never reports which chunk died (`useClusterClient.ts:415` — the client doesn't track chunk-per-worker), and shrinking the thread slider `terminate()`s busy workers mid-chunk (`useClusterClient.ts:427`) without telling the server.

**C3. Server-side parameter clamps are missing where it matters.** ProgramStudio validates ranges, but the server is the trust boundary and `createChunksForJob` only clamps *some* fields. Prime `rangeEnd`, Monte Carlo `totalSamples`, and hash `maxNonces` have **no upper bound** server-side (`scheduler.ts` prime/monte-carlo/hash branches). A raw ws client (or a typo'd future UI) can submit `rangeEnd: 10^12` and every worker trial-divides for geological time — indistinguishable from C2's hang, and cancel doesn't stop already-running workers.

### Major

**M1. Chunk results aren't tied to the assignee.** `chunk:complete` (`server.ts:554-564`) checks only that the chunk is in-flight — not that `inFlight.nodeId === boundNodeId`. Any room member can complete any chunk with fabricated data (fake prime counts, fake hash "match"), get credited in the contribution table, and the real assignee's `inFlightChunks` is never decremented, permanently shrinking its capacity until reconnect. Same for `chunk:error` — anyone can fail anyone's job (see M2).

**M2. One chunk error fails the entire job, with no retry.** `chunk:error` (`server.ts:650-666`) marks the job `failed`, discards all pending chunks, and doesn't release other nodes' in-flight counts. One transient worker hiccup (or one buggy custom-js chunk) nukes a 150-tile render at tile 149. Late completions keep mutating the failed job's counters/contributions afterward, so the progress bar moves under a "Failed" label.

**M3. Duplicate nodeId eviction.** Node identity is a self-chosen string. If the same `nodeId` registers on a second socket (two tabs share sessionStorage? no — per-tab; but reconnect-before-old-socket-closes is the classic case, plus deliberate spoofing), `room.nodes` is overwritten and `inFlightChunks` reset to 0 while chunks are still assigned to that ID → over-assignment. When the *old* socket finally closes, its close handler (`server.ts:679-680`) reclaims all chunks for that nodeId and deletes the node entry — evicting the live connection, whose subsequent completions are silently dropped (`nodeEntry` lookup fails). The live device looks connected but does no work and receives none.

**M4. Malformed messages can crash the coordinator.** The ws message handler is `async` with no try/catch around dispatch; unhandled rejections kill Node. Easy triggers: `node:register` with `name: 123` → `(name || 'Device Node').slice` throws (`server.ts:~336`); `job:submit` with `params: null` → `createChunksForJob` throws; `discovery:announce` with non-string `name` → `p.name.slice` throws. One packet from anyone on the LAN = coordinator down, all jobs lost (state is in-memory only).

**M5. Headline features silently die on a LAN IP.** Service workers/PWA install, `crypto.subtle`, and Wake Lock all require a *secure context* (HTTPS or localhost). Served as `http://192.168.x.x:3000` to phones — the natural way to run this — there is no install, no offline shell, identity generation throws and is swallowed (`useClusterClient.ts:162-170`), so no beacons/pairing/SAS at all, and no wake lock. The UI doesn't detect or explain this; PairView just shows an empty discovery list forever. This needs either an HTTPS story (self-signed/mkcert/Tailscale) or honest in-UI detection.

**M6. Pairing identity is ephemeral.** Keys are generated fresh on every page load and never persisted (`useClusterClient.ts:162`). Fingerprint changes every reload, so "verified peer" trust and SAS comparison prove nothing across sessions — a device is a stranger every time it reopens the app. Private keys are also generated extractable (`p2pCrypto.ts:77,82`), unnecessary risk if ever stored/exported.

**M7. Beacon signature doesn't cover the ECDH key; no replay protection.** `canonicalBeaconString` (`p2pCrypto.ts:50-61`) signs nodeId/name/platform/cores/clusterId/fingerprint/autoApprove/timestamp — but **not `ecdhPublicJwk`**. Anyone relaying or replaying a beacon can substitute their own ECDH key and the signature still verifies; the SAS the victim computes is then with the attacker. The server also never checks beacon `timestamp` freshness (`server.ts:360+`), so a captured beacon replays forever, and `discovery:announce` unconditionally overwrites `activeSocketsByNodeId[p.nodeId]` (`server.ts:387`) — pair requests and RTC signals for the victim get routed to the replaying socket. SAS comparison out-of-band would catch the key swap, but auto-approve (M8) skips even that.

**M8. Auto-approve + cluster-switch side effect.** With "Auto-approve same-network peers" on, any pair request is accepted sight-unseen and the device **switches into the requester's cluster** (`useClusterClient.ts:657`, `:900`) — i.e., starts executing that cluster's jobs, including custom-js. Even manual accept hides this: the banner says "connect via WebRTC P2P to cluster X," not "leave your cluster and run their programs." Combined with C1, pairing is currently security theater with a real downside.

**M9. Unbounded memory growth, server and client.** Server never evicts jobs: `room.jobs` grows forever, each retaining `completedResults` and, for Mandelbrot, every tile's RGBA as a JSON number array (`server.ts:614`) — one default render is 150 tiles × 16,384 numbers ≈ 2.5M numbers retained per job, forever. Clusters and their rooms also never expire. Client-side `tilesByJob` accumulates every tile of every job viewed (`useClusterClient.ts:103`) with no cap. A long-running coordinator on a Chromebook will slowly eat RAM.

**M10. Tile transfer is ~4× fatter than it needs to be, and unvalidated.** Tiles travel as JSON `number[]` broadcast to *every* node: a 64×64 tile is ~57 KB of JSON for 16 KB of pixels; a default render pushes ~8.6 MB per connected device. Worse, tile payloads aren't shape-checked — a buggy/malicious node can send a giant `rgba` array (ws `maxPayload` is unset, default 100 MiB) and the server faithfully stores and rebroadcasts it. On the client, `MandelbrotCanvas` marks a tile drawn *before* `imgData.data.set(tile.rgba)`, so a length mismatch throws inside the effect, that tile is permanently skipped, and remaining tiles in the batch don't draw until the next update.

### Moderate

- **Chunk can be silently dropped in the scheduler** (`server.ts:219-221`): chunk is `shift()`ed off pending, then `continue` if the chosen node's socket isn't OPEN — chunk lost, job can never reach `totalChunks`, hangs one short. Narrow window (socket CLOSING but node still in map), real consequence.
- **`inFlightChunks` accounting drifts.** Cancel decrements all holders; their late completions decrement *again* (guarded at 0, but steals credit from a newer assignment → server over-assigns past cap). Pause/charging reclaim + late completion credits the paused node and leaks the reassigned node's slot (M1's cousin). Re-register resets the counter to 0 mid-flight (M3).
- **First job hogs the cluster.** `scheduleClusterWork` drains jobs in submission order; a second job gets zero chunks until the first finishes or nodes idle. No interleaving/fairness.
- **Throughput score is duration-only and self-reported.** `updateThroughputScore` rewards fast *chunk completion* regardless of chunk size (a node fed tiny tiles looks 4× faster) and trusts client-reported `durationMs`. Missing/NaN `durationMs` poisons the score to NaN, after which `loadRatio` comparisons are always false and the node is silently never selected again; `avgChunkMs` goes NaN too.
- **Stale client queue.** `chunkQueueRef` is never cleared on disconnect or cluster switch. After reconnect, workers still chew pre-disconnect chunks (server already reclaimed/reassigned them → duplicate execution, completion credited to whichever copy lands first, other node's slot leaks). After a cluster switch, old-cluster chunks execute and report into the new room (dropped server-side, wasted battery).
- **Silent send failures.** `submitJob`/`cancelJob`/node updates while disconnected are dropped by `sendWs` with no feedback — user taps "Run on Cluster," form accepts, nothing happens, no error.
- **Discovery handler races and churn.** `discovery:peers` handling is async (verify + SAS-derive per peer) with no sequencing — overlapping broadcasts can resolve out of order and resurrect stale peer lists. Every announce re-verifies every peer's ECDSA signature and re-derives every SAS on every phone; fine at 3 devices, wasteful at 10.
- **Subnet grouping is spoofable and coarse.** `resolveSubnetGroup` trusts `x-forwarded-for` (`server.ts:71`) — any client can claim any subnet, defeating discovery isolation; meanwhile all RFC1918 addresses collapse into one `local-lan` group, so on a real LAN there's no isolation to defeat. Behind a tunnel/proxy, everyone looks local.
- **mDNS oversells and underdelivers.** Browsers cannot do mDNS — only the coordinator advertises, and phones still need the coordinator's IP to load the page in the first place. The broadcaster never *answers* queries (only announces every 10 s), hardcodes `clusterId: 'HOME-GRID'` in the TXT record (`mdns.ts:318`) regardless of actual cluster, uses a constant fake fingerprint `'COORDINATOR-LAN'` (`server.ts:254`), picks the first non-internal IPv4 (may be a VPN/virtual adapter), joins multicast on the default interface only, sends no goodbye packet, and discovered mDNS peers are never connected to — the list is display-only. Mode name `unicast-fallback` implies a mechanism that doesn't exist. UI copy claiming "Browser PWAs use LAN mDNS" (PairView footer) is false.
- **Simulated peers inflate the truth.** "Local Android Peer" nodes claim Android/4 cores/6 GB/92% battery/charging and are indistinguishable in ClusterOverview's device table and KPIs (`isLocalPeer` is never rendered there). "Connected Devices: 5" may mean 1 real device + 4 simulations. Spawning is unbounded — each adds 2 workers beyond the thread slider, oversubscribing the CPU it's meant to benchmark.
- **Charging-only can brick a node.** Eligibility requires `isCharging === true`; where the Battery API is unavailable (iOS Safari, Firefox), `isCharging` stays `null` and the node *never* accepts work in charging-only mode while the UI says "Waiting for charger."
- **No heartbeat.** Neither ws ping/pong nor client keepalive; half-open connections (phone sleep, Wi-Fi roam) leave ghost nodes "Ready" in the table receiving chunk assignments into the void (compounds C2). `lastSeenAt` is tracked but never used for expiry.
- **Hash-search chunk indices can exceed the chunk count.** When `chunks` > nonce space/step, trailing chunks are skipped but keep their original indices, so `chunkIndex` can be ≥ `totalChunks`. Completion counting still works, but it's a landmine for any index-based bookkeeping.
- **Custom-js contract gaps.** Async `mapChunk` returns a Promise → `postMessage` throws DataCloneError → cryptic chunk error. No size cap on returned data. Aggregation headline picks the *first* numeric field in insertion order — arbitrary for multi-field outputs. `aggregateJobResult` also `sort()`s the caller's results array in place.
- **REST endpoints unauthenticated**: `/api/clusters/:id/jobs/:id/tiles` and `/api/discovery/status` leak job tiles and network info to anyone who can reach the port. Minor next to C1, same root cause.

### Minor

- Prime kernel is trial division, not a sieve — correct results, ~50–100× slower than a segmented sieve at the 15M max range.
- SHA-256 kernel allocates `TextEncoder`/`Uint8Array`/`DataView`/`Uint32Array(64)` per hash; hoisting would roughly double miner throughput.
- Monte Carlo seeds (`104729 + i*7919`) give correlated xorshift streams across chunks; deterministic reproducibility is nice, seed spacing could be better (hash the chunk index).
- ProgramStudio ignores `field.step` (hardcodes `step={1}`); preset ranges and server clamps disagree (UI width max 1600, server 1920).
- Fingerprint is 48 bits of SHA-256 (6 bytes) — fine for eyeballing, weak as an identity anchor; display truncation should not be the stored identity.
- WebRTC glare: simultaneous pair requests → both sides offer, no polite-peer rollback, `setRemoteDescription(offer)` throws and is swallowed → stuck "connecting" until relay fallback. Relay status is declared after a 2.5 s timer even if no pong ever returns — the UI can claim "WS Relay" connectivity that doesn't exist. Any node can ping any node and flip its status; pair-response/rtc-signal have no subnet or pairing checks.
- `loadTilesForJob` marks a job fetched before the fetch succeeds — a failed/partial fetch is never retried.
- JobsView "Completed" filter hides failed/cancelled jobs; auto-select-first-job can briefly select the previous job after submit.
- Export hygiene: zip ships `.aistudio/` session screenshots (1.2 MB of the 1.7 MB) and `dev-dist/` service-worker artifacts; `package.json` name is still `react-example`, version `0.0.0`; README is AI Studio boilerplate telling users to set a `GEMINI_API_KEY` that no code reads; `metadata.json` claims `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API` but `@google/genai` is never imported (nor are `motion`, `dotenv`, `autoprefixer` — dead dependencies; `dotenv` isn't even loaded, so `.env` does nothing). No secret values were found in the zip — `.env.example` is a placeholder, and since Gemini is never called, there's no key to leak to clients. The capability claim should still be removed so the platform doesn't inject a real key into an app that doesn't need it.
- `clean` script removes `server.js`, which no build produces; production run story (build client + run server how?) is undocumented and, per `npm start`, broken.
- tsconfig has no `strict`; several `as` casts paper over wire-format trust. No ESLint config despite the `lint` script name (it runs tsc).

---

## Security summary

The crypto primitives are chosen well (ECDSA P-256 beacons, ECDH SAS, DTLS DataChannel) but they currently protect a side channel (ping/pong) while the main channel — job submission and chunk results — has **no authentication, no authorization, and no input validation**. Concretely:

| Question | Answer today |
|---|---|
| Who can pair? | Anyone who can reach the coordinator and announce a beacon; auto-approve accepts without human/SAS check. |
| Who can join a cluster and submit jobs? | Anyone who knows/guesses the cluster code (default `HOME-GRID`, also in the share URL). No token, no password. |
| Who can run code on my devices? | Anyone above, via `custom-js` → `new Function` in workers on all nodes. |
| Who can fake results / kill jobs? | Any room member (no assignee check on complete/error). |
| Is p2pCrypto sound? | Primitives yes; protocol no — ECDH key unsigned (substitutable), beacon replayable (no freshness), identity ephemeral (new keys every load), fingerprint 48-bit, private keys extractable. Encryption: DataChannel is DTLS-encrypted by WebRTC, but carries only pings; all compute traffic is plaintext ws (fine on LAN, exposed if the coordinator is ever remote). |
| mDNS spoofing? | Trivial — unauthenticated by design, constant fake fingerprint, hardcoded cluster. Anyone on the LAN can advertise a fake PocketGrid coordinator; a user who manually connects there joins the attacker's cluster. |
| Secrets? | None in the zip; Gemini key never used/read. Remove the capability claim + dead deps anyway. |

Threat model that makes this OK: coordinator only on a trusted home LAN, never port-forwarded/tunneled/hosted publicly, cluster code changed from default. The review's fix list assumes Levi wants it robust beyond that.

## Tests & tooling

- 13 tests across 4 files, all passing under `bun test`. Coverage is the pure core: kernel correctness (incl. NIST SHA-256 vector), scheduler partitioning/aggregation/eligibility, beacon sign/verify + tamper rejection, SAS symmetry, mDNS packet round-trip. Good choices — these are exactly the parts that must not regress.
- Gaps: zero tests for `server.ts` job lifecycle (assign/complete/error/reclaim/cancel — where M1/M2/M3 live), none for `useClusterClient`, none for malformed-input handling. The tamper test checks name/cluster changes but not ECDH-key substitution (M7 would have been caught).
- No `test` script; plain `node --test` fails on extensionless imports; `npm start` crashes the same way. `dev` (tsx) works. Fix is small: add `"test": "tsx --test src/**/*.test.ts server/*.test.ts"` (or `bun test`), and make `start` use tsx or bundle the server with esbuild (already a devDependency). Enable `strict` in tsconfig and fix what falls out — expect a handful of null-checks in the ws handlers, which are precisely the M4 crash sites.

---

## Improvement suggestions

### Fix first (correctness & safety)

1. **Gate the cluster with a join token; make custom-js opt-in per device.**
   How: coordinator generates/accepts a random token (env `POCKETGRID_TOKEN` or printed at startup); share link carries it in the URL fragment (`#token=…`, not sent to servers/logs); client includes it in `node:register`; server rejects register/submit without it. Separately, add a per-device "Allow remote custom code" toggle (default off) — nodes that haven't opted in reply `chunk:error: custom-js disabled` (or better, server doesn't assign custom-js chunks to them; add `acceptsCustomCode` to registration). Files: `server.ts` (verify), `types.ts` (register payload), `useClusterClient.ts` (read fragment, toggle state), `NodeControlsPanel.tsx` (toggle), `PairView.tsx` (link). Effort: medium. This single change defuses C1.

2. **Chunk timeout + bounded retry + assignment tokens.**
   How: server interval (5 s) sweeps `inFlight` for `now - assignedAt > max(30s, 4 × node.avgChunkMs)` → requeue chunk with `attempts++`; fail job only after 3 attempts. Add `assignmentId` (uuid) to `chunk:assign`; `chunk:complete/error` must echo it; stale completions ignored. Client watchdog: track chunk-per-worker + start time; if a worker exceeds e.g. 120 s, `terminate()` + respawn it and send `chunk:error`. Files: `server.ts`, `types.ts`, `useClusterClient.ts`, `computeWorker.ts` (echo assignmentId). Effort: medium. Defuses C2 and most hang modes.

3. **Requeue on chunk error instead of failing the job** (same attempts counter as #2; only fail when a chunk exhausts retries, and then release other holders' in-flight counts). Files: `server.ts` chunk:error branch. Effort: small. Fixes M2.

4. **Validate every ws message server-side.** Type-check fields before use (name/title strings, params object), clamp params to preset maxima (prime rangeEnd ≤ 15M, totalSamples ≤ 100M, maxNonces ≤ 2M, customCode ≤ 64 KB), set `maxPayload: 1_048_576` on the WebSocketServer, validate tile shape (`rgba.length === pxWidth*pxHeight*4`, dims within job meta), sanitize `durationMs` (finite, 1…600k), rate-limit job:submit per node. Wrap the whole dispatch in try/catch so one bad packet can't kill the process. Files: `server.ts`, maybe a `validate.ts`. Effort: medium. Fixes C3, M4, half of M10.

5. **Assignee check on complete/error**: `if (inFlight.nodeId !== boundNodeId) return;` (with assignment tokens from #2 this becomes exact). Effort: trivial. Fixes M1.

6. **Secure-context detection + HTTPS path.** Client: if `!window.isSecureContext`, show a banner naming what's disabled (install, pairing crypto, wake lock) and how to fix it. Docs: add a README section — run coordinator on Chromebook, reach it via `https://` with a locally-trusted cert (mkcert) or Tailscale Serve; never expose the port publicly. Effort: small (banner) + docs. Fixes M5's silence.

7. **Persistent identity + signed ECDH + beacon freshness.** Store keys in IndexedDB as non-extractable `CryptoKey`s (structured-cloneable), generate once. Add `ecdhPublicJwk` (and its fingerprint) to `canonicalBeaconString`. Server rejects beacons with `|now - timestamp| > 5 min` and only accepts `discovery:announce` whose nodeId matches the socket's registered/bound nodeId. Files: `p2pCrypto.ts`, `useClusterClient.ts`, `server.ts`. Effort: medium. Fixes M6, M7. (Protocol change — old beacons invalid; fine pre-1.0, note it in the prompt.)

8. **Fix run/test scripts + strict mode.** `"start": "tsx server.ts"` (or esbuild-bundle server to `dist-server.js` and `node` that), `"test": "tsx --test …"`, remove `clean`'s phantom `server.js`, rename package to `pocketgrid`, drop dead deps (`@google/genai`, `motion`, `dotenv`, `autoprefixer`) and the Gemini capability in metadata.json, gitignore `.aistudio/` + `dev-dist/`. Effort: small.

9. **Evict state.** Server: keep last ~25 jobs per room; drop `mandelbrotTiles`/`completedResults` for jobs older than the newest few (tiles endpoint then 404s gracefully); delete empty rooms. Client: cap `tilesByJob` to the 3 most recent jobs. Effort: small. Fixes M9.

10. **Worker-pool bookkeeping.** Track `{chunk, startedAt}` per worker; on thread-count shrink, mark excess workers "retiring" and terminate only when idle; `onerror` → send `chunk:error` for its chunk + respawn. Clear `chunkQueueRef` on disconnect/cluster-switch. Surface send failures (`submitJob` returns boolean; UI toasts "not connected"). Effort: medium.

### Performance & scheduling

11. **Binary tiles.** Send tile RGBA as base64 (≈22 KB vs 57 KB) or binary ws frames with a small header; client `Uint8ClampedArray.from(atob(...))`. ~3–4× less LAN traffic and JSON parse cost on phones. Effort: small-medium.
12. **Guided self-scheduling / smaller tail chunks.** In-flight cap = threads means a slow phone can hoard 4 chunks at job end while the Chromebook idles. Cap in-flight at `min(threads, 2)` per node for large jobs, or split the last 20% of chunks finer. Also interleave jobs round-robin instead of strict FIFO. Effort: small-medium (`scheduler.ts` + `scheduleClusterWork`).
13. **Real segmented sieve** for primes (per-chunk sieve with base primes to √end): 50–100× faster, raises feasible range to 10^9. **Allocation-free SHA-256 inner loop** (hoist buffers, reuse `w` array): ~2× miner. **Seed Monte Carlo via hashing chunk index** for decorrelated streams. Effort: small each, all in `kernels.ts`, tests already pin correctness.
14. **Score nodes by work rate, not chunk rate**: normalize `durationMs` by chunk size (samples/tiles/nonces per chunk) so weights mean something across programs; clamp/ignore absurd self-reports. Effort: small.

### UX & honesty

15. **Label simulated peers everywhere** ("simulated" badge in node table, excluded or footnoted in KPIs) and cap spawns (e.g. 4). Effort: small.
16. **Tell the truth in copy**: pairing banner states the cluster switch; PairView footer drops the mDNS-in-browser claim; relay status only after a pong; auto-approve renamed to what it does ("Auto-join requesters' clusters") or removed. Effort: small.
17. **QR code for the join link** (token included) — pointing a phone camera beats typing an IP. Any tiny QR lib or hand-rolled. Effort: small.
18. **Job ETA + per-node sparkline** from existing throughput data; elapsed timer while running (currently only shown after completion). Effort: small.

### New capability ideas that fit

19. **Heartbeat + node health**: ws ping/pong every 15 s, expire nodes after 45 s silence, show RTT/last-seen; auto-pause on `visibilitychange` hidden (with reclaim) so a pocketed phone doesn't stall jobs. Effort: medium.
20. **Result verification mode**: for deterministic kernels, duplicate 5–10% of chunks to a second node and compare; flag mismatches. Makes fake-result attacks (M1) detectable even before auth lands. Effort: medium.
21. **Persistence**: job history + results in IndexedDB on the submitting device; coordinator snapshot to a JSON file so a restart doesn't wipe the session. Effort: medium.
22. **More kernels in the same mold**: raytraced tile renderer (reuse Mandelbrot pipeline), matrix-multiply blocks, image convolution filters on an uploaded photo (tiles again), n-body steps, sort/benchmark suite. Each is a preset + kernel + aggregator — the architecture already supports it. Effort: small-medium each.
23. **Actually use the DataChannel**: once pairing is trustworthy (fix 7), dispatch chunks peer-to-peer when the coordinator is the bottleneck, or use it for tile gossip. Big lift; only worth it after auth/identity. Effort: large.

---

## Paste-ready AI Studio prompts

Run these one at a time, in order, sending the resulting zip back for review after each. Each is scoped to keep the app working throughout.

### Prompt 1 — Safety round (auth + validation)

```
PocketGrid hardening round 1 — access control and input validation. Keep all
existing features and UI. Constraints: do not break the pairing/discovery
protocol; keep the 13 existing unit tests green and add tests for new logic;
report any build errors instead of working around them silently.

1. Cluster join token: the server reads POCKETGRID_TOKEN from env, or
   generates a random 16-char token at startup and prints it. node:register
   must include the token or the server replies with an error and ignores
   further messages from that socket. The client reads the token from the
   URL fragment (#token=...) or localStorage, includes it in node:register,
   and the PairView share link includes it in the fragment. Local test peers
   use the same token automatically.
2. Custom-code opt-in: add acceptsCustomCode (boolean, default false) to
   node registration and a toggle in NodeControlsPanel ("Allow remote custom
   code on this device", persisted in localStorage). The scheduler must not
   assign custom-js chunks to nodes that have not opted in; if no eligible
   node accepts custom code, the job stays queued and JobsView shows why.
3. Server-side validation: wrap the whole ws message dispatch in try/catch.
   Validate types before use (strings are strings, params is an object).
   Clamp job params to the PROGRAM_PRESETS maxima (prime rangeEnd <=
   15,000,000, totalSamples <= 100,000,000, maxNonces <= 2,000,000,
   customCode <= 64KB). Set maxPayload to 1MB on the WebSocketServer.
   Validate mandelbrot tile payloads (rgba length must equal
   pxWidth*pxHeight*4 and dims must fit the job's tile meta) before storing
   or broadcasting. Sanitize durationMs to a finite number in [1, 600000].
4. chunk:complete and chunk:error must only be accepted from the node the
   chunk was assigned to.
5. Fix package.json: name "pocketgrid", add a test script that runs the
   node:test suites (tsx --test), make "start" actually boot the server,
   remove unused deps (@google/genai, motion, dotenv, autoprefixer) and the
   Gemini capability from metadata.json. Update README with real run
   instructions (coordinator on Chromebook, join from phones, token, and a
   warning never to expose the port to the internet).
```

### Prompt 2 — Reliability round (timeouts, retries, worker watchdog)

```
PocketGrid hardening round 2 — job reliability. Constraints: keep message
shapes backward compatible except where stated; keep all unit tests green
and add tests for retry/timeout logic; report build errors.

1. Assignment tokens: chunk:assign gains an assignmentId (uuid). Workers echo
   it back; chunk:complete/chunk:error must include it and the server ignores
   completions whose assignmentId doesn't match the current in-flight entry.
2. Chunk timeout + retry: server sweeps every 5s; in-flight chunks older
   than max(30s, 4x the node's avgChunkMs) are requeued with an attempts
   counter. chunk:error requeues the chunk the same way instead of failing
   the job. A job fails only when a chunk exceeds 3 attempts; on failure,
   release all holders' in-flight counts. Show attempt/retry counts in
   JobsView.
3. Client worker watchdog: track which chunk each worker holds and since
   when. A worker running >120s is terminated and respawned and its chunk
   reported as chunk:error. Worker onerror reports its chunk as error and
   respawns. Shrinking the thread slider retires workers only when idle —
   never terminate a busy worker. Clear the local chunk queue on disconnect
   and cluster switch.
4. Fix scheduler chunk loss: never shift a chunk off pending until a node
   with an OPEN socket is confirmed; if assignment fails, the chunk stays
   pending.
5. Eviction: server keeps at most 25 jobs per room and drops tile/result
   payloads for all but the 5 newest jobs; empty rooms are deleted. Client
   keeps tiles for at most the 3 most recent jobs.
6. Heartbeat: server ws ping every 15s, terminate sockets that miss 2 pongs;
   nodes silent >45s are removed and their chunks reclaimed. Client shows
   connection state accurately and submitJob/cancel surface an error when
   disconnected instead of silently dropping.
```

### Prompt 3 — Identity, discovery honesty, and polish

```
PocketGrid round 3 — persistent identity and honest UI. Constraints: beacon
format may change (pre-1.0); keep tests green, add a test that substituting
the ECDH key in a beacon fails verification; report build errors.

1. Persist node identity: generate ECDSA+ECDH keys once, store them in
   IndexedDB as non-extractable CryptoKeys, reuse across reloads so the
   fingerprint is stable. Fall back to ephemeral keys with a visible notice
   if IndexedDB or SubtleCrypto is unavailable.
2. Sign the ECDH public key: include ecdhPublicJwk in the canonical beacon
   string. Server rejects beacons whose timestamp is more than 5 minutes
   from server time, and rejects discovery:announce whose nodeId doesn't
   match the socket's registered nodeId.
3. Secure-context banner: if window.isSecureContext is false, show a banner
   explaining that install, pairing crypto, and wake lock need HTTPS or
   localhost, and which features are currently off.
4. Honest UI: simulated local peers get a "simulated" badge in the node
   table and are excluded from Connected Devices / pooled-thread KPIs (show
   "+N simulated" separately); cap local peers at 4. Pairing banner states
   that accepting switches this device into the requester's cluster and it
   will run that cluster's jobs. Remove the claim that browser PWAs use
   mDNS. Relay status only after a pong is received. Rename auto-approve to
   describe the cluster switch, default off.
5. mDNS: announce the actual cluster code instead of hardcoded HOME-GRID,
   answer PTR queries for _pocketgrid._tcp.local with the announcement
   packet, send a TTL-0 goodbye on shutdown.
6. Performance quick wins: mandelbrot tiles sent as base64 instead of JSON
   number arrays; prime kernel replaced with a segmented sieve (same
   result shape, tests must still pass); SHA-256 kernel hoists allocations
   out of the per-hash path.
```
