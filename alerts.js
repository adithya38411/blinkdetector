const LEVEL_LABELS = {
  green: "Alert",
  yellow: "Getting Tired",
  red: "DANGER - Take a Break!",
};

// Generates alert sounds, notification events, and red-alert callbacks.
export class AlertManager {
  constructor(options = {}) {
    this.volume = options.volume ?? 0.7;
    this.soundType = options.soundType ?? "alarm";
    this.voiceEnabled = options.voiceEnabled ?? true;
    this.language = options.language ?? "en";
    this.frequency = options.frequency ?? "balanced";
    this.notificationsEnabled = false;
    this.audioContext = null;
    this.masterGain = null;
    this.lastYellowAlert = 0;
    this.lastRedAlarm = 0;
    this.redActive = false;
    this.onRedAlert = options.onRedAlert ?? (() => {});
  }

  // Attempts to unlock Web Audio after a user gesture.
  async unlockAudio() {
    const context = this.getAudioContext();

    if (context?.state === "suspended") {
      try {
        await context.resume();
      } catch (error) {
        console.warn("Audio resume failed", error);
      }
    }
  }

  setVolume(value) {
    this.volume = Math.min(1, Math.max(0, Number(value)));

    if (this.masterGain) {
      this.masterGain.gain.value = this.volume;
    }
  }

  setSoundType(value) {
    this.soundType = value;
  }

  setVoiceEnabled(enabled) {
    this.voiceEnabled = Boolean(enabled);
  }

  setLanguage(value) {
    this.language = value;
  }

  setFrequency(value) {
    this.frequency = value;
  }

  // Requests desktop notification permission when the user enables the setting.
  async setNotificationsEnabled(enabled) {
    if (!enabled) {
      this.notificationsEnabled = false;
      return false;
    }

    if (!("Notification" in window)) {
      this.notificationsEnabled = false;
      return false;
    }

    const permission =
      Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
    this.notificationsEnabled = permission === "granted";
    return this.notificationsEnabled;
  }

  // Reacts to level changes and schedules the level-specific audio cadence.
  update(level, score, metrics = {}) {
    const now = Date.now();

    if (level === "green") {
      this.redActive = false;
      return;
    }

    if (level === "yellow") {
      this.redActive = false;

      if (now - this.lastYellowAlert >= this.getYellowInterval()) {
        this.lastYellowAlert = now;
        this.playYellowCue();
      }

      return;
    }

    if (level === "red") {
      if (!this.redActive) {
        this.redActive = true;
        this.onRedAlert({ score, metrics, label: LEVEL_LABELS.red });
        this.sendNotification(score);
      }

      if (now - this.lastRedAlarm >= this.getRedInterval()) {
        this.lastRedAlarm = now;
        this.playRedCue();
      }
    }
  }

  getAudioContext() {
    if (!this.audioContext) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;

      if (!AudioContext) {
        return null;
      }

      this.audioContext = new AudioContext();
      this.masterGain = this.audioContext.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.audioContext.destination);
    }

    return this.audioContext;
  }

  playYellowCue() {
    if (this.soundType === "voice" && this.voiceEnabled) {
      this.speak(this.getVoiceMessage("yellow"));
      return;
    }

    if (this.soundType === "nature") {
      this.playNatureCue(false);
      return;
    }

    this.playToneSequence([
      { frequency: 660, duration: 0.12, delay: 0, gain: 0.18 },
      { frequency: 880, duration: 0.12, delay: 0.16, gain: 0.16 },
    ]);
  }

  playRedCue() {
    if (this.soundType === "voice" && this.voiceEnabled) {
      this.speak(this.getVoiceMessage("red"));
      this.playToneSequence([
        { frequency: 440, duration: 0.18, delay: 0, gain: 0.26 },
        { frequency: 330, duration: 0.18, delay: 0.22, gain: 0.26 },
      ]);
      return;
    }

    if (this.soundType === "nature") {
      this.playNatureCue(true);
      return;
    }

    if (this.soundType === "beep") {
      this.playToneSequence([
        { frequency: 880, duration: 0.18, delay: 0, gain: 0.28 },
        { frequency: 880, duration: 0.18, delay: 0.26, gain: 0.28 },
        { frequency: 880, duration: 0.18, delay: 0.52, gain: 0.28 },
      ]);
      return;
    }

    this.playToneSequence([
      { frequency: 980, duration: 0.22, delay: 0, gain: 0.34 },
      { frequency: 520, duration: 0.22, delay: 0.26, gain: 0.34 },
      { frequency: 980, duration: 0.22, delay: 0.52, gain: 0.34 },
      { frequency: 520, duration: 0.22, delay: 0.78, gain: 0.34 },
    ]);
  }

  // Builds short oscillator envelopes with Web Audio, avoiding external sound files.
  playToneSequence(notes) {
    const context = this.getAudioContext();

    if (!context || !this.masterGain) {
      return;
    }

    this.unlockAudio();
    const start = context.currentTime;

    notes.forEach((note) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const noteStart = start + note.delay;
      const noteEnd = noteStart + note.duration;

      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(note.frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, note.gain), noteStart + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteEnd);
      oscillator.connect(gain);
      gain.connect(this.masterGain);
      oscillator.start(noteStart);
      oscillator.stop(noteEnd + 0.02);
    });
  }

  playNatureCue(urgent) {
    const base = urgent ? 260 : 330;
    this.playToneSequence([
      { frequency: base, duration: 0.4, delay: 0, gain: urgent ? 0.28 : 0.16 },
      { frequency: base * 1.5, duration: 0.35, delay: 0.18, gain: urgent ? 0.2 : 0.12 },
      { frequency: base * 1.25, duration: 0.45, delay: 0.42, gain: urgent ? 0.18 : 0.1 },
    ]);
  }

  speak(message) {
    if (!("speechSynthesis" in window)) {
      this.playToneSequence([{ frequency: 700, duration: 0.28, delay: 0, gain: 0.24 }]);
      return;
    }

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.volume = this.volume;
    utterance.rate = 0.95;
    utterance.lang = this.getSpeechLang();
    window.speechSynthesis.speak(utterance);
  }

  getYellowInterval() {
    if (this.frequency === "aggressive") return 15_000;
    if (this.frequency === "minimal") return 60_000;
    return 30_000;
  }

  getRedInterval() {
    if (this.frequency === "aggressive") return 3_000;
    if (this.frequency === "minimal") return 10_000;
    return 5_000;
  }

  getSpeechLang() {
    const langs = {
      en: "en-US",
      es: "es-ES",
      fr: "fr-FR",
      hi: "hi-IN",
    };
    return langs[this.language] ?? "en-US";
  }

  getVoiceMessage(level) {
    const messages = {
      en: {
        yellow: "Getting tired. Take a short rest soon.",
        red: "Danger. Take a break now.",
      },
      es: {
        yellow: "Te estas cansando. Toma un descanso pronto.",
        red: "Peligro. Toma un descanso ahora.",
      },
      fr: {
        yellow: "Vous fatiguez. Faites bientot une courte pause.",
        red: "Danger. Faites une pause maintenant.",
      },
      hi: {
        yellow: "आप थक रहे हैं। जल्द ही छोटा ब्रेक लें।",
        red: "खतरा। अभी ब्रेक लें।",
      },
    };
    return (messages[this.language] ?? messages.en)[level];
  }

  sendNotification(score) {
    if (!this.notificationsEnabled || !("Notification" in window)) {
      return;
    }

    if (Notification.permission !== "granted") {
      return;
    }

    new Notification("Fatigue danger alert", {
      body: `Fatigue score ${Math.round(score)}. Take a break now.`,
      silent: true,
    });
  }
}
