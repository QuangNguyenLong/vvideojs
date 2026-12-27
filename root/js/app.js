// App orchestrator: DASH fetch → WASM decode (worker) → playback clock → renderer.
// ABR lives in the WASM module (wasm_pcs_equal_lod_select); UI can override it.
import {
  initRender, startRenderLoop, updateFrame,
  setPointBase, setPointMul, setColorMode, setBounds, getFps,
} from './core/render.js';
import { initControls, setMode, setSensitivity, autoFrame, getMode } from './core/controls.js';
import { dlSpdFetch, alloc2DInt64Array } from './core/utils.js';
import { fetchAndParseMpd, extractBandwidthFromMpd, extractMpdInfo } from './dash/mpd.js';
import { WasmDecoder } from './core/wasm_wrapper.js';
import * as UI from './ui.js';

const MPD_URL = 'https://quangnguyenlong.github.io/volumetric-video-demo/manifest.mpd';
const SEG_BASE = 'https://quangnguyenlong.github.io/longdress-8i-VFBv2-storage/';

// surface silent loop deaths during debugging
const dbg = { fetchIter: 0, lastFetchErr: '', restarts: 0, recycles: 0, decoded: 0 };
window.vvjsDbg = dbg;
window.addEventListener('unhandledrejection', ev => {
  console.error('unhandled rejection:', ev.reason && (ev.reason.stack || ev.reason));
});

const state = {
  playing: true,
  frameClock: 0,          // in frames
  fps: 30,
  framesPerSeg: 30,
  segCount: 9,
  totalFrames: 270,
  durationS: 9,
  auto: true,
  manualRep: 0,           // rep id used when auto is off (0 = highest quality)
  switches: 0,
  lastRep: -1,
  effBw: 0,               // bytes/s incl. decode cost
  netBw: 0,               // bytes/s harmonic mean of recent fetches
  fetchMs: 0,
  decodeMs: 0,
  bwHistory: [],          // Mbps samples for the sparkline
  framed: false,
  started: false,
};

let module = null;        // main-thread WASM instance, used for ABR selection only
let bitrates = null;      // {ptr, seqCount, repCount} in WASM heap
let realBwBits = null;    // corrected ladder: observed real bit/s per rep
let streamGen = 0;

const frameQueue = [];    // decoded frames awaiting playback
let frameQueueBase = 0;   // global frame index of frameQueue[0]
const segmentQueue = [];  // fetched buffers awaiting decode
const pendingDecode = []; // in-flight decodes, matched by id
const netSpeeds = [];     // recent fetch speeds (bytes/s)
let segSeq = 0;
let segOrder = 0;         // monotonic fetch-order counter (structural ordering)
let reorderBatches = {};  // decoded batches waiting for their turn
let nextExpectedOrder = 1;

// ---------- stream pipeline ----------

function segUrl(seg, rep) {
  return `${SEG_BASE}0.seg${String(seg).padStart(5, '0')}.r${rep}.bin`;
}

// The MPD ladder is nominal and lies about this content (rep0 is really
// ~700 Mbps, not 93). Once we observe a rep's true segment size, swap it into
// the ladder the WASM selector reads, so affordability means something.
function refreshLadder(rep, bytes) {
  if (!bytes) return;
  const segDurS = state.framesPerSeg / state.fps;
  const b = bytes * 8 / segDurS;
  if (Math.abs(b - realBwBits[rep]) / Math.max(b, 1) > 0.05) {
    realBwBits[rep] = b;
    module.wasmFree(bitrates.ptr);
    bitrates = alloc2DInt64Array(module, [realBwBits]);
  }
}

// Ask the WASM ABR which representation fits the current effective bandwidth.
// MPD bandwidths are bit/s, so the estimate is passed in bit/s too.
function selectRep(effBwBytes) {
  const seqVersPtr = module.wasmMalloc(bitrates.seqCount);
  module.wasmPcsEqualLodSelect(
    bitrates.seqCount, bitrates.repCount, bitrates.ptr,
    effBwBytes * 8, seqVersPtr
  );
  const v = new Uint8Array(module._module.HEAPU8.buffer, seqVersPtr, bitrates.seqCount)[0];
  module.wasmFree(seqVersPtr);
  return Math.min(Math.max(v, 0), bitrates.repCount - 1);
}

// frames of content committed to playback: queued + decoded + in-flight decode
function committedFrames() {
  return frameQueueBase + frameQueue.length
       + pendingDecode.length * state.framesPerSeg - state.frameClock;
}
// everything buffered, including fetched-but-not-yet-decoded segments
function totalBufferedFrames() {
  return committedFrames() + segmentQueue.length * state.framesPerSeg;
}

async function fetchLoop(gen, startSeg) {
  let index = startSeg;
  while (gen === streamGen) {
    // backpressure: keep ~4s of content buffered, no more (memory safety)
    if (totalBufferedFrames() > 120) {
      await new Promise(r => setTimeout(r, 100));
      continue;
    }
    let rep;
    try {
      rep = state.auto ? selectRep(Math.max(state.effBw, 1e5)) : state.manualRep;
    } catch (e) {
      console.error('ABR select error:', e);
      dbg.lastFetchErr = 'abr: ' + e;
      rep = state.manualRep;
    }
    try {
      dbg.fetchIter++;
      const t0 = performance.now();
      const ret = await dlSpdFetch(segUrl(index, rep));
      if (gen !== streamGen) return;       // stream reset while we were fetching
      const fetchTime = (performance.now() - t0) / 1000;
      segmentQueue.push({
        id: ++segSeq,
        order: ++segOrder,
        buffer: ret.buffer,
        fetchTime,
        fetchSize: ret.buffer.byteLength,
        speedBps: ret.speedBps,
        rep,
      });
    } catch (e) {
      console.error('Fetch error:', e);
      await new Promise(r => setTimeout(r, 800));
      continue;
    }
    index = index % state.segCount + 1;   // loop the stream
  }
}

function resetStream(fromSeg) {
  streamGen++;
  state.started = false;
  frameQueue.length = 0;
  segmentQueue.length = 0;
  pendingDecode.length = 0;
  reorderBatches = {};
  nextExpectedOrder = segOrder + 1;   // next fetch gets this order
  frameQueueBase = (fromSeg - 1) * state.framesPerSeg;
}

function dropPending(id) {
  const i = pendingDecode.findIndex(p => p.id === id);
  return i >= 0 ? pendingDecode.splice(i, 1)[0] : null;
}

// reset + resume fetching (the gen guard kills the old fetchLoop)
function restartStream(fromSeg) {
  dbg.restarts++;
  resetStream(fromSeg);
  fetchLoop(streamGen, fromSeg);
}

function decodeInterval() {
  setInterval(() => {
    if (!segmentQueue.length) return;
    // decode only what playback needs: committed (queued + in-flight) buffer
    // stays under ~2.5s, so the worker never runs ahead of the clock
    if (committedFrames() > 75) return;
    const seg = segmentQueue.shift();
    pendingDecode.push({ ...seg, decodeStart: performance.now() });
    decoderWorker.postMessage(
      { type: 'decode', segment: seg.buffer, id: seg.id, gen: streamGen, order: seg.order }
    );
  }, 10);
}

function onWorkerMessage(e) {
  lastWorkerMsg = performance.now();
  if (e.data.type === 'ready') {
    if (!booted) { booted = true; startProcessing(); }
  } else if (e.data.type === 'decode-error') {
    dropPending(e.data.id);
    console.error('Decode failed for segment id', e.data.id, e.data.msg);
    UI.toast('decode failed — skipping segment', 'down');
  } else if (e.data.type === 'decoded') {
    if (e.data.gen !== streamGen) return;   // stale result from a reset stream
    const timing = dropPending(e.data.id) || { fetchTime: 0, fetchSize: 0, rep: 0, speedBps: 0 };
    // structural ordering: batches enter playback only in exact fetch order
    if (e.data.order < nextExpectedOrder) {
      console.warn('late batch', e.data.order, 'expected', nextExpectedOrder);
    }
    reorderBatches[e.data.order] = { timing, frames: e.data.frames };
    while (reorderBatches[nextExpectedOrder]) {
      const b = reorderBatches[nextExpectedOrder];
      delete reorderBatches[nextExpectedOrder];
      nextExpectedOrder++;
      applyDecoded(b.timing, b.frames);
    }
  }
}

function applyDecoded(timing, frames) {
  const decodeTime = (performance.now() - timing.decodeStart) / 1000;
  state.fetchMs = timing.fetchTime * 1000;
  state.decodeMs = decodeTime * 1000;
  refreshLadder(timing.rep, timing.fetchSize);

  // effective bandwidth: bytes delivered per (fetch + decode) second
  state.effBw = timing.fetchSize / Math.max(timing.fetchTime + decodeTime, 1e-4);

  netSpeeds.push(timing.speedBps || timing.fetchSize / Math.max(timing.fetchTime, 1e-4));
  if (netSpeeds.length > 8) netSpeeds.shift();
  state.netBw = netSpeeds.length / netSpeeds.reduce((a, s) => a + 1 / s, 0);

  if (timing.rep !== state.lastRep) {
    if (state.lastRep >= 0) {
      state.switches++;
      UI.toast(`quality ${repLabel(state.lastRep)} → ${repLabel(timing.rep)} ${timing.rep < state.lastRep ? '▲' : '▼'}`,
        timing.rep < state.lastRep ? 'up' : 'down');
    }
    state.lastRep = timing.rep;
    UI.setQuality(state.auto, state.lastRep);
  }

  for (const f of frames) frameQueue.push(f);

  if (!state.framed && frameQueue.length) {
    frameBounds(frameQueue[0]);
    state.framed = true;
  }

  state.bwHistory.push(state.effBw * 8 / 1e6);
  if (state.bwHistory.length > 90) state.bwHistory.shift();

  dbg.decoded++;
  // periodic worker recycle bounds the shim's residual per-decode leak
  if (++decodesSinceRecycle >= 45) recycleWorker();
}

let decoderWorker = spawnWorker();
let lastWorkerMsg = performance.now();
let decodesSinceRecycle = 0;
let booted = false;

function spawnWorker() {
  const w = new Worker('js/workers/decode_worker.js', { type: 'module' });
  w.onmessage = onWorkerMessage;
  return w;
}

// Recreate the worker and re-post everything not decoded yet. The shim leaks
// a little per decode (its C side never frees pcds), so recycling bounds WASM
// heap growth. Buffers are copied, not transferred, so in-flight segments
// survive the swap.
function recycleWorker() {
  dbg.recycles++;
  decoderWorker.terminate();
  decoderWorker = spawnWorker();
  lastWorkerMsg = performance.now();
  decodesSinceRecycle = 0;
  // oldest first: pendingDecode segments were posted before segmentQueue ones
  const redo = pendingDecode.splice(0).concat(segmentQueue.splice(0));
  for (const seg of redo) {
    pendingDecode.push({ ...seg, decodeStart: performance.now() });
    decoderWorker.postMessage({ type: 'decode', segment: seg.buffer, id: seg.id, gen: streamGen, order: seg.order });
  }
}

// watchdog: a stuck worker would freeze the pipeline (inflight never resolves)
setInterval(() => {
  if (pendingDecode.length && performance.now() - lastWorkerMsg > 15000) {
    console.warn('worker watchdog: recycling stuck worker');
    recycleWorker();
  }
}, 5000);

// ---------- playback ----------

function playbackTick(t) {
  const dt = playbackTick.last ? (t - playbackTick.last) / 1000 : 0;
  playbackTick.last = t;

  if (state.playing) {
    const idx0 = Math.floor(state.frameClock);
    const ahead = frameQueueBase + frameQueue.length - idx0;
    if (!state.started) {
      if (ahead >= 20) state.started = true;       // prebuffer ~0.6s before rolling
    } else if (ahead > 0) {                        // stall-hold when buffer starves
      state.frameClock += dt * state.fps;
      if (state.frameClock >= state.totalFrames) { // loop the stream
        restartStream(1);
        state.frameClock = 0;
      }
    }
  }

  const idx = Math.floor(state.frameClock);
  while (frameQueue.length && frameQueueBase < idx) {   // drop frames behind
    frameQueue.shift(); frameQueueBase++;
  }
  if (frameQueue.length && frameQueueBase === idx) {
    updateFrame(frameQueue.shift());
    frameQueueBase++;
  }

  UI.setPlayback(state.frameClock / state.fps, state.durationS, state.playing);
  requestAnimationFrame(playbackTick);
}

function seekToFrame(idx) {
  idx = Math.min(Math.max(idx, 0), state.totalFrames - 1);
  if (idx < frameQueueBase) {
    restartStream(Math.floor(idx / state.framesPerSeg) + 1);
    frameQueueBase = idx;
  } else {
    while (frameQueue.length && frameQueueBase < idx) {
      frameQueue.shift(); frameQueueBase++;
    }
  }
  state.frameClock = idx;
}

function frameBounds(frame) {
  const p = frame.positions;
  let xMin = 1e9, yMin = 1e9, zMin = 1e9, xMax = -1e9, yMax = -1e9, zMax = -1e9;
  for (let i = 0; i < p.length; i += 9) {          // stride 3 points
    const x = p[i], y = p[i + 1], z = p[i + 2];
    if (x < xMin) xMin = x; if (x > xMax) xMax = x;
    if (y < yMin) yMin = y; if (y > yMax) yMax = y;
    if (z < zMin) zMin = z; if (z > zMax) zMax = z;
  }
  const cx = (xMin + xMax) / 2, cy = (yMin + yMax) / 2, cz = (zMin + zMax) / 2;
  const radius = 0.5 * Math.hypot(xMax - xMin, yMax - yMin, zMax - zMin) || 1;
  setBounds(yMin, yMax);
  setPointBase(radius * 0.006);
  autoFrame([cx, cy, cz], radius);
}

// ---------- stats push ----------

setInterval(() => {
  const idx = Math.floor(state.frameClock);
  const decodedAhead = Math.max(0, frameQueueBase + frameQueue.length - idx);
  const bufS = (decodedAhead + segmentQueue.length * state.framesPerSeg) / state.fps;
  UI.updateStats({
    effMbps: state.effBw * 8 / 1e6,
    netMbps: state.netBw * 8 / 1e6,
    fetchMs: state.fetchMs,
    decodeMs: state.decodeMs,
    repLabel: state.lastRep >= 0 ? repLabel(state.lastRep) : '–',
    switches: state.switches,
    fps: getFps(),
    bufS,
    history: state.bwHistory,
  });
}, 250);

const repLabel = r => `L${4 - r}`;

// ---------- boot ----------

async function startProcessing() {
  const xmlDoc = await fetchAndParseMpd(MPD_URL);
  const bwMatrix = extractBandwidthFromMpd(xmlDoc);     // [seq][rep], bit/s
  const info = extractMpdInfo(xmlDoc);

  state.fps = info.fps;
  state.framesPerSeg = info.framesPerSeg;
  state.segCount = info.segCount;
  state.totalFrames = info.segCount * info.framesPerSeg;
  state.durationS = info.durationS;

  module = await new WasmDecoder().ready();
  realBwBits = bwMatrix[0].slice();
  bitrates = alloc2DInt64Array(module, [realBwBits]);
  state.effBw = bwMatrix[0][Math.min(2, bwMatrix[0].length - 1)] / 8;  // mid-rung start

  const canvas = document.getElementById('glcanvas');
  if (!initRender(canvas)) return;
  initControls(canvas);
  UI.init({
    onPlayPause: () => { state.playing = !state.playing; },
    onReplay: () => { restartStream(1); state.frameClock = 0; state.playing = true; },
    onSeek: sec => seekToFrame(Math.floor(sec * state.fps)),
    onCameraMode: m => setMode(m),
    onToggleAuto: () => {
      state.auto = !state.auto;
      UI.setQuality(state.auto, state.auto ? state.lastRep : state.manualRep);
    },
    onManualQuality: rep => {
      state.auto = false;
      state.manualRep = rep;
      UI.setQuality(false, rep);
    },
    onPointSize: v => setPointMul(v),
    onColorMode: v => setColorMode(v),
    onSensitivity: v => setSensitivity(v),
  });
  UI.setDuration(state.durationS);

  // debug / tinkering handle
  window.vvjs = {
    state, selectRep, seekToFrame, repLabel, setMode,
    recycle: recycleWorker,
    get base() { return frameQueueBase; },
    get frames() { return frameQueue.length; },
    get segs() { return segmentQueue.length; },
    get inflight() { return pendingDecode.length; },
    get nextOrder() { return nextExpectedOrder; },
  };

  startRenderLoop();
  requestAnimationFrame(playbackTick);
  decodeInterval();
  fetchLoop(++streamGen, 1);
}