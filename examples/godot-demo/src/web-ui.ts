export const WEB_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>kkrpc × GodotJS Remote Controller</title>
<style>
  :root {
    --bg: #0b1020;
    --panel: #11182c;
    --border: #1f2b49;
    --cyan: #22d3ee;
    --green: #34d399;
    --amber: #fbbf24;
    --rose: #fb7185;
    --text: #e2e8f0;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: radial-gradient(circle at top right, #162244 0%, var(--bg) 55%);
    color: var(--text);
    min-height: 100vh;
  }
  .wrap { max-width: 1020px; margin: 0 auto; display: grid; gap: 14px; }
  .header {
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;
    padding: 16px 20px; border-radius: 12px;
    background: var(--panel); border: 1px solid var(--border);
  }
  .header h1 { margin: 0; font-size: 18px; }
  .badge {
    font-size: 12px; padding: 5px 12px; border-radius: 999px; font-weight: 600;
    background: rgba(34, 211, 238, 0.14); color: var(--cyan); border: 1px solid rgba(34, 211, 238, 0.35);
  }
  .badge.ok { background: rgba(52, 211, 153, 0.16); color: var(--green); border-color: rgba(52, 211, 153, 0.45); }
  .guide {
    padding: 14px 18px; border-radius: 12px;
    background: rgba(17, 24, 44, 0.85); border: 1px solid #26365e;
    font-size: 13px; line-height: 1.65; color: #cbd5e1;
  }
  .guide b { color: var(--cyan); }
  .guide code {
    background: #070b16; border: 1px solid var(--border); padding: 2px 6px; border-radius: 5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--amber);
  }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .card {
    padding: 16px; border-radius: 12px;
    background: var(--panel); border: 1px solid var(--border);
  }
  .card h2 { margin: 0 0 12px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.7px; color: var(--muted); }
  .stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .stat { padding: 9px 11px; border-radius: 8px; background: rgba(11, 16, 32, 0.7); border: 1px solid var(--border); }
  .stat .k { font-size: 11px; color: var(--muted); }
  .stat .v { font-size: 17px; font-weight: 700; margin-top: 2px; color: var(--cyan); }
  .control-box { display: flex; gap: 16px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .dpad { display: grid; grid-template-columns: repeat(3, 52px); grid-template-rows: repeat(2, 52px); gap: 6px; }
  .dpad-btn {
    display: flex; align-items: center; justify-content: center;
    border-radius: 8px; background: #17223d; border: 1px solid #2b3c66;
    font-weight: 700; font-size: 15px; color: var(--text); user-select: none; touch-action: none;
    cursor: pointer;
  }
  .dpad-btn.active { background: rgba(34, 211, 238, 0.25); border-color: var(--cyan); color: var(--cyan); transform: scale(0.96); }
  .dpad-empty { visibility: hidden; }
  .btns { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; flex: 1; min-width: 240px; }
  button {
    cursor: pointer; border-radius: 8px; padding: 9px 11px; font-size: 12.5px; font-weight: 600;
    background: #17223d; color: var(--text); border: 1px solid #2b3c66;
    transition: transform 0.06s ease, border-color 0.15s ease, background 0.15s ease;
  }
  button:hover { border-color: var(--cyan); background: #1c2a4d; }
  button:active { transform: scale(0.98); }
  button.primary { background: rgba(34, 211, 238, 0.16); border-color: rgba(34, 211, 238, 0.5); color: var(--cyan); }
  button.danger { background: rgba(251, 113, 133, 0.14); border-color: rgba(251, 113, 133, 0.45); color: var(--rose); }
  button.amber { background: rgba(251, 191, 36, 0.14); border-color: rgba(251, 191, 36, 0.45); color: var(--amber); }
  .log {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
    background: #070b16; border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 12px; height: 180px; overflow-y: auto; line-height: 1.55;
  }
  .log-line { color: #cbd5e1; }
  .log-line span.ts { color: #64748b; }
  .log-line span.ok { color: var(--green); }
  .log-line span.err { color: var(--rose); }
  @media (max-width: 780px) { .grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <h1>kkrpc × GodotJS Remote Controller</h1>
      <div style="font-size:12px;color:var(--muted);margin-top:4px;">
        Pipeline: <b>Browser JS</b> ↔ WebSocket ↔ <b>Bun Child</b> ↔ stdio JSONL (<code>kkrpc/godot</code>) ↔ <b>GodotJS Game</b>
      </div>
    </div>
    <span id="status" class="badge">Connecting...</span>
  </div>

  <div class="guide">
    <b>How to Use:</b><br/>
    1. <b>Browser Keyboard Control</b>: Keep focus on this browser tab and press <code>W</code> <code>A</code> <code>S</code> <code>D</code> or <code>Arrow Keys</code> to steer the ship inside Godot in real time, and <code>Space</code> / <code>Enter</code> to start or restart (or use the on-screen D-pad for mouse/touch).<br/>
    2. <b>Cross-Device LAN Control</b>: Open <span id="lan-urls"><code>http://&lt;your-lan-ip&gt;:4173</code></span> from another computer or phone on the same network to remotely control the Godot game running on this machine.<br/>
    3. <b>Bidirectional RPC Demo</b>: The action buttons call Godot's exposed <code>GodotGameAPI</code> via <code>kkrpc</code> (spawn orbs, spawn hazard bursts, clear hazards, change speed/difficulty/UI zoom), while Godot continuously calls the Bun child's <code>DirectorAPI</code> for wave generation and score persistence.
  </div>

  <div class="grid">
    <div class="card">
      <h2>Remote Controls (WASD / Arrows / Touch)</h2>
      <div class="control-box">
        <div class="dpad">
          <div class="dpad-empty"></div>
          <div id="key-up" class="dpad-btn" data-dir="up">W / ↑</div>
          <div class="dpad-empty"></div>
          <div id="key-left" class="dpad-btn" data-dir="left">A / ←</div>
          <div id="key-down" class="dpad-btn" data-dir="down">S / ↓</div>
          <div id="key-right" class="dpad-btn" data-dir="right">D / →</div>
        </div>
        <div class="btns">
          <button class="primary" onclick="sendAction('startOrRestart')">Start / Restart (Space)</button>
          <button class="amber" onclick="sendAction('spawnOrbs', 3)">Spawn +3 Orbs</button>
          <button class="danger" onclick="sendAction('spawnBurst', 6)">Spawn 6 Hazards</button>
          <button onclick="sendAction('clearHazards')">Clear All Hazards</button>
          <button onclick="sendAction('setDifficulty', 'chill')">Chill</button>
          <button onclick="sendAction('setDifficulty', 'normal')">Normal</button>
          <button class="danger" onclick="sendAction('setDifficulty', 'chaos')">Chaos</button>
          <button onclick="sendAction('setPlayerSpeed', 480)">Turbo (480)</button>
          <button onclick="sendAction('setPlayerSpeed', 300)">Speed (300)</button>
          <button class="primary" onclick="sendAction('setUiZoom', 1.35)">Zoom 135%</button>
          <button onclick="sendAction('setUiZoom', 1.0)">Zoom 100%</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Live Godot State (godot.getState())</h2>
      <div class="stats">
        <div class="stat"><div class="k">Mode</div><div id="s-mode" class="v">-</div></div>
        <div class="stat"><div class="k">Score / High</div><div id="s-score" class="v">0 / 0</div></div>
        <div class="stat"><div class="k">Player (x, y)</div><div id="s-pos" class="v">0, 0</div></div>
        <div class="stat"><div class="k">Diff / Speed / Zoom</div><div id="s-diff" class="v">-</div></div>
        <div class="stat"><div class="k">Hazards</div><div id="s-hazards" class="v">0</div></div>
        <div class="stat"><div class="k">Bonus Orbs</div><div id="s-orbs" class="v">0</div></div>
      </div>
    </div>
  </div>

  <div class="card">
    <h2>JS → Godot RPC Wire Log</h2>
    <div id="log" class="log"></div>
  </div>
</div>

<script>
const LAN_URLS = __LAN_URLS_JSON__;
const logEl = document.getElementById("log");
const statusEl = document.getElementById("status");
const lanEl = document.getElementById("lan-urls");
if (Array.isArray(LAN_URLS) && LAN_URLS.length > 0) {
  lanEl.innerHTML = LAN_URLS.map((u) => '<code>' + u + '</code>').join(' or ');
}

function addLog(msg, ok = true) {
  const ts = new Date().toLocaleTimeString();
  const div = document.createElement("div");
  div.className = "log-line";
  div.innerHTML = '<span class="ts">[' + ts + ']</span> <span class="' + (ok ? 'ok' : 'err') + '">' + msg + '</span>';
  logEl.prepend(div);
  while (logEl.children.length > 50) logEl.lastChild.remove();
}

let ws;
let reqSeq = 1;
const pressed = { up: false, down: false, left: false, right: false };
let lastSent = "";

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(proto + "//" + location.host + "/ws");
  ws.onopen = () => {
    statusEl.textContent = "WebSocket Connected to GodotJS";
    statusEl.classList.add("ok");
    addLog("WebSocket connected (" + location.host + ")");
  };
  ws.onclose = () => {
    statusEl.textContent = "Disconnected - Reconnecting...";
    statusEl.classList.remove("ok");
    setTimeout(connectWs, 1000);
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.t === "state" && msg.state) renderState(msg.state);
      else if (msg.t === "ack") {
        addLog('→ godot.' + msg.action + '(' + (msg.arg !== undefined ? JSON.stringify(msg.arg) : '') + ') ⇒ ' + JSON.stringify(msg.result) + ' (' + msg.ms + 'ms)');
      } else if (msg.t === "err") {
        addLog('✗ ' + msg.error, false);
      }
    } catch {}
  };
}

function renderState(data) {
  document.getElementById('s-mode').textContent = data.mode.toUpperCase();
  document.getElementById('s-score').textContent = data.score + ' / ' + data.highScore;
  document.getElementById('s-pos').textContent = Math.round(data.playerX) + ', ' + Math.round(data.playerY);
  document.getElementById('s-diff').textContent = data.difficulty + ' / ' + data.playerSpeed + ' / ' + Math.round((data.uiScale || 1) * 100) + '%';
  document.getElementById('s-hazards').textContent = data.hazardCount;
  document.getElementById('s-orbs').textContent = data.orbCount;
}

function syncInput() {
  document.getElementById('key-up').classList.toggle('active', pressed.up);
  document.getElementById('key-down').classList.toggle('active', pressed.down);
  document.getElementById('key-left').classList.toggle('active', pressed.left);
  document.getElementById('key-right').classList.toggle('active', pressed.right);

  const mx = (pressed.right ? 1 : 0) - (pressed.left ? 1 : 0);
  const my = (pressed.down ? 1 : 0) - (pressed.up ? 1 : 0);
  const sig = mx + "," + my;
  if (sig === lastSent) return;
  lastSent = sig;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ t: "input", mx, my }));
  }
}

function sendAction(action, arg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ t: "action", reqId: reqSeq++, action, arg }));
  } else {
    addLog("WebSocket not connected", false);
  }
}

const keyMap = {
  KeyW: "up", ArrowUp: "up",
  KeyS: "down", ArrowDown: "down",
  KeyA: "left", ArrowLeft: "left",
  KeyD: "right", ArrowRight: "right"
};

window.addEventListener("keydown", (e) => {
  if (e.code === "Space" || e.code === "Enter") {
    e.preventDefault();
    if (!e.repeat) sendAction("startOrRestart");
    return;
  }
  const dir = keyMap[e.code];
  if (dir) {
    e.preventDefault();
    pressed[dir] = true;
    syncInput();
  }
});

window.addEventListener("keyup", (e) => {
  const dir = keyMap[e.code];
  if (dir) {
    pressed[dir] = false;
    syncInput();
  }
});

window.addEventListener("blur", () => {
  pressed.up = pressed.down = pressed.left = pressed.right = false;
  syncInput();
});

for (const el of document.querySelectorAll(".dpad-btn")) {
  const dir = el.getAttribute("data-dir");
  const setDir = (on) => { pressed[dir] = on; syncInput(); };
  el.addEventListener("pointerdown", (e) => { e.preventDefault(); setDir(true); });
  el.addEventListener("pointerup", () => setDir(false));
  el.addEventListener("pointerleave", () => setDir(false));
  el.addEventListener("pointercancel", () => setDir(false));
}

connectWs();
</script>
</body>
</html>`
