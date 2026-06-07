const form = document.getElementById("form");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
const logCountEl = document.getElementById("logCount");

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = "status " + cls;
  statusEl.title = text;
}

function classifyLog(line) {
  if (/❌|错误|失败|异常/.test(line)) return "l-err";
  if (/⏸|暂停|跳过|⚠/.test(line)) return "l-warn";
  if (/✅|✓|完成|已采集/.test(line)) return "l-ok";
  if (/\[页面\]/.test(line)) return "l-page";
  return "l-info";
}

function renderLogList(lines) {
  logEl.innerHTML = "";
  lines.forEach(l => {
    const li = document.createElement("li");
    li.className = classifyLog(l);
    li.textContent = l;
    logEl.appendChild(li);
  });
  logCountEl.textContent = String(lines.length);
}

function appendLog(line) {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const full = `[${time}] ${line}`;
  const li = document.createElement("li");
  li.className = classifyLog(full);
  li.textContent = full;
  logEl.appendChild(li);
  while (logEl.childNodes.length > 200) logEl.removeChild(logEl.firstChild);
  logCountEl.textContent = String(logEl.childNodes.length);
  logEl.scrollTop = logEl.scrollHeight;
}

async function refreshState() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATE" }).catch(() => null);
  const state = resp && resp.state;
  if (!state) return;
  if (state.running) {
    startBtn.disabled = true;
    stopBtn.disabled = false;
    if (state.paused) setStatus(`已暂停 · ${state.pausedReason || ""}`, "paused");
    else setStatus(`${state.phase || "运行中"} ${state.collected}/${state.target}`, "running");
  } else {
    startBtn.disabled = false;
    stopBtn.disabled = true;
    if (state.lastError) setStatus("错误：" + state.lastError, "error");
    else if (state.lastFinishedAt) setStatus(`完成 ${state.collected}/${state.target}`, "done");
    else setStatus("等待开始", "idle");
  }
  if (Array.isArray(state.recentLogs)) {
    renderLogList(state.recentLogs);
    logEl.scrollTop = logEl.scrollHeight;
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    company: document.getElementById("company").value.trim(),
    keyword: document.getElementById("keyword").value.trim(),
    city: document.getElementById("city").value.trim(),
    salaryMin: parseFloat(document.getElementById("salaryMin").value) || 0,
    salaryMax: parseFloat(document.getElementById("salaryMax").value) || 0,
    maxCount: parseInt(document.getElementById("maxCount").value, 10) || 20,
    folder: document.getElementById("folder").value.trim(),
  };
  if (!payload.keyword || !payload.city) {
    setStatus("请填写关键词与城市", "error");
    return;
  }
  const resp = await chrome.runtime.sendMessage({ type: "START", payload });
  if (resp && resp.ok) {
    setStatus("启动中…", "running");
  } else {
    setStatus("启动失败：" + (resp && resp.error || "未知错误"), "error");
  }
});

stopBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "STOP" });
  setStatus("已请求停止", "idle");
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "STATE_UPDATE") refreshState();
  if (msg.type === "LOG") appendLog(msg.line);
});

refreshState();
setInterval(refreshState, 1500);
