jest.mock("../config/logger", () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));

import GeminiTextService from "../Services/GeminiTextService";
const gemini = GeminiTextService as any;
const Structure = require("../util/lessonNoteStructure");
const { BIOLOGY_SCHEME, SCIENCE_INFO, goodScienceReply } = require("./helpers/lessonNoteFixtures");

const reply = (obj: any, finishReason = "STOP") => ({
  ok: true,
  json: async () => ({
    candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(obj) }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
  }),
});

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test";
  (global as any).fetch = jest.fn();
  gemini.retryConfig.busyDelayMs = 0; // the "busy" tests would otherwise wait out the real pause
});

describe("buildTeacherBrief", () => {
  it("is empty when the teacher said nothing", () => {
    expect(gemini.buildTeacherBrief([{ role: "user", kind: "start", content: "opening" }, { role: "model", content: "Q?" }])).toBe("");
  });

  it("keeps both sides, and drops the opening message and refinements", () => {
    const brief = gemini.buildTeacherBrief([
      { role: "user", kind: "start", content: "opening" },
      { role: "model", kind: "chat", content: "Which method?" },
      { role: "user", kind: "chat", content: "group work" },
      { role: "user", kind: "refine", content: "shorter" },
    ]);
    expect(brief).toBe("Assistant: Which method?\nTeacher: group work");
  });

  it("keeps the newest part when it is too long", () => {
    const brief = gemini.buildTeacherBrief([
      { role: "user", kind: "chat", content: "old ".repeat(3000) },
      { role: "user", kind: "chat", content: "NEWEST" },
    ]);
    expect(brief.length).toBeLessThanOrEqual(gemini.MAX_BRIEF_CHARS);
    expect(brief.endsWith("NEWEST")).toBe(true);
  });
});

// The lesson note's own instructions, schema and checks are tested in lesson-note-generator.test.ts.

describe("chatTurn", () => {
  const input = {
    history: [{ role: "user", content: "start" }, { role: "model", content: "Q?" }, { role: "user", content: "group work" }],
    schemeText: "Week 1: Photosynthesis", className: "SS2", subjectName: "Biology", topic: "Photosynthesis",
  };

  it("sends the scheme in the system instruction and the conversation as alternating roles", async () => {
    (global as any).fetch.mockResolvedValue(reply({ reply: "Great.", readyToGenerate: true }));

    const out = await gemini.chatTurn(input);

    const body = JSON.parse((global as any).fetch.mock.calls[0][1].body);
    expect(body.systemInstruction.parts[0].text).toContain("Week 1: Photosynthesis");
    expect(body.contents.map((c: any) => c.role)).toEqual(["user", "model", "user"]);
    expect(body.generationConfig.maxOutputTokens).toBe(gemini.CHAT_MAX_OUTPUT_TOKENS);
    expect(out).toEqual({ reply: "Great.", readyToGenerate: true, usage: { inputTokens: 100, outputTokens: 20 } });
  });

  it("tells the AI that the teacher's own choices are never refused, the textbook first among them", async () => {
    (global as any).fetch.mockResolvedValue(reply({ reply: "Good.", readyToGenerate: false }));

    await gemini.chatTurn(input);

    const system = JSON.parse((global as any).fetch.mock.calls[0][1].body).systemInstruction.parts[0].text;
    expect(system).toContain("The teacher's own choices are never refused");
    expect(system).toContain("any textbook they name, whether or not the scheme of work mentions it");
    expect(system).toContain("every lesson that needs a picture gets a labelled diagram block");
    // The scheme still decides the topic.
    expect(system).toContain("authority on WHICH topic the lesson covers");
  });

  it("reports a reply cut off at the ceiling for what it is", async () => {
    (global as any).fetch.mockResolvedValue({ ok: true, json: async () => ({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"reply":"cut' }] } }] }) });
    await expect(gemini.chatTurn(input)).rejects.toThrow("cut off");
  });

  it("rejects an empty reply", async () => {
    (global as any).fetch.mockResolvedValue(reply({ reply: "  ", readyToGenerate: false }));
    await expect(gemini.chatTurn(input)).rejects.toThrow("empty reply");
  });
});

describe("generateLessonNote with a brief", () => {
  it("puts the conversation in the request, and returns the note in both the old and the new shape", async () => {
    (global as any).fetch.mockResolvedValue(reply(goodScienceReply()));

    const out = await gemini.generateLessonNote({
      schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", weekNumber: 5, topic: "Photosynthesis",
      teacherBrief: "Teacher: market examples",
    });

    const body = JSON.parse((global as any).fetch.mock.calls[0][1].body);
    expect(JSON.stringify(body.contents)).toContain("market examples");
    // The three columns every older screen reads, and the structure the new one draws.
    expect(out.parsed).toMatchObject({ title: "Photosynthesis" });
    expect(out.parsed.content).toContain("## B. Learning Objectives");
    expect(out.structured.schemaVersion).toBe(2);
    expect(out.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });
});

describe("refineStructuredNote", () => {
  it("revises a note that has sections, by way of the generator", async () => {
    (global as any).fetch.mockResolvedValue(reply(goodScienceReply({ conclusion: "A revised conclusion that sums up the lesson well." })));
    const stored = Structure.normalizeStructuredNote(goodScienceReply(), { info: SCIENCE_INFO });

    const out = await gemini.refineStructuredNote({
      schemeText: BIOLOGY_SCHEME, className: "SS 2", subjectName: "Biology", note: stored, instruction: "shorter conclusion",
    });

    expect(out.structured.conclusion).toBe("A revised conclusion that sums up the lesson well.");
    expect(JSON.stringify(JSON.parse((global as any).fetch.mock.calls[0][1].body).contents)).toContain("shorter conclusion");
  });
});

describe("buildContextExcerpt", () => {
  it("sends a scheme that fits whole", () => {
    expect(gemini.buildContextExcerpt("Week 1: Cells", "Cells")).toBe("Week 1: Cells");
  });

  it("finds the week of a long scheme when the topic is not in it, instead of sending the opening weeks", () => {
    const filler = "a".repeat(gemini.MAX_CONTEXT_CHARS);
    const scheme = `Week 1: Cells\n${filler}\nWeek 8: Respiration\n${filler}`;

    const excerpt = gemini.buildContextExcerpt(scheme, "something the scheme words differently", { weekRange: "Week 8" });

    expect(excerpt).toContain("Week 8: Respiration");
    expect(excerpt.length).toBeLessThanOrEqual(gemini.MAX_CONTEXT_CHARS);
  });
});

describe("refineNote", () => {
  it("sends the note and the request, and returns the whole revised note", async () => {
    (global as any).fetch.mockResolvedValue(reply({ title: "T2", objectives: ["b"], content: "revised" }));

    const out = await gemini.refineNote({
      schemeText: "Week 1", className: "SS2", subjectName: "Biology", topic: "Photo",
      note: { title: "T", objectives: ["a"], content: "original body" }, instruction: "make it shorter",
    });

    const sent = JSON.stringify(JSON.parse((global as any).fetch.mock.calls[0][1].body).contents);
    expect(sent).toContain("original body");
    expect(sent).toContain("make it shorter");
    expect(out.parsed.content).toBe("revised");
  });
});

describe("generateExamQuestions: what the questions are held to", () => {
  const questions = { questions: [{ text: "Q?", options: ["a", "b", "c", "d"], correctIndex: 0, explanation: "Because." }] };
  const promptOf = () => JSON.parse((global as any).fetch.mock.calls[0][1].body).contents[0].parts[0].text;
  const lesson = { schemeText: "Week 1: Cells", className: "SS2", subjectName: "Biology", count: 1 };

  it("holds the questions to the topic and week the teacher named", async () => {
    (global as any).fetch.mockResolvedValue(reply(questions));
    await gemini.generateExamQuestions({ ...lesson, topic: "Cells", weekRange: "Week 1" });
    expect(promptOf()).toContain("stay inside the topic and week named above");
  });

  it("spreads them over the whole scheme when no topic or week was named, rather than pointing at a scope that is not there", async () => {
    (global as any).fetch.mockResolvedValue(reply(questions));
    await gemini.generateExamQuestions(lesson);
    expect(promptOf()).toContain("spread the questions across the topics the scheme of work lists");
    expect(promptOf()).not.toContain("named above");
  });
});

describe("quota and overload errors", () => {
  const failing = (status: number, error: object) => ({ ok: false, status, json: async () => ({ error }) });
  const input = { schemeText: "Week 1", className: "SS2", subjectName: "Biology", topic: "x", count: 5 };

  it("turns a quota error into something a teacher can act on, not Google's billing text", async () => {
    (global as any).fetch.mockResolvedValue(
      failing(429, { status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota, please check your plan and billing details..." })
    );
    const error = await gemini.generateExamQuestions(input).catch((e: any) => e);
    expect(error.message).toBe("The AI service has reached its usage limit for now. Please try again in a few minutes.");
    expect(error.code).toBe("AI_RATE_LIMITED");
    expect(error.message).not.toContain("billing");
  });

  it("says the service is busy when the model is overloaded", async () => {
    (global as any).fetch.mockResolvedValue(failing(503, { status: "UNAVAILABLE", message: "The model is overloaded." }));
    const error = await gemini.generateExamQuestions(input).catch((e: any) => e);
    expect(error.code).toBe("AI_BUSY");
  });

  it("still reports other failures as they are", async () => {
    (global as any).fetch.mockResolvedValue(failing(400, { status: "INVALID_ARGUMENT", message: "Bad request" }));
    await expect(gemini.generateExamQuestions(input)).rejects.toThrow("Bad request");
  });
});
