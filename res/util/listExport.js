/**
 * What the student and staff spreadsheets (GET /students/export, GET /staff/export) have in
 * common: how many rows one export may hold, and how a stored value becomes a cell.
 *
 * A cell is a string or null, never a number, an object or "": a value that was never
 * recorded is null, the same everywhere in the app, so the file does not mix blanks,
 * "null" and "undefined".
 */

/**
 * The most rows one export returns. A school with more is told so (`truncated: true`
 * next to the real `total`), so a file is never silently cut short.
 */
const EXPORT_ROW_CAP = 20000;

/** Text as a cell: trimmed, and null when nothing is left. */
const textCell = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
};

// Gender is stored as typed ("male", "M", "Male" all exist in old records). The lists show these
// as one value; the file does too, so a spreadsheet filter on "Male" finds everyone. Anything
// that is not one of these is kept as written rather than guessed at.
const GENDER_LABELS = new Map([
  ["male", "Male"],
  ["m", "Male"],
  ["female", "Female"],
  ["f", "Female"],
  ["other", "Other"],
]);

const genderCell = (value) => {
  const text = textCell(value);
  return text === null ? null : GENDER_LABELS.get(text.toLowerCase()) ?? text;
};

// yyyy-mm-dd, optionally followed by a time ("2012-03-04T00:00:00.000Z").
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;

const isRealDate = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

/**
 * A date as yyyy-mm-dd. Dates of birth are stored as text, so most are already ISO, some carry
 * a time, and a few old ones were typed in another format. Those are returned exactly as
 * stored: "03/04/2010" could be the 3rd of April or the 4th of March, and a file that guesses
 * is worse than one that shows what the school wrote.
 */
const dateCell = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const text = textCell(value);
  if (text === null) return null;
  const match = ISO_DATE.exec(text);
  if (match && isRealDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  return text;
};

// "JSS 2" before "JSS 10", and the same order whatever machine the server runs on.
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Distinct, non-blank values in a stable order, joined for one cell; null when there are none. */
const joinUnique = (values, separator = "; ") => {
  const distinct = [...new Set(values.map((value) => textCell(value)).filter((text) => text !== null))];
  return distinct.length === 0 ? null : distinct.sort(collator.compare).join(separator);
};

module.exports = { EXPORT_ROW_CAP, textCell, genderCell, dateCell, joinUnique };
