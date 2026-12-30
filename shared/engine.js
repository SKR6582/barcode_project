const scratch = document.createElement("div");
function $(id) {
  return document.getElementById(id) || scratch;
}

const COLUMN_COLORS = ["#4aa3ff", "#5fd38a", "#f2b84b", "#e5646a"];
const cameraViews = [];

function columnColor(column, alpha) {
  const hex = COLUMN_COLORS[column - 1] || "#ffffff";
  const red = parseInt(hex.slice(1, 3), 16);
  const green = parseInt(hex.slice(3, 5), 16);
  const blue = parseInt(hex.slice(5, 7), 16);
  return "rgba(" + red + "," + green + "," + blue + "," + alpha + ")";
}

// Matches macOS and Windows 11 built-in, IR/Windows Hello, and virtual cameras.
const builtin = /facetime|built-?in|integrated|내장|통합|macbook|desk view|데스크|ir camera|infrared|windows hello|virtual camera|obs virtual/i;
const storagePrefix = "camera-orientation:";
const pointPrefix = "camera-points:";
const platePrefix = "camera-plate:";
const pressKey = "press-camera";
const primaryKey = "primary-camera";
const pressCalKey = "press-calibration";
const disabledKey = "disabled-cameras";
const includeBuiltinKey = "include-builtin-cameras";
const pressDetectKey = "press-detect-enabled";
let pressCameraId = localStorage.getItem(pressKey) || "";
let primaryCameraId = localStorage.getItem(primaryKey) || "";
let pressDetectEnabled = localStorage.getItem(pressDetectKey) !== "0";
let aimedColumn = 0;
let aimStamp = 0;
const pressWatchers = [];
const primaryWatchers = [];
const aimWatchers = [];
const calWatchers = [];
const pressDetectWatchers = [];
const HOVER_DWELL_MS = 160;
const HOVER_MAX_SPEED = 2.4;
const hover = {
  column: 0,
  since: 0,
  fired: 0,
  lastX: null,
  lastY: null,
  lastAt: 0,
  lastInputAt: 0
};
const PRESS_CAL_DEFAULTS = {
  pressDepth: 0.12,
  releaseDepth: 0.02,
  minDrop: 0.008,
  cooldownMs: 120,
  airSample: null,
  downSample: null,
  columnOffsets: [0, 0, 0, 0]
};
const pressLive = {
  hasCamera: false,
  plateReady: false,
  hasHand: false,
  inRange: false,
  depth: null,
  dy: 0,
  down: false,
  column: 0,
  effectivePress: PRESS_CAL_DEFAULTS.pressDepth,
  effectiveRelease: PRESS_CAL_DEFAULTS.releaseDepth,
  updatedAt: 0
};
const handEdges = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];
let pressReady = false;
let aimReady = false;
let pressDelegate = "";
let aimDelegate = "";
let pressBusy = false;
let aimBusy = false;
let aimCursor = 0;
const handHandlers = new Map();
const aimReports = new Map();
const pressWorker = new Worker("/hand-worker.js?v=32");
const aimWorker = new Worker("/hand-worker.js?v=32");

function refreshHandStatus() {
  const status = $("hand-status");
  if (pressReady && aimReady) {
    const modeText = pressDelegate === aimDelegate ? pressDelegate : (pressDelegate + "/" + aimDelegate);
    status.textContent = "손 인식 준비됨" + (modeText ? " (" + modeText + ")" : "");
  } else if (!pressReady && !aimReady) {
    status.textContent = "손 인식 불러오는 중";
  }
}

function bindHandWorker(worker, kind) {
  worker.onmessage = (event) => {
    const data = event.data;
    if (data.type === "ready") {
      if (kind === "press") {
        pressReady = true;
        pressDelegate = data.delegate || "";
      } else {
        aimReady = true;
        aimDelegate = data.delegate || "";
      }
      refreshHandStatus();
      if (kind === "press") pumpPress();
      else pumpAim();
      return;
    }
    if (data.type === "error") {
      if (kind === "press") pressReady = false;
      else aimReady = false;
      $("hand-status").textContent = "손 인식을 불러오지 못했습니다. " + (data.message || "");
      return;
    }
    if (kind === "press") pressBusy = false;
    else aimBusy = false;
    const handle = handHandlers.get(data.id);
    if (handle) handle(data.landmarks);
    if (kind === "press") pumpPress();
    else pumpAim();
  };
  worker.onerror = () => {
    if (kind === "press") {
      pressReady = false;
      pressBusy = false;
    } else {
      aimReady = false;
      aimBusy = false;
    }
    $("hand-status").textContent = "손 인식을 불러오지 못했습니다.";
  };
}

bindHandWorker(pressWorker, "press");
bindHandWorker(aimWorker, "aim");

const AIM_WINDOW_MS = 900;

// Sums weighted votes across all overhead cameras that currently detect a hand (missing skeletons contribute 0).
function voteAimSummary(now) {
  const scores = [0, 0, 0, 0, 0];
  const latest = [0, 0, 0, 0, 0];
  let activeCameras = 0;
  let totalWeight = 0;
  aimReports.forEach((report, deviceId) => {
    if (pressDetectEnabled && deviceId === pressCameraId) return;
    if (now - report.t > AIM_WINDOW_MS) return;
    if (report.column < 1 || report.column > 3) return;
    const weight = (primaryCameraId && deviceId === primaryCameraId) ? 2 : 1;
    scores[report.column] += weight;
    if (report.t > latest[report.column]) latest[report.column] = report.t;
    activeCameras += 1;
    totalWeight += weight;
  });
  let best = 0;
  let bestScore = 0;
  for (let column = 1; column <= 3; column += 1) {
    if (scores[column] > bestScore) {
      best = column;
      bestScore = scores[column];
    } else if (scores[column] > 0 && scores[column] === bestScore) {
      if (column === aimedColumn) best = column;
      else if (best !== aimedColumn && latest[column] > latest[best]) best = column;
    }
  }
  return { column: best, score: bestScore, activeCameras: activeCameras, totalWeight: totalWeight };
}

function voteAim(now) {
  return voteAimSummary(now).column;
}

function noteAim(deviceId, column) {
  const now = performance.now();
  aimReports.set(deviceId, { column: column, t: now });
  const voted = voteAim(now);
  if (!voted) {
    if (!pressDetectEnabled) resetHover(false);
    return;
  }
  aimStamp = now;
  setAim(voted);
}

function resetHover(clearFired) {
  hover.column = 0;
  hover.since = 0;
  hover.lastX = null;
  hover.lastY = null;
  hover.lastAt = 0;
  if (clearFired) hover.fired = 0;
}

function hoverDriverId() {
  const now = performance.now();
  const overhead = handSlots.filter((item) => !pressDetectEnabled || !item.isPress());
  const live = overhead.filter((item) => item.sawHand && now - item.sawAt < AIM_WINDOW_MS);
  if (primaryCameraId) {
    const primary = live.find((item) => item.isPrimary());
    if (primary) return primary.id;
  }
  if (!live.length) return "";
  return live.reduce((best, item) => item.sawAt > best.sawAt ? item : best).id;
}

function noteHoverAim(deviceId, column, tip, now) {
  if (pressDetectEnabled) return;
  if (!column || !tip) {
    resetHover(true);
    return;
  }
  const driver = hoverDriverId();
  if (driver && deviceId !== driver) return;
  let speed = 0;
  if (hover.lastX !== null && hover.lastAt) {
    const dt = Math.max(0.001, (now - hover.lastAt) / 1000);
    speed = Math.hypot(tip.x - hover.lastX, tip.y - hover.lastY) / dt;
  }
  hover.lastX = tip.x;
  hover.lastY = tip.y;
  hover.lastAt = now;
  if (speed > HOVER_MAX_SPEED) {
    hover.column = column;
    hover.since = now;
    return;
  }
  if (column !== hover.column) {
    hover.column = column;
    hover.since = now;
    if (hover.fired && hover.fired !== column) hover.fired = 0;
    return;
  }
  if (now - hover.since < HOVER_DWELL_MS) return;
  if (hover.fired === column) return;
  const cooldown = Math.max(pressCal.cooldownMs, HOVER_DWELL_MS);
  if (now - hover.lastInputAt < cooldown) return;
  hover.fired = column;
  hover.lastInputAt = now;
  emitTestInput(column);
}

function isPressDetectEnabled() {
  return pressDetectEnabled;
}

function setPressDetectEnabled(enabled) {
  pressDetectEnabled = Boolean(enabled);
  localStorage.setItem(pressDetectKey, pressDetectEnabled ? "1" : "0");
  resetHover(true);
  pressDetectWatchers.forEach((update) => update());
}

function reportAim(column) {
  if (!column) return;
  aimStamp = performance.now();
  setAim(column);
}

const handSlots = [];

function pumpPress() {
  if (!pressReady || pressBusy) return;
  const slot = handSlots.find((item) => item.isPress());
  if (!slot || performance.now() - slot.last < 25) return;
  if (slot.frameGen === slot.sentGen) return;
  pressBusy = true;
  if (!slot.capture(pressWorker, 320)) pressBusy = false;
}

function pumpAim() {
  if (!aimReady || aimBusy) return;
  const now = performance.now();
  const grid = $("grid");
  const inStore = Boolean(grid && grid.closest && grid.closest(".cam-store"));
  const ready = handSlots.filter((item) => {
    if (pressDetectEnabled && item.isPress()) return false;
    if (inStore && !item.info().ready) return false;
    return now - item.last > 40 && item.frameGen !== item.sentGen;
  });
  if (ready.length === 0) return;
  aimCursor += 1;
  // Prioritize cameras that currently see a hand; only favor primary when it also sees a hand.
  const live = ready.filter((item) => item.sawHand && now - item.sawAt < AIM_WINDOW_MS);
  const primaryLive = primaryCameraId ? live.find((item) => item.isPrimary()) : null;
  let slot;
  if (primaryLive && (live.length === 1 || aimCursor % 3 === 1)) {
    slot = primaryLive;
  } else if (live.length && aimCursor % 3 !== 0) {
    slot = live.reduce((best, item) => item.last < best.last ? item : best);
  } else {
    slot = ready.reduce((best, item) => item.last < best.last ? item : best);
  }
  aimBusy = true;
  if (!slot.capture(aimWorker, 256)) aimBusy = false;
}

setInterval(() => {
  if (!aimedColumn || performance.now() - aimStamp < 2500) return;
  aimedColumn = 0;
  if (!pressDetectEnabled) resetHover(true);
  aimWatchers.forEach((update) => update());
}, 200);

const diag = { press: "", pressAt: 0, detects: 0, detectAt: 0 };

function explainInput() {
  const element = $("input-why");
  const now = performance.now();
  const parts = [];
  const overhead = handSlots.filter((item) => !pressDetectEnabled || !item.isPress());
  const pressSlot = handSlots.find((item) => item.isPress());
  parts.push("카메라 " + handSlots.length + "대");
  parts.push(pressDetectEnabled ? "눌림 감지 켜짐" : "눌림 감지 꺼짐");
  if (!pressDetectEnabled) {
    parts.push("칸 유지 " + HOVER_DWELL_MS + "ms 후 입력");
  } else if (!pressSlot) {
    parts.push("눌림 감지 카메라 없음");
  } else {
    parts.push("눌림판 " + pressSlot.info().plate + "/4");
  }
  const ready = overhead.filter((item) => item.info().ready).length;
  const primarySlot = overhead.find((item) => item.isPrimary());
  parts.push("위쪽 칸 설정 " + ready + "/" + overhead.length + (primarySlot ? " (기준 캠 지정)" : ""));
  const vote = voteAimSummary(now);
  parts.push(vote.column
    ? "칸 합산 " + keyName(vote.column) + " (" + vote.activeCameras + "대 인식, " + vote.score + "/" + vote.totalWeight + "표)"
    : "칸 합산 없음 (인식 0대)");
  parts.push("손 인식 " + (pressReady ? "눌림 켜짐" : "눌림 꺼짐") + ", " + (aimReady ? "위쪽 켜짐" : "위쪽 꺼짐"));
  if (pressSlot) {
    const age = diag.pressAt ? Math.round(now - diag.pressAt) : -1;
    parts.push(age < 0 ? "눌림 카메라 판정 없음" : "눌림 판정 " + age + "ms 전: " + diag.press);
  }
  element.textContent = parts.join(" / ");
}

setInterval(explainInput, 250);

function drawSkeleton(canvas, landmarks) {
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!landmarks) return;
  const xOf = (point) => point.x * canvas.width;
  const yOf = (point) => point.y * canvas.height;
  context.lineJoin = "round";
  context.lineCap = "round";
  context.beginPath();
  handEdges.forEach(([start, end]) => {
    context.moveTo(xOf(landmarks[start]), yOf(landmarks[start]));
    context.lineTo(xOf(landmarks[end]), yOf(landmarks[end]));
  });
  context.lineWidth = Math.max(4, canvas.width / 140);
  context.strokeStyle = "#000000";
  context.stroke();
  context.lineWidth = Math.max(2, canvas.width / 220);
  context.strokeStyle = "#ffffff";
  context.stroke();
  context.fillStyle = "#ffffff";
  landmarks.forEach((point) => {
    context.beginPath();
    context.arc(xOf(point), yOf(point), Math.max(3, canvas.width / 150), 0, Math.PI * 2);
    context.fill();
  });
}

function keyName(column) {
  return column + "번";
}

function loadDisabledCameras() {
  try {
    const saved = JSON.parse(localStorage.getItem(disabledKey) || "[]");
    return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
  } catch (error) {
    return [];
  }
}

function setCameraDisabled(deviceId, disabled) {
  const next = new Set(loadDisabledCameras());
  if (disabled) {
    next.add(deviceId);
    if (pressCameraId === deviceId) selectPressCamera(deviceId);
    if (primaryCameraId === deviceId) selectPrimaryCamera(deviceId);
  } else {
    next.delete(deviceId);
  }
  localStorage.setItem(disabledKey, JSON.stringify(Array.from(next)));
}

function emitTestInput(column) {
  if (!column) return;
  if (typeof window.onKeyInput === "function" && window.onKeyInput(column)) return;
  const log = $("input-log");
  const last = $("input-last");
  const digit = $("input-digit");
  if (column !== 1 && column !== 2 && column !== 3) return;
  log.textContent += String(column);
  last.textContent = "입력 " + column;
  digit.textContent = String(column);
}

function setAim(column) {
  if (!column || column === aimedColumn) return;
  aimedColumn = column;
  aimWatchers.forEach((update) => update());
}

function loadOrientation(deviceId) {
  try {
    const saved = JSON.parse(localStorage.getItem(storagePrefix + deviceId) || "null");
    if (!saved || typeof saved !== "object") {
      return { quarter: 0, flipX: false, flipY: false };
    }
    const quarter = Number(saved.quarter);
    return {
      quarter: Number.isInteger(quarter) ? ((quarter % 4) + 4) % 4 : 0,
      flipX: Boolean(saved.flipX),
      flipY: Boolean(saved.flipY)
    };
  } catch (error) {
    return { quarter: 0, flipX: false, flipY: false };
  }
}

function saveOrientation(deviceId, state) {
  localStorage.setItem(storagePrefix + deviceId, JSON.stringify(state));
}

function orientationText(state) {
  const parts = ["입력 회전 " + state.quarter * 90 + "도"];
  if (state.flipX) parts.push("좌우 반전");
  if (state.flipY) parts.push("상하 반전");
  return parts.join(", ");
}

function loadPoints(deviceId) {
  try {
    const saved = JSON.parse(localStorage.getItem(pointPrefix + deviceId) || "null");
    if (!Array.isArray(saved)) return [];
    return saved.filter((point) => point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y))).slice(0, 4).map((point) => ({
      x: Number(point.x),
      y: Number(point.y)
    }));
  } catch (error) {
    return [];
  }
}

function savePoints(deviceId, points) {
  localStorage.setItem(pointPrefix + deviceId, JSON.stringify(points));
}

function loadPlate(deviceId) {
  try {
    const saved = JSON.parse(localStorage.getItem(platePrefix + deviceId) || "null");
    if (!Array.isArray(saved)) return [];
    return saved.filter((point) => point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y))).slice(0, 4).map((point) => ({
      x: Number(point.x),
      y: Number(point.y)
    }));
  } catch (error) {
    return [];
  }
}

function savePlate(deviceId, plate) {
  localStorage.setItem(platePrefix + deviceId, JSON.stringify(plate));
}

function selectPressCamera(deviceId) {
  pressCameraId = pressCameraId === deviceId ? "" : deviceId;
  if (pressCameraId) {
    localStorage.setItem(pressKey, pressCameraId);
    if (primaryCameraId === pressCameraId) {
      primaryCameraId = "";
      localStorage.removeItem(primaryKey);
    }
  } else {
    localStorage.removeItem(pressKey);
  }
  pressLive.hasCamera = Boolean(pressCameraId);
  pressWatchers.forEach((update) => update());
  primaryWatchers.forEach((update) => update());
  if (typeof window.onCameraList === "function") window.onCameraList();
}

function selectPrimaryCamera(deviceId) {
  primaryCameraId = primaryCameraId === deviceId ? "" : deviceId;
  if (primaryCameraId) {
    localStorage.setItem(primaryKey, primaryCameraId);
    if (pressCameraId === primaryCameraId) {
      pressCameraId = "";
      localStorage.removeItem(pressKey);
      pressLive.hasCamera = false;
    }
  } else {
    localStorage.removeItem(primaryKey);
  }
  primaryWatchers.forEach((update) => update());
  pressWatchers.forEach((update) => update());
  if (typeof window.onCameraList === "function") window.onCameraList();
}

function clampNum(value, low, high) {
  const num = Number(value);
  if (!Number.isFinite(num)) return low;
  return Math.min(high, Math.max(low, num));
}

function normalizePressCal(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const pressDepth = Math.round(clampNum(src.pressDepth !== undefined ? src.pressDepth : PRESS_CAL_DEFAULTS.pressDepth, -0.3, 1.2) * 100) / 100;
  const rawRelease = src.releaseDepth !== undefined ? src.releaseDepth : PRESS_CAL_DEFAULTS.releaseDepth;
  const releaseDepth = Math.round(clampNum(rawRelease, -0.4, pressDepth - 0.02) * 100) / 100;
  const minDrop = Math.round(clampNum(src.minDrop !== undefined ? src.minDrop : PRESS_CAL_DEFAULTS.minDrop, 0, 0.05) * 1000) / 1000;
  const cooldownMs = Math.round(clampNum(src.cooldownMs !== undefined ? src.cooldownMs : PRESS_CAL_DEFAULTS.cooldownMs, 0, 400));
  const airSample = Number.isFinite(Number(src.airSample)) && src.airSample !== null ? Math.round(Number(src.airSample) * 100) / 100 : null;
  const downSample = Number.isFinite(Number(src.downSample)) && src.downSample !== null ? Math.round(Number(src.downSample) * 100) / 100 : null;
  const offsets = Array.isArray(src.columnOffsets) ? src.columnOffsets : PRESS_CAL_DEFAULTS.columnOffsets;
  const columnOffsets = [0, 1, 2, 3].map((i) => Math.round(clampNum(offsets[i] !== undefined ? offsets[i] : 0, -0.3, 0.3) * 100) / 100);
  return {
    pressDepth: pressDepth,
    releaseDepth: releaseDepth,
    minDrop: minDrop,
    cooldownMs: cooldownMs,
    airSample: airSample,
    downSample: downSample,
    columnOffsets: columnOffsets
  };
}

function loadPressCalibration() {
  try {
    return normalizePressCal(JSON.parse(localStorage.getItem(pressCalKey) || "null"));
  } catch (error) {
    return normalizePressCal(null);
  }
}

let pressCal = loadPressCalibration();

function getPressCalibration() {
  return {
    pressDepth: pressCal.pressDepth,
    releaseDepth: pressCal.releaseDepth,
    minDrop: pressCal.minDrop,
    cooldownMs: pressCal.cooldownMs,
    airSample: pressCal.airSample,
    downSample: pressCal.downSample,
    columnOffsets: pressCal.columnOffsets.slice()
  };
}

function savePressCalibration(patch) {
  pressCal = normalizePressCal(Object.assign({}, pressCal, patch || {}));
  localStorage.setItem(pressCalKey, JSON.stringify(pressCal));
  calWatchers.forEach((update) => update());
  return getPressCalibration();
}

function resetPressCalibration() {
  pressCal = normalizePressCal(null);
  localStorage.removeItem(pressCalKey);
  calWatchers.forEach((update) => update());
  return getPressCalibration();
}

function emitPressTelemetry() {
  if (typeof window.onPressTelemetry === "function") {
    window.onPressTelemetry(Object.assign({}, pressLive));
  }
}

function solveLinear(matrix, values) {
  const size = values.length;
  const rows = matrix.map((row, index) => row.concat(values[index]));
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    const swap = rows[column];
    rows[column] = rows[pivot];
    rows[pivot] = swap;
    const scale = rows[column][column];
    if (Math.abs(scale) < 1e-10) return null;
    for (let col = column; col <= size; col += 1) rows[column][col] /= scale;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = rows[row][column];
      for (let col = column; col <= size; col += 1) rows[row][col] -= factor * rows[column][col];
    }
  }
  return rows.map((row) => row[size]);
}

function homography(from, to) {
  const matrix = [];
  const values = [];
  for (let index = 0; index < 4; index += 1) {
    const x = from[index].x;
    const y = from[index].y;
    const u = to[index].x;
    const v = to[index].y;
    matrix.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    values.push(u);
    matrix.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    values.push(v);
  }
  return solveLinear(matrix, values);
}

function applyHomography(coeff, x, y) {
  const w = coeff[6] * x + coeff[7] * y + 1;
  return {
    x: (coeff[0] * x + coeff[1] * y + coeff[2]) / w,
    y: (coeff[3] * x + coeff[4] * y + coeff[5]) / w
  };
}

function columnsFromPoints(points) {
  const unit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const coeff = homography(unit, points);
  if (!coeff) return null;
  const columns = [];
  for (let index = 0; index < 3; index += 1) {
    const start = index / 3;
    const end = (index + 1) / 3;
    const map = (u, v) => applyHomography(coeff, u, v);
    columns.push({
      corners: [map(start, 0), map(end, 0), map(end, 1), map(start, 1)],
      label: map((start + end) / 2, 0.5)
    });
  }
  return columns;
}

function pointInPolygon(point, corners) {
  let inside = false;
  for (let index = 0, previous = corners.length - 1; index < corners.length; previous = index, index += 1) {
    const current = corners[index];
    const before = corners[previous];
    const crosses = (current.y > point.y) !== (before.y > point.y);
    const x = ((before.x - current.x) * (point.y - current.y)) / ((before.y - current.y) || 1e-9) + current.x;
    if (crosses && point.x < x) inside = !inside;
  }
  return inside;
}

function edgeY(start, end, x) {
  const span = end.x - start.x;
  if (Math.abs(span) < 1e-6) return (start.y + end.y) / 2;
  return start.y + (end.y - start.y) * ((x - start.x) / span);
}

function plateDepth(plate, tip) {
  const top = edgeY(plate[0], plate[1], tip.x);
  const bottom = edgeY(plate[3], plate[2], tip.x);
  const height = Math.max(0.03, bottom - top);
  return (tip.y - top) / height;
}

function inPlateSpan(plate, tip, depth) {
  const minX = Math.min(plate[0].x, plate[1].x, plate[2].x, plate[3].x) - 0.03;
  const maxX = Math.max(plate[0].x, plate[1].x, plate[2].x, plate[3].x) + 0.03;
  return tip.x >= minX && tip.x <= maxX && depth >= -0.6 && depth <= 1.6;
}

function lerpPoint(start, end, ratio) {
  return {
    x: start.x + (end.x - start.x) * ratio,
    y: start.y + (end.y - start.y) * ratio
  };
}

function columnInRegions(regions, x, y) {
  if (!regions) return 0;
  for (let index = 0; index < regions.length; index += 1) {
    if (pointInPolygon({ x: x, y: y }, regions[index].corners)) return index + 1;
  }
  return 0;
}

function drawPointOverlay(canvas, points, regions, activeColumn) {
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!points.length) return;
  const scaleX = (value) => value * canvas.width;
  const scaleY = (value) => value * canvas.height;
  context.lineWidth = Math.max(1, canvas.width / 500);
  context.font = Math.max(14, Math.round(canvas.height / 18)) + "px sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.strokeStyle = "rgba(255,255,255,0.95)";

  if (points.length === 4 && regions) {
    regions.forEach((region, index) => {
      context.beginPath();
      region.corners.forEach((corner, cornerIndex) => {
        const x = scaleX(corner.x);
        const y = scaleY(corner.y);
        if (cornerIndex === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.closePath();
      const active = activeColumn === index + 1;
      context.fillStyle = columnColor(index + 1, active ? 0.45 : 0.18);
      context.fill();
      context.save();
      context.strokeStyle = columnColor(index + 1, 1);
      context.lineWidth = Math.max(2, canvas.width / 300);
      context.stroke();
      const label = String(index + 1);
      context.lineWidth = Math.max(3, canvas.width / 200);
      context.strokeStyle = "rgba(0,0,0,0.75)";
      context.strokeText(label, scaleX(region.label.x), scaleY(region.label.y));
      context.fillStyle = columnColor(index + 1, 1);
      context.fillText(label, scaleX(region.label.x), scaleY(region.label.y));
      context.restore();
    });
  }

  context.beginPath();
  points.forEach((point, index) => {
    const x = scaleX(point.x);
    const y = scaleY(point.y);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  if (points.length === 4) context.closePath();
  context.stroke();

  const radius = Math.max(8, canvas.width / 80);
  points.forEach((point, index) => {
    const x = scaleX(point.x);
    const y = scaleY(point.y);
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = "#111111";
    context.fill();
    context.stroke();
    context.fillStyle = "#ffffff";
    context.fillText(String(index + 1), x, y);
  });
}

function drawPlateOverlay(canvas, plate, cal) {
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!plate.length) return;
  const scaleX = (value) => value * canvas.width;
  const scaleY = (value) => value * canvas.height;
  context.lineWidth = Math.max(1, canvas.width / 500);
  context.font = Math.max(14, Math.round(canvas.height / 18)) + "px sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.strokeStyle = "rgba(255,255,255,0.95)";
  context.beginPath();
  plate.forEach((point, index) => {
    const x = scaleX(point.x);
    const y = scaleY(point.y);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  if (plate.length === 4) context.closePath();
  context.stroke();
  if (plate.length === 4) {
    context.fillStyle = "rgba(255,255,255,0.12)";
    context.fill();
    const activeCal = cal || pressCal;
    const drawDepthLine = (depthVal, color, dashed, label) => {
      const left = lerpPoint(plate[0], plate[3], depthVal);
      const right = lerpPoint(plate[1], plate[2], depthVal);
      context.save();
      context.strokeStyle = color;
      context.lineWidth = Math.max(2, canvas.width / 240);
      if (dashed) context.setLineDash([8, 6]);
      context.beginPath();
      context.moveTo(scaleX(left.x), scaleY(left.y));
      context.lineTo(scaleX(right.x), scaleY(right.y));
      context.stroke();
      context.setLineDash([]);
      context.font = "600 " + Math.max(12, Math.round(canvas.height / 24)) + "px sans-serif";
      context.textAlign = "left";
      const tx = Math.min(canvas.width - 42, scaleX(right.x) + 6);
      const ty = Math.max(12, Math.min(canvas.height - 12, scaleY(right.y)));
      context.lineWidth = 3;
      context.strokeStyle = "rgba(0,0,0,0.85)";
      context.strokeText(label, tx, ty);
      context.fillStyle = color;
      context.fillText(label, tx, ty);
      context.restore();
    };
    drawDepthLine(activeCal.releaseDepth, "#5fd38a", true, "뗌");
    drawDepthLine(activeCal.pressDepth, "#e5646a", false, "눌림");
  }
  const radius = Math.max(8, canvas.width / 80);
  plate.forEach((point, index) => {
    const x = scaleX(point.x);
    const y = scaleY(point.y);
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = "#111111";
    context.fill();
    context.stroke();
    context.fillStyle = "#ffffff";
    context.fillText(String(index + 1), x, y);
  });
}

function sourceSize(source) {
  const width = source.displayWidth || source.videoWidth || source.width || 0;
  const height = source.displayHeight || source.videoHeight || source.height || 0;
  return { width: width, height: height };
}

function drawCorrectedFrame(source, canvas, state) {
  const size = sourceSize(source);
  if (!size.width || !size.height) return false;
  const sideways = state.quarter % 2 === 1;
  const width = sideways ? size.height : size.width;
  const height = sideways ? size.width : size.height;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext("2d", { alpha: false });
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, width, height);
  context.translate(width / 2, height / 2);
  context.scale(state.flipX ? -1 : 1, state.flipY ? -1 : 1);
  context.rotate((state.quarter * Math.PI) / 2);
  context.drawImage(source, -size.width / 2, -size.height / 2, size.width, size.height);
  return true;
}

function attachOrientation(figure, stream, deviceId, registerStop) {
  const state = loadOrientation(deviceId);
  const track = stream.getVideoTracks()[0];
  const view = document.createElement("div");
  const preview = document.createElement("canvas");
  const overlay = document.createElement("canvas");
  const skeleton = document.createElement("canvas");
  const sample = document.createElement("canvas");
  const readout = document.createElement("p");
  const controls = document.createElement("div");
  const viewEntry = {
    deviceId: deviceId,
    preview: preview,
    overlay: overlay,
    skeleton: skeleton,
    isPress() {
      return pressCameraId === deviceId;
    },
    isPrimary() {
      return primaryCameraId === deviceId;
    },
    get name() {
      const caption = figure.querySelector("figcaption");
      return caption ? caption.textContent : deviceId;
    }
  };
  cameraViews.push(viewEntry);
  const inStore = Boolean(figure.closest(".cam-store"));
  let running = true;
  let reader = null;
  let gotFrame = false;
  let points = loadPoints(deviceId);
  let platePoints = loadPlate(deviceId);
  let regions = null;
  let activeColumn = 0;
  let handLandmarks = null;
  let pressPrev = null;
  let pressPrevAt = 0;
  let pressSeen = 0;
  let pressDown = false;
  let lastPressAt = 0;
  let laidWidth = 0;
  let laidHeight = 0;
  let overlayKey = "";

  view.className = "view";
  preview.className = "preview";
  overlay.className = "overlay";
  skeleton.className = "skeleton";
  readout.className = "readout";
  controls.className = "controls";
  readout.textContent = "프레임 대기";
  view.append(preview, overlay, skeleton);
  figure.append(view, readout, controls);

  function rebuildMapper() {
    regions = points.length === 4 ? columnsFromPoints(points) : null;
    if (points.length === 4 && !regions) {
      readout.textContent = "네 점으로 영역을 만들 수 없습니다.";
    }
    overlayKey = "";
  }

  function updateReadout() {
    if (inStore) return;
    const selected = pressCameraId === deviceId;
    const primary = primaryCameraId === deviceId;
    figure.classList.toggle("press", selected);
    figure.classList.toggle("primary", primary);
    if (selected) {
      if (platePoints.length < 4) {
        readout.textContent = orientationText(state) + ", 눌림판 " + platePoints.length + "/4";
        return;
      }
      readout.textContent = orientationText(state) + ", " + (pressDown ? "눌림" : "공중") + (aimedColumn ? ", " + keyName(aimedColumn) : "");
      return;
    }
    const parts = [orientationText(state)];
    if (primary) parts.push("기준 캠");
    if (points.length < 4) parts.push("점 " + points.length + "/4");
    else if (!regions) parts.push("영역 오류");
    else if (activeColumn) parts.push(keyName(activeColumn));
    else parts.push("영역 밖");
    readout.textContent = parts.join(", ");
  }

  function syncLayerSize() {
    if (inStore) {
      const width = Math.min(640, preview.width || 0);
      const height = preview.width ? Math.max(1, Math.round(preview.height * width / preview.width)) : 0;
      if (!width || !height) return false;
      let resized = false;
      [overlay, skeleton].forEach((layer) => {
        if (layer.width !== width || layer.height !== height) {
          layer.width = width;
          layer.height = height;
          resized = true;
        }
      });
      if (resized) overlayKey = "";
      return true;
    }
    const bounds = preview.getBoundingClientRect();
    const viewBounds = view.getBoundingClientRect();
    if (bounds.width < 2 || bounds.height < 2) return false;
    const left = (bounds.left - viewBounds.left) + "px";
    const top = (bounds.top - viewBounds.top) + "px";
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(bounds.width * ratio));
    const height = Math.max(1, Math.round(bounds.height * ratio));
    let resized = false;
    [overlay, skeleton].forEach((layer) => {
      layer.style.left = left;
      layer.style.top = top;
      layer.style.width = bounds.width + "px";
      layer.style.height = bounds.height + "px";
      if (layer.width !== width || layer.height !== height) {
        layer.width = width;
        layer.height = height;
        resized = true;
      }
    });
    overlay.style.pointerEvents = "auto";
    if (resized) overlayKey = "";
    return true;
  }

  function shouldDrawVisuals() {
    if (!inStore) return true;
    return !pressCameraId || pressCameraId !== deviceId;
  }

  function placeOverlay(forceStatic) {
    if (!syncLayerSize()) return;
    const selected = pressCameraId === deviceId;
    if (!shouldDrawVisuals()) return;
    const nextKey = selected
      ? "plate:" + platePoints.length + ":" + pressCal.pressDepth + ":" + pressCal.releaseDepth
      : "pts:" + points.length + ":" + (regions ? 1 : 0) + ":" + activeColumn;
    if (forceStatic || nextKey !== overlayKey) {
      overlayKey = nextKey;
      if (selected) drawPlateOverlay(overlay, platePoints, pressCal);
      else drawPointOverlay(overlay, points, regions, activeColumn);
    }
    if (!inStore || window.activeMirrorId === deviceId || window.activeMirrorId === undefined) {
      drawSkeleton(skeleton, handLandmarks);
      if (selected && handLandmarks && handLandmarks[8]) {
        const tip = handLandmarks[8];
        const ctx = skeleton.getContext("2d");
        ctx.beginPath();
        ctx.arc(tip.x * skeleton.width, tip.y * skeleton.height, Math.max(6, skeleton.width / 90), 0, Math.PI * 2);
        ctx.fillStyle = pressDown ? "#e5646a" : "#5fd38a";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
    }
  }

  function pointerRatio(event) {
    const bounds = overlay.getBoundingClientRect();
    const x = bounds.width ? (event.clientX - bounds.left) / bounds.width : 0;
    const y = bounds.height ? (event.clientY - bounds.top) / bounds.height : 0;
    return {
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y))
    };
  }

  function applyFinger(landmarks) {
    if (!running) return;
    handLandmarks = landmarks;
    if (pressDetectEnabled && pressCameraId === deviceId) {
      const now = performance.now();
      diag.pressAt = now;
      pressLive.hasCamera = true;
      pressLive.plateReady = platePoints.length === 4;
      pressLive.updatedAt = now;
      if (!landmarks || platePoints.length < 4) {
        diag.press = !landmarks ? "손이 안 보임" : "눌림판 점이 " + platePoints.length + "/4";
        if (now - pressSeen > 350) {
          pressDown = false;
          pressPrev = null;
        }
        pressLive.hasHand = false;
        pressLive.inRange = false;
        pressLive.depth = null;
        pressLive.dy = 0;
        pressLive.down = pressDown;
        pressLive.column = voteAim(now) || aimedColumn;
        pressLive.effectivePress = pressCal.pressDepth;
        pressLive.effectiveRelease = pressCal.releaseDepth;
      } else {
        const tip = landmarks[8];
        const depth = plateDepth(platePoints, tip);
        const inRange = inPlateSpan(platePoints, tip, depth);
        const prevFresh = pressPrev && (now - pressPrevAt <= 350);
        const dy = prevFresh ? tip.y - pressPrev.y : 0;
        const column = voteAim(now) || aimedColumn;
        const colOffset = column >= 1 && column <= 3 ? (pressCal.columnOffsets[column - 1] || 0) : 0;
        const effPress = pressCal.pressDepth + colOffset;
        const effRelease = pressCal.releaseDepth + colOffset;
        const dropping = pressCal.minDrop <= 0 ? true : (dy >= pressCal.minDrop && dy < 0.45);
        const cooled = (now - lastPressAt) >= pressCal.cooldownMs;
        pressSeen = now;
        diag.press = (inRange ? "판 안" : "판 밖") + ", 깊이 " + depth.toFixed(2) + " (기준 " + effPress.toFixed(2) + "), 하강 " + dy.toFixed(3) + (pressDown ? ", 눌림 유지" : "");
        if (!pressDetectEnabled) {
          pressDown = false;
        } else if (!pressDown && inRange && depth >= effPress && dropping && cooled) {
          pressDown = true;
          lastPressAt = now;
          if (column) {
            emitTestInput(column);
            diag.press += ", 입력 " + keyName(column);
          } else {
            $("input-last").textContent = "위치 없음";
            diag.press += ", 위쪽 카메라가 칸을 못 잡음";
          }
        } else if (pressDown && (!inRange || depth <= effRelease)) {
          pressDown = false;
        }
        pressPrev = { x: tip.x, y: tip.y };
        pressPrevAt = now;
        pressLive.hasHand = true;
        pressLive.inRange = inRange;
        pressLive.depth = depth;
        pressLive.dy = dy;
        pressLive.down = pressDown;
        pressLive.column = column;
        pressLive.effectivePress = effPress;
        pressLive.effectiveRelease = effRelease;
      }
      emitPressTelemetry();
      placeOverlay();
      updateReadout();
      return;
    }
    const aimRegions = (!pressDetectEnabled && pressCameraId === deviceId && platePoints.length === 4)
      ? columnsFromPoints(platePoints)
      : regions;
    const aimReady = (!pressDetectEnabled && pressCameraId === deviceId)
      ? platePoints.length === 4 && Boolean(aimRegions)
      : points.length === 4 && Boolean(regions);
    if (!landmarks || !aimReady) {
      activeColumn = 0;
      handSlot.sawHand = false;
      noteAim(deviceId, 0);
      noteHoverAim(deviceId, 0, null, performance.now());
      placeOverlay();
      updateReadout();
      return;
    }
    const tip = landmarks[8];
    activeColumn = columnInRegions(aimRegions, tip.x, tip.y);
    handSlot.sawHand = activeColumn > 0;
    if (activeColumn) handSlot.sawAt = performance.now();
    noteAim(deviceId, activeColumn);
    noteHoverAim(deviceId, voteAim(performance.now()) || activeColumn, tip, performance.now());
    placeOverlay();
    updateReadout();
  }

  const handSlot = {
    id: deviceId,
    last: 0,
    frameGen: 0,
    sentGen: 0,
    sawHand: false,
    sawAt: 0,
    isPress() {
      return pressCameraId === deviceId;
    },
    isPrimary() {
      return primaryCameraId === deviceId;
    },
    info() {
      if (!pressDetectEnabled && pressCameraId === deviceId) {
        return { plate: platePoints.length, ready: platePoints.length === 4 };
      }
      return { plate: platePoints.length, ready: points.length === 4 && Boolean(regions) };
    },
    capture(worker, targetWidth) {
      if (!preview.width || !preview.height) return false;
      if (handSlot.frameGen === handSlot.sentGen) return false;
      handSlot.sentGen = handSlot.frameGen;
      handSlot.last = performance.now();
      const targetHeight = Math.max(1, Math.round(preview.height * targetWidth / preview.width));
      if (sample.width !== targetWidth || sample.height !== targetHeight) {
        sample.width = targetWidth;
        sample.height = targetHeight;
      }
      sample.getContext("2d").drawImage(preview, 0, 0, targetWidth, targetHeight);
      const pressShot = pressDetectEnabled && handSlot.isPress();
      createImageBitmap(sample).then((bitmap) => {
        handHandlers.set(deviceId, applyFinger);
        worker.postMessage({
          type: "detect",
          id: deviceId,
          bitmap: bitmap,
          timestamp: performance.now()
        }, [bitmap]);
      }).catch(() => {
        if (pressShot) {
          pressBusy = false;
          pumpPress();
        } else {
          aimBusy = false;
          pumpAim();
        }
      });
      return true;
    }
  };
  handSlots.push(handSlot);

  function paint(source) {
    if (!running) return;
    if (!drawCorrectedFrame(source, preview, state)) return;
    gotFrame = true;
    handSlot.frameGen += 1;
    if (preview.width !== laidWidth || preview.height !== laidHeight) {
      laidWidth = preview.width;
      laidHeight = preview.height;
      placeOverlay(true);
    }
    if (pressDetectEnabled && pressCameraId === deviceId) pumpPress();
    else pumpAim();
  }

  overlay.addEventListener("pointerdown", (event) => {
    const current = pointerRatio(event);
    if (pressDetectEnabled && pressCameraId === deviceId) {
      if (platePoints.length >= 4) return;
      platePoints.push(current);
      savePlate(deviceId, platePoints);
      placeOverlay(true);
      updateReadout();
      return;
    }
    const clickRegions = (!pressDetectEnabled && pressCameraId === deviceId && platePoints.length === 4)
      ? columnsFromPoints(platePoints)
      : regions;
    const clickReady = (!pressDetectEnabled && pressCameraId === deviceId)
      ? platePoints.length === 4 && Boolean(clickRegions)
      : points.length === 4 && Boolean(regions);
    if (!clickReady) {
      if (pressCameraId === deviceId) {
        if (platePoints.length >= 4) return;
        platePoints.push(current);
        savePlate(deviceId, platePoints);
      } else if (points.length < 4) {
        points.push(current);
        savePoints(deviceId, points);
        rebuildMapper();
      }
      placeOverlay(true);
      updateReadout();
      return;
    }
    const column = columnInRegions(clickRegions, current.x, current.y);
    if (!column) return;
    activeColumn = column;
    reportAim(column);
    if (!pressDetectEnabled) emitTestInput(column);
    placeOverlay();
    updateReadout();
  });
  overlay.addEventListener("pointermove", (event) => {
    const moveRegions = (!pressDetectEnabled && pressCameraId === deviceId && platePoints.length === 4)
      ? columnsFromPoints(platePoints)
      : regions;
    const moveReady = (!pressDetectEnabled && pressCameraId === deviceId)
      ? platePoints.length === 4 && Boolean(moveRegions)
      : !(pressCameraId === deviceId) && points.length === 4 && Boolean(regions);
    if (!moveReady) return;
    const current = pointerRatio(event);
    activeColumn = columnInRegions(moveRegions, current.x, current.y);
    reportAim(activeColumn);
    placeOverlay();
    updateReadout();
  });
  overlay.addEventListener("pointerleave", () => {
    activeColumn = 0;
    placeOverlay();
    updateReadout();
  });

  async function readTrack() {
    const processor = new MediaStreamTrackProcessor({ track: track });
    reader = processor.readable.getReader();
    while (running) {
      const result = await reader.read();
      if (result.done) break;
      try {
        paint(result.value);
      } finally {
        result.value.close();
      }
    }
  }

  function readVideo() {
    const video = document.createElement("video");
    video.className = "live";
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    view.append(video);
    video.play().catch(() => {});
    const loop = () => {
      if (!running) return;
      paint(video);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  function commit() {
    saveOrientation(deviceId, state);
    updateReadout();
    flipXButton.setAttribute("aria-pressed", String(state.flipX));
    flipYButton.setAttribute("aria-pressed", String(state.flipY));
  }

  const turnLeft = document.createElement("button");
  const turnRight = document.createElement("button");
  const flipXButton = document.createElement("button");
  const flipYButton = document.createElement("button");
  const resetButton = document.createElement("button");
  const clearButton = document.createElement("button");
  const primaryButton = document.createElement("button");
  const pressButton = document.createElement("button");
  const disableButton = document.createElement("button");
  turnLeft.type = "button";
  turnRight.type = "button";
  flipXButton.type = "button";
  flipYButton.type = "button";
  resetButton.type = "button";
  clearButton.type = "button";
  primaryButton.type = "button";
  pressButton.type = "button";
  disableButton.type = "button";
  turnLeft.textContent = "왼쪽 90도";
  turnRight.textContent = "오른쪽 90도";
  flipXButton.textContent = "좌우 반전";
  flipYButton.textContent = "상하 반전";
  resetButton.textContent = "초기화";
  clearButton.textContent = pressCameraId === deviceId ? "눌림판 지우기" : "점 지우기";
  primaryButton.textContent = "기준 캠";
  pressButton.textContent = "눌림 감지";
  disableButton.textContent = "사용 안 함";
  flipXButton.setAttribute("aria-pressed", String(state.flipX));
  flipYButton.setAttribute("aria-pressed", String(state.flipY));
  primaryButton.setAttribute("aria-pressed", String(primaryCameraId === deviceId));
  pressButton.setAttribute("aria-pressed", String(pressCameraId === deviceId));
  turnLeft.addEventListener("click", () => {
    state.quarter = (state.quarter + 3) % 4;
    commit();
  });
  turnRight.addEventListener("click", () => {
    state.quarter = (state.quarter + 1) % 4;
    commit();
  });
  flipXButton.addEventListener("click", () => {
    state.flipX = !state.flipX;
    commit();
  });
  flipYButton.addEventListener("click", () => {
    state.flipY = !state.flipY;
    commit();
  });
  resetButton.addEventListener("click", () => {
    state.quarter = 0;
    state.flipX = false;
    state.flipY = false;
    commit();
  });
  clearButton.addEventListener("click", () => {
    if (pressCameraId === deviceId) {
      platePoints = [];
      pressPrev = null;
      pressDown = false;
      savePlate(deviceId, platePoints);
    } else {
      points = [];
      activeColumn = 0;
      savePoints(deviceId, points);
      rebuildMapper();
    }
    placeOverlay(true);
    updateReadout();
  });
  primaryButton.addEventListener("click", () => {
    selectPrimaryCamera(deviceId);
  });
  pressButton.addEventListener("click", () => {
    selectPressCamera(deviceId);
  });
  disableButton.addEventListener("click", () => {
    setCameraDisabled(deviceId, true);
    main();
  });
  controls.append(turnLeft, turnRight, flipXButton, flipYButton, resetButton, clearButton, primaryButton, pressButton, disableButton);
  primaryWatchers.push(() => {
    primaryButton.setAttribute("aria-pressed", String(primaryCameraId === deviceId));
    updateReadout();
  });
  pressWatchers.push(() => {
    pressButton.setAttribute("aria-pressed", String(pressCameraId === deviceId));
    clearButton.textContent = pressCameraId === deviceId ? "눌림판 지우기" : "점 지우기";
    activeColumn = 0;
    placeOverlay(true);
    updateReadout();
  });
  if (!inStore) {
    new ResizeObserver(() => placeOverlay(true)).observe(view);
  }
  const onCalChange = () => {
    if (pressCameraId === deviceId) placeOverlay(true);
  };
  calWatchers.push(onCalChange);
  aimWatchers.push(updateReadout);
  rebuildMapper();

  registerStop(() => {
    running = false;
    if (reader) reader.cancel().catch(() => {});
    handHandlers.delete(deviceId);
    const calIndex = calWatchers.indexOf(onCalChange);
    if (calIndex >= 0) calWatchers.splice(calIndex, 1);
    const slotIndex = handSlots.indexOf(handSlot);
    if (slotIndex >= 0) handSlots.splice(slotIndex, 1);
    const viewIndex = cameraViews.indexOf(viewEntry);
    if (viewIndex >= 0) cameraViews.splice(viewIndex, 1);
  });

  if (typeof MediaStreamTrackProcessor === "function") {
    readTrack().catch((error) => {
      readout.textContent = "프레임 읽기 실패: " + (error.name || error.message);
      if (!gotFrame) readVideo();
    });
  } else {
    readVideo();
  }

  window.setTimeout(() => {
    if (!running || gotFrame) return;
    readout.textContent = "프레임이 오지 않습니다.";
    if (!view.querySelector("video")) readVideo();
  }, 2000);
}

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 640x480@30 keeps multiple USB 2.0 cameras within Windows root-hub bandwidth while exceeding MediaPipe's 320px input.
async function openCameraStream(deviceId) {
  const attempts = [
    { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } },
    { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 360 } },
    { deviceId: { exact: deviceId } }
  ];
  let lastError = null;
  for (let index = 0; index < attempts.length; index += 1) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, video: attempts[index] });
    } catch (error) {
      lastError = error;
      if (error && (error.name === "NotAllowedError" || error.name === "SecurityError")) throw error;
      await waitMs(180);
    }
  }
  throw lastError;
}

let stopAll = () => {};

async function main() {
  stopAll();
  const stops = [];
  stopAll = () => {
    stops.forEach((stop) => stop());
  };

  const status = $("status");
  const grid = $("grid");
  const inStore = Boolean(grid && grid.closest && grid.closest(".cam-store"));
  const oldRetry = $("retry");
  if (oldRetry) oldRetry.remove();
  const oldBuiltinToggle = $("toggle-builtin");
  if (oldBuiltinToggle) oldBuiltinToggle.remove();
  grid.replaceChildren();
  pressWatchers.length = 0;
  primaryWatchers.length = 0;
  aimWatchers.length = 0;
  calWatchers.length = 0;
  pressDetectWatchers.length = 0;

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    status.textContent = "이 브라우저는 카메라 접근을 지원하지 않습니다.";
    return;
  }

  try {
    let devices = await navigator.mediaDevices.enumerateDevices();
    const hasLabels = devices.some((device) => device.kind === "videoinput" && device.label);
    if (!hasLabels) {
      const probe = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 640 }, height: { ideal: 480 } }
      });
      probe.getTracks().forEach((item) => item.stop());
      // Windows MediaFoundation releases UVC camera handles asynchronously after track.stop().
      await waitMs(220);
      devices = await navigator.mediaDevices.enumerateDevices();
    }

    const allVideo = devices.filter((device) => device.kind === "videoinput");
    const includeBuiltin = localStorage.getItem(includeBuiltinKey) === "1";
    const candidates = includeBuiltin
      ? allVideo
      : allVideo.filter((device) => !builtin.test(device.label || ""));
    const disabledSet = new Set(loadDisabledCameras());
    const activeCameras = candidates.filter((device) => !disabledSet.has(device.deviceId));

    if (!inStore && allVideo.length > candidates.length) {
      const toggle = document.createElement("button");
      toggle.id = "toggle-builtin";
      toggle.type = "button";
      toggle.textContent = "내장 카메라도 표시 (" + (allVideo.length - candidates.length) + "대 숨김)";
      toggle.addEventListener("click", () => {
        localStorage.setItem(includeBuiltinKey, "1");
        main();
      });
      status.after(toggle);
    } else if (!inStore && includeBuiltin && allVideo.some((device) => builtin.test(device.label || ""))) {
      const toggle = document.createElement("button");
      toggle.id = "toggle-builtin";
      toggle.type = "button";
      toggle.textContent = "내장 카메라 숨기기";
      toggle.addEventListener("click", () => {
        localStorage.removeItem(includeBuiltinKey);
        main();
      });
      status.after(toggle);
    }

    if (candidates.length === 0) {
      status.textContent = allVideo.length
        ? "외장 카메라가 없습니다. (내장 카메라 " + allVideo.length + "대 감지됨)"
        : "연결된 카메라가 없습니다.";
      if (typeof window.onCameraList === "function") window.onCameraList();
      return;
    }

    const disabledCount = candidates.length - activeCameras.length;
    status.textContent = "활성 카메라 " + activeCameras.length + "대" + (disabledCount ? " (꺼짐 " + disabledCount + "대)" : "");

    for (let index = 0; index < candidates.length; index += 1) {
      const camera = candidates[index];
      const name = camera.label || "카메라 " + (index + 1);
      if (disabledSet.has(camera.deviceId)) {
        if (!inStore) {
          const figure = document.createElement("figure");
          const caption = document.createElement("figcaption");
          const controls = document.createElement("div");
          const enableButton = document.createElement("button");
          figure.className = "disabled";
          caption.textContent = name + " (사용 안 함 — USB 대역폭 절약 중)";
          controls.className = "controls";
          enableButton.type = "button";
          enableButton.textContent = "다시 사용";
          enableButton.addEventListener("click", () => {
            setCameraDisabled(camera.deviceId, false);
            main();
          });
          controls.append(enableButton);
          figure.append(caption, controls);
          grid.append(figure);
        }
        continue;
      }

      const figure = document.createElement("figure");
      const caption = document.createElement("figcaption");
      caption.textContent = name;
      figure.append(caption);
      grid.append(figure);

      try {
        const stream = await openCameraStream(camera.deviceId);
        stops.push(() => stream.getTracks().forEach((item) => item.stop()));
        attachOrientation(figure, stream, camera.deviceId, (stop) => stops.push(stop));
      } catch (error) {
        caption.textContent = name + " 열기 실패: " + (error.name || error.message);
      }
    }
    if (typeof window.onCameraList === "function") window.onCameraList();
  } catch (error) {
    status.textContent = "카메라 접근 실패: " + (error.name || error.message) + ". 브라우저에서 카메라 허용이 필요합니다.";
    const retry = document.createElement("button");
    retry.id = "retry";
    retry.type = "button";
    retry.textContent = "다시 시도";
    retry.addEventListener("click", () => {
      status.textContent = "장치를 찾는 중";
      main();
    });
    status.after(retry);
  }
}

function startEngine() {
  pressWorker.postMessage({ type: "init", mode: "VIDEO" });
  aimWorker.postMessage({ type: "init", mode: "IMAGE" });
  main();
}
