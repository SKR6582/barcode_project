self.exports = {};
importScripts("/mediapipe/vision_bundle.js");

const vision = self.exports;
let landmarker = null;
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

async function createLandmarker() {
  const fileset = await vision.FilesetResolver.forVisionTasks(wasmBase);
  try {
    return await vision.HandLandmarker.createFromOptions(fileset, options("GPU"));
  } catch (error) {
    return await vision.HandLandmarker.createFromOptions(fileset, options("CPU"));
  }
}

function stamp(value) {
  let ts = Number(value);
  if (!Number.isFinite(ts)) ts = lastTs + 1;
  if (ts <= lastTs) ts = lastTs + 1;
  lastTs = ts;
  return ts;
}

self.onmessage = async (event) => {
  const data = event.data;
  if (data.type === "init") {
    mode = data.mode === "VIDEO" ? "VIDEO" : "IMAGE";
    try {
      landmarker = await createLandmarker();
      self.postMessage({ type: "ready", mode: mode });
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
    const result = mode === "VIDEO"
      ? landmarker.detectForVideo(data.bitmap, stamp(data.timestamp))
      : landmarker.detect(data.bitmap);
    const landmarks = result.landmarks && result.landmarks[0] ? result.landmarks[0] : null;
    self.postMessage({ type: "landmarks", id: data.id, landmarks: landmarks });
  } catch (error) {
    self.postMessage({ type: "landmarks", id: data.id, landmarks: null });
  } finally {
    data.bitmap.close();
  }
};
