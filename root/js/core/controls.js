// Camera controls: smoothed free-fly + orbit, drag-look, wheel/pinch dolly,
// analog virtual sticks. All motion is per-second (frame-rate independent).
import { vec3, mat4 } from './mathx.js';

export const FOV_DEG = 60;

export const camera = {
  mode: 'free',                      // 'free' | 'orbit'
  pos: [0, 1, 6],
  vel: [0, 0, 0],
  yaw: 0, pitch: -0.06,
  oTarget: [0, 0, 0],                // orbit
  oYaw: 0.35, oPitch: 0.18, oDist: 4,
  oYawT: 0.35, oPitchT: 0.18, oDistT: 4,
  oDistMin: 0.2, oDistMax: 50,
  speedBase: 1,                      // world units / second (set by autoFrame)
};

export const sticks = { move: { x: 0, y: 0 }, look: { x: 0, y: 0 } };

let sensitivity = 1;
let canvas = null;
const keys = {};
const pointers = new Map();          // pointerId -> {x, y}
let pinchDist = 0;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const damp = (dt, rate) => 1 - Math.exp(-dt * rate);

export function initControls(canvasEl) {
  canvas = canvasEl;

  window.addEventListener('keydown', e => { keys[e.key.toLowerCase()] = true; });
  window.addEventListener('keyup', e => { keys[e.key.toLowerCase()] = false; });
  window.addEventListener('blur', () => {
    for (const k in keys) keys[k] = false;
    sticks.move.x = sticks.move.y = sticks.look.x = sticks.look.y = 0;
  });

  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  bindStick(document.getElementById('stickL'), 'move');
  bindStick(document.getElementById('stickR'), 'look');
}

export function setSensitivity(v) { sensitivity = v; }
export function getMode() { return camera.mode; }

export function setMode(m) {
  if (m === camera.mode) return;
  if (m === 'orbit') {
    // seed orbit params from current free-fly pose
    camera.oTarget = [0, 0, 0];
    const d = vec3.length(vec3.create(), camera.pos);
    camera.oDist = camera.oDistT = clamp(d, camera.oDistMin, camera.oDistMax);
    camera.oYaw = camera.oYawT = camera.yaw;
    camera.oPitch = camera.oPitchT = clamp(camera.pitch, -1.4, 1.4);
  } else {
    const p = orbitPosition();
    camera.pos = [p[0], p[1], p[2]];
    const dir = vec3.sub(vec3.create(), camera.oTarget, camera.pos);
    camera.yaw = Math.atan2(dir[0], -dir[2]);
    camera.pitch = Math.asin(clamp(dir[1] / (vec3.length(dir) || 1), -1, 1));
    camera.vel = [0, 0, 0];
  }
  camera.mode = m;
}

// ---- input ----

function onPointerDown(e) {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
  }
}

function onPointerMove(e) {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;

  if (pointers.size === 1) {
    applyLook(dx, dy);
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchDist > 0) dolly((d - pinchDist) * 0.01);
    pinchDist = d;
  }
}

function onPointerUp(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
}

function onWheel(e) {
  e.preventDefault();
  dolly(-e.deltaY * 0.0012);
}

function applyLook(dx, dy) {
  const k = 0.0032 * sensitivity;
  if (camera.mode === 'free') {
    camera.yaw += dx * k;
    camera.pitch = clamp(camera.pitch - dy * k, -1.55, 1.55);
  } else {
    camera.oYawT -= dx * k;
    camera.oPitchT = clamp(camera.oPitchT + dy * k, -1.4, 1.4);
  }
}

function dolly(step) {
  if (camera.mode === 'free') {
    const f = forward();
    const s = step * camera.speedBase * 0.9;
    camera.pos[0] += f[0] * s; camera.pos[1] += f[1] * s; camera.pos[2] += f[2] * s;
  } else {
    camera.oDistT = clamp(camera.oDistT * (1 - step), camera.oDistMin, camera.oDistMax);
  }
}

function bindStick(el, which) {
  if (!el) return;
  const knob = el.querySelector('.knob');
  let pid = null;
  const R = 40; // knob travel radius in px

  const move = e => {
    const r = el.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2 - 8);
    let dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2 - 8);
    const m = Math.hypot(dx, dy);
    if (m > 1) { dx /= m; dy /= m; }
    sticks[which].x = dx; sticks[which].y = dy;
    knob.style.transform = `translate(${dx * R}px, ${dy * R}px)`;
  };
  const end = e => {
    if (e.pointerId !== pid) return;
    pid = null;
    sticks[which].x = sticks[which].y = 0;
    knob.style.transform = '';
  };

  el.addEventListener('pointerdown', e => {
    pid = e.pointerId;
    el.setPointerCapture(pid);
    e.preventDefault(); e.stopPropagation();
    move(e);
  });
  el.addEventListener('pointermove', e => { if (e.pointerId === pid) move(e); });
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

// ---- per-frame update ----

export function updateCamera(dt) {
  dt = Math.min(dt, 0.1);

  // look rates from sticks / IJKL
  let lx = sticks.look.x, ly = sticks.look.y;
  if (keys['i']) ly -= 1;
  if (keys['k']) ly += 1;
  if (keys['l']) lx += 1;
  if (keys['j']) lx -= 1;
  const lk = sensitivity * dt;
  if (camera.mode === 'free') {
    camera.yaw += lx * lk * 2.2;
    camera.pitch = clamp(camera.pitch - ly * lk * 1.8, -1.55, 1.55);
  } else {
    camera.oYawT -= lx * lk * 2.2;
    camera.oPitchT = clamp(camera.oPitchT + ly * lk * 1.8, -1.4, 1.4);
  }

  // move axes from sticks / WASD
  let mx = sticks.move.x, my = sticks.move.y, vz = 0;
  if (keys['w']) my += 1;
  if (keys['s']) my -= 1;
  if (keys['d']) mx += 1;
  if (keys['a']) mx -= 1;
  if (keys['e']) vz += 1;
  if (keys['q']) vz -= 1;
  const sprint = keys['shift'] ? 2.6 : 1;
  const spd = camera.speedBase * sprint;

  if (camera.mode === 'free') {
    const f = forward(), r = right();
    const des = [
      (f[0] * my + r[0] * mx) * spd,
      (f[1] * my + r[1] * mx) * spd + vz * spd * 0.8,
      (f[2] * my + r[2] * mx) * spd,
    ];
    const a = damp(dt, 9);
    camera.vel[0] += (des[0] - camera.vel[0]) * a;
    camera.vel[1] += (des[1] - camera.vel[1]) * a;
    camera.vel[2] += (des[2] - camera.vel[2]) * a;
    camera.pos[0] += camera.vel[0] * dt;
    camera.pos[1] += camera.vel[1] * dt;
    camera.pos[2] += camera.vel[2] * dt;
  } else {
    const a = damp(dt, 10);
    camera.oYaw += (camera.oYawT - camera.oYaw) * a;
    camera.oPitch += (camera.oPitchT - camera.oPitch) * a;
    camera.oDist += (camera.oDistT - camera.oDist) * a;
    const p = orbitPosition();
    camera.pos = [p[0], p[1], p[2]];
  }
}

function forward() {
  const cp = Math.cos(camera.pitch), sp = Math.sin(camera.pitch);
  return [cp * Math.sin(camera.yaw), sp, -cp * Math.cos(camera.yaw)];
}

function right() {
  const f = forward();
  const r = [-f[2], 0, f[0]];           // cross(dir, up), horizontal
  const l = Math.hypot(r[0], r[1], r[2]) || 1;
  return [r[0] / l, 0, r[2] / l];
}

function orbitPosition() {
  const cp = Math.cos(camera.oPitch), sp = Math.sin(camera.oPitch);
  return [
    camera.oTarget[0] + camera.oDist * cp * Math.sin(camera.oYaw),
    camera.oTarget[1] + camera.oDist * sp,
    camera.oTarget[2] + camera.oDist * cp * Math.cos(camera.oYaw),
  ];
}

const _view = mat4.create();
const _eye = vec3.create(), _ctr = vec3.create();

export function getViewMatrix() {
  if (camera.mode === 'free') {
    const f = forward();
    vec3.set(_eye, camera.pos[0], camera.pos[1], camera.pos[2]);
    vec3.set(_ctr, camera.pos[0] + f[0], camera.pos[1] + f[1], camera.pos[2] + f[2]);
  } else {
    vec3.set(_eye, camera.pos[0], camera.pos[1], camera.pos[2]);
    vec3.set(_ctr, camera.oTarget[0], camera.oTarget[1], camera.oTarget[2]);
  }
  return mat4.lookAt(_view, _eye, _ctr, [0, 1, 0]);
}

// Fit camera around content bounds (called once when the first frame decodes).
export function autoFrame(center, radius) {
  camera.speedBase = Math.max(radius, 0.05);
  camera.oTarget = [center[0], center[1], center[2]];
  const dist = (radius / Math.tan(FOV_DEG / 2 * Math.PI / 180)) * 1.15;
  camera.oDistMin = radius * 0.15;
  camera.oDistMax = radius * 8;
  camera.oDist = camera.oDistT = dist;
  camera.oYaw = camera.oYawT = 0.35;
  camera.oPitch = camera.oPitchT = 0.18;

  const cp = Math.cos(camera.oPitch), sp = Math.sin(camera.oPitch);
  const p = [
    center[0] + dist * cp * Math.sin(camera.oYaw),
    center[1] + dist * sp,
    center[2] + dist * cp * Math.cos(camera.oYaw),
  ];
  camera.pos = p;
  const dir = vec3.sub(vec3.create(), camera.oTarget, p);
  const dl = vec3.length(dir) || 1;
  camera.yaw = Math.atan2(dir[0], -dir[2]);
  camera.pitch = Math.asin(clamp(dir[1] / dl, -1, 1));
  camera.vel = [0, 0, 0];
}