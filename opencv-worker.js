const mappers = new Map();

function transformPoint(matrix, x, y) {
  const source = cv.matFromArray(1, 1, cv.CV_32FC2, [x, y]);
  const dest = new cv.Mat();
  cv.perspectiveTransform(source, dest, matrix);
  const point = { x: dest.data32F[0], y: dest.data32F[1] };
  source.delete();
  dest.delete();
  return point;
}

function columnFrom(matrix, x, y) {
  const point = transformPoint(matrix, x, y);
  if (point.x < -0.001 || point.y < -0.001 || point.x > 1.001 || point.y > 1.001) return 0;
  const index = Math.min(3, Math.max(0, Math.floor(point.x * 4 + 1e-4)));
  return index + 1;
}

function buildMapper(id, points) {
  const previous = mappers.get(id);
  if (previous) {
    previous.forward.delete();
    previous.backward.delete();
    mappers.delete(id);
  }
  const flat = [];
  points.forEach((point) => {
    flat.push(point.x, point.y);
  });
  const source = cv.matFromArray(4, 1, cv.CV_32FC2, flat);
  const dest = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 1, 0, 1, 1, 0, 1]);
  const forward = cv.getPerspectiveTransform(source, dest);
  const backward = cv.getPerspectiveTransform(dest, source);
  source.delete();
  dest.delete();
  const columns = [];
  for (let index = 0; index < 4; index += 1) {
    const start = index / 4;
    const end = (index + 1) / 4;
    columns.push({
      corners: [
        transformPoint(backward, start, 0),
        transformPoint(backward, end, 0),
        transformPoint(backward, end, 1),
        transformPoint(backward, start, 1)
      ],
      label: transformPoint(backward, (start + end) / 2, 0.5)
    });
  }
  mappers.set(id, { forward: forward, backward: backward });
  return columns;
}

self.onmessage = (event) => {
  const data = event.data;
  if (!cv.Mat) return;
  try {
    if (data.type === "build") {
      const columns = buildMapper(data.id, data.points);
      self.postMessage({ type: "built", request: data.request, columns: columns });
      return;
    }
    if (data.type === "column") {
      const mapper = mappers.get(data.id);
      const column = mapper ? columnFrom(mapper.forward, data.x, data.y) : 0;
      self.postMessage({ type: "column", request: data.request, column: column });
    }
  } catch (error) {
    self.postMessage({ type: "error", request: data.request, message: String(error && error.message || error) });
  }
};

function markReady() {
  self.postMessage({ type: "ready" });
}

importScripts("opencv.js");
if (cv.Mat) markReady();
else cv.onRuntimeInitialized = markReady;
