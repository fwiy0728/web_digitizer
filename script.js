/*
  Web版デジタイザ script.js

  保存データ構造（localStorage）:
  localStorage[STORAGE_PREFIX + fileName] = JSON.stringify({
    fileName: string,
    fileType: "video" | "image",
    width: number,
    height: number,
    fps: number | null,
    totalFrames: number | null,
    points: [{ id: string, name: string, order: number }],
    coordinates: {
      [frameKey: string]: {
        [pointId: string]: { x: number, y: number }
      }
    },
    updatedAt: ISODateString
  })

  注意:
  - 読み込んだ動画・写真ファイルそのものは保存しません。
  - 保存済み座標を復元しても、画像を再表示するには同じ元ファイルを再度読み込む必要があります。
  - 動画の厳密なフレーム抽出にはFFmpeg.wasmを使います。
*/

const STORAGE_PREFIX = "web-digitizer:v1:";
const MAX_POINTS = 50;
const MIN_POINTS = 1;

const els = {
  fileInput: document.getElementById("fileInput"),
  dropZone: document.getElementById("dropZone"),
  status: document.getElementById("status"),
  playBtn: document.getElementById("playBtn"),
  pauseBtn: document.getElementById("pauseBtn"),
  prevFrameBtn: document.getElementById("prevFrameBtn"),
  nextFrameBtn: document.getElementById("nextFrameBtn"),
  frameInput: document.getElementById("frameInput"),
  goFrameBtn: document.getElementById("goFrameBtn"),
  canvas: document.getElementById("mainCanvas"),
  canvasWrap: document.getElementById("canvasWrap"),
  zoomOutBtn: document.getElementById("zoomOutBtn"),
  zoomResetBtn: document.getElementById("zoomResetBtn"),
  zoomInBtn: document.getElementById("zoomInBtn"),
  zoomText: document.getElementById("zoomText"),
  hiddenVideo: document.getElementById("hiddenVideo"),
  fileInfoBody: document.getElementById("fileInfoBody"),
  addPointBtn: document.getElementById("addPointBtn"),
  pointList: document.getElementById("pointList"),
  lastClickText: document.getElementById("lastClickText"),
  coordTable: document.getElementById("coordTable"),
  copySplitTsvBtn: document.getElementById("copySplitTsvBtn"),
  saveDataBtn: document.getElementById("saveDataBtn"),
  deleteAllSavedBtn: document.getElementById("deleteAllSavedBtn"),
  savedTable: document.getElementById("savedTable"),
  downloadRawBtn: document.getElementById("downloadRawBtn"),
  downloadMarkedBtn: document.getElementById("downloadMarkedBtn"),
  downloadZipBtn: document.getElementById("downloadZipBtn")
};

const ctx = els.canvas.getContext("2d");

let ffmpeg = null;
let ffmpegReady = false;
let originalFile = null;
let originalObjectUrl = null;
let fileState = null;
let currentFrame = 0;
let selectedPointId = null;
let currentImageBitmap = null;
let isPlayingByVideoElement = false;
let initialDisplayScale = 1;
let displayScale = 1;
let zoomInitialized = false;
const ZOOM_STEP = 1.25;
const MIN_DISPLAY_SCALE = 0.05;
const MAX_DISPLAY_SCALE = 20;

function defaultState() {
  const firstPoint = { id: crypto.randomUUID(), name: "Point1", order: 0 };
  selectedPointId = firstPoint.id;
  return {
    fileName: "",
    fileType: null,
    width: 0,
    height: 0,
    fps: null,
    totalFrames: null,
    points: [firstPoint],
    coordinates: {},
    updatedAt: null
  };
}

function setStatus(message) {
  els.status.textContent = message;
}

function formatError(err) {
  if (!err) return "Unknown error: err is empty";

  if (err instanceof Error) {
    return `${err.name}: ${err.message}\n${err.stack || ""}`;
  }

  if (typeof err === "string") {
    return err;
  }

  try {
    return JSON.stringify(err, Object.getOwnPropertyNames(err), 2);
  } catch (_) {
    return String(err);
  }
}

function reportError(context, err) {
  const message = formatError(err);
  console.error(context, err);
  console.error(message);
  setStatus(`${context}: ${message}`);
  alert(`${context}\n\n${message}`);
}

function frameKey() {
  return fileState?.fileType === "image" ? "image" : String(currentFrame);
}

function safeFileBaseName(name) {
  return name.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_\-一-龠ぁ-んァ-ヶー]/g, "_");
}

async function initFFmpeg() {
  if (ffmpegReady) return;

  if (!window.FFmpegWASM) {
    throw new Error("FFmpeg.wasmの読み込みに失敗しました。index.htmlのscriptタグを確認してください。");
  }

  const { FFmpeg } = window.FFmpegWASM;

  ffmpeg = new FFmpeg();

  ffmpeg.on("log", ({ message }) => {
    console.debug("[ffmpeg]", message);
  });

  ffmpeg.on("progress", ({ progress, time }) => {
    console.debug("[ffmpeg progress]", progress, time);
  });

  setStatus("FFmpeg.wasmを読み込み中です...");

  const ffmpegBase = new URL("./vendor/ffmpeg/", window.location.href).href;
  console.log("FFmpeg asset base:", ffmpegBase);

  await ffmpeg.load({
    // classWorkerURL: `${ffmpegBase}814.ffmpeg.js`,
    coreURL: `${ffmpegBase}ffmpeg-core.js`,
    wasmURL: `${ffmpegBase}ffmpeg-core.wasm`,
    workerURL: `${ffmpegBase}ffmpeg-core.worker.js`
  });

  ffmpegReady = true;
  setStatus("FFmpeg.wasmの読み込みが完了しました。");
}

async function writeFileToFFmpeg(file) {
  await ffmpeg.writeFile("input", await fileToUint8Array(file));
}

function parseFpsFromText(text) {
  const matches = [...text.matchAll(/(\d+(?:\.\d+)?)\s*fps/g)];
  if (matches.length > 0) return Number(matches[0][1]);

  const tbr = [...text.matchAll(/(\d+(?:\.\d+)?)\s*tbr/g)];
  if (tbr.length > 0) return Number(tbr[0][1]);
  return null;
}

function parseResolutionFromText(text) {
  const match = text.match(/Video:.*?(\d{2,5})x(\d{2,5})/s);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

async function getVideoMetadata(file) {
  await initFFmpeg();
  await writeFileToFFmpeg(file);

  const logs = [];
  const logHandler = ({ message }) => logs.push(message);
  ffmpeg.on("log", logHandler);
  try {
    // FFmpegは入力情報をstderr/logに出します。終了コードはエラー扱いでもメタデータは取得できます。
    await ffmpeg.exec(["-i", "input"]);
  } catch (_) {
    // メタデータ取得では通常ここに入ります。
  } finally {
    ffmpeg.off?.("log", logHandler);
  }

  const text = logs.join("\n");
  const fpsFromLog = parseFpsFromText(text);
  const resolutionFromLog = parseResolutionFromText(text);

  const videoMeta = await getVideoElementMetadata(file);
  const fps = fpsFromLog || 30;
  const totalFrames = videoMeta.duration ? Math.max(1, Math.round(videoMeta.duration * fps)) : null;

  return {
    fps,
    totalFrames,
    width: resolutionFromLog?.width || videoMeta.width,
    height: resolutionFromLog?.height || videoMeta.height,
    duration: videoMeta.duration
  };
}

function getVideoElementMetadata(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.onloadedmetadata = () => {
      resolve({
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration
      });
      URL.revokeObjectURL(url);
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("動画メタデータを読み込めませんでした。"));
    };
    video.src = url;
  });
}

async function fileToUint8Array(file) {
  return new Uint8Array(await file.arrayBuffer());
}
async function loadFile(file) {
  resetZoomState();
  originalFile = file;
  if (originalObjectUrl) URL.revokeObjectURL(originalObjectUrl);
  originalObjectUrl = URL.createObjectURL(file);
  fileState = defaultState();
  fileState.fileName = file.name;
  currentFrame = 0;
  els.frameInput.value = "0";

  if (file.type.startsWith("image/")) {
    await loadImageFile(file);
  } else if (file.type.startsWith("video/")) {
    await loadVideoFile(file);
  } else {
    alert("対応していないファイル形式です。動画または写真を選択してください。");
    return;
  }

  renderAll();
}

async function loadImageFile(file) {
  setStatus("写真を読み込み中です...");
  fileState.fileType = "image";
  const bitmap = await createImageBitmap(file);
  fileState.width = bitmap.width;
  fileState.height = bitmap.height;
  fileState.fps = null;
  fileState.totalFrames = null;
  await drawBitmap(bitmap);
  setControlsForMode();
  setStatus("写真モードで読み込みました。Canvasをクリックして座標を記録できます。");
}

async function loadVideoFile(file) {
  setStatus("動画を読み込み中です。初回はFFmpeg.wasmの読み込みに時間がかかることがあります。");
  fileState.fileType = "video";
  const meta = await getVideoMetadata(file);
  fileState.width = meta.width;
  fileState.height = meta.height;
  fileState.fps = meta.fps;
  fileState.totalFrames = meta.totalFrames;

  els.hiddenVideo.src = originalObjectUrl;
  els.hiddenVideo.currentTime = 0;
  await extractAndDrawFrame(0);
  setControlsForMode();
  setStatus("動画を読み込みました。フレーム番号を指定して厳密に抽出できます。");
}

function setControlsForMode() {
  const isVideo = fileState?.fileType === "video";
  els.playBtn.disabled = !isVideo;
  els.pauseBtn.disabled = !isVideo;
  els.prevFrameBtn.disabled = !isVideo;
  els.nextFrameBtn.disabled = !isVideo;
  els.frameInput.disabled = !isVideo;
  els.goFrameBtn.disabled = !isVideo;
}

async function extractAndDrawFrame(frameNumber) {
  if (!originalFile || fileState.fileType !== "video") return;
  await initFFmpeg();

  const maxFrame = fileState.totalFrames ? fileState.totalFrames - 1 : Number.MAX_SAFE_INTEGER;
  currentFrame = Math.max(0, Math.min(Number(frameNumber) || 0, maxFrame));
  els.frameInput.value = String(currentFrame);

  setStatus(`フレーム ${currentFrame} を抽出中です...`);

  try { await ffmpeg.deleteFile("frame.png"); } catch (_) {}

  // select=eq(n\,N)でフレーム番号Nに一致する画像を1枚だけ抽出します。
  await ffmpeg.exec([
    "-threads", "1",
    "-i", "input",
    "-vf", `select=eq(n\\,${currentFrame})`,
    "-frames:v", "1",
    "-y",
    "frame.png"
  ]);
  const data = await ffmpeg.readFile("frame.png");
  const blob = new Blob([data.buffer], { type: "image/png" });
  const bitmap = await createImageBitmap(blob);
  await drawBitmap(bitmap);
  setStatus(`フレーム ${currentFrame} を表示しています。`);
  renderAll();
}

async function drawBitmap(bitmap) {
  currentImageBitmap = bitmap;
  const nextWidth = fileState.width || bitmap.width;
  const nextHeight = fileState.height || bitmap.height;
  const sizeChanged = els.canvas.width !== nextWidth || els.canvas.height !== nextHeight;
  els.canvas.width = nextWidth;
  els.canvas.height = nextHeight;
  if (!zoomInitialized || sizeChanged) {
    applyInitialFitScale();
  } else {
    applyCanvasDisplayScale();
  }
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.drawImage(bitmap, 0, 0, els.canvas.width, els.canvas.height);
}

function redrawCurrentImageWithPreviewMarkers() {
  if (!currentImageBitmap || !fileState) return;
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.drawImage(currentImageBitmap, 0, 0, els.canvas.width, els.canvas.height);
  drawMarkersOnContext(ctx, frameKey());
}
function resetZoomState() {
  initialDisplayScale = 1;
  displayScale = 1;
  zoomInitialized = false;
  applyCanvasDisplayScale();
}

function applyInitialFitScale() {
  if (!fileState?.width || !fileState?.height) return;
  const wrapWidth = Math.max(1, els.canvasWrap.clientWidth - 16);
  const wrapHeight = Math.max(1, els.canvasWrap.clientHeight - 16);
  initialDisplayScale = Math.min(wrapWidth / fileState.width, wrapHeight / fileState.height);
  initialDisplayScale = clamp(initialDisplayScale, MIN_DISPLAY_SCALE, MAX_DISPLAY_SCALE);
  displayScale = initialDisplayScale;
  zoomInitialized = true;
  applyCanvasDisplayScale();
}

function applyCanvasDisplayScale() {
  if (!els.canvas) return;
  const width = fileState?.width || els.canvas.width || 0;
  const height = fileState?.height || els.canvas.height || 0;
  if (width > 0 && height > 0) {
    els.canvas.style.width = `${Math.round(width * displayScale)}px`;
    els.canvas.style.height = `${Math.round(height * displayScale)}px`;
  } else {
    els.canvas.style.width = "";
    els.canvas.style.height = "";
  }
  updateZoomControls();
}

function updateZoomControls() {
  const hasImage = Boolean(fileState?.fileType && fileState.width && fileState.height);
  els.zoomOutBtn.disabled = !hasImage;
  els.zoomResetBtn.disabled = !hasImage;
  els.zoomInBtn.disabled = !hasImage;
  els.zoomText.textContent = hasImage ? `表示倍率: ${Math.round(displayScale * 100)}%` : "表示倍率: -";
}

function zoomBy(factor) {
  if (!fileState?.width || !fileState?.height) return;
  const oldScale = displayScale;
  displayScale = clamp(displayScale * factor, MIN_DISPLAY_SCALE, MAX_DISPLAY_SCALE);
  preserveViewportCenterAfterZoom(oldScale, displayScale);
  applyCanvasDisplayScale();
}

function resetZoom() {
  if (!fileState?.width || !fileState?.height) return;
  const oldScale = displayScale;
  displayScale = initialDisplayScale;
  preserveViewportCenterAfterZoom(oldScale, displayScale);
  applyCanvasDisplayScale();
}

function preserveViewportCenterAfterZoom(oldScale, newScale) {
  const wrap = els.canvasWrap;
  if (!wrap || oldScale <= 0) return;
  const centerX = (wrap.scrollLeft + wrap.clientWidth / 2) / oldScale;
  const centerY = (wrap.scrollTop + wrap.clientHeight / 2) / oldScale;
  requestAnimationFrame(() => {
    wrap.scrollLeft = centerX * newScale - wrap.clientWidth / 2;
    wrap.scrollTop = centerY * newScale - wrap.clientHeight / 2;
  });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}


function drawMarkersOnContext(targetCtx, fKey) {
  const frameCoords = fileState.coordinates[fKey] || {};
  for (const point of fileState.points) {
    const coord = frameCoords[point.id];
    if (!coord) continue;
    const r = Math.max(6, Math.round(Math.min(fileState.width, fileState.height) * 0.008));
    targetCtx.save();
    targetCtx.strokeStyle = "red";
    targetCtx.fillStyle = "red";
    targetCtx.lineWidth = Math.max(2, Math.round(r / 3));
    targetCtx.beginPath();
    targetCtx.arc(coord.x, coord.y, r, 0, Math.PI * 2);
    targetCtx.stroke();
    targetCtx.beginPath();
    targetCtx.moveTo(coord.x - r * 1.6, coord.y);
    targetCtx.lineTo(coord.x + r * 1.6, coord.y);
    targetCtx.moveTo(coord.x, coord.y - r * 1.6);
    targetCtx.lineTo(coord.x, coord.y + r * 1.6);
    targetCtx.stroke();
    targetCtx.font = `${Math.max(14, r * 2)}px sans-serif`;
    targetCtx.fillText(point.name, coord.x + r + 4, coord.y - r - 4);
    targetCtx.restore();
  }
}

function addPoint() {
  if (fileState.points.length >= MAX_POINTS) {
    alert("計測点は最大50個までです。");
    return;
  }
  const nextNum = fileState.points.length + 1;
  const point = { id: crypto.randomUUID(), name: `Point${nextNum}`, order: fileState.points.length };
  fileState.points.push(point);
  selectedPointId = point.id;
  renderAll();
}

function deletePoint(pointId) {
  if (fileState.points.length <= MIN_POINTS) {
    alert("計測点は最低1個必要です。");
    return;
  }
  const point = fileState.points.find(p => p.id === pointId);
  if (!confirm(`計測点「${point?.name || ""}」を削除します。既存の座標データも削除されます。よろしいですか？`)) return;

  fileState.points = fileState.points.filter(p => p.id !== pointId).map((p, i) => ({ ...p, order: i }));
  for (const fKey of Object.keys(fileState.coordinates)) {
    delete fileState.coordinates[fKey][pointId];
  }
  selectedPointId = fileState.points[0].id;
  renderAll();
}

function updatePointName(pointId, name) {
  const point = fileState.points.find(p => p.id === pointId);
  if (!point) return;
  point.name = name.trim() || `Point${point.order + 1}`;
  renderAll();
}

function handleCanvasClick(event) {
  if (!fileState || !selectedPointId || !fileState.width || !fileState.height) return;
  const rect = els.canvas.getBoundingClientRect();
  const x = Math.round(clamp((event.clientX - rect.left) * fileState.width / rect.width, 0, fileState.width - 1));
  const y = Math.round(clamp((event.clientY - rect.top) * fileState.height / rect.height, 0, fileState.height - 1));
  const fKey = frameKey();

  if (!fileState.coordinates[fKey]) fileState.coordinates[fKey] = {};
  fileState.coordinates[fKey][selectedPointId] = { x, y };
  els.lastClickText.textContent = `クリック座標: ${fKey} / ${getPointName(selectedPointId)} = ${x}, ${y}`;
  redrawCurrentImageWithPreviewMarkers();
  renderCoordTable();
}

function getPointName(pointId) {
  return fileState.points.find(p => p.id === pointId)?.name || pointId;
}

function sortedFrameKeys() {
  const keys = Object.keys(fileState?.coordinates || {});
  if (fileState?.fileType === "image") return keys.includes("image") ? ["image"] : ["image"];
  return keys.sort((a, b) => Number(a) - Number(b));
}

function renderAll() {
  renderFileInfo();
  renderPointList();
  renderCoordTable();
  renderSavedTable();
  updateZoomControls();
  redrawCurrentImageWithPreviewMarkers();
}

function renderFileInfo() {
  const rows = [];
  if (!fileState || !fileState.fileType) {
    rows.push(["状態", "ファイル未選択"]);
  } else {
    rows.push(["ファイル名", fileState.fileName]);
    rows.push(["ファイル種別", fileState.fileType === "video" ? "動画" : "写真"]);
    rows.push(["解像度", `${fileState.width} × ${fileState.height}`]);
    if (fileState.fileType === "video") {
      rows.push(["FPS", fileState.fps ?? "-"]);
      rows.push(["総フレーム数", fileState.totalFrames ?? "-"]);
      rows.push(["現在フレーム番号", currentFrame]);
    } else {
      rows.push(["モード", "写真モード（フレーム番号: image）"]);
    }
  }
  els.fileInfoBody.innerHTML = rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(String(v))}</td></tr>`).join("");
}

function renderPointList() {
  if (!fileState) return;
  els.pointList.innerHTML = fileState.points.map(point => `
    <div class="pointItem ${point.id === selectedPointId ? "active" : ""}">
      <input type="radio" name="selectedPoint" value="${point.id}" ${point.id === selectedPointId ? "checked" : ""} aria-label="選択中の計測点" />
      <input type="text" value="${escapeHtml(point.name)}" data-point-name="${point.id}" />
      <button data-delete-point="${point.id}" ${fileState.points.length <= MIN_POINTS ? "disabled" : ""}>削除</button>
    </div>
  `).join("");

  els.pointList.querySelectorAll("input[name='selectedPoint']").forEach(radio => {
    radio.addEventListener("change", e => {
      selectedPointId = e.target.value;
      renderPointList();
    });
  });
  els.pointList.querySelectorAll("input[data-point-name]").forEach(input => {
    input.addEventListener("change", e => updatePointName(e.target.dataset.pointName, e.target.value));
  });
  els.pointList.querySelectorAll("button[data-delete-point]").forEach(btn => {
    btn.addEventListener("click", e => deletePoint(e.target.dataset.deletePoint));
  });
}

function renderCoordTable() {
  if (!fileState) return;
  const frames = sortedFrameKeys();
  const header = `<thead><tr><th>フレーム番号</th>${fileState.points.map(p => `<th>${escapeHtml(p.name)}</th>`).join("")}</tr></thead>`;
  const bodyRows = frames.map(fKey => {
    const frameCoords = fileState.coordinates[fKey] || {};
    const cells = fileState.points.map(p => {
      const c = frameCoords[p.id];
      return `<td>${c ? `${c.x}, ${c.y}` : "-"}</td>`;
    }).join("");
    return `<tr><th>${escapeHtml(fKey)}</th>${cells}</tr>`;
  }).join("");
  els.coordTable.innerHTML = header + `<tbody>${bodyRows}</tbody>`;
}

function makeTsv(splitXY = false) {
  if (!fileState) return "";
  const frames = sortedFrameKeys();
  const header = ["frame"];
  for (const p of fileState.points) {
    if (splitXY) {
      header.push(`${p.name}_x`, `${p.name}_y`);
    } else {
      header.push(p.name);
    }
  }
  const lines = [header.join("\t")];
  for (const fKey of frames) {
    const frameCoords = fileState.coordinates[fKey] || {};
    const row = [fKey];
    for (const p of fileState.points) {
      const c = frameCoords[p.id];
      if (splitXY) {
        row.push(c ? c.x : "", c ? c.y : "");
      } else {
        row.push(c ? `${c.x}, ${c.y}` : "");
      }
    }
    lines.push(row.join("\t"));
  }
  return lines.join("\n");
}

async function copyTsv(splitXY = false) {
  const text = makeTsv(splitXY);
  await navigator.clipboard.writeText(text);
  setStatus(splitXY ? "X/Y分割形式のTSVをコピーしました。" : "TSVをコピーしました。");
}

function saveCurrentData() {
  if (!fileState?.fileName) {
    alert("保存するデータがありません。");
    return;
  }
  const key = STORAGE_PREFIX + fileState.fileName;
  if (localStorage.getItem(key) && !confirm("同じファイル名の保存データがあります。上書きしますか？")) return;
  fileState.updatedAt = new Date().toISOString();
  localStorage.setItem(key, JSON.stringify(fileState));
  renderSavedTable();
  setStatus("Web Storageに保存しました。");
}

function getSavedItems() {
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key.startsWith(STORAGE_PREFIX)) continue;
    try { items.push({ key, data: JSON.parse(localStorage.getItem(key)) }); } catch (_) {}
  }
  return items.sort((a, b) => String(b.data.updatedAt).localeCompare(String(a.data.updatedAt)));
}

function countDigitizedFrames(data) {
  return Object.values(data.coordinates || {}).filter(frame => Object.keys(frame).length > 0).length;
}

function renderSavedTable() {
  const items = getSavedItems();
  const header = `<thead><tr><th>ファイル名</th><th>種別</th><th>フレーム数</th><th>計測点数</th><th>更新日時</th><th>操作</th></tr></thead>`;
  const body = items.map(({ key, data }) => `
    <tr>
      <td>${escapeHtml(data.fileName)}</td>
      <td>${data.fileType === "video" ? "動画" : "写真"}</td>
      <td>${countDigitizedFrames(data)}</td>
      <td>${data.points?.length || 0}</td>
      <td>${data.updatedAt ? new Date(data.updatedAt).toLocaleString() : "-"}</td>
      <td class="splitControls">
        <button data-load-saved="${escapeHtml(key)}">読込</button>
        <button class="danger" data-delete-saved="${escapeHtml(key)}">削除</button>
      </td>
    </tr>
  `).join("");
  els.savedTable.innerHTML = header + `<tbody>${body || `<tr><td colspan="6">保存データはありません。</td></tr>`}</tbody>`;

  els.savedTable.querySelectorAll("button[data-load-saved]").forEach(btn => {
    btn.addEventListener("click", e => loadSavedData(e.target.dataset.loadSaved));
  });
  els.savedTable.querySelectorAll("button[data-delete-saved]").forEach(btn => {
    btn.addEventListener("click", e => deleteSavedData(e.target.dataset.deleteSaved));
  });
}

function loadSavedData(key) {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  const data = JSON.parse(raw);
  const sameFileLoaded = originalFile?.name === data.fileName;
  fileState = data;
  selectedPointId = fileState.points[0]?.id || null;
  currentFrame = fileState.fileType === "video" ? Number(sortedFrameKeys()[0] || 0) : 0;
  els.frameInput.value = String(currentFrame);
  setControlsForMode();
  renderAll();

  if (!sameFileLoaded) {
    setStatus("保存済み座標を復元しました。画像表示には同じ元ファイルを再度読み込んでください。");
    ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
    resetZoomState();
  } else {
    if (fileState.fileType === "video") extractAndDrawFrame(currentFrame);
    setStatus("保存済み座標を復元しました。");
  }
}

function deleteSavedData(key) {
  if (!confirm("この保存データを削除しますか？")) return;
  localStorage.removeItem(key);
  renderSavedTable();
}

function deleteAllSavedData() {
  if (!confirm("保存済みデジタイズデータをすべて削除しますか？")) return;
  for (const { key } of getSavedItems()) localStorage.removeItem(key);
  renderSavedTable();
}

function getCanvasBlob(canvas, type = "image/png", quality = 0.95) {
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

async function downloadCurrentRawImage() {
  if (!currentImageBitmap) {
    alert("ダウンロードできる画像がありません。元ファイルを読み込んでください。");
    return;
  }
  const blob = await getCanvasBlob(canvasWithoutMarkers(), "image/png");
  downloadBlob(blob, `${safeFileBaseName(fileState.fileName)}_${frameKey()}_raw.png`);
}

async function downloadCurrentMarkedImage() {
  if (!currentImageBitmap) {
    alert("ダウンロードできる画像がありません。元ファイルを読み込んでください。");
    return;
  }
  const marked = canvasWithMarkers(frameKey());
  const blob = await getCanvasBlob(marked, "image/png");
  downloadBlob(blob, `${safeFileBaseName(fileState.fileName)}_${frameKey()}_marked.png`);
}

function canvasWithoutMarkers() {
  const c = document.createElement("canvas");
  c.width = fileState.width;
  c.height = fileState.height;
  c.getContext("2d").drawImage(currentImageBitmap, 0, 0, c.width, c.height);
  return c;
}

function canvasWithMarkers(fKey) {
  const c = canvasWithoutMarkers();
  drawMarkersOnContext(c.getContext("2d"), fKey);
  return c;
}

async function getMarkedCanvasForFrame(fKey) {
  if (fileState.fileType === "image") return canvasWithMarkers("image");
  await extractAndDrawFrame(Number(fKey));
  return canvasWithMarkers(fKey);
}

async function downloadMarkedZip() {
  if (!fileState || !originalFile) {
    alert("元ファイルと座標データが必要です。");
    return;
  }
  const frames = Object.keys(fileState.coordinates).filter(k => Object.keys(fileState.coordinates[k]).length > 0);
  if (frames.length === 0) {
    alert("座標が記録されたフレームがありません。");
    return;
  }
  const zip = new JSZip();
  setStatus("ZIPを作成中です...");
  for (const fKey of frames.sort((a, b) => Number(a) - Number(b))) {
    const marked = await getMarkedCanvasForFrame(fKey);
    const blob = await getCanvasBlob(marked, "image/png");
    zip.file(`${safeFileBaseName(fileState.fileName)}_${fKey}_marked.png`, blob);
  }
  const zipBlob = await zip.generateAsync({ type: "blob" });
  downloadBlob(zipBlob, `${safeFileBaseName(fileState.fileName)}_marked_frames.zip`);
  setStatus("ZIPをダウンロードしました。");
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function playVideo() {
  if (fileState?.fileType !== "video") return;
  isPlayingByVideoElement = true;
  els.hiddenVideo.currentTime = currentFrame / fileState.fps;
  await els.hiddenVideo.play();
  requestAnimationFrame(drawVideoPlaybackLoop);
}

function pauseVideo() {
  isPlayingByVideoElement = false;
  els.hiddenVideo.pause();
  currentFrame = Math.round(els.hiddenVideo.currentTime * fileState.fps);
  extractAndDrawFrame(currentFrame);
}

function drawVideoPlaybackLoop() {
  if (!isPlayingByVideoElement || els.hiddenVideo.paused) return;
  currentFrame = Math.round(els.hiddenVideo.currentTime * fileState.fps);
  els.frameInput.value = String(currentFrame);
  ctx.drawImage(els.hiddenVideo, 0, 0, els.canvas.width, els.canvas.height);
  drawMarkersOnContext(ctx, String(currentFrame));
  renderFileInfo();
  renderCoordTable();
  requestAnimationFrame(drawVideoPlaybackLoop);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

function bindEvents() {
  els.fileInput.addEventListener("change", e => {
    const file = e.target.files?.[0];
    if (file) loadFile(file).catch(err => reportError("ファイル読み込みに失敗しました", err));
  });

  els.dropZone.addEventListener("dragover", e => {
    e.preventDefault();
    els.dropZone.classList.add("dragover");
  });
  els.dropZone.addEventListener("dragleave", () => els.dropZone.classList.remove("dragover"));
  els.dropZone.addEventListener("drop", e => {
    e.preventDefault();
    els.dropZone.classList.remove("dragover");
    const file = e.dataTransfer.files?.[0];
    if (file) loadFile(file).catch(err => reportError("ファイル読み込みに失敗しました", err));
  });

  els.canvas.addEventListener("click", handleCanvasClick);
  els.addPointBtn.addEventListener("click", addPoint);
  els.zoomOutBtn.addEventListener("click", () => zoomBy(1 / ZOOM_STEP));
  els.zoomResetBtn.addEventListener("click", resetZoom);
  els.zoomInBtn.addEventListener("click", () => zoomBy(ZOOM_STEP));
  els.copySplitTsvBtn.addEventListener("click", () => copyTsv(true));
  els.saveDataBtn.addEventListener("click", saveCurrentData);
  els.deleteAllSavedBtn.addEventListener("click", deleteAllSavedData);
  els.downloadRawBtn.addEventListener("click", downloadCurrentRawImage);
  els.downloadMarkedBtn.addEventListener("click", downloadCurrentMarkedImage);
  els.downloadZipBtn.addEventListener("click", () => downloadMarkedZip().catch(err => alert(err.message)));

  els.playBtn.addEventListener("click", playVideo);
  els.pauseBtn.addEventListener("click", pauseVideo);
  els.prevFrameBtn.addEventListener("click", () => extractAndDrawFrame(currentFrame - 1));
  els.nextFrameBtn.addEventListener("click", () => extractAndDrawFrame(currentFrame + 1));
  els.goFrameBtn.addEventListener("click", () => extractAndDrawFrame(Number(els.frameInput.value)));
  els.frameInput.addEventListener("keydown", e => {
    if (e.key === "Enter") extractAndDrawFrame(Number(els.frameInput.value));
  });
}

window.addEventListener("resize", () => {
  if (!fileState?.fileType) return;
  // 初期表示倍率だけ再計算し、現在の拡大・縮小状態は維持します。
  const previousInitialScale = initialDisplayScale || 1;
  const zoomRatioFromInitial = displayScale / previousInitialScale;
  const wrapWidth = Math.max(1, els.canvasWrap.clientWidth - 16);
  const wrapHeight = Math.max(1, els.canvasWrap.clientHeight - 16);
  initialDisplayScale = clamp(Math.min(wrapWidth / fileState.width, wrapHeight / fileState.height), MIN_DISPLAY_SCALE, MAX_DISPLAY_SCALE);
  displayScale = clamp(initialDisplayScale * zoomRatioFromInitial, MIN_DISPLAY_SCALE, MAX_DISPLAY_SCALE);
  applyCanvasDisplayScale();
});

bindEvents();
fileState = defaultState();
renderAll();
