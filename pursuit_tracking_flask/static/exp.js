
// Pursuit visuomotor tracking (primary-only).
// Follow a smoothly moving target dot. Pointer-lock mouse controls participant cursor position.

const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const hud = document.getElementById("hud");
const summaryEl = document.getElementById("summary");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");

function nowMs() { return performance.now(); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

async function postJSON(url, obj) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj),
  });
  if (!r.ok) throw new Error(`POST ${url} failed: ${r.status}`);
  return await r.json();
}

let sessionId = null;
let running = false;
let rafId = null;
let t0 = 0;
let lastT = 0;

let cursor = { x: 0, y: 0 };
let target = { x: 0, y: 0 };

let samples = [];
let blockMeta = {};

let cfg = {
  targetR: 10,
  speed: 120,      // px/sec (effective)
  pathScale: 0.38, // fraction of canvas
  boundsPad: 30,
};

function applyDifficulty(level) {
  if (level === "easy") {
    cfg.speed = 90;
    cfg.pathScale = 0.32;
  } else if (level === "hard") {
    cfg.speed = 160;
    cfg.pathScale = 0.44;
  } else {
    cfg.speed = 120;
    cfg.pathScale = 0.38;
  }
}

function resetState() {
  const w = canvas.width, h = canvas.height;
  cursor.x = w / 2; cursor.y = h / 2;
  target.x = w / 2; target.y = h / 2;
  samples = [];
}

function onMouseMove(e) {
  if (!running) return;
  if (document.pointerLockElement !== canvas) return;
  cursor.x = clamp(cursor.x + e.movementX, cfg.boundsPad, canvas.width - cfg.boundsPad);
  cursor.y = clamp(cursor.y + e.movementY, cfg.boundsPad, canvas.height - cfg.boundsPad);
}

// Smooth Lissajous-like target path. Parameterized by time.
function updateTarget(tSec) {
  const w = canvas.width, h = canvas.height;
  const cx = w / 2, cy = h / 2;
  const ax = w * cfg.pathScale;
  const ay = h * cfg.pathScale;

  // Frequencies chosen to avoid simple repetition.
  const fx = 0.11 * (cfg.speed / 120);
  const fy = 0.07 * (cfg.speed / 120);
  target.x = cx + ax * Math.sin(2 * Math.PI * fx * tSec + 0.3);
  target.y = cy + ay * Math.sin(2 * Math.PI * fy * tSec + 1.1);

  target.x = clamp(target.x, cfg.boundsPad, w - cfg.boundsPad);
  target.y = clamp(target.y, cfg.boundsPad, h - cfg.boundsPad);
}

function step(tNowMs) {
  if (!running) return;
  const dtSec = Math.min(0.033, (tNowMs - lastT) / 1000);
  lastT = tNowMs;

  const tSec = (tNowMs - t0) / 1000;
  updateTarget(tSec);

  const err = Math.hypot(cursor.x - target.x, cursor.y - target.y);
  samples.push({
    tMs: tNowMs - t0,
    cx: cursor.x, cy: cursor.y,
    tx: target.x, ty: target.y,
    err
  });

  draw(tSec, err);

  rafId = requestAnimationFrame(step);
}

function draw(tSec, err) {
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Grid
  ctx.globalAlpha = 0.35;
  ctx.strokeStyle = "#1f2a3a";
  ctx.lineWidth = 1;
  for (let x = 0; x <= w; x += 50) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y <= h; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
  ctx.globalAlpha = 1.0;

  // Target
  ctx.fillStyle = "#7aa2ff";
  ctx.beginPath();
  ctx.arc(target.x, target.y, cfg.targetR, 0, Math.PI * 2);
  ctx.fill();

  // Cursor
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(cursor.x, cursor.y, 6, 0, Math.PI * 2);
  ctx.fill();

  const lock = (document.pointerLockElement === canvas) ? "LOCKED" : "UNLOCKED";
  hud.textContent =
    `t=${tSec.toFixed(1)}s  pointer=${lock}\n` +
    `err=${err.toFixed(1)}px  targetR=${cfg.targetR}px\n` +
    `control: mouse move (pointer lock on canvas)`;
}

function computeSummary() {
  if (samples.length < 2) return { ok: false, msg: "no samples" };

  const errs = samples.map(s => s.err);
  const mse = errs.reduce((a, b) => a + b*b, 0) / errs.length;
  const rmse = Math.sqrt(mse);
  const peak = Math.max(...errs);
  const durSec = (samples[samples.length - 1].tMs - samples[0].tMs) / 1000;

  return {
    ok: true,
    duration_sec: durSec,
    rmse_px: rmse,
    peak_err_px: peak,
    sample_count: samples.length
  };
}

async function startBlock() {
  const pid = document.getElementById("pid").value.trim();
  const blockSec = parseInt(document.getElementById("blockSec").value, 10);
  const difficulty = document.getElementById("difficulty").value;
  const targetR = parseFloat(document.getElementById("targetR").value);

  if (!sessionId) {
    const r = await postJSON("/api/new_session", {});
    sessionId = r.session_id;
  }

  applyDifficulty(difficulty);
  cfg.targetR = targetR;

  blockMeta = {
    participant_id: pid,
    block_duration_sec: blockSec,
    difficulty,
    target_radius_px: cfg.targetR,
    primary: "pursuit_tracking",
    started_at_unix_ms: Date.now(),
    cfg: { ...cfg }
  };

  resetState();

  running = true;
  startBtn.disabled = true;
  stopBtn.disabled = false;

  t0 = nowMs();
  lastT = t0;
  rafId = requestAnimationFrame(step);

  setTimeout(() => {
    if (running) stopBlock();
  }, blockSec * 1000);
}

async function stopBlock() {
  if (!running) return;
  running = false;
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;

  if (document.pointerLockElement === canvas) document.exitPointerLock();

  const s = computeSummary();
  summaryEl.textContent = JSON.stringify(s, null, 2);

  const payload = {
    session_id: sessionId,
    block_meta: blockMeta,
    samples,
    client_end_unix_ms: Date.now()
  };

  try {
    const r = await postJSON("/api/save_block", payload);
    summaryEl.textContent += `\n\nSaved: ${r.saved_as}`;
  } catch (e) {
    summaryEl.textContent += `\n\nSave failed: ${e}`;
  }

  startBtn.disabled = false;
  stopBtn.disabled = true;
}

canvas.addEventListener("click", () => {
  if (!running) return;
  canvas.requestPointerLock();
});

document.addEventListener("mousemove", onMouseMove);
startBtn.addEventListener("click", () => startBlock());
stopBtn.addEventListener("click", () => stopBlock());
