"use strict";

/**
 * The teacher's examination configuration: what a paper must contain BEFORE the AI writes anything.
 *
 * The teacher chooses the question types, how many of each, and the marks. This module checks that choice
 * and works out every number from it (how many questions, how many marks, what each question and each part
 * is worth). The AI never decides any of that: it is only given the finished plan and asked to write the
 * questions for it. So everything the teacher sees as a total, and everything the paper is checked against
 * afterwards, comes from here and nowhere else.
 *
 * The input is untrusted (it comes from a browser): only known fields survive, text is capped, and every
 * number is read strictly.
 */

const TYPES = ["objective", "sub_objective", "theory"];

const SUB_FORMATS = ["fill_gap", "short_answer", "true_false", "matching", "completion", "identification", "one_word"];

const TYPE_LABELS = { objective: "Objective", sub_objective: "Sub-objective", theory: "Theory" };

const DIFFICULTIES = ["easy", "medium", "hard", "mixed"];

const LIMITS = {
  questions: 80, // all sections together: what one paper can hold
  objective: 60,
  sub_objective: 40,
  theory: 20,
  parts: 6,
  optionsMin: 3,
  optionsMax: 6,
  marksPerQuestion: 100,
  topics: 20,
  topicChars: 200,
  examTypeChars: 60,
  durationMinutes: 600,
  totalMarks: 1000,
};

const DEFAULT_OPTIONS = 4;
const PART_LABELS = ["a", "b", "c", "d", "e", "f"];

const round2 = (n) => Math.round(n * 100) / 100;
const isInt = (n) => Number.isInteger(n);
const isMark = (n) => Number.isFinite(n) && n > 0 && n <= LIMITS.marksPerQuestion && Number.isInteger(n * 2);
const text = (value, max) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "");
const read = (value) => (value === "" || value === null || value === undefined ? NaN : Number(value));
const markWord = (n) => `${n} mark${n === 1 ? "" : "s"}`;

/** "1 mark" or "2.5 marks". */
const marksText = (n) => markWord(round2(n));

/** Reads a list of marks, one per question: every item must be a mark. Returns the numbers, or null. */
function readMarkList(value, count) {
  if (!Array.isArray(value) || value.length !== count) return null;
  const marks = value.map(read);
  return marks.every(isMark) ? marks : null;
}

/** The section's input, cleaned. The same shape comes back out, so a stored configuration can be edited again. */
function readSection(raw, errors, label) {
  const type = raw && typeof raw === "object" ? raw.type : null;
  const at = (field) => `${type}.${field}`;
  const problem = (field, message) => errors.push({ field: at(field), message });

  const count = read(raw.count);
  const max = LIMITS[type];
  if (!isInt(count) || count < 1 || count > max) {
    problem("count", `${label}: choose how many questions you want, from 1 to ${max}.`);
  }
  const countOk = isInt(count) && count >= 1 && count <= max;

  const echo = { type, count: countOk ? count : null };
  const questions = [];

  // ── Marks ──────────────────────────────────────────────────────────
  // "single" is one block of marks per question. Theory may instead be split into parts, (a), (b), (c).
  const structure = type === "theory" && raw.structure === "parts" ? "parts" : "single";
  if (type === "theory") echo.structure = structure;
  const marksMode = raw.marksMode === "custom" ? "custom" : "equal";
  echo.marksMode = marksMode;

  if (structure === "single") {
    const each = read(raw.marksEach);
    echo.marksEach = marksMode === "equal" ? (isMark(each) ? each : null) : null;
    echo.customMarks = [];
    let list = null;
    if (countOk) {
      if (marksMode === "equal") {
        if (!isMark(each)) problem("marksEach", `${label}: enter the marks for each question (a number above 0, in steps of half a mark).`);
        else list = Array.from({ length: count }, () => each);
      } else {
        list = readMarkList(raw.customMarks, count);
        echo.customMarks = Array.isArray(raw.customMarks) ? raw.customMarks.map(read).map((n) => (Number.isFinite(n) ? n : null)) : [];
        if (!list) problem("customMarks", `${label}: give every one of the ${count} questions its own marks (above 0, in steps of half a mark).`);
      }
    }
    if (list) list.forEach((marks) => questions.push({ marks }));
  } else {
    // Parts: each part has its own marks, and the question is worth their sum.
    const readParts = (value, where) => {
      if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.parts) {
        problem("parts", `${where}: split the question into 1 to ${LIMITS.parts} parts.`);
        return null;
      }
      const marks = value.map((p) => read(p && typeof p === "object" ? p.marks : p));
      if (!marks.every(isMark)) {
        problem("parts", `${where}: every part needs marks above 0, in steps of half a mark.`);
        return null;
      }
      return marks.map((m, i) => ({ label: PART_LABELS[i], marks: m }));
    };

    const partsMode = raw.partsMode === "custom" ? "custom" : "same";
    echo.partsMode = partsMode;
    echo.parts = [];
    echo.customParts = [];
    if (partsMode === "same") {
      echo.parts = Array.isArray(raw.parts) ? raw.parts.map((p) => ({ marks: read(p && typeof p === "object" ? p.marks : p) })) : [];
      const parts = countOk ? readParts(raw.parts, `${label}, every question`) : null;
      if (parts) for (let i = 0; i < count; i += 1) questions.push({ parts: parts.map((p) => ({ ...p })) });
    } else {
      const list = Array.isArray(raw.customParts) ? raw.customParts : [];
      echo.customParts = list.map((q) => (Array.isArray(q) ? q.map((p) => ({ marks: read(p && typeof p === "object" ? p.marks : p) })) : []));
      if (countOk && list.length !== count) {
        problem("customParts", `${label}: set the parts for each of the ${count} questions.`);
      } else if (countOk) {
        const all = list.map((parts, i) => readParts(parts, `${label}, question ${i + 1}`));
        if (all.every(Boolean)) all.forEach((parts) => questions.push({ parts }));
      }
    }
    for (const q of questions) q.marks = round2(q.parts.reduce((sum, p) => sum + p.marks, 0));
    for (const q of questions) {
      if (q.marks > LIMITS.marksPerQuestion) problem("parts", `${label}: one question cannot be worth more than ${LIMITS.marksPerQuestion} marks.`);
    }
  }

  const ready = countOk && questions.length === count;

  // ── Type-specific choices ────────────────────────────────────────────
  if (type === "objective") {
    const options = raw.options === undefined || raw.options === "" ? DEFAULT_OPTIONS : read(raw.options);
    if (!isInt(options) || options < LIMITS.optionsMin || options > LIMITS.optionsMax) {
      problem("options", `${label}: each question needs ${LIMITS.optionsMin} to ${LIMITS.optionsMax} answer options.`);
      echo.options = DEFAULT_OPTIONS;
    } else {
      echo.options = options;
    }
  }

  if (type === "sub_objective") {
    const formats = (Array.isArray(raw.formats) ? raw.formats : []).filter((f, i, all) => SUB_FORMATS.includes(f) && all.indexOf(f) === i);
    if (formats.length === 0) {
      problem("formats", `${label}: choose at least one format (fill in the gaps, short answer, true or false, and so on).`);
      echo.formats = [];
    } else {
      echo.formats = formats;
    }
    // The formats are given out to the questions in turn, so every chosen format is really used.
    if (ready) questions.forEach((q, i) => { q.format = echo.formats[i % echo.formats.length]; });
  }

  if (type === "theory") {
    const answerCount = raw.answerCount === null || raw.answerCount === undefined || raw.answerCount === "" ? null : read(raw.answerCount);
    if (answerCount !== null && countOk && (!isInt(answerCount) || answerCount < 1 || answerCount > count)) {
      problem("answerCount", `${label}: the number of questions students answer must be between 1 and ${count}.`);
      echo.answerCount = null;
    } else {
      echo.answerCount = answerCount !== null && isInt(answerCount) && answerCount < count ? answerCount : null;
    }
    // When students choose their questions, every question must be worth the same or "answer any 3" has no fair total.
    if (ready && echo.answerCount !== null && new Set(questions.map((q) => q.marks)).size > 1) {
      problem("answerCount", `${label}: when students choose which questions to answer, every question must carry the same marks.`);
    }
  }

  // ── Total ───────────────────────────────────────────────────────────
  const counted = ready ? (type === "theory" && echo.answerCount ? echo.answerCount * (questions[0]?.marks ?? 0) : questions.reduce((s, q) => s + q.marks, 0)) : null;
  return { echo, spec: { type, count: ready ? count : 0, questions: ready ? questions : [], answerCount: type === "theory" ? echo.answerCount : null, options: echo.options ?? null, formats: echo.formats ?? null }, marksTotal: counted === null ? null : round2(counted), ready };
}

/**
 * Checks a configuration and works out everything from it.
 *
 * @param {unknown} raw
 * @returns {{
 *   ok: boolean,
 *   errors: Array<{ field: string, message: string }>,
 *   config: object,
 *   spec: Array<{ type: string, count: number, questions: Array<{ marks: number, parts?: Array<{ label: string, marks: number }>, format?: string }>, answerCount: number | null, options: number | null, formats: string[] | null }>,
 *   summary: { totalQuestions: number, totalMarks: number, sections: Array<{ type: string, label: string, count: number, marks: number, answerCount: number | null }> }
 * }}
 */
function validateConfig(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const errors = [];

  const examType = text(input.examType, LIMITS.examTypeChars);
  const date = typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date) && !Number.isNaN(Date.parse(input.date)) ? input.date : "";
  if (input.date && !date) errors.push({ field: "date", message: "The examination date is not a real date." });

  const durationRaw = read(input.durationMinutes);
  let durationMinutes = null;
  if (Number.isFinite(durationRaw)) {
    if (isInt(durationRaw) && durationRaw >= 5 && durationRaw <= LIMITS.durationMinutes) durationMinutes = durationRaw;
    else errors.push({ field: "durationMinutes", message: `The duration must be a whole number of minutes, from 5 to ${LIMITS.durationMinutes}.` });
  }

  const targetRaw = read(input.targetTotalMarks);
  let targetTotalMarks = null;
  if (Number.isFinite(targetRaw)) {
    if (targetRaw > 0 && targetRaw <= LIMITS.totalMarks && Number.isInteger(targetRaw * 2)) targetTotalMarks = targetRaw;
    else errors.push({ field: "targetTotalMarks", message: `The total marks must be above 0 and at most ${LIMITS.totalMarks}.` });
  }

  const topics = [...new Set((Array.isArray(input.topics) ? input.topics : []).map((t) => text(t, LIMITS.topicChars)).filter(Boolean))].slice(0, LIMITS.topics);
  const difficulty = DIFFICULTIES.includes(input.difficulty) ? input.difficulty : "mixed";

  const sectionsIn = Array.isArray(input.sections) ? input.sections : [];
  const seen = new Set();
  const echoes = [];
  const specs = [];
  const summarySections = [];
  let allReady = true;

  // Always in paper order (objective, sub-objective, theory), whatever order they were chosen in.
  const ordered = TYPES.map((type) => sectionsIn.find((s) => s && typeof s === "object" && s.type === type)).filter(Boolean);
  for (const s of sectionsIn) {
    if (!s || typeof s !== "object" || !TYPES.includes(s.type)) {
      errors.push({ field: "sections", message: "One of the chosen question types is not one this system knows." });
    } else if (seen.has(s.type)) {
      errors.push({ field: "sections", message: `${TYPE_LABELS[s.type]} questions were chosen twice. Choose each type once.` });
    }
    if (s && typeof s === "object") seen.add(s.type);
  }
  if (ordered.length === 0) errors.push({ field: "sections", message: "Choose at least one question type: objective, sub-objective or theory." });

  for (const s of ordered) {
    const label = `${TYPE_LABELS[s.type]} questions`;
    const out = readSection(s, errors, label);
    echoes.push(out.echo);
    if (!out.ready) allReady = false;
    specs.push(out.spec);
    summarySections.push({ type: s.type, label: TYPE_LABELS[s.type], count: out.spec.count, marks: out.marksTotal ?? 0, answerCount: out.spec.answerCount });
  }

  const totalQuestions = specs.reduce((n, s) => n + s.count, 0);
  if (totalQuestions > LIMITS.questions) {
    errors.push({ field: "sections", message: `One paper holds at most ${LIMITS.questions} questions. You have chosen ${totalQuestions}.` });
  }
  const totalMarks = round2(summarySections.reduce((n, s) => n + s.marks, 0));
  if (targetTotalMarks !== null && allReady && ordered.length > 0 && totalMarks !== targetTotalMarks) {
    errors.push({
      field: "targetTotalMarks",
      message: `Your questions add up to ${marksText(totalMarks)}, but you set the total to ${marksText(targetTotalMarks)}. Change one of them so they match.`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    config: { examType, date, durationMinutes, targetTotalMarks, topics, difficulty, sections: echoes },
    spec: specs,
    summary: { totalQuestions, totalMarks, sections: summarySections },
  };
}

/**
 * Which topic each question is about. The AI is told the topic of every slot, so the spread comes from here,
 * not from the AI's own taste: topics are dealt out in turn across the whole paper, so no topic is skipped
 * while another is asked five times, and the objective, sub-objective and theory sections do not all start
 * on the same topic.
 *
 * @returns {{ assignments: string[][], distribution: Array<{ topic: string, objective: number, sub_objective: number, theory: number, total: number }> }}
 *   `assignments[i][j]` is the topic of question j of section i ("" when no topic was chosen).
 */
function buildBlueprint(spec, topics) {
  const list = Array.isArray(topics) ? topics.filter(Boolean) : [];
  let cursor = 0;
  const assignments = spec.map((section) => section.questions.map(() => (list.length ? list[cursor++ % list.length] : "")));

  const distribution = list.map((topic) => ({ topic, objective: 0, sub_objective: 0, theory: 0, total: 0 }));
  spec.forEach((section, si) => {
    assignments[si].forEach((topic) => {
      const row = distribution.find((d) => d.topic === topic);
      if (row) {
        row[section.type] += 1;
        row.total += 1;
      }
    });
  });
  return { assignments, distribution };
}

/** The most a paper can score when students answer only the number of questions asked of them. */
function sectionMarks(questions, answerCount) {
  const marks = questions.map((q) => Number(q.marks) || 0).sort((a, b) => b - a);
  const chosen = answerCount && answerCount < marks.length ? marks.slice(0, answerCount) : marks;
  return round2(chosen.reduce((n, m) => n + m, 0));
}

module.exports = {
  TYPES, SUB_FORMATS, TYPE_LABELS, DIFFICULTIES, LIMITS, DEFAULT_OPTIONS, PART_LABELS,
  validateConfig, buildBlueprint, sectionMarks, marksText, round2,
};
