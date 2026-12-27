// HUD: panels, quality badge, sparkline, player bar, settings, help, toasts.
const $ = id => document.getElementById(id);
let H = {};                       // callbacks from app.js
let curAuto = true, curRep = -1;
let lastSeek = -1, lastCurTxt = '', lastPlay = null;
let toastTimer = 0;

const LVL_COLORS = ['#f87171', '#fb923c', '#facc15', '#4ade80', '#22d3ee'];
const repLabel = r => `L${4 - r}`;
const fmt = s => {
  s = Math.max(0, s);
  const m = Math.floor(s / 60), sec = s - m * 60;
  return `${m}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`;
};

export function init(handlers) {
  H = handlers;

  // top-right buttons
  $('btnStats').onclick = () => togglePanel($('statsPanel'), $('btnStats'));
  $('btnSettings').onclick = () => togglePanel($('settingsPanel'), $('btnSettings'));
  $('btnHelp').onclick = () => showHelp(true);
  $('helpClose').onclick = () => showHelp(false);
  $('btnFull').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  };
  $('qualBadge').onclick = () => H.onToggleAuto();

  // camera mode
  $('segCam').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('segCam').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      H.onCameraMode(b.dataset.v);
    };
  });

  // quality buttons: Auto + L0..L4
  const seg = $('segQual');
  const mk = (label, rep) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.dataset.rep = rep;
    b.onclick = () => rep === '' ? H.onToggleAuto() : H.onManualQuality(rep);
    seg.appendChild(b);
    return b;
  };
  mk('Auto', '');
  [4, 3, 2, 1, 0].forEach(r => mk(repLabel(r), r));

  // settings controls
  $('ptSize').oninput = e => {
    $('psVal').textContent = e.target.value;
    H.onPointSize(parseFloat(e.target.value));
  };
  $('colorMode').onchange = e => H.onColorMode(parseInt(e.target.value, 10));
  $('sens').oninput = e => {
    $('sensVal').textContent = e.target.value;
    H.onSensitivity(parseFloat(e.target.value));
  };
  $('chkStats').onchange = e => setPanelVisible($('statsPanel'), $('btnStats'), e.target.checked);
  $('chkSticks').onchange = e => {
    $('stickL').classList.toggle('hidden', !e.target.checked);
    $('stickR').classList.toggle('hidden', !e.target.checked);
  };

  // player bar
  $('btnPlay').onclick = () => H.onPlayPause();
  $('btnReplay').onclick = () => H.onReplay();
  const seek = $('seek');
  const seekFromEvent = e => {
    const r = seek.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    if (f !== lastSeek) { lastSeek = f; H.onSeek(f * durationEst()); }
  };
  seek.addEventListener('pointerdown', e => {
    seek.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  seek.addEventListener('pointermove', e => { if (e.buttons & 1) seekFromEvent(e); });
  seek.addEventListener('pointerup', () => { lastSeek = -1; });

  // keyboard shortcuts
  window.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    switch (e.key) {
      case ' ': e.preventDefault(); H.onPlayPause(); break;
      case 'r': case 'R': H.onReplay(); break;
      case 'h': case 'H': document.body.classList.toggle('no-ui'); break;
      case '?': case '/': showHelp(true); break;
      case 'f': case 'F': $('btnFull').click(); break;
      case '0': H.onToggleAuto(); break;
      case '1': case '2': case '3': case '4': case '5':
        H.onManualQuality(5 - parseInt(e.key, 10) - 1); break;   // 5→L4(rep0) … 1→L0(rep4)
    }
  });

  setPanelVisible($('statsPanel'), $('btnStats'), $('chkStats').checked);
  setPanelVisible($('settingsPanel'), $('btnSettings'), false);
  showHelp(false);
}

let durationEst = () => 9;

export function setDuration(d) { durationEst = () => d; $('tDur').textContent = fmt(d); }

export function setQuality(auto, rep) {
  curAuto = auto; curRep = rep;
  $('autoChip').textContent = auto ? 'AUTO' : 'MANUAL';
  $('autoChip').classList.toggle('manual', !auto);
  $('qualText').textContent = `${auto ? 'AUTO' : 'MANUAL'} · ${rep >= 0 ? repLabel(rep) : 'L–'}`;
  $('qualDot').style.background = rep >= 0 ? LVL_COLORS[4 - rep] : 'var(--dim)';
  $('qualDot').style.boxShadow = rep >= 0 ? `0 0 8px ${LVL_COLORS[4 - rep]}` : 'none';
  $('segQual').querySelectorAll('button').forEach(b => {
    const on = b.dataset.rep === '' ? auto : parseInt(b.dataset.rep, 10) === rep;
    b.classList.toggle('on', on);
  });
}

export function setPlayback(curS, durS, playing) {
  const txt = fmt(curS);
  if (txt !== lastCurTxt) { $('tCur').textContent = txt; lastCurTxt = txt; }
  if (playing !== lastPlay) {
    $('btnPlay').textContent = playing ? '⏸' : '▶';
    lastPlay = playing;
  }
  const f = Math.min(100, (curS / durS) * 100);
  $('seekFill').style.width = f + '%';
  $('seekKnob').style.left = f + '%';
}

export function updateStats(s) {
  $('stEff').textContent = s.effMbps.toFixed(1) + ' Mbps';
  $('stNet').textContent = s.netMbps.toFixed(1) + ' Mbps';
  $('stFD').textContent = `${s.fetchMs.toFixed(0)} / ${s.decodeMs.toFixed(0)} ms`;
  $('stRep').textContent = s.repLabel;
  $('stSw').textContent = s.switches;
  $('stFps').textContent = Math.round(s.fps);
  $('bufTxt').textContent = s.bufS.toFixed(1) + 's';
  $('bufFill').style.width = Math.min(100, (s.bufS / 3) * 100) + '%';
  drawSpark(s.history);
}

function drawSpark(history) {
  const c = $('spark'), g = c.getContext('2d');
  const W = c.width, Hh = c.height;
  g.clearRect(0, 0, W, Hh);
  if (history.length < 2) return;
  const max = Math.max(100, ...history) * 1.1;
  const px = i => (i / (history.length - 1)) * W;
  const py = v => Hh - (v / max) * (Hh - 8) - 4;

  g.beginPath();
  g.moveTo(px(0), py(history[0]));
  for (let i = 1; i < history.length; i++) g.lineTo(px(i), py(history[i]));
  g.strokeStyle = '#22d3ee';
  g.lineWidth = 2;
  g.stroke();
  g.lineTo(W, Hh); g.lineTo(0, Hh); g.closePath();
  const grad = g.createLinearGradient(0, 0, 0, Hh);
  grad.addColorStop(0, 'rgba(34,211,238,0.28)');
  grad.addColorStop(1, 'rgba(34,211,238,0)');
  g.fillStyle = grad;
  g.fill();
}

export function toast(msg, dir) {
  const t = $('toast');
  t.textContent = msg;
  t.className = `glass show ${dir || ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1900);
}

function togglePanel(panel, btn) {
  const show = panel.classList.contains('hidden-r');
  setPanelVisible(panel, btn, show);
}

function setPanelVisible(panel, btn, show) {
  panel.classList.toggle('hidden-r', !show);
  btn.classList.toggle('active', show);
}

function showHelp(on) {
  $('helpOverlay').classList.toggle('hidden', !on);
}