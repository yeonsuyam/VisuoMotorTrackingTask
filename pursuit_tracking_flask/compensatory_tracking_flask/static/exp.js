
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


// --------------------
// Gamepad helpers
// --------------------
function applyDeadzone(v, dz = 0.08) {
  return (Math.abs(v) < dz) ? 0 : v;
}

function listGamepads() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  return Array.from(pads || []).filter(Boolean);
}

function getGamepadByIndex(idx) {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  if (!pads) return null;
  return pads[idx] || null;
}

function readAxes(gp) {
  if (!gp) return [];
  return (gp.axes || []).map(v => (typeof v === "number" ? v : 0));
}

function readStick(gp, axX, axY, invX, invY, deadzone) {
  if (!gp) return { ok: false, x: 0, y: 0, axes: [] };
  const axes = readAxes(gp);
  let x = axes[axX] ?? 0;
  let y = axes[axY] ?? 0;
  if (invX) x = -x;
  if (invY) y = -y;
  x = applyDeadzone(x, deadzone);
  y = applyDeadzone(y, deadzone);
  return { ok: true, x, y, axes, id: gp.id };
}

function fmtAxes(axes) {
  return axes.map(v => (v ?? 0).toFixed(2)).join(", ");
}

// Simple calibration: user moves one axis strongly for ~2s; choose axis with max peak/variance.
async function calibrateAxis({ gpIndex, seconds = 2.0 }) {
  const start = performance.now();
  let peaks = [];
  let sums = [];
  let sums2 = [];
  let n = 0;

  while ((performance.now() - start) < seconds * 1000) {
    const gp = getGamepadByIndex(gpIndex);
    const axes = readAxes(gp);
    if (axes.length) {
      if (peaks.length != axes.length) {
        peaks = new Array(axes.length).fill(0);
        sums  = new Array(axes.length).fill(0);
        sums2 = new Array(axes.length).fill(0);
      }
      for (let i = 0; i < axes.length; i++) {
        const v = axes[i] ?? 0;
        peaks[i] = Math.max(peaks[i], Math.abs(v));
        sums[i] += v;
        sums2[i] += v * v;
      }
      n += 1;
    }
    await new Promise(r => setTimeout(r, 16));
  }

  if (!n || !peaks.length) return { ok: false, axis: 0, peak: 0 };

  let best = 0, bestScore = -1;
  for (let i = 0; i < peaks.length; i++) {
    const mean = sums[i] / n;
    const varr = Math.max(0, (sums2[i] / n) - mean * mean);
    const score = peaks[i] * 0.7 + Math.sqrt(varr) * 0.3;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return { ok: true, axis: best, peak: peaks[best], score: bestScore };
}

function updateGamepadSelect(selectEl) {
  const pads = listGamepads();
  const prev = selectEl.value;
  selectEl.innerHTML = "";
  if (!pads.length) {
    const opt = document.createElement("option");
    opt.value = "0";
    opt.textContent = "No gamepad detected (press any button)";
    selectEl.appendChild(opt);
    selectEl.value = "0";
    return;
  }
  pads.forEach((gp, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = `${i}: ${gp.id}`;
    selectEl.appendChild(opt);
  });
  if (pads.length && prev && [...selectEl.options].some(o => o.value === prev)) selectEl.value = prev;
  else selectEl.value = "0";
}

window.addEventListener("gamepadconnected", () => {
  const sel = document.getElementById("gpIndex");
  if (sel) updateGamepadSelect(sel);
});
window.addEventListener("gamepaddisconnected", () => {
  const sel = document.getElementById("gpIndex");
  if (sel) updateGamepadSelect(sel);
});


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

  // Input
  inputMode: "gamepad", // "gamepad" | "mouse"
  gpIndex: 0,
  axX: 0,
  axY: 1,
  invX: false,
  invY: true,
  deadzone: 0.08,
  joyAccel: 900,   // px/s^2
  joyMaxVel: 900,  // px/s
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
  if (cfg.inputMode !== "mouse") return;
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

  // Joystick input (recommended)
  if (cfg.inputMode === "gamepad") {
    const gp = getGamepadByIndex(cfg.gpIndex);
    const s = readStick(gp, cfg.axX, cfg.axY, cfg.invX, cfg.invY, cfg.deadzone);
    if (s.ok) {
      vel.x += s.x * cfg.joyAccel * dtSec;
      vel.y += s.y * cfg.joyAccel * dtSec;
      vel.x = clamp(vel.x, -cfg.joyMaxVel, cfg.joyMaxVel);
      vel.y = clamp(vel.y, -cfg.joyMaxVel, cfg.joyMaxVel);
    }
  }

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

  // Input settings
  cfg.inputMode = document.getElementById("inputMode")?.value || "gamepad";
  cfg.gpIndex = parseInt(document.getElementById("gpIndex")?.value || "0", 10);
  cfg.deadzone = parseFloat(document.getElementById("deadzone")?.value || "0.08");
  cfg.axX = parseInt(document.getElementById("axX")?.value || "0", 10);
  cfg.axY = parseInt(document.getElementById("axY")?.value || "1", 10);
  cfg.invX = !!document.getElementById("invX")?.checked;
  cfg.invY = !!document.getElementById("invY")?.checked;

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
  if (cfg.inputMode === "mouse") canvas.requestPointerLock();
});

document.addEventListener("mousemove", onMouseMove);
startBtn.addEventListener("click", () => startBlock());
stopBtn.addEventListener("click", () => stopBlock());


// --------------------
// UI init for gamepad panel
// --------------------
function initGamepadUI() {
  const gpSel = document.getElementById("gpIndex");
  const refreshBtn = document.getElementById("refreshGpBtn");
  if (gpSel) updateGamepadSelect(gpSel);
  if (refreshBtn && gpSel) refreshBtn.addEventListener("click", () => updateGamepadSelect(gpSel));

  const calXBtn = document.getElementById("calXBtn");
  const calYBtn = document.getElementById("calYBtn");

  async function doCal(which) {
    const gpIndex = parseInt(document.getElementById("gpIndex")?.value || "0", 10);
    const status = document.getElementById("gpStatus");
    if (status) status.textContent = `gamepad: CALIBRATING ${which} (move stick only in ${which} direction)`;
    const res = await calibrateAxis({ gpIndex, seconds: 2.0 });
    if (res.ok) {
      if (which === "X") document.getElementById("axX").value = String(res.axis);
      if (which === "Y") document.getElementById("axY").value = String(res.axis);
      if (status) status.textContent = `gamepad: ON (calibrated ${which} axis=${res.axis})`;
    } else {
      if (status) status.textContent = `gamepad: OFF (press any button)`;
    }
  }

  if (calXBtn) calXBtn.addEventListener("click", () => doCal("X"));
  if (calYBtn) calYBtn.addEventListener("click", () => doCal("Y"));

  setInterval(() => { if (gpSel) updateGamepadSelect(gpSel); }, 1500);
}

initGamepadUI();
