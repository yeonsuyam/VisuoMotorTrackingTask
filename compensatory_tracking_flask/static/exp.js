
// Compensatory visuomotor tracking (primary-only).
// Keep the cursor centered while stochastic disturbances push it.
// Pointer-lock mouse provides stable delta input.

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

// Cursor dynamics
let pos = { x: 0, y: 0 };
let vel = { x: 0, y: 0 };

// Disturbance velocity as OU process
let dVel = { x: 0, y: 0 };

let samples = [];
let blockMeta = {};

let cfg = {
  ctrlGain: 1.2,
  damping: 4.0,
  disturbSigma: 120.0,
  disturbTau: 0.6,
  boundsPad: 40,
  errThreshold: 60,
};

function applyDifficulty(level) {
  // Calibrate so "medium" is workable but not ceiling.
  if (level === "easy") {
    cfg.ctrlGain = 1.3;
    cfg.damping = 4.5;
    cfg.disturbSigma = 90.0;
    cfg.disturbTau = 0.7;
  } else if (level === "hard") {
    cfg.ctrlGain = 1.1;
    cfg.damping = 3.5;
    cfg.disturbSigma = 150.0;
    cfg.disturbTau = 0.55;
  } else {
    cfg.ctrlGain = 1.2;
    cfg.damping = 4.0;
    cfg.disturbSigma = 120.0;
    cfg.disturbTau = 0.6;
  }
}

function resetState() {
  const w = canvas.width, h = canvas.height;
  pos.x = w / 2; pos.y = h / 2;
  vel.x = 0; vel.y = 0;
  dVel.x = 0; dVel.y = 0;
  samples = [];
}

function onMouseMove(e) {
  if (!running) return;
  if (document.pointerLockElement !== canvas) return;

  // Mouse deltas act like a corrective control signal on velocity.
  vel.x += cfg.ctrlGain * e.movementX;
  vel.y += cfg.ctrlGain * e.movementY;
}

function step(tNowMs) {
  if (!running) return;

  const w = canvas.width, h = canvas.height;
  const dtSec = Math.min(0.033, (tNowMs - lastT) / 1000);
  lastT = tNowMs;

  // OU disturbance on velocity: dVel += (-dVel/tau)*dt + sigma*sqrt(dt)*N(0,1)
  const tau = cfg.disturbTau;
  const sigma = cfg.disturbSigma;

  // Box-Muller for approx normal
  function randn() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }
  const n1 = randn();
  const n2 = randn();

  dVel.x += (-dVel.x / tau) * dtSec + sigma * Math.sqrt(dtSec) * n1;
  dVel.y += (-dVel.y / tau) * dtSec + sigma * Math.sqrt(dtSec) * n2;

  // Velocity damping + disturbance integration
  vel.x += (-cfg.damping * vel.x) * dtSec + dVel.x * dtSec;
  vel.y += (-cfg.damping * vel.y) * dtSec + dVel.y * dtSec;

  pos.x += vel.x * dtSec;
  pos.y += vel.y * dtSec;

  pos.x = clamp(pos.x, cfg.boundsPad, w - cfg.boundsPad);
  pos.y = clamp(pos.y, cfg.boundsPad, h - cfg.boundsPad);

  const cx = w / 2, cy = h / 2;
  const err = Math.hypot(pos.x - cx, pos.y - cy);
  const out = err > cfg.errThreshold ? 1 : 0;

  samples.push({
    tMs: tNowMs - t0,
    x: pos.x, y: pos.y,
    vx: vel.x, vy: vel.y,
    err, out
  });

  draw(tNowMs, err, out);

  rafId = requestAnimationFrame(step);
}

function draw(tNowMs, err, out) {
  const w = canvas.width, h = canvas.height;
  const cx = w / 2, cy = h / 2;

  ctx.clearRect(0, 0, w, h);

  // Grid
  ctx.globalAlpha = 0.35;
  ctx.strokeStyle = "#1f2a3a";
  ctx.lineWidth = 1;
  for (let x = 0; x <= w; x += 50) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y <= h; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
  ctx.globalAlpha = 1.0;

  // Threshold circle
  ctx.strokeStyle = "#7aa2ff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, cfg.errThreshold, 0, Math.PI * 2);
  ctx.stroke();

  // Crosshair
  ctx.strokeStyle = "#2b3e58";
  ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();

  // Cursor
  ctx.fillStyle = out ? "#ffdddd" : "#ffffff";
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, 6, 0, Math.PI * 2);
  ctx.fill();

  const elapsed = (tNowMs - t0) / 1000;
  const lock = (document.pointerLockElement === canvas) ? "LOCKED" : "UNLOCKED";
  hud.textContent =
    `t=${elapsed.toFixed(1)}s  pointer=${lock}\n` +
    `err=${err.toFixed(1)}px  out>${cfg.errThreshold}px=${out ? "YES" : "NO"}\n` +
    `control: mouse move (pointer lock on canvas)`;
}

function computeSummary() {
  if (samples.length < 2) return { ok: false, msg: "no samples" };

  const errs = samples.map(s => s.err);
  const mse = errs.reduce((a, b) => a + b * b, 0) / errs.length;
  const rmse = Math.sqrt(mse);

  const outMean = samples.reduce((a, s) => a + s.out, 0) / samples.length;
  const durSec = (samples[samples.length - 1].tMs - samples[0].tMs) / 1000;
  const outSec = outMean * durSec;

  const peakErr = Math.max(...errs);

  return {
    ok: true,
    duration_sec: durSec,
    rmse_px: rmse,
    peak_err_px: peakErr,
    time_outside_sec: outSec,
    sample_count: samples.length
  };
}

async function startBlock() {
  const pid = document.getElementById("pid").value.trim();
  const blockSec = parseInt(document.getElementById("blockSec").value, 10);
  const difficulty = document.getElementById("difficulty").value;
  const thrPx = parseFloat(document.getElementById("thrPx").value);

  if (!sessionId) {
    const r = await postJSON("/api/new_session", {});
    sessionId = r.session_id;
  }

  applyDifficulty(difficulty);
  cfg.errThreshold = thrPx;

  blockMeta = {
    participant_id: pid,
    block_duration_sec: blockSec,
    difficulty,
    err_threshold_px: cfg.errThreshold,
    primary: "compensatory_tracking",
    started_at_unix_ms: Date.now(),
    cfg: { ...cfg }
  };

  resetState();
  running = true;
  startBtn.disabled = true;
  stopBtn.disabled = false;

  t0 = nowMs();
  lastT = t0;

  // Start render loop
  rafId = requestAnimationFrame(step);

  // auto stop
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

  // Save samples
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
