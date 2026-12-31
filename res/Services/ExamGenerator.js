"use strict";

const logger = require("../config/logger");
const GeminiTextService = require("./GeminiTextService");
const AiCreditService = require("./AiCreditService");
const { parseClassName } = require("../util/classLadder");
const Config = require("../util/examConfig");

/**
 * Writes an examination to a plan the teacher fixed beforehand.
 *
 * The plan (validateConfig in util/examConfig.js) says exactly how many questions of each type, what each
 * is worth and what each is about. This file only asks Gemini to write the questions for those slots, one
 * numbered slot at a time, and then checks every answer it gets back against the plan:
 *
 *   - the right slots are there, once each, and no others;
 *   - an objective question has the chosen number of distinct options and exactly one correct letter;
 *   - a sub-objective question suits its format (a true-or-false answer is True or False, a gap has a gap);
 *   - a theory question has the chosen parts, an answer for each, and marking points that add up to its marks.
 *
 * Marks are never taken from Gemini: they are copied from the plan. A slot that fails is asked for again
 * (twice at most) with the reason. If a slot still fails, no paper is made and the teacher is told why:
 * a paper that is short, or has an answer key nobody checked, is worse than none.
 */

const MAX_OUTPUT_TOKENS = 8192;
const REQUEST_TIMEOUT_MS = 90000;
/** First attempt plus two repairs. */
const MAX_ROUNDS = 3;
/** Questions asked for in one request. Small enough that a reply never runs out of room. */
const BATCH = { objective: 20, sub_objective: 20, theory: 8, theory_parts: 5 };

class ExamGenerationError extends Error {
  constructor(message, problems = []) {
    super(message);
    this.code = "EXAM_CONFIG_NOT_MET";
    this.problems = problems;
  }
}

// ---------------------------------------------------------------------------
// What Gemini is asked to return
// ---------------------------------------------------------------------------

const str = { type: "string" };
const POINTS = {
  type: "array",
  items: {
    type: "object",
    properties: { point: str, marks: { type: "number" } },
    required: ["point", "marks"],
    propertyOrdering: ["point", "marks"],
  },
};

const wrap = (item) => ({
  type: "object",
  properties: { questions: { type: "array", items: item } },
  required: ["questions"],
  propertyOrdering: ["questions"],
});

const OBJECTIVE_SCHEMA = wrap({
  type: "object",
  properties: { slot: { type: "integer" }, text: str, options: { type: "array", items: str }, answer: str },
  required: ["slot", "text", "options", "answer"],
  propertyOrdering: ["slot", "text", "options", "answer"],
});

const SUB_SCHEMA = wrap({
  type: "object",
  properties: { slot: { type: "integer" }, text: str, answer: str, alternatives: { type: "array", items: str } },
  required: ["slot", "text", "answer", "alternatives"],
  propertyOrdering: ["slot", "text", "answer", "alternatives"],
});

const THEORY_SCHEMA = wrap({
  type: "object",
  properties: {
    slot: { type: "integer" },
    text: str,
    parts: {
      type: "array",
      items: {
        type: "object",
        properties: { text: str, answer: str, markingPoints: POINTS },
        required: ["text", "answer", "markingPoints"],
        propertyOrdering: ["text", "answer", "markingPoints"],
      },
    },
    answer: str,
    markingPoints: POINTS,
  },
  required: ["slot", "text", "parts", "answer", "markingPoints"],
  propertyOrdering: ["slot", "text", "parts", "answer", "markingPoints"],
});

const SCHEMAS = { objective: OBJECTIVE_SCHEMA, sub_objective: SUB_SCHEMA, theory: THEORY_SCHEMA };

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const FORMAT_GUIDE = {
  fill_gap: 'a sentence with one blank written as ______ ; "answer" is the word or words that fill the blank',
  short_answer: 'a question answered in a few words or one short sentence; "answer" is that answer',
  true_false: 'a statement; "answer" is exactly True or False',
  matching: 'a matching exercise: in "text" put an instruction line, then Column A items numbered 1 to 4 and Column B items lettered A to E (one more than Column A), each on its own line; "answer" gives the pairs, like 1-C, 2-A, 3-E, 4-B',
  completion: 'an incomplete statement that the student completes, with the missing part shown as ______ ; "answer" is the missing words',
  identification: 'a description or a labelled situation in words; the student names or identifies what it is; "answer" is the name',
  one_word: 'a question whose answer is a single word or number; "answer" is that word or number',
};

const DIFFICULTY_TEXT = {
  easy: "Keep the questions easy: recall and simple understanding.",
  medium: "Keep the questions at a medium level, as a typical class test.",
  hard: "Make the questions challenging: application and reasoning, as the harder questions of WAEC or NECO.",
  mixed: "Mix the difficulty: about a third easy, a third medium and a third hard, in no particular order.",
};

/** What to say about the age and level of the class. */
function levelHint(className) {
  const parsed = parseClassName(String(className || "").split(/\s[\u2014\u2013-]\s/)[0]);
  if (!parsed) return "Write for the stage of school the class name suggests.";
  if (parsed.stage === "PRIMARY") return `The class is Primary ${parsed.level}. Use short sentences and simple words.`;
  if (parsed.stage === "JSS") return `The class is JSS ${parsed.level}, students of about ${parsed.level + 11}. Use plain language.`;
  return `The class is SS ${parsed.level}, students preparing for WAEC and NECO. Use the correct technical terms and the style of those examinations.`;
}

function buildSystemPrompt({ className, subjectName, termName, examType, difficulty, schemeExcerpt }) {
  return `You are an experienced Nigerian secondary-school examiner writing questions for ONE examination paper.

Subject: ${subjectName}. Class: ${className}.${termName ? ` Term: ${termName}.` : ""}${examType ? ` Examination: ${examType}.` : ""}
${levelHint(className)}
${DIFFICULTY_TEXT[difficulty] || DIFFICULTY_TEXT.mixed}

THE TEACHER HAS FIXED THE STRUCTURE OF THE PAPER. Your job is only to write the questions for the numbered slots you are given:
- Write exactly the slots asked for, each once, and put its number in "slot". Never add, skip, merge or renumber a slot.
- Never change the marks, the number of options, the format or the parts a slot asks for.
- Write only the type of question the request names. Do not add any other kind of question.
- Each slot names its topic. Write about that topic only, within what the scheme of work below says the topic covers.
- Questions must suit the class, be accurate, clear and unambiguous, and have one defensible answer. Check every calculation twice. Do not repeat a question.
- Plain text only: no markdown, no HTML, no LaTeX. Write maths as x², √16, 3/4, 2 × 3, ≤. Write a mixed number as 2 1/2. Never use _ or ^ for a subscript or a power: write log₄ 16, x², aⁿ, or say it in words.
- Never put a question number ("1.") or an option letter ("A.") inside a question or an option: the printout adds them.
- Use Nigerian names, places, money (naira) and everyday situations where they fit.
- Return only the JSON in the shape requested.${
    schemeExcerpt ? `\n\nSCHEME OF WORK (the authority on what each topic covers):\n${schemeExcerpt}` : "\n\nThere is no scheme of work for this class: rely on the topics named in each slot."
  }`;
}

const markText = (n) => `${n} mark${n === 1 ? "" : "s"}`;

function slotLine(slot, topic, extra) {
  return `Slot ${slot}${topic ? ` (topic: ${topic})` : ""}: ${extra}`;
}

/** The request for one batch of slots of one section. */
function buildRequest(section, assignments, slots, reasons) {
  const lines = slots.map((slot) => {
    const q = section.questions[slot - 1];
    const topic = assignments[slot - 1];
    if (section.type === "objective") {
      return slotLine(slot, topic, `a multiple-choice question worth ${markText(q.marks)}.`);
    }
    if (section.type === "sub_objective") {
      return slotLine(slot, topic, `${q.format.replace("_", " ")}: ${FORMAT_GUIDE[q.format]}. Worth ${markText(q.marks)}.`);
    }
    if (q.parts) {
      const parts = q.parts.map((p) => `(${p.label}) ${markText(p.marks)}`).join(", ");
      return slotLine(slot, topic, `a structured theory question worth ${markText(q.marks)} in all, in exactly ${q.parts.length} parts: ${parts}.`);
    }
    return slotLine(slot, topic, `a theory question worth ${markText(q.marks)}.`);
  });

  let rules;
  if (section.type === "objective") {
    rules = `Write ${slots.length} multiple-choice question(s). Each has exactly ${section.options} options in "options" (the option texts only, no letters), exactly one of them correct and the others plausible but wrong, and no two options alike. "answer" is the LETTER of the correct option (A, B, C ...). Spread the correct letters across the options.`;
  } else if (section.type === "sub_objective") {
    rules = `Write ${slots.length} short-answer question(s) in the format each slot names. "alternatives" lists other answers a marker should accept (an empty list when there are none).`;
  } else {
    rules = `Write ${slots.length} theory question(s). "text" is the question, or the shared introduction when the slot has parts (never empty). For a slot WITH parts, "parts" has exactly the parts named, in order, each with its own "text", its expected "answer" and "markingPoints"; leave the question-level "answer" empty and "markingPoints" empty. For a slot WITHOUT parts, "parts" is an empty list and "answer" holds the full expected answer with "markingPoints". "markingPoints" is a list of {point, marks}: what each mark is given for. The marks of the points MUST add up to exactly the marks of the question (or of the part), in steps of half a mark.`;
  }

  const again = reasons?.length ? `\n\nYour earlier answer for some slots was rejected. Write these slots again and fix the faults:\n${reasons.map((r) => `- Slot ${r.slot}: ${r.problem}`).join("\n")}` : "";
  return `${rules}\n\nThe slots:\n${lines.join("\n")}${again}`;
}

// ---------------------------------------------------------------------------
// Checking what came back
// ---------------------------------------------------------------------------

const clean = (value, max) => String(value ?? "").replace(/\r/g, "").trim().slice(0, max);
const stripNumber = (text) => text.replace(/^\s*(?:q(?:uestion)?\s*)?\d{1,3}\s*[.):\-–]\s+/i, "").trim();
const stripLetter = (text) => text.replace(/^\s*\(?[A-Fa-f]\s*[.):\-–]\s+/, "").trim();
const sum = (points) => Config.round2(points.reduce((n, p) => n + p.marks, 0));

function readPoints(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((p) => ({ point: clean(typeof p === "string" ? p : p?.point, 500), marks: Number(p?.marks) }))
    .filter((p) => p.point && Number.isFinite(p.marks) && p.marks > 0);
}

/** Cuts the points to the marks available: scaled in half marks, the remainder put on the biggest point. */
function fitPoints(points, target) {
  const total = sum(points);
  if (points.length === 0 || total <= 0 || points.length > target * 2) {
    return [{ point: points.map((p) => p.point).join("; ").slice(0, 500) || "A correct answer", marks: target }];
  }
  const scaled = points.map((p) => ({ point: p.point, marks: Math.max(0.5, Math.round((p.marks / total) * target * 2) / 2) }));
  const diff = Config.round2(target - sum(scaled));
  if (diff !== 0) {
    const biggest = scaled.reduce((best, p, i) => (p.marks > scaled[best].marks ? i : best), 0);
    scaled[biggest].marks = Config.round2(scaled[biggest].marks + diff);
    if (scaled[biggest].marks <= 0) return [{ point: points.map((p) => p.point).join("; ").slice(0, 500), marks: target }];
  }
  return scaled;
}

const result = (question) => ({ ok: true, question });
const refuse = (problem, extra = {}) => ({ ok: false, problem, ...extra });

function checkObjective(raw, spec) {
  const text = stripNumber(clean(raw?.text, 2000));
  if (text.length < 8) return refuse("the question text is missing or too short");

  const options = (Array.isArray(raw?.options) ? raw.options : []).map((o) => stripLetter(clean(typeof o === "string" ? o : o?.text, 500))).filter(Boolean);
  if (options.length !== spec.options) return refuse(`it must have exactly ${spec.options} options, but has ${options.length}`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return refuse("two of the options are the same");

  const labels = "ABCDEF".slice(0, options.length).split("");
  const given = clean(raw?.answer, 500);
  // The AI sometimes gives the text of the correct option instead of its letter, or "B. Lagos".
  const byText = options.findIndex((o) => o.toLowerCase() === given.toLowerCase());
  const lettered = /^\(?([A-Fa-f])\)?(?:[.):\s-]|$)/.exec(given);
  const letter = byText >= 0 ? labels[byText] : lettered ? lettered[1].toUpperCase() : "";
  if (!letter || !labels.includes(letter)) return refuse(`"answer" must be the letter of exactly one option (${labels.join(", ")})`);

  return result({ text, options: options.map((o, i) => ({ label: labels[i], text: o })), answer: letter });
}

const BLANK = /_{2,}|\.{4,}|\u2026|\[\s*\]/;

function checkSub(raw, qSpec) {
  const text = stripNumber(clean(raw?.text, 2000));
  if (text.length < 6) return refuse("the question text is missing or too short");
  let answer = clean(raw?.answer, 500);
  if (!answer) return refuse("it has no answer");

  if (qSpec.format === "true_false") {
    const t = /^\s*(true|false)\b/i.exec(answer);
    if (!t) return refuse('a true-or-false answer must be exactly "True" or "False"');
    answer = t[1][0].toUpperCase() + t[1].slice(1).toLowerCase();
  }
  if ((qSpec.format === "fill_gap" || qSpec.format === "completion") && !BLANK.test(text)) {
    return refuse("a fill-in-the-gap question must show the gap as ______ in the text");
  }
  if (qSpec.format === "matching" && !text.includes("\n")) {
    return refuse("a matching question must list Column A and Column B on separate lines");
  }
  const alternatives = (Array.isArray(raw?.alternatives) ? raw.alternatives : []).map((a) => clean(a, 300)).filter((a) => a && a.toLowerCase() !== answer.toLowerCase()).slice(0, 6);
  return result({ text, answer, ...(alternatives.length ? { alternatives } : {}), format: qSpec.format });
}

function checkTheory(raw, qSpec) {
  const text = stripNumber(clean(raw?.text, 2000));
  if (text.length < 8) return refuse("the question text is missing or too short");

  if (qSpec.parts) {
    const given = Array.isArray(raw?.parts) ? raw.parts : [];
    if (given.length !== qSpec.parts.length) return refuse(`it must have exactly ${qSpec.parts.length} parts, but has ${given.length}`);
    const parts = [];
    let pointsOnly = true;
    for (let i = 0; i < qSpec.parts.length; i += 1) {
      const p = given[i];
      const partText = stripNumber(clean(p?.text, 2000));
      const answer = clean(p?.answer, 2000);
      if (partText.length < 4) return refuse(`part (${qSpec.parts[i].label}) has no question`);
      if (!answer) return refuse(`part (${qSpec.parts[i].label}) has no expected answer`);
      const points = readPoints(p?.markingPoints);
      if (points.length === 0) return refuse(`part (${qSpec.parts[i].label}) has no marking points`);
      parts.push({ label: qSpec.parts[i].label, text: partText, marks: qSpec.parts[i].marks, answer, markingPoints: points, target: qSpec.parts[i].marks });
    }
    const off = parts.filter((p) => sum(p.markingPoints) !== p.target);
    const draft = { text, parts: parts.map(({ target, ...p }) => p) };
    if (off.length) {
      const labels = off.map((p) => `(${p.label}) adds up to ${sum(p.markingPoints)} but is worth ${p.target}`).join("; ");
      return refuse(`the marking points must add up to the marks of each part: ${labels}`, { pointsOnly, draft: { text, parts, fit: true } });
    }
    return result(draft);
  }

  const answer = clean(raw?.answer, 2000);
  if (!answer) return refuse("it has no expected answer");
  const points = readPoints(raw?.markingPoints);
  if (points.length === 0) return refuse("it has no marking points");
  if (sum(points) !== qSpec.marks) {
    return refuse(`the marking points add up to ${sum(points)} but the question is worth ${qSpec.marks}`, { pointsOnly: true, draft: { text, answer, markingPoints: points, fit: true } });
  }
  return result({ text, answer, markingPoints: points });
}

const CHECKERS = { objective: (raw, section) => checkObjective(raw, section), sub_objective: (raw, section, q) => checkSub(raw, q), theory: (raw, section, q) => checkTheory(raw, q) };

/** A question whose only fault is marking points that do not add up: rescaled and flagged for the teacher. */
function settle(draft, qSpec) {
  if (draft.parts) {
    const parts = draft.parts.map((p) => ({ label: p.label, text: p.text, marks: p.marks, answer: p.answer, markingPoints: fitPoints(p.markingPoints, p.target ?? p.marks) }));
    return { text: draft.text, parts };
  }
  return { text: draft.text, answer: draft.answer, markingPoints: fitPoints(draft.markingPoints, qSpec.marks) };
}

// ---------------------------------------------------------------------------
// Talking to Gemini
// ---------------------------------------------------------------------------

const MESSAGES = {
  cutOff: "The AI ran out of room before it finished the questions.",
  declined: "The AI declined to write these questions.",
  empty: "The AI returned nothing.",
};

async function ask({ system, userText, schema, addUsage }) {
  const json = await GeminiTextService.callGeminiStructured(
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userText }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.7 },
    },
    { model: GeminiTextService.getNoteModel(), timeoutMs: REQUEST_TIMEOUT_MS }
  );
  const out = GeminiTextService.readStructured(json, MESSAGES);
  addUsage(out.usage);
  return out.parsed;
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const batchSize = (section) => (section.type === "theory" ? (section.questions[0]?.parts ? BATCH.theory_parts : BATCH.theory) : BATCH[section.type]);

/** Errors that mean "this reply was unusable, ask again" rather than "stop". */
const RETRYABLE = new Set(["AI_CUT_OFF", "AI_BAD_JSON", "AI_EMPTY"]);

/**
 * Writes every slot of one section.
 *
 * @returns {Promise<{ questions: object[], flagged: number[] }>} the questions in slot order; `flagged` are the
 *   slots whose marking points had to be rescaled to the marks.
 */
async function writeSection({ section, assignments, system, addUsage, sectionLabel }) {
  const done = new Map();
  const failures = new Map();
  const drafts = new Map();
  let pending = Array.from({ length: section.count }, (_, i) => i + 1);

  for (let round = 1; round <= MAX_ROUNDS && pending.length > 0; round += 1) {
    // After a reply that ran out of room, ask for fewer questions at a time.
    const size = Math.max(2, Math.ceil(batchSize(section) / (round === 1 ? 1 : 2)));
    for (const slots of chunk(pending, size)) {
      const reasons = round > 1 ? slots.filter((s) => failures.has(s)).map((s) => ({ slot: s, problem: failures.get(s) })) : [];
      let reply;
      try {
        reply = await ask({ system, userText: buildRequest(section, assignments, slots, reasons), schema: SCHEMAS[section.type], addUsage });
      } catch (error) {
        if (!RETRYABLE.has(error.code)) throw error;
        logger.warn("[EXAM_GENERATOR] Unusable reply, will ask again", { section: sectionLabel, round, code: error.code });
        slots.forEach((s) => failures.set(s, failures.get(s) ?? "no usable reply was received"));
        continue;
      }

      const items = Array.isArray(reply?.questions) ? reply.questions : [];
      for (const item of items) {
        const slot = Number(item?.slot);
        if (!slots.includes(slot) || done.has(slot)) continue;
        const qSpec = section.questions[slot - 1];
        const checked = CHECKERS[section.type](item, section, qSpec);
        if (checked.ok) {
          done.set(slot, checked.question);
          failures.delete(slot);
          drafts.delete(slot);
        } else {
          failures.set(slot, checked.problem);
          if (checked.pointsOnly && checked.draft) drafts.set(slot, checked.draft);
          else drafts.delete(slot);
        }
      }
      for (const slot of slots) if (!done.has(slot) && !failures.has(slot)) failures.set(slot, "it was left out of the reply");
    }
    pending = pending.filter((s) => !done.has(s));
  }

  // A question whose only fault is marking points that do not add up is kept, rescaled, and flagged.
  const flagged = [];
  for (const slot of [...pending]) {
    const draft = drafts.get(slot);
    if (!draft) continue;
    done.set(slot, settle(draft, section.questions[slot - 1]));
    flagged.push(slot);
  }
  pending = pending.filter((s) => !done.has(s));

  if (pending.length > 0) {
    const problems = pending.map((slot) => ({ type: section.type, slot, problem: failures.get(slot) ?? "it was not written" }));
    throw new ExamGenerationError(
      `The AI could only write ${section.count - pending.length} of the ${section.count} ${sectionLabel.toLowerCase()} you asked for. ` +
        `Nothing was saved, so you do not have an incomplete paper. Try again, or ask for fewer questions.`,
      problems
    );
  }
  return { questions: Array.from({ length: section.count }, (_, i) => done.get(i + 1)), flagged };
}

// ---------------------------------------------------------------------------
// The whole paper
// ---------------------------------------------------------------------------

const SECTION_NAMES = { objective: "Objective Questions", sub_objective: "Sub-objective Questions", theory: "Theory Questions" };
const LETTERS = "ABCDEF";

function sectionInstructions(section) {
  if (section.type === "objective") return "Answer all questions. Choose the one correct option for each.";
  if (section.type === "sub_objective") return "Answer all questions in the spaces provided.";
  if (section.answerCount) return `Answer any ${section.answerCount} question${section.answerCount === 1 ? "" : "s"}. Each question carries ${Config.marksText(section.questions[0].marks)}.`;
  return "Answer all questions.";
}

/**
 * Writes the paper for a validated plan.
 *
 * @param {{ spec: object[], config: object, assignments: string[][], context: object, addUsage: (usage: object) => void }} input
 * @returns {Promise<{ paper: object, flagged: Array<{ type: string, slot: number }> }>} `paper` is ready for normalizePaper
 */
async function generate({ spec, config, assignments, context, addUsage }) {
  const system = buildSystemPrompt({ ...context, examType: config.examType, difficulty: config.difficulty });
  const sections = [];
  const flagged = [];

  for (let si = 0; si < spec.length; si += 1) {
    const section = spec[si];
    const label = Config.TYPE_LABELS[section.type] + " questions";
    const written = await writeSection({ section, assignments: assignments[si], system, addUsage, sectionLabel: label });
    written.flagged.forEach((slot) => flagged.push({ type: section.type, slot }));

    sections.push({
      type: section.type,
      title: `Section ${LETTERS[si]}: ${SECTION_NAMES[section.type]}`,
      instructions: sectionInstructions(section),
      ...(section.answerCount ? { answerCount: section.answerCount } : {}),
      questions: written.questions.map((q, i) => {
        const planned = section.questions[i];
        const isFlagged = written.flagged.includes(i + 1);
        return {
          ...q,
          // The marks are the teacher's, copied from the plan, never the AI's.
          marks: planned.marks,
          ...(planned.parts ? { parts: q.parts.map((p, k) => ({ ...p, marks: planned.parts[k].marks })) } : {}),
          topic: assignments[si][i] || undefined,
          ...(isFlagged ? { needsSchemeReview: true } : {}),
        };
      }),
    });
  }

  return { paper: { sections }, flagged };
}

// ---------------------------------------------------------------------------
// What it will cost
// ---------------------------------------------------------------------------

const PROMPT_TOKENS = 1800;
const MAX_SCHEME_TOKENS = 8000;

/** Tokens a slot is expected to take to write. */
function slotTokens(section, q) {
  if (section.type === "objective") return 90 + section.options * 28;
  if (section.type === "sub_objective") return 130;
  return q.parts ? 150 + q.parts.length * 190 : 340;
}

/**
 * What the AI will use, as a typical case and as a ceiling to hold credits against.
 * @returns {{ calls: number, typical: { inputTokens: number, outputTokens: number }, reservation: { inputTokens: number, outputTokens: number } }}
 */
function estimate(spec, { schemeChars = 0 } = {}) {
  const schemeTokens = Math.min(MAX_SCHEME_TOKENS, AiCreditService.estimateTokensFromText("x".repeat(Math.max(0, schemeChars))));
  let calls = 0;
  const typical = { inputTokens: 0, outputTokens: 0 };
  const reservation = { inputTokens: 0, outputTokens: 0 };

  for (const section of spec) {
    for (const slots of chunk(Array.from({ length: section.count }, (_, i) => i), batchSize(section))) {
      calls += 1;
      const expected = slots.reduce((n, i) => n + slotTokens(section, section.questions[i]), 0) + 120;
      const input = PROMPT_TOKENS + schemeTokens + slots.length * 70;
      typical.inputTokens += input;
      typical.outputTokens += expected;
      // The ceiling covers a repair round for a few slots on top of the first reply.
      reservation.inputTokens += Math.round(input * 1.4);
      reservation.outputTokens += Math.min(MAX_OUTPUT_TOKENS, Math.round(expected * 1.8) + 300);
    }
  }
  return { calls, typical, reservation };
}

module.exports = {
  generate, estimate, buildSystemPrompt, buildRequest, ExamGenerationError, checkObjective, checkSub, checkTheory, fitPoints,
  SCHEMAS, MAX_ROUNDS, BATCH,
};
