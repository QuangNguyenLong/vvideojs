// Renderer: size-attenuated round points, depth-correct, buffer-reusing.
import * as Controls from './controls.js';
import { initShaderProgram } from './shader.js';
import { mat4 } from './mathx.js';

let gl = null, progInfo = null;
let posBuffer = null, colBuffer = null, bufferCap = 0;
let pendingFrame = null;
let pointBase = 0.01;          // world-space point diameter (set from content bounds)
let pointMul = 1.6;
let colorMode = 0;
let yMin = 0, yMax = 1;
let fps = 60, lastT = 0;

const vsSource = `
attribute vec3 aPosition;
attribute vec3 aColor;
uniform mat4 uProj;
uniform mat4 uView;
uniform float uPointScale;
uniform float uPointSize;
varying vec3 vColor;
varying float vY;
void main() {
  vec4 mv = uView * vec4(aPosition, 1.0);
  gl_Position = uProj * mv;
  vColor = aColor;
  vY = aPosition.y;
  gl_PointSize = clamp(uPointSize * uPointScale / max(gl_Position.w, 0.05), 1.0, 40.0);
}`;

const fsSource = `
precision mediump float;
varying vec3 vColor;
varying float vY;
uniform int uColorMode;
uniform vec2 uBounds;
void main() {
  vec2 pc = gl_PointCoord - 0.5;
  float d = length(pc);
  if (d > 0.5) discard;
  vec3 col = vColor;
  if (uColorMode == 1) {
    float t = clamp((vY - uBounds.x) / max(uBounds.y - uBounds.x, 1e-4), 0.0, 1.0);
    float luma = dot(vColor, vec3(0.299, 0.587, 0.114));
    col = mix(vec3(0.04, 0.30, 0.52), vec3(0.55, 0.92, 1.0), t) * (0.35 + 0.75 * luma);
  } else if (uColorMode == 2) {
    float luma = dot(vColor, vec3(0.299, 0.587, 0.114));
    col = vec3(0.13, 0.83, 0.93) * (0.12 + 0.88 * luma);
  }
  float a = smoothstep(0.5, 0.40, d);
  gl_FragColor = vec4(col, a);
}`;

export function initRender(canvas) {
  gl = canvas.getContext('webgl', { antialias: true, alpha: false });
  if (!gl) { alert('Unable to initialize WebGL.'); return false; }

  const program = initShaderProgram(gl, vsSource, fsSource);
  if (!program) return false;
  progInfo = {
    program,
    attrib: {
      position: gl.getAttribLocation(program, 'aPosition'),
      color: gl.getAttribLocation(program, 'aColor'),
    },
    uniform: {
      proj: gl.getUniformLocation(program, 'uProj'),
      view: gl.getUniformLocation(program, 'uView'),
      pointScale: gl.getUniformLocation(program, 'uPointScale'),
      pointSize: gl.getUniformLocation(program, 'uPointSize'),
      colorMode: gl.getUniformLocation(program, 'uColorMode'),
      bounds: gl.getUniformLocation(program, 'uBounds'),
    },
  };

  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0.012, 0.016, 0.035, 1.0);
  return true;
}

export function startRenderLoop() {
  function loop(t) {
    const dt = lastT ? (t - lastT) / 1000 : 1 / 60;
    lastT = t;
    fps += ((1 / Math.max(dt, 1e-4)) - fps) * 0.08;

    Controls.updateCamera(dt);

    if (pendingFrame) {
      uploadFrame(pendingFrame);
      pendingFrame = null;
    }
    draw();
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

export function updateFrame(frame) { pendingFrame = frame; }

export function setPointBase(v) { pointBase = v; }
export function setPointMul(v) { pointMul = v; }
export function setColorMode(m) { colorMode = m; }
export function setBounds(a, b) { yMin = a; yMax = b; }
export function getFps() { return fps; }

function uploadFrame(frame) {
  const n = frame.size;
  if (n * 3 > bufferCap) {
    bufferCap = n * 3;
    if (posBuffer) gl.deleteBuffer(posBuffer);
    if (colBuffer) gl.deleteBuffer(colBuffer);
    posBuffer = gl.createBuffer();
    colBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, bufferCap * 4, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, bufferCap * 3, gl.DYNAMIC_DRAW);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, frame.positions);
  gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, frame.colors);
  drawCount = n;
}

let drawCount = 0;

function draw() {
  const canvas = gl.canvas;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
  }
  gl.viewport(0, 0, w, h);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!drawCount) return;

  const proj = mat4.create();
  mat4.perspective(proj, Controls.FOV_DEG * Math.PI / 180, w / h, 0.05, 10000);

  gl.useProgram(progInfo.program);
  gl.uniformMatrix4fv(progInfo.uniform.proj, false, proj);
  gl.uniformMatrix4fv(progInfo.uniform.view, false, Controls.getViewMatrix());
  gl.uniform1f(progInfo.uniform.pointScale, h / (2 * Math.tan(Controls.FOV_DEG / 2 * Math.PI / 180)));
  gl.uniform1f(progInfo.uniform.pointSize, pointBase * pointMul);
  gl.uniform1i(progInfo.uniform.colorMode, colorMode);
  gl.uniform2f(progInfo.uniform.bounds, yMin, yMax);

  gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
  gl.vertexAttribPointer(progInfo.attrib.position, 3, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(progInfo.attrib.position);

  gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
  gl.vertexAttribPointer(progInfo.attrib.color, 3, gl.UNSIGNED_BYTE, true, 0, 0);
  gl.enableVertexAttribArray(progInfo.attrib.color);

  gl.drawArrays(gl.POINTS, 0, drawCount);
}