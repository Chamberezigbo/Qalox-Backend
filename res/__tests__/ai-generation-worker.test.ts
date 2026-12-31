// The worker settles a credit reservation that was taken before the Gemini
// call, so every exit path has to either true it up or refund it. A path that
// forgets silently overcharges the school, which no type check would catch.
jest.mock("../util/prisma", () => ({
  aiGenerationJob: { findUnique: jest.fn(), update: jest.fn() },
  lessonNote: { create: jest.fn() },
  academicTerm: { findUnique: jest.fn() },
  school: { findUnique: jest.fn(), update: jest.fn() },
}));

jest.mock("../Services/GeminiTextService", () => ({
  generateLessonNote: jest.fn(),
  buildContextExcerpt: jest.requireActual("../Services/GeminiTextService").buildContextExcerpt,
}));

jest.mock("../Services/AiCreditService", () => ({
  trueUpCredits: jest.fn(),
  refundCredits: jest.fn(),
}));

import prisma from "../util/prisma";
import GeminiTextService from "../Services/GeminiTextService";
import AiCreditService from "../Services/AiCreditService";
import { processJob } from "../Services/AiGenerationWorker";

const db = prisma as unknown as {
  aiGenerationJob: { findUnique: jest.Mock; update: jest.Mock };
  lessonNote: { create: jest.Mock };
  academicTerm: { findUnique: jest.Mock };
};
const gemini = GeminiTextService as unknown as { generateLessonNote: jest.Mock };
const credits = AiCreditService as unknown as { trueUpCredits: jest.Mock; refundCredits: jest.Mock };

const JOB = {
  id: "aig_test",
  schoolId: 7,
  staffId: 3,
  classId: 11,
  subjectId: 12,
  academicTermId: 2,
  schemeOfWorkId: 5,
  creditsReserved: 10,
  inputParamsJson: JSON.stringify({ topic: "Photosynthesis" }),
  schemeOfWork: { extractedText: "Week 1: Photosynthesis...", extractedTextStatus: "ready" },
  class: { name: "SS2", customName: null },
  subject: { name: "Biology" },
};

beforeEach(() => {
  jest.resetAllMocks();
  db.aiGenerationJob.findUnique.mockResolvedValue(JOB);
  db.aiGenerationJob.update.mockResolvedValue({});
  db.lessonNote.create.mockResolvedValue({ id: 99 });
  db.academicTerm.findUnique.mockResolvedValue({ name: "First Term", session: { name: "2026/2027" } });
  credits.trueUpCredits.mockResolvedValue({ charged: 2 });
  credits.refundCredits.mockResolvedValue(undefined);
});

describe("processJob — success", () => {
  beforeEach(() => {
    gemini.generateLessonNote.mockResolvedValue({
      parsed: { title: "Photosynthesis", objectives: ["Define it"], content: "## Objectives\n..." },
      usage: { inputTokens: 1500, outputTokens: 900 },
    });
  });

  it("trues up the reservation against real token usage, and never refunds", async () => {
    await processJob({ jobId: "aig_test" });

    expect(credits.trueUpCredits).toHaveBeenCalledWith(7, 10, {
      inputTokens: 1500,
      outputTokens: 900,
    });
    expect(credits.refundCredits).not.toHaveBeenCalled();
  });

  it("saves the note as a draft, never published", async () => {
    await processJob({ jobId: "aig_test" });

    const created = db.lessonNote.create.mock.calls[0][0].data;
    expect(created.status).toBe("draft");
    expect(created.source).toBe("ai_generated");
    expect(created.schoolId).toBe(7);
    expect(created.generationJobId).toBe("aig_test");
  });

  it("marks the job done with the charged amount and the resulting note id", async () => {
    await processJob({ jobId: "aig_test" });

    const final = db.aiGenerationJob.update.mock.calls[db.aiGenerationJob.update.mock.calls.length - 1][0].data;
    expect(final.status).toBe("done");
    expect(final.creditsCharged).toBe(2);
    expect(final.resultLessonNoteId).toBe(99);
  });
});

describe("processJob — structured lesson notes", () => {
  const STRUCTURED = {
    schemaVersion: 2,
    info: { subject: "Biology", className: "SS2", topic: "Photosynthesis in green plants" },
    title: "Photosynthesis",
    objectives: ["Define it"],
  };
  const RESULT = {
    parsed: { title: "Photosynthesis", objectives: ["Define it"], content: "## A. General Lesson Information" },
    structured: STRUCTURED,
    usage: { inputTokens: 5000, outputTokens: 4000 },
  };

  const generatorInput = () => gemini.generateLessonNote.mock.calls[0][0];
  const lastUpdate = () => db.aiGenerationJob.update.mock.calls[db.aiGenerationJob.update.mock.calls.length - 1][0].data;

  beforeEach(() => gemini.generateLessonNote.mockResolvedValue(RESULT));

  it("saves the structure beside the readable copy, and takes the topic from the note", async () => {
    await processJob({ jobId: "aig_test" });

    const created = db.lessonNote.create.mock.calls[0][0].data;
    expect(JSON.parse(created.structuredJson)).toEqual(STRUCTURED);
    expect(created.content).toBe("## A. General Lesson Information");
    expect(created.topic).toBe("Photosynthesis in green plants");
  });

  it("trues up the credits against everything the generator spent", async () => {
    await processJob({ jobId: "aig_test" });
    expect(credits.trueUpCredits).toHaveBeenCalledWith(7, 10, { inputTokens: 5000, outputTokens: 4000 });
    expect(credits.refundCredits).not.toHaveBeenCalled();
  });

  it("gives the generator the lesson as the teacher chose it, with the school's own term and session", async () => {
    db.aiGenerationJob.findUnique.mockResolvedValue({
      ...JOB,
      inputParamsJson: JSON.stringify({
        topic: "Photosynthesis", subTopic: "The leaf", weekNumber: 5, weekRange: "Week 5", lessonDate: "2026-12-28", duration: "40 minutes",
      }),
    });

    await processJob({ jobId: "aig_test" });

    expect(generatorInput()).toMatchObject({
      schemeText: "Week 1: Photosynthesis...",
      className: "SS2",
      subjectName: "Biology",
      topic: "Photosynthesis",
      subTopic: "The leaf",
      weekNumber: 5,
      weekRange: "Week 5",
      lessonDate: "2026-12-28",
      duration: "40 minutes",
      info: { term: "First Term", session: "2026/2027" },
    });
    expect(db.academicTerm.findUnique.mock.calls[0][0].where).toEqual({ id: 2 });
  });

  it("dates the note today in Nigeria when the teacher chose no date", async () => {
    await processJob({ jobId: "aig_test" });
    expect(generatorInput().lessonDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("shows each stage the generator reports on the job the teacher is watching", async () => {
    gemini.generateLessonNote.mockImplementation(async (input: any) => {
      input.onStage("Checking the note", 65);
      input.onStage("Fixing a few things", 70);
      return RESULT;
    });

    await processJob({ jobId: "aig_test" });

    const updates = db.aiGenerationJob.update.mock.calls.map((c) => c[0].data);
    expect(updates).toContainEqual({ progress: 65, stage: "Checking the note", status: "processing" });
    expect(updates).toContainEqual({ progress: 70, stage: "Fixing a few things", status: "processing" });
    expect(lastUpdate().status).toBe("done");
  });

  it("still writes the note when the term cannot be read", async () => {
    db.academicTerm.findUnique.mockRejectedValue(new Error("db hiccup"));

    await processJob({ jobId: "aig_test" });

    expect(generatorInput().info).toEqual({ term: "", session: "" });
    expect(lastUpdate().status).toBe("done");
  });

  it("keeps the topic within the 255 characters the column holds", async () => {
    gemini.generateLessonNote.mockResolvedValue({ ...RESULT, structured: { ...STRUCTURED, info: { topic: "t".repeat(300) } } });
    await processJob({ jobId: "aig_test" });
    expect(db.lessonNote.create.mock.calls[0][0].data.topic).toHaveLength(255);
  });

  it("keeps the title within the 255 characters the column holds", async () => {
    gemini.generateLessonNote.mockResolvedValue({ ...RESULT, parsed: { ...RESULT.parsed, title: "T".repeat(300) } });
    await processJob({ jobId: "aig_test" });
    expect(db.lessonNote.create.mock.calls[0][0].data.title).toHaveLength(255);
  });

  it("saves a note with no structure as an old-format note, with an empty structuredJson", async () => {
    gemini.generateLessonNote.mockResolvedValue({ parsed: RESULT.parsed, usage: RESULT.usage });
    await processJob({ jobId: "aig_test" });
    const created = db.lessonNote.create.mock.calls[0][0].data;
    expect(created.structuredJson).toBeNull();
    expect(created.topic).toBe("Photosynthesis");
  });

  it("refunds everything and saves nothing when the generator says the note was unusable", async () => {
    gemini.generateLessonNote.mockRejectedValue(
      Object.assign(new Error("The AI could not write a complete lesson note this time. Please try again."), { code: "AI_NOTE_INCOMPLETE" })
    );

    await processJob({ jobId: "aig_test" });

    expect(db.lessonNote.create).not.toHaveBeenCalled();
    expect(credits.refundCredits).toHaveBeenCalledWith(7, 10);
    expect(lastUpdate()).toMatchObject({ status: "failed", creditsCharged: 0 });
    expect(lastUpdate().errorMessage).toContain("could not write a complete lesson note");
  });
});

describe("processJob — failure", () => {
  it("refunds the whole reservation when Gemini fails", async () => {
    gemini.generateLessonNote.mockRejectedValue(new Error("Gemini request failed: timeout"));

    await processJob({ jobId: "aig_test" });

    expect(credits.refundCredits).toHaveBeenCalledWith(7, 10);
    expect(credits.trueUpCredits).not.toHaveBeenCalled();
  });

  it("records the failure with a zero charge and no lesson note", async () => {
    gemini.generateLessonNote.mockRejectedValue(new Error("Gemini returned an empty lesson note"));

    await processJob({ jobId: "aig_test" });

    expect(db.lessonNote.create).not.toHaveBeenCalled();
    const final = db.aiGenerationJob.update.mock.calls[db.aiGenerationJob.update.mock.calls.length - 1][0].data;
    expect(final.status).toBe("failed");
    expect(final.creditsCharged).toBe(0);
    expect(final.errorMessage).toMatch(/empty lesson note/);
  });

  it("refunds rather than calling Gemini at all when the scheme has no readable text", async () => {
    db.aiGenerationJob.findUnique.mockResolvedValue({
      ...JOB,
      schemeOfWork: { extractedText: null, extractedTextStatus: "failed" },
    });

    await processJob({ jobId: "aig_test" });

    expect(gemini.generateLessonNote).not.toHaveBeenCalled();
    expect(credits.refundCredits).toHaveBeenCalledWith(7, 10);
  });

  it("does nothing at all when the job row has vanished", async () => {
    db.aiGenerationJob.findUnique.mockResolvedValue(null);

    await processJob({ jobId: "aig_test" });

    expect(credits.refundCredits).not.toHaveBeenCalled();
    expect(credits.trueUpCredits).not.toHaveBeenCalled();
  });
});

describe("buildContextExcerpt — bounding what gets sent to Gemini", () => {
  const { buildContextExcerpt, MAX_CONTEXT_CHARS } =
    jest.requireActual("../Services/GeminiTextService");

  it("passes a short scheme through untouched", () => {
    expect(buildContextExcerpt("Week 1: Cells", "Cells")).toBe("Week 1: Cells");
  });

  it("never exceeds the character ceiling, however long the scheme", () => {
    const huge = "x".repeat(MAX_CONTEXT_CHARS * 3);
    expect(buildContextExcerpt(huge, "nothing").length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });

  it("centres the excerpt on the topic rather than always taking the opening", () => {
    const filler = "a".repeat(MAX_CONTEXT_CHARS);
    const scheme = `${filler}\nWeek 9: Photosynthesis in detail\n${filler}`;

    const excerpt = buildContextExcerpt(scheme, "Photosynthesis");

    expect(excerpt).toContain("Photosynthesis");
    expect(excerpt.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });

  it("falls back to the opening section when the topic isn't found", () => {
    const scheme = "START-MARKER" + "b".repeat(MAX_CONTEXT_CHARS * 2);
    expect(buildContextExcerpt(scheme, "absent topic").startsWith("START-MARKER")).toBe(true);
  });
});

describe("GeminiTextService.getModel", () => {
  it("is exported so generation jobs can record the model that actually ran", () => {
    // Jobs used to take the schema default, which named gemini-2.0-flash while
    // production ran gemini-2.5-flash — so the per-row model column was wrong
    // for every job and could not be trusted to interpret historical costs.
    const actual = jest.requireActual("../Services/GeminiTextService");
    expect(typeof actual.getModel).toBe("function");
    expect(typeof actual.getModel()).toBe("string");
  });
});
