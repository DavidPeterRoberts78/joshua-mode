// Joshua Mode: renders text as a WAV in the W.O.P.R. voice.
// Usage: node say.mjs <input.txt | -> <output.wav>
// Same engine, voice and speaker chain as the wopr-reader mod.
process.type = "renderer"; // the engine build refuses to start under Node otherwise
import fs from "node:fs";

const here = new URL("./", import.meta.url).pathname;
const v = await import(here + "wopr-voice.js");
const data = fs.readFileSync(here + "engine/espeak-ng.data");
v.setEngineData(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));

const VOICE = { variant: "wopr", delivery: "backwards", pitch: 26, range: 40, fall: 4.5, speed: 145, wordGap: 90 };
const EFFECTS = 0.5;

const [inp, out] = process.argv.slice(2);
if (!inp || !out) { console.error("usage: node say.mjs <input.txt|-> <output.wav>"); process.exit(2); }
const raw = fs.readFileSync(inp === "-" ? 0 : inp, "utf8");

// Text preparation, as the reader does it
const text = raw
  .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, " ")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/https?:\/\/\S+/g, "link")
  .replace(/[*#_`~>\[\]|]/g, "")
  .replace(/W\.?O\.?P\.?R\.?/gi, "WHOPPER")
  .replace(/\s+/g, " ")
  .trim();
if (!text) { console.error("nothing to say"); process.exit(1); }

// Render in chunks of about 280 characters, joined by a sentence pause
const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
const chunks = []; let cur = "";
for (const s of sentences) {
  if (cur && (cur + s).length > 280) { chunks.push(cur.trim()); cur = ""; }
  cur += s;
}
if (cur.trim()) chunks.push(cur.trim());

const gap = Math.round(0.52 * v.WOPR_SAMPLE_RATE);
const parts = [];
for (const c of chunks) parts.push(await v.renderSpeech(c, VOICE));
const total = parts.reduce((n, p) => n + p.length + gap, 0);
const pcm = new Float32Array(total);
let o = 0;
for (const p of parts) { pcm.set(p, o); o += p.length + gap; }

const fx = await v.renderWithEffects(pcm, EFFECTS);
fs.writeFileSync(out, Buffer.from(v.pcmToWavBase64(fx), "base64"));
console.log(`ok ${(fx.length / v.WOPR_SAMPLE_RATE).toFixed(1)}s ${out}`);
