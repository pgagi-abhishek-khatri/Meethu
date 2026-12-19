import logger from "./logger";
import { getSettings } from "../stores/settingsStore";

// Meethu's chirps: short pitch sweeps, kept under ~3.6 kHz and quiet so they are never shrill.
// Each cue is a list of { from, to, at, dur } in Hz / seconds (at = offset from the cue start).
const CUES = {
  start: [
    { from: 1900, to: 3200, at: 0, dur: 0.055 },
    { from: 2200, to: 3600, at: 0.085, dur: 0.06 },
  ],
  stop: [
    { from: 3000, to: 1800, at: 0, dur: 0.07 },
    { from: 1600, to: 1500, at: 0.095, dur: 0.04 },
  ],
  // Calendar meeting prompts: a soft three-note trill.
  prompt: [0, 0.06, 0.12].map((at) => ({ from: 2400, to: 3000, at, dur: 0.035, gain: 0.07 })),
};
const ATTACK_SECONDS = 0.008;
const DEFAULT_GAIN = 0.09;
const MIN_GAIN = 0.0001;

let audioContext = null;

const getAudioContext = () => {
  if (typeof window === "undefined") {
    return null;
  }

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) {
    return null;
  }

  if (!audioContext || audioContext.state === "closed") {
    audioContext = new AudioContextCtor();
  }

  return audioContext;
};

export const resumeContextIfNeeded = async () => {
  try {
    const context = getAudioContext();
    if (!context) {
      return null;
    }

    if (context.state === "suspended") {
      await context.resume();
    }

    return context.state === "running" ? context : null;
  } catch (error) {
    logger.debug(
      "Failed to initialize dictation cue audio context",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
    return null;
  }
};

const scheduleChirp = (context, { from, to, dur, gain = DEFAULT_GAIN }, startTime) => {
  const oscillator = context.createOscillator();
  const gainNode = context.createGain();
  const stopTime = startTime + dur;

  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(from, startTime);
  oscillator.frequency.exponentialRampToValueAtTime(to, stopTime);

  gainNode.gain.setValueAtTime(MIN_GAIN, startTime);
  gainNode.gain.linearRampToValueAtTime(gain, startTime + ATTACK_SECONDS);
  gainNode.gain.exponentialRampToValueAtTime(MIN_GAIN, stopTime);

  oscillator.connect(gainNode);
  gainNode.connect(context.destination);

  oscillator.start(startTime);
  oscillator.stop(stopTime + 0.01);
};

const isEnabled = () => getSettings().audioCuesEnabled;

const playCue = async (chirps) => {
  try {
    if (!isEnabled()) return;

    const context = await resumeContextIfNeeded();
    if (!context) {
      return;
    }

    const baseTime = context.currentTime + 0.005;
    chirps.forEach((chirp) => scheduleChirp(context, chirp, baseTime + chirp.at));
  } catch (error) {
    logger.debug(
      "Failed to play dictation cue",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
  }
};

export const playStartCue = () => playCue(CUES.start);

export const playStopCue = () => playCue(CUES.stop);

export const playPromptCue = () => playCue(CUES.prompt);
