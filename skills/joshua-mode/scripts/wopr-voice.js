// W.O.P.R. voice: eSpeak NG + backwards splicing, from the W.O.P.R. extension.
// renderSpeech is the extension's own. Changes for the mod runtime, which has
// no browser: the engine is started with the data package's bytes (setEngineData),
// and playSpeech plays a WAV through the mod's $.audio.play instead of Web Audio.

import ESpeakInit from "./engine/espeak-ng.js";
import { toFlatTokens } from "./speech.js";
import { applySpeakerChain } from "./speaker-chain.js";

let engineData = null;
/** Hands in engine/espeak-ng.data (an ArrayBuffer) before the first render. */
export function setEngineData(buf) { engineData = buf; }

const SAMPLE_RATE = 22050;
const PAUSE_MS = { word: 0, clause: 260, sentence: 520 };

let workerPromise = null;
function getWorker() {
  if (!workerPromise) {
    workerPromise = ESpeakInit({
      getPreloadedPackage: () => engineData,
      print: () => {},
      printErr: () => {}
    }).then((m) => new m.eSpeakNGWorker());
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

/** Runs eSpeak on one string. Returns { pcm: Float32Array, words: [{ms, textPos}] }. */
function synthOnce(w, text) {
  const chunks = [];
  const words = [];
  let total = 0;
  w.synthesize(text, (samples, events) => {
    if (samples && samples.length) {
      const f = new Float32Array(samples.length);
      for (let i = 0; i < samples.length; i++) f[i] = samples[i] / 32768;
      chunks.push(f);
      total += f.length;
    }
    for (const e of events) {
      if (e.type === "word") words.push({ ms: e.audio_position, textPos: e.text_position - 1 });
    }
  });
  const pcm = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { pcm.set(c, o); o += c.length; }
  return { pcm, words };
}

/** Cuts leading and trailing silence, keeping a few ms of padding. */
function trimSilence(pcm, padMs = 8) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak === 0) return pcm.subarray(0, 0);
  const thr = peak * 0.02;
  const pad = Math.round((padMs / 1000) * SAMPLE_RATE);
  let s = 0, e = pcm.length - 1;
  while (s < pcm.length && Math.abs(pcm[s]) < thr) s++;
  while (e > s && Math.abs(pcm[e]) < thr) e--;
  return pcm.subarray(Math.max(0, s - pad), Math.min(pcm.length, e + 1 + pad));
}

/** Short fades on a word's edges so splices don't click. */
function fadeEdges(pcm, ms = 4) {
  const out = Float32Array.from(pcm);
  const n = Math.min(Math.round((ms / 1000) * SAMPLE_RATE), Math.floor(out.length / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    out[i] *= g;
    out[out.length - 1 - i] *= g;
  }
  return out;
}

/**
 * "Backwards" delivery, after the film's technique: a sentence is synthesised
 * with its words in reverse order, so whatever stress and contour the engine
 * adds lands on the wrong words. The audio is cut at the engine's word
 * boundaries and the pieces are put back in the right order.
 * Returns one trimmed clip per token, or null if the boundaries don't line up.
 */
/**
 * Synthesises reversed tokens as one utterance. Tokens whose index is in
 * `joinNbsp` follow a non-breaking space instead of a space. Returns the audio,
 * the sample where each token starts, and the indexes the engine gave no
 * word boundary.
 */
function synthReversed(w, reversed, joinNbsp) {
  let text = "";
  const starts = [];
  reversed.forEach((t, k) => {
    if (k) text += joinNbsp.has(k) ? "\u00A0" : " ";
    starts.push(text.length);
    text += t.word;
  });
  const { pcm, words } = synthOnce(w, text);

  // Map each engine word event to the reversed token it starts in
  const cut = new Array(reversed.length).fill(null);
  for (const ev of words) {
    let idx = -1;
    for (let k = 0; k < starts.length; k++) if (starts[k] <= ev.textPos) idx = k;
    if (idx >= 0 && cut[idx] === null) cut[idx] = Math.round((ev.ms / 1000) * SAMPLE_RATE);
  }
  const missing = new Set();
  cut.forEach((c, k) => { if (c === null) missing.add(k); });
  return { pcm, cut, missing };
}

function spliceBackwards(w, sentence) {
  const reversed = sentence.slice().reverse();
  let attempt = synthReversed(w, reversed, new Set());
  // eSpeak reads some word pairs as one word ("we shall" in "game a play we
  // shall") and reports a single boundary for both. A non-breaking space
  // before the word that lost its boundary keeps the pair apart without a
  // pause. It's used only for those spots: everywhere, it upsets long passages.
  if (attempt.missing.size) attempt = synthReversed(w, reversed, attempt.missing);
  if (attempt.missing.size) return null;
  const { pcm, cut } = attempt;

  const clips = [];
  for (let k = 0; k < reversed.length; k++) {
    const end = k + 1 < cut.length ? cut[k + 1] : pcm.length;
    clips.push(trimSilence(pcm.subarray(cut[k], Math.max(cut[k], end))));
  }
  return clips.reverse(); // back to original word order
}

/**
 * eSpeak's pitch setting (0-99) moves the voice in roughly equal Hz steps:
 * measured on the wopr variant, Hz ≈ 0.83 × (pitch + 57). Returns the setting
 * that sits the given number of semitones away from `pitch`.
 */
function pitchOffset(pitch, semitones) {
  if (!semitones) return pitch;
  const p = (pitch + 57) * Math.pow(2, semitones / 12) - 57;
  return Math.max(0, Math.min(99, Math.round(p)));
}

function splitSentences(tokens) {
  const out = [];
  let cur = [];
  for (const t of tokens) {
    cur.push(t);
    if (t.pause === "sentence") { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Renders text to mono PCM at 22.05 kHz.
 * opts: { variant, pitch (0-99), speed (wpm), range (0-99), delivery, wordGap (ms), fall (semitones) }
 * delivery: "backwards" | "word" | "natural"
 * fall: how far the pitch steps down across each sentence, word by word, as in
 * the film's spliced delivery (about 4.5 semitones over "Greetings, Professor
 * Falken."). 0 keeps the sentence level. Not used by "natural".
 * range: with the wopr variant, the pitch movement inside each word. The film
 * voice moves about 1 semitone within a word, which range 40 matches.
 */
export async function renderSpeech(text, opts) {
  const w = await getWorker();
  w.set_voice(`en-gb+${opts.variant || "wopr"}`);
  w.set_rate(opts.speed);
  w.set_pitch(opts.pitch);
  w.set_range(opts.range);

  if (opts.delivery === "natural") {
    return trimSilence(synthOnce(w, text).pcm, 40);
  }

  const gap = Math.round((opts.wordGap / 1000) * SAMPLE_RATE);
  const tokens = toFlatTokens(text);
  const pieces = [];
  let length = 0;
  const push = (clip, pauseKind) => {
    const c = fadeEdges(clip);
    const silence = gap + Math.round((PAUSE_MS[pauseKind] / 1000) * SAMPLE_RATE);
    pieces.push([c, silence]);
    length += c.length + silence;
  };

  // In backwards delivery the engine's own falling sentence contour lands on
  // the reversed words, so it comes out as a rise: about 0.11 semitones per
  // point of pitch range, measured on the wopr variant. Adding that back makes
  // `fall` the fall you actually hear, whichever delivery is used.
  const fall = Math.max(0, Number(opts.fall) || 0)
    + (opts.delivery === "backwards" ? 0.11 * Math.max(0, Number(opts.range) || 0) : 0);
  for (const sentence of splitSentences(tokens)) {
    // Each word's pitch setting: a straight fall from +fall/2 to -fall/2
    // semitones, rounded to at most 5 levels (whole semitones for falls up to 4)
    // so a sentence needs no more than 5 renders
    const n = sentence.length;
    const step = Math.max(1, fall / 4);
    const level = sentence.map((_, i) => (n > 1 && fall > 0 ? Math.round((fall * (0.5 - i / (n - 1))) / step) * step : 0));
    const byLevel = new Map();
    const clipsAt = (lv) => {
      if (!byLevel.has(lv)) {
        w.set_pitch(pitchOffset(opts.pitch, lv));
        byLevel.set(lv, opts.delivery === "backwards" ? spliceBackwards(w, sentence) : null);
      }
      return byLevel.get(lv);
    };
    sentence.forEach((t, i) => {
      const clips = clipsAt(level[i]);
      // Word mode, or a fallback when the engine's word boundaries didn't line up
      if (!clips) w.set_pitch(pitchOffset(opts.pitch, level[i]));
      const clip = clips ? clips[i] : trimSilence(synthOnce(w, t.word).pcm);
      push(clip, t.pause);
    });
  }
  w.set_pitch(opts.pitch);

  const out = new Float32Array(length);
  let o = 0;
  for (const [c, silence] of pieces) { out.set(c, o); o += c.length + silence; }
  return out;
}

// ---------- playback with the period audio chain ----------
// The extension builds its speaker chain from Web Audio nodes, which the mod
// runtime doesn't have; speaker-chain.js is the same chain in plain JavaScript,
// applied before the clip is handed to $.audio.play.

let current = null;

/** 16-bit mono WAV of the PCM, base64. */
export function pcmToWavBase64(pcm) {
  const n = pcm.length;
  const bytes = new Uint8Array(44 + n * 2);
  const v = new DataView(bytes.buffer);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) bytes[o + i] = t.charCodeAt(i); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const x = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true);
  }
  return bytesToBase64(bytes);
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes) {
  const parts = [];
  for (let start = 0; start < bytes.length; start += 0x6000) {
    const end = Math.min(bytes.length, start + 0x6000);
    let out = "";
    for (let i = start; i < end; i += 3) {
      const a = bytes[i], b = i + 1 < end ? bytes[i + 1] : 0, c = i + 2 < end ? bytes[i + 2] : 0;
      const t = (a << 16) | (b << 8) | c;
      out += B64[t >> 18] + B64[(t >> 12) & 63] + (i + 1 < end ? B64[(t >> 6) & 63] : "=") + (i + 2 < end ? B64[t & 63] : "=");
    }
    parts.push(out);
  }
  return parts.join("");
}

export function base64ToBytes(s) {
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) map[B64.charCodeAt(i)] = i;
  s = s.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const t = (map[s.charCodeAt(i)] << 18) | (map[s.charCodeAt(i + 1)] << 12) |
      ((i + 2 < s.length ? map[s.charCodeAt(i + 2)] : 0) << 6) | (i + 3 < s.length ? map[s.charCodeAt(i + 3)] : 0);
    out[o++] = t >> 16;
    if (i + 2 < s.length) out[o++] = (t >> 8) & 255;
    if (i + 3 < s.length) out[o++] = t & 255;
  }
  return out.subarray(0, o);
}

/**
 * Plays PCM through the effects chain. Resolves when it ends or is stopped.
 *
 * On macOS it plays with afplay: the WAV is decoded into the plugin's data
 * folder and afplay is run as a child, which Stop kills. $.audio.play with the
 * bytes returned without sound in a session the desktop app hosts, so it is
 * only the fallback, for when afplay can't start.
 */
export function playSpeech(pcm, effects = 0.5, $) {
  stopSpeech();
  if (!pcm.length) return Promise.resolve();
  // effects 0 = the raw eSpeak output, no processing at all
  pcm = applySpeakerChain(pcm, effects, SAMPLE_RATE);
  const stop = new AbortController();
  const me = { stop, child: null, kill: null };
  current = me;
  const b64 = pcmToWavBase64(pcm);
  return playWithAfplay($, b64, me)
    .catch((err) => {
      if (stop.signal.aborted) return;
      // No afplay (not macOS): try the engine's own player
      if (err && err.code === "no-afplay") {
        return $.audio.play({ base64: b64, mime: "audio/wav" }, { signal: stop.signal })
          .catch((e) => { if (!stop.signal.aborted) throw e; });
      }
      throw err;
    })
    .finally(() => { if (current === me) current = null; });
}

let clipCount = 0;

async function playWithAfplay($, b64, me) {
  const env = await $.process.hookEnv();
  const dir = env.CLAUDE_PLUGIN_DATA;
  if (!dir) throw Object.assign(new Error("no plugin data folder"), { code: "no-afplay" });
  // Alternate two files so the next clip never overwrites the one playing
  const wav = `${dir}/speech-${clipCount++ % 2}.wav`;
  let decoded;
  try {
    decoded = await $.process.run(["/usr/bin/base64", "-D", "-o", wav], { stdin: b64, timeoutMs: 30000 });
  } catch {
    throw Object.assign(new Error("base64 could not run"), { code: "no-afplay" });
  }
  if (decoded.exitCode !== 0) throw new Error(`could not write the clip: ${decoded.stderr.trim()}`);
  if (me.stop.signal.aborted) return;
  me.kill = () => $.process.run(["/usr/bin/pkill", "-f", `afplay ${wav}`], { timeoutMs: 5000 });
  const child = $.process.spawn({ argv: ["/usr/bin/afplay", wav] });
  me.child = child;
  try {
    for await (const piece of child) {
      if (me.stop.signal.aborted) break;
      void piece;
    }
  } catch (err) {
    if (me.stop.signal.aborted) return;
    throw Object.assign(new Error(`afplay could not start: ${String(err && err.message || err)}`), { code: "no-afplay" });
  }
}

export function stopSpeech() {
  if (current) {
    const { stop, child, kill } = current;
    current = null;
    stop.abort();
    // Leaving the stream kills afplay; pkill on the clip's own path backs it up
    if (child && typeof child.return === "function") Promise.resolve().then(() => child.return(undefined)).catch(() => {});
    if (kill) Promise.resolve().then(kill).catch(() => {});
  }
}

export async function warmUp() {
  await getWorker();
}

/** Renders PCM through the effects chain offline (for exporting a WAV). */
export async function renderWithEffects(pcm, effects = 0.5) {
  return applySpeakerChain(pcm, effects, SAMPLE_RATE);
}

export const WOPR_SAMPLE_RATE = SAMPLE_RATE;
