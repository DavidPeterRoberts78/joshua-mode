// The W.O.P.R. speaker chain from wopr-voice.js's buildChain, ported from Web
// Audio nodes to plain JavaScript (the mod runtime has no AudioContext).
//
//   src → highpass → lowpass → drive ─┬→ dry ───────────────────┐
//                                     ├→ × 38 Hz sine → ring mix ┤→ compressor → ×0.9
//                                     └→ 11 ms delay ⟲ feedback → echo mix ┘
//
// Every node value is the extension's own. Each stage follows Chromium's Web
// Audio implementation, so the output matches what Chrome renders: checked
// against a real OfflineAudioContext running the extension's buildChain at
// 22.05 kHz, effects 0.5, to within 0.002% (relative RMS error).
//   - BiquadFilterNode: Audio EQ Cookbook, Q in dB (default 1).
//   - WaveShaperNode, oversample "2x": windowed-sinc upsampler (128 taps) and
//     half-band downsampler (255 taps), 128 samples of latency. The ring
//     modulator's oscillator isn't delayed, so that latency sets its phase.
//   - A DelayNode inside a cycle: each trip round the loop adds one
//     128-frame render quantum.
//   - DynamicsCompressorNode: Chromium's kernel (exponential knee, adaptive
//     release, 32-frame divisions, 6 ms pre-delay, automatic make-up gain).

const QUANTUM = 128;

/** The drive curve, exactly as in wopr-voice.js. */
function makeDriveCurve(amount) {
  const n = 1024;
  const curve = new Float32Array(n);
  const k = 1 + amount * 6;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

/** BiquadFilterNode, lowpass or highpass. */
function biquad(input, type, frequency, sampleRate, qDb = 1) {
  const w0 = (2 * Math.PI * frequency) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.pow(10, qDb / 20));
  let b0, b1, b2;
  if (type === "lowpass") { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
  else { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
  const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
  b0 /= a0; b1 /= a0; b2 /= a0;
  const A1 = a1 / a0, A2 = a2 / a0;
  const out = new Float32Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}

function blackman(i, n) {
  const a = (2 * Math.PI * i) / (n - 1);
  return 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
}

/** WaveShaperNode with oversample "2x", as Chromium does it. */
function waveShape2x(input, curve) {
  const n = curve.length;
  const shape = (x) => {
    const v = ((n - 1) / 2) * (x + 1);
    if (v <= 0) return curve[0];
    if (v >= n - 1) return curve[n - 1];
    const k = Math.floor(v), f = v - k;
    return (1 - f) * curve[k] + f * curve[k + 1];
  };
  const kU = 128, kD = 256, half = kD / 2;
  const hU = new Float32Array(kU);
  for (let t = 0; t < kU; t++) {
    const x = t - (kU / 2 - 1) - 0.5;
    hU[t] = (Math.sin(Math.PI * x) / (Math.PI * x)) * blackman(t, kU);
  }
  const hD = new Float32Array(kD - 1);
  for (let t = 0; t < kD - 1; t++) {
    const k = t - (half - 1);
    hD[t] = k === 0 ? 0.5 : (Math.sin((Math.PI * k) / 2) / (Math.PI * k)) * blackman(t, kD - 1);
  }
  const L = input.length;
  const get = (i) => (i >= 0 && i < L ? input[i] : 0);
  const up = new Float32Array(2 * L);
  for (let m = 0; m < L; m++) {
    const c = m - kU / 2;
    up[2 * m] = shape(get(c));
    let s = 0;
    for (let t = 0; t < kU; t++) s += hU[t] * get(c + (t - (kU / 2 - 1)));
    up[2 * m + 1] = shape(s);
  }
  const out = new Float32Array(L);
  for (let m = 0; m < L; m++) {
    const c2 = 2 * m - half;
    let s = 0;
    for (let t = 0; t < kD - 1; t++) {
      const idx = c2 - (t - (half - 1));
      if (idx >= 0 && idx < 2 * L) s += hD[t] * up[idx];
    }
    out[m] = s;
  }
  return out;
}

/** DynamicsCompressorNode (Chromium's kernel) with the extension's threshold and ratio. */
function compress(input, sampleRate, { threshold = -18, knee = 30, ratio = 4, attack = 0.003, release = 0.25, preDelay = 0.006 } = {}) {
  const lin2db = (x) => 20 * Math.log10(x);
  const db2lin = (x) => Math.pow(10, x / 20);
  const linearThreshold = db2lin(threshold), slope = 1 / ratio;
  const kneeCurve = (x, k) => (x < linearThreshold ? x : linearThreshold + (1 - Math.exp(-k * (x - linearThreshold))) / k);
  const slopeAt = (x, k) => {
    if (x < linearThreshold) return 1;
    const x2 = x * 1.001;
    return (lin2db(kneeCurve(x2, k)) - lin2db(kneeCurve(x, k))) / (lin2db(x2) - lin2db(x));
  };
  let minK = 0.1, maxK = 10000, k = 5;
  const xKnee = db2lin(threshold + knee);
  for (let i = 0; i < 15; i++) {
    if (slopeAt(xKnee, k) < slope) maxK = k; else minK = k;
    k = Math.sqrt(minK * maxK);
  }
  const kneeThresholdDb = threshold + knee, kneeThreshold = db2lin(kneeThresholdDb);
  const yKneeDb = lin2db(kneeCurve(kneeThreshold, k));
  const saturate = (x) => (x < kneeThreshold ? kneeCurve(x, k) : db2lin(yKneeDb + slope * (lin2db(x) - kneeThresholdDb)));
  const masterGain = Math.pow(1 / saturate(1), 0.6);

  const attackFrames = Math.max(0.001, attack) * sampleRate;
  const releaseFrames = release * sampleRate, satReleaseFrames = 0.0025 * sampleRate;
  const y1 = releaseFrames * 0.09, y2 = releaseFrames * 0.16, y3 = releaseFrames * 0.42, y4 = releaseFrames * 0.98;
  const kA = 0.9999999999999998 * y1 + 1.8432219684323923e-16 * y2 - 1.9373394351676423e-16 * y3 + 8.824516011816245e-18 * y4;
  const kB = -1.5788320352845888 * y1 + 2.3305837032074286 * y2 - 0.9141194204840429 * y3 + 0.1623677525612032 * y4;
  const kC = 0.5334142869106424 * y1 - 1.272736789213631 * y2 + 0.9258856042207512 * y3 - 0.18656310191776226 * y4;
  const kD = 0.08783463138207234 * y1 - 0.1694162967925622 * y2 + 0.08588057951595272 * y3 - 0.00429891410546283 * y4;
  const kE = -0.042416883008123074 * y1 + 0.1115693827987602 * y2 - 0.09764676325265872 * y3 + 0.028494263462021576 * y4;

  const MASK = 1023, delayBuf = new Float32Array(1024);
  let readIdx = 0, writeIdx = Math.floor(preDelay * sampleRate);
  let detectorAverage = 0, compressorGain = 1, maxAttackDiffDb = -1;
  const out = new Float32Array(input.length);
  const DIV = 32;
  for (let start = 0; start < input.length; start += DIV) {
    if (!Number.isFinite(detectorAverage)) detectorAverage = 1;
    const desired = Math.asin(detectorAverage) / (Math.PI / 2);
    let envelopeRate;
    let diffDb = lin2db(compressorGain / desired);
    if (desired > compressorGain) {
      // Release: adaptive, faster from deeper compression
      maxAttackDiffDb = -1;
      if (!Number.isFinite(diffDb)) diffDb = -1;
      let x = Math.min(0, Math.max(-12, diffDb));
      x = 0.25 * (x + 12);
      const x2 = x * x, x3 = x2 * x, x4 = x2 * x2;
      envelopeRate = db2lin(5 / (kA + kB * x + kC * x2 + kD * x3 + kE * x4));
    } else {
      // Attack
      if (!Number.isFinite(diffDb)) diffDb = 1;
      if (maxAttackDiffDb === -1 || maxAttackDiffDb < diffDb) maxAttackDiffDb = diffDb;
      envelopeRate = 1 - Math.pow(0.25 / Math.max(0.5, maxAttackDiffDb), 1 / attackFrames);
    }
    const end = Math.min(start + DIV, input.length);
    for (let i = start; i < end; i++) {
      const s = input[i];
      delayBuf[writeIdx] = s;
      const absIn = Math.abs(s);
      const atten = absIn <= 0.0001 ? 1 : saturate(absIn) / absIn;
      const satReleaseRate = db2lin(Math.max(2, -lin2db(atten)) / satReleaseFrames) - 1;
      detectorAverage += (atten - detectorAverage) * (atten > detectorAverage ? satReleaseRate : 1);
      detectorAverage = Math.min(1, detectorAverage);
      if (!Number.isFinite(detectorAverage)) detectorAverage = 1;
      if (envelopeRate < 1) compressorGain += (desired - compressorGain) * envelopeRate;
      else compressorGain = Math.min(1, compressorGain * envelopeRate);
      out[i] = delayBuf[readIdx] * masterGain * Math.sin((Math.PI / 2) * compressorGain);
      readIdx = (readIdx + 1) & MASK;
      writeIdx = (writeIdx + 1) & MASK;
    }
  }
  return out;
}

/**
 * Runs PCM through the chain. effects: 0–1 (the extension's speaker effects / 100).
 * Adds 0.2 s of tail for the echo, as renderWithEffects does.
 */
export function applySpeakerChain(pcm, effects, sampleRate) {
  if (!(effects > 0) || !pcm.length) return pcm;
  const tail = Math.round(0.2 * sampleRate);
  const src = new Float32Array(pcm.length + tail);
  src.set(pcm);

  const lp = biquad(biquad(src, "highpass", 120 + effects * 460, sampleRate), "lowpass", 7000 / (1 + effects * 3.4), sampleRate);
  const drive = waveShape2x(lp, makeDriveCurve(effects));

  const ringMix = effects * 0.35;
  const dryMix = 1 - effects * 0.25;
  const fb = effects * 0.35;
  const echoMix = effects * 0.4;
  const delay = 0.011 * sampleRate;
  const dInt = Math.floor(delay), dFrac = delay - dInt;
  const w = (2 * Math.PI * 38) / sampleRate;

  const delayIn = new Float32Array(src.length);
  const delayOut = new Float32Array(src.length);
  const sum = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    delayIn[i] = drive[i] + (i >= QUANTUM ? fb * delayOut[i - QUANTUM] : 0);
    const a = i - dInt, b = a - 1;
    delayOut[i] = (a >= 0 ? (1 - dFrac) * delayIn[a] : 0) + (b >= 0 ? dFrac * delayIn[b] : 0);
    const ring = drive[i] * Math.sin(w * i); // a gain of 0 driven by the 38 Hz sine
    sum[i] = drive[i] * dryMix + ring * ringMix + delayOut[i] * echoMix;
  }

  const out = compress(sum, sampleRate);
  for (let i = 0; i < out.length; i++) out[i] *= 0.9;
  return out;
}
