import {
  EYE_DOT_LANDMARKS,
  FatigueEngine,
  calculateAverageEAR,
  runBlinkDetectionSelfTest,
  runEarSelfTest,
} from "./fatigue.js";
import { AlertManager } from "./alerts.js";
import { ReportManager, formatDuration } from "./report.js";

const SUPPORTED_BROWSER_MESSAGE =
  "Use a current version of Chrome, Edge, Firefox, or Safari with webcam permission enabled.";
const FACE_MISSING_MS = 5_000;
const FRAME_HISTORY_MS = 1_000;
const PROFILES_KEY = "fatigue.profiles";
const ACTIVE_PROFILE_KEY = "fatigue.activeProfile";
const SETTINGS_KEY = "fatigue.settings";
const VALID_SENSITIVITIES = new Set(["low", "medium", "high"]);
const VALID_JOB_TYPES = new Set(["Driver", "Student", "Office", "Night Shift"]);

const JOB_CONFIG = {
  Driver: { yellow: 32, red: 58, boost: 6 },
  Student: { yellow: 42, red: 72, boost: 0 },
  Office: { yellow: 40, red: 70, boost: 0 },
  "Night Shift": { yellow: 35, red: 62, boost: 4 },
};

const SENSITIVITY_THRESHOLDS = {
  low: 0.22,
  medium: 0.25,
  high: 0.28,
};

const dom = {
  body: document.body,
  video: document.getElementById("inputVideo"),
  canvas: document.getElementById("outputCanvas"),
  cameraState: document.getElementById("cameraState"),
  cameraMessage: document.getElementById("cameraMessage"),
  cameraMessageText: document.getElementById("cameraMessageText"),
  retryCameraButton: document.getElementById("retryCameraButton"),
  faceWarning: document.getElementById("faceWarning"),
  fpsReadout: document.getElementById("fpsReadout"),
  earSelfTest: document.getElementById("earSelfTest"),
  calibrationState: document.getElementById("calibrationState"),
  fatigueScore: document.getElementById("fatigueScore"),
  scoreUnit: document.getElementById("scoreUnit"),
  scoreRing: document.getElementById("scoreRing"),
  statusBadge: document.getElementById("statusBadge"),
  statusText: document.getElementById("statusText"),
  statusDetail: document.getElementById("statusDetail"),
  blinkRate: document.getElementById("blinkRate"),
  sessionDuration: document.getElementById("sessionDuration"),
  averageEar: document.getElementById("averageEar"),
  blinkCount: document.getElementById("blinkCount"),
  perclosValue: document.getElementById("perclosValue"),
  perclosBar: document.getElementById("perclosBar"),
  peakScore: document.getElementById("peakScore"),
  chart: document.getElementById("fatigueChart"),
  environmentScore: document.getElementById("environmentScore"),
  environmentBar: document.getElementById("environmentBar"),
  environmentDetail: document.getElementById("environmentDetail"),
  profileChip: document.getElementById("profileChip"),
  profileAvatar: document.getElementById("profileAvatar"),
  profileName: document.getElementById("profileName"),
  focusModeButton: document.getElementById("focusModeButton"),
  focusOrb: document.getElementById("focusOrb"),
  focusOrbValue: document.getElementById("focusOrbValue"),
  settingsToggle: document.getElementById("settingsToggle"),
  closeSettings: document.getElementById("closeSettings"),
  settingsSidebar: document.getElementById("settingsSidebar"),
  profileSelect: document.getElementById("profileSelect"),
  profileNameInput: document.getElementById("profileNameInput"),
  workHoursInput: document.getElementById("workHoursInput"),
  jobTypeSelect: document.getElementById("jobTypeSelect"),
  profileSensitivity: document.getElementById("profileSensitivity"),
  saveProfileButton: document.getElementById("saveProfileButton"),
  newProfileButton: document.getElementById("newProfileButton"),
  earThreshold: document.getElementById("earThreshold"),
  earThresholdValue: document.getElementById("earThresholdValue"),
  recalibrateButton: document.getElementById("recalibrateButton"),
  alertVolume: document.getElementById("alertVolume"),
  alertVolumeValue: document.getElementById("alertVolumeValue"),
  showLandmarks: document.getElementById("showLandmarks"),
  enableNotifications: document.getElementById("enableNotifications"),
  enableVoiceAlerts: document.getElementById("enableVoiceAlerts"),
  soundType: document.getElementById("soundType"),
  voiceLanguage: document.getElementById("voiceLanguage"),
  scoreDisplayMode: document.getElementById("scoreDisplayMode"),
  themeSelect: document.getElementById("themeSelect"),
  alertFrequency: document.getElementById("alertFrequency"),
  dangerModal: document.getElementById("dangerModal"),
  ackDanger: document.getElementById("ackDanger"),
  endSessionButton: document.getElementById("endSessionButton"),
  reportModal: document.getElementById("reportModal"),
  reportContent: document.getElementById("reportContent"),
  downloadTxt: document.getElementById("downloadTxt"),
  downloadPdf: document.getElementById("downloadPdf"),
  downloadImage: document.getElementById("downloadImage"),
  closeReport: document.getElementById("closeReport"),
};

const ctx = dom.canvas.getContext("2d");
let profiles = loadProfiles();
let activeProfileId = safeStorageGet(ACTIVE_PROFILE_KEY) ?? profiles[0].id;
let activeProfile = profiles.find((profile) => profile.id === activeProfileId) ?? profiles[0];
let appSettings = loadSettings();

const engine = new FatigueEngine({ threshold: activeProfile.threshold });
const alerts = new AlertManager({
  volume: appSettings.alertVolume,
  soundType: appSettings.soundType,
  voiceEnabled: appSettings.voiceAlerts,
  language: appSettings.voiceLanguage,
  frequency: appSettings.alertFrequency,
  onRedAlert: showDangerModal,
});
const reportManager = new ReportManager({
  modal: dom.reportModal,
  content: dom.reportContent,
  txtButton: dom.downloadTxt,
  pdfButton: dom.downloadPdf,
  imageButton: dom.downloadImage,
  closeButton: dom.closeReport,
});

let faceMesh = null;
let processingFrame = false;
let latestLandmarks = null;
let latestMetrics = engine.lastMetrics;
let lastFaceDetectedAt = 0;
let cameraStartedAt = 0;
let fatigueChart = null;
let lastChartUpdate = 0;
let lastEnvironmentCheck = 0;
let processedFrameTimes = [];
let stream = null;
let animationFrameId = null;
let timerId = null;
let faceMeshSendStartedAt = 0;
let lastFaceMeshResultAt = 0;
let lastFaceMeshRecoveryAt = 0;
let consecutiveFaceMeshErrors = 0;
let latestEnvironment = {
  score: 100,
  lightLevel: "normal",
  brightnessLevel: "normal",
  detail: "Lighting looks usable.",
};

// Boots the app after the DOM and CDN globals are available.
async function init() {
  const selfTest = runEarSelfTest();
  const blinkSelfTest = runBlinkDetectionSelfTest();
  updateSelfTestStatus(selfTest, blinkSelfTest);

  if (!selfTest.passed || !blinkSelfTest.passed) {
    showCameraError(
      "Blink detection self-test failed. The detector stopped before using live camera data."
    );
    return;
  }

  if (!hasCameraSupport()) {
    showCameraError(`WebRTC getUserMedia is not supported. ${SUPPORTED_BROWSER_MESSAGE}`);
    return;
  }

  if (typeof window.FaceMesh !== "function") {
    showCameraError(`MediaPipe FaceMesh could not load. ${SUPPORTED_BROWSER_MESSAGE}`);
    return;
  }

  bindControls();
  setFocusMode(false);
  renderProfiles();
  applySettingsToUi();
  applyProfile(activeProfile, { resetCalibration: false });
  setupChart();
  setupFaceMesh();
  await startCamera();
  startLoops();
}

// Configures MediaPipe FaceMesh for a single face and 468-landmark output.
function setupFaceMesh() {
  faceMesh = new window.FaceMesh({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`,
  });

  faceMesh.setOptions({
    maxNumFaces: 1,
    refineLandmarks: true,
    minDetectionConfidence: 0.6,
    minTrackingConfidence: 0.6,
  });

  faceMesh.onResults(handleFaceMeshResults);
}

// Requests webcam access on page load and connects the stream to the hidden video element.
async function startCamera() {
  try {
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      stream = null;
    }

    dom.cameraState.textContent = "Requesting camera...";
    stream = await getBestEffortCameraStream();

    if ("srcObject" in dom.video) {
      dom.video.srcObject = stream;
    } else {
      dom.video.src = URL.createObjectURL(stream);
    }
    await dom.video.play();
    cameraStartedAt = performance.now();
    resizeCanvas();
    dom.cameraMessage.hidden = true;
    dom.cameraState.textContent = "Camera active";
  } catch (error) {
    showCameraError(getCameraErrorMessage(error));
  }
}

// Wires settings, profile, modal, notification, focus mode, and session controls.
function bindControls() {
  dom.settingsToggle.addEventListener("click", () => dom.settingsSidebar.classList.add("open"));
  dom.closeSettings.addEventListener("click", () => dom.settingsSidebar.classList.remove("open"));
  dom.retryCameraButton.addEventListener("click", async () => {
    await startCamera();
  });

  dom.profileSelect.addEventListener("change", () => {
    const profile = profiles.find((item) => item.id === dom.profileSelect.value);
    if (profile) applyProfile(profile, { resetCalibration: true });
  });

  dom.saveProfileButton.addEventListener("click", saveActiveProfileFromForm);
  dom.newProfileButton.addEventListener("click", createNewProfile);

  dom.earThreshold.addEventListener("input", () => {
    const threshold = Number(dom.earThreshold.value);
    engine.setThreshold(threshold);
    activeProfile.threshold = threshold;
    dom.earThresholdValue.textContent = threshold.toFixed(2);
    persistProfiles();
  });

  dom.recalibrateButton.addEventListener("click", () => {
    engine.resetCalibration();
    latestMetrics = engine.lastMetrics;
    dom.calibrationState.textContent = "Calibration restarted";
    dom.cameraState.textContent = "Calibrating 0%";
  });

  dom.alertVolume.addEventListener("input", () => {
    appSettings.alertVolume = Number(dom.alertVolume.value);
    alerts.setVolume(appSettings.alertVolume);
    dom.alertVolumeValue.textContent = `${Math.round(appSettings.alertVolume * 100)}%`;
    persistSettings();
  });

  dom.soundType.addEventListener("change", () => {
    appSettings.soundType = dom.soundType.value;
    alerts.setSoundType(appSettings.soundType);
    persistSettings();
  });

  dom.enableVoiceAlerts.addEventListener("change", () => {
    appSettings.voiceAlerts = dom.enableVoiceAlerts.checked;
    alerts.setVoiceEnabled(appSettings.voiceAlerts);
    persistSettings();
  });

  dom.voiceLanguage.addEventListener("change", () => {
    appSettings.voiceLanguage = dom.voiceLanguage.value;
    alerts.setLanguage(appSettings.voiceLanguage);
    persistSettings();
  });

  dom.scoreDisplayMode.addEventListener("change", () => {
    appSettings.scoreDisplayMode = dom.scoreDisplayMode.value;
    persistSettings();
    updateDashboard(latestMetrics);
  });

  dom.themeSelect.addEventListener("change", () => {
    appSettings.theme = dom.themeSelect.value;
    applyTheme();
    persistSettings();
  });

  dom.alertFrequency.addEventListener("change", () => {
    appSettings.alertFrequency = dom.alertFrequency.value;
    alerts.setFrequency(appSettings.alertFrequency);
    applyRiskConfig();
    persistSettings();
  });

  dom.enableNotifications.addEventListener("change", async () => {
    const enabled = await alerts.setNotificationsEnabled(dom.enableNotifications.checked);
    appSettings.notifications = enabled;
    dom.enableNotifications.checked = enabled;
    persistSettings();
  });

  dom.focusModeButton.addEventListener("click", () => setFocusMode(true));
  dom.focusOrb.addEventListener("click", () => setFocusMode(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      setFocusMode(false);
    }
  });

  dom.ackDanger.addEventListener("click", () => {
    dom.dangerModal.hidden = true;
  });

  dom.dangerModal.addEventListener("click", (event) => {
    if (event.target === dom.dangerModal) dom.dangerModal.hidden = true;
  });

  dom.endSessionButton.addEventListener("click", () => {
    reportManager.show(engine.getSummary(performance.now()), {
      profile: activeProfile,
      environment: latestEnvironment,
    });
  });

  window.addEventListener("resize", resizeCanvas);
  document.addEventListener("pointerdown", () => alerts.unlockAudio(), { once: true });
}

// Keeps drawing smooth while MediaPipe processes frames asynchronously.
function startLoops() {
  const frameLoop = () => {
    try {
      drawCameraFrame();
      requestFaceMeshFrame();
      updateFaceWarning();
      maybeAnalyzeEnvironment();
      monitorFaceMeshHealth();
    } catch (error) {
      console.error("Frame loop error", error);
      dom.cameraState.textContent = "Tracking retrying...";
    }
    animationFrameId = requestAnimationFrame(frameLoop);
  };

  frameLoop();
  timerId = window.setInterval(() => {
    applyRiskConfig();
    engine.recordZone(latestMetrics.level, performance.now());
    dom.sessionDuration.textContent = formatDuration(performance.now() - engine.startTime);
  }, 1000);
}

// Sends the latest video frame into MediaPipe without piling up in-flight work.
function requestFaceMeshFrame() {
  const now = performance.now();

  if (processingFrame && now - faceMeshSendStartedAt > 1_500) {
    processingFrame = false;
  }

  if (!faceMesh || processingFrame || dom.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return;
  }

  processingFrame = true;
  faceMeshSendStartedAt = now;
  withTimeout(Promise.resolve(faceMesh.send({ image: dom.video })), 1_200, "FaceMesh timeout")
    .catch((error) => {
      console.error("FaceMesh frame failed", error);
      consecutiveFaceMeshErrors += 1;
      dom.cameraState.textContent = "Tracking retrying...";
      maybeRecoverFaceMesh();
    })
    .finally(() => {
      processingFrame = false;
    });
}

// Handles MediaPipe landmarks, computes EAR, and updates fatigue metrics.
function handleFaceMeshResults(results) {
  const now = performance.now();
  const face = results.multiFaceLandmarks?.[0];

  lastFaceMeshResultAt = now;
  consecutiveFaceMeshErrors = 0;
  trackProcessingFps(now);

  if (!face) {
    latestLandmarks = null;
    return;
  }

  latestLandmarks = face;
  lastFaceDetectedAt = now;

  const width = dom.canvas.width || dom.video.videoWidth || 1;
  const height = dom.canvas.height || dom.video.videoHeight || 1;
  const ear = calculateAverageEAR(face, width, height);

  latestMetrics = engine.update({
    ear: ear.average,
    leftEAR: ear.left,
    rightEAR: ear.right,
    timestamp: now,
  });

  updateDashboard(latestMetrics);
  updateChart(latestMetrics);
  alerts.update(latestMetrics.level, latestMetrics.score, latestMetrics);
}

// Draws the mirrored webcam and optional eye landmark dots onto the visible canvas.
function drawCameraFrame() {
  if (!dom.canvas.width || !dom.canvas.height) resizeCanvas();

  if (dom.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    ctx.save();
    ctx.scale(-1, 1);
    ctx.drawImage(dom.video, -dom.canvas.width, 0, dom.canvas.width, dom.canvas.height);
    ctx.restore();
  } else {
    ctx.fillStyle = "#05070a";
    ctx.fillRect(0, 0, dom.canvas.width || 1280, dom.canvas.height || 720);
  }

  if (dom.showLandmarks.checked && latestLandmarks) {
    drawEyeLandmarks(latestLandmarks);
  }
}

// Draws only the requested left and right eye landmark dots.
function drawEyeLandmarks(landmarks) {
  drawLandmarkGroup(EYE_DOT_LANDMARKS.left, landmarks, "#22c55e");
  drawLandmarkGroup(EYE_DOT_LANDMARKS.right, landmarks, "#f59e0b");
}

function drawLandmarkGroup(indices, landmarks, color) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = "rgba(13, 17, 23, 0.85)";
  ctx.lineWidth = 2;

  indices.forEach((index) => {
    const point = landmarks[index];
    if (!point) return;

    const x = dom.canvas.width - point.x * dom.canvas.width;
    const y = point.y * dom.canvas.height;

    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });

  ctx.restore();
}

// Updates dashboard numbers, status text, score display mode, and focus orb.
function updateDashboard(metrics) {
  const roundedScore = Math.round(metrics.score);
  const levelCopy = getLevelCopy(metrics.level);

  dom.body.classList.toggle("level-green", metrics.level === "green");
  dom.body.classList.toggle("level-yellow", metrics.level === "yellow");
  dom.body.classList.toggle("level-red", metrics.level === "red");
  dom.fatigueScore.textContent = getScoreDisplay(roundedScore, metrics.level);
  dom.scoreUnit.hidden = appSettings.scoreDisplayMode !== "percentage";
  dom.scoreRing.style.setProperty("--score", metrics.score.toFixed(1));
  dom.statusBadge.textContent = levelCopy.label;
  dom.statusText.textContent = levelCopy.label;
  dom.statusDetail.textContent = levelCopy.detail;
  dom.blinkRate.textContent = metrics.blinkRate.toFixed(1);
  dom.sessionDuration.textContent = formatDuration(metrics.duration);
  dom.averageEar.textContent = metrics.averageEar.toFixed(3);
  dom.blinkCount.textContent = String(metrics.blinkCount);
  dom.perclosValue.textContent = `${metrics.perclos.toFixed(1)}%`;
  dom.perclosBar.style.width = `${Math.min(100, metrics.perclos)}%`;
  dom.peakScore.textContent = `Peak ${Math.round(metrics.peakScore)}`;
  dom.focusOrbValue.textContent = getScoreDisplay(roundedScore, metrics.level, true);

  if (metrics.calibrated) {
    const fallback = metrics.calibrationFallback ? "fallback" : "learned";
    dom.calibrationState.textContent = `Threshold ${metrics.threshold.toFixed(
      3
    )} (${fallback}), open EAR ${metrics.openEarBaseline.toFixed(3)}`;
  } else {
    dom.calibrationState.textContent = `Calibrating eyes ${Math.round(
      metrics.calibrationProgress * 100
    )}%`;
  }
}

// Creates and styles the Chart.js line graph.
function setupChart() {
  fatigueChart = new window.Chart(dom.chart, {
    type: "line",
    data: {
      labels: [],
      datasets: [
        {
          label: "Fatigue score",
          data: [],
          borderColor: "#22c55e",
          backgroundColor: "rgba(34, 197, 94, 0.12)",
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.28,
          fill: true,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      scales: {
        x: {
          ticks: { color: "#8b949e", maxTicksLimit: 6 },
          grid: { color: "rgba(148, 163, 184, 0.12)" },
        },
        y: {
          min: 0,
          max: 100,
          ticks: { color: "#8b949e" },
          grid: { color: "rgba(148, 163, 184, 0.12)" },
        },
      },
      plugins: {
        legend: { display: false },
      },
    },
  });
}

// Samples the fatigue score once per second for a 5-minute graph window.
function updateChart(metrics) {
  if (!fatigueChart || metrics.timestamp - lastChartUpdate < 1000) return;

  lastChartUpdate = metrics.timestamp;
  const labels = fatigueChart.data.labels;
  const data = fatigueChart.data.datasets[0].data;

  labels.push(formatDuration(metrics.timestamp - engine.startTime));
  data.push(metrics.score);

  while (data.length > 300) {
    data.shift();
    labels.shift();
  }

  fatigueChart.data.datasets[0].borderColor = getZoneColor(metrics.level);
  fatigueChart.data.datasets[0].backgroundColor = getZoneFill(metrics.level);
  fatigueChart.update("none");
}

// Uses canvas pixels from the webcam to estimate room lighting and glare.
function maybeAnalyzeEnvironment() {
  try {
    const now = performance.now();
    if (
      now - lastEnvironmentCheck < 1500 ||
      dom.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return;
    }

    lastEnvironmentCheck = now;
    const sample = sampleCanvasLight();
    const afterTen = new Date().getHours() >= 22;
    let score = 100;
    const notes = [];
    let lightLevel = "normal";
    let brightnessLevel = "normal";

    if (sample.averageLuma < 45) {
      score -= 35;
      lightLevel = "dark";
      notes.push("Room looks dark; add soft light.");
    } else if (sample.averageLuma < 75) {
      score -= 16;
      lightLevel = "dim";
      notes.push("Lighting is a little low.");
    }

    if (sample.brightRatio > 0.32 || sample.averageLuma > 185) {
      score -= 22;
      brightnessLevel = "high";
      notes.push("Bright glare detected; lower screen brightness.");
    }

    if (afterTen) {
      score -= 10;
      notes.push("After 10 PM, alerts are more sensitive.");
    }

    latestEnvironment = {
      score: clamp(score, 0, 100),
      lightLevel,
      brightnessLevel,
      averageLuma: sample.averageLuma,
      brightRatio: sample.brightRatio,
      detail: notes.length ? notes.join(" ") : "Lighting looks usable.",
    };

    dom.environmentScore.textContent = `${Math.round(latestEnvironment.score)} / 100`;
    dom.environmentBar.style.width = `${latestEnvironment.score}%`;
    dom.environmentDetail.textContent = latestEnvironment.detail;
    applyRiskConfig();
  } catch (error) {
    console.error("Environment analysis failed", error);
  }
}

function sampleCanvasLight() {
  const width = 96;
  const height = 54;
  const scratch = document.createElement("canvas");
  const scratchCtx = scratch.getContext("2d", { willReadFrequently: true });
  scratch.width = width;
  scratch.height = height;
  scratchCtx.drawImage(dom.canvas, 0, 0, width, height);

  const { data } = scratchCtx.getImageData(0, 0, width, height);
  let lumaSum = 0;
  let brightPixels = 0;

  for (let index = 0; index < data.length; index += 4) {
    const luma = data[index] * 0.2126 + data[index + 1] * 0.7152 + data[index + 2] * 0.0722;
    lumaSum += luma;
    if (luma > 220) brightPixels += 1;
  }

  const pixels = data.length / 4;
  return {
    averageLuma: lumaSum / pixels,
    brightRatio: brightPixels / pixels,
  };
}

// Shows a warning if no face has been detected for at least five seconds.
function updateFaceWarning() {
  if (!cameraStartedAt) return;

  const now = performance.now();
  const missingFor = lastFaceDetectedAt ? now - lastFaceDetectedAt : now - cameraStartedAt;
  const missing = missingFor >= FACE_MISSING_MS;

  dom.faceWarning.hidden = !missing;
  if (missing) {
    dom.cameraState.textContent = "Face not detected";
  } else if (!latestMetrics.calibrated) {
    dom.cameraState.textContent = `Calibrating ${Math.round(
      latestMetrics.calibrationProgress * 100
    )}%`;
  } else {
    dom.cameraState.textContent = "Camera active";
  }
}

function loadProfiles() {
  const stored = safeRead(PROFILES_KEY, null);
  if (Array.isArray(stored) && stored.length) {
    const normalized = stored.map(normalizeProfile).filter(Boolean);
    if (normalized.length) {
      return normalized;
    }
  }

  const initial = [
    {
      id: makeId(),
      name: "User",
      workHours: "09:00-17:00",
      sensitivity: "medium",
      threshold: 0.25,
      jobType: "Office",
    },
  ];
  safeWrite(PROFILES_KEY, initial);
  return initial;
}

function loadSettings() {
  return {
    alertVolume: 0.7,
    soundType: "alarm",
    voiceAlerts: true,
    voiceLanguage: "en",
    scoreDisplayMode: "percentage",
    theme: "dark",
    alertFrequency: "balanced",
    notifications: false,
    ...safeRead(SETTINGS_KEY, {}),
  };
}

function safeRead(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn("Could not write localStorage", error);
  }
}

function persistProfiles() {
  safeWrite(PROFILES_KEY, profiles);
  try {
    localStorage.setItem(ACTIVE_PROFILE_KEY, activeProfile.id);
  } catch {
    // localStorage can be blocked in private contexts; the active profile still works in memory.
  }
}

function normalizeProfile(input) {
  if (!input || typeof input !== "object") return null;

  const rawThreshold = Number(input.threshold);
  const threshold =
    Number.isFinite(rawThreshold) && rawThreshold >= 0.2 && rawThreshold <= 0.3
      ? rawThreshold
      : 0.25;
  const sensitivity = VALID_SENSITIVITIES.has(input.sensitivity) ? input.sensitivity : "medium";
  const jobType = VALID_JOB_TYPES.has(input.jobType) ? input.jobType : "Office";
  const name = String(input.name ?? "User").trim() || "User";
  const workHours = String(input.workHours ?? "09:00-17:00").trim() || "09:00-17:00";

  return {
    id: String(input.id ?? makeId()),
    name,
    workHours,
    sensitivity,
    threshold,
    jobType,
  };
}

function persistSettings() {
  safeWrite(SETTINGS_KEY, appSettings);
}

function renderProfiles() {
  dom.profileSelect.innerHTML = "";
  profiles.forEach((profile) => {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = `${profile.name} (${profile.jobType})`;
    dom.profileSelect.appendChild(option);
  });
}

function applyProfile(profile, { resetCalibration } = { resetCalibration: true }) {
  const normalized = normalizeProfile(profile);
  if (!normalized) return;

  activeProfile = normalized;
  const index = profiles.findIndex((item) => item.id === normalized.id);
  if (index >= 0) {
    profiles[index] = normalized;
  } else {
    profiles.push(normalized);
  }

  activeProfileId = normalized.id;
  dom.profileSelect.value = normalized.id;
  dom.profileNameInput.value = normalized.name;
  dom.workHoursInput.value = normalized.workHours;
  dom.jobTypeSelect.value = normalized.jobType;
  dom.profileSensitivity.value = normalized.sensitivity;
  dom.profileAvatar.textContent = getInitials(normalized.name);
  dom.profileName.textContent = normalized.name;
  dom.earThreshold.value = normalized.threshold.toFixed(2);
  dom.earThresholdValue.textContent = normalized.threshold.toFixed(2);
  engine.setThreshold(normalized.threshold);
  applyRiskConfig();
  persistProfiles();

  if (resetCalibration) engine.resetCalibration();
}

function saveActiveProfileFromForm() {
  activeProfile.name = dom.profileNameInput.value.trim() || "User";
  activeProfile.workHours = dom.workHoursInput.value.trim() || "09:00-17:00";
  activeProfile.jobType = dom.jobTypeSelect.value;
  activeProfile.sensitivity = dom.profileSensitivity.value;
  // Keep EAR threshold controlled by the slider so blink behavior stays stable.
  activeProfile.threshold = Number(dom.earThreshold.value);
  renderProfiles();
  applyProfile(activeProfile, { resetCalibration: true });
}

function createNewProfile() {
  const count = profiles.length + 1;
  const profile = {
    id: makeId(),
    name: `User ${count}`,
    workHours: "09:00-17:00",
    sensitivity: "medium",
    threshold: Number(dom.earThreshold.value) || 0.25,
    jobType: "Office",
  };
  profiles.push(profile);
  renderProfiles();
  applyProfile(profile, { resetCalibration: true });
}

function applySettingsToUi() {
  dom.alertVolume.value = appSettings.alertVolume;
  dom.alertVolumeValue.textContent = `${Math.round(appSettings.alertVolume * 100)}%`;
  dom.soundType.value = appSettings.soundType;
  dom.enableVoiceAlerts.checked = appSettings.voiceAlerts;
  dom.voiceLanguage.value = appSettings.voiceLanguage;
  dom.scoreDisplayMode.value = appSettings.scoreDisplayMode;
  dom.themeSelect.value = appSettings.theme;
  dom.alertFrequency.value = appSettings.alertFrequency;
  dom.enableNotifications.checked = appSettings.notifications;
  alerts.setVolume(appSettings.alertVolume);
  alerts.setSoundType(appSettings.soundType);
  alerts.setVoiceEnabled(appSettings.voiceAlerts);
  alerts.setLanguage(appSettings.voiceLanguage);
  alerts.setFrequency(appSettings.alertFrequency);
  alerts.notificationsEnabled =
    appSettings.notifications && "Notification" in window && Notification.permission === "granted";
  applyTheme();
}

function applyTheme() {
  dom.body.classList.toggle("light-theme", appSettings.theme === "light");
}

function applyRiskConfig() {
  const job = JOB_CONFIG[activeProfile.jobType] ?? JOB_CONFIG.Office;
  const sensitivityBias =
    activeProfile.sensitivity === "high" ? -2 : activeProfile.sensitivity === "low" ? 2 : 0;
  const frequencyOffset =
    appSettings.alertFrequency === "aggressive"
      ? -5
      : appSettings.alertFrequency === "minimal"
        ? 5
        : 0;
  const lateNight = new Date().getHours() >= 22;
  const environmentBoost = latestEnvironment.score < 60 ? 3 : 0;
  const lateBoost = lateNight ? 5 : 0;

  engine.setRiskConfig({
    yellowThreshold: job.yellow + frequencyOffset + sensitivityBias - (lateNight ? 4 : 0),
    redThreshold: job.red + frequencyOffset + sensitivityBias - (lateNight ? 6 : 0),
    scoreBoost: job.boost + environmentBoost + lateBoost,
  });
}

function setFocusMode(enabled) {
  dom.body.classList.toggle("focus-mode", enabled);
  dom.focusOrb.hidden = !enabled;
  dom.focusModeButton.textContent = enabled ? "Dashboard" : "Focus Mode";
}

function showDangerModal() {
  dom.dangerModal.hidden = false;
}

function getLevelCopy(level) {
  const job = activeProfile.jobType;

  if (level === "red") {
    return {
      label: "Danger",
      detail:
        job === "Driver"
          ? "Driving profile: stop somewhere safe and rest."
          : "High-risk fatigue pattern detected. Stop and rest now.",
    };
  }

  if (level === "yellow") {
    return {
      label: "Getting tired",
      detail:
        job === "Night Shift"
          ? "Night shift profile: take a short reset break soon."
          : "Blink rhythm is drifting. A short break is recommended.",
    };
  }

  return {
    label: "Alert",
    detail: "Eyes open and blink pattern normal.",
  };
}

function getScoreDisplay(score, level, compact = false) {
  if (appSettings.scoreDisplayMode === "color") return compact ? "" : " ";
  if (appSettings.scoreDisplayMode === "emoji") {
    if (level === "red") return "⛔";
    if (level === "yellow") return "⚠️";
    return "✅";
  }
  return String(score);
}

function getInitials(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "U";
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getZoneColor(level) {
  if (level === "red") return "#ef4444";
  if (level === "yellow") return "#f59e0b";
  return "#22c55e";
}

function getZoneFill(level) {
  if (level === "red") return "rgba(239, 68, 68, 0.14)";
  if (level === "yellow") return "rgba(245, 158, 11, 0.14)";
  return "rgba(34, 197, 94, 0.12)";
}

function resizeCanvas() {
  const width = dom.video.videoWidth || 1280;
  const height = dom.video.videoHeight || 720;

  if (dom.canvas.width !== width || dom.canvas.height !== height) {
    dom.canvas.width = width;
    dom.canvas.height = height;
  }
}

function showCameraError(message) {
  dom.cameraMessageText.textContent = message;
  dom.cameraMessage.hidden = false;
  dom.cameraState.textContent = "Camera unavailable";
}

function withTimeout(promise, timeoutMs, message) {
  let timeoutId = null;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

function maybeRecoverFaceMesh() {
  const now = performance.now();
  if (consecutiveFaceMeshErrors < 3) return;
  if (now - lastFaceMeshRecoveryAt < 5_000) return;

  lastFaceMeshRecoveryAt = now;
  reinitializeFaceMesh();
}

function monitorFaceMeshHealth() {
  if (!cameraStartedAt || dom.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return;
  }

  const now = performance.now();
  if (now - cameraStartedAt < 4_000) {
    return;
  }

  const noResultsYet = lastFaceMeshResultAt === 0;
  const stalled = now - lastFaceMeshResultAt > 6_000;

  if ((noResultsYet || stalled) && now - lastFaceMeshRecoveryAt > 5_000) {
    lastFaceMeshRecoveryAt = now;
    dom.cameraState.textContent = "Reconnecting tracker...";
    reinitializeFaceMesh();
    processingFrame = false;
  }
}

function reinitializeFaceMesh() {
  try {
    if (faceMesh?.close) {
      faceMesh.close();
    }
  } catch (error) {
    console.warn("FaceMesh close failed", error);
  }

  faceMesh = null;
  setupFaceMesh();
}

async function getBestEffortCameraStream() {
  const attempts = [
    {
      video: {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        facingMode: "user",
      },
      audio: false,
    },
    {
      video: {
        facingMode: "user",
      },
      audio: false,
    },
    {
      video: true,
      audio: false,
    },
  ];

  let lastError = null;

  for (const constraints of attempts) {
    try {
      return await requestUserMedia(constraints);
    } catch (error) {
      lastError = error;
    }
  }

  // Final fallback: try each physical camera explicitly by deviceId.
  if (navigator.mediaDevices?.enumerateDevices) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras = devices.filter((device) => device.kind === "videoinput");

      for (const camera of cameras) {
        try {
          return await requestUserMedia({
            video: { deviceId: { exact: camera.deviceId } },
            audio: false,
          });
        } catch (error) {
          lastError = error;
        }
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ?? new Error("Unable to open camera stream");
}

function hasCameraSupport() {
  return Boolean(
    navigator.mediaDevices?.getUserMedia ||
      navigator.getUserMedia ||
      navigator.webkitGetUserMedia ||
      navigator.mozGetUserMedia ||
      navigator.msGetUserMedia
  );
}

function requestUserMedia(constraints) {
  if (navigator.mediaDevices?.getUserMedia) {
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  const legacyGetUserMedia =
    navigator.getUserMedia ||
    navigator.webkitGetUserMedia ||
    navigator.mozGetUserMedia ||
    navigator.msGetUserMedia;

  if (!legacyGetUserMedia) {
    return Promise.reject(new Error("getUserMedia is not available"));
  }

  return new Promise((resolve, reject) => {
    legacyGetUserMedia.call(navigator, constraints, resolve, reject);
  });
}

function getCameraErrorMessage(error) {
  const name = error?.name ?? "UnknownError";

  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Camera permission was denied. Allow camera access for this site, then click Retry Camera.";
  }

  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No camera device was found. Connect a webcam and click Retry Camera.";
  }

  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Camera is busy in another app. Close apps using the camera, then click Retry Camera.";
  }

  if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
    return "Camera constraints were not supported. The app will retry with simpler settings.";
  }

  if (name === "SecurityError") {
    return "Browser security blocked camera access. Open this page on http://127.0.0.1:8000 or https.";
  }

  if (!window.isSecureContext) {
    return "This browser context is not secure for camera access. Use http://127.0.0.1:8000 or https.";
  }

  return `Camera could not start (${name}). ${SUPPORTED_BROWSER_MESSAGE}`;
}

function updateSelfTestStatus(earResult, blinkResult) {
  dom.earSelfTest.textContent =
    earResult.passed && blinkResult.passed
      ? `EAR ${earResult.actual.toFixed(3)}, blink test ${blinkResult.blinkCount}/2`
      : "Detection self-test failed";
}

function trackProcessingFps(timestamp) {
  processedFrameTimes.push(timestamp);
  processedFrameTimes = processedFrameTimes.filter((time) => timestamp - time <= FRAME_HISTORY_MS);
  dom.fpsReadout.textContent = `Processing: ${processedFrameTimes.length} FPS`;
}

window.addEventListener("beforeunload", () => {
  if (animationFrameId) cancelAnimationFrame(animationFrameId);
  if (timerId) clearInterval(timerId);
  stream?.getTracks().forEach((track) => track.stop());
});

init();
