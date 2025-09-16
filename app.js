/* ----------------------------- Data Model ------------------------------ */
// manualState: read-only physical switch; websiteState: controllable from UI
const devices = [
    { id: 'ac', name: 'A/C', icon: 'wind', type: 'ac', manualState: false, websiteState: false, powerW: 1200, temp: 24, brightness: null, supportsTimer: true },
    { id: 'light', name: 'Light', icon: 'sun', type: 'light', manualState: false, websiteState: false, powerW: 12, temp: null, brightness: 70, supportsTimer: true },
    // (new items will be pushed here)
];
const usage = Object.fromEntries(devices.map(d => [d.id, { todayKwh: 0, monthKwh: 0 }]));

// Countdown timers (one per device)
// { deviceId, totalSec, remainingSec, intervalId }
const countdowns = [];

let selectedDeviceId = 'ac'; // default selected

const iconPaths = {
    music: 'M9 18V5l12-2v13',
    wind: 'M4 12c3-2 7-2 10 0m2 0a3 3 0 1 0 3-3M2 16c3-1 6-1 9 0m4 0a2 2 0 1 0 2-2',
    sun: 'M12 2v3m0 14v3m8-8h3M2 12H5m12.36 6.36 2.12 2.12M4.52 4.52 6.64 6.64M17.36 6.64 19.48 4.52M4.52 19.48 6.64 17.36M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8z',
    wifi: 'M2 8c6-6 14-6 20 0M5 11c4-4 10-4 14 0M8 14c2-2 6-2 8 0M12 18h.01',
    droplets: 'M7 12c2-3 3-5 5-7 2 2 3 4 5 7 1 2 0 5-2 6a5 5 0 0 1-6 0c-2-1-3-4-2-6z'
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._hide); t._hide = setTimeout(() => t.classList.remove('show'), 2000);
}

function save() {
    localStorage.setItem('smartHomeV4', JSON.stringify({
        devices, usage,
        countdowns: countdowns.map(c => ({ deviceId: c.deviceId, totalSec: c.totalSec, remainingSec: c.remainingSec }))
    }));
}
function load() {
    try {
        const s = JSON.parse(localStorage.getItem('smartHomeV4'));
        if (s?.devices) s.devices.forEach(sd => {
            const d = devices.find(x => x.id === sd.id);
            if (d) Object.assign(d, sd);
            else { devices.push(sd); usage[sd.id] = { todayKwh: 0, monthKwh: 0 }; }
        });
        if (s?.usage) Object.keys(s.usage).forEach(id => usage[id] = s.usage[id]);
    } catch { }
}

/* --------------------------- Quick Actions UI -------------------------- */
function makeIcon(path) {
    return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
}
function renderQuickActions(filter = "") {
    const qa = $('#quickActions'); qa.innerHTML = '';

    // AC + Light first
    ['ac', 'light', ...devices.filter(d => !['ac', 'light'].includes(d.id)).map(d => d.id)].forEach(id => {
        const d = devices.find(x => x.id === id);
        if (!d) return;
        if (!d.name.toLowerCase().includes(filter.toLowerCase())) return;
        const btn = document.createElement('button');
        btn.className = 'qa-btn';
        btn.innerHTML = `${makeIcon(iconPaths[d.icon] || iconPaths.sun)}<small>${d.name}</small>`;
        btn.addEventListener('click', () => openDevice(d.id));
        qa.appendChild(btn);
    });

    // Add New button
    const add = document.createElement('button');
    add.className = 'qa-btn qa-add';
    add.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg><small>Add New</small>`;
    add.addEventListener('click', openAddModal);
    qa.appendChild(add);
}
$('#search').addEventListener('input', e => renderQuickActions(e.target.value));

/* ---------------------- Device Controls (Column 1) --------------------- */
function openDevice(id) {
    selectedDeviceId = id;
    renderDeviceControls(devices.find(x => x.id === id));
    renderConsumptionPanel(id);
    renderTimersPanel();
}

function renderDeviceControls(device) {
    const slot = $('#deviceDetail'); slot.innerHTML = '';
    const title = el('div', 'title', device.name);
    const top = el('div', 'row');
    top.appendChild(el('span', 'pill ' + (device.manualState ? 'ok' : 'bad'), 'Manual: ' + (device.manualState ? 'ON' : 'OFF')));
    const effective = device.manualState || device.websiteState;
    top.appendChild(el('span', 'pill ' + (effective ? 'ok' : 'bad'), 'Device: ' + (effective ? 'ON' : 'OFF')));
    slot.append(title, top);

    const ctrl = el('div', 'row');
    const web = el('span', 'pill info', 'Website: ' + (device.websiteState ? 'ON' : 'OFF')); ctrl.appendChild(web);
    const onBtn = el('button', 'btn small', 'ON via Website');
    const offBtn = el('button', 'btn small ghost', 'Turn OFF');
    onBtn.onclick = () => { device.websiteState = true; save(); refreshUI(device.id); toast(device.name + ' turned ON (website)'); };
    offBtn.onclick = () => { device.websiteState = false; stopCountdown(device.id); save(); refreshUI(device.id); toast(device.name + ' turned OFF (website)'); };
    ctrl.append(onBtn, offBtn); slot.appendChild(ctrl);

    // Device specific sliders
    if (device.type === 'ac') {
        const r = el('div', 'row'); r.append(el('span', '', 'Temperature'), el('strong', '', `${device.temp}°C`)); slot.appendChild(r);
        const range = el('input', 'slider'); range.type = 'range'; range.min = 16; range.max = 30; range.value = device.temp;
        range.oninput = () => { device.temp = +range.value; r.lastChild.textContent = `${device.temp}°C`; save(); };
        slot.appendChild(range);
    }
    if (device.type === 'light') {
        const r = el('div', 'row'); r.append(el('span', '', 'Brightness'), el('strong', '', `${device.brightness}%`)); slot.appendChild(r);
        const range = el('input', 'slider'); range.type = 'range'; range.min = 0; range.max = 100; range.value = device.brightness;
        range.oninput = () => { device.brightness = +range.value; r.lastChild.textContent = `${device.brightness}%`; save(); };
        slot.appendChild(range);
    }

    // Modern timer SETUP (no running ring here)
    if (device.supportsTimer) {
        slot.appendChild(el('div', 'muted', 'Timer appears in “Active Timers” on the right.'));
        const setup = el('div', 'timer-setup');
        const segH = el('div', 'seg'); segH.innerHTML = '<strong>Hours</strong>'; const ih = el('input'); ih.type = 'number'; ih.min = '0'; ih.max = '24'; ih.placeholder = '0'; segH.appendChild(ih);
        const segM = el('div', 'seg'); segM.innerHTML = '<strong>Minutes</strong>'; const im = el('input'); im.type = 'number'; im.min = '0'; im.max = '59'; im.placeholder = '0'; segM.appendChild(im);

        const presets = el('div', 'presets');
        ['15m', '30m', '1h', '2h'].forEach(p => {
            const c = el('button', 'chip', p);
            c.onclick = () => {
                if (p.endsWith('m')) { ih.value = '0'; im.value = p.replace('m', ''); }
                else { ih.value = p.replace('h', ''); im.value = '0'; }
            };
            presets.appendChild(c);
        });

        const startBtn = el('button', 'btn small', 'Start');
        const stopBtn = el('button', 'btn small ghost', 'Stop');

        startBtn.onclick = () => {
            const h = parseInt(ih.value || '0', 10); const m = parseInt(im.value || '0', 10);
            const total = h * 3600 + m * 60;
            if (!total) { toast('Enter hours/minutes'); return; }
            startCountdown(device.id, total);
            device.websiteState = true;
            save(); refreshUI(device.id); toast(`${device.name} ON for ${h ? h + 'h ' : ''}${m ? m + 'm' : ''}`);
        };
        stopBtn.onclick = () => { stopCountdown(device.id); device.websiteState = false; save(); refreshUI(device.id); toast(`${device.name} timer stopped`); };

        setup.append(segH, segM, startBtn, stopBtn, presets);
        slot.appendChild(setup);
    }
}

function el(tag, cls = '', text = '') {
    const x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x;
}

/* ----------------------- Column 2: Consumption ------------------------- */
function renderConsumptionPanel(deviceId) {
    const slot = $('#deviceConsumption'); slot.innerHTML = '';
    const d = devices.find(x => x.id === deviceId);
    const u = usage[deviceId] || { todayKwh: 0, monthKwh: 0 };
    const currentKW = (d.manualState || d.websiteState) ? (d.powerW || 0) / 1000 : 0;

    slot.appendChild(el('div', 'title', `${d.name} — Consumption`));
    const wrap = el('div', 'cons-tiles');
    wrap.innerHTML = `
    <div class="tile"><div class="name">Current</div><div class="big">${currentKW.toFixed(2)} kW</div><div style="font-size:12px;color:#7b88b6">Shows 0 when OFF</div></div>
    <div class="tile"><div class="name">Today</div><div class="big" id="cToday">${u.todayKwh.toFixed(2)} kWh</div></div>
    <div class="tile"><div class="name">This month</div><div class="big" id="cMonth">${u.monthKwh.toFixed(2)} kWh</div></div>
  `;
    slot.appendChild(wrap);
}

// Update consumption while devices are effectively ON
let lastTick = Date.now();
setInterval(() => {
    const now = Date.now(); const deltaH = (now - lastTick) / 3600000; lastTick = now;
    devices.forEach(d => {
        const on = d.manualState || d.websiteState;
        if (on && d.powerW > 0) {
            const add = (d.powerW / 1000) * deltaH;
            (usage[d.id] ||= { todayKwh: 0, monthKwh: 0 });
            usage[d.id].todayKwh += add;
            usage[d.id].monthKwh += add;
        }
    });
    save();
    if (selectedDeviceId) renderConsumptionPanel(selectedDeviceId);
}, 1000);

/* ---------------------- Column 3: Timers + Rings ----------------------- */
function ringColorSteps(p) { if (p > 0.75) return '#16a34a'; if (p > 0.50) return '#eab308'; if (p > 0.25) return '#f97316'; return '#ef4444'; }
function mmss(s) { const m = String(Math.floor(s / 60)).padStart(2, '0'); const sec = String(s % 60).padStart(2, '0'); return `${m}:${sec}`; }

function startCountdown(deviceId, totalSec) {
    stopCountdown(deviceId); // one per device
    const item = { deviceId, totalSec, remainingSec: totalSec, intervalId: null };
    item.intervalId = setInterval(() => {
        item.remainingSec -= 1;
        const p = Math.max(0, Math.min(1, item.remainingSec / item.totalSec));
        const fg = document.getElementById(`lfg-${deviceId}`);
        const rem = document.getElementById(`lrem-${deviceId}`);
        if (fg) { const r = 28, c = 2 * Math.PI * r; fg.style.strokeDashoffset = String((1 - p) * c); fg.style.stroke = ringColorSteps(p); }
        if (rem) { rem.textContent = mmss(Math.max(0, item.remainingSec)); }
        if (item.remainingSec <= 0) {
            clearInterval(item.intervalId);
            const d = devices.find(x => x.id === deviceId);
            if (d) d.websiteState = false;
            const i = countdowns.findIndex(x => x.deviceId === deviceId); if (i > -1) countdowns.splice(i, 1);
            save(); refreshUI(deviceId); toast(`${d?.name || 'Device'} auto switched OFF`);
        }
    }, 1000);
    countdowns.push(item);
    renderTimersPanel();
}

function stopCountdown(deviceId) {
    const i = countdowns.findIndex(c => c.deviceId === deviceId);
    if (i > -1) { clearInterval(countdowns[i].intervalId); countdowns.splice(i, 1); }
    const fg = document.getElementById(`lfg-${deviceId}`), rem = document.getElementById(`lrem-${deviceId}`);
    if (fg) { const r = 28, c = 2 * Math.PI * r; fg.style.strokeDashoffset = c; fg.style.stroke = '#16a34a'; }
    if (rem) { rem.textContent = '--:--'; }
    renderTimersPanel();
}

function renderTimersPanel() {
    const box = $('#timersScroll'); box.innerHTML = '';
    if (countdowns.length === 0) { box.appendChild(el('div', 'empty', 'No active timers')); return; }
    countdowns.forEach(c => {
        const d = devices.find(x => x.id === c.deviceId);
        const row = el('div', 'timer-row');

        // ring
        const r = 28, cper = 2 * Math.PI * r, p = Math.max(0, Math.min(1, c.remainingSec / c.totalSec));
        const ring = document.createElement('div'); ring.className = 'ring-wrap';
        ring.innerHTML = `
      <svg class="ring" width="64" height="64" viewBox="0 0 64 64">
        <circle class="ring-bg" cx="32" cy="32" r="${r}" fill="none" stroke-width="8"></circle>
        <circle class="ring-fg" id="lfg-${d.id}" cx="32" cy="32" r="${r}" fill="none" stroke="${ringColorSteps(p)}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${cper}" stroke-dashoffset="${(1 - p) * cper}"></circle>
      </svg>
      <div class="remaining" id="lrem-${d.id}">${mmss(c.remainingSec)}</div>
    `;

        const text = el('div', '', `${d.name}`);
        const stop = el('button', 'btn small ghost', 'Stop');
        stop.onclick = () => { stopCountdown(d.id); d.websiteState = false; save(); refreshUI(d.id); };

        row.append(ring, text, stop);
        box.appendChild(row);
    });
}

function refreshUI(focusId) {
    renderQuickActions($('#search').value);
    if (focusId) { renderDeviceControls(devices.find(x => x.id === focusId)); renderConsumptionPanel(focusId); }
    renderTimersPanel();
}

/* ----------------------------- Add New Modal --------------------------- */
function openAddModal() { $('#modalAdd').style.display = 'flex'; }
function closeAddModal() { $('#modalAdd').style.display = 'none'; }
$('#addCancel').addEventListener('click', closeAddModal);
$('#modalAdd').addEventListener('click', (e) => { if (e.target.id === 'modalAdd') closeAddModal(); });
$('#addSave').addEventListener('click', () => {
    const name = $('#addName').value.trim() || 'New Device';
    const type = $('#addType').value;
    const powerW = Math.max(0, parseInt($('#addPower').value || '0', 10));
    const icon = $('#addIcon').value;
    const id = name.toLowerCase().replace(/\s+/g, '-') + '-' + Math.random().toString(36).slice(2, 6);

    const base = { id, name, icon, type, manualState: false, websiteState: false, powerW, supportsTimer: true };
    if (type === 'ac') { base.temp = 24; }
    if (type === 'light') { base.brightness = 70; }

    devices.push(base);
    usage[id] = { todayKwh: 0, monthKwh: 0 };
    save();
    closeAddModal();
    renderQuickActions('');
    openDevice(id);
    toast('Item added: ' + name);
});

/* ----------------------------- Bottom Chart ---------------------------- */
function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
function randomSeries(n, base = 20, spread = 50) {
    return Array.from({ length: n }, (_, i) => Math.max(0, Math.round(base + (Math.sin(i / 2) + 1) * spread / 2 + (Math.random() - 0.5) * spread / 3)));
}
const cctx = document.getElementById('consumptionChart'), now = new Date(), y = now.getFullYear(), m = now.getMonth();
const dThis = daysInMonth(y, m), dLast = daysInMonth(y, m - 1);
const labels = Array.from({ length: Math.max(dThis, dLast) }, (_, i) => String(i + 1));
const sets = {
    electric: { last: randomSeries(dLast, 8, 20), current: randomSeries(dThis, 10, 24) },
    water: { last: randomSeries(dLast, 5, 14), current: randomSeries(dThis, 6, 16) }
};
let metric = 'electric';
const chart = new Chart(cctx, {
    type: 'line',
    data: {
        labels, datasets: [
            { label: 'Last month', data: sets[metric].last, tension: .35, borderWidth: 2, pointRadius: 0 },
            { label: 'This month', data: sets[metric].current, tension: .35, borderWidth: 2, pointRadius: 0 }
        ]
    },
    options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: true, labels: { boxWidth: 10 } } },
        scales: { y: { grid: { color: '#eef1ff' } }, x: { grid: { display: false } } }
    }
});
$$('.tabs button').forEach(b => b.addEventListener('click', () => {
    $$('.tabs button').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    metric = b.dataset.metric === 'all' ? 'electric' : b.dataset.metric;
    chart.data.datasets[0].data = sets[metric].last;
    chart.data.datasets[1].data = sets[metric].current;
    chart.update();
}));

/* --------------------------------- Init -------------------------------- */
load();
renderQuickActions('');
openDevice(selectedDeviceId);

// top numbers demo update
function updateTop() {
    const t = (20 + Math.random() * 20).toFixed(1);
    const mth = (220 + Math.random() * 40).toFixed(2);
    document.getElementById('energyToday').textContent = t + ' kWh';
    document.getElementById('energyMonth').textContent = mth + ' kWh';
    const tg = Math.round(250 + Math.random() * 100), mg = Math.round(3800 + Math.random() * 600);
    document.getElementById('waterToday').textContent = tg + ' GAL';
    document.getElementById('waterMonth').textContent = mg + ' GAL';
}
updateTop(); setInterval(updateTop, 60000);
