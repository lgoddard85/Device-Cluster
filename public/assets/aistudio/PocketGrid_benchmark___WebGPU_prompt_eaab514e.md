# PocketGrid — Benchmark mode + WebGPU kernel prompt

Paste this into Google AI Studio with the current PocketGrid build loaded.

---

Add two features to PocketGrid: (1) a Benchmark mode that measures single-device vs whole-cluster performance on identical workloads, and (2) a new WebGPU matrix-multiply kernel so devices can use their GPUs. This is the foundation for later AI batch workloads — matmul is the core operation — but scope this round to the benchmark kernel only, no model inference yet.

## Feature 1: Benchmark mode

- Add a "Benchmark" view (new tab alongside the existing views in App.tsx).
- Let the user pick a kernel (prime-sieve, monte-carlo-pi, hash-search, mandelbrot-tiles, and the new webgpu-matmul) and a fixed workload size (Small / Medium / Large presets per kernel, hardcoded params so runs are comparable across devices and days).
- A benchmark run has two phases with IDENTICAL params:
  - Phase A (solo): the workload pinned to the local device only.
  - Phase B (cluster): the same workload across all connected eligible devices.
- Implement pinning by adding an optional `targetNodeIds?: string[]` to the `job:submit` payload in src/shared/types.ts. The server stores it on the job and chunk assignment (selectBestNodeForChunk path in server.ts / src/shared/scheduler.ts) only assigns to listed nodes when present. Optional field — old clients and normal jobs must keep working unchanged.
- Measure wall time per phase from submit to job completion. Show a results screen: solo time vs cluster time, speedup (×), parallel efficiency (speedup ÷ number of devices that contributed), and per-device contribution (chunks + totalMs from the existing nodeContributions) with platform and core count. Bar chart with plain divs/CSS — no chart library.
- Save each run (date, kernel, size, device list, both times, speedup) to localStorage and list past runs under the results so improvements are visible over time.
- Honesty in the UI: if only one device is connected, say the cluster phase can't beat solo and disable Phase B. Note that phones throttle when hot, so repeat runs vary; offer "Run again."
- While a phase is running, show live progress (chunks completed / total, which devices are working) using the existing cluster state — no new polling.

## Feature 2: WebGPU matmul kernel

- New ProgramKind `'webgpu-matmul'` in src/shared/types.ts, with a preset in PROGRAM_PRESETS (src/shared/kernels.ts): params matrix size N (512 / 1024 / 2048) — multiply two N×N matrices, chunked by row blocks in createChunksForJob (src/shared/scheduler.ts). Each chunk payload carries N, rowStart, rowEnd, and a seed.
- Inputs generated deterministically from the seed (same matrices on every device) so results are verifiable: each chunk returns its row block's checksum (sum of output elements) plus durationMs; aggregateJobResult combines checksums and reports total GFLOPS (2·N³ ÷ wall seconds) and per-device GFLOPS in the result summary.
- GPU execution in the worker: computeWorker.ts onmessage becomes async; put the WebGPU code in src/workers/webgpuMatmul.ts. Request adapter/device once per worker and cache the pipeline. WGSL compute shader, workgroup size 8×8 or 16×16, storage buffers for A, B, and the output row block, readback through a staging buffer with mapAsync. Raw WebGPU API only — no wrapper library, no new dependencies.
- Capability reporting: nodes detect `navigator.gpu` and report an optional `gpuAvailable?: boolean` in node:register. The scheduler only assigns webgpu-matmul chunks to GPU-capable nodes. If no connected device has WebGPU, the job fails immediately with a clear message — never silently fall back to CPU and call it GPU.
- Secure-context honesty: WebGPU requires HTTPS or localhost, so over http://192.168.x.x `navigator.gpu` will be undefined. Detect this and show a plain explanation in the UI ("WebGPU needs a secure context (HTTPS) — this device can't use its GPU over plain http://") instead of a silent failure or a dead button. Same for the Benchmark view when webgpu-matmul is selected but unavailable.
- Tests: add unit tests for the row-block chunk planner (covers all rows exactly once for several N/chunk sizes), checksum aggregation, and a CPU reference matmul checked against known values. GPU execution itself can't run in tests — state that in your report rather than faking coverage.

## Constraints

- Don't break the existing protocol: every new ws/type field optional, existing jobs, pairing, and discovery unchanged.
- All existing tests must still pass; add the new tests above. Run the test suite and `tsc --noEmit` and report results.
- No new heavy dependencies.
- Feature-detect everything and degrade with clear UI messages — no silent failures anywhere in these features.
- In your final report: list what you changed per file, test/build results, and exactly what needs manual testing on real devices (especially: WebGPU on the Chromebook via localhost, a phone over HTTPS, and a benchmark run with 2+ devices) since you can't verify GPU or multi-device behavior from the build alone.
