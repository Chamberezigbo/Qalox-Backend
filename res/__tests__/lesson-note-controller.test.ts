// The teacher's lesson note endpoints: starting a generation (what it asks for, what it reserves), listing
// notes, and saving a teacher's edits. A note written as sections is saved section by section, and what the
// school owns (subject, class, session, term) must survive whatever the browser sends back.
const mockPrisma: any = {
  teacherAssignment: { findFirst: jest.fn() },
  aiGenerationJob: { findFirst: jest.fn(), count: jest.fn(), create: jest.fn() },
  academicTerm: { findFirst: jest.fn() },
  schemeOfWork: { findFirst: jest.fn() },
  lessonNote: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), delete: jest.fn() },
  lessonNoteChat: { findFirst: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../config/logger", () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../Services/AiCreditService", () => ({
  reserveCredits: jest.fn(),
  refundCredits: jest.fn(),
  creditsForTokens: jest.fn(() => 59),
  CREDITS_PER_GENERATED_IMAGE: 80,
}));
jest.mock("../Services/AiGenerationWorker", () => ({ processJob: jest.fn(() => Promise.resolve()) }));
jest.mock("../Services/GeminiTextService", () => ({
  ...jest.requireActual("../Services/GeminiTextService"),
  getNoteModel: () => "note-model-x",
}));
jest.mock("../util/getAiCreditsAllowanceForSchool", () => ({ getAiCreditsStatusForSchool: jest.fn() }));
jest.mock("../Services/LessonNoteDiagramService", () => ({
  storePicture: jest.fn(),
  linksFor: jest.fn(),
  deletePictures: jest.fn(),
  drawPicture: jest.fn(),
}));
const mockR2: any = { getObjectBuffer: jest.fn() };
jest.mock("../Services/R2Service", () => mockR2);

import AiCreditService from "../Services/AiCreditService";
import AiGenerationWorker from "../Services/AiGenerationWorker";
const controller = require("../controller/teacher/LessonNoteController");
const Structure = require("../util/lessonNoteStructure");
const { BIOLOGY_SCHEME, SCIENCE_INFO, goodScienceReply } = require("./helpers/lessonNoteFixtures");

const credits = AiCreditService as unknown as Record<string, jest.Mock>;
const pictures = require("../Services/LessonNoteDiagramService") as Record<string, jest.Mock>;

const run = async (handler: any, req: any = {}) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await handler({ staffId: 3, schoolId: 7, params: {}, body: {}, ...req }, res, next);
  return { res, next, status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0] };
};

const generate = (body: object) => run(controller.generateLessonNote, { body: { classId: 11, subjectId: 12, ...body } });
const jobData = () => mockPrisma.aiGenerationJob.create.mock.calls[0][0].data;

beforeEach(() => {
  jest.resetAllMocks();
  (AiGenerationWorker as any).processJob.mockResolvedValue(undefined);
  credits.reserveCredits.mockResolvedValue({ reserved: 59 });
  credits.refundCredits.mockResolvedValue(undefined);
  credits.creditsForTokens.mockReturnValue(59);
  mockPrisma.teacherAssignment.findFirst.mockResolvedValue({ id: 1 });
  mockPrisma.aiGenerationJob.findFirst.mockResolvedValue(null);
  mockPrisma.aiGenerationJob.count.mockResolvedValue(0);
  mockPrisma.aiGenerationJob.create.mockResolvedValue({ id: "aig_1" });
  mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 2 });
  mockPrisma.schemeOfWork.findFirst.mockResolvedValue({ id: 5, extractedText: BIOLOGY_SCHEME, extractedTextStatus: "ready" });
  pictures.linksFor.mockResolvedValue({});
  pictures.deletePictures.mockResolvedValue(undefined);
});

describe("generateLessonNote: what must be asked for", () => {
  it("refuses a request that names neither a week nor a topic, before spending anything", async () => {
    const { status, body } = await generate({});

    expect(status).toBe(400);
    expect(body.code).toBe("INVALID_REQUEST");
    expect(body.message).toBe("Choose the week or type the topic, so the note matches your scheme of work.");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
    expect(mockPrisma.aiGenerationJob.create).not.toHaveBeenCalled();
  });

  it("does not count a week outside 1 to 40, or a blank topic, as an answer", async () => {
    expect((await generate({ weekNumber: 99 })).status).toBe(400);
    expect((await generate({ weekNumber: "x", topic: "   " })).status).toBe(400);
  });

  it.each([
    ["a week number", { weekNumber: 5 }],
    ["a topic", { topic: "Photosynthesis" }],
    ["the older week text", { weekRange: "Week 5" }],
  ])("accepts %s on its own", async (_label, body) => {
    expect((await generate(body)).status).toBe(202);
  });

  it("still needs a class and a subject", async () => {
    const { status } = await run(controller.generateLessonNote, { body: { weekNumber: 5 } });
    expect(status).toBe(400);
  });

  it("refuses a class the teacher does not teach", async () => {
    mockPrisma.teacherAssignment.findFirst.mockResolvedValue(null);
    expect((await generate({ weekNumber: 5 })).status).toBe(403);
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });
});

describe("generateLessonNote: the job it creates", () => {
  const lesson = { weekNumber: 5, topic: "Photosynthesis", subTopic: "The leaf", lessonDate: "2026-12-28", duration: "40 minutes", weekRange: "Week 5" };

  it("records everything the teacher chose, for the worker to read", async () => {
    const { status, body } = await generate(lesson);

    expect(status).toBe(202);
    expect(body.data).toEqual({ jobId: "aig_1", creditsReserved: 59 });
    expect(JSON.parse(jobData().inputParamsJson)).toEqual({
      topic: "Photosynthesis",
      subTopic: "The leaf",
      weekNumber: 5,
      weekRange: "Week 5",
      lessonDate: "2026-12-28",
      duration: "40 minutes",
      referenceBook: "",
    });
    expect(jobData()).toMatchObject({ jobType: "lesson_note", classId: 11, subjectId: 12, academicTermId: 2, schemeOfWorkId: 5, status: "queued" });
  });

  it("records the textbook the teacher chose, as one clean line, whether or not the scheme names it", async () => {
    await generate({ ...lesson, referenceBook: "  Essential   Biology\n for SS 2 " });
    expect(JSON.parse(jobData().inputParamsJson).referenceBook).toBe("Essential Biology for SS 2");
  });

  it("cuts a textbook name that runs on", async () => {
    await generate({ ...lesson, referenceBook: "B".repeat(400) });
    expect(JSON.parse(jobData().inputParamsJson).referenceBook).toHaveLength(150);
  });

  it("cleans what the browser sent: an impossible date is dropped, long text is cut, odd types are ignored", async () => {
    await generate({ weekNumber: 5, lessonDate: "2026-02-30", topic: "t".repeat(400), subTopic: { x: 1 }, duration: "d".repeat(100) });

    const params = JSON.parse(jobData().inputParamsJson);
    expect(params.lessonDate).toBeNull();
    expect(params.topic).toHaveLength(255);
    expect(params.subTopic).toBe("");
    // 50 is the size of the duration column on the chat table; the same limit applies on both ways in.
    expect(params.duration).toHaveLength(50);
  });

  it("records the model that writes notes, which may differ from the chat model", async () => {
    await generate({ weekNumber: 5 });
    expect(jobData().model).toBe("note-model-x");
  });

  it("hands the job to the worker", async () => {
    await generate({ weekNumber: 5 });
    await new Promise((resolve) => setImmediate(resolve));
    expect((AiGenerationWorker as any).processJob).toHaveBeenCalledWith({ jobId: "aig_1" });
  });

  it("gives the credits back when the job cannot be saved, because nothing else would ever settle them", async () => {
    mockPrisma.aiGenerationJob.create.mockRejectedValue(new Error("database is down"));

    const { next, status } = await generate({ weekNumber: 5 });

    expect(credits.refundCredits).toHaveBeenCalledWith(7, 59);
    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "database is down" }));
    expect((AiGenerationWorker as any).processJob).not.toHaveBeenCalled();
  });

  it("reports the original failure, not the refund's, when the refund fails too", async () => {
    mockPrisma.aiGenerationJob.create.mockRejectedValue(new Error("database is down"));
    credits.refundCredits.mockRejectedValue(new Error("refund also failed"));

    const { next } = await generate({ weekNumber: 5 });

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "database is down" }));
  });
});

describe("generateLessonNote: what it reserves", () => {
  it("reserves the worst case of one note: the scheme sent, the instructions, and the full note plus its answer check", async () => {
    await generate({ weekNumber: 5 });

    const estimate = credits.creditsForTokens.mock.calls[0][0];
    // 96 characters of scheme is 24 tokens; the instructions and the answer check add 4,500.
    expect(estimate.inputTokens).toBe(Math.ceil(BIOLOGY_SCHEME.length / 4) + 3000 + 1500);
    expect(estimate.outputTokens).toBe(8192 + 2048);
    expect(credits.reserveCredits).toHaveBeenCalledWith(7, 59);
    expect(jobData()).toMatchObject({ estimatedInputTokens: estimate.inputTokens, estimatedOutputTokens: 10240, creditsReserved: 59 });
  });

  it("reserves for no more of a long scheme than is ever sent", async () => {
    mockPrisma.schemeOfWork.findFirst.mockResolvedValue({ id: 5, extractedText: "x".repeat(80000), extractedTextStatus: "ready" });

    await generate({ weekNumber: 5 });

    expect(credits.creditsForTokens.mock.calls[0][0].inputTokens).toBe(7500 + 3000 + 1500);
  });

  it("does not create a job when the school cannot afford the note", async () => {
    credits.reserveCredits.mockRejectedValue(Object.assign(new Error("Not enough AI credits"), { statusCode: 400 }));

    const { status, body } = await generate({ weekNumber: 5 });

    expect(status).toBe(400);
    expect(body.message).toContain("Not enough AI credits");
    expect(mockPrisma.aiGenerationJob.create).not.toHaveBeenCalled();
  });
});

describe("generateLessonNote: the other limits", () => {
  it("will not start a second generation while one is running", async () => {
    mockPrisma.aiGenerationJob.findFirst.mockResolvedValue({ id: "aig_busy" });
    const { status, body } = await generate({ weekNumber: 5 });
    expect(status).toBe(409);
    expect(body.code).toBe("GENERATION_IN_PROGRESS");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });

  it("stops at the daily limit", async () => {
    mockPrisma.aiGenerationJob.count.mockResolvedValue(20);
    expect((await generate({ weekNumber: 5 })).status).toBe(429);
  });

  it("needs a term, a scheme of work, and one that could be read", async () => {
    mockPrisma.academicTerm.findFirst.mockResolvedValue(null);
    expect((await generate({ weekNumber: 5 })).body.code).toBe("NO_ACTIVE_TERM");

    mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 2 });
    mockPrisma.schemeOfWork.findFirst.mockResolvedValue(null);
    expect((await generate({ weekNumber: 5 })).body.code).toBe("SCHEME_OF_WORK_NOT_FOUND");

    mockPrisma.schemeOfWork.findFirst.mockResolvedValue({ id: 5, extractedText: "", extractedTextStatus: "failed" });
    expect((await generate({ weekNumber: 5 })).body.code).toBe("SCHEME_OF_WORK_UNREADABLE");
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });
});

describe("listLessonNotes", () => {
  const rows = [
    { id: 1, title: "New note", content: "## A", status: "draft" },
    { id: 2, title: "Old note", content: "text", status: "final" },
    { id: 3, title: "Empty", content: "   ", status: "draft" },
  ];

  it("leaves out the text, and says which notes have sections without reading the sections", async () => {
    // First question: the rows to draw. Second: which of the teacher's notes have sections (ids only).
    mockPrisma.lessonNote.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([{ id: 1 }]);

    const { body } = await run(controller.listLessonNotes);

    expect(body.data).toEqual([
      { id: 1, title: "New note", status: "draft", hasContent: true, isStructured: true },
      { id: 2, title: "Old note", status: "final", hasContent: true, isStructured: false },
      { id: 3, title: "Empty", status: "draft", hasContent: false, isStructured: false },
    ]);
  });

  it("never loads the saved structure of every note just to draw a list", async () => {
    mockPrisma.lessonNote.findMany.mockResolvedValue([]);

    await run(controller.listLessonNotes);

    const [listQuery, structureQuery] = mockPrisma.lessonNote.findMany.mock.calls.map((call: any[]) => call[0]);
    expect(listQuery.where).toEqual({ staffId: 3 });
    expect(listQuery.select).not.toHaveProperty("structuredJson");
    expect(listQuery.select).toMatchObject({ id: true, title: true, status: true, content: true });
    expect(structureQuery.where).toEqual({ staffId: 3, structuredJson: { not: null } });
    expect(structureQuery.select).toEqual({ id: true });
  });
});

describe("getLessonNote", () => {
  it("returns the stored structure as it is, and the chat the note came from", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue({ id: 9, title: "T", content: "md", structuredJson: '{"schemaVersion":2}' });
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue({ id: 20 });

    const { body } = await run(controller.getLessonNote, { params: { id: "9" } });

    expect(body.data).toMatchObject({ id: 9, structuredJson: '{"schemaVersion":2}', chatId: 20 });
    expect(mockPrisma.lessonNote.findFirst.mock.calls[0][0].where).toEqual({ id: 9, staffId: 3 });
  });

  it("cannot reach another teacher's note", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(null);
    expect((await run(controller.getLessonNote, { params: { id: "9" } })).status).toBe(404);
  });
});

describe("updateLessonNote: a note written as sections", () => {
  const stored = Structure.normalizeStructuredNote(goodScienceReply(), { info: SCIENCE_INFO });
  const copies = Structure.toLegacyFields(stored);
  // What the database holds for a note written as sections: the structure, and the three copies made from it.
  const existing = {
    id: 9,
    source: "ai_generated",
    title: copies.title,
    content: copies.content,
    objectivesJson: JSON.stringify(copies.objectives),
    structuredJson: JSON.stringify(stored),
  };

  const patch = (body: object) => run(controller.updateLessonNote, { params: { id: "9" }, body });
  const savedData = () => mockPrisma.lessonNote.update.mock.calls[0][0].data;

  beforeEach(() => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(existing);
    mockPrisma.lessonNote.update.mockImplementation(async ({ data }: any) => ({ id: 9, ...data }));
  });

  it("saves the edited sections and rewrites the readable copy and the objectives from them", async () => {
    const edited = { ...stored, title: "Photosynthesis in leaves", conclusion: "My own conclusion for the class.", objectives: ["Define it.", "List it."] };

    const { status, body } = await patch({ structured: edited });

    expect(status).toBe(200);
    const data = savedData();
    expect(data.title).toBe("Photosynthesis in leaves");
    expect(data.content).toContain("My own conclusion for the class.");
    expect(data.content).toContain("## B. Learning Objectives");
    expect(JSON.parse(data.objectivesJson)).toEqual(["Define it.", "List it."]);
    expect(JSON.parse(data.structuredJson).conclusion).toBe("My own conclusion for the class.");
    expect(data.source).toBe("ai_generated_edited");
    expect(body.message).toBe("Lesson note updated");
  });

  it("ignores content and objectives sent next to the sections, which could only disagree with them", async () => {
    await patch({ structured: stored, content: "SOMETHING ELSE", objectives: ["Not this"], title: "Not this either" });

    const data = savedData();
    expect(data.content).not.toContain("SOMETHING ELSE");
    expect(JSON.parse(data.objectivesJson)).toEqual(stored.objectives);
    expect(data.title).toBe("Photosynthesis");
  });

  it("lets the teacher correct the week, date, duration and topic, but never the subject, class, session or term", async () => {
    const edited = {
      ...stored,
      info: {
        ...stored.info,
        week: "Week 6", weekNumber: 6, date: "2027-01-05", duration: "80 minutes", topic: "Respiration",
        subject: "Chemistry", className: "SS 3", session: "1999/2000", term: "Third Term",
      },
    };

    await patch({ structured: edited });

    const info = JSON.parse(savedData().structuredJson).info;
    expect(info).toMatchObject({ week: "Week 6", weekNumber: 6, date: "2027-01-05", duration: "80 minutes", topic: "Respiration" });
    expect(info).toMatchObject({ subject: "Biology", className: "SS 2", session: "2026/2027", term: "First Term" });
    expect(savedData().topic).toBe("Respiration");
  });

  it("keeps the record of what the generator matched in the scheme", async () => {
    const edited = { ...stored, schemeMatch: { week: "Week 1", topic: "Forged", subTopic: "", quote: "Forged" }, subjectType: "language" };
    await patch({ structured: edited });
    const saved = JSON.parse(savedData().structuredJson);
    expect(saved.schemeMatch).toEqual(stored.schemeMatch);
    expect(saved.subjectType).toBe("science");
  });

  it("cleans what comes back: unknown fields go, text is bounded", async () => {
    await patch({ structured: { ...stored, role: "admin", conclusion: "c".repeat(20000) } });
    const saved = JSON.parse(savedData().structuredJson);
    expect(saved).not.toHaveProperty("role");
    expect(saved.conclusion.length).toBe(Structure.LIMITS.paragraph);
  });

  it("can approve the note in the same save", async () => {
    await patch({ structured: stored, status: "final" });
    expect(savedData().status).toBe("final");
  });

  it("does not mark a note the teacher already edited as AI-written again", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue({ ...existing, source: "ai_generated_edited" });
    await patch({ structured: stored });
    expect(savedData()).not.toHaveProperty("source");
  });

  it("refuses sections for an older note, which has none to edit", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue({ id: 9, source: "ai_generated", structuredJson: null });

    const { status, body } = await patch({ structured: stored });

    expect(status).toBe(400);
    expect(body.message).toBe("This note was written in the old format and cannot be edited by section.");
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty object", {}],
    ["only a title", { title: "Just a title" }],
    ["no teaching steps", { ...stored, presentation: undefined }],
    ["no objectives list", { ...stored, objectives: undefined }],
    ["no general information", { ...stored, info: undefined }],
  ])("refuses a save that carries %s, which would blank the rest of the note", async (_label, partial) => {
    const { status, body } = await patch({ structured: partial });

    expect(status).toBe(400);
    expect(body.message).toContain("incomplete");
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it("refuses a note with every section emptied, rather than saving a blank lesson", async () => {
    const blank = {
      ...stored,
      objectives: [], materials: [], previousKnowledge: "", introduction: "", conclusion: "",
      presentation: [], evaluation: [], assignment: [],
    };

    const { status, body } = await patch({ structured: blank });

    expect(status).toBe(400);
    expect(body.message).toContain("no text");
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it("keeps the saved title when the edit comes back without one", async () => {
    await patch({ structured: { ...stored, title: "   " } });

    expect(savedData().title).toBe(existing.title);
    expect(JSON.parse(savedData().structuredJson).title).toBe(existing.title);
  });

  it("keeps a long title inside the title column", async () => {
    await patch({ structured: { ...stored, title: "T".repeat(500) } });
    expect(savedData().title.length).toBeLessThanOrEqual(255);
  });

  describe("an older screen that edits the copies instead of the sections", () => {
    it.each([
      ["the title", { title: "A different title" }],
      ["the text", { content: "A different text" }],
      ["the objectives", { objectives: ["A different objective"] }],
    ])("is told to refresh when it changes %s, because that change would vanish on the next read", async (_label, change) => {
      const { status, body } = await patch(change);

      expect(status).toBe(409);
      expect(body.code).toBe("NOTE_EDITED_BY_SECTION");
      expect(body.message).toContain("section by section");
      expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
    });

    it("can still approve the note, sending the copies back unchanged", async () => {
      const { status } = await patch({
        title: existing.title,
        content: existing.content,
        objectives: copies.objectives,
        status: "final",
      });

      expect(status).toBe(200);
      // Only the status is written: the sections and their copies are not touched, and the note stays AI-written.
      expect(savedData()).toEqual({ status: "final" });
    });

    it("can approve the note with nothing but the status", async () => {
      expect((await patch({ status: "final" })).status).toBe(200);
      expect(savedData()).toEqual({ status: "final" });
    });
  });

  it("refuses an edit that is too long to store", async () => {
    const huge = { ...stored, conclusion: "x".repeat(Structure.MAX_STRUCTURED_JSON_CHARS + 10) };
    const { status, body } = await patch({ structured: huge });
    expect(status).toBe(400);
    expect(body.message).toContain("too long");
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it("refuses something that is not a note", async () => {
    expect((await patch({ structured: "text" })).status).toBe(400);
    expect((await patch({ structured: ["a"] })).status).toBe(400);
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it("refuses to edit by section when the saved copy is damaged, rather than losing the school's own details", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue({ ...existing, structuredJson: "{not json" });
    const { status, body } = await patch({ structured: stored });
    expect(status).toBe(400);
    expect(body.message).toContain("damaged");
  });
});

// ---- the pictures of a note's diagrams ---------------------------------------------------

describe("pictures: what a note keeps and what it gives back", () => {
  const PREFIX = "lesson-notes/7/9/diagrams/";
  const mine = `${PREFIX}aaaaaaaaaaaaaaaa.png`;
  const other = "lesson-notes/7/10/diagrams/bbbbbbbbbbbbbbbb.png";

  const steps = goodScienceReply().presentation;
  const withDiagram = (imageKey: string) => {
    const note = Structure.normalizeStructuredNote(
      goodScienceReply({
        presentation: [{ ...steps[0], diagram: { title: "A leaf", whatToDraw: "A cut leaf.", labels: ["Cuticle", "Palisade layer", "Stoma"], drawingSteps: ["Draw the outline."], imageKey } }, ...steps.slice(1)],
      }),
      { info: SCIENCE_INFO }
    );
    return note;
  };
  const row = (note: any) => ({ id: 9, schoolId: 7, source: "ai_generated", title: "T", content: "c", objectivesJson: "[]", structuredJson: JSON.stringify(note) });

  it("links each picture of the note on read, and only those under the note's own folder", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram(mine)));
    mockPrisma.lessonNoteChat.findFirst.mockResolvedValue(null);
    pictures.linksFor.mockResolvedValue({ [mine]: "https://files/x" });

    const { body } = await run(controller.getLessonNote, { params: { id: "9" } });

    expect(pictures.linksFor).toHaveBeenCalledWith([mine]);
    expect(body.data.diagramImages).toEqual({ [mine]: "https://files/x" });
  });

  it("saves a picture that lives in the note's folder and drops one from anywhere else", async () => {
    const stored = withDiagram("");
    mockPrisma.lessonNote.findFirst.mockResolvedValue(row(stored));
    mockPrisma.lessonNote.update.mockImplementation(async ({ data }: any) => ({ id: 9, ...data }));

    await run(controller.updateLessonNote, { params: { id: "9" }, body: { structured: withDiagram(mine) } });
    expect(JSON.parse(mockPrisma.lessonNote.update.mock.calls[0][0].data.structuredJson).presentation[0].diagram.imageKey).toBe(mine);

    mockPrisma.lessonNote.update.mockClear();
    await run(controller.updateLessonNote, { params: { id: "9" }, body: { structured: withDiagram(other) } });
    expect(JSON.parse(mockPrisma.lessonNote.update.mock.calls[0][0].data.structuredJson).presentation[0].diagram.imageKey).toBe("");
  });

  it("deletes the files a save no longer uses, after the save, and keeps the ones it still uses", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram(mine)));
    mockPrisma.lessonNote.update.mockImplementation(async ({ data }: any) => ({ id: 9, ...data }));

    // The teacher removed the picture.
    await run(controller.updateLessonNote, { params: { id: "9" }, body: { structured: withDiagram("") } });
    expect(pictures.deletePictures).toHaveBeenCalledWith([mine]);

    pictures.deletePictures.mockClear();
    await run(controller.updateLessonNote, { params: { id: "9" }, body: { structured: withDiagram(mine) } });
    expect(pictures.deletePictures).not.toHaveBeenCalled();
  });

  it("does not delete anything when the save itself fails", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram(mine)));
    mockPrisma.lessonNote.update.mockRejectedValue(new Error("db down"));

    const { next } = await run(controller.updateLessonNote, { params: { id: "9" }, body: { structured: withDiagram("") } });

    expect(next).toHaveBeenCalled();
    expect(pictures.deletePictures).not.toHaveBeenCalled();
  });

  it("deletes a note's pictures with the note", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram(mine)));
    mockPrisma.lessonNote.delete.mockResolvedValue({});

    await run(controller.deleteLessonNote, { params: { id: "9" } });

    expect(pictures.deletePictures).toHaveBeenCalledWith([mine]);
  });

  describe("attaching the teacher's own picture", () => {
    it("stores it under the note's folder and hands back its key and a link, without touching the note", async () => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram("")));
      pictures.storePicture.mockResolvedValue(mine);
      pictures.linksFor.mockResolvedValue({ [mine]: "https://files/x" });

      const { status, body } = await run(controller.uploadDiagramImage, { params: { id: "9" }, file: { buffer: Buffer.from("img") } });

      expect(status).toBe(201);
      expect(pictures.storePicture).toHaveBeenCalledWith(7, 9, expect.any(Buffer));
      expect(body.data).toEqual({ imageKey: mine, imageUrl: "https://files/x" });
      expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
    });

    it("asks for a picture when none came, and says so when the file is not one", async () => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram("")));
      expect((await run(controller.uploadDiagramImage, { params: { id: "9" } })).status).toBe(400);

      pictures.storePicture.mockRejectedValue(new Error("Input buffer contains unsupported image format"));
      const { status, body } = await run(controller.uploadDiagramImage, { params: { id: "9" }, file: { buffer: Buffer.from("x") } });
      expect(status).toBe(400);
      expect(body.message).toContain("could not be read as a picture");
    });

    it("cannot reach another teacher's note, or one without sections", async () => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue(null);
      expect((await run(controller.uploadDiagramImage, { params: { id: "9" }, file: { buffer: Buffer.from("x") } })).status).toBe(404);

      mockPrisma.lessonNote.findFirst.mockResolvedValue({ id: 9, schoolId: 7, structuredJson: null });
      expect((await run(controller.uploadDiagramImage, { params: { id: "9" }, file: { buffer: Buffer.from("x") } })).status).toBe(400);
    });
  });

  describe("asking the AI to draw the diagram", () => {
    const diagram = { title: "A leaf", whatToDraw: "A cut leaf.", labels: ["Cuticle", "Stoma"] };

    beforeEach(() => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram("")));
    });

    it("holds the flat price, draws from the words on the screen, stores the picture and keeps the charge", async () => {
      pictures.drawPicture.mockResolvedValue({ buffer: Buffer.from("png") });
      pictures.storePicture.mockResolvedValue(mine);
      pictures.linksFor.mockResolvedValue({ [mine]: "https://files/x" });

      const { status, body } = await run(controller.drawDiagramImage, { params: { id: "9" }, body: { ...diagram, imageKey: "lesson-notes/1/1/diagrams/zzzzzzzzzzzzzzzz.png" } });

      expect(status).toBe(201);
      expect(credits.reserveCredits).toHaveBeenCalledWith(7, 80);
      expect(pictures.drawPicture.mock.calls[0][0]).toMatchObject({ title: "A leaf", labels: ["Cuticle", "Stoma"], imageKey: "" });
      expect(body.data).toEqual({ imageKey: mine, imageUrl: "https://files/x", creditsCharged: 59 });
      expect(credits.refundCredits).not.toHaveBeenCalled();
    });

    it("gives the whole price back when the AI cannot draw it, and says why", async () => {
      pictures.drawPicture.mockRejectedValue(new Error("Drawing diagrams is not switched on for this AI account yet. You can still attach your own images."));

      const { status, body } = await run(controller.drawDiagramImage, { params: { id: "9" }, body: diagram });

      expect(status).toBe(502);
      expect(body.code).toBe("DRAW_FAILED");
      expect(body.message).toContain("not switched on");
      expect(credits.refundCredits).toHaveBeenCalledWith(7, 59);
      expect(pictures.storePicture).not.toHaveBeenCalled();
    });

    it("gives the price back when the drawn picture cannot be stored", async () => {
      pictures.drawPicture.mockResolvedValue({ buffer: Buffer.from("png") });
      pictures.storePicture.mockRejectedValue(new Error("storage down"));

      const { status } = await run(controller.drawDiagramImage, { params: { id: "9" }, body: diagram });

      expect(status).toBe(502);
      expect(credits.refundCredits).toHaveBeenCalledWith(7, 59);
    });

    it("refuses to draw a diagram that has no words, before spending anything", async () => {
      const { status, body } = await run(controller.drawDiagramImage, { params: { id: "9" }, body: { labels: [] } });

      expect(status).toBe(400);
      expect(body.message).toContain("Describe the diagram first");
      expect(credits.reserveCredits).not.toHaveBeenCalled();
    });

    it("reports a school that cannot afford it with the credit message, and draws nothing", async () => {
      credits.reserveCredits.mockRejectedValue(Object.assign(new Error("Not enough AI credits"), { statusCode: 402 }));

      const { status, body } = await run(controller.drawDiagramImage, { params: { id: "9" }, body: diagram });

      expect(status).toBe(402);
      expect(body).toMatchObject({ code: "CREDITS", message: "Not enough AI credits" });
      expect(pictures.drawPicture).not.toHaveBeenCalled();
    });
  });

  describe("reading a picture back for the Word download", () => {
    const fileRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn(), set: jest.fn() });
    const get = async (key: unknown) => {
      const res: any = fileRes();
      await controller.getDiagramImageFile({ staffId: 3, schoolId: 7, params: { id: "9" }, query: { key } }, res, jest.fn());
      return res;
    };

    beforeEach(() => {
      mockPrisma.lessonNote.findFirst.mockResolvedValue(row(withDiagram(mine)));
    });

    it("sends the bytes of a picture in the note's own folder", async () => {
      mockR2.getObjectBuffer.mockResolvedValue(Buffer.from("png-bytes"));
      const res = await get(mine);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.set).toHaveBeenCalledWith("Content-Type", "image/png");
      expect(res.send).toHaveBeenCalledWith(Buffer.from("png-bytes"));
    });

    it.each([
      ["another note's picture", other],
      ["a path that climbs out of the folder", `${PREFIX}../../10/diagrams/x.png`],
      ["nothing", ""],
      ["something that is not text", { $ne: 1 }],
    ])("refuses %s", async (_label, key) => {
      const res = await get(key);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockR2.getObjectBuffer).not.toHaveBeenCalled();
    });

    it("answers 404 when the file is gone", async () => {
      mockR2.getObjectBuffer.mockRejectedValue(new Error("NoSuchKey"));
      expect((await get(mine)).status).toHaveBeenCalledWith(404);
    });
  });
});

describe("updateLessonNote: an older note", () => {
  const patch = (body: object) => run(controller.updateLessonNote, { params: { id: "9" }, body });

  beforeEach(() => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue({ id: 9, source: "ai_generated", structuredJson: null });
    mockPrisma.lessonNote.update.mockImplementation(async ({ data }: any) => ({ id: 9, ...data }));
  });

  it("is edited through its text and objectives exactly as before, and marked as edited", async () => {
    await patch({ title: "New title", content: "new text", objectives: ["a", "b"] });

    expect(mockPrisma.lessonNote.update.mock.calls[0][0].data).toEqual({
      title: "New title",
      content: "new text",
      objectivesJson: '["a","b"]',
      source: "ai_generated_edited",
    });
  });

  it("can be approved without being marked as edited", async () => {
    await patch({ status: "final" });
    expect(mockPrisma.lessonNote.update.mock.calls[0][0].data).toEqual({ status: "final" });
  });

  it("rejects a status that is neither draft nor final", async () => {
    expect((await patch({ status: "published" })).status).toBe(400);
    expect(mockPrisma.lessonNote.update).not.toHaveBeenCalled();
  });

  it("cannot reach another teacher's note", async () => {
    mockPrisma.lessonNote.findFirst.mockResolvedValue(null);
    expect((await patch({ content: "x" })).status).toBe(404);
  });
});
