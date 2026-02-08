
from __future__ import annotations

import json
import time
import uuid
from pathlib import Path
from typing import Any, Dict

from flask import Flask, jsonify, render_template, request

APP_ROOT = Path(__file__).resolve().parent
DATA_DIR = APP_ROOT / "data"
DATA_DIR.mkdir(exist_ok=True)

app = Flask(__name__)


@app.get("/")
def index():
    return render_template("index.html")


@app.post("/api/new_session")
def new_session():
    session_id = str(uuid.uuid4())
    return jsonify({"session_id": session_id, "server_time_ms": int(time.time() * 1000)})


@app.post("/api/save_block")
def save_block():
    payload: Dict[str, Any] = request.get_json(force=True)  # type: ignore
    for k in ["session_id", "block_meta", "samples"]:
        if k not in payload:
            return jsonify({"ok": False, "error": f"missing key: {k}"}), 400

    ts = time.strftime("%Y%m%d_%H%M%S")
    fname = f"{payload['session_id']}_{ts}_compensatory.json"
    out_path = DATA_DIR / fname

    with out_path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)

    return jsonify({"ok": True, "saved_as": fname})


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5001, debug=True)
