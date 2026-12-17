// From the W.O.P.R. extension speech.js, as an ES module.

/**
 * Flat delivery: a voice engine sets the pitch contour across a whole sentence
 * (rising for questions, falling at full stops, stress on key words). The text
 * is walked from the last word back to the first, each word is stripped of the
 * punctuation and capitals that cue intonation, and the list is then reversed
 * so the words come out in their original order.
 *
 * Each token also records the pause that followed it in the original text
 * ("word", "clause" or "sentence"), so pacing survives even though the
 * punctuation itself is removed.
 */
function toFlatTokens(text) {
  const tokens = text
    .replace(/\s*(\.{2,}|…|[–—])\s*/g, ", ") // ellipses and dashes pause like commas
    .replace(/\//g, " ")
    .split(/\s+/);

  const out = [];
  const rank = { word: 0, clause: 1, sentence: 2 };
  let pending = "word"; // pause carried by a stray punctuation token
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    if (!token) continue;
    let pause = /[.!?]["')\]]*$/.test(token) && !/^(\p{L}\.)+$/u.test(token) ? "sentence"
      : /[,;:]["')\]]*$/.test(token) ? "clause"
      : "word";
    if (rank[pending] > rank[pause]) pause = pending;

    // Dotted initialisms ("U.S.", "A.I.") become separate letters, pushed
    // last to first so they come out in the right order after the reverse
    if (/^(\p{L}\.){2,}\p{L}?\.?[,;:!?]*$/u.test(token)) {
      const letters = token.match(/\p{L}/gu);
      const endPause = /[,;:]$/.test(token) ? "clause" : /[!?]$/.test(token) ? "sentence" : "word";
      for (let j = letters.length - 1; j >= 0; j--) {
        out.push({ word: letters[j], pause: j === letters.length - 1 ? (rank[pending] > rank[endPause] ? pending : endPause) : "word" });
      }
      pending = "word";
      continue;
    }

    const word = token
      .toLowerCase() // stops all-caps words being read as acronyms
      .replace(/[^\p{L}\p{N}'%$£&-]/gu, "")
      .replace(/^[-']+|[-']+$/g, "");
    if (word) {
      out.push({ word, pause });
      pending = "word";
    } else {
      // A stray punctuation token ("WAR !") passes its pause to the word before it
      pending = pause;
    }
  }
  return out.reverse();
}

function toFlatWords(text) {
  return toFlatTokens(text).map((t) => t.word);
}

export { toFlatTokens, toFlatWords };
