const logger = require("../config/logger");
const { buildSchemeWindow } = require("../util/schemeWindow");
const { weekFromRange } = require("../util/lessonNoteRequest");

/**
 * Text generation grounded in a school's own Scheme of Work.
 *
 * Sibling to GeminiService.js (register table transcription) and
 * GeminiProseService.js (reading a photographed page). Same provider and call
 * shape, different job: this one writes new content rather than transcribing
 * existing content, so it is the only one of the three whose output a teacher
 * is expected to edit before use.
 *
 * Every call here is billed to a school's AI credits, so the response's own
 * token counts are returned alongside the text — those are what get charged
 * (see AiCreditService). maxOutputTokens is set per call type and is also the
 * ceiling the credit reservation is calculated against, so a generation can
 * never cost more than was reserved for it.
 */

const DEFAULT_MODEL = "gemini-2.0-flash";
const REQUEST_TIMEOUT_MS = 60000; // generation is slower than transcription

/**
 * Output ceiling for revising a lesson note written in the OLD format (one markdown
 * block). New notes are written and revised by LessonNoteGenerator, which has its own,
 * larger ceiling because a structured note carries far more.
 *
 * Also the ceiling AiCreditService reserves against — keep the two in step.
 *
 * This budget covers the model's *thinking* tokens as well as the text it
 * returns. gemini-2.5-flash was spending 700-1200 tokens thinking before
 * writing anything, which at the previous 2048 ceiling left too little for the
 * note itself: roughly one generation in three came back truncated mid-string
 * and therefore unparseable as JSON. Thinking is disabled below and the
 * ceiling raised, so the whole budget goes to the note.
 */
const LEGACY_NOTE_MAX_OUTPUT_TOKENS = 4096;

/**
 * How much scheme-of-work text is ever sent as context, in characters.
 *
 * A scheme is an outline, usually a few thousand characters, so almost every one now
 * goes in whole. It was 12000, which cut a longer scheme short and, because the cut
 * kept the opening, fed the first weeks to a lesson that belonged to a later one.
 * The extra input is cheap next to the output it steers.
 */
const MAX_CONTEXT_CHARS = 30000;

const getApiKey = () => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY must be set in the environment");
  return key;
};

const getModel = () => process.env.GEMINI_MODEL || DEFAULT_MODEL;

/**
 * The model that writes lesson notes. GEMINI_NOTE_MODEL, when set, moves notes to a
 * different (say, stronger) model while chat, photo reading and test questions stay on
 * GEMINI_MODEL, with no code change. Unset, notes use GEMINI_MODEL like everything else.
 */
const getNoteModel = () => process.env.GEMINI_NOTE_MODEL || getModel();

const LESSON_NOTE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    objectives: { type: "array", items: { type: "string" } },
    content: { type: "string" },
  },
  required: ["title", "objectives", "content"],
};

/**
 * Trims the scheme to the part that matters for this lesson.
 *
 * A scheme that fits is sent whole. A longer one is cut down to a window around the lesson's
 * week (when it is known), else its sub-topic, else its topic (see schemeWindow.js). Only when
 * none of them is found does this fall back to the opening section.
 *
 * @param {string} schemeText
 * @param {string} [topic]
 * @param {{ weekNumber?: number, weekRange?: string, subTopic?: string }} [lesson] the week as a number, or as the
 *   text a teacher typed ("Week 5"), and the sub-topic, when they are known
 * @returns {string}
 */
function buildContextExcerpt(schemeText, topic, { weekNumber, weekRange, subTopic } = {}) {
  return buildSchemeWindow(schemeText, {
    weekNumber: weekNumber ?? weekFromRange(weekRange),
    topic,
    subTopic,
    maxChars: MAX_CONTEXT_CHARS,
  }).text;
}

/** How much of a chat is handed to the generator, in characters; the newest part wins. */
const MAX_BRIEF_CHARS = 6000;

/**
 * Turns a chat into the brief the generator is given.
 *
 * Both sides are kept: a teacher's "yes, the second one" means nothing without
 * the question it answers. The hidden opening message and any refinement
 * requests are left out — the first only exists to make the AI ask a question,
 * and refinements apply to a note that already exists.
 *
 * @param {Array<{ role: string, kind?: string, content: string }>} messages oldest first
 * @returns {string} empty when the teacher said nothing
 */
function buildTeacherBrief(messages) {
  const turns = (messages || []).filter((m) => (m.kind ?? "chat") === "chat");
  if (!turns.some((m) => m.role === "user")) return "";

  const text = turns.map((m) => `${m.role === "user" ? "Teacher" : "Assistant"}: ${m.content}`).join("\n");
  return text.length > MAX_BRIEF_CHARS ? text.slice(text.length - MAX_BRIEF_CHARS) : text;
}

// The lesson note's own instructions, schema and checks live in LessonNoteGenerator.js.

/**
 * One generateContent call. Throws a readable Error on transport or API failure.
 *
 * @param {object} body
 * @param {{ model?: string, timeoutMs?: number }} [options] model overrides GEMINI_MODEL for this
 *   call; timeoutMs overrides the default for calls that really take longer (a whole lesson note).
 */
async function callGemini(body, { model, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  // GEMINI_BASE_URL exists so tests can point this at a stand-in server; unset, it is Google's.
  const base = (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const url = `${base}/models/${model || getModel()}:generateContent?key=${getApiKey()}`;

  // The current model answers 400 "Request contains an invalid argument" to thinkingBudget: 0.
  // Without it the model thinks as little as it can anyway (checked: no thinking tokens).
  // Every caller comes through here, so this one line fixes all of them.
  if (body.generationConfig) delete body.generationConfig.thinkingConfig;

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    logger.warn("[GEMINI_TEXT] Request failed", { error: error.message });
    throw new Error(`Gemini request failed: ${error.message}`);
  }

  const json = await response.json().catch(() => null);
  if (!response.ok || !json) {
    logger.warn("[GEMINI_TEXT] Non-OK response", { status: response.status, raw: json });

    // Google's own wording for a quota or overload is long, mentions billing
    // dashboards and API keys, and is no use to a teacher. What they can act on
    // is "try again shortly". The real reason stays in the log above.
    const apiStatus = json?.error?.status;
    if (response.status === 429 || apiStatus === "RESOURCE_EXHAUSTED") {
      const error = new Error("The AI service has reached its usage limit for now. Please try again in a few minutes.");
      error.code = "AI_RATE_LIMITED";
      error.status = response.status;
      throw error;
    }
    if (response.status === 503 || apiStatus === "UNAVAILABLE") {
      const error = new Error("The AI service is busy right now. Please try again in a moment.");
      error.code = "AI_BUSY";
      error.status = response.status;
      throw error;
    }

    const error = new Error(json?.error?.message || `Gemini request failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return json;
}

/** Waiting times, here so a test can set them to zero. */
const retryConfig = { busyDelayMs: 2500 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** callGemini, trying once more after a short wait when Google says it is busy. */
async function callWithBusyRetry(body, options) {
  try {
    return await callGemini(body, options);
  } catch (error) {
    if (error.code !== "AI_BUSY") throw error;
    logger.warn("[GEMINI_TEXT] Busy, trying once more");
    await sleep(retryConfig.busyDelayMs);
    return callGemini(body, options);
  }
}

/** A copy of a response schema with every propertyOrdering hint removed. */
function stripPropertyOrdering(schema) {
  if (Array.isArray(schema)) return schema.map(stripPropertyOrdering);
  if (schema && typeof schema === "object") {
    const copy = {};
    for (const [key, value] of Object.entries(schema)) {
      if (key !== "propertyOrdering") copy[key] = stripPropertyOrdering(value);
    }
    return copy;
  }
  return schema;
}

// Flipped to false the first time Google rejects the hint, so later calls skip the doomed attempt.
let propertyOrderingAccepted = true;

/**
 * callGemini for a structured-output request whose schema carries propertyOrdering.
 *
 * Why the hint: unless told otherwise Google writes an object's keys alphabetically, so
 * "answer" came out before "problem" and "steps". For a worked example that means the
 * answer is guessed before the working is done, and for a multiple-choice question the
 * correct option is chosen before the question exists. propertyOrdering makes the model
 * write them in the order a person would.
 *
 * Why the fallback: the hint is documented but this code cannot test it against Google. If
 * Google ever answers 400 to a request carrying it, the request is repeated without it
 * (a worse note beats no note), and the hint is dropped for the rest of the process.
 * Also waits out one "busy" answer, which is common enough to be worth a second try.
 */
async function callGeminiStructured(body, options) {
  const schema = body.generationConfig?.responseSchema;
  const hasOrdering = Boolean(schema) && JSON.stringify(schema).includes('"propertyOrdering"');
  const withoutOrdering = () => ({
    ...body,
    generationConfig: { ...body.generationConfig, responseSchema: stripPropertyOrdering(schema) },
  });

  if (!hasOrdering) return callWithBusyRetry(body, options);
  if (!propertyOrderingAccepted) return callWithBusyRetry(withoutOrdering(), options);

  try {
    return await callWithBusyRetry(body, options);
  } catch (error) {
    if (error.status !== 400) throw error;
    logger.warn("[GEMINI_TEXT] Request rejected with propertyOrdering, repeating without it", { error: error.message });
    const json = await callWithBusyRetry(withoutOrdering(), options);
    propertyOrderingAccepted = false;
    return json;
  }
}

/** An Error with a code the caller can branch on. */
const failure = (message, code) => Object.assign(new Error(message), { code });

/**
 * Reads the JSON a structured-output call returns, and its token usage.
 *
 * The finish reason is checked before parsing, not just when text is missing. A
 * run that stops at the ceiling usually DOES return text — just a JSON document
 * cut off mid-string — so testing only for an empty response reported a
 * truthful-looking "could not be parsed as JSON" that pointed at the wrong cause.
 */
function readStructured(json, { cutOff, declined, empty }) {
  const finish = json.candidates?.[0]?.finishReason;
  const raw = json.candidates?.[0]?.content?.parts?.[0]?.text;

  if (finish === "MAX_TOKENS") {
    logger.warn("[GEMINI_TEXT] Hit the output ceiling", {
      thoughtsTokens: json.usageMetadata?.thoughtsTokenCount,
      outputTokens: json.usageMetadata?.candidatesTokenCount,
    });
    throw failure(cutOff, "AI_CUT_OFF");
  }

  if (!raw) {
    logger.warn("[GEMINI_TEXT] No text in response", { finishReason: finish });
    throw finish === "SAFETY" ? failure(declined, "AI_DECLINED") : failure(empty, "AI_EMPTY");
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logger.warn("[GEMINI_TEXT] Response was not valid JSON", {
      finishReason: finish,
      rawLength: raw.length,
      tail: raw.slice(-120),
    });
    throw failure("Gemini returned a response that could not be parsed as JSON", "AI_BAD_JSON");
  }

  return {
    parsed,
    usage: {
      inputTokens: json.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: json.usageMetadata?.candidatesTokenCount ?? 0,
    },
  };
}

/**
 * Generates one lesson note: the structured (version 2) note, with its prompt,
 * checks and repairs, lives in LessonNoteGenerator. Required here, when first
 * needed, because that file needs this one.
 *
 * @param {object} input see LessonNoteGenerator.generate
 * @returns {Promise<{ parsed: { title: string, objectives: string[], content: string }, structured: object, usage: { inputTokens: number, outputTokens: number } }>}
 */
function generateLessonNote(input) {
  return require("./LessonNoteGenerator").generate(input);
}

/** Revises a structured (version 2) note as the teacher asks. See LessonNoteGenerator.refine. */
function refineStructuredNote(input) {
  return require("./LessonNoteGenerator").refine(input);
}

/** Validates a parsed old-format note and gives it the shape the rest of the app expects. */
function finishNote({ parsed, usage }, topic) {
  if (typeof parsed.content !== "string" || !parsed.content.trim()) {
    throw new Error("Gemini returned an empty lesson note");
  }

  return {
    parsed: {
      title: String(parsed.title || topic || "Lesson Note"),
      objectives: Array.isArray(parsed.objectives) ? parsed.objectives.map((o) => String(o)) : [],
      content: parsed.content,
    },
    usage,
  };
}

/** Rough output cost of one multiple-choice question, in tokens: text, four options, explanation. */
const TOKENS_PER_QUESTION = 170;
const EXAM_OVERHEAD_TOKENS = 400;
const EXAM_MAX_OUTPUT_TOKENS_CAP = 8192;

/**
 * Output ceiling for generating `count` questions. Also what the credit
 * reservation is calculated against, so the two cannot drift.
 */
const examOutputCeiling = (count) =>
  Math.min(EXAM_MAX_OUTPUT_TOKENS_CAP, EXAM_OVERHEAD_TOKENS + TOKENS_PER_QUESTION * Math.max(1, count));

// propertyOrdering makes the model write the question and its options BEFORE it decides
// which one is correct (see callGeminiStructured for why the order matters).
const EXAM_QUESTIONS_SCHEMA = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          correctIndex: { type: "integer" },
          explanation: { type: "string" },
        },
        required: ["text", "options", "correctIndex", "explanation"],
        propertyOrdering: ["text", "options", "correctIndex", "explanation"],
      },
    },
  },
  required: ["questions"],
  propertyOrdering: ["questions"],
};

const DIFFICULTY_GUIDE = {
  easy: "mostly recall: definitions, names, simple facts",
  medium: "a mix of recall and understanding: explain, identify, compare",
  hard: "mostly application and reasoning: work something out, choose the best explanation",
};

const buildExamPrompt = ({ className, subjectName, topic, weekRange, count, difficulty }) => `You are helping a Nigerian secondary school teacher write a multiple-choice test, grounded in their school's own scheme of work.

Test details:
- Class: ${className}
- Subject: ${subjectName}
${topic ? `- Topic: ${topic}` : ""}
${weekRange ? `- Week(s): ${weekRange}` : ""}
- Number of questions: ${count}
- Difficulty: ${difficulty} (${DIFFICULTY_GUIDE[difficulty] || DIFFICULTY_GUIDE.medium})

Write exactly ${count} questions from the scheme of work below. Rules:
- The scheme of work decides WHICH topics the questions cover: ${
  topic || weekRange
    ? "stay inside the topic and week named above, and never ask about a topic from another week"
    : "spread the questions across the topics the scheme of work lists, and ask about nothing it does not list"
}. Within that scope, use your own subject knowledge to write accurate questions; the scheme is only an outline and will not state every fact.
- Never state a fact you are not sure is correct, and check that the option you mark correct really is the only correct one.
- Each question has exactly 4 options and exactly one correct answer. correctIndex is the 0-based position of the correct option.
- Make the wrong options plausible, but clearly wrong to a student who learned the topic. Never use "all of the above" or "none of the above".
- Vary which position holds the correct answer; do not always put it first.
- Keep questions clear and short, in plain language suited to the class. Use Nigerian examples where an example helps.
- Do not repeat a question or test the same fact twice.
- explanation is one short sentence saying why the answer is correct.

Return only the requested JSON.`;

/**
 * Generates multiple-choice questions for a test.
 *
 * @param {object} input
 * @param {string} input.schemeText
 * @param {number} input.count how many questions
 * @param {"easy"|"medium"|"hard"} [input.difficulty]
 * @returns {Promise<{ questions: unknown, usage: { inputTokens: number, outputTokens: number } }>}
 */
async function generateExamQuestions({ schemeText, className, subjectName, topic, weekRange, count, difficulty = "medium" }) {
  const excerpt = buildContextExcerpt(schemeText, topic, { weekRange });
  if (!excerpt) {
    throw new Error("This scheme of work has no readable text, so questions cannot be written from it.");
  }

  const json = await callGeminiStructured({
    contents: [
      {
        parts: [
          { text: buildExamPrompt({ className, subjectName, topic, weekRange, count, difficulty }) },
          { text: `\n\nSCHEME OF WORK:\n${excerpt}` },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: EXAM_QUESTIONS_SCHEMA,
      maxOutputTokens: examOutputCeiling(count),
      thinkingConfig: { thinkingBudget: 0 },
    },
  });

  const { parsed, usage } = readStructured(json, {
    cutOff: "The questions were cut off before they finished. Try fewer questions at a time.",
    declined: "Gemini declined to write questions for this. Try rewording the topic.",
    empty: "Gemini returned no questions",
  });

  return { questions: parsed.questions, usage };
}

/**
 * Output ceiling for one chat turn. A reply is a few sentences; keeping the
 * ceiling low is also what keeps the credit reservation for a turn small.
 */
const CHAT_MAX_OUTPUT_TOKENS = 768;

const CHAT_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
    readyToGenerate: { type: "boolean" },
  },
  required: ["reply", "readyToGenerate"],
};

const buildChatSystemPrompt = ({ className, subjectName, topic, weekRange, duration, excerpt }) => `You are a friendly teaching assistant helping a Nigerian secondary school teacher plan ONE lesson note before it is written. Your job is to find out how THIS teacher wants to teach it, so the note is specific to their class and not generic.

Lesson: ${subjectName}, ${className}${topic ? `, topic: ${topic}` : ""}${weekRange ? `, week(s): ${weekRange}` : ""}${duration ? `, duration: ${duration}` : ""}.

How to behave:
- Ask at most two short questions at a time. Useful things to learn: what the class already knows, how able or mixed the class is, the teaching method they prefer (discussion, demonstration, group work, practical), resources they actually have (no projector, only a board, local materials), local examples that suit their pupils, how they like to test understanding, and how long or detailed the note should be.
- Accept what they tell you. If they give an instruction ("make it more practical", "use market examples"), agree briefly and build on it. Do not argue or repeat a question they have answered.
- You do NOT write the lesson note in this chat. Never output the note itself.
- The scheme of work below is the authority on WHICH topic the lesson covers. If the teacher asks for a different topic, say so kindly and suggest how it could fit.
- The teacher's own choices are never refused: the reference textbook their school uses (any textbook they name, whether or not the scheme of work mentions it), the method, the examples, the resources and the diagrams. Agree, and say in a few words how the note will use it. The note will list that textbook under references, and every lesson that needs a picture gets a labelled diagram block with drawing steps.
- Once you know enough to write something specific (usually after two or three exchanges), or the teacher says to go ahead, set readyToGenerate to true and say in one or two sentences what you will write.
- Plain text only, no markdown, no lists. Keep every reply under 80 words.

Return only the requested JSON: reply (what you say to the teacher) and readyToGenerate.

SCHEME OF WORK:
${excerpt}`;

/**
 * One turn of the planning chat.
 *
 * @param {object} input
 * @param {Array<{ role: "user" | "model", content: string }>} input.history oldest first; must start and end with a user turn
 * @returns {Promise<{ reply: string, readyToGenerate: boolean, usage: { inputTokens: number, outputTokens: number } }>}
 */
async function chatTurn({ history, schemeText, className, subjectName, topic, weekRange, duration }) {
  const excerpt = buildContextExcerpt(schemeText, topic, { weekRange });
  if (!excerpt) {
    throw new Error("This scheme of work has no readable text, so a lesson note cannot be planned from it.");
  }

  const json = await callGemini({
    systemInstruction: {
      parts: [{ text: buildChatSystemPrompt({ className, subjectName, topic, weekRange, duration, excerpt }) }],
    },
    contents: history.map((m) => ({ role: m.role, parts: [{ text: m.content }] })),
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: CHAT_SCHEMA,
      maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
      thinkingConfig: { thinkingBudget: 0 },
    },
  });

  const { parsed, usage } = readStructured(json, {
    cutOff: "The reply was cut off. Please send your message again.",
    declined: "Gemini declined to reply to that. Try rewording your message.",
    empty: "Gemini returned no reply",
  });

  if (typeof parsed.reply !== "string" || !parsed.reply.trim()) {
    throw new Error("Gemini returned an empty reply");
  }

  return { reply: parsed.reply.trim(), readyToGenerate: parsed.readyToGenerate === true, usage };
}

/**
 * Revises a finished note WRITTEN IN THE OLD FORMAT as the teacher asks, returning
 * the whole new note. Notes with a structure are revised by refineStructuredNote.
 *
 * @returns {Promise<{ parsed: { title: string, objectives: string[], content: string }, usage: { inputTokens: number, outputTokens: number } }>}
 */
async function refineNote({ schemeText, className, subjectName, topic, note, instruction }) {
  const excerpt = buildContextExcerpt(schemeText, topic);

  const json = await callGemini({
    contents: [
      {
        parts: [
          {
            text: `You are helping a Nigerian secondary school teacher revise a lesson note for ${subjectName}, ${className}. Apply the teacher's request to the note below and return the COMPLETE revised note.

Rules:
- Change only what the request asks for. Keep every other part, and the section structure, as it is.
- The scheme of work decides WHAT is covered: do not add topics, facts or figures it does not contain. Examples, activities, wording, depth and length are yours to change as asked.
- The objectives array holds each learning objective as its own short string.

Return only the requested JSON.`,
          },
          { text: `\n\nSCHEME OF WORK:\n${excerpt}` },
          { text: `\n\nCURRENT NOTE:\nTitle: ${note.title}\nObjectives:\n${note.objectives.map((o) => `- ${o}`).join("\n")}\n\n${note.content}` },
          { text: `\n\nTEACHER'S REQUEST:\n${instruction}` },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: LESSON_NOTE_SCHEMA,
      maxOutputTokens: LEGACY_NOTE_MAX_OUTPUT_TOKENS,
      thinkingConfig: { thinkingBudget: 0 },
    },
  });

  return finishNote(
    readStructured(json, {
      cutOff: "The revised note was cut off before it finished. Try asking for a smaller change.",
      declined: "Gemini declined to make that change. Try rewording the request.",
      empty: "Gemini returned no revised note",
    }),
    note.title
  );
}

module.exports = {
  callGemini,
  callGeminiStructured,
  stripPropertyOrdering,
  retryConfig,
  readStructured,
  getApiKey,
  generateLessonNote,
  refineStructuredNote,
  chatTurn,
  refineNote,
  generateExamQuestions,
  examOutputCeiling,
  buildTeacherBrief,
  CHAT_MAX_OUTPUT_TOKENS,
  MAX_BRIEF_CHARS,
  getModel,
  getNoteModel,
  buildContextExcerpt,
  LEGACY_NOTE_MAX_OUTPUT_TOKENS,
  MAX_CONTEXT_CHARS,
};
