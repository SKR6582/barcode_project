self.exports = {};
importScripts("/mediapipe/vision_bundle.js");

const vision = self.exports;
let fileset = null;
let landmarker = null;
let activeDelegate = "";
let mode = "IMAGE";
let lastTs = 0;
const wasmBase = new URL("/mediapipe/wasm", self.location.href).href;
const modelPath = new URL("/mediapipe/hand_landmarker.task", self.location.href).href;

function options(delegate) {
  return {
    baseOptions: {
      modelAssetPath: modelPath,
      delegate: delegate
    },
    runningMode: mode,
    numHands: 1
  };
}

async function createLandmarker(preferCpu) {
  if (!fileset) {
    fileset = await vision.FilesetResolver.forVisionTasks(wasmBase);
  }
  if (!preferCpu) {
    try {
      const gpu = await vision.HandLandmarker.createFromOptions(fileset, options("GPU"));
      activeDelegate = "GPU";
      return gpu;
    } catch (error) {}
  }
  const cpu = await vision.HandLandmarker.createFromOptions(fileset, options("CPU"));
  activeDelegate = "CPU";
  return cpu;
}

function stamp(value) {
  let ts = Number(value);
  if (!Number.isFinite(ts)) ts = lastTs + 1;
  if (ts <= lastTs) ts = lastTs + 1;
  lastTs = ts;
  return ts;
}

function runDetect(bitmap, timestamp) {
  return mode === "VIDEO"
    ? landmarker.detectForVideo(bitmap, stamp(timestamp))
    : landmarker.detect(bitmap);
}

self.onmessage = async (event) => {
  const data = event.data;
  if (data.type === "init") {
    mode = data.mode === "VIDEO" ? "VIDEO" : "IMAGE";
    try {
      landmarker = await createLandmarker(false);
      self.postMessage({ type: "ready", mode: mode, delegate: activeDelegate });
    } catch (error) {
      self.postMessage({ type: "error", message: String(error && error.message || error) });
    }
    return;
  }
  if (data.type !== "detect" || !landmarker) {
    if (data.bitmap) data.bitmap.close();
    if (data.type === "detect") self.postMessage({ type: "landmarks", id: data.id, landmarks: null });
    return;
  }
  try {
    let result;
    try {
      result = runDetect(data.bitmap, data.timestamp);
    } catch (gpuError) {
      // Fall back to CPU WASM if Intel integrated GPU WebGL2 fails at runtime.
      if (activeDelegate === "GPU") {
        try { landmarker.close(); } catch (e) {}
        landmarker = await createLandmarker(true);
        self.postMessage({ type: "ready", mode: mode, delegate: activeDelegate });
        result = runDetect(data.bitmap, data.timestamp);
      } else {
        throw gpuError;
      }
    }
    const landmarks = result.landmarks && result.landmarks[0] ? result.landmarks[0] : null;
    self.postMessage({ type: "landmarks", id: data.id, landmarks: landmarks });
  } catch (error) {
    self.postMessage({ type: "landmarks", id: data.id, landmarks: null });
  } finally {
    data.bitmap.close();
  }
};
