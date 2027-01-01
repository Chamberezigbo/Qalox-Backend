/**
 * Reads the lesson details out of a request body: the form that starts a note,
 * the same fields when a note is generated from a chat, and the planning chat's
 * start. Everything is cleaned here once, so the controllers and the worker can
 * trust what they get.
 */

const { cleanText, isIsoDate, toWeekNumber } = require("./lessonNoteStructure");

/** Today in Nigeria as YYYY-MM-DD. The server's own clock is UTC, an hour behind, which would give the wrong day late at night. */
function todayInLagos() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());
}

/**
 * @param {object} [body]
 * @returns {{ topic: string, subTopic: string, weekNumber: number | null, weekRange: string, lessonDate: string | null, duration: string, referenceBook: string }}
 *   lessonDate is null when none was given (or it was not a real date); callers decide the default.
 */
function readLessonInput(body) {
  const b = body && typeof body === "object" ? body : {};
  return {
    topic: cleanText(b.topic, 255),
    subTopic: cleanText(b.subTopic, 200),
    weekNumber: toWeekNumber(b.weekNumber),
    weekRange: cleanText(b.weekRange, 100),
    lessonDate: isIsoDate(b.lessonDate) ? b.lessonDate : null,
    // 50 is the size of the chat table's duration column; a longer text would fail the insert after the AI had been paid.
    duration: cleanText(b.duration, 50),
    // The textbook the teacher's school uses. One line of plain text, whether or not the scheme of work names it.
    referenceBook: cleanText(b.referenceBook, 150).replace(/\s+/g, " "),
  };
}

/** The week as text for places that still store a string: the number when there is one, else what was typed. */
const weekText = ({ weekNumber, weekRange }) => (weekNumber ? `Week ${weekNumber}` : weekRange || "");

/** The single number in "Week 5" or "5", and null for anything else ("Weeks 3-4" is a range, not a week). */
function weekFromRange(range) {
  const numbers = String(range || "").match(/\d+/g) || [];
  return numbers.length === 1 ? toWeekNumber(numbers[0]) : null;
}

module.exports = { readLessonInput, weekText, weekFromRange, todayInLagos };
