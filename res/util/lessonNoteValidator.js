/**
 * Checks a structured lesson note before it is saved.
 *
 * The AI is told what a good note holds, but telling is not checking: a reply can
 * come back with no worked example, no evaluation, a placeholder where a section
 * should be, or content that belongs to a different week of the scheme. Each
 * check here returns an issue with a plain-language message. The message is
 * written for two readers: the AI (it is quoted back when asking for a repair)
 * and the teacher (what is left over is shown on the review screen). Where the
 * AI's wording names something the teacher cannot see, such as a field of the
 * note's structure, the issue also carries a `teacher` wording for the screen.
 *
 * An issue is BLOCKING when the note cannot be used as it is (almost nothing to
 * teach from, no evaluation, the wrong week). Everything else is advisory and is
 * shown to the teacher as "check this before you approve".
 *
 * Pure functions only: nothing here talks to Gemini or the database.
 */

const { noteTextLength } = require("./lessonNoteStructure");
const { schemeMentionsWeeks } = require("./schemeWindow");

/** Lowercase, accents removed, everything but letters and digits turned into single spaces. */
function normalizeForMatch(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * `message` is what the AI is told when asked for a repair. `teacher` is the same thing worded for the teacher, used
 * when the issue is still there at the end and is shown on the review screen; it is only needed where the AI's wording
 * names something the teacher cannot see (a field of the note's structure).
 */
const issue = (code, message, blocking = false, teacher = "") => ({ code, message, blocking, ...(teacher && { teacher }) });

/** Quotes up to three items for a message, each shortened. */
function quoteList(items) {
  return items
    .slice(0, 3)
    .map((s) => `"${String(s).length > 80 ? `${String(s).slice(0, 77)}...` : s}"`)
    .join(", ");
}

const plural = (n, one, many) => (n === 1 ? one : many);
const listNumbers = (indexes) => indexes.map((i) => i + 1).join(", ");

// ---- measurable objectives ------------------------------------------------

const ACTION_VERBS = [
  "define", "list", "state", "name", "identify", "describe", "explain", "outline", "mention", "give", "write",
  "draw", "label", "sketch", "classify", "compare", "contrast", "distinguish", "differentiate", "calculate",
  "compute", "solve", "find", "determine", "simplify", "evaluate", "expand", "factorise", "factorize", "convert",
  "measure", "construct", "plot", "prove", "show", "demonstrate", "apply", "use", "operate", "perform", "read",
  "spell", "pronounce", "translate", "sing", "play", "summarise", "summarize", "discuss", "illustrate", "analyse",
  "analyze", "interpret", "predict", "design", "make", "prepare", "arrange", "carry out", "recite", "narrate",
  "justify", "relate", "recall", "locate", "round", "count", "add", "subtract", "multiply", "divide", "represent",
  "test", "observe", "record", "select", "complete", "form", "match", "sort", "recognise", "recognize", "estimate",
  "express", "tell", "answer", "respond", "practise", "practice", "greet", "introduce", "deduce", "derive", "graph",
  "substitute", "rearrange", "conduct", "build", "create", "produce", "organise", "organize", "trace",
];
// A whole word: "formula" is not the verb "form", and "user" is not "use".
const ACTION_VERB_RE = new RegExp(`\\b(?:${ACTION_VERBS.join("|")})\\b`, "i");
const VAGUE_VERB_RE = /\b(?:understand|know|learn|appreciate|realise|realize|be aware|be familiar|become familiar|get to know)\b/i;

// ---- placeholders -----------------------------------------------------------

const UNFINISHED = "(?:added|completed|determined|filled(?: in)?|written)";

/**
 * Text that says "this part is not written yet". Every pattern is a marker that ordinary teaching does not contain.
 * That is why a bare "to be added" is not one ("the numbers to be added", "sentences to be written on the board"),
 * and neither is "XXX" (Roman numerals) or a row of dots in a question ("She ...... to school").
 */
const PLACEHOLDER_RE = new RegExp(
  [
    "\\blorem ipsum\\b",
    "\\bTBD\\b",
    "\\bTBA\\b",
    `\\bto be ${UNFINISHED}\\s+(?:later|soon)\\b`,
    `(?:^|[.!?]\\s+)to be ${UNFINISHED}\\s*(?:[.!?]|$)`,
    `[\\[(]\\s*to be ${UNFINISHED}[^\\])]{0,20}[\\])]`,
    "(?:^|[.!?]\\s+)insert\\b[^.\\n]{0,30}\\bhere\\b",
    "\\[(?:insert|add|your|teacher|todo|tbd)[^\\]]{0,40}\\]",
    // Nothing but dots, dashes or blanks: an empty slot.
    "^[\\s.\\u2026_-]+$",
  ].join("|"),
  "i"
);

/** A run of dots is a blank to fill in. Right in a question; in the prose around the lesson it is unfinished writing. */
const DOT_BLANK_RE = /\.{4,}|\u2026{2,}/;

/** A short stretch of text around a match, so a repair request can say exactly what to change. */
function around(text, match) {
  const from = Math.max(0, match.index - 15);
  const to = Math.min(text.length, match.index + match[0].length + 15);
  return `${from > 0 ? "..." : ""}${text.slice(from, to).trim()}${to < text.length ? "..." : ""}`;
}

/** Every placeholder in the note: the field it sits in, and the words around it. */
function scanPlaceholders(note) {
  const found = [];
  const check = (field, text, { prose = false } = {}) => {
    const s = String(text || "");
    if (!s) return;
    const match = PLACEHOLDER_RE.exec(s) || (prose ? DOT_BLANK_RE.exec(s) : null);
    if (match) found.push({ field, snippet: around(s, match) });
  };

  [
    ["introduction", note.introduction],
    ["previous knowledge", note.previousKnowledge],
    ["conclusion", note.conclusion],
  ].forEach(([f, t]) => check(f, t, { prose: true }));
  note.objectives.forEach((t) => check("objectives", t, { prose: true }));
  note.materials.forEach((t) => check("materials", t, { prose: true }));
  note.assignment.forEach((t) => check("assignment", t));

  for (const step of note.presentation) {
    [step.heading, step.explanation, step.teacherActivity, step.studentActivity].forEach((t) => check("lesson content", t));
    step.keyPoints.forEach((t) => check("lesson content", t));
    for (const ex of step.examples) {
      [ex.problem, ex.answer, ...ex.steps].forEach((t) => check("lesson content", t));
    }
  }
  for (const e of note.evaluation) [e.question, e.answer].forEach((t) => check("evaluation", t));

  return found;
}

/** The fields of the note that hold a placeholder. */
function findPlaceholders(note) {
  return [...new Set(scanPlaceholders(note).map((f) => f.field))];
}

const CORE_PLACEHOLDER_FIELDS = new Set(["introduction", "objectives", "lesson content", "evaluation"]);

/** What the lesson is taught in: its title, objectives, headings, explanations, key points and examples. */
function teachingText(note) {
  const parts = [note.title, ...note.objectives];
  for (const step of note.presentation) {
    parts.push(step.heading, step.explanation, ...step.keyPoints);
    for (const ex of step.examples) parts.push(ex.problem);
    if (step.table) parts.push(step.table.caption);
  }
  for (const e of note.evaluation) parts.push(e.question);
  return parts.filter(Boolean).join(" ");
}

// ---- the scheme of work ------------------------------------------------------

/**
 * Whether a line the AI quoted really is in the scheme.
 *
 * Compared ignoring case, accents, spacing and punctuation, because the scheme
 * came from a PDF or a photograph and its spacing is rarely clean. A long quote
 * may differ by a word or two (a dropped word, a misread character): it passes
 * when at least half of its four-word runs appear in the scheme.
 */
function quoteFoundInScheme(quote, schemeText) {
  const q = normalizeForMatch(quote);
  const s = normalizeForMatch(schemeText);
  if (q.length < 6 || !s) return false;
  if (s.includes(q)) return true;

  const words = q.split(" ");
  if (words.length < 4) return false;

  const runs = words.length - 3;
  let hits = 0;
  for (let i = 0; i < runs; i++) {
    if (s.includes(words.slice(i, i + 4).join(" "))) hits++;
  }
  return hits / runs >= 0.5;
}

const WEEK_RANGE = /(\d+)(?:st|nd|rd|th)?\s*(?:-|\u2013|\u2014|to)\s*(\d+)/gi;

/**
 * Whether a week label such as "Week 5", "Weeks 4-6" or "Weeks 4-6, 8" covers the week asked for.
 * What is in brackets, and anything after the word "term", is not the week: "Week 5 (Term 1)" is not Week 1.
 */
function weekMatches(weekLabel, weekNumber) {
  const label = String(weekLabel || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\bterm\b.*$/i, " ");

  for (const [, from, to] of label.matchAll(WEEK_RANGE)) {
    if (Number(from) <= weekNumber && weekNumber <= Number(to)) return true;
  }
  const outsideRanges = label.replace(WEEK_RANGE, " ");
  return [...outsideRanges.matchAll(/\d+/g)].some((m) => Number(m[0]) === weekNumber);
}

const SIGNIFICANT_STOP = new Set([
  "and", "the", "for", "with", "from", "into", "that", "this", "their", "about", "using", "types", "type", "uses",
  "introduction", "meaning", "concept", "basic", "general", "topic", "lesson", "week", "term",
]);

const stem = (word) => (word.length > 5 ? word.slice(0, 5) : word);

function significantStems(text) {
  return new Set(
    normalizeForMatch(text)
      .split(" ")
      .filter((w) => w.length >= 4 && !SIGNIFICANT_STOP.has(w))
      .map(stem)
  );
}

/** Whether two bits of text share at least one meaningful word (fraction / fractions count as the same). */
function sharesSignificantWord(a, b) {
  const left = significantStems(a);
  if (!left.size) return true; // nothing meaningful to compare, so do not accuse
  for (const w of significantStems(b)) if (left.has(w)) return true;
  return false;
}

// ---- answers ------------------------------------------------------------------

const SUPERSCRIPT_DIGITS = { "\u2070": "0", "\u00b9": "1", "\u00b2": "2", "\u00b3": "3", "\u2074": "4", "\u2075": "5", "\u2076": "6", "\u2077": "7", "\u2078": "8", "\u2079": "9" };

/** "10", then its power written as ^8, ^-3 or in superscript digits (10⁸, 10⁻³). Returns the exponent, or null. */
const powerOfTen = (caret, superscript) => {
  if (caret !== undefined) return Number(caret);
  const negative = superscript.includes("\u207b");
  const digits = [...superscript].map((c) => SUPERSCRIPT_DIGITS[c] ?? "").join("");
  return digits ? (negative ? -1 : 1) * Number(digits) : null;
};

/**
 * Every number in a piece of text, with fractions and mixed numbers worked out ("1 1/2" is 1.5, "3/4" is 0.75) and
 * powers of ten written out ("3 x 10^8" is 300000000). The power of a unit ("cm^2", "m/s^2") is not a number.
 */
function extractNumbers(text) {
  const numbers = [];
  let rest = String(text || "")
    .replace(/\u2212/g, "-")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/(\d)[\u00a0\u202f\u2009](?=\d{3}(?!\d))/g, "$1");

  // 3 x 10^8 and 3 x 10⁸ are 300000000.
  rest = rest.replace(
    /(-?\d+(?:\.\d+)?)\s*[\u00d7x*]\s*10\s*(?:\^\s*\(?\s*(-?\d+)\s*\)?|([\u207b\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+))/gi,
    (match, base, caret, superscript) => {
      const power = powerOfTen(caret, superscript);
      if (power === null) return match;
      numbers.push(Number(base) * 10 ** power);
      return " ";
    }
  );
  // A power after a letter belongs to a unit or a variable (cm^2, x^2): it is not an answer.
  rest = rest.replace(/(?<=[A-Za-z)])\s*\^\s*\(?-?\d+\)?/g, " ");

  // The whole number must not be the end of a fraction ("1/2 3/4" is two fractions, not "2 3/4").
  const mixedNumber = (_, whole, num, den) => {
    const d = Number(den);
    if (d) {
      const w = Number(whole);
      numbers.push(w + (w < 0 || Object.is(w, -0) ? -1 : 1) * (Number(num) / d));
    }
    return " ";
  };
  // Some writers put the fraction of a mixed number in brackets: "5 (3/4)" is five and three quarters, the same as
  // "5 3/4". This is only read in an answer, where nothing is being multiplied.
  rest = rest.replace(/(?<![\d/.])(-?\d+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/g, mixedNumber);
  rest = rest.replace(/(?<![\d/.])(-?\d+)\s+(\d+)\s*\/\s*(\d+)/g, mixedNumber);
  rest = rest.replace(/(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/g, (_, num, den) => {
    const d = Number(den);
    if (d) numbers.push(Number(num) / d);
    return " ";
  });
  for (const match of rest.matchAll(/-?\d+(?:\.\d+)?/g)) numbers.push(Number(match[0]));

  return numbers.filter(Number.isFinite);
}

const close = (x, y) => Math.abs(x - y) <= Math.max(1e-9, 0.005 * Math.max(Math.abs(x), Math.abs(y)));

/**
 * What an answer comes to: the numbers it ends with, not the ones it works through.
 *
 * An answer is split into its parts ("x = 3 or x = -2", "(a) 12 (b) 15", "5 and 2"), and in each part only what is after
 * the last "=" counts: "8 x 5 = 45 cm" comes to 45, whatever numbers the working holds.
 */
function answerValues(text) {
  // A reason given in brackets after the answer ("x = 5 (because 2x = 10)") is working, not the answer.
  const withoutReasons = String(text || "").replace(/\([^()]*=[^()]*\)/g, " ");
  const parts = withoutReasons.split(/[;\n]|,\s|\s(?:and|or)\s|(?=\(\s*[a-z]\s*\))/i);
  return parts.flatMap((part) => extractNumbers(part.slice(part.lastIndexOf("=") + 1)));
}

/**
 * Whether two answers say the same thing.
 *
 * @returns {true | false | null} null when they cannot be compared (no numbers
 *   and different words). Only a clear numeric disagreement returns false, so a difference of wording never raises
 *   an alarm. When both answers come to the same number of values, every value must be matched (in any order);
 *   when the shapes differ, as when one side shows working and the other does not, one value in common is enough.
 */
function answersAgree(authorAnswer, checkedAnswer) {
  const a = answerValues(authorAnswer);
  const b = answerValues(checkedAnswer);

  if (!a.length || !b.length) {
    const left = normalizeForMatch(authorAnswer);
    const right = normalizeForMatch(checkedAnswer);
    return left && right && left === right ? true : null;
  }

  // "25%" and "0.25" are the same answer, written differently.
  const percentOnOneSide = /%/.test(authorAnswer) !== /%/.test(checkedAnswer);
  const same = (x, y) => close(x, y) || (percentOnOneSide && (close(x / 100, y) || close(x, y / 100)));

  if (a.length === b.length) {
    const right = [...b].sort((x, y) => x - y);
    return [...a].sort((x, y) => x - y).every((x, i) => same(x, right[i]));
  }
  return a.some((x) => b.some((y) => same(x, y)));
}

// ---- references ------------------------------------------------------------------

const REFERENCE_STOP = new Set([
  "the", "and", "for", "of", "by", "in", "on", "to", "book", "books", "textbook", "textbooks", "edition", "press",
  "publishers", "publisher", "publishing", "limited", "ltd", "nigeria", "nigerian", "new", "revised", "vol",
  "volume", "pages", "page", "student", "students", "teacher", "teachers", "guide", "senior", "junior",
  "secondary", "school", "schools", "with", "from",
]);

/**
 * Keeps only the references that come from the teacher or the scheme of work.
 *
 * The AI is told never to invent a title or an author, but a model that is not
 * allowed to invent still sometimes does. So the rule is enforced here: a
 * reference stays only when most of its distinctive words appear in the text it is
 * held against. That text is the scheme of work plus whatever the teacher wrote
 * (the textbook they chose, their own words in the planning chat), so a book the
 * teacher named is never thrown out for being missing from the scheme.
 *
 * @returns {{ kept: string[], removed: string[] }}
 */
function filterReferences(references, schemeText) {
  const schemeWords = new Set(normalizeForMatch(schemeText).split(" "));
  const kept = [];
  const removed = [];

  for (const reference of references || []) {
    const words = normalizeForMatch(reference)
      .split(" ")
      .filter((w) => w.length >= 3 && !REFERENCE_STOP.has(w));
    const matched = words.filter((w) => schemeWords.has(w)).length;
    if (words.length && matched / words.length >= 0.6) kept.push(reference);
    else removed.push(reference);
  }
  return { kept, removed };
}

/** Whether a list of references already holds this book, however it is worded ("Essential Biology" / "Essential Biology, 3rd edition"). */
function listsReference(references, book) {
  const wanted = normalizeForMatch(book);
  if (!wanted) return true;
  return (references || []).some((r) => {
    const have = normalizeForMatch(r);
    return have.includes(wanted) || (have.length > 0 && wanted.includes(have));
  });
}

/** The references with the teacher's own textbook first, added when the AI left it out. */
function withTeacherBook(references, book, max = 10) {
  const list = Array.isArray(references) ? [...references] : [];
  const wanted = String(book || "").trim();
  if (!wanted || listsReference(list, wanted)) return list;
  return [wanted, ...list].slice(0, max);
}

// ---- the checks -------------------------------------------------------------------

/**
 * @param {object} note a normalised structured note
 * @param {object} [context]
 * @param {string} [context.schemeText] the scheme text the AI was shown
 * @param {number|null} [context.weekNumber] the week the teacher chose
 * @param {string} [context.topic] the topic the teacher typed
 * @param {string} [context.subTopic] the sub-topic the teacher typed
 * @param {string} [context.subjectType] overrides the type the AI reported
 * @returns {Array<{ code: string, message: string, blocking: boolean, teacher?: string }>}
 */
function validateNote(note, context = {}) {
  const issues = [];
  const subjectType = context.subjectType || note.subjectType;

  // B. objectives
  const objectiveCount = note.objectives.length;
  if (objectiveCount < 2) {
    issues.push(
      issue(
        "objectives_few",
        `The note has ${objectiveCount} learning ${plural(objectiveCount, "objective", "objectives")}; write 3 to 5, each completing "By the end of the lesson, students should be able to ...".`,
        true
      )
    );
  } else if (objectiveCount < 3) {
    issues.push(issue("objectives_few", `Only ${objectiveCount} learning objectives were written; 3 to 5 are expected.`));
  }
  const vague = note.objectives.filter((o) => VAGUE_VERB_RE.test(o) && !ACTION_VERB_RE.test(o));
  if (vague.length) {
    issues.push(
      issue(
        "objectives_vague",
        `These objectives are not measurable: ${quoteList(vague)}. Start each with an action verb such as define, list, explain, calculate, identify or draw.`
      )
    );
  }

  // C, D, E
  if (!note.materials.length) issues.push(issue("materials_missing", "No instructional materials are listed."));
  if (note.previousKnowledge.length < 15) {
    issues.push(issue("previous_knowledge_missing", "The previous knowledge section is missing or too short."));
  }
  if (note.introduction.length < 60) {
    issues.push(issue("introduction_thin", "The introduction (set induction) is missing or too short; write 3 to 6 sentences."));
  }

  // F. the lesson content
  const steps = note.presentation;
  if (steps.length < 2) {
    issues.push(
      issue(
        "presentation_few",
        `The lesson content has ${steps.length} ${plural(steps.length, "step", "steps")}; teach it in 3 to 6 steps, each with a heading and a full explanation.`,
        true
      )
    );
  }
  const explanationChars = steps.reduce((total, s) => total + s.explanation.length, 0);
  if (explanationChars < 1000 || noteTextLength(note) < 2500) {
    issues.push(
      issue(
        "content_thin",
        "The lesson content is too thin to teach from. Explain every point in full: definitions, how and why it works, and examples.",
        true
      )
    );
  }
  const weakSteps = steps.map((s, i) => (!s.heading || s.explanation.length < 60 ? i : -1)).filter((i) => i !== -1);
  if (weakSteps.length) {
    issues.push(
      issue(
        "step_incomplete",
        `${plural(weakSteps.length, "Step", "Steps")} ${listNumbers(weakSteps)} ${plural(weakSteps.length, "has", "have")} no heading or too little explanation.`
      )
    );
  }
  const noActivity = steps
    .map((s, i) => (!s.teacherActivity || !s.studentActivity ? i : -1))
    .filter((i) => i !== -1);
  if (noActivity.length) {
    issues.push(
      issue(
        "activities_missing",
        `${plural(noActivity.length, "Step", "Steps")} ${listNumbers(noActivity)} ${plural(noActivity.length, "lacks", "lack")} the teacher's or the students' activity.`
      )
    );
  }

  // Worked examples matter most in calculation subjects.
  if (subjectType === "calculation") {
    const examples = steps.flatMap((s) => s.examples);
    if (examples.length === 0) {
      issues.push(
        issue(
          "examples_missing",
          "This is a calculation lesson but it has no worked examples. Add at least two fully worked examples that get harder.",
          true
        )
      );
    } else if (examples.length < 2) {
      issues.push(issue("examples_missing", "Only one worked example was given; add at least two."));
    }
    if (examples.some((e) => !e.problem || e.steps.length < 2 || !e.answer)) {
      issues.push(
        issue("example_incomplete", "Every worked example needs a problem, at least two numbered steps of working, and a final answer.")
      );
    }
  }

  // I. evaluation
  const evaluation = note.evaluation;
  if (evaluation.length === 0) {
    issues.push(
      issue("evaluation_missing", "There are no evaluation questions; write 4 to 6 questions on what was taught, each with its answer.", true)
    );
  } else if (evaluation.length < 3) {
    issues.push(issue("evaluation_few", `Only ${evaluation.length} evaluation ${plural(evaluation.length, "question", "questions")} written; 4 to 6 are expected.`));
  }
  if (evaluation.some((e) => !e.question || !e.answer)) {
    issues.push(issue("evaluation_no_answer", "Some evaluation questions have no answer; every question needs its answer."));
  }

  // J, K
  if (note.conclusion.length < 20) issues.push(issue("conclusion_missing", "The conclusion is missing; summarise the key ideas in 2 to 4 sentences."));
  if (!note.assignment.length) issues.push(issue("assignment_missing", "There is no assignment; add 2 to 4 tasks drawn from this lesson."));

  // Leftover placeholders. The words around each one are quoted, so a repair knows exactly what to change.
  const placeholders = scanPlaceholders(note);
  if (placeholders.length) {
    const fields = [...new Set(placeholders.map((p) => p.field))];
    issues.push(
      issue(
        "placeholder",
        `Unfinished text was left in the note (${fields.join(", ")}): ${quoteList(placeholders.map((p) => p.snippet))}. Replace it with real content.`,
        fields.some((f) => CORE_PLACEHOLDER_FIELDS.has(f))
      )
    );
  }

  // Does it belong to the week asked for?
  const scheme = note.schemeMatch;
  if (context.schemeText) {
    if (!scheme.quote) {
      issues.push(
        issue(
          "quote_missing",
          "The note does not say which line of the scheme of work it was written from; copy that line into schemeMatch.quote, word for word.",
          false,
          "The AI did not say which line of your scheme of work it used, so the match to the scheme could not be checked. Please check that the note covers the right topic."
        )
      );
    } else if (!quoteFoundInScheme(scheme.quote, context.schemeText)) {
      issues.push(
        issue(
          "quote_not_found",
          "The line quoted in schemeMatch.quote does not appear in the scheme of work. Copy the exact line for this lesson.",
          false,
          "The line the AI says it used does not appear in your scheme of work. Please check that the note covers the right topic."
        )
      );
    }

    const week = context.weekNumber;
    if (week && schemeMentionsWeeks(context.schemeText)) {
      if (!scheme.week) {
        issues.push(
          issue(
            "week_missing",
            "schemeMatch.week is empty; write the week label of the scheme entry used.",
            false,
            "The AI did not say which week of your scheme of work it used. Please check that the note is for the right week."
          )
        );
      } else if (!weekMatches(scheme.week, week)) {
        const given = `${context.topic || ""} ${context.subTopic || ""}`.trim();
        const topicAgrees = given && sharesSignificantWord(given, `${scheme.topic} ${scheme.subTopic}`);
        issues.push(
          issue(
            "week_mismatch",
            topicAgrees
              ? `Your scheme of work lists this topic under "${scheme.week}", not Week ${week}. Check the week.`
              : `The scheme entry used is "${scheme.week}", but this lesson is for Week ${week}. Use the scheme entry for Week ${week} and teach only that.`,
            !topicAgrees
          )
        );
      }
    }

    if (context.topic && scheme.topic && !sharesSignificantWord(context.topic, `${scheme.topic} ${scheme.subTopic}`)) {
      issues.push(
        issue("topic_mismatch", `The topic given ("${context.topic}") does not match what the scheme lists for this week ("${scheme.topic}"). Check that this is the lesson you meant.`)
      );
    }
  }

  // Does the teaching itself cover the topic? What the note says it matched proves nothing: it can quote the right
  // line of the scheme and then teach something else. Only the complete absence of the topic's words is flagged, so a
  // lesson that words the topic differently is left alone. The teacher's own topic comes first, then the scheme's.
  const aim = `${context.topic || scheme.topic || ""} ${context.subTopic || scheme.subTopic || ""}`.trim();
  if (aim && !sharesSignificantWord(aim, teachingText(note))) {
    const shown = aim.length > 80 ? `${aim.slice(0, 77)}...` : aim;
    issues.push(
      issue(
        "off_topic",
        `The lesson does not seem to be about "${shown}". Make sure the objectives, explanations and examples teach exactly this topic and nothing from another week.`
      )
    );
  }

  // Diagrams. A teacher who asked for one and got none has been ignored; so has a lesson that says "the diagram shows"
  // and draws nothing. Advisory: the note is still usable, it gets one repair attempt.
  const diagramCount = steps.filter((s) => s.diagram).length;
  if (diagramCount === 0 && (context.wantsDiagram || (subjectType === "science" && /\bdiagrams?\b/i.test(teachingText(note))))) {
    issues.push(
      issue(
        "diagram_missing",
        context.wantsDiagram
          ? "The teacher asked for diagrams but no step has a diagram. Give a diagram to every step that teaches something students must see: a title, what to draw, the exact labels, and how to draw it on the board."
          : "The explanations mention a diagram but no step has a diagram. Add the diagram (title, what to draw, the exact labels, how to draw it on the board) to the step that needs it.",
        false,
        context.wantsDiagram
          ? "You asked for a diagram and the AI did not add one. Ask it to add one in the chat box below the note, or attach your own picture."
          : "The lesson mentions a diagram, but none is given. Ask the AI to add one in the chat box below the note, or attach your own picture."
      )
    );
  }

  return issues;
}

const blockingIssues = (issues) => issues.filter((i) => i.blocking);

/** The issues as a numbered list, for asking the AI to repair its note. */
const describeIssues = (issues) => issues.map((i, n) => `${n + 1}. ${i.message}`).join("\n");

/** What is left over, worded for the teacher who will read it on the review screen. */
const teacherMessages = (issues) => issues.map((i) => i.teacher || i.message);

module.exports = {
  validateNote,
  blockingIssues,
  describeIssues,
  teacherMessages,
  quoteFoundInScheme,
  weekMatches,
  sharesSignificantWord,
  findPlaceholders,
  extractNumbers,
  answersAgree,
  filterReferences,
  listsReference,
  withTeacherBook,
  normalizeForMatch,
};
