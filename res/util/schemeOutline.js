"use strict";

/**
 * The weeks and topics a scheme of work lists, read from its text, so a teacher can tick the topics an
 * examination covers instead of typing them.
 *
 * A scheme is whatever the school uploaded, so this reads the two layouts schemes almost always use and
 * gives up quietly on anything else (the teacher can then type topics): lines that start with a week
 * ("Week 3: Fractions", "WEEK 3 - Fractions"), and table rows that start with the week number
 * ("| 3 | Fractions | ..."). Weeks for revision, examinations and breaks are not topics.
 */

const MAX_TOPICS = 40;
const MAX_CHARS = 120;
const NOT_A_TOPIC = /^(?:revision|re-?vision|examinations?|exams?|mid[\s-]*term|midterm|test|tests|holiday|break|end of term|resumption|public holiday)\b/i;

const tidy = (s) =>
  String(s)
    .replace(/\s+/g, " ")
    .replace(/^[\s:.\-–—|)]+/, "")
    .replace(/[\s|:;.,\-–—]+$/, "")
    .trim();

/** "Fractions | Adding fractions | ..." keeps the first cell; a long sentence is cut at a clean place. */
function firstPart(rest) {
  const cell = rest.split("|").map(tidy).find(Boolean) ?? "";
  if (cell.length <= MAX_CHARS) return cell;
  const cut = cell.slice(0, MAX_CHARS);
  const at = Math.max(cut.lastIndexOf(";"), cut.lastIndexOf(","), cut.lastIndexOf(" "));
  return tidy(at > 40 ? cut.slice(0, at) : cut);
}

/**
 * @param {string} text the scheme's extracted text
 * @returns {Array<{ week: number, topic: string }>} in the order the scheme lists them, one per topic
 */
function extractSchemeTopics(text) {
  const out = [];
  const seen = new Set();
  const push = (week, raw) => {
    const topic = firstPart(raw);
    if (topic.length < 3 || NOT_A_TOPIC.test(topic)) return;
    const key = topic.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ week, topic });
  };

  for (const line of String(text || "").split(/\r?\n/)) {
    if (out.length >= MAX_TOPICS) break;
    // "Week 3: Fractions", "WEEK 3 - Fractions", "Wk 3. Fractions", "| Week 3 | Fractions |"
    const week = /^[\s|*#>•-]*(?:week|wk)\s*(\d{1,2})\b\s*(?:[:.\-–—|)]\s*|\s+)(.+)$/i.exec(line);
    if (week) {
      push(Number(week[1]), week[2]);
      continue;
    }
    // "| 3 | Fractions | ..."
    const row = /^\s*\|?\s*(\d{1,2})\s*\|\s*([^|].*)$/.exec(line);
    if (row && Number(row[1]) >= 1 && Number(row[1]) <= 40) push(Number(row[1]), row[2]);
  }
  return out;
}

module.exports = { extractSchemeTopics, MAX_TOPICS };
