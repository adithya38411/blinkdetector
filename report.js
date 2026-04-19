const HISTORY_PREFIX = "fatigue.history.";
const MAX_HISTORY = 30;

export function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

function formatPercent(value) {
  return `${Math.max(0, value).toFixed(1)}%`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function safeRead(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn("Could not write localStorage", error);
  }
}

function historyKey(profileId) {
  return `${HISTORY_PREFIX}${profileId}`;
}

export function getSessionHistory(profileId) {
  return safeRead(historyKey(profileId), []);
}

export function saveSessionHistory(profileId, sessions) {
  safeWrite(historyKey(profileId), sessions.slice(0, MAX_HISTORY));
}

function getRecommendation(summary, profile, environment) {
  const redMs = summary.zoneDurations.red;
  const yellowMs = summary.zoneDurations.yellow;
  const job = profile?.jobType ?? "Office";
  const darkWarning = environment?.lightLevel === "dark";

  if (job === "Driver" && (summary.peakFatigueScore >= 60 || redMs > 0)) {
    return "Driving profile: stop as soon as it is safe, rest, and do not continue until alertness improves.";
  }

  if (summary.peakFatigueScore >= 70 || redMs > 0) {
    return "High fatigue detected. Take a real break before continuing focused or safety-critical work.";
  }

  if (darkWarning) {
    return "Your room looks dim. Add light behind or beside the screen to reduce eye strain.";
  }

  if (job === "Night Shift") {
    return "Night shift profile: use shorter focus blocks and scheduled breaks; fatigue can rise faster after 10 PM.";
  }

  if (summary.peakFatigueScore >= 40 || yellowMs > summary.duration * 0.25) {
    return "Fatigue signs are building. Take a short break, hydrate, and reset your eyes.";
  }

  return "Blink behavior stayed mostly alert. Keep taking regular screen breaks.";
}

function zonePercent(summary, zone) {
  return (summary.zoneDurations[zone] / Math.max(1, summary.duration)) * 100;
}

function buildRows(summary, profile, environment) {
  return [
    ["Profile", profile ? `${profile.name} (${profile.jobType})` : "Default"],
    ["Session duration", formatDuration(summary.duration)],
    ["Total blinks", String(summary.totalBlinks)],
    ["Average blink rate", `${summary.averageBlinkRate.toFixed(1)} blinks/min`],
    ["Peak fatigue score", `${Math.round(summary.peakFatigueScore)} / 100`],
    ["Productivity score", formatPercent(summary.productivityScore)],
    ["Focus streak", formatDuration(summary.focusStreakMs)],
    ["Break compliance", formatPercent(summary.breakComplianceRate)],
    ["Environment score", `${Math.round(environment?.score ?? 0)} / 100`],
    ["Average EAR", summary.averageEar ? summary.averageEar.toFixed(3) : "0.000"],
    ["Long blink ratio", formatPercent(summary.longBlinkRatio * 100)],
    ["Green zone", `${formatDuration(summary.zoneDurations.green)} (${formatPercent(zonePercent(summary, "green"))})`],
    ["Yellow zone", `${formatDuration(summary.zoneDurations.yellow)} (${formatPercent(zonePercent(summary, "yellow"))})`],
    ["Red zone", `${formatDuration(summary.zoneDurations.red)} (${formatPercent(zonePercent(summary, "red"))})`],
  ];
}

function buildSessionRecord(summary, profile, environment, insight) {
  const now = new Date();
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    profileId: profile.id,
    profileName: profile.name,
    jobType: profile.jobType,
    startedAt: new Date(now.getTime() - summary.duration).toISOString(),
    endedAt: now.toISOString(),
    day: now.getDay(),
    hour: now.getHours(),
    duration: summary.duration,
    totalBlinks: summary.totalBlinks,
    averageBlinkRate: summary.averageBlinkRate,
    peakFatigueScore: summary.peakFatigueScore,
    averageScore: getAverageScore(summary.scoreTimeline),
    productivityScore: summary.productivityScore,
    focusStreakMs: summary.focusStreakMs,
    breakComplianceRate: summary.breakComplianceRate,
    zoneDurations: summary.zoneDurations,
    environment,
    insightHeadline: insight.headline,
  };
}

function getAverageScore(timeline = []) {
  if (!timeline.length) return 0;
  return timeline.reduce((sum, item) => sum + item.score, 0) / timeline.length;
}

function enrichSummary(summary) {
  const total = Math.max(1, summary.duration);
  const green = summary.zoneDurations.green;
  const red = summary.zoneDurations.red;
  const yellow = summary.zoneDurations.yellow;
  const scoreTimeline = summary.scoreTimeline ?? [];
  const focusStreakMs = calculateFocusStreak(scoreTimeline, summary.latestMetrics?.yellowThreshold ?? 40);
  const stressPenalty = ((red * 1.2 + yellow * 0.45) / total) * 100;

  return {
    ...summary,
    productivityScore: clamp((green / total) * 100, 0, 100),
    focusStreakMs,
    breakComplianceRate: clamp(100 - stressPenalty, 0, 100),
  };
}

function calculateFocusStreak(timeline, yellowThreshold) {
  let longest = 0;
  let streakStart = null;
  let previous = null;

  timeline.forEach((point) => {
    if (point.score < yellowThreshold) {
      if (streakStart === null) streakStart = point.timestamp;
      previous = point.timestamp;
      longest = Math.max(longest, previous - streakStart);
      return;
    }

    streakStart = null;
    previous = null;
  });

  return longest;
}

function buildInsight(summary, previousSessions) {
  const today = new Date();
  const previousAverage =
    previousSessions.length === 0
      ? 0
      : previousSessions.reduce((sum, session) => sum + session.averageScore, 0) /
        previousSessions.length;
  const previousPeak =
    previousSessions.length === 0
      ? 0
      : previousSessions.reduce((sum, session) => sum + session.peakFatigueScore, 0) /
        previousSessions.length;
  const currentAverage = getAverageScore(summary.scoreTimeline);
  const delta = currentAverage - previousAverage;
  const tiredHour = getTiredHour(previousSessions);
  const bestDay = getBestDay(previousSessions);
  const headline =
    previousSessions.length === 0
      ? "First session saved. Future reports will compare your patterns."
      : delta <= -5
        ? "Today was more alert than your usual sessions."
        : delta >= 5
          ? "Today was more tiring than your usual sessions."
          : "Today looked close to your usual fatigue pattern.";
  const details = [];

  if (previousSessions.length > 0) {
    details.push(
      `Today averaged ${currentAverage.toFixed(1)} vs your history at ${previousAverage.toFixed(1)}.`
    );
    details.push(
      `Today's peak was ${Math.round(summary.peakFatigueScore)} vs your usual peak near ${Math.round(
        previousPeak
      )}.`
    );
  }

  if (tiredHour !== null) {
    details.push(`Your fatigue most often rises around ${formatHour(tiredHour)}.`);
  }

  if (bestDay) {
    details.push(`${bestDay} sessions are usually your most alert.`);
  }

  if (today.getHours() >= 22) {
    details.push("Late-night session: the app lowered alert thresholds after 10 PM.");
  }

  return {
    headline,
    details,
    previousAverage,
    currentAverage,
  };
}

function getTiredHour(sessions) {
  const buckets = new Map();

  sessions.forEach((session) => {
    if (session.peakFatigueScore < 45) return;
    const current = buckets.get(session.hour) ?? { count: 0, score: 0 };
    current.count += 1;
    current.score += session.peakFatigueScore;
    buckets.set(session.hour, current);
  });

  let best = null;

  buckets.forEach((value, hour) => {
    const weighted = value.count * 12 + value.score / Math.max(1, value.count);
    if (!best || weighted > best.weighted) {
      best = { hour, weighted };
    }
  });

  return best?.hour ?? null;
}

function getBestDay(sessions) {
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const buckets = new Map();

  sessions.forEach((session) => {
    const current = buckets.get(session.day) ?? { count: 0, score: 0 };
    current.count += 1;
    current.score += session.averageScore;
    buckets.set(session.day, current);
  });

  let best = null;

  buckets.forEach((value, day) => {
    if (value.count < 1) return;
    const average = value.score / value.count;
    if (!best || average < best.average) {
      best = { day, average };
    }
  });

  return best ? names[best.day] : null;
}

function formatHour(hour) {
  const date = new Date();
  date.setHours(hour, 0, 0, 0);
  return date.toLocaleTimeString([], { hour: "numeric" });
}

function drawPie(canvas, summary) {
  const ctx = canvas.getContext("2d");
  const zones = [
    ["green", "#22c55e"],
    ["yellow", "#f59e0b"],
    ["red", "#ef4444"],
  ];
  const total = Math.max(1, summary.duration);
  let start = -Math.PI / 2;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  zones.forEach(([zone, color]) => {
    const amount = summary.zoneDurations[zone] / total;
    const end = start + amount * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(75, 75);
    ctx.arc(75, 75, 64, start, end);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    start = end;
  });
}

function drawTimeline(canvas, timeline = []) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;

  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = "#30363d";
  ctx.lineWidth = 1;

  for (let y = 20; y < height; y += 30) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  if (timeline.length < 2) return;

  const minTime = timeline[0].timestamp;
  const maxTime = timeline[timeline.length - 1].timestamp;
  const span = Math.max(1, maxTime - minTime);

  ctx.beginPath();
  timeline.forEach((point, index) => {
    const x = ((point.timestamp - minTime) / span) * width;
    const y = height - (point.score / 100) * height;
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#f59e0b";
  ctx.lineWidth = 2;
  ctx.stroke();
}

function makeHeatmap(history) {
  const wrapper = document.createElement("div");
  wrapper.className = "heatmap";
  const byDate = new Map();

  history.forEach((session) => {
    const key = session.endedAt.slice(0, 10);
    const current = byDate.get(key) ?? [];
    current.push(session.averageScore);
    byDate.set(key, current);
  });

  for (let offset = 34; offset >= 0; offset -= 1) {
    const date = new Date();
    date.setDate(date.getDate() - offset);
    const key = date.toISOString().slice(0, 10);
    const values = byDate.get(key) ?? [];
    const average = values.length
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : 0;
    const cell = document.createElement("span");
    cell.className = `heat-cell heat-${Math.min(4, Math.floor(average / 25))}`;
    cell.title = `${key}: ${average.toFixed(1)} avg fatigue`;
    wrapper.appendChild(cell);
  }

  return wrapper;
}

// Owns the report modal, local history, insights, charts, and exports.
export class ReportManager {
  constructor({ modal, content, txtButton, pdfButton, imageButton, closeButton }) {
    this.modal = modal;
    this.content = content;
    this.txtButton = txtButton;
    this.pdfButton = pdfButton;
    this.imageButton = imageButton;
    this.closeButton = closeButton;
    this.currentSummary = null;
    this.currentProfile = null;
    this.currentEnvironment = null;
    this.currentInsight = null;
    this.currentHistory = [];

    this.closeButton.addEventListener("click", () => this.hide());
    this.modal.addEventListener("click", (event) => {
      if (event.target === this.modal) this.hide();
    });
    this.txtButton.addEventListener("click", () => this.downloadText());
    this.pdfButton.addEventListener("click", () => this.downloadPdf());
    this.imageButton.addEventListener("click", () => this.downloadImageCard());
  }

  // Opens the modal, stores the session, and renders all report sections.
  show(summary, { profile, environment }) {
    const enriched = enrichSummary(summary);
    const previousHistory = getSessionHistory(profile.id);
    const insight = buildInsight(enriched, previousHistory);
    const sessionRecord = buildSessionRecord(enriched, profile, environment, insight);
    const history = [sessionRecord, ...previousHistory].slice(0, MAX_HISTORY);

    saveSessionHistory(profile.id, history);

    this.currentSummary = enriched;
    this.currentProfile = profile;
    this.currentEnvironment = environment;
    this.currentInsight = insight;
    this.currentHistory = history;

    this.render(enriched, profile, environment, insight, history);
    this.modal.hidden = false;
  }

  hide() {
    this.modal.hidden = true;
  }

  render(summary, profile, environment, insight, history) {
    const rows = buildRows(summary, profile, environment);
    const recommendation = getRecommendation(summary, profile, environment);

    this.content.innerHTML = "";
    this.content.appendChild(this.makeInsightBlock(insight));

    const rowGrid = document.createElement("div");
    rowGrid.className = "report-grid";
    rows.forEach(([label, value]) => {
      const row = document.createElement("div");
      row.className = "report-row";
      row.innerHTML = `<span>${label}</span><strong>${value}</strong>`;
      rowGrid.appendChild(row);
    });
    this.content.appendChild(rowGrid);

    const charts = document.createElement("div");
    charts.className = "report-charts";
    charts.innerHTML = `
      <section>
        <h3>Stress timeline</h3>
        <canvas id="stressTimeline" width="420" height="150"></canvas>
      </section>
      <section>
        <h3>Zone split</h3>
        <canvas id="zonePie" width="150" height="150"></canvas>
      </section>
    `;
    this.content.appendChild(charts);
    drawTimeline(charts.querySelector("#stressTimeline"), summary.scoreTimeline);
    drawPie(charts.querySelector("#zonePie"), summary);

    const heatmapBlock = document.createElement("section");
    heatmapBlock.className = "report-section";
    heatmapBlock.innerHTML = "<h3>Weekly fatigue heatmap</h3>";
    heatmapBlock.appendChild(makeHeatmap(history));
    this.content.appendChild(heatmapBlock);

    const historyBlock = document.createElement("section");
    historyBlock.className = "report-section";
    historyBlock.innerHTML = "<h3>Past sessions</h3>";
    history.slice(0, 30).forEach((session) => {
      const item = document.createElement("div");
      item.className = "history-item";
      item.innerHTML = `<span>${new Date(session.endedAt).toLocaleString()}</span><strong>${Math.round(
        session.peakFatigueScore
      )} peak / ${formatPercent(session.productivityScore)} productive</strong>`;
      historyBlock.appendChild(item);
    });
    this.content.appendChild(historyBlock);

    const recommendationBlock = document.createElement("div");
    recommendationBlock.className = "recommendation";
    recommendationBlock.textContent = recommendation;
    this.content.appendChild(recommendationBlock);
  }

  makeInsightBlock(insight) {
    const block = document.createElement("section");
    block.className = "insight-block";
    const details = insight.details.map((item) => `<li>${item}</li>`).join("");
    block.innerHTML = `<h3>Daily insight</h3><p>${insight.headline}</p><ul>${details}</ul>`;
    return block;
  }

  downloadText() {
    if (!this.currentSummary) return;

    const reportText = this.toText();
    const blob = new Blob([reportText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `fatigue-session-${new Date().toISOString().slice(0, 19)}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  downloadPdf() {
    if (!this.currentSummary) return;

    const pdf = makeSimplePdf(this.toText());
    const blob = new Blob([pdf], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `fatigue-session-${new Date().toISOString().slice(0, 19)}.pdf`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  downloadImageCard() {
    if (!this.currentSummary) return;

    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 520;
    const ctx = canvas.getContext("2d");
    const summary = this.currentSummary;
    const profile = this.currentProfile;

    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#161b22";
    ctx.fillRect(32, 32, 836, 456);
    ctx.fillStyle = "#e6edf3";
    ctx.font = "bold 34px Inter, Arial";
    ctx.fillText("Fatigue Session", 64, 92);
    ctx.font = "20px Inter, Arial";
    ctx.fillStyle = "#8b949e";
    ctx.fillText(`${profile.name} - ${profile.jobType}`, 64, 126);
    ctx.fillStyle = "#22c55e";
    ctx.font = "bold 74px Inter, Arial";
    ctx.fillText(`${Math.round(summary.productivityScore)}%`, 64, 226);
    ctx.font = "18px Inter, Arial";
    ctx.fillStyle = "#e6edf3";
    ctx.fillText("Productivity score", 68, 260);
    ctx.fillText(`Peak fatigue: ${Math.round(summary.peakFatigueScore)}/100`, 64, 322);
    ctx.fillText(`Focus streak: ${formatDuration(summary.focusStreakMs)}`, 64, 358);
    ctx.fillText(`Break compliance: ${formatPercent(summary.breakComplianceRate)}`, 64, 394);
    ctx.fillStyle = "#8b949e";
    ctx.fillText(this.currentInsight.headline, 64, 444);

    canvas.toBlob((blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `fatigue-card-${new Date().toISOString().slice(0, 19)}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    });
  }

  toText() {
    const rows = buildRows(this.currentSummary, this.currentProfile, this.currentEnvironment);
    const recommendation = getRecommendation(
      this.currentSummary,
      this.currentProfile,
      this.currentEnvironment
    );
    const lines = [
      "Blink-Based Fatigue Detector Session Report",
      `Generated: ${new Date().toLocaleString()}`,
      "",
      `Daily insight: ${this.currentInsight.headline}`,
      ...this.currentInsight.details.map((detail) => `- ${detail}`),
      "",
      ...rows.map(([label, value]) => `${label}: ${value}`),
      "",
      `Recommendation: ${recommendation}`,
    ];

    return lines.join("\n");
  }
}

function makeSimplePdf(text) {
  const lines = text
    .split("\n")
    .flatMap((line) => wrapLine(line, 84))
    .slice(0, 48)
    .map(escapePdfText);
  const content = [
    "BT",
    "/F1 11 Tf",
    "50 750 Td",
    "14 TL",
    ...lines.map((line) => `(${line}) Tj T*`),
    "ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];

  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return pdf;
}

function wrapLine(line, maxLength) {
  if (line.length <= maxLength) return [line];
  const words = line.split(" ");
  const lines = [];
  let current = "";

  words.forEach((word) => {
    if (`${current} ${word}`.trim().length > maxLength) {
      lines.push(current);
      current = word;
      return;
    }
    current = `${current} ${word}`.trim();
  });

  if (current) lines.push(current);
  return lines;
}

function escapePdfText(text) {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
