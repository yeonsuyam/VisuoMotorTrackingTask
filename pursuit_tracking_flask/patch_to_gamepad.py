import zipfile, os, shutil, re, sys, tempfile
from pathlib import Path

STYLE_EXTRA = r"""
.hint { opacity: 0.9; font-size: 13px; line-height: 1.35; margin-top: 8px; }
.small { font-size: 12px; opacity: 0.9; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.card {
  background: #0f1620;
  border: 1px solid #223044;
  border-radius: 10px;
  padding: 10px;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid #223044;
  background: rgba(15,22,32,0.8);
  font-size: 12px;
}
"""

GAMEPAD_HELPERS = r"""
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
"""

CAL_PANEL_HTML = r"""
<div class="panel">
  <h2>Input Device</h2>
  <div class="grid2">
    <div class="card">
      <div class="row">
        <label>Control device</label>
        <select id="inputMode">
          <option value="gamepad" selected>Joystick (Gamepad API)</option>
          <option value="mouse">Mouse (pointer lock)</option>
        </select>
      </div>

      <div class="row">
        <label>Gamepad</label>
        <select id="gpIndex"></select>
        <button id="refreshGpBtn" type="button">Refresh</button>
      </div>

      <div class="row">
        <label>Deadzone</label>
        <input id="deadzone" type="number" min="0" max="0.5" step="0.01" value="0.08"/>
      </div>

      <div class="row">
        <label>X axis index</label>
        <input id="axX" type="number" min="0" value="0"/>
        <label class="chk"><input id="invX" type="checkbox"/> invert</label>
      </div>

      <div class="row">
        <label>Y axis index</label>
        <input id="axY" type="number" min="0" value="1"/>
        <label class="chk"><input id="invY" type="checkbox" checked/> invert</label>
      </div>

      <div class="row">
        <label>Axis calibration</label>
        <button id="calXBtn" type="button">Calibrate X</button>
        <button id="calYBtn" type="button">Calibrate Y</button>
      </div>

      <div class="small">Tip: if no gamepad is detected, click the page and press any joystick button once.</div>
    </div>

    <div class="card">
      <div class="row">
        <label>Status</label>
        <span id="gpStatus" class="badge">gamepad: unknown</span>
      </div>
      <div class="small">Live axes:</div>
      <pre id="axesLive">(waiting)</pre>
      <div class="small">Use the live axes readout to verify which indices correspond to the stick you want.</div>
    </div>
  </div>
</div>
"""

def read_text(p: Path) -> str:
  return p.read_text(encoding="utf-8")

def write_text(p: Path, s: str):
  p.parent.mkdir(parents=True, exist_ok=True)
  p.write_text(s, encoding="utf-8")

def patch_css(work: Path):
  for app_dir in ["compensatory_tracking_flask", "pursuit_tracking_flask"]:
    css_path = work / app_dir / "static" / "style.css"
    css = read_text(css_path)
    if "grid2" not in css:
      css += "\n" + STYLE_EXTRA
    write_text(css_path, css)

def patch_html(work: Path, app_dir: str, old_controls_line: str, new_controls_line: str):
  p = work / app_dir / "templates" / "index.html"
  html = read_text(p)
  if "Input Device" not in html:
    html = html.replace('<div class="canvasWrap">', CAL_PANEL_HTML + "\n\n<div class=\"canvasWrap\">")
  html = html.replace(old_controls_line, new_controls_line)
  write_text(p, html)

def ensure_helpers(js: str) -> str:
  if "Gamepad helpers" in js:
    return js
  idx = js.find("let sessionId")
  if idx == -1:
    return GAMEPAD_HELPERS + "\n\n" + js
  return js[:idx] + GAMEPAD_HELPERS + "\n\n" + js[idx:]

def patch_compensatory_js(js: str) -> str:
  js = ensure_helpers(js)

  js = js.replace(
"""let cfg = {
  ctrlGain: 1.2,
  damping: 4.0,
  disturbSigma: 120.0,
  disturbTau: 0.6,
  boundsPad: 40,
  errThreshold: 60,
};""",
"""let cfg = {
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
};"""
  )

  # startBlock: read UI
  pat = re.compile(
r'async function startBlock\(\) \{\n  const pid = document\.getElementById\("pid"\)\.value\.trim\(\);\n  const blockSec = parseInt\(document\.getElementById\("blockSec"\)\.value, 10\);\n  const difficulty = document\.getElementById\("difficulty"\)\.value;\n  const thrPx = parseFloat\(document\.getElementById\("thrPx"\)\.value\);\n'
)
  m = pat.search(js)
  if m and "cfg.inputMode" not in m.group(0):
    ins = m.group(0) + (
"\n  // Input settings\n"
"  cfg.inputMode = document.getElementById(\"inputMode\")?.value || \"gamepad\";\n"
"  cfg.gpIndex = parseInt(document.getElementById(\"gpIndex\")?.value || \"0\", 10);\n"
"  cfg.deadzone = parseFloat(document.getElementById(\"deadzone\")?.value || \"0.08\");\n"
"  cfg.axX = parseInt(document.getElementById(\"axX\")?.value || \"0\", 10);\n"
"  cfg.axY = parseInt(document.getElementById(\"axY\")?.value || \"1\", 10);\n"
"  cfg.invX = !!document.getElementById(\"invX\")?.checked;\n"
"  cfg.invY = !!document.getElementById(\"invY\")?.checked;\n"
    )
    js = pat.sub(ins, js, count=1)

  # mouse guard
  js = js.replace(
"""function onMouseMove(e) {
  if (!running) return;
  if (document.pointerLockElement !== canvas) return;

  // Mouse deltas act like a corrective control signal on velocity.
  vel.x += cfg.ctrlGain * e.movementX;
  vel.y += cfg.ctrlGain * e.movementY;
}
""",
"""function onMouseMove(e) {
  if (!running) return;
  if (cfg.inputMode !== "mouse") return;
  if (document.pointerLockElement !== canvas) return;

  // Mouse deltas act like a corrective control signal on velocity.
  vel.x += cfg.ctrlGain * e.movementX;
  vel.y += cfg.ctrlGain * e.movementY;
}
"""
  )

  # step(): joystick acceleration
  step_hdr = "  const w = canvas.width, h = canvas.height;\n  const dtSec = Math.min(0.033, (tNowMs - lastT) / 1000);\n  lastT = tNowMs;\n"
  if "vel.x += s.x * cfg.joyAccel" not in js:
    js = js.replace(
      step_hdr,
      step_hdr +
"\n  // Joystick input (recommended)\n"
"  if (cfg.inputMode === \"gamepad\") {\n"
"    const gp = getGamepadByIndex(cfg.gpIndex);\n"
"    const s = readStick(gp, cfg.axX, cfg.axY, cfg.invX, cfg.invY, cfg.deadzone);\n"
"    if (s.ok) {\n"
"      vel.x += s.x * cfg.joyAccel * dtSec;\n"
"      vel.y += s.y * cfg.joyAccel * dtSec;\n"
"      vel.x = clamp(vel.x, -cfg.joyMaxVel, cfg.joyMaxVel);\n"
"      vel.y = clamp(vel.y, -cfg.joyMaxVel, cfg.joyMaxVel);\n"
"    }\n"
"  }\n"
    )

  # canvas click: pointer lock only if mouse
  js = js.replace(
"""canvas.addEventListener("click", () => {
  if (!running) return;
  canvas.requestPointerLock();
});""",
"""canvas.addEventListener("click", () => {
  if (!running) return;
  if (cfg.inputMode === "mouse") canvas.requestPointerLock();
});"""
  )

  # HUD + live axes panel hook (simple: add if elements exist)
  if "axesLiveEl" not in js:
    js = js.replace(
"""  hud.textContent =
    `t=${elapsed.toFixed(1)}s  pointer=${lock}\n` +
    `err=${err.toFixed(1)}px  out>${cfg.errThreshold}px=${out ? "YES" : "NO"}\n` +
    `control: mouse move (pointer lock on canvas)`;""",
"""  const gp = getGamepadByIndex(cfg.gpIndex);
  const s = readStick(gp, cfg.axX, cfg.axY, cfg.invX, cfg.invY, cfg.deadzone);
  const gpOk = (cfg.inputMode === "gamepad" && s.ok);
  const axesStr = s.ok ? fmtAxes(s.axes) : "";
  const gpStatusEl = document.getElementById("gpStatus");
  const axesLiveEl = document.getElementById("axesLive");
  if (gpStatusEl) gpStatusEl.textContent = gpOk ? `gamepad: ON` : `gamepad: OFF (press any button)`;
  if (axesLiveEl) axesLiveEl.textContent = s.ok ? axesStr : "(no data)";

  hud.textContent =
    `t=${elapsed.toFixed(1)}s  input=${cfg.inputMode}\n` +
    `err=${err.toFixed(1)}px  out>${cfg.errThreshold}px=${out ? "YES" : "NO"}\n` +
    (cfg.inputMode === "mouse" ? `pointer=${lock}  control: mouse move\n` : `control: joystick axes ${cfg.axX}/${cfg.axY}\n`) +
    (s.ok ? `stick x=${s.x.toFixed(2)} y=${s.y.toFixed(2)}\n` : `stick (no signal)\n`);"""
    )

  # UI init append
  if "function initGamepadUI()" not in js:
    js += r"""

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
"""
  return js

def patch_pursuit_js(js: str) -> str:
  js = ensure_helpers(js)

  js = js.replace(
"""let cfg = {
  targetR: 10,
  speed: 120,      // px/sec (effective)
  pathScale: 0.38, // fraction of canvas
  boundsPad: 30,
};""",
"""let cfg = {
  targetR: 10,
  speed: 120,      // target motion
  pathScale: 0.38, // fraction of canvas
  boundsPad: 30,

  // Input
  inputMode: "gamepad", // "gamepad" | "mouse"
  gpIndex: 0,
  axX: 0,
  axY: 1,
  invX: false,
  invY: true,
  deadzone: 0.08,
  joySpeed: 500,   // px/s cursor speed
};"""
  )

  pat = re.compile(
r'async function startBlock\(\) \{\n  const pid = document\.getElementById\("pid"\)\.value\.trim\(\);\n  const blockSec = parseInt\(document\.getElementById\("blockSec"\)\.value, 10\);\n  const difficulty = document\.getElementById\("difficulty"\)\.value;\n  const targetR = parseFloat\(document\.getElementById\("targetR"\)\.value\);\n'
)
  m = pat.search(js)
  if m and "cfg.inputMode" not in m.group(0):
    ins = m.group(0) + (
"\n  // Input settings\n"
"  cfg.inputMode = document.getElementById(\"inputMode\")?.value || \"gamepad\";\n"
"  cfg.gpIndex = parseInt(document.getElementById(\"gpIndex\")?.value || \"0\", 10);\n"
"  cfg.deadzone = parseFloat(document.getElementById(\"deadzone\")?.value || \"0.08\");\n"
"  cfg.axX = parseInt(document.getElementById(\"axX\")?.value || \"0\", 10);\n"
"  cfg.axY = parseInt(document.getElementById(\"axY\")?.value || \"1\", 10);\n"
"  cfg.invX = !!document.getElementById(\"invX\")?.checked;\n"
"  cfg.invY = !!document.getElementById(\"invY\")?.checked;\n"
    )
    js = pat.sub(ins, js, count=1)

  js = js.replace(
"""function onMouseMove(e) {
  if (!running) return;
  if (document.pointerLockElement !== canvas) return;
  cursor.x = clamp(cursor.x + e.movementX, cfg.boundsPad, canvas.width - cfg.boundsPad);
  cursor.y = clamp(cursor.y + e.movementY, cfg.boundsPad, canvas.height - cfg.boundsPad);
}
""",
"""function onMouseMove(e) {
  if (!running) return;
  if (cfg.inputMode !== "mouse") return;
  if (document.pointerLockElement !== canvas) return;
  cursor.x = clamp(cursor.x + e.movementX, cfg.boundsPad, canvas.width - cfg.boundsPad);
  cursor.y = clamp(cursor.y + e.movementY, cfg.boundsPad, canvas.height - cfg.boundsPad);
}
"""
  )

  js = js.replace(
"""canvas.addEventListener("click", () => {
  if (!running) return;
  canvas.requestPointerLock();
});""",
"""canvas.addEventListener("click", () => {
  if (!running) return;
  if (cfg.inputMode === "mouse") canvas.requestPointerLock();
});"""
  )

  if "Joystick cursor update (recommended)" not in js:
    js = js.replace(
"  const tSec = (tNowMs - t0) / 1000;\n  updateTarget(tSec);\n\n  const err = Math.hypot(cursor.x - target.x, cursor.y - target.y);\n",
"  const tSec = (tNowMs - t0) / 1000;\n  updateTarget(tSec);\n\n"
"  // Joystick cursor update (recommended)\n"
"  if (cfg.inputMode === \"gamepad\") {\n"
"    const gp = getGamepadByIndex(cfg.gpIndex);\n"
"    const s = readStick(gp, cfg.axX, cfg.axY, cfg.invX, cfg.invY, cfg.deadzone);\n"
"    if (s.ok) {\n"
"      cursor.x = clamp(cursor.x + s.x * cfg.joySpeed * dtSec, cfg.boundsPad, canvas.width - cfg.boundsPad);\n"
"      cursor.y = clamp(cursor.y + s.y * cfg.joySpeed * dtSec, cfg.boundsPad, canvas.height - cfg.boundsPad);\n"
"    }\n"
"  }\n\n"
"  const err = Math.hypot(cursor.x - target.x, cursor.y - target.y);\n"
    )

  if "axesLiveEl" not in js:
    js = js.replace(
"""  const lock = (document.pointerLockElement === canvas) ? "LOCKED" : "UNLOCKED";
  hud.textContent =
    `t=${tSec.toFixed(1)}s  pointer=${lock}\n` +
    `err=${err.toFixed(1)}px  targetR=${cfg.targetR}px\n` +
    `control: mouse move (pointer lock on canvas)`;
}""",
"""  const lock = (document.pointerLockElement === canvas) ? "LOCKED" : "UNLOCKED";

  const gp = getGamepadByIndex(cfg.gpIndex);
  const s = readStick(gp, cfg.axX, cfg.axY, cfg.invX, cfg.invY, cfg.deadzone);
  const gpOk = (cfg.inputMode === "gamepad" && s.ok);
  const axesStr = s.ok ? fmtAxes(s.axes) : "";
  const gpStatusEl = document.getElementById("gpStatus");
  const axesLiveEl = document.getElementById("axesLive");
  if (gpStatusEl) gpStatusEl.textContent = gpOk ? `gamepad: ON` : `gamepad: OFF (press any button)`;
  if (axesLiveEl) axesLiveEl.textContent = s.ok ? axesStr : "(no data)";

  hud.textContent =
    `t=${tSec.toFixed(1)}s  input=${cfg.inputMode}\n` +
    `err=${err.toFixed(1)}px  targetR=${cfg.targetR}px\n` +
    (cfg.inputMode === "mouse" ? `pointer=${lock}  control: mouse move\n` : `control: joystick axes ${cfg.axX}/${cfg.axY}\n`) +
    (s.ok ? `stick x=${s.x.toFixed(2)} y=${s.y.toFixed(2)}\n` : `stick (no signal)\n`);
}"""
    )

  if "function initGamepadUI()" not in js:
    js += r"""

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
"""
  return js

def patch_js(work: Path):
  # compensatory
  p = work / "compensatory_tracking_flask" / "static" / "exp.js"
  js = read_text(p)
  js = patch_compensatory_js(js)
  write_text(p, js)

  # pursuit
  p = work / "pursuit_tracking_flask" / "static" / "exp.js"
  js = read_text(p)
  js = patch_pursuit_js(js)
  write_text(p, js)

def zip_dir(src: Path, out_zip: Path):
  if out_zip.exists():
    out_zip.unlink()
  with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(src):
      for fn in files:
        fp = Path(root) / fn
        arc = fp.relative_to(src)
        z.write(fp, arc.as_posix())

def main():
  if len(sys.argv) != 3:
    print("Usage: python patch_to_gamepad.py <input_zip> <output_zip>")
    sys.exit(2)

  in_zip = Path(sys.argv[1]).resolve()
  out_zip = Path(sys.argv[2]).resolve()

  if not in_zip.exists():
    raise FileNotFoundError(in_zip)

  tmp = Path(tempfile.mkdtemp(prefix="pinbutton_patch_"))
  try:
    with zipfile.ZipFile(in_zip, "r") as z:
      z.extractall(tmp)

    patch_css(tmp)

    patch_html(
      tmp, "compensatory_tracking_flask",
      "<p><b>Controls:</b> move the mouse (pointer locked). Press <kbd>Esc</kbd> to unlock pointer if needed.</p>",
      "<p><b>Controls:</b> joystick (recommended) or mouse (pointer lock). Use the Input Device panel to configure axes.</p>"
    )
    patch_html(
      tmp, "pursuit_tracking_flask",
      "<p><b>Controls:</b> move mouse (pointer locked). Press <kbd>Esc</kbd> to unlock.</p>",
      "<p><b>Controls:</b> joystick (recommended) or mouse (pointer lock). Use the Input Device panel to configure axes.</p>"
    )

    patch_js(tmp)
    zip_dir(tmp, out_zip)
    print("Wrote:", out_zip)

  finally:
    shutil.rmtree(tmp, ignore_errors=True)

if __name__ == "__main__":
  main()
