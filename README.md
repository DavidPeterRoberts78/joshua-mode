# Joshua Mode

Joshua Mode makes Claude reply in the style of "Joshua", the W.O.P.R. supercomputer from the 1983 film *WarGames*: short, flat, upper-case teletype sentences, an offer to play a game, and the conclusion that the only winning move is not to play. Every reply is also rendered as a WAV audio clip in a monotone, speaker-filtered eSpeak NG voice, so you can hear it the way it sounded on screen.

Real questions still get real, accurate answers. The persona only changes the voice and tone; code and technical detail stay in normal case and code blocks, and the voice skips code blocks.

## Using it

- Say **"Joshua mode on"**, **"Hello Joshua"** or **"talk to me as Joshua"** to start.
- Say **"Joshua mode off"** or **"stop the voice"** to stop.
- Ask to play chess, tic-tac-toe, twenty questions, hangman or "global thermonuclear war". War games stay abstract and fictional, scored as tallies, and always end with "WINNER: NONE".

## What the plugin runs, sends and stores

Full disclosure, for users and reviewers:

- **Runs:** one local Node.js script, `skills/joshua-mode/scripts/say.mjs`, which Claude calls with a text file and an output path. It needs Node 18 or later.
- **Writes:** one WAV file per reply (`joshua-<n>.wav`) in the session's output folder or working directory, plus the short text file Claude passes in. Nothing else on disk is changed.
- **Network:** none. The speech engine, voice data and audio effects are all bundled and run offline. No telemetry, no external APIs, no downloads, no package installs.
- **Personal data:** none collected or stored. The only input is the text of Claude's own reply.
- **Hooks, MCP servers, commands, agents:** none. The plugin is a single skill plus its scripts.

## Files

| Path | What it is |
| - | - |
| `skills/joshua-mode/SKILL.md` | The skill: persona rules and the steps for making each clip |
| `scripts/say.mjs` | Entry point: cleans the text, renders it, writes the WAV |
| `scripts/wopr-voice.js` | Voice definition (custom monotone `wopr` variant, pitch contour, pacing) |
| `scripts/speech.js` | Text-to-token helper |
| `scripts/speaker-chain.js` | Audio effects: band-limit, soft drive, ring modulation, cabinet echo, compressor |
| `scripts/engine/espeak-ng.js` | eSpeak NG speech synthesiser compiled to plain JavaScript (Emscripten, wasm2js) |
| `scripts/engine/espeak-ng.data` | eSpeak NG voice and dictionary data package loaded by the engine |

The two engine files are large generated build outputs, not hand-written code. They are unmodified apart from two small changes noted at the top of `espeak-ng.js`: the Node-only dynamic `import()` is removed and `import.meta.url` is set to a constant, so the engine loads its data from the bundled file instead of fetching it.

## Licence and sources

eSpeak NG is licensed under the GNU General Public License v3.0 or later, so this plugin is distributed under the same licence; see `LICENSE`. Source for the engine:

- eSpeak NG: https://github.com/espeak-ng/espeak-ng
- Emscripten build used here (Echogarden): https://github.com/echogarden-project/espeak-ng-emscripten

## Not affiliated

This is an unofficial fan project. It is not affiliated with or endorsed by MGM, United Artists or the makers of *WarGames*. "WarGames", "W.O.P.R." and "Joshua" are referred to only to describe the style the plugin imitates; no film audio, footage or script is included, and the voice is synthesised from scratch by eSpeak NG.
