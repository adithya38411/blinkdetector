export const EYE_DOT_LANDMARKS = {
  left: [33, 7, 163, 144, 145, 153, 154, 155, 133],
  right: [362, 382, 381, 380, 374, 373, 390, 249, 263],
};

export const EAR_LANDMARKS = {
  left: [33, 160, 158, 133, 153, 144],
  right: [362, 385, 387, 263, 373, 380],
};

const ONE_MINUTE = 60_000;
const FIVE_MINUTES = 300_000;
const CALIBRATION_MS = 3_000;
const MIN_CALIBRATION_SAMPLES = 18;
const LONG_BLINK_MS = 400;
const MIN_BLINK_MS = 60;
const CLOSED_CONFIRM_MS = 45;
const BLINK_REFRACTORY_MS = 120;
const SMOOTHING_TAU_MS = 45;
const BASELINE_UPDATE_ALPHA = 0.004;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function landmarkToPoint(landmark, width = 1, height = 1) {
  return {
    x: landmark.x * width,
    y: landmark.y * height,
  };
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * clamp(ratio, 0, 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);

  if (lower === upper) {
    return sorted[lower];
  }

  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function isPlausibleEar(ear) {
  return Number.isFinite(ear) && ear >= 0.05 && ear <= 0.65;
}

// Calculates Eye Aspect Ratio from six eye landmarks using the requested formula.
export function calculateEyeEAR(landmarks, indices, width = 1, height = 1) {
  const [p1Index, p2Index, p3Index, p4Index, p5Index, p6Index] = indices;
  const required = [p1Index, p2Index, p3Index, p4Index, p5Index, p6Index];

  if (required.some((index) => !landmarks[index])) {
    return 0;
  }

  const p1 = landmarkToPoint(landmarks[p1Index], width, height);
  const p2 = landmarkToPoint(landmarks[p2Index], width, height);
  const p3 = landmarkToPoint(landmarks[p3Index], width, height);
  const p4 = landmarkToPoint(landmarks[p4Index], width, height);
  const p5 = landmarkToPoint(landmarks[p5Index], width, height);
  const p6 = landmarkToPoint(landmarks[p6Index], width, height);
  const horizontal = distance(p1, p4);

  if (horizontal === 0) {
    return 0;
  }

  return (distance(p2, p6) + distance(p3, p5)) / (2 * horizontal);
}

// Calculates left, right, and averaged EAR values for a FaceMesh landmark set.
export function calculateAverageEAR(landmarks, width = 1, height = 1) {
  const left = calculateEyeEAR(landmarks, EAR_LANDMARKS.left, width, height);
  const right = calculateEyeEAR(landmarks, EAR_LANDMARKS.right, width, height);
  return {
    left,
    right,
    average: (left + right) / 2,
  };
}

// Runs a deterministic geometry check so the EAR formula is verified before live use.
export function runEarSelfTest() {
  const syntheticLandmarks = [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
    { x: 3, y: 1 },
    { x: 4, y: 0 },
    { x: 3, y: -1 },
    { x: 1, y: -1 },
  ];
  const ear = calculateEyeEAR(syntheticLandmarks, [0, 1, 2, 3, 4, 5], 1, 1);
  return {
    passed: Math.abs(ear - 0.5) < 0.0001,
    expected: 0.5,
    actual: ear,
  };
}

// Runs a synthetic open-blink-open sequence to verify the robust blink state machine.
export function runBlinkDetectionSelfTest() {
  const engine = new FatigueEngine({
    threshold: 0.25,
    startTime: 0,
    calibrationMs: 700,
  });

  const feed = (from, to, step, ear) => {
    for (let timestamp = from; timestamp <= to; timestamp += step) {
      engine.update({ ear, leftEAR: ear, rightEAR: ear, timestamp });
    }
  };

  feed(0, 1_000, 50, 0.3);
  feed(1_050, 1_200, 50, 0.08);
  feed(1_250, 1_600, 50, 0.3);
  feed(1_650, 2_200, 50, 0.08);
  feed(2_250, 2_650, 50, 0.3);

  return {
    passed: engine.blinkCount === 2 && engine.longBlinkCount === 1,
    blinkCount: engine.blinkCount,
    longBlinkCount: engine.longBlinkCount,
    closeThreshold: engine.closeThreshold,
    openThreshold: engine.openThreshold,
  };
}

// Holds all real-time fatigue metrics and converts them into a 0-100 score.
export class FatigueEngine {
  constructor(options = {}) {
    this.userThreshold = clamp(options.threshold ?? 0.25, 0.2, 0.3);
    this.yellowThreshold = options.yellowThreshold ?? 40;
    this.redThreshold = options.redThreshold ?? 70;
    this.scoreBoost = options.scoreBoost ?? 0;
    this.threshold = this.userThreshold;
    this.closeThreshold = this.userThreshold;
    this.openThreshold = this.userThreshold + 0.03;
    this.perclosThreshold = this.userThreshold * 0.7;
    this.calibrationMs = options.calibrationMs ?? CALIBRATION_MS;
    this.startTime = options.startTime ?? performance.now();
    this.calibrationStartTime = options.calibrationStartTime ?? null;
    this.calibrationSamples = [];
    this.closedEarSamples = [];
    this.calibrated = false;
    this.calibrationFallback = false;
    this.openEarBaseline = 0;
    this.closedEarBaseline = 0;
    this.smoothedEar = null;
    this.lastFrameTimestamp = null;
    this.blinkEvents = [];
    this.allBlinkEvents = [];
    this.perclosSegments = [];
    this.lastPerclosTimestamp = null;
    this.lastPerclosClosed = false;
    this.earHistory = [];
    this.earSum = 0;
    this.earSampleCount = 0;
    this.scoreHistory = [];
    this.eyeState = "open";
    this.closeCandidateStart = 0;
    this.blinkStart = 0;
    this.lastBlinkEnd = -Infinity;
    this.blinkCount = 0;
    this.longBlinkCount = 0;
    this.peakScore = 0;
    this.currentLevel = "green";
    this.lastZoneTimestamp = this.startTime;
    this.zoneDurations = {
      green: 0,
      yellow: 0,
      red: 0,
    };
    this.lastMetrics = this.createEmptyMetrics(this.startTime);
  }

  // Updates the user-facing sensitivity while keeping calibration-based thresholds active.
  setThreshold(value) {
    this.userThreshold = clamp(Number(value), 0.2, 0.3);
    this.updateThresholds();
  }

  // Adjusts alert sensitivity for job type, alert frequency, and late-night use.
  setRiskConfig({ yellowThreshold = 40, redThreshold = 70, scoreBoost = 0 } = {}) {
    this.yellowThreshold = clamp(yellowThreshold, 25, 65);
    this.redThreshold = clamp(redThreshold, 50, 90);
    this.scoreBoost = clamp(scoreBoost, -10, 20);
  }

  // Starts a fresh personal eye calibration without clearing session metrics.
  resetCalibration() {
    this.calibrationStartTime = null;
    this.calibrationSamples = [];
    this.closedEarSamples = [];
    this.calibrated = false;
    this.calibrationFallback = false;
    this.openEarBaseline = 0;
    this.closedEarBaseline = 0;
    this.closeThreshold = this.userThreshold;
    this.threshold = this.closeThreshold;
    this.openThreshold = this.userThreshold + 0.03;
    this.perclosThreshold = this.userThreshold * 0.7;
    this.smoothedEar = null;
    this.lastFrameTimestamp = null;
    this.eyeState = "open";
    this.closeCandidateStart = 0;
    this.blinkStart = 0;
    this.lastMetrics = {
      ...this.lastMetrics,
      calibrated: false,
      calibrationProgress: 0,
      calibrationFallback: false,
      threshold: this.closeThreshold,
      openThreshold: this.openThreshold,
      perclosThreshold: this.perclosThreshold,
      openEarBaseline: 0,
      closedEarBaseline: 0,
      blinkState: this.eyeState,
    };
  }

  // Consumes one video frame and returns the latest fatigue metrics.
  update({ ear, leftEAR, rightEAR, timestamp }) {
    const now = timestamp ?? performance.now();
    const rawEar = isPlausibleEar(ear) ? ear : this.smoothedEar ?? this.userThreshold;
    const smoothedEar = this.smoothEar(rawEar, now);

    this.updateCalibration(smoothedEar, now);
    this.updateThresholds();

    const detectionReady = this.isDetectionReady(now);
    const eyeClosure = this.getEyeClosure(smoothedEar);
    const blinkClosed = detectionReady && smoothedEar <= this.closeThreshold;
    const perclosClosed = detectionReady && eyeClosure >= 0.8;

    if (blinkClosed) {
      this.addClosedEarSample(smoothedEar);
      this.updateThresholds();
    }

    if (detectionReady) {
      this.trackBlinkState(smoothedEar, now);
    }

    this.addPerclosSample(perclosClosed, now);
    this.addEarSample(smoothedEar, now);

    const blinkRate = this.getRollingBlinkRate(now);
    const perclos = this.getPerclos(now);
    const longBlinkRatio = this.getLongBlinkRatio(now);
    const earTrendScore = this.getEarTrendScore(now);
    const blinkStressScore = Math.max(this.scoreBlinkRate(blinkRate), earTrendScore);
    const perclosScore = clamp((perclos / 15) * 100, 0, 100);
    const longBlinkScore = clamp((longBlinkRatio / 0.5) * 100, 0, 100);
    const rawScore = detectionReady
      ? clamp(blinkStressScore * 0.3 + perclosScore * 0.4 + longBlinkScore * 0.3, 0, 100)
      : 0;
    const score = clamp(rawScore + this.scoreBoost, 0, 100);
    const level = this.getLevel(score);
    const averageEar = this.getRollingAverageEar(now);

    this.peakScore = Math.max(this.peakScore, score);
    this.addScoreSample(score, now);
    this.recordZone(level, now);

    this.lastMetrics = {
      timestamp: now,
      ear: smoothedEar,
      rawEar,
      leftEAR,
      rightEAR,
      averageEar,
      blinkRate,
      sessionBlinkRate: this.getSessionBlinkRate(now),
      blinkCount: this.blinkCount,
      perclos,
      longBlinkRatio,
      longBlinkCount: this.longBlinkCount,
      score,
      rawScore,
      peakScore: this.peakScore,
      level,
      threshold: this.closeThreshold,
      userThreshold: this.userThreshold,
      openThreshold: this.openThreshold,
      perclosThreshold: this.perclosThreshold,
      openEarBaseline: this.openEarBaseline,
      closedEarBaseline: this.closedEarBaseline,
      eyeClosure,
      blinkState: this.eyeState,
      calibrated: detectionReady,
      calibrationProgress: this.getCalibrationProgress(now),
      calibrationFallback: this.calibrationFallback,
      duration: now - this.startTime,
      earTrendScore,
      yellowThreshold: this.yellowThreshold,
      redThreshold: this.redThreshold,
    };

    return this.lastMetrics;
  }

  // Tracks time spent in green, yellow, and red zones for the report.
  recordZone(level, timestamp = performance.now()) {
    const nextLevel = level ?? this.currentLevel;
    const elapsed = Math.max(0, timestamp - this.lastZoneTimestamp);

    if (this.currentLevel && this.zoneDurations[this.currentLevel] !== undefined) {
      this.zoneDurations[this.currentLevel] += elapsed;
    }

    this.currentLevel = nextLevel;
    this.lastZoneTimestamp = timestamp;
  }

  // Produces the end-of-session summary used by the report modal.
  getSummary(timestamp = performance.now()) {
    const duration = Math.max(1, timestamp - this.startTime);
    const zoneDurations = { ...this.zoneDurations };
    const activeElapsed = Math.max(0, timestamp - this.lastZoneTimestamp);

    if (this.currentLevel && zoneDurations[this.currentLevel] !== undefined) {
      zoneDurations[this.currentLevel] += activeElapsed;
    }

    return {
      duration,
      totalBlinks: this.blinkCount,
      averageBlinkRate: this.blinkCount / (duration / ONE_MINUTE),
      peakFatigueScore: this.peakScore,
      zoneDurations,
      longBlinkCount: this.longBlinkCount,
      longBlinkRatio: this.blinkCount ? this.longBlinkCount / this.blinkCount : 0,
      averageEar: this.earSampleCount ? this.earSum / this.earSampleCount : 0,
      latestMetrics: this.lastMetrics,
      scoreTimeline: this.scoreHistory.map((sample) => ({ ...sample })),
      blinkEvents: this.allBlinkEvents.map((event) => ({ ...event })),
    };
  }

  createEmptyMetrics(timestamp) {
    return {
      timestamp,
      ear: 0,
      rawEar: 0,
      leftEAR: 0,
      rightEAR: 0,
      averageEar: 0,
      blinkRate: 0,
      sessionBlinkRate: 0,
      blinkCount: 0,
      perclos: 0,
      longBlinkRatio: 0,
      longBlinkCount: 0,
      score: 0,
      rawScore: 0,
      peakScore: 0,
      level: "green",
      threshold: this.closeThreshold,
      userThreshold: this.userThreshold,
      openThreshold: this.openThreshold,
      perclosThreshold: this.perclosThreshold,
      openEarBaseline: 0,
      closedEarBaseline: 0,
      eyeClosure: 0,
      blinkState: "open",
      calibrated: false,
      calibrationProgress: 0,
      calibrationFallback: false,
      duration: 0,
      earTrendScore: 0,
      yellowThreshold: this.yellowThreshold,
      redThreshold: this.redThreshold,
    };
  }

  smoothEar(ear, timestamp) {
    if (this.smoothedEar === null || this.lastFrameTimestamp === null) {
      this.smoothedEar = ear;
      this.lastFrameTimestamp = timestamp;
      return ear;
    }

    const delta = clamp(timestamp - this.lastFrameTimestamp, 1, 250);
    const alpha = 1 - Math.exp(-delta / SMOOTHING_TAU_MS);
    this.smoothedEar += (ear - this.smoothedEar) * alpha;
    this.lastFrameTimestamp = timestamp;
    return this.smoothedEar;
  }

  updateCalibration(ear, timestamp) {
    if (!isPlausibleEar(ear)) {
      return;
    }

    if (!this.calibrated) {
      if (this.calibrationStartTime === null) {
        this.calibrationStartTime = timestamp;
      }

      this.calibrationSamples.push(ear);

      const elapsed = timestamp - this.calibrationStartTime;
      const enoughSamples = this.calibrationSamples.length >= MIN_CALIBRATION_SAMPLES;
      const enoughTime = elapsed >= this.calibrationMs;
      const overdue = elapsed >= this.calibrationMs * 2 && this.calibrationSamples.length >= 6;

      if ((enoughTime && enoughSamples) || overdue) {
        this.finishCalibration(false);
      }

      return;
    }

    if (this.eyeState === "open" && ear > this.openThreshold) {
      this.openEarBaseline =
        this.openEarBaseline * (1 - BASELINE_UPDATE_ALPHA) + ear * BASELINE_UPDATE_ALPHA;
    }
  }

  finishCalibration(useFallback) {
    const clean = this.calibrationSamples.filter(isPlausibleEar);

    if (clean.length < 6 || useFallback) {
      this.openEarBaseline = clamp(this.userThreshold / 0.72, 0.22, 0.38);
      this.calibrationFallback = true;
    } else {
      const p65 = percentile(clean, 0.65);
      const p90 = percentile(clean, 0.9);
      this.openEarBaseline = clamp((p65 + p90) / 2, 0.16, 0.45);
      this.calibrationFallback = false;
    }

    this.closedEarBaseline = clamp(this.openEarBaseline * 0.35, 0.04, this.openEarBaseline * 0.65);
    this.calibrated = true;
    this.updateThresholds();
  }

  isDetectionReady(timestamp) {
    if (this.calibrated) {
      return true;
    }

    if (this.calibrationStartTime === null) {
      return false;
    }

    if (timestamp - this.calibrationStartTime >= this.calibrationMs * 2) {
      this.finishCalibration(true);
    }

    return this.calibrated;
  }

  getCalibrationProgress(timestamp) {
    if (this.calibrated) return 1;
    if (this.calibrationStartTime === null) return 0;
    return clamp((timestamp - this.calibrationStartTime) / this.calibrationMs, 0, 1);
  }

  updateThresholds() {
    if (!this.openEarBaseline) {
      this.closeThreshold = this.userThreshold;
      this.threshold = this.closeThreshold;
      this.openThreshold = this.userThreshold + 0.03;
      this.perclosThreshold = this.userThreshold * 0.7;
      return;
    }

    // Keep sensitivity influence moderate so profile tweaks do not destabilize blink detection.
    const sensitivityOffset = (this.userThreshold - 0.25) * 0.35;
    const relativeClose = this.openEarBaseline * 0.7 + sensitivityOffset;
    const maxClose = Math.min(0.34, this.openEarBaseline * 0.9);
    this.closeThreshold = clamp(relativeClose, 0.12, maxClose);
    this.threshold = this.closeThreshold;
    const reopenGap = clamp((this.openEarBaseline - this.closeThreshold) * 0.28, 0.012, 0.04);
    this.openThreshold = clamp(
      this.closeThreshold + reopenGap,
      this.closeThreshold + 0.01,
      this.openEarBaseline * 0.95
    );

    const closedFloor = this.closedEarBaseline || this.openEarBaseline * 0.35;
    this.perclosThreshold = closedFloor + (this.openEarBaseline - closedFloor) * 0.2;
  }

  getEyeClosure(ear) {
    if (!this.openEarBaseline) {
      return ear < this.userThreshold ? 1 : 0;
    }

    const closedFloor = this.closedEarBaseline || this.openEarBaseline * 0.35;
    const range = Math.max(0.001, this.openEarBaseline - closedFloor);
    return clamp(1 - (ear - closedFloor) / range, 0, 1);
  }

  addClosedEarSample(ear) {
    if (!isPlausibleEar(ear)) {
      return;
    }

    this.closedEarSamples.push(ear);

    while (this.closedEarSamples.length > 60) {
      this.closedEarSamples.shift();
    }

    const learnedFloor = percentile(this.closedEarSamples, 0.15);
    this.closedEarBaseline = clamp(learnedFloor, 0.03, this.openEarBaseline * 0.75);
  }

  trackBlinkState(ear, timestamp) {
    const belowClose = ear <= this.closeThreshold;
    const aboveOpen = ear >= this.openThreshold;

    if (this.eyeState === "open") {
      if (belowClose) {
        this.eyeState = "candidate";
        this.closeCandidateStart = timestamp;
      }

      return;
    }

    if (this.eyeState === "candidate") {
      if (belowClose && timestamp - this.closeCandidateStart >= CLOSED_CONFIRM_MS) {
        this.eyeState = "closed";
        this.blinkStart = this.closeCandidateStart;
        return;
      }

      if (aboveOpen) {
        this.commitBlink(this.closeCandidateStart, timestamp);
        this.eyeState = "open";
        this.closeCandidateStart = 0;
      }

      return;
    }

    if (this.eyeState === "closed" && aboveOpen) {
      this.commitBlink(this.blinkStart, timestamp);
      this.eyeState = "open";
      this.closeCandidateStart = 0;
      this.blinkStart = 0;
    }
  }

  commitBlink(start, end) {
    const duration = end - start;

    if (duration < MIN_BLINK_MS || end - this.lastBlinkEnd < BLINK_REFRACTORY_MS) {
      return;
    }

    this.blinkCount += 1;
    this.lastBlinkEnd = end;

    const event = { timestamp: end, duration };
    this.blinkEvents.push(event);
    this.allBlinkEvents.push(event);

    if (duration > LONG_BLINK_MS) {
      this.longBlinkCount += 1;
    }
  }

  addPerclosSample(closed, timestamp) {
    if (this.lastPerclosTimestamp === null) {
      this.lastPerclosTimestamp = timestamp;
      this.lastPerclosClosed = closed;
      return;
    }

    if (timestamp <= this.lastPerclosTimestamp) {
      this.lastPerclosClosed = closed;
      return;
    }

    this.perclosSegments.push({
      start: this.lastPerclosTimestamp,
      end: timestamp,
      closed: this.lastPerclosClosed,
    });
    this.lastPerclosTimestamp = timestamp;
    this.lastPerclosClosed = closed;

    const cutoff = timestamp - ONE_MINUTE;
    this.perclosSegments = this.perclosSegments.filter((segment) => segment.end > cutoff);
  }

  addEarSample(ear, timestamp) {
    this.earSum += ear;
    this.earSampleCount += 1;
    this.earHistory.push({ timestamp, ear });
    this.earHistory = this.earHistory.filter(
      (sample) => timestamp - sample.timestamp <= FIVE_MINUTES
    );
  }

  addScoreSample(score, timestamp) {
    this.scoreHistory.push({ timestamp, score });
    this.scoreHistory = this.scoreHistory.filter(
      (sample) => timestamp - sample.timestamp <= FIVE_MINUTES
    );
  }

  getRollingBlinkRate(timestamp) {
    const windowStart = timestamp - ONE_MINUTE;
    this.blinkEvents = this.blinkEvents.filter((event) => event.timestamp >= windowStart);
    const elapsedWindow = Math.min(ONE_MINUTE, Math.max(1000, timestamp - this.startTime));
    return this.blinkEvents.length / (elapsedWindow / ONE_MINUTE);
  }

  getSessionBlinkRate(timestamp) {
    const duration = Math.max(1000, timestamp - this.startTime);
    return this.blinkCount / (duration / ONE_MINUTE);
  }

  getPerclos(timestamp = performance.now()) {
    const windowStart = timestamp - ONE_MINUTE;
    const activeSegments = [
      ...this.perclosSegments,
      {
        start: this.lastPerclosTimestamp ?? timestamp,
        end: timestamp,
        closed: this.lastPerclosClosed,
      },
    ];
    let totalDuration = 0;
    let closedDuration = 0;

    activeSegments.forEach((segment) => {
      const start = Math.max(windowStart, segment.start);
      const end = Math.min(timestamp, segment.end);
      const duration = Math.max(0, end - start);

      totalDuration += duration;

      if (segment.closed) {
        closedDuration += duration;
      }
    });

    if (totalDuration <= 0) return 0;
    return (closedDuration / totalDuration) * 100;
  }

  getLongBlinkRatio(timestamp) {
    const recentBlinks = this.allBlinkEvents.filter(
      (event) => timestamp - event.timestamp <= FIVE_MINUTES
    );

    if (!recentBlinks.length) return 0;

    const longBlinks = recentBlinks.filter((event) => event.duration > LONG_BLINK_MS).length;
    return longBlinks / recentBlinks.length;
  }

  getRollingAverageEar(timestamp) {
    const recent = this.earHistory.filter((sample) => timestamp - sample.timestamp <= ONE_MINUTE);
    return average(recent.map((sample) => sample.ear));
  }

  getEarTrendScore(timestamp) {
    const span = timestamp - this.startTime;

    if (span < FIVE_MINUTES || this.earHistory.length < 10) {
      return 0;
    }

    const firstMinute = this.earHistory.filter(
      (sample) => sample.timestamp <= this.startTime + ONE_MINUTE
    );
    const lastMinute = this.earHistory.filter(
      (sample) => timestamp - sample.timestamp <= ONE_MINUTE
    );
    const earlyAverage = average(firstMinute.map((sample) => sample.ear));
    const latestAverage = average(lastMinute.map((sample) => sample.ear));
    const drop = earlyAverage - latestAverage;

    return clamp((drop / 0.08) * 100, 0, 100);
  }

  scoreBlinkRate(blinkRate) {
    if (blinkRate >= 15 && blinkRate <= 20) {
      return 0;
    }

    if (blinkRate < 15) {
      if (blinkRate >= 12) {
        return ((15 - blinkRate) / 3) * 60;
      }

      return 60 + ((12 - blinkRate) / 12) * 40;
    }

    if (blinkRate <= 25) {
      return ((blinkRate - 20) / 5) * 60;
    }

    return 60 + clamp((blinkRate - 25) / 15, 0, 1) * 40;
  }

  getLevel(score) {
    if (score >= this.redThreshold) return "red";
    if (score >= this.yellowThreshold) return "yellow";
    return "green";
  }
}
