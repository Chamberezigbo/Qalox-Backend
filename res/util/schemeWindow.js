/**
 * Chooses the part of a scheme of work the AI is shown for ONE lesson.
 *
 * A scheme of work is stored as one block of text, so the only way to find
 * "Week 5" in it is to search for it. The older helper in GeminiTextService
 * (buildContextExcerpt) looked for the topic only, and when the topic was not
 * found in a long scheme it quietly sent the FIRST part of the scheme: the
 * opening weeks, whatever week the teacher had asked for. That is how a note for
 * Week 7 could end up holding Week 1's material.
 *
 * This one looks for the week first, then the sub-topic, then the topic, keeps
 * some text before the match so the row or heading above it survives, and says
 * whether it found anything at all, so the caller can warn instead of guessing.
 */

const DEFAULT_MAX_CHARS = 30000;

/** Text kept before the match, so the column headings / week label above a row survive. */
const LEAD_CHARS = 2000;

const MIN_NEEDLE_CHARS = 3;

// Spaces between the word "Week" and its number are bounded: text from a PDF can hold thousands of them in a row, and
// an unbounded pair of \s* around an optional character makes the search take time that grows with the SQUARE of the run.
const GAP = "\\s{0,12}";

/** Whether `at` is where a line begins, allowing for a table bar, bullet or heading mark before it. Looks back a short way only. */
function beginsLine(text, at) {
  const from = Math.max(0, at - 80);
  const before = text.slice(from, at);
  const lineBreak = before.lastIndexOf("\n");
  if (lineBreak === -1 && from > 0) return false;
  return /^[\s|*#>\u2022-]*$/.test(before.slice(lineBreak + 1));
}

/**
 * Where "Week 5", "Wk 5", "Weeks 4-6" or "5th week" start in the text, with how each was written:
 * `direct` when the week is named on its own ("Week 5"), not as part of a range ("Weeks 1-13"); `lineStart` when
 * it begins its line, as a row label or a heading does, rather than sitting in a sentence ("see Week 5").
 *
 * @returns {Array<{ at: number, direct: boolean, lineStart: boolean }>} in the order they appear
 */
function findWeekHits(text, weekNumber) {
  const n = Number(weekNumber);
  if (!Number.isInteger(n) || n < 1) return [];

  const hits = new Map();
  const add = (at, direct) => {
    const lineStart = beginsLine(text, at);
    const known = hits.get(at);
    // Written both ways at one place (a range pattern also finds "Week 5-5"): it counts as the stronger.
    if (!known || direct) hits.set(at, { at, direct: Boolean(known?.direct) || direct, lineStart });
  };

  const direct = [
    new RegExp(`\\b(?:week|wk)s?\\.?${GAP}[-:#]?${GAP}0*${n}(?!\\d)`, "gi"),
    new RegExp(`\\b${n}(?:st|nd|rd|th)\\s{1,12}week\\b`, "gi"),
  ];
  for (const pattern of direct) {
    for (const match of text.matchAll(pattern)) add(match.index, true);
  }

  // "Weeks 3-4" holds week 4 too, but the pattern above only sees the 3.
  const range = new RegExp(`\\b(?:weeks?|wks?)\\.?${GAP}(\\d{1,2})${GAP}(?:-|\\u2013|\\u2014|to|&|and)${GAP}(\\d{1,2})(?!\\d)`, "gi");
  for (const match of text.matchAll(range)) {
    const from = Number(match[1]);
    const to = Number(match[2]);
    if (from <= n && n <= to) add(match.index, false);
  }

  return [...hits.values()].sort((a, b) => a.at - b.at);
}

/** Where "Week 5", "Wk 5", "Weeks 4-6" or "5th week" start in the text, in order. */
function findWeekIndexes(text, weekNumber) {
  return findWeekHits(text, weekNumber).map((hit) => hit.at);
}

/**
 * The mention of the week that is most likely the row itself, when nothing else says where to look. The first mention
 * is often a heading ("Weeks 1-13") or a cross-reference ("see Week 7"), and the window would be cut around that.
 * A label that starts its line comes first, and a week named on its own before one inside a range.
 */
function bestWeekHit(hits) {
  const rank = (hit) => (hit.lineStart ? 0 : 2) + (hit.direct ? 0 : 1);
  return hits.reduce((best, hit) => (rank(hit) < rank(best) ? hit : best));
}

/** Whether the scheme labels its rows by week at all. When it does not, a week number can prove nothing. */
function schemeMentionsWeeks(schemeText) {
  return new RegExp(`\\b(?:weeks?|wks?)\\.?${GAP}[-:#]?${GAP}\\d`, "i").test(String(schemeText || ""));
}

function indexOfNeedle(lowerText, needle) {
  const n = String(needle || "").trim().toLowerCase();
  if (n.length < MIN_NEEDLE_CHARS) return -1;
  return lowerText.indexOf(n);
}

/**
 * @param {string} schemeText the scheme's extracted text
 * @param {object} [lesson]
 * @param {number} [lesson.weekNumber]
 * @param {string} [lesson.topic]
 * @param {string} [lesson.subTopic]
 * @param {number} [lesson.maxChars]
 * @returns {{ text: string, located: boolean, truncated: boolean }}
 *   located: the lesson's week, sub-topic or topic was found (always true when the whole scheme fits)
 *   truncated: the scheme was longer than maxChars, so only a window of it is returned
 */
function buildSchemeWindow(schemeText, { weekNumber, topic, subTopic, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const text = String(schemeText || "").trim();
  if (!text) return { text: "", located: false, truncated: false };
  if (text.length <= maxChars) return { text, located: true, truncated: false };

  const lower = text.toLowerCase();
  const subTopicAt = indexOfNeedle(lower, subTopic);
  const topicAt = indexOfNeedle(lower, topic);
  const textAnchor = subTopicAt !== -1 ? subTopicAt : topicAt;

  let anchor = -1;
  const weekHits = findWeekHits(text, weekNumber);
  if (weekHits.length) {
    // A scheme often names a week twice (a contents line, then the real row). When the
    // topic is also known, take the week mention closest to where the topic is; otherwise
    // the one that looks most like the row itself.
    anchor =
      textAnchor !== -1
        ? weekHits.reduce((best, hit) => (Math.abs(hit.at - textAnchor) < Math.abs(best.at - textAnchor) ? hit : best)).at
        : bestWeekHit(weekHits).at;
  } else if (textAnchor !== -1) {
    anchor = textAnchor;
  }

  if (anchor === -1) {
    return { text: text.slice(0, maxChars), located: false, truncated: true };
  }

  // Use the whole allowance: when the match is near the end, slide the window back.
  const start = Math.max(0, Math.min(anchor - LEAD_CHARS, text.length - maxChars));
  return { text: text.slice(start, start + maxChars), located: true, truncated: true };
}

module.exports = { buildSchemeWindow, findWeekIndexes, findWeekHits, schemeMentionsWeeks, DEFAULT_MAX_CHARS };
