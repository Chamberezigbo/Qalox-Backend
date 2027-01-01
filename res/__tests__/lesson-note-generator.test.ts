// The lesson note generator talks to Gemini several times for one note: a draft, a repair when the
// checks complain, and (for calculation subjects) an independent re-solve. Google is stood in for by a
// router on `fetch`, so each test says exactly what Google "answers" to which kind of call and then
// checks what the generator did with it, and what it cost.
jest.mock("../config/logger", () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../util/prisma", () => ({}));

// A module, so its names stay its own.
export {};

const Gemini = require("../Services/GeminiTextService");
const Generator = require("../Services/LessonNoteGenerator");
const Structure = require("../util/lessonNoteStructure");
const AiCreditService = require("../Services/AiCreditService");
const {
  BIOLOGY_SCHEME, MATHS_SCHEME, SCIENCE_INFO, goodScienceReply, goodCalculationReply,
} = require("./helpers/lessonNoteFixtures");

// ---- a stand-in for Google ----------------------------------------------------

const ok = (obj: unknown, { input = 1000, output = 500, finishReason = "STOP" } = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(obj) }] } }],
    usageMetadata: { promptTokenCount: input, candidatesTokenCount: output },
  }),
});

const rawText = (text: string) => ({
  ok: true,
  status: 200,
  json: async () => ({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
  }),
});

const cutOff = () => ok({ title: "Photo" }, { finishReason: "MAX_TOKENS" });

const failing = (status: number, error: object) => ({ ok: false, status, json: async () => ({ error }) });

type Call = { kind: "note" | "check" | "fix"; body: any };

/**
 * Answers each call by what it is: a note (the queue, in order), the answer check, or the correction.
 * Returns the calls made, so a test can look at what was asked.
 */
function routeFetch({ notes = [], check, fix }: { notes?: any[]; check?: any; fix?: any }): Call[] {
  const queue = [...notes];
  const calls: Call[] = [];
  (global as any).fetch = jest.fn(async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const properties = body.generationConfig?.responseSchema?.properties || {};
    const kind = properties.fixes ? "fix" : properties.results ? "check" : "note";
    calls.push({ kind, body });

    if (kind === "check") return check ?? failing(500, { message: "no answer set up for the check" });
    if (kind === "fix") return fix ?? failing(500, { message: "no answer set up for the fix" });
    const next = queue.shift();
    if (!next) throw new Error("the generator made a note call the test did not expect");
    return next;
  });
  return calls;
}

const kinds = (calls: Call[]) => calls.map((c) => c.kind);
const textOf = (call: Call) => JSON.stringify(call.body.contents);

// ---- what a teacher asks for --------------------------------------------------

const science = {
  schemeText: BIOLOGY_SCHEME,
  className: "SS 2",
  subjectName: "Biology",
  weekNumber: 5,
  topic: "Photosynthesis",
  duration: "40 minutes",
  lessonDate: "2026-12-28",
  info: { term: "First Term", session: "2026/2027" },
};

const mathsLesson = {
  schemeText: MATHS_SCHEME,
  className: "JSS 2",
  subjectName: "Mathematics",
  weekNumber: 3,
  topic: "Fractions",
  duration: "40 minutes",
  lessonDate: "2026-12-28",
  info: { term: "First Term", session: "2026/2027" },
};

const mathsChecked = (overrides: Record<string, string> = {}) => ({
  results: [
    { id: "ex-1-0", workings: "LCM 6", finalAnswer: overrides["ex-1-0"] ?? "5/6" },
    { id: "ex-1-1", workings: "LCM 12", finalAnswer: overrides["ex-1-1"] ?? "17/12" },
    { id: "ev-0", workings: "LCM 20", finalAnswer: overrides["ev-0"] ?? "13/20" },
    { id: "ev-1", workings: "LCM 6", finalAnswer: overrides["ev-1"] ?? "1/2" },
    { id: "ev-2", workings: "LCM 8", finalAnswer: overrides["ev-2"] ?? "5/8" },
    { id: "ev-3", workings: "LCM 10", finalAnswer: overrides["ev-3"] ?? "1/5" },
  ],
});

const stagesOf = () => {
  const stages: Array<[string, number]> = [];
  return { stages, onStage: (stage: string, progress: number) => stages.push([stage, progress]) };
};

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test";
  delete process.env.GEMINI_NOTE_MODEL;
  delete process.env.GEMINI_BASE_URL;
  process.env.GEMINI_MODEL = "chat-model";
  Gemini.retryConfig.busyDelayMs = 0;
});

// ---- writing a note -----------------------------------------------------------

describe("generate: a note that passes the checks first time", () => {
  it("makes one call, fills the general information from the school's records, and reports its stages", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    const { stages, onStage } = stagesOf();

    const out = await Generator.generate({ ...science, onStage });

    expect(kinds(calls)).toEqual(["note"]);
    expect(out.structured.info).toEqual(SCIENCE_INFO);
    expect(out.parsed.title).toBe("Photosynthesis");
    expect(out.parsed.content).toContain("## A. General Lesson Information");
    expect(out.parsed.objectives).toHaveLength(4);
    expect(out.usage).toEqual({ inputTokens: 1000, outputTokens: 500 });
    expect(out.structured.warnings).toEqual([]);
    expect(stages).toEqual([["Drafting lesson note", 35], ["Checking the note", 65]]);
  });

  it("sends the scheme as scope, the lesson to write, and the standing rules", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });

    await Generator.generate(science);

    const { body } = calls[0];
    const system = body.systemInstruction.parts[0].text;
    expect(system).toContain("decides WHICH topic and sub-topic this lesson covers");
    expect(system).toContain("Never invent syllabus items, textbook titles");
    expect(system).toContain("SS 2, students of about 16");
    // The document numbers the working and mixed numbers have one spelling, so the AI is told both.
    expect(system).toContain("no numbers or \"Step\" label");
    expect(system).toContain("never 2 (1/2), which reads as a multiplication");
    // Subscripts and powers are written with their own characters, not with _ and ^ (the screen showed "log_4 16").
    expect(system).toContain("Never use _ or ^ for a subscript or a power: write log₄ 16, x² and aⁿ");

    const sent = textOf(calls[0]);
    expect(sent).toContain("- Week: 5");
    expect(sent).toContain("- Topic: Photosynthesis");
    expect(sent).toContain("- Date of the lesson: 28 December 2026");
    expect(sent).toContain("- Term: First Term, 2026/2027");
    expect(sent).toContain("Week 5: Photosynthesis - how green plants make food");

    expect(body.generationConfig.maxOutputTokens).toBe(Generator.NOTE_MAX_OUTPUT_TOKENS);
    expect(body.generationConfig.responseSchema.propertyOrdering[0]).toBe("title");
    expect(body.generationConfig.thinkingConfig).toBeUndefined();
  });

  it("uses GEMINI_NOTE_MODEL for the note when it is set, and the ordinary model when it is not", async () => {
    let calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate(science);
    expect((global as any).fetch.mock.calls[0][0]).toContain("models/chat-model:generateContent");
    expect(kinds(calls)).toEqual(["note"]);

    process.env.GEMINI_NOTE_MODEL = "stronger-model";
    calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate(science);
    expect((global as any).fetch.mock.calls[0][0]).toContain("models/stronger-model:generateContent");
  });

  it("takes the topic from the scheme entry when the teacher left it blank", async () => {
    routeFetch({ notes: [ok(goodScienceReply())] });
    const out = await Generator.generate({ ...science, topic: "" });
    expect(out.structured.info.topic).toBe("Photosynthesis");
  });

  it("works out the week from the text when no number was given", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    const out = await Generator.generate({ ...science, weekNumber: undefined, weekRange: "Week 5" });
    expect(out.structured.info).toMatchObject({ week: "Week 5", weekNumber: 5 });
    expect(textOf(calls[0])).toContain("- Week: 5");
  });

  it("puts the teacher's own instructions in the request, marked as how, not what", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate({ ...science, teacherBrief: "Teacher: use market examples" });
    expect(textOf(calls[0])).toContain("market examples");
    expect(textOf(calls[0])).toContain("decide HOW the lesson is taught");
  });

  it("refuses a scheme with no readable text, before calling Google", async () => {
    const calls = routeFetch({});
    await expect(Generator.generate({ ...science, schemeText: "   " })).rejects.toThrow("no readable text");
    expect(calls).toHaveLength(0);
  });

  it("does not run the answer check on a subject that is not a calculation", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate(science);
    expect(kinds(calls)).not.toContain("check");
  });

  it("waits for each progress report before it goes on, so two reports can never land out of order", async () => {
    routeFetch({ notes: [ok(goodScienceReply())] });
    const log: string[] = [];
    const onStage = async (stage: string) => {
      log.push(`start ${stage}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`end ${stage}`);
    };

    await Generator.generate({ ...science, onStage });

    expect(log).toEqual([
      "start Drafting lesson note", "end Drafting lesson note",
      "start Checking the note", "end Checking the note",
    ]);
  });

  it("still delivers the note when a progress report cannot be saved", async () => {
    routeFetch({ notes: [ok(goodScienceReply())] });
    const onStage = jest.fn(() => Promise.reject(new Error("database busy")));

    const out = await Generator.generate({ ...science, onStage });

    expect(out.structured.title).toBe("Photosynthesis");
    expect(onStage).toHaveBeenCalledTimes(2);
  });
});

describe("generate: repairing a note", () => {
  it("asks once for a repair, shows the AI what was wrong, and keeps the better note", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply({ evaluation: [] })), ok(goodScienceReply())] });
    const { stages, onStage } = stagesOf();

    const out = await Generator.generate({ ...science, onStage });

    expect(kinds(calls)).toEqual(["note", "note"]);
    const repairTurns = calls[1].body.contents;
    expect(repairTurns.map((t: any) => t.role)).toEqual(["user", "model", "user"]);
    expect(repairTurns[2].parts[0].text).toContain("Your note has problems");
    expect(repairTurns[2].parts[0].text).toContain("There are no evaluation questions");
    expect(JSON.parse(repairTurns[1].parts[0].text).evaluation).toEqual([]);

    expect(out.structured.evaluation).toHaveLength(4);
    expect(out.usage).toEqual({ inputTokens: 2000, outputTokens: 1000 });
    expect(stages.map(([s]) => s)).toEqual(["Drafting lesson note", "Checking the note", "Fixing a few things"]);
  });

  it("keeps the first draft when the repair is no better, and tells the teacher what is still wrong", async () => {
    const draft = goodScienceReply({ materials: [] });
    const worse = goodScienceReply({ materials: [], introduction: "Short." });
    const calls = routeFetch({ notes: [ok(draft), ok(worse)] });

    const out = await Generator.generate(science);

    expect(kinds(calls)).toEqual(["note", "note"]);
    expect(out.structured.introduction).toBe(draft.introduction);
    expect(out.structured.warnings).toContain("No instructional materials are listed.");
  });

  it("does not stop the note when only the repair call fails", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ materials: [] })), failing(500, { message: "boom" })] });
    const out = await Generator.generate(science);
    expect(out.structured.warnings).toContain("No instructional materials are listed.");
  });

  it("gives up with a plain message when the note is still unusable after the repair", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply({ evaluation: [] })), ok(goodScienceReply({ evaluation: [] }))] });

    const error = await Generator.generate(science).catch((e: any) => e);

    expect(kinds(calls)).toEqual(["note", "note"]);
    expect(error.code).toBe("AI_NOTE_INCOMPLETE");
    expect(error.message).toContain("could not write a complete lesson note");
    expect(error.issues.map((i: any) => i.code)).toContain("evaluation_missing");
  });

  it("rethrows the repair's own failure when the draft was unusable and the repair could not help", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ evaluation: [] })), failing(500, { message: "boom" })] });
    await expect(Generator.generate(science)).rejects.toThrow("boom");
  });
});

describe("generate: the right week", () => {
  const weekFour = () =>
    goodScienceReply({
      schemeMatch: { week: "Week 4", quote: "Week 4: Cell division - mitosis and meiosis", topic: "Cell division", subTopic: "" },
    });

  it("refuses a note written from another week when nothing explains the difference", async () => {
    routeFetch({ notes: [ok(weekFour()), ok(weekFour())] });

    const error = await Generator.generate({ ...science, topic: "" }).catch((e: any) => e);

    expect(error.code).toBe("AI_NOTE_INCOMPLETE");
    expect(error.message).toContain("could not be matched to Week 5");
  });

  it("tells the AI which field to fill, but tells the teacher in plain words when it still did not say which scheme line it used", async () => {
    const noQuote = goodScienceReply({ schemeMatch: { week: "Week 5", topic: "Photosynthesis", subTopic: "", quote: "" } });
    const calls = routeFetch({ notes: [ok(noQuote), ok(noQuote)] });

    const out = await Generator.generate(science);

    expect(textOf(calls[1])).toContain("schemeMatch.quote");
    const shown = out.structured.warnings.join(" ");
    expect(shown).toContain("did not say which line of your scheme of work");
    expect(shown).not.toContain("schemeMatch");
  });

  it("only warns when the teacher's own topic really is listed under another week", async () => {
    routeFetch({ notes: [ok(weekFour()), ok(weekFour())] });

    const out = await Generator.generate({ ...science, topic: "Cell division" });

    expect(out.structured.warnings.join(" ")).toContain('lists this topic under "Week 4", not Week 5');
  });
});

describe("generate: a reply that comes back damaged", () => {
  it("asks again, more compactly, after a reply that was cut off", async () => {
    const calls = routeFetch({ notes: [cutOff(), ok(goodScienceReply())] });

    const out = await Generator.generate(science);

    expect(kinds(calls)).toEqual(["note", "note"]);
    expect(textOf(calls[1])).toContain("cut off before it finished");
    expect(out.structured.title).toBe("Photosynthesis");
    expect(out.usage).toEqual({ inputTokens: 1000, outputTokens: 500 });
  });

  it("gives up after a second cut-off, naming the cause", async () => {
    const calls = routeFetch({ notes: [cutOff(), cutOff()] });
    const error = await Generator.generate(science).catch((e: any) => e);
    expect(calls).toHaveLength(2);
    expect(error.code).toBe("AI_CUT_OFF");
    expect(error.message).toContain("cut off");
  });

  it("asks again after a reply that is not valid JSON", async () => {
    const calls = routeFetch({ notes: [rawText("{not json"), ok(goodScienceReply())] });
    await Generator.generate(science);
    expect(kinds(calls)).toEqual(["note", "note"]);
    expect(textOf(calls[1])).toContain("not valid JSON");
  });

  it("does not ask again after a refusal", async () => {
    const declined = { ok: true, status: 200, json: async () => ({ candidates: [{ finishReason: "SAFETY" }] }) };
    const calls = routeFetch({ notes: [declined] });
    const error = await Generator.generate(science).catch((e: any) => e);
    expect(calls).toHaveLength(1);
    expect(error.code).toBe("AI_DECLINED");
  });

  it("waits out one busy answer, and does not retry a quota error", async () => {
    let calls = routeFetch({ notes: [failing(503, { status: "UNAVAILABLE", message: "overloaded" }), ok(goodScienceReply())] });
    await Generator.generate(science);
    expect((global as any).fetch).toHaveBeenCalledTimes(2);
    expect(kinds(calls)).toEqual(["note", "note"]);

    calls = routeFetch({ notes: [failing(429, { status: "RESOURCE_EXHAUSTED", message: "quota" })] });
    const error = await Generator.generate(science).catch((e: any) => e);
    expect((global as any).fetch).toHaveBeenCalledTimes(1);
    expect(error.code).toBe("AI_RATE_LIMITED");
  });
});

describe("generate: references", () => {
  it("removes a book the scheme never names, and says so", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ references: ["Essential Biology for Senior Secondary Schools by A. Writer"] }))] });
    const out = await Generator.generate(science);
    expect(out.structured.references).toEqual([]);
    expect(out.structured.warnings.join(" ")).toContain("reference book the AI suggested was removed");
  });

  it("keeps a book the scheme does name", async () => {
    const scheme = `${BIOLOGY_SCHEME}\nTextbook: New School Biology for Senior Secondary Schools, Book 2`;
    routeFetch({ notes: [ok(goodScienceReply({ references: ["New School Biology, Book 2"] }))] });
    const out = await Generator.generate({ ...science, schemeText: scheme });
    expect(out.structured.references).toEqual(["New School Biology, Book 2"]);
  });
});

describe("generate: the teacher's reference textbook", () => {
  it("shows the AI the textbook as the teacher's choice, which the scheme does not have to name", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate({ ...science, referenceBook: "Essential Biology" });
    const sent = textOf(calls[0]);
    expect(sent).toContain("REFERENCE TEXTBOOK (chosen by the teacher; it does not have to appear in the scheme of work): Essential Biology");
  });

  it("says nothing about a textbook when none was chosen", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate(science);
    expect(textOf(calls[0])).not.toContain("REFERENCE TEXTBOOK");
  });

  it("keeps the textbook in the references although the scheme never names it, without a warning", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ references: ["Essential Biology"] }))] });
    const out = await Generator.generate({ ...science, referenceBook: "Essential Biology" });
    expect(out.structured.references).toEqual(["Essential Biology"]);
    expect(out.structured.warnings.join(" ")).not.toContain("removed");
  });

  it("adds the textbook when the AI forgot it, and puts it first", async () => {
    const scheme = `${BIOLOGY_SCHEME}\nTextbook: New School Biology for Senior Secondary Schools, Book 2`;
    routeFetch({ notes: [ok(goodScienceReply({ references: ["New School Biology, Book 2"] }))] });
    const out = await Generator.generate({ ...science, schemeText: scheme, referenceBook: "Essential Biology" });
    expect(out.structured.references).toEqual(["Essential Biology", "New School Biology, Book 2"]);
  });

  it("still removes a book the AI made up, and keeps the teacher's", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ references: ["Modern Biology Explained", "Essential Biology"] }))] });
    const out = await Generator.generate({ ...science, referenceBook: "Essential Biology" });
    expect(out.structured.references).toEqual(["Essential Biology"]);
    expect(out.structured.warnings.join(" ")).toContain("neither your scheme of work nor you named it");
  });

  it("accepts a book the teacher named in the planning chat, but not one only the assistant suggested", async () => {
    const brief = "Assistant: Which book do you use?\nTeacher: Please follow New Age Biology.\nAssistant: We could also use Modern Biology Explained.\nTeacher: No, just the first.";
    routeFetch({ notes: [ok(goodScienceReply({ references: ["New Age Biology", "Modern Biology Explained"] }))] });
    const out = await Generator.generate({ ...science, teacherBrief: brief });
    expect(out.structured.references).toEqual(["New Age Biology"]);
  });

  it("cleans the name the browser sent", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate({ ...science, referenceBook: "  Essential\n   Biology  " });
    expect(textOf(calls[0])).toContain(": Essential Biology");
  });
});

describe("teacherWords", () => {
  it("keeps only the teacher's lines of a chat", () => {
    const brief = "Assistant: Hello?\nTeacher: Use diagrams.\nAssistant: Yes.\nTeacher: And a quiz.";
    expect(Generator.teacherWords(brief)).toBe("Use diagrams.\nAnd a quiz.");
    expect(Generator.teacherWords("")).toBe("");
  });
});

describe("generate: diagrams", () => {
  const diagram = { title: "Section of a leaf", whatToDraw: "A cut leaf showing its layers.", labels: ["Cuticle", "Palisade layer", "Stoma"], drawingSteps: ["Draw the outline."] };
  const steps = () => goodScienceReply().presentation;
  const replyWithDiagram = (extra: object = {}) =>
    goodScienceReply({ presentation: [{ ...steps()[0], diagram: { ...diagram, ...extra } }, ...steps().slice(1)] });

  it("asks for a diagram on the step that needs one, as an optional part of a step", () => {
    const step = Generator.NOTE_SCHEMA.properties.presentation.items;
    expect(step.properties.diagram.properties.labels.type).toBe("array");
    expect(step.required).not.toContain("diagram");
    expect(step.propertyOrdering).toContain("diagram");
    expect(step.properties.diagram.propertyOrdering).toEqual(["title", "whatToDraw", "labels", "drawingSteps"]);
  });

  it("tells the AI what a diagram is, and to give one whenever the teacher asks", () => {
    const system = Generator.buildSystemInstruction({ levelGuide: "x" });
    expect(system).toContain("diagram: give a step ONE diagram");
    expect(system).toContain("When the teacher asks for diagrams, every step that teaches something visual gets one");
  });

  it("keeps the diagram the AI wrote, with no picture, even if the AI invented a file name", async () => {
    routeFetch({ notes: [ok(replyWithDiagram({ imageKey: "lesson-notes/7/9/diagrams/aaaaaaaaaaaaaaaa.png" }))] });
    const out = await Generator.generate(science);
    expect(out.structured.presentation[0].diagram).toMatchObject({ title: "Section of a leaf", labels: ["Cuticle", "Palisade layer", "Stoma"], imageKey: "" });
    expect(out.parsed.content).toContain("**Diagram: Section of a leaf**");
  });

  it("asks once more when the teacher asked for diagrams and the note has none, and keeps the repaired note", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply()), ok(replyWithDiagram())] });
    const out = await Generator.generate({ ...science, teacherBrief: "Assistant: Anything else?\nTeacher: Please add diagrams, biology always has them." });

    expect(kinds(calls)).toEqual(["note", "note"]);
    expect(textOf(calls[1])).toContain("The teacher asked for diagrams but no step has a diagram");
    expect(out.structured.presentation[0].diagram).not.toBeNull();
    expect(out.structured.warnings.join(" ")).not.toContain("You asked for a diagram");
  });

  it("tells the teacher, in plain words, when the repair still gave none", async () => {
    routeFetch({ notes: [ok(goodScienceReply()), ok(goodScienceReply())] });
    const out = await Generator.generate({ ...science, teacherBrief: "Teacher: add a diagram" });
    expect(out.structured.warnings.join(" ")).toContain("You asked for a diagram and the AI did not add one");
  });

  it("does not ask for a repair over a word the assistant said", async () => {
    const calls = routeFetch({ notes: [ok(goodScienceReply())] });
    await Generator.generate({ ...science, teacherBrief: "Assistant: Shall I add a diagram?\nTeacher: No thanks." });
    expect(kinds(calls)).toEqual(["note"]);
  });
});

// ---- double-checking the calculations ----------------------------------------------

describe("generate: calculation subjects", () => {
  it("re-solves the problems independently, without showing the AI the note's answers", async () => {
    const calls = routeFetch({ notes: [ok(goodCalculationReply())], check: ok(mathsChecked()) });
    const { stages, onStage } = stagesOf();

    const out = await Generator.generate({ ...mathsLesson, onStage });

    expect(kinds(calls)).toEqual(["note", "check"]);
    expect(out.structured.warnings).toEqual([]);
    expect(stages).toContainEqual(["Checking the answers", 75]);
    expect(out.usage).toEqual({ inputTokens: 2000, outputTokens: 1000 });

    const asked = textOf(calls[1]);
    expect(asked).toContain("Add 1/2 + 1/3.");
    expect(asked).toContain("Add 1/4 + 2/5.");
    expect(asked).not.toContain("13/20");
    expect(asked).not.toContain("17/12");
    expect(calls[1].body.generationConfig.temperature).toBe(0);
    expect(calls[1].body.generationConfig.maxOutputTokens).toBe(Generator.CHECK_MAX_OUTPUT_TOKENS);
  });

  it("treats the same number written differently as agreement", async () => {
    routeFetch({
      notes: [ok(goodCalculationReply())],
      check: ok(mathsChecked({ "ex-1-1": "1 5/12", "ev-1": "0.5" })),
    });
    const out = await Generator.generate(mathsLesson);
    expect(out.structured.warnings).toEqual([]);
  });

  it("corrects an evaluation answer the independent check disagrees with", async () => {
    const wrong = goodCalculationReply();
    wrong.evaluation[0] = { question: "Add 1/4 + 2/5.", answer: "12/20", marks: 2 };
    const calls = routeFetch({
      notes: [ok(wrong)],
      check: ok(mathsChecked()),
      fix: ok({
        fixes: [
          {
            id: "ev-0",
            steps: ["The LCM of 4 and 5 is 20.", "1/4 = 5/20 and 2/5 = 8/20.", "5/20 + 8/20 = 13/20."],
            answer: "13/20",
          },
        ],
      }),
    });

    const out = await Generator.generate(mathsLesson);

    expect(kinds(calls)).toEqual(["note", "check", "fix"]);
    expect(textOf(calls[2])).toContain("The note's answer: 12/20");
    expect(textOf(calls[2])).toContain("The independent answer: 13/20");
    expect(out.structured.evaluation[0].answer).toContain("13/20");
    expect(out.structured.evaluation[0].answer).toContain("5/20 + 8/20");
    // The note no longer says what the AI first wrote, so the teacher is told, even though the correction is probably right.
    expect(out.structured.warnings).toEqual([
      'The answer to the evaluation question "Add 1/4 + 2/5." was corrected after an independent check. Please confirm it is right.',
    ]);
  });

  it("matches the check's answers to the problems even when the AI hands the ids back in brackets", async () => {
    const wrong = goodCalculationReply();
    wrong.evaluation[0] = { question: "Add 1/4 + 2/5.", answer: "12/20", marks: 2 };
    const bracketed = { results: mathsChecked().results.map((r: any) => ({ ...r, id: `[${r.id}]` })) };
    const calls = routeFetch({
      notes: [ok(wrong)],
      check: ok(bracketed),
      fix: ok({ fixes: [{ id: " [ev-0] ", steps: ["LCM is 20.", "5/20 + 8/20 = 13/20."], answer: "13/20" }] }),
    });

    const out = await Generator.generate(mathsLesson);

    // Without the brackets being ignored the check would have matched nothing and quietly passed the wrong answer.
    expect(kinds(calls)).toEqual(["note", "check", "fix"]);
    expect(out.structured.evaluation[0].answer).toContain("13/20");
  });

  it("leaves a worked example as it was, and flags it, when the correction brings no working with it", async () => {
    const wrong = goodCalculationReply();
    wrong.presentation[1].examples[0] = { problem: "Add 1/2 + 1/3.", steps: ["Add the tops.", "Add the bottoms."], answer: "2/5" };
    routeFetch({
      notes: [ok(wrong)],
      check: ok(mathsChecked()),
      fix: ok({ fixes: [{ id: "ex-1-0", steps: ["It is 5/6."], answer: "5/6" }] }),
    });

    const out = await Generator.generate(mathsLesson);

    // A new answer under the old working would contradict itself, so neither is changed.
    expect(out.structured.presentation[1].examples[0]).toEqual({
      problem: "Add 1/2 + 1/3.",
      steps: ["Add the tops.", "Add the bottoms."],
      answer: "2/5",
    });
    expect(out.structured.warnings).toHaveLength(1);
    expect(out.structured.warnings[0]).toContain('Check the answer to the worked example "Add 1/2 + 1/3."');
  });

  it("does not take two answers for a disagreement because they share a number with the working", async () => {
    const reply = goodCalculationReply();
    reply.evaluation[1] = { question: "Find the area of a 8 cm by 5 cm rectangle.", answer: "8 \u00d7 5 = 40 cm\u00b2", marks: 2 };
    const checked = mathsChecked();
    checked.results[3] = { id: "ev-1", workings: "8 x 5", finalAnswer: "Area = 8 \u00d7 5 = 40 cm\u00b2" };
    const calls = routeFetch({ notes: [ok(reply)], check: ok(checked) });

    const out = await Generator.generate(mathsLesson);

    expect(kinds(calls)).toEqual(["note", "check"]);
    expect(out.structured.warnings).toEqual([]);
  });

  it("does catch a wrong result that only looks right because it repeats the numbers of the working", async () => {
    const reply = goodCalculationReply();
    reply.evaluation[1] = { question: "Find the area of a 8 cm by 5 cm rectangle.", answer: "8 \u00d7 5 = 45 cm\u00b2", marks: 2 };
    const checked = mathsChecked();
    checked.results[3] = { id: "ev-1", workings: "8 x 5", finalAnswer: "Area = 8 \u00d7 5 = 40 cm\u00b2" };
    const calls = routeFetch({
      notes: [ok(reply)],
      check: ok(checked),
      fix: ok({ fixes: [{ id: "ev-1", steps: ["Area = length x width.", "8 x 5 = 40."], answer: "40 cm\u00b2" }] }),
    });

    const out = await Generator.generate(mathsLesson);

    expect(kinds(calls)).toEqual(["note", "check", "fix"]);
    expect(out.structured.evaluation[1].answer).toContain("40 cm\u00b2");
  });

  it("replaces the working of a worked example that was wrong", async () => {
    const wrong = goodCalculationReply();
    wrong.presentation[1].examples[0] = { problem: "Add 1/2 + 1/3.", steps: ["Add the tops.", "Add the bottoms."], answer: "2/5" };
    routeFetch({
      notes: [ok(wrong)],
      check: ok(mathsChecked()),
      fix: ok({
        fixes: [{ id: "ex-1-0", steps: ["The LCM of 2 and 3 is 6.", "3/6 + 2/6 = 5/6."], answer: "5/6" }],
      }),
    });

    const out = await Generator.generate(mathsLesson);

    expect(out.structured.presentation[1].examples[0]).toEqual({
      problem: "Add 1/2 + 1/3.",
      steps: ["The LCM of 2 and 3 is 6.", "3/6 + 2/6 = 5/6."],
      answer: "5/6",
    });
  });

  it("still delivers the note, with a warning, when the check cannot run", async () => {
    routeFetch({ notes: [ok(goodCalculationReply())], check: failing(500, { message: "boom" }) });
    const out = await Generator.generate(mathsLesson);
    expect(out.structured.title).toBe("Adding and Subtracting Unlike Fractions");
    expect(out.structured.warnings).toEqual(["The answers could not be double-checked automatically. Please check the calculations yourself."]);
  });

  it("flags the answer for the teacher when the correction cannot run, and leaves the note's answer alone", async () => {
    const wrong = goodCalculationReply();
    wrong.evaluation[0] = { question: "Add 1/4 + 2/5.", answer: "12/20", marks: 2 };
    routeFetch({ notes: [ok(wrong)], check: ok(mathsChecked()), fix: failing(500, { message: "boom" }) });

    const out = await Generator.generate(mathsLesson);

    expect(out.structured.evaluation[0].answer).toBe("12/20");
    expect(out.structured.warnings).toHaveLength(1);
    expect(out.structured.warnings[0]).toContain('Check the answer to the evaluation question "Add 1/4 + 2/5."');
  });

  it("flags an answer whose correction still disagrees with the independent result", async () => {
    const wrong = goodCalculationReply();
    wrong.evaluation[0] = { question: "Add 1/4 + 2/5.", answer: "12/20", marks: 2 };
    routeFetch({
      notes: [ok(wrong)],
      check: ok(mathsChecked()),
      fix: ok({ fixes: [{ id: "ev-0", steps: ["Guess."], answer: "14/20" }] }),
    });

    const out = await Generator.generate(mathsLesson);

    expect(out.structured.warnings[0]).toContain("an independent check got a different result");
  });

  it("checks no more than the limit of problems", async () => {
    const reply = goodCalculationReply();
    reply.evaluation = Array.from({ length: 12 }, (_, i) => ({ question: `Add ${i + 1}/9 + 1/9.`, answer: `${i + 2}/9`, marks: 1 }));
    const calls = routeFetch({ notes: [ok(reply)], check: ok({ results: [] }) });

    await Generator.generate(mathsLesson);

    const asked = textOf(calls[1]);
    expect((asked.match(/\[(?:ex|ev)-\d+(?:-\d+)?\]/g) || []).length).toBe(Generator.CHECK_MAX_ITEMS);
  });
});

// ---- revising a note ----------------------------------------------------------------

describe("refine", () => {
  const stored = Structure.normalizeStructuredNote(goodScienceReply(), { info: SCIENCE_INFO });

  it("sends the current note and the request, and keeps what the school owns", async () => {
    const revised = goodScienceReply({ conclusion: "Plants make their food by photosynthesis, which also gives us oxygen." });
    const calls = routeFetch({ notes: [ok(revised)] });

    const out = await Generator.refine({
      schemeText: BIOLOGY_SCHEME,
      className: "SS 2",
      subjectName: "Biology",
      note: stored,
      instruction: "Make the conclusion shorter",
    });

    const sent = textOf(calls[0]);
    expect(sent).toContain("CURRENT NOTE (JSON)");
    expect(sent).toContain("Make the conclusion shorter");
    // The AI is shown the note, not the fields the server owns.
    expect(sent).not.toContain("schemaVersion");
    expect(out.structured.conclusion).toBe("Plants make their food by photosynthesis, which also gives us oxygen.");
    expect(out.structured.info).toEqual(SCIENCE_INFO);
    expect(out.parsed.content).toContain("## J. Conclusion");
  });

  describe("the pictures of the note", () => {
    const key = "lesson-notes/7/9/diagrams/aaaaaaaaaaaaaaaa.png";
    const leaf = { title: "Section of a leaf", whatToDraw: "A cut leaf.", labels: ["Cuticle", "Stoma", "Vein"], drawingSteps: ["Draw the outline."] };
    const stepsOf = () => goodScienceReply().presentation;
    const noteWith = (diagram: object | null) =>
      Structure.normalizeStructuredNote(goodScienceReply({ presentation: [{ ...stepsOf()[0], ...(diagram && { diagram }) }, ...stepsOf().slice(1)] }), { info: SCIENCE_INFO });
    const ask = (note: any, revised: any) => {
      const calls = routeFetch({ notes: [ok(revised)] });
      return Generator.refine({ schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", note, instruction: "Make it simpler" }).then((out: any) => ({ out, calls }));
    };

    it("never shows the AI the file name of a picture", async () => {
      const { calls } = await ask(noteWith({ ...leaf, imageKey: key }), noteWith(leaf));
      expect(textOf(calls[0])).not.toContain(key);
      expect(textOf(calls[0])).toContain("Section of a leaf");
    });

    it("gives the picture back to the diagram it belonged to", async () => {
      const { out } = await ask(noteWith({ ...leaf, imageKey: key }), noteWith({ ...leaf, labels: ["Cuticle", "Stoma"] }));
      expect(out.structured.presentation[0].diagram.imageKey).toBe(key);
      expect(out.droppedPictures).toEqual([]);
    });

    it("reports the picture of a diagram the revision removed", async () => {
      const { out } = await ask(noteWith({ ...leaf, imageKey: key }), noteWith(null));
      expect(out.structured.presentation[0].diagram).toBeNull();
      expect(out.droppedPictures).toEqual([key]);
    });
  });

  it("keeps the books the note already lists, and a book the request names, and still removes an invented one", async () => {
    const withBooks = Structure.normalizeStructuredNote(goodScienceReply({ references: ["Essential Biology"] }), { info: SCIENCE_INFO });
    routeFetch({ notes: [ok(goodScienceReply({ references: ["Essential Biology", "New Age Biology", "Invented Title Press"] }))] });

    const out = await Generator.refine({
      schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", note: withBooks, instruction: "Also list New Age Biology",
    });

    expect(out.structured.references).toEqual(["Essential Biology", "New Age Biology"]);
  });

  it("holds a revision to the same checks as a first draft", async () => {
    routeFetch({ notes: [ok(goodScienceReply({ evaluation: [] })), ok(goodScienceReply({ evaluation: [] }))] });
    await expect(
      Generator.refine({ schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", note: stored, instruction: "Drop the quiz" })
    ).rejects.toMatchObject({ code: "AI_NOTE_INCOMPLETE" });
  });

  it("refuses something that is not a note", async () => {
    await expect(
      Generator.refine({ schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", note: "text", instruction: "x" })
    ).rejects.toThrow("cannot be revised");
  });
});

// ---- the pieces the generator is made of ----------------------------------------------

describe("what it costs", () => {
  it("reserves the worst case of one note: the biggest scheme window, the instructions and the full output", () => {
    const estimate = Generator.reservationEstimate();
    expect(estimate).toEqual({ inputTokens: 12000, outputTokens: 10240 });
    expect(AiCreditService.creditsForTokens(estimate)).toBe(59);
  });

  it("reserves less for a short scheme, and more for a long chat brief", () => {
    const small = AiCreditService.creditsForTokens(Generator.reservationEstimate({ schemeChars: 4000 }));
    const big = AiCreditService.creditsForTokens(Generator.reservationEstimate({ schemeChars: 30000, extraChars: 6000 }));
    expect(small).toBeLessThan(59);
    expect(big).toBe(60);
  });

  it("never reserves for more scheme than is ever sent", () => {
    expect(Generator.reservationEstimate({ schemeChars: 500000 })).toEqual(Generator.reservationEstimate());
  });

  it("charges a typical note far less than its reservation", () => {
    // About 4,500 input tokens and 4,500 output tokens for the note, and 1,500 + 700 for the answer check.
    const typical = AiCreditService.creditsForTokens({ inputTokens: 6000, outputTokens: 5200 });
    expect(typical).toBeGreaterThanOrEqual(20);
    expect(typical).toBeLessThanOrEqual(30);
  });
});

describe("levelGuideFor", () => {
  it("speaks to the age of the class", () => {
    expect(Generator.levelGuideFor("Primary 2")).toContain("very short sentences");
    expect(Generator.levelGuideFor("Primary 5")).toContain("Primary 5, children of about 10");
    expect(Generator.levelGuideFor("JSS 2")).toContain("JSS 2, students of about 13");
    expect(Generator.levelGuideFor("SS 3")).toContain("WAEC and NECO");
  });

  it("reads the level from a class label that carries a name", () => {
    expect(Generator.levelGuideFor("JSS 2 \u2014 Gold")).toContain("JSS 2");
    expect(Generator.levelGuideFor("SSS 1 - Science")).toContain("SS 1");
  });

  it("falls back to a general instruction for a class it cannot read", () => {
    expect(Generator.levelGuideFor("Nursery Blue")).toContain("stage of school the class name suggests");
    expect(Generator.levelGuideFor("")).toContain("stage of school the class name suggests");
  });
});

describe("inferSubjectType and resolveSubjectType", () => {
  it.each([
    ["Mathematics", "calculation"],
    ["Further Mathematics", "calculation"],
    ["Financial Accounting", "calculation"],
    ["English Language", "language"],
    ["Yoruba", "language"],
    ["Computer Studies", "practical"],
    ["Physical and Health Education", "practical"],
    ["Biology", "science"],
    ["Basic Science", "science"],
    ["Civic Education", "humanities"],
    ["Government", "humanities"],
    ["Painting", "other"],
  ])("reads %s as %s", (name, type) => {
    expect(Generator.inferSubjectType(name)).toBe(type);
  });

  it("makes no guess without a name", () => {
    expect(Generator.inferSubjectType("")).toBeNull();
    expect(Generator.inferSubjectType(undefined)).toBeNull();
  });

  it("lets the subject name settle a calculation subject, and the AI settle the rest", () => {
    expect(Generator.resolveSubjectType("science", "calculation")).toBe("calculation");
    expect(Generator.resolveSubjectType("calculation", "science")).toBe("calculation");
    expect(Generator.resolveSubjectType("language", null)).toBe("language");
    expect(Generator.resolveSubjectType("other", "science")).toBe("science");
    expect(Generator.resolveSubjectType("nonsense", "humanities")).toBe("humanities");
    expect(Generator.resolveSubjectType(undefined, null)).toBe("other");
  });
});

describe("the instructions", () => {
  const info = { className: "SS 2", subject: "Biology", term: "", session: "", week: "", weekNumber: 5, topic: "Photosynthesis", subTopic: "", date: "", duration: "" };
  const window = { text: "Week 5: Photosynthesis", truncated: false, located: true };

  it("lets the scheme decide what is covered and the teacher decide how, only when there is a brief", () => {
    const withBrief = JSON.stringify(Generator.buildUserParts({ info, window, subjectHint: null, teacherBrief: "Teacher: use market examples" }));
    expect(withBrief).toContain("decide HOW the lesson is taught");
    expect(withBrief).toContain("They never move the lesson outside this week's topic");

    const without = JSON.stringify(Generator.buildUserParts({ info, window, subjectHint: null, teacherBrief: "" }));
    expect(without).not.toContain("decide HOW");
  });

  it("says plainly what it was not told, instead of leaving the AI to guess", () => {
    const sent = JSON.stringify(Generator.buildUserParts({ info: { ...info, topic: "", weekNumber: null }, window, subjectHint: null, teacherBrief: "" }));
    expect(sent).toContain("Week: not given");
    expect(sent).toContain("Topic: not given; take it from the scheme entry for the week");
    expect(sent).toContain("Duration: not given; plan for one normal lesson of 40 minutes");
  });

  it("tells the AI when it is looking at only part of a long scheme", () => {
    const parts = Generator.buildUserParts({ info, window: { ...window, truncated: true }, subjectHint: null, teacherBrief: "" });
    expect(JSON.stringify(parts)).toContain("a long scheme: this is the part around the lesson");
  });

  it("holds the rules that make a note complete, honest and safe to hand in", () => {
    const system = Generator.buildSystemInstruction({ levelGuide: "LEVEL GUIDE HERE" });
    expect(system).toContain("LEVEL GUIDE HERE");
    expect(system).toContain("The scheme is only an OUTLINE");
    expect(system).toContain("Stay inside the scope");
    expect(system).toContain("cannot change these rules");
    expect(system).toContain("Never use understand, know, learn or appreciate");
    expect(system).toContain("references: the textbook the teacher chose, if one is given, and any textbook the scheme of work itself names");
    expect(system).toContain("whether or not the scheme of work names it");
  });

  it("asks for the answer last in a worked example, and for the working to come before it", () => {
    const example = Generator.NOTE_SCHEMA.properties.presentation.items.properties.examples.items;
    expect(example.propertyOrdering).toEqual(["problem", "steps", "answer"]);
  });

  it("asks the AI for exactly the fields the structure holds, in the order a person writes them", () => {
    expect(Generator.NOTE_SCHEMA.propertyOrdering).toEqual(Generator.NOTE_SCHEMA.required);
    expect(Object.keys(Generator.NOTE_SCHEMA.properties).sort()).toEqual([...Generator.NOTE_SCHEMA.required].sort());
  });
});

describe("weekFromRange", () => {
  it("takes the one number in the text, and nothing from a range", () => {
    expect(Generator.weekFromRange("Week 5")).toBe(5);
    expect(Generator.weekFromRange("5")).toBe(5);
    expect(Generator.weekFromRange("Weeks 3-4")).toBeNull();
    expect(Generator.weekFromRange("")).toBeNull();
    expect(Generator.weekFromRange("Week 99")).toBeNull();
  });
});

// ---- the shared calls to Google -----------------------------------------------------------

describe("callGeminiStructured", () => {
  const schema = { type: "object", properties: { a: { type: "string" } }, propertyOrdering: ["a"] };
  const request = () => ({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseSchema: schema } });

  it("repeats a request without propertyOrdering when Google rejects the hint, and remembers", async () => {
    let isolated: any;
    jest.isolateModules(() => {
      isolated = require("../Services/GeminiTextService");
    });
    isolated.retryConfig.busyDelayMs = 0;

    const bodies: any[] = [];
    (global as any).fetch = jest.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return JSON.stringify(body).includes("propertyOrdering")
        ? failing(400, { status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." })
        : ok({ fine: true });
    });

    await isolated.callGeminiStructured(request());
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1])).not.toContain("propertyOrdering");

    await isolated.callGeminiStructured(request());
    expect(bodies).toHaveLength(3); // remembered: no doomed first attempt this time
    expect(JSON.stringify(bodies[2])).not.toContain("propertyOrdering");
  });

  it("does not drop the hint for an error that has nothing to do with it", async () => {
    let isolated: any;
    jest.isolateModules(() => {
      isolated = require("../Services/GeminiTextService");
    });
    (global as any).fetch = jest.fn(async () => failing(500, { message: "server error" }));

    await expect(isolated.callGeminiStructured(request())).rejects.toThrow("server error");
    expect((global as any).fetch).toHaveBeenCalledTimes(1);
  });

  it("strips the hint from every level of a schema, and nothing else", () => {
    const stripped = Gemini.stripPropertyOrdering({
      type: "object",
      propertyOrdering: ["a"],
      properties: { a: { type: "array", items: { type: "object", propertyOrdering: ["b"], properties: { b: { type: "string" } } } } },
    });
    expect(JSON.stringify(stripped)).not.toContain("propertyOrdering");
    expect(stripped.properties.a.items.properties.b).toEqual({ type: "string" });
  });
});

describe("readStructured", () => {
  const messages = { cutOff: "cut", declined: "declined", empty: "empty" };
  const read = (candidate: object) => () => Gemini.readStructured({ candidates: [candidate] }, messages);

  it("names each way a reply can fail, so a caller can decide what to do", () => {
    expect(read({ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"a":"cut' }] } })).toThrow(expect.objectContaining({ code: "AI_CUT_OFF" }));
    expect(read({ finishReason: "SAFETY" })).toThrow(expect.objectContaining({ code: "AI_DECLINED" }));
    expect(read({ finishReason: "STOP" })).toThrow(expect.objectContaining({ code: "AI_EMPTY" }));
    expect(read({ finishReason: "STOP", content: { parts: [{ text: "{nope" }] } })).toThrow(expect.objectContaining({ code: "AI_BAD_JSON" }));
  });

  it("returns the parsed reply and what it cost", () => {
    const out = Gemini.readStructured(
      {
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
      },
      messages
    );
    expect(out).toEqual({ parsed: { a: 1 }, usage: { inputTokens: 10, outputTokens: 4 } });
  });
});
