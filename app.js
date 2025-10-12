// app.js  (ES Module) — LIVE updates + sensors listener + robust status

// Firebase v9 (modular) via CDN
import { initializeApp } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js";
import {
  getDatabase,
  ref,
  onValue,
  set,
  off,
} from "https://www.gstatic.com/firebasejs/9.23.0/firebase-database.js";
import {
  getAuth,
  signInAnonymously,
} from "https://www.gstatic.com/firebasejs/9.23.0/firebase-auth.js";

/* ---------- Firebase init (NON-BLOCKING AUTH) ---------- */
const app = initializeApp(window.__APP_CONFIG__ || {});
const db = getDatabase(app);

try {
  signInAnonymously(getAuth(app)).catch((e) =>
    console.warn(
      "[auth] anonymous sign-in failed (continuing):",
      e?.message || e
    )
  );
} catch (e) {
  console.warn("[auth] sign-in threw (continuing):", e?.message || e);
}

/* ---------- Helpers ---------- */
const $ = (id) => document.getElementById(id);
const toast = (m) => {
  const el = $("toast");
  if (!el) {
    alert(m);
    return;
  }
  el.textContent = m;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 1500);
};

// Prefer epoch ms (true wall time) if available, else treat snapshot as fresh
function computeAgeMsFromState(obj) {
  const epoch = Number(obj?.timestamp_epoch_ms);
  if (Number.isFinite(epoch) && epoch > 1600000000000) {
    return Date.now() - epoch;
  }
  return 0;
}
function computeAgeFromServerTs(ts) {
  const ms = Number(ts);
  return Number.isFinite(ms)
    ? Math.max(0, Date.now() - ms)
    : Number.POSITIVE_INFINITY;
}

/* ---------- Connection Indicator ---------- */
function updateConnectionIndicator(isConnected, dataAgeMs) {
  const indicator = document.getElementById("connectionStatus");
  if (!indicator) return;
  if (isConnected && dataAgeMs < 60000) {
    indicator.textContent = "🟢 ESP32 Live";
    indicator.style.color = "#4CAF50";
  } else if (dataAgeMs < 300000) {
    indicator.textContent = "🟡 ESP32 Stale";
    indicator.style.color = "#FF9800";
  } else {
    indicator.textContent = "🔴 ESP32 Offline";
    indicator.style.color = "#f44336";
  }
}

/* ---------- Devices (match firmware ch order) ---------- */
const DEV = [
  { id: 0, name: "Plug S3 (K1)", icon: "🔌", watt: 100 },
  { id: 1, name: "Plug S2 (K2)", icon: "🔌", watt: 150 },
  { id: 2, name: "Plug S1 (K3)", icon: "🔌", watt: 200 },
  { id: 3, name: "Light (K4)", icon: "💡", watt: 60 },
];

/* ---------- Live state ---------- */
let selectedDevice = null;
let lastState = {
  relays: [false, false, false, false],
  current: [0, 0, 0, 0],
  power: [0, 0, 0, 0],
  energy_kwh: [0, 0, 0, 0],
  energy_kwh_month: [0, 0, 0, 0],
  energy_kwh_last_month: [0, 0, 0, 0],
  manual_switch: [false, false, false, false],
  web_override_active: [false, false, false, false],
  web_override_value: [false, false, false, false],
  power_forced_off_by_manual: [false, false, false, false],
  active_control: [0, 0, 0, 0], // 0=none, 1=mobile, 2=schedule, 3=web, 4=manual, 5=permanent
  auto_light: false,
  timestamp_ms: 0,
};
let env = { temp_c: null, ldr_raw: null, motion: false };

// Pending command tracking
const pendingCommands = new Map(); // ch -> { wanted, ts, timeoutId }
const ackHealth = [0, 0, 0, 0]; // last ack timestamp per channel (ms since epoch)

// render scheduler
let renderScheduled = false;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderQuick();
    renderConsumption();
    renderEnv();
    updateMonthlyChart();
    if (selectedDevice) renderDeviceDetails();
    renderScheduled = false;
  });
}

/* ---------- Renderers ---------- */
function renderQuick() {
  const root = $("quickActions");
  if (!root) return;
  const query = ($("search")?.value || "").toLowerCase();
  root.innerHTML = "";

  DEV.filter((d) => d.name.toLowerCase().includes(query)).forEach((d) => {
    const webOn = !!lastState.relays?.[d.id];
    const manualOn = !!lastState.manual_switch?.[d.id];
    const webOverrideActive = !!lastState.web_override_active?.[d.id];
    const webOverrideValue = !!lastState.web_override_value?.[d.id];
    const forcedOffByManual = !!lastState.power_forced_off_by_manual?.[d.id];
    const deviceActuallyOn = webOn;

    const temperature = lastState.temperature?.[d.id] ?? 20;
    const currentA = Number(lastState.current?.[d.id] || 0);
    const powerW = Number(lastState.power?.[d.id] || 0);

    const btn = document.createElement("button");
    btn.className = `qa-btn ${selectedDevice?.id === d.id ? "selected" : ""}`;
    btn.innerHTML = `
      <div style="font-size:22px">${d.icon}</div>
      <small>${d.name}</small>
      <div class="status-row">
        <div class="pill ${
          webOn ? "ok" : ""
        }" title="Web Control Status">Web: ${webOn ? "ON" : "OFF"}</div>
        <div class="pill ${
          manualOn ? "info" : ""
        }" title="Manual Switch Status">Manual: ${manualOn ? "ON" : "OFF"}</div>
      </div>
      ${
        webOverrideActive
          ? `<div style="margin-top:6px;font-size:11px;color:#666;text-align:center">Override: Web set ${
              webOverrideValue ? "ON" : "OFF"
            }</div>`
          : ""
      }
      <div class="device-status" style="text-align:center;margin:4px 0;font-weight:bold;color:${
        deviceActuallyOn ? "#4CAF50" : "#f44336"
      };">
        Device: ${deviceActuallyOn ? "ON" : "OFF"}
      </div>
      ${
        forcedOffByManual
          ? `<div style="margin-top:6px;font-size:11px;color:#b00020;text-align:center">Power: OFF (manual forced)</div>`
          : ""
      }
      <div class="metrics-row">
        <div class="metric-item">Current: ${currentA.toFixed(2)} A</div>
        <div class="metric-item">Power: ${powerW.toFixed(1)} W</div>
        <div class="metric-item">ACK: ${
          ackHealth[d.id]
            ? `${Math.round((Date.now() - ackHealth[d.id]) / 1000)}s ago`
            : "never"
        }</div>
        ${
          d.id < 3
            ? `<div class="metric-item">Temp: ${Number(temperature).toFixed(
                1
              )}°C</div>`
            : ""
        }
      </div>
    `;
    btn.onclick = (e) => {
      e.preventDefault();
      selectDevice(d);
    };
    root.appendChild(btn);
  });

  const add = document.createElement("button");
  add.className = "qa-btn qa-add";
  add.innerHTML = `<div style="font-size:24px">+</div><small>Add Device</small>`;
  add.onclick = () => showAddDevicePopup();
  root.appendChild(add);
}

function selectDevice(d) {
  selectedDevice = d;
  renderQuick();
  renderDeviceDetails();
}

function renderDeviceDetails() {
  if (!selectedDevice) return;
  const ch = selectedDevice.id;
  const webOn = !!lastState.relays?.[ch];
  const manualOn = !!lastState.manual_switch?.[ch];
  const webOverrideActive = !!lastState.web_override_active?.[ch];
  const webOverrideValue = !!lastState.web_override_value?.[ch];
  const forcedOffByManual = !!lastState.power_forced_off_by_manual?.[ch];
  const temperature = lastState.temperature?.[ch] ?? 20;
  const current = Number(lastState.current?.[ch] || 0);
  const power = Number(lastState.power?.[ch] || 0);
  const energy = Number(lastState.energy_kwh?.[ch] || 0);

  const wrap = $("deviceDetail");
  if (!wrap) return;

  const activeControl = lastState.active_control?.[ch] || 0;
  const controlType = (() => {
    switch (activeControl) {
      case 1:
        return { name: "Mobile Switch", class: "mobile" };
      case 2:
        return { name: "Schedule", class: "schedule" };
      case 3:
        return { name: "Web Override", class: "web" };
      case 4:
        return { name: "Manual Switch", class: "manual" };
      case 5:
        return { name: "Permanent Switch", class: "permanent" };
      default:
        return { name: "None", class: "" };
    }
  })();

  wrap.innerHTML = `
    <div class="title">${selectedDevice.icon} ${selectedDevice.name}</div>

    <div class="priority-info" style="margin-top: 16px;">
      <div class="control-status" style="margin-bottom: 16px; padding: 12px; background: #f8f9fa; border-radius: 8px;">
        <div style="font-size: 12px; color: #666; margin-bottom: 4px;">Active Control</div>
        <div class="pill ${controlType.class}">${controlType.name}</div>
      </div>

      <div class="priority-list" style="padding: 12px; background: #f8f9fa; border-radius: 8px;">
        <div style="font-size: 12px; color: #666; margin-bottom: 8px;">Priority Order</div>
        <ol style="margin: 0; padding-left: 20px; font-size: 14px;">
          <li style="color: ${
            activeControl === 5 ? "#2196f3" : "#666"
          }">Permanent Switch (Force OFF)</li>
          <li style="color: ${
            activeControl === 4 ? "#2196f3" : "#666"
          }">Manual Switch (Physical)</li>
          <li style="color: ${
            activeControl === 3 ? "#2196f3" : "#666"
          }">Web Override</li>
          <li style="color: ${
            activeControl === 2 ? "#2196f3" : "#666"
          }">Schedule</li>
          <li style="color: ${
            activeControl === 1 ? "#2196f3" : "#666"
          }">Mobile Switch</li>
        </ol>
      </div>
    </div>

    <div class="device-status-grid" style="margin-top: 16px;">
      <div class="status-item"><span class="status-label">Web Control</span>
        <div class="pill ${webOn ? "ok" : ""}">${webOn ? "ON" : "OFF"}</div>
      </div>
      <div class="status-item"><span class="status-label">Manual Switch</span>
        <div class="pill ${manualOn ? "info" : ""}">${
    manualOn ? "ON" : "OFF"
  }</div>
      </div>
      ${
        webOverrideActive
          ? `
      <div class="status-item"><span class="status-label">Override (Web)</span>
        <div class="pill ${webOverrideValue ? "ok" : "bad"}">${
              webOverrideValue ? "ON" : "OFF"
            }</div>
      </div>
      <div class="status-item"><span class="status-label">Power</span>
        <span class="value">${
          webOverrideActive && !webOverrideValue
            ? "OFF (web override)"
            : webOn
            ? "ON"
            : "OFF"
        }</span>
      </div>`
          : ""
      }
      <div class="status-item"><span class="status-label">Power</span><span class="value">${power.toFixed(
        0
      )} W</span></div>
      <div class="status-item"><span class="status-label">Current</span><span class="value">${current.toFixed(
        2
      )} A</span></div>
      ${
        ch < 3
          ? `
      <div class="status-item"><span class="status-label">Temperature</span>
        <span class="value ${
          temperature > 35
            ? "temp-hot"
            : temperature > 30
            ? "temp-warm"
            : "temp-normal"
        }">${Number(temperature).toFixed(1)}°C</span>
      </div>`
          : ""
      }
      <div class="status-item"><span class="status-label">Energy Today</span><span class="value">${energy.toFixed(
        3
      )} kWh</span></div>
    </div>

    <div class="control-section">
      <button class="btn ${webOn ? "danger" : "primary"}" id="btnToggle">${
    webOn ? "Turn OFF" : "Turn ON"
  }</button>
      ${
        forcedOffByManual
          ? `<button class="btn ghost" id="btnClearForced" style="margin-left:8px">Clear forced-off</button>`
          : ""
      }
    </div>

    <div class="title" style="margin-top: 20px">Timer Control</div>
    <div class="timer-section">
      <div class="quick-timers">
        <button class="timer-btn" data-min="5">5 min</button>
        <button class="timer-btn" data-min="15">15 min</button>
        <button class="timer-btn" data-min="30">30 min</button>
        <button class="timer-btn" data-min="60">1 hour</button>
      </div>
      <div class="custom-timer">
        <input type="number" id="customMinutes" min="1" max="1440" placeholder="Minutes" style="width: 80px;" />
        <button class="btn small" id="btnSetTimer">Set Timer</button>
      </div>
    </div>

    ${
      ch === 3
        ? `
    <div class="title" style="margin-top: 20px">Auto Light</div>
    <div class="row">
      <div>Motion-based control</div>
      <div style="display:flex;gap:6px">
        <button class="btn small ${
          lastState.auto_light ? "" : "ghost"
        }" id="btnAutoOn">Auto</button>
        <button class="btn small ${
          lastState.auto_light ? "ghost" : ""
        }" id="btnAutoOff">Manual</button>
      </div>
    </div>`
        : ""
    }
  `;

  const btnEl = $("btnToggle");
  if (btnEl) {
    if (pendingCommands.has(ch)) {
      btnEl.disabled = true;
      btnEl.innerHTML = `<span class="spinner"></span> Awaiting...`;
    }
    btnEl.addEventListener("click", () => toggleDevice(ch));
  }
  const clearBtn = $("btnClearForced");
  if (clearBtn) {
    const el = document.createElement("span");
    el.style.marginLeft = "8px";
    el.style.fontSize = "12px";
    el.style.color = "#666";
    el.textContent = ackHealth[ch]
      ? `Last ACK ${Math.round((Date.now() - ackHealth[ch]) / 1000)}s ago`
      : "No ACK yet";
    clearBtn.parentNode?.insertBefore(el, clearBtn.nextSibling);

    clearBtn.addEventListener("click", () => {
      set(ref(db, `/master/commands/clear_forced_off/${ch}`), true)
        .then(() => {
          toast("Cleared forced-off (command sent)");
          forceRefreshESP32();
        })
        .catch(() => toast("Failed to send clear command"));
    });
  }

  $("btnSetTimer")?.addEventListener("click", () => setCustomTimer(ch));
  if (ch === 3) {
    $("btnAutoOn")?.addEventListener("click", () =>
      set(ref(db, "/master/commands/mode/auto_light"), true)
    );
    $("btnAutoOff")?.addEventListener("click", () =>
      set(ref(db, "/master/commands/mode/auto_light"), false)
    );
  }
}

function renderEnv() {
  const t = $("envTemp"),
    l = $("envLdr"),
    m = $("envMotion");

  if (t)
    t.textContent = Number.isFinite(env.temp_c)
      ? `${Number(env.temp_c).toFixed(1)} °C`
      : "—";

  if (l) {
    if (env.ldr_raw === 0 || env.ldr_raw === 1) {
      l.textContent = env.ldr_raw ? "Dark" : "Bright";
    } else if (env.ldr_raw != null) {
      l.textContent = String(env.ldr_raw);
    } else {
      l.textContent = "—";
    }
  }

  if (m) {
    const detected = !!env.motion;
    m.textContent = detected ? "Detected" : "No motion";
    m.className = `pill ${detected ? "info" : ""}`;
  }
}

function renderConsumption() {
  const root = $("consTiles");
  if (!root) return;

  root.innerHTML = DEV.map((d) => {
    const webOn = !!lastState.relays?.[d.id];
    const manualOn = !!lastState.manual_switch?.[d.id];
    const deviceActuallyOn = webOn;
    const temperature = lastState.temperature?.[d.id] ?? 20;
    const energyToday = Number(lastState.energy_kwh?.[d.id] || 0);
    const energyMonth = Number(lastState.energy_kwh_month?.[d.id] || 0);
    const powerW = Number(lastState.power?.[d.id] || 0);
    const currentA = Number(lastState.current?.[d.id] || 0);
    const kwhInstant = (powerW / 1000).toFixed(3);

    return `
      <div class="tile">
        <div class="name">${d.icon} ${d.name}</div>
        <div class="status ${deviceActuallyOn ? "on" : "off"}">${
      deviceActuallyOn ? "ON" : "OFF"
    }</div>
        <div class="big">${kwhInstant} kWh</div>
        <div class="metrics">
          <span>Current: ${currentA.toFixed(2)} A</span>
          <span>Power: ${powerW.toFixed(1)} W</span>
          <span>Today: ${energyToday.toFixed(3)} kWh</span>
          <span>Month: ${energyMonth.toFixed(3)} kWh</span>
          ${d.id < 3 ? `<span>Temp: ${temperature.toFixed(1)}°C</span>` : ""}
        </div>
      </div>
    `;
  }).join("");

  const sum = (arr) => (arr || []).reduce((a, b) => a + Number(b || 0), 0);
  const totalW = sum(lastState.power);
  const totalToday = sum(lastState.energy_kwh);
  const totalThisMonth = sum(lastState.energy_kwh_month);
  const totalLastMonth = sum(lastState.energy_kwh_last_month);

  $("energyNow") &&
    ($("energyNow").textContent = `${(totalW / 1000).toFixed(3)} kWh`);
  $("energyToday") &&
    ($("energyToday").textContent = `${totalToday.toFixed(3)} kWh`);
  $("thisMonth") &&
    ($("thisMonth").textContent = `${totalThisMonth.toFixed(3)} kWh`);
  $("lastMonth") &&
    ($("lastMonth").textContent = `${totalLastMonth.toFixed(3)} kWh`);
}

/* ---------- Timers (unchanged) ---------- */
const timers = new Map();
function pushTimer(ch, seconds) {
  const end = Date.now() + seconds * 1000;
  timers.set(ch, { end });
  drawTimers();
  setTimeout(() => {
    timers.delete(ch);
    drawTimers();
  }, seconds * 1000 + 1100);
}
function drawTimers() {
  const root = $("timersScroll");
  if (!root) return;
  root.innerHTML = "";
  if (timers.size === 0) {
    root.innerHTML = `<div class="empty">No active timers</div>`;
    return;
  }
  for (const [ch, t] of timers.entries()) {
    const remain = Math.max(0, Math.floor((t.end - Date.now()) / 1000));
    const mins = Math.floor(remain / 60),
      secs = remain % 60;
    const circ = 2 * Math.PI * 28,
      pct = remain > 0 ? remain / (remain + 1) : 0;
    const dash = circ * (1 - pct);
    const row = document.createElement("div");
    row.className = "timer-row";
    row.innerHTML = `
      <div class="ring-wrap">
        <svg class="ring" width="64" height="64">
          <circle class="ring-bg" cx="32" cy="32" r="28" stroke-width="6" fill="none"/>
          <circle class="ring-fg" cx="32" cy="32" r="28" stroke-width="6" fill="none"
                  stroke="#2663ff" stroke-dasharray="${circ}" stroke-dashoffset="${dash}"/>
        </svg>
        <div class="remaining">${mins}:${secs.toString().padStart(2, "0")}</div>
      </div>
      <div style="flex:1">
        <div style="font-weight:700">${DEV[ch]?.name ?? "CH" + ch}</div>
        <div class="muted">Timer running</div>
      </div>
      <button class="btn small" data-cancel="${ch}">Cancel</button>
    `;
    root.appendChild(row);
  }
  root.querySelectorAll("button[data-cancel]").forEach((b) => {
    b.onclick = () => {
      const ch = Number(b.getAttribute("data-cancel"));
      timers.delete(ch);
      drawTimers();
      set(ref(db, `/master/commands/timer/${ch}`), 0);
      toast(`Timer cancelled: ${DEV[ch]?.name ?? "CH" + ch}`);
    };
  });
}

/* ---------- Monthly chart ---------- */
let monthlyChart;
(function initMonthlyChart() {
  const ctx = document.getElementById("consumptionChart")?.getContext("2d");
  if (!ctx) return;
  const now = new Date();
  const lastMonth = new Date(
    now.getFullYear(),
    now.getMonth() - 1,
    1
  ).toLocaleString("default", { month: "long" });
  const thisMonth = now.toLocaleString("default", { month: "long" });
  monthlyChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: ["Total Consumption"],
      datasets: [
        {
          label: lastMonth,
          data: [0],
          backgroundColor: "rgba(38, 99, 255, 0.6)",
          borderColor: "rgba(38, 99, 255, 1)",
          borderWidth: 1,
        },
        {
          label: thisMonth,
          data: [0],
          backgroundColor: "rgba(45, 212, 255, 0.6)",
          borderColor: "rgba(45, 212, 255, 1)",
          borderWidth: 1,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: true, position: "top" },
        title: {
          display: true,
          text: "Monthly Energy Consumption Comparison (kWh)",
        },
      },
      scales: {
        y: {
          beginAtZero: true,
          title: { display: true, text: "Energy (kWh)" },
        },
      },
    },
  });
})();
function updateMonthlyChart() {
  if (!monthlyChart) return;
  const sum = (arr) => (arr || []).reduce((s, v) => s + Number(v || 0), 0);
  monthlyChart.data.datasets[0].data = [sum(lastState.energy_kwh_last_month)];
  monthlyChart.data.datasets[1].data = [sum(lastState.energy_kwh_month)];
  monthlyChart.update();
}

/* ---------- Controls ---------- */
window.toggleDevice = function (ch) {
  const dev = DEV.find((d) => d.id === ch);
  const currentState = !!lastState.relays?.[ch];
  const newState = !currentState;

  const commandRef = ref(db, `/master/commands/relay/${ch}`);
  set(commandRef, newState)
    .then(() => {
      toast(`${dev?.name ?? "CH" + ch}: ${newState ? "ON" : "OFF"}`);
      if (!lastState.relays) lastState.relays = [false, false, false, false];
      lastState.relays[ch] = newState; // optimistic

      if (pendingCommands.has(ch))
        clearTimeout(pendingCommands.get(ch).timeoutId);
      const timeoutId = setTimeout(() => {
        const p = pendingCommands.get(ch);
        if (p && p.wanted === newState) {
          pendingCommands.delete(ch);
          toast(`${dev?.name ?? "CH" + ch}: No confirmation from device`);
          forceRefreshESP32();
          renderQuick();
          if (selectedDevice) renderDeviceDetails();
        }
      }, 5000);
      pendingCommands.set(ch, { wanted: newState, ts: Date.now(), timeoutId });
      renderQuick();
      if (selectedDevice) renderDeviceDetails();
    })
    .catch(() => toast("Command failed - check ESP32 connection"));
};

window.setQuickTimer = function (ch, minutes) {
  const dev = DEV.find((d) => d.id === ch);
  const seconds = (minutes | 0) * 60;
  set(ref(db, `/master/commands/relay/${ch}`), true)
    .then(() => set(ref(db, `/master/commands/timer/${ch}`), seconds))
    .then(() => {
      toast(`Timer: ${dev?.name ?? "CH" + ch} ${minutes}m`);
      pushTimer(ch, seconds);
      if (!lastState.relays) lastState.relays = [false, false, false, false];
      lastState.relays[ch] = true;
      renderQuick();
      if (selectedDevice) renderDeviceDetails();
    })
    .catch(() => toast("Timer command failed"));
};

window.setCustomTimer = function (ch) {
  const input = $("customMinutes");
  const minutes = parseInt(input?.value, 10);
  if (!minutes || minutes < 1 || minutes > 1440)
    return toast("Please enter 1–1440 minutes");
  const seconds = minutes * 60;
  set(ref(db, `/master/commands/relay/${ch}`), true)
    .then(() => set(ref(db, `/master/commands/timer/${ch}`), seconds))
    .then(() => {
      toast(`Timer: ${DEV[ch]?.name ?? "CH" + ch} ${minutes}m`);
      pushTimer(ch, seconds);
      input.value = "";
      renderDeviceDetails();
    })
    .catch(() => toast("Timer command failed"));
};

/* ---------- Add device popup ---------- */
window.showAddDevicePopup = function () {
  const p = document.createElement("div");
  p.className = "popup-overlay";
  p.innerHTML = `
    <div class="popup-content">
      <div class="popup-header">
        <h3>Add New Device</h3>
        <button class="close-btn" onclick="closePopup()">&times;</button>
      </div>
      <div class="popup-body">
        <div class="form-group"><label>Device Name</label><input id="newDeviceName" placeholder="Enter device name"/></div>
        <div class="form-group"><label>Icon</label>
          <select id="newDeviceIcon">
            <option value="🔌">🔌 Plug</option><option value="💡">💡 Light</option>
            <option value="🌡️">🌡️ Heater</option><option value="❄️">❄️ AC</option>
            <option value="📺">📺 TV</option><option value="🔊">🔊 Speaker</option>
            <option value="💻">💻 Computer</option><option value="⚡">⚡ Other</option>
          </select>
        </div>
        <div class="form-group"><label>Power Rating (Watts)</label><input type="number" id="newDeviceWatt" min="1" max="5000" placeholder="100"/></div>
        <div class="form-group"><label>Channel (0-7)</label><input type="number" id="newDeviceChannel" min="0" max="7" placeholder="4"/></div>
      </div>
      <div class="popup-footer">
        <button class="btn ghost" onclick="closePopup()">Cancel</button>
        <button class="btn" onclick="addNewDevice()">Add Device</button>
      </div>
    </div>`;
  document.body.appendChild(p);
};
window.closePopup = function () {
  document.querySelector(".popup-overlay")?.remove();
};
window.addNewDevice = function () {
  const name = $("newDeviceName").value.trim();
  const icon = $("newDeviceIcon").value;
  const watt = parseInt($("newDeviceWatt").value, 10) || 100;
  const ch = parseInt($("newDeviceChannel").value, 10);
  if (!name) return toast("Enter device name");
  if (!Number.isInteger(ch) || ch < 0 || ch > 7)
    return toast("Channel must be 0–7");
  if (DEV.some((d) => d.id === ch)) return toast("Channel already in use");
  DEV.push({ id: ch, name, icon, watt });
  DEV.sort((a, b) => a.id - b.id);
  toast(`Added ${name}`);
  closePopup();
  renderQuick();
};

/* ---------- Test/Debug helpers ---------- */
function testFirebaseConnection() {
  const testRef = ref(db, "/test/website_connection");
  const timestamp = Date.now();
  set(testRef, { test: true, timestamp, message: "Website connection test" })
    .then(() => {
      toast("✅ Website → Firebase: Connected");
      onValue(
        testRef,
        (snapshot) => {
          const data = snapshot.val();
          if (data && data.timestamp === timestamp)
            toast("✅ Firebase → Website: Connected");
        },
        { onlyOnce: true }
      );
    })
    .catch(() => toast("❌ Website → Firebase: Failed"));
}

function testESP32Connection() {
  let lastAgeOk = false;
  let connectionTimeout;
  const stateRef = ref(db, "/master/state");
  onValue(
    stateRef,
    (snapshot) => {
      const data = snapshot.val();
      if (!data) {
        toast("❌ ESP32: No data in /master/state");
        return;
      }
      const age = computeAgeMsFromState(data);
      if (age > 60000) toast(`⚠️ ESP32: State ${Math.round(age / 1000)}s old`);
      else {
        toast("✅ ESP32 → Firebase: Active");
        clearTimeout(connectionTimeout);
        lastAgeOk = true;
      }
    },
    { onlyOnce: true }
  );

  // also watch sensors/ts for live updates
  const tsRef = ref(db, "/sensors/ts");
  const cb = (s) => {
    const ts = s.val();
    if (ts) {
      toast("✅ Sensors live: /sensors/ts updated");
      clearTimeout(connectionTimeout);
      off(tsRef, cb);
    }
  };
  onValue(tsRef, cb);
  connectionTimeout = setTimeout(() => {
    if (!lastAgeOk) toast("⚠️ No fresh state/sensor updates detected");
    off(tsRef, cb);
  }, 15000);

  // Relay command quick test
  const commandRef = ref(db, "/master/commands/relay/0");
  set(commandRef, true)
    .then(() => setTimeout(() => set(commandRef, false), 3000))
    .catch(() => toast("❌ Command to ESP32 failed"));
}

function debugFirebaseData() {
  onValue(
    ref(db, "/master/state"),
    (snapshot) => {
      const data = snapshot.val();
      console.log("📁 /master/state:", data);
      if (!data) return toast("❌ No /master/state");
      const expectedFields = [
        "relays",
        "current",
        "power",
        "energy_kwh",
        "energy_kwh_month",
        "energy_kwh_last_month",
        "manual_switch",
        "timestamp_epoch_ms",
      ];
      expectedFields.forEach((f) =>
        console.log(
          data[f] !== undefined ? `✅ ${f}:` : `❌ Missing ${f}:`,
          data[f]
        )
      );
    },
    { onlyOnce: true }
  );

  onValue(
    ref(db, "/sensors"),
    (s) => {
      const d = s.val() || {};
      console.log("📁 /sensors:", d);
      const parts = [];
      if (d.ldr !== undefined) parts.push(`LDR:${d.ldr ? "Bright" : "Dark"}`);
      if (d.motion !== undefined)
        parts.push(`Motion:${d.motion ? "YES" : "NO"}`);
      if (d.ts)
        parts.push(`tsAge:${Math.round(computeAgeFromServerTs(d.ts) / 1000)}s`);
      if (parts.length) toast(parts.join("  |  "));
    },
    { onlyOnce: true }
  );
}

function forceRefreshESP32() {
  onValue(
    ref(db, "/master/state"),
    (snapshot) => {
      const data = snapshot.val();
      if (!data) return toast("❌ No /master/state data");
      if (Array.isArray(data.relays)) lastState.relays = data.relays;
      if (Array.isArray(data.manual_switch))
        lastState.manual_switch = data.manual_switch;
      if (Array.isArray(data.current)) lastState.current = data.current;
      if (Array.isArray(data.power)) lastState.power = data.power;
      const epoch = Number(data?.timestamp_epoch_ms);
      if (Number.isFinite(epoch) && epoch > 1600000000000)
        lastState.timestamp_ms = epoch;
      scheduleRender();
      toast("🔄 Data refreshed");
    },
    { onlyOnce: true }
  );
}

/* ---------- Inputs ---------- */
$("search")?.addEventListener("input", renderQuick);

/* ---------- Sensors (ESP32 pushes here) ---------- */
let lastSensorsSeenMs = 0;
onValue(
  ref(db, "/sensors"),
  (snap) => {
    const v = snap.val() || {};
    if (v.ldr !== undefined) env.ldr_raw = Number(v.ldr);
    if (v.motion !== undefined) env.motion = !!Number(v.motion);
    if (v.temp_c !== undefined) env.temp_c = Number(v.temp_c);

    lastSensorsSeenMs = Date.now();
    renderEnv();

    // Use server ts when available for accurate freshness
    const age = v.ts
      ? computeAgeFromServerTs(v.ts)
      : Date.now() - lastSensorsSeenMs;
    updateConnectionIndicator(age < 60000, age);
  },
  { onlyOnce: false }
);

/* ---------- Primary listener: /master/state ---------- */
onValue(
  ref(db, "/master/state"),
  (snap) => {
    const v = snap.val();
    if (v && typeof v === "object") {
      const age = computeAgeMsFromState(v);
      updateConnectionIndicator(age < 120000, age);

      if (Array.isArray(v.relays) && v.relays.length >= 4)
        lastState.relays = v.relays;
      if (Array.isArray(v.current) && v.current.length >= 4)
        lastState.current = v.current;
      if (Array.isArray(v.power) && v.power.length >= 4)
        lastState.power = v.power;
      if (Array.isArray(v.energy_kwh) && v.energy_kwh.length >= 4)
        lastState.energy_kwh = v.energy_kwh;
      if (Array.isArray(v.energy_kwh_month) && v.energy_kwh_month.length >= 4)
        lastState.energy_kwh_month = v.energy_kwh_month;
      if (
        Array.isArray(v.energy_kwh_last_month) &&
        v.energy_kwh_last_month.length >= 4
      )
        lastState.energy_kwh_last_month = v.energy_kwh_last_month;
      if (Array.isArray(v.manual_switch) && v.manual_switch.length >= 4)
        lastState.manual_switch = v.manual_switch;
      if (
        Array.isArray(v.web_override_active) &&
        v.web_override_active.length >= 4
      )
        lastState.web_override_active = v.web_override_active;
      if (
        Array.isArray(v.web_override_value) &&
        v.web_override_value.length >= 4
      )
        lastState.web_override_value = v.web_override_value;
      if (
        Array.isArray(v.power_forced_off_by_manual) &&
        v.power_forced_off_by_manual.length >= 4
      )
        lastState.power_forced_off_by_manual = v.power_forced_off_by_manual;
      if (Array.isArray(v.temperature) && v.temperature.length >= 4)
        lastState.temperature = v.temperature;
      if (typeof v.auto_light === "boolean")
        lastState.auto_light = v.auto_light;
      if (Array.isArray(v.active_control) && v.active_control.length >= 4)
        lastState.active_control = v.active_control;

      scheduleRender();

      // Clear pendings when relays confirm
      if (Array.isArray(v.relays)) {
        v.relays.forEach((r, idx) => {
          if (pendingCommands.has(idx)) {
            const p = pendingCommands.get(idx);
            if (p && p.wanted === !!r) {
              clearTimeout(p.timeoutId);
              pendingCommands.delete(idx);
              toast(
                `Confirmed: ${DEV[idx]?.name ?? "CH" + idx} ${
                  p.wanted ? "ON" : "OFF"
                }`
              );
              ackHealth[idx] = Date.now();
            }
          }
        });
      }

      // Optional explicit ACK listener attach once
      if (!window._acksAttached) {
        window._acksAttached = true;
        for (let i = 0; i < 4; i++) {
          const ackRef = ref(db, `/master/acks/relay/${i}`);
          onValue(ackRef, (s) => {
            const val = s.val();
            if (val === null) return;
            if (pendingCommands.has(i)) {
              const p = pendingCommands.get(i);
              if (p && p.wanted === !!val) {
                clearTimeout(p.timeoutId);
                pendingCommands.delete(i);
                toast(`ACK: ${DEV[i]?.name ?? "CH" + i} ${val ? "ON" : "OFF"}`);
                ackHealth[i] = Date.now();
                forceRefreshESP32();
              }
            }
          });
        }
      }
    } else {
      updateConnectionIndicator(false, Number.POSITIVE_INFINITY);
    }
  },
  (error) => {
    console.error("❌ Firebase listener error (/master/state):", error);
    toast("❌ Firebase connection error");
    updateConnectionIndicator(false, Number.POSITIVE_INFINITY);
  }
);

/* ---------- First paint ---------- */
renderQuick();
renderConsumption();
renderEnv();
updateMonthlyChart();

/* ---------- Expose diag to HTML ---------- */
window.testFirebaseConnection = testFirebaseConnection;
window.testESP32Connection = testESP32Connection;
window.debugFirebaseData = debugFirebaseData;
window.forceRefreshESP32 = forceRefreshESP32;
