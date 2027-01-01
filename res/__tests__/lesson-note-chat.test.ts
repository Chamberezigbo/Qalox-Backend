// The chat bills per turn: reserve, call, settle. The properties worth locking in
// are the ones a mistake would hide: a failed turn must refund and leave no
// half-saved conversation, and one teacher must never reach another's chat.
const mockPrisma: any = {
  teacherAssignment: { findFirst: jest.fn() },
  lessonNoteChat: { findFirst: jest.fn(), count: jest.fn(), create: jest.fn(), update: jest.fn() },
  lessonNoteChatMessage: { findMany: jest.fn(), createMany: jest.fn(), count: jest.fn() },
  lessonNote: { findFirst: jest.fn(), update: jest.fn() },
  academicTerm: { findFirst: jest.fn() },
  schemeOfWork: { findFirst: jest.fn() },
  class: { findFirst: jest.fn() },
  subject: { findFirst: jest.fn() },
  aiGenerationJob: { findFirst: jest.fn(), count: jest.fn(), create: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);

jest.mock("../Services/AiCreditService", () => ({
  reserveCredits: jest.fn(),
  trueUpCredits: jest.fn(),
  refundCredits: jest.fn(),
  creditsForTokens: jest.fn(() => 5),
  estimateTokensFromText: jest.fn((t: string) => Math.ceil((t?.length ?? 0) / 4)),
}));
jest.mock("../Services/AiGenerationWorker", () => ({ processJob: jest.fn(() => Promise.resolve()) }));
jest.mock("../Services/LessonNoteDiagramService", () => ({ deletePictures: jest.fn(() => Promise.resolve()) }));
jest.mock("../Services/GeminiTextService", () => {
  const actual = jest.requireActual("../Services/GeminiTextService");
  return {
    ...actual,
    chatTurn: jest.fn(),
    refineNote: jest.fn(),
    refineStructuredNote: jest.fn(),
    getModel: () => "test-model",
    getNoteModel: () => "test-note-model",
  };
});

import AiCreditService from "../Services/AiCreditService";
import AiGenerationWorker from "../Services/AiGenerationWorker";
import GeminiTextService from "../Services/GeminiTextService";
const controller = require("../controller/teacher/LessonNoteChatController");

const credits = AiCreditService as unknown as Record<string, jest.Mock>;
const gemini = GeminiTextService as unknown as Record<string, jest.Mock>;

const run = async (handler: any, req: any) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await handler({ staffId: 3, schoolId: 7, params: {}, body: {}, ...req }, res, next);
  return { res, next, status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0] };
};

const CHAT = {
  id: 20, schoolId: 7, staffId: 3, classId: 11, subjectId: 12, academicTermId: 2, schemeOfWorkId: 5,
  topic: "Photosynthesis", weekRange: null, duration: null, status: "open", lessonNoteId: null,
  schemeOfWork: { extractedText: "Week 1: Photosynthesis" },
  class: { name: "SS2", customName: null }, subject: { name: "Biology" },
};
const TURN = { reply: "What method do you prefer?", readyToGenerate: false, usage: { inputTokens: 900, outputTokens: 40 } };

beforeEach(() => {
  jest.resetAllMocks();
  (AiGenerationWorker as any).processJob.mockResolvedValue(undefined);
  credits.reserveCredits.mockResolvedValue({ reserved: 5 });
  credits.trueUpCredits.mockResolvedValue({ charged: 2 });
  credits.refundCredits.mockResolvedValue(undefined);
  credits.creditsForTokens.mockReturnValue(5);
  credits.estimateTokensFromText.mockImplementation((t: string) => Math.ceil((t?.length ?? 0) / 4));
  mockPrisma.teacherAssignment.findFirst.mockResolvedValue({ id: 1 });
  mockPrisma.lessonNoteChat.count.mockResolvedValue(0);
  mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 2 });
  mockPrisma.schemeOfWork.findFirst.mockResolvedValue({ id: 5, extractedText: "Week 1: Photosynthesis", extractedTextStatus: "ready" });
  mockPrisma.class.findFirst.mockResolvedValue({ name: "SS2", customName: null });
  mockPrisma.subject.findFirst.mockResolvedValue({ name: "Biology" });
  mockPrisma.lessonNoteChat.findFirst.mockResolvedValue(CHAT);
});

describe("startChat", () => {
  const body = { classId: 11, subjectId: 12, topic: "Photosynthesis" };

  it("creates the chat only after the AI answers, hides the opening message, and bills the real usage", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    const { status, body: out } = await run(controller.startChat, { body });

    expect(status).toBe(201);
    expect(out.data.messages).toHaveLength(1);
    expect(out.data.messages[0]).toMatchObject({ role: "model", content: TURN.reply });
    expect(credits.trueUpCredits).toHaveBeenCalledWith(7, 5, TURN.usage);
    expect(gemini.chatTurn.mock.calls[0][0].history).toHaveLength(1);
  });

  it("puts the teacher's textbook in the opening message, which every later turn carries", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    await run(controller.startChat, { body: { ...body, referenceBook: "Essential Biology" } });

    const opening = gemini.chatTurn.mock.calls[0][0].history[0].content;
    expect(opening).toContain("reference textbook is Essential Biology");
    expect(mockPrisma.lessonNoteChat.create.mock.calls[0][0].data.messages.create[0].content).toBe(opening);
  });

  it("leaves the opening message as it was when no textbook is named", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    await run(controller.startChat, { body });

    expect(gemini.chatTurn.mock.calls[0][0].history[0].content).toBe(
      "I want to write a lesson note on Photosynthesis. Ask me what you need to know."
    );
  });

  it("stores the week as text, and tells the AI the week and the sub-topic", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    await run(controller.startChat, {
      body: { ...body, weekNumber: 5, subTopic: "The leaf", duration: "40 minutes" },
    });

    const turn = gemini.chatTurn.mock.calls[0][0];
    expect(turn).toMatchObject({ topic: "Photosynthesis", weekRange: "Week 5", duration: "40 minutes" });
    expect(turn.history[0].content).toContain("(sub-topic: The leaf)");
    const stored = mockPrisma.lessonNoteChat.create.mock.calls[0][0].data;
    expect(stored).toMatchObject({ topic: "Photosynthesis", weekRange: "Week 5", duration: "40 minutes" });
  });

  it("asks for a week or a topic before spending anything, so the note can match the scheme", async () => {
    const { status, body: out } = await run(controller.startChat, { body: { classId: 11, subjectId: 12 } });

    expect(status).toBe(400);
    expect(out.code).toBe("INVALID_REQUEST");
    expect(out.message).toBe("Choose the week or type the topic, so the note matches your scheme of work.");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
    expect(gemini.chatTurn).not.toHaveBeenCalled();
    expect(mockPrisma.lessonNoteChat.create).not.toHaveBeenCalled();
  });

  it("starts from a week alone, and tells the AI to follow what the scheme lists for that week", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    const { status } = await run(controller.startChat, { body: { classId: 11, subjectId: 12, weekNumber: 5 } });

    expect(status).toBe(201);
    const opening = gemini.chatTurn.mock.calls[0][0].history[0].content;
    expect(opening).toContain("the topic the scheme of work lists for Week 5");
    expect(opening).not.toContain("undefined");
  });

  it("cuts a long duration to the size of its column instead of failing after the AI was paid", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    await run(controller.startChat, { body: { ...body, duration: "d".repeat(200) } });

    expect(mockPrisma.lessonNoteChat.create.mock.calls[0][0].data.duration).toHaveLength(50);
  });

  it("keeps working for a client that still sends the week as text", async () => {
    gemini.chatTurn.mockResolvedValue(TURN);
    mockPrisma.lessonNoteChat.create.mockImplementation(async ({ data }: any) => ({
      id: 20, status: "open",
      messages: data.messages.create.map((m: any, i: number) => ({ id: i + 1, createdAt: new Date(), ...m })),
    }));

    await run(controller.startChat, { body: { ...body, weekRange: "Weeks 3-4" } });

    expect(mockPrisma.lessonNoteChat.create.mock.calls[0][0].data.weekRange).toBe("Weeks 3-4");
  });

  it("refunds and saves nothing when the AI fails", async () => {
    gemini.chatTurn.mockRejectedValue(new Error("Gemini request failed: boom"));

    const { status, body: out } = await run(controller.startChat, { body });

    expect(status).toBe(502);
    expect(out.code).toBe("AI_FAILED");
    expect(credits.refundCredits).toHaveBeenCalledWith(7, 5);
    expect(credits.trueUpCredits).not.toHaveBeenCalled();
    expect(mockPrisma.lessonNoteChat.create).not.toHaveBeenCalled();
  });

  it("refuses a class the teacher does not teach, before spending anything", async () => {
    mockPrisma.teacherAssignment.findFirst.mockResolvedValue(null);
    const { status } = await run(controller.startChat, { body });
    expect(status).toBe(403);
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });

  it("needs a scheme of work", async () => {
    mockPrisma.schemeOfWork.findFirst.mockResolvedValue(null);
    const { status, body: out } = await run(controller.startChat, { body });
    expect(status).toBe(404);
    expect(out.code).toBe("SCHEME_OF_WORK_NOT_FOUND");
  });

  it("stops at the daily chat limit", async () => {
    mockPrisma.lessonNoteChat.count.mockResolvedValue(20);
    expect((await run(controller.startChat, { body })).status).toBe(429);
  });

  it("surfaces 'not enough credits' as it is, without calling the AI", async () => {
    credits.reserveCredits.mockRejectedValue(Object.assign(new Error("Not enough AI credits"), { statusCode: 400 }));
    const { status, body: out } = await run(controller.startChat, { body });
    expect(status).toBe(400);
    expect(out.message).toContain("Not enough AI credits");
    expect(gemini.chatTurn).not.toHaveBeenCalled();
  });
});

describe("sendMessage", () => {
  const stored = [
    { role: "user", kind: "start", content: "opening" },
    { role: "model", kind: "chat", content: "What method?" },
  ];
  beforeEach(() => mockPrisma.lessonNoteChatMessage.findMany.mockResolvedValue(stored));

  it("sends the whole conversation with the new message last, and saves the pair on success", async () => {
    gemini.chatTurn.mockResolvedValue({ ...TURN, readyToGenerate: true });

    const { status, body } = await run(controller.sendMessage, { params: { id: "20" }, body: { message: "  group work  " } });

    expect(status).toBe(200);
    expect(body.data.readyToGenerate).toBe(true);
    const history = gemini.chatTurn.mock.calls[0][0].history;
    expect(history.map((m: any) => m.role)).toEqual(["user", "model", "user"]);
    expect(history[2].content).toBe("group work");
    const saved = mockPrisma.lessonNoteChatMessage.createMany.mock.calls[0][0].data;
    expect(saved.map((m: any) => m.role)).toEqual(["user", "model"]);
  });

  it("saves nothing and refunds when the AI fails", async () => {
    gemini.chatTurn.mockRejectedValue(new Error("down"));
    const { status } = await run(controller.sendMessage, { params: { id: "20" }, body: { message: "hello" } });
    expect(status).toBe(502);
    expect(credits.refundCredits).toHaveBeenCalled();
    expect(mockPrisma.lessonNoteChatMessage.createMany).not.toHaveBeenCalled();
  });

  it("cannot reach another teacher's chat", async () => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue(null);
    const { status } = await run(controller.sendMessage, { params: { id: "20" }, body: { message: "hi" } });
    expect(status).toBe(404);
    expect(mockPrisma.lessonNoteChat.findFirst.mock.calls[0][0].where).toMatchObject({ staffId: 3, schoolId: 7 });
  });

  it.each(["generated", "generating"])("refuses to chat once the chat is %s", async (state) => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue({ ...CHAT, status: state });
    expect((await run(controller.sendMessage, { params: { id: "20" }, body: { message: "hi" } })).status).toBe(409);
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });

  it("stops at the message limit", async () => {
    mockPrisma.lessonNoteChatMessage.findMany.mockResolvedValue(
      Array.from({ length: controller.MAX_CHAT_MESSAGES }, () => ({ role: "user", kind: "chat", content: "x" }))
    );
    expect((await run(controller.sendMessage, { params: { id: "20" }, body: { message: "hi" } })).status).toBe(429);
  });

  it.each(["", "   ", "x".repeat(1001)])("rejects a bad message", async (message) => {
    expect((await run(controller.sendMessage, { params: { id: "20" }, body: { message } })).status).toBe(400);
  });
});

describe("generateFromChat", () => {
  beforeEach(() => {
    mockPrisma.aiGenerationJob.findFirst.mockResolvedValue(null);
    mockPrisma.aiGenerationJob.count.mockResolvedValue(0);
    mockPrisma.lessonNoteChatMessage.findMany.mockResolvedValue([{ role: "user", kind: "chat", content: "use market examples" }]);
    mockPrisma.aiGenerationJob.create.mockResolvedValue({ id: "aig_1" });
  });

  it("creates a job that carries the chat, and marks the chat generating", async () => {
    const { status, body } = await run(controller.generateFromChat, { params: { id: "20" } });

    expect(status).toBe(202);
    expect(body.data.jobId).toBe("aig_1");
    const data = mockPrisma.aiGenerationJob.create.mock.calls[0][0].data;
    expect(JSON.parse(data.inputParamsJson).chatId).toBe(20);
    expect(mockPrisma.lessonNoteChat.update).toHaveBeenCalledWith({ where: { id: 20 }, data: { status: "generating" } });
  });

  it("takes the week, sub-topic and date the client sends again, and falls back to the week the chat was started with", async () => {
    await run(controller.generateFromChat, {
      params: { id: "20" },
      body: { weekNumber: 5, subTopic: "The leaf", lessonDate: "2026-12-28" },
    });

    const data = mockPrisma.aiGenerationJob.create.mock.calls[0][0].data;
    expect(JSON.parse(data.inputParamsJson)).toEqual({
      topic: "Photosynthesis",
      subTopic: "The leaf",
      weekNumber: 5,
      weekRange: null,
      lessonDate: "2026-12-28",
      duration: null,
      referenceBook: "",
      chatId: 20,
    });
    expect(data.model).toBe("test-note-model");

    mockPrisma.aiGenerationJob.create.mockClear();
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue({ ...CHAT, topic: null, weekRange: "Week 7" });
    await run(controller.generateFromChat, { params: { id: "20" } });
    expect(JSON.parse(mockPrisma.aiGenerationJob.create.mock.calls[0][0].data.inputParamsJson)).toMatchObject({ weekNumber: 7, weekRange: "Week 7" });
  });

  it("records the textbook the client sends again, for the worker", async () => {
    await run(controller.generateFromChat, { params: { id: "20" }, body: { weekNumber: 5, referenceBook: "Essential Biology" } });

    const data = mockPrisma.aiGenerationJob.create.mock.calls[0][0].data;
    expect(JSON.parse(data.inputParamsJson).referenceBook).toBe("Essential Biology");
  });

  it("will not write a note that names neither a week nor a topic", async () => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue({ ...CHAT, topic: null, weekRange: null });

    const { status, body } = await run(controller.generateFromChat, { params: { id: "20" } });

    expect(status).toBe(400);
    expect(body.code).toBe("INVALID_REQUEST");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
    expect(mockPrisma.aiGenerationJob.create).not.toHaveBeenCalled();
  });

  it("reserves the worst case of one note plus the conversation it carries", async () => {
    await run(controller.generateFromChat, { params: { id: "20" } });

    const estimate = credits.creditsForTokens.mock.calls[0][0];
    const brief = "Teacher: use market examples";
    expect(estimate.outputTokens).toBe(8192 + 2048);
    expect(estimate.inputTokens).toBe(Math.ceil("Week 1: Photosynthesis".length / 4) + Math.ceil(brief.length / 4) + 3000 + 1500);
  });

  it("refunds the reservation if the job cannot be created", async () => {
    mockPrisma.aiGenerationJob.create.mockRejectedValue(new Error("db"));
    const { next } = await run(controller.generateFromChat, { params: { id: "20" } });
    expect(credits.refundCredits).toHaveBeenCalledWith(7, 5);
    expect(next).toHaveBeenCalled();
  });

  it("will not start a second generation", async () => {
    mockPrisma.aiGenerationJob.findFirst.mockResolvedValue({ id: "aig_busy" });
    const { status, body } = await run(controller.generateFromChat, { params: { id: "20" } });
    expect(status).toBe(409);
    expect(body.data.jobId).toBe("aig_busy");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });

  it("does not generate twice from one chat", async () => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue({ ...CHAT, status: "generated", lessonNoteId: 99 });
    expect((await run(controller.generateFromChat, { params: { id: "20" } })).status).toBe(409);
  });
});

describe("refineNote", () => {
  const generated = { ...CHAT, status: "generated", lessonNoteId: 99 };
  const note = { id: 99, title: "T", content: "## Objectives", objectivesJson: '["a"]', source: "ai_generated" };

  beforeEach(() => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue(generated);
    mockPrisma.lessonNote.findFirst.mockResolvedValue(note);
    mockPrisma.lessonNoteChatMessage.count.mockResolvedValue(0);
    mockPrisma.lessonNote.update.mockImplementation(async ({ data }: any) => ({ ...note, ...data }));
  });

  it("applies the revision to the saved note without marking it hand-edited", async () => {
    gemini.refineNote.mockResolvedValue({
      parsed: { title: "T2", objectives: ["b"], content: "revised" },
      usage: { inputTokens: 2000, outputTokens: 900 },
    });

    const { status, body } = await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

    expect(status).toBe(200);
    expect(body.data.note.content).toBe("revised");
    expect(mockPrisma.lessonNote.update.mock.calls[0][0].data).not.toHaveProperty("source");
    expect(gemini.refineNote.mock.calls[0][0].note).toEqual({ title: "T", objectives: ["a"], content: "## Objectives" });
  });

  it("reserves an old-format revision against the old, smaller ceiling", async () => {
    gemini.refineNote.mockResolvedValue({
      parsed: { title: "T2", objectives: ["b"], content: "revised" },
      usage: { inputTokens: 2000, outputTokens: 900 },
    });

    await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

    expect(credits.creditsForTokens.mock.calls[0][0].outputTokens).toBe(4096);
    expect(gemini.refineStructuredNote).not.toHaveBeenCalled();
  });

  it("leaves the note untouched and refunds when the AI fails", async () => {
    gemini.refineNote.mockRejectedValue(new Error("down"));
    const { status } = await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });
    expect(status).toBe(502);
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
    expect(credits.refundCredits).toHaveBeenCalled();
  });

  describe("a note written as sections", () => {
    const structured = {
      schemaVersion: 2,
      info: { subject: "Biology", className: "SS2", topic: "Photosynthesis", subTopic: "The leaf", weekNumber: 5 },
      title: "T",
      objectives: ["a"],
    };
    const sectioned = { ...note, structuredJson: JSON.stringify(structured) };
    const revised = {
      parsed: { title: "T2", objectives: ["b"], content: "revised markdown" },
      structured: { ...structured, title: "T2", info: { ...structured.info, topic: "Photosynthesis in plants" } },
      usage: { inputTokens: 6000, outputTokens: 5000 },
    };

    beforeEach(() => mockPrisma.lessonNote.findFirst.mockResolvedValue(sectioned));

    it("revises the sections, and saves the new structure with its readable copy", async () => {
      gemini.refineStructuredNote.mockResolvedValue(revised);

      const { status, body } = await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

      expect(status).toBe(200);
      expect(gemini.refineNote).not.toHaveBeenCalled();
      expect(gemini.refineStructuredNote.mock.calls[0][0]).toMatchObject({ note: structured, instruction: "shorter", subjectName: "Biology" });

      const data = mockPrisma.lessonNote.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ title: "T2", topic: "Photosynthesis in plants", content: "revised markdown", objectivesJson: '["b"]' });
      expect(JSON.parse(data.structuredJson).title).toBe("T2");
      expect(data).not.toHaveProperty("source");
      expect(body.data.note.structuredJson).toBe(data.structuredJson);
      expect(credits.trueUpCredits).toHaveBeenCalledWith(7, 5, revised.usage);
    });

    it("deletes the pictures of diagrams the revision removed, after saving the note, and none when none were dropped", async () => {
      const pictures = require("../Services/LessonNoteDiagramService");
      gemini.refineStructuredNote.mockResolvedValue({ ...revised, droppedPictures: ["lesson-notes/7/9/diagrams/aaaaaaaaaaaaaaaa.png"] });

      await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "remove the diagram" } });
      expect(pictures.deletePictures).toHaveBeenCalledWith(["lesson-notes/7/9/diagrams/aaaaaaaaaaaaaaaa.png"]);

      pictures.deletePictures.mockClear();
      gemini.refineStructuredNote.mockResolvedValue({ ...revised, droppedPictures: [] });
      await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });
      expect(pictures.deletePictures).not.toHaveBeenCalled();
    });

    it("reserves it like writing a note, because the same checks run, plus the note it reads", async () => {
      gemini.refineStructuredNote.mockResolvedValue(revised);

      await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

      const estimate = credits.creditsForTokens.mock.calls[0][0];
      expect(estimate.outputTokens).toBe(8192 + 2048);
      expect(estimate.inputTokens).toBeGreaterThan(3000 + 1500 + Math.ceil(sectioned.structuredJson.length / 4));
    });

    it("leaves the note untouched, and says why, when the revision cannot be made", async () => {
      gemini.refineStructuredNote.mockRejectedValue(new Error("The AI could not write a complete lesson note this time. Please try again."));

      const { status, body } = await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

      expect(status).toBe(502);
      expect(body.message).toContain("could not write a complete lesson note");
      expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
      expect(credits.refundCredits).toHaveBeenCalledWith(7, 5);
    });

    it("revises the readable text instead when the saved structure is damaged", async () => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue({ ...note, structuredJson: "{not json" });
      gemini.refineNote.mockResolvedValue({
        parsed: { title: "T2", objectives: ["b"], content: "revised" },
        usage: { inputTokens: 2000, outputTokens: 900 },
      });

      const { status } = await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "shorter" } });

      expect(status).toBe(200);
      expect(gemini.refineStructuredNote).not.toHaveBeenCalled();
      expect(mockPrisma.lessonNote.update.mock.calls[0][0].data).not.toHaveProperty("structuredJson");
    });
  });

  it("needs the note to be written first", async () => {
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue(CHAT);
    expect((await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "x" } })).status).toBe(409);
  });

  it("stops at the refinement limit", async () => {
    mockPrisma.lessonNoteChatMessage.count.mockResolvedValue(controller.MAX_REFINEMENTS);
    expect((await run(controller.refineNote, { params: { id: "20" }, body: { instruction: "x" } })).status).toBe(429);
  });
});
