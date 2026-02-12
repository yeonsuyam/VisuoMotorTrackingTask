const noticeEl = document.getElementById("notice");
let lastUpdated = 0;

async function pollMessage() {
  try {
    const r = await fetch("/api/message", { cache: "no-store" });
    const data = await r.json();
    if (data.updated_ms && data.updated_ms !== lastUpdated) {
      lastUpdated = data.updated_ms;
      noticeEl.textContent = data.text || "";
    }
  } catch (e) {
    // 로컬 실험에서는 조용히 무시해도 됨
  }
}

// 1~2초면 충분 (1분에 1번 업데이트라서)
setInterval(pollMessage, 1000);
pollMessage();
