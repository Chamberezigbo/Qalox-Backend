/**
 * The shape of a structured lesson note (schema version 2), and everything that
 * can be done to it without talking to the AI: cleaning it up, protecting the
 * parts the server owns, and writing it out as markdown.
 *
 * Why a structure instead of one block of markdown: a note held as a single
 * string cannot be checked (is there a worked example? an evaluation?), cannot be
 * edited section by section, and can only ever be drawn one way. With fields, the
 * generator can be validated, the teacher can edit "Step 2" without touching
 * "Evaluation", and the screen, the printout and the Word file all come from the
 * same data.
 *
 * Generation and presentation stay separate: this file knows nothing about
 * Gemini, and nothing here draws a page. The portal draws it.
 *
 * The same fields are described, for the portal, in its lesson-note-structured.ts.
 */

const SCHEMA_VERSION = 2;

const SUBJECT_TYPES = ["calculation", "science", "language", "humanities", "practical", "other"];

/** Anything longer is cut. Protects the database and the printout from a runaway reply or a hostile client. */
const LIMITS = {
  title: 200,
  short: 300,
  item: 1200,
  paragraph: 8000,
  activity: 3000,
  objectives: 15,
  materials: 20,
  steps: 20,
  keyPoints: 15,
  examples: 8,
  exampleSteps: 20,
  tableRows: 30,
  tableCols: 8,
  evaluation: 30,
  assignment: 15,
  references: 10,
  warnings: 20,
  diagramLabels: 25,
  diagramSteps: 12,
  /** The longest a picture's key may be; a real one is about 60 characters. */
  imageKey: 200,
};

/**
 * The biggest structured note the PATCH endpoint will take, in characters of JSON. A note is normally 15,000 to
 * 45,000. The app as a whole refuses a request body over 100 kb before any route sees it, so this sits just under
 * that: a larger note gets this message instead of a general error.
 */
const MAX_STRUCTURED_JSON_CHARS = 90000;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Text from outside is only ever kept as plain text: no objects, no control characters, bounded length. */
function cleanText(value, max) {
  let s = "";
  if (typeof value === "string") s = value;
  else if (typeof value === "number" || typeof value === "boolean") s = String(value);
  else return "";

  s = s
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .replace(/\n{3,}/g, "\n\n");

  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  // An emoji is two code units; cutting between them leaves half a character, which the database refuses.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/** The AI sometimes types its own "1." or "- " in front of a list item, and the page adds numbering itself. */
const stripListMarker = (s) => s.replace(/^\s*(?:[-*\u2022\u2013]|\(?\d{1,2}[.)])\s+/, "");

function cleanItems(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const s = stripListMarker(cleanText(item, maxLen)).trim();
    if (s) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * The page prints "By the end of the lesson, students should be able to:" once, above the list of objectives. An
 * objective that begins with those words again would be printed with them twice, so they are taken off.
 */
const OBJECTIVE_OPENING =
  /^\s*(?:(?:by|at) the end of (?:the|this) lesson,?\s*)?(?:the\s+)?(?:students?|pupils?|learners?)\s+(?:should|will|shall|must)\s+be able to\s*[:,-]?\s*/i;

function stripObjectiveOpening(objective) {
  const rest = objective.replace(OBJECTIVE_OPENING, "");
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : objective;
}

const isIsoDate = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** "2026-12-28" -> "28 December 2026"; anything else -> "". Done by hand so no timezone can shift the day. */
function formatLongDate(iso) {
  if (!isIsoDate(iso)) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function toWeekNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 40 ? n : null;
}

function normalizeInfo(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    subject: cleanText(r.subject, LIMITS.short),
    className: cleanText(r.className, LIMITS.short),
    session: cleanText(r.session, 40),
    term: cleanText(r.term, 60),
    week: cleanText(r.week, 60),
    weekNumber: toWeekNumber(r.weekNumber),
    date: isIsoDate(r.date) ? r.date : "",
    duration: cleanText(r.duration, 60),
    topic: cleanText(r.topic, LIMITS.short),
    subTopic: cleanText(r.subTopic, LIMITS.short),
  };
}

function normalizeSchemeMatch(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    week: cleanText(r.week, 60),
    topic: cleanText(r.topic, LIMITS.short),
    subTopic: cleanText(r.subTopic, LIMITS.short),
    quote: cleanText(r.quote, 600),
  };
}

/**
 * The lines of a worked example are numbered by the document, so a "Step 3:" the AI wrote in front of one would be
 * printed after the document's own number ("3. Step 3: ..."). A line that is nothing but that label is kept as it was.
 */
const stripStepLabel = (s) => s.replace(/^\s*step\s*\d{1,2}\s*[:.)\u2013-]\s*/i, "").trim() || s;

function normalizeExample(raw) {
  if (!raw || typeof raw !== "object") return null;
  const example = {
    problem: cleanText(raw.problem, LIMITS.item),
    steps: cleanItems(raw.steps, LIMITS.exampleSteps, LIMITS.item).map(stripStepLabel),
    answer: cleanText(raw.answer, LIMITS.item),
  };
  return example.problem || example.steps.length || example.answer ? example : null;
}

function normalizeTable(raw) {
  if (!raw || typeof raw !== "object") return null;

  // Headers keep their positions: dropping an empty one would shift every column after it.
  const headers = (Array.isArray(raw.headers) ? raw.headers : [])
    .slice(0, LIMITS.tableCols)
    .map((h) => cleanText(h, LIMITS.short));

  const rows = [];
  for (const row of Array.isArray(raw.rows) ? raw.rows : []) {
    const cellsRaw = Array.isArray(row) ? row : row && typeof row === "object" ? row.cells : null;
    if (!Array.isArray(cellsRaw)) continue;
    const cells = cellsRaw.slice(0, LIMITS.tableCols).map((c) => cleanText(c, LIMITS.item));
    if (cells.some(Boolean)) rows.push({ cells });
    if (rows.length >= LIMITS.tableRows) break;
  }

  if (!headers.some(Boolean) && rows.length === 0) return null;

  // Every row as wide as the widest, so a table is always a rectangle for whatever draws it.
  const width = Math.max(headers.length, ...rows.map((row) => row.cells.length));
  for (const row of rows) while (row.cells.length < width) row.cells.push("");
  while (headers.length && headers.length < width) headers.push("");

  return { caption: cleanText(raw.caption, LIMITS.short), headers, rows };
}

/**
 * A picture key names a file in storage. Only a plain path is kept: letters, digits and / _ . - with no ".." in it.
 * Whether the file belongs to THIS note is decided by the controller, which knows the note; this only refuses junk.
 */
const SAFE_IMAGE_KEY = /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/;

function cleanImageKey(value) {
  const key = cleanText(value, LIMITS.imageKey);
  return key && SAFE_IMAGE_KEY.test(key) && !key.includes("..") ? key : "";
}

/**
 * A diagram the teacher will show: what it is, what it looks like, the parts to label, how to draw it on the board,
 * and, once the teacher has attached or asked for one, the picture itself (imageKey). The AI never writes imageKey.
 */
function normalizeDiagram(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const diagram = {
    title: cleanText(raw.title, LIMITS.short),
    whatToDraw: cleanText(raw.whatToDraw, LIMITS.activity),
    labels: cleanItems(raw.labels, LIMITS.diagramLabels, LIMITS.short),
    drawingSteps: cleanItems(raw.drawingSteps, LIMITS.diagramSteps, LIMITS.item),
    imageKey: cleanImageKey(raw.imageKey),
  };
  return diagram.title || diagram.whatToDraw || diagram.labels.length || diagram.drawingSteps.length || diagram.imageKey
    ? diagram
    : null;
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== "object") return null;
  const step = {
    heading: cleanText(raw.heading, LIMITS.short),
    explanation: cleanText(raw.explanation, LIMITS.paragraph),
    keyPoints: cleanItems(raw.keyPoints, LIMITS.keyPoints, LIMITS.item),
    examples: (Array.isArray(raw.examples) ? raw.examples : [])
      .map(normalizeExample)
      .filter(Boolean)
      .slice(0, LIMITS.examples),
    table: normalizeTable(raw.table),
    diagram: normalizeDiagram(raw.diagram),
    teacherActivity: cleanText(raw.teacherActivity, LIMITS.activity),
    studentActivity: cleanText(raw.studentActivity, LIMITS.activity),
  };
  const hasAnything =
    step.heading || step.explanation || step.keyPoints.length || step.examples.length || step.table || step.diagram ||
    step.teacherActivity || step.studentActivity;
  return hasAnything ? step : null;
}

function normalizeEvaluationItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const question = cleanText(raw.question, LIMITS.item);
  const answer = cleanText(raw.answer, LIMITS.item);
  if (!question && !answer) return null;

  let marks = null;
  if (raw.marks !== null && raw.marks !== undefined && raw.marks !== "") {
    const n = Number(raw.marks);
    // Half marks are allowed (as in the exam paper), so 1.5 stays 1.5 instead of becoming 2.
    if (Number.isFinite(n) && n >= 0) marks = Math.min(100, Math.round(n * 2) / 2);
  }
  return { question, answer, marks };
}

/**
 * Turns anything that claims to be a structured note into a clean one, or null
 * when it is not an object at all.
 *
 * Used on the AI's reply and on what a teacher's browser sends back, so it is
 * deliberately forgiving about what is missing and strict about what is kept:
 * only known fields survive, every string is plain text with a length cap, and
 * every list has a size cap.
 *
 * @param {unknown} raw
 * @param {{ info?: object }} [options] info, when given, replaces whatever info the raw note carries
 */
function normalizeStructuredNote(raw, { info } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  return {
    schemaVersion: SCHEMA_VERSION,
    info: normalizeInfo(info !== undefined ? info : raw.info),
    title: cleanText(raw.title, LIMITS.title),
    subjectType: SUBJECT_TYPES.includes(raw.subjectType) ? raw.subjectType : "other",
    schemeMatch: normalizeSchemeMatch(raw.schemeMatch),
    objectives: cleanItems(raw.objectives, LIMITS.objectives, LIMITS.item).map(stripObjectiveOpening),
    materials: cleanItems(raw.materials, LIMITS.materials, LIMITS.item),
    previousKnowledge: cleanText(raw.previousKnowledge, LIMITS.paragraph),
    introduction: cleanText(raw.introduction, LIMITS.paragraph),
    presentation: (Array.isArray(raw.presentation) ? raw.presentation : [])
      .map(normalizeStep)
      .filter(Boolean)
      .slice(0, LIMITS.steps),
    evaluation: (Array.isArray(raw.evaluation) ? raw.evaluation : [])
      .map(normalizeEvaluationItem)
      .filter(Boolean)
      .slice(0, LIMITS.evaluation),
    conclusion: cleanText(raw.conclusion, LIMITS.paragraph),
    assignment: cleanItems(raw.assignment, LIMITS.assignment, LIMITS.item),
    references: cleanItems(raw.references, LIMITS.references, LIMITS.item),
    warnings: cleanItems(raw.warnings, LIMITS.warnings, LIMITS.item),
  };
}

/** The parts of the general information a teacher may correct by hand. The rest comes from the school's records. */
const EDITABLE_INFO_FIELDS = ["week", "weekNumber", "date", "duration", "topic", "subTopic"];

/**
 * What to save when a teacher's edited note comes back from the browser.
 *
 * The browser cannot change which subject, class, session or term the note is
 * for: those stay as stored. Everything else is taken from the edit, cleaned.
 *
 * @param {object} stored the note as saved
 * @param {unknown} edited the note the browser sent
 * @returns {object | null} null when edited is not a note at all
 */
function applyTeacherEdits(stored, edited) {
  const incoming = normalizeStructuredNote(edited);
  if (!incoming) return null;

  const info = { ...normalizeInfo(stored.info) };
  for (const key of EDITABLE_INFO_FIELDS) info[key] = incoming.info[key];

  // The subject type and the scheme match are the generator's record of what it did, not the teacher's to rewrite.
  return {
    ...incoming,
    info,
    subjectType: stored.subjectType || incoming.subjectType,
    schemeMatch: stored.schemeMatch || incoming.schemeMatch,
  };
}

const paragraphs = (text) => cleanText(text, LIMITS.paragraph);

/**
 * The note as markdown: the fallback copy kept in LessonNote.content, so an older
 * screen, a list preview or a search still has readable text. The portal does NOT
 * draw notes from this; it draws them from the structure.
 */
function renderNoteMarkdown(note) {
  const out = [];
  const info = note.info || {};

  out.push("## A. General Lesson Information");
  const rows = [
    ["Subject", info.subject],
    ["Class", info.className],
    ["Session", info.session],
    ["Term", info.term],
    ["Week", info.week],
    ["Date", formatLongDate(info.date)],
    ["Duration", info.duration],
    ["Topic", info.topic],
    ["Sub-topic", info.subTopic],
  ];
  for (const [label, value] of rows) if (value) out.push(`- **${label}:** ${value}`);

  if (note.objectives?.length) {
    out.push("", "## B. Learning Objectives", "By the end of the lesson, students should be able to:");
    note.objectives.forEach((o, i) => out.push(`${i + 1}. ${o}`));
  }

  if (note.materials?.length) {
    out.push("", "## C. Instructional Materials");
    note.materials.forEach((m) => out.push(`- ${m}`));
  }

  if (note.previousKnowledge) out.push("", "## D. Previous Knowledge", paragraphs(note.previousKnowledge));
  if (note.introduction) out.push("", "## E. Introduction (Set Induction)", paragraphs(note.introduction));

  if (note.presentation?.length) {
    out.push("", "## F. Lesson Content (Presentation)");
    note.presentation.forEach((step, i) => {
      out.push("", `### Step ${i + 1}: ${step.heading || "Presentation"}`);
      if (step.explanation) out.push(paragraphs(step.explanation));

      if (step.keyPoints?.length) {
        out.push("", "**Key points**");
        step.keyPoints.forEach((k) => out.push(`- ${k}`));
      }

      (step.examples || []).forEach((ex, j) => {
        out.push("", `**Worked example ${j + 1}**`, `Problem: ${ex.problem}`);
        ex.steps.forEach((s, k) => out.push(`${k + 1}. ${s}`));
        if (ex.answer) out.push(`**Answer:** ${ex.answer}`);
      });

      if (step.table) {
        out.push("", `**${step.table.caption || "Table"}**`);
        if (step.table.headers.some(Boolean)) out.push(`- ${step.table.headers.join(" | ")}`);
        step.table.rows.forEach((r) => out.push(`- ${r.cells.join(" | ")}`));
      }

      if (step.diagram) {
        const d = step.diagram;
        out.push("", `**Diagram: ${d.title || "Diagram"}**`);
        if (d.whatToDraw) out.push(d.whatToDraw);
        if (d.labels.length) out.push(`Label: ${d.labels.join(", ")}`);
        d.drawingSteps.forEach((s, k) => out.push(`${k + 1}. ${s}`));
      }

      if (step.teacherActivity) out.push("", `**Teacher's activity:** ${step.teacherActivity}`);
      if (step.studentActivity) out.push("", `**Students' activity:** ${step.studentActivity}`);
    });
  }

  if (note.evaluation?.length) {
    out.push("", "## I. Evaluation");
    note.evaluation.forEach((e, i) => {
      const marks = e.marks !== null && e.marks !== undefined ? ` (${e.marks} ${e.marks === 1 ? "mark" : "marks"})` : "";
      out.push(`${i + 1}. ${e.question}${marks}`);
      if (e.answer) out.push(`   **Answer:** ${e.answer}`);
    });
  }

  if (note.conclusion) out.push("", "## J. Conclusion", paragraphs(note.conclusion));

  if (note.assignment?.length) {
    out.push("", "## K. Assignment");
    note.assignment.forEach((a, i) => out.push(`${i + 1}. ${a}`));
  }

  out.push("", "## L. References");
  if (note.references?.length) note.references.forEach((r) => out.push(`- ${r}`));
  else out.push("No reference books are named in the scheme of work.");

  return out.join("\n").trim();
}

/** The three columns the rest of the app has always read from a note, derived from the structure. */
function toLegacyFields(note) {
  return {
    // 255 is the size of the title column: a long topic standing in for a missing title must not break the save.
    title: (note.title || note.info?.topic || "Lesson Note").slice(0, 255),
    objectives: note.objectives || [],
    content: renderNoteMarkdown(note),
  };
}

/** Every picture the note holds, in order of the steps. */
function pictureKeys(note) {
  return (note?.presentation || []).map((step) => step?.diagram?.imageKey).filter(Boolean);
}

/** A note as the AI sees it or writes it has no pictures: they are the teacher's, and the AI cannot produce a key. */
function clearPictures(note) {
  for (const step of note?.presentation || []) if (step?.diagram) step.diagram.imageKey = "";
  return note;
}

/** Keeps only the pictures stored under `prefix`: the folder of this one note. Anything else is someone else's file. */
function keepPicturesUnder(note, prefix) {
  for (const step of note?.presentation || []) {
    const d = step?.diagram;
    if (d?.imageKey && !d.imageKey.startsWith(prefix)) d.imageKey = "";
  }
  return note;
}

const sameTitle = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

/**
 * After the AI has rewritten a note, gives each diagram its old picture back. A diagram gets the picture of the old
 * diagram at the same step when the titles agree, else of any unused old diagram with the same title. A diagram the AI
 * changed beyond recognition keeps no picture, so a picture never sits under a description of something else.
 *
 * @returns {string[]} the keys of old pictures that found no home (the caller deletes those files)
 */
function carryPictures(revised, previous) {
  const old = (previous?.presentation || []).map((s) => s?.diagram).filter((d) => d?.imageKey);
  const used = new Set();
  const take = (d, candidates) => {
    const hit = candidates.find((o) => !used.has(o.imageKey) && sameTitle(o.title, d.title));
    if (hit) {
      used.add(hit.imageKey);
      d.imageKey = hit.imageKey;
    }
  };
  (revised?.presentation || []).forEach((step, index) => {
    const d = step?.diagram;
    if (!d) return;
    d.imageKey = "";
    const same = previous?.presentation?.[index]?.diagram;
    if (same?.imageKey) take(d, [same]);
    if (!d.imageKey) take(d, old);
  });
  return old.filter((o) => !used.has(o.imageKey)).map((o) => o.imageKey);
}

/** The folder in storage that holds the pictures of one note. */
const diagramPrefix = (schoolId, noteId) => `lesson-notes/${schoolId}/${noteId}/diagrams/`;

/** How much the note has to say, in characters: the validator's measure of "enough content". */
function noteTextLength(note) {
  let n = 0;
  const add = (s) => {
    n += String(s || "").length;
  };
  [note.previousKnowledge, note.introduction, note.conclusion].forEach(add);
  (note.objectives || []).forEach(add);
  (note.materials || []).forEach(add);
  (note.assignment || []).forEach(add);
  for (const step of note.presentation || []) {
    [step.explanation, step.teacherActivity, step.studentActivity].forEach(add);
    (step.keyPoints || []).forEach(add);
    for (const ex of step.examples || []) {
      add(ex.problem);
      ex.steps.forEach(add);
      add(ex.answer);
    }
  }
  for (const e of note.evaluation || []) {
    add(e.question);
    add(e.answer);
  }
  return n;
}

module.exports = {
  SCHEMA_VERSION,
  SUBJECT_TYPES,
  LIMITS,
  MAX_STRUCTURED_JSON_CHARS,
  EDITABLE_INFO_FIELDS,
  cleanText,
  cleanItems,
  isIsoDate,
  formatLongDate,
  toWeekNumber,
  normalizeInfo,
  normalizeStructuredNote,
  normalizeDiagram,
  pictureKeys,
  clearPictures,
  keepPicturesUnder,
  carryPictures,
  diagramPrefix,
  applyTeacherEdits,
  renderNoteMarkdown,
  toLegacyFields,
  noteTextLength,
};
