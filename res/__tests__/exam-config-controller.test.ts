// Setting up an examination from the teacher's configuration: the checks spend nothing, the generation follows the
// configuration exactly or saves nothing, a failed run refunds, and a changed question is flagged for review.
/* eslint-disable @typescript-eslint/no-var-requires */
export {};

const mockPrisma: any = {
  teacherAssignment: { findFirst: jest.fn() },
  examPaperChat: { findFirst: jest.fn(), update: jest.fn() },
  examPaperChatMessage: { findMany: jest.fn(), createMany: jest.fn() },
  class: { findFirst: jest.fn() },
  subject: { findFirst: jest.fn() },
  academicTerm: { findFirst: jest.fn() },
  schemeOfWork: { findFirst: jest.fn() },
  campus: { findFirst: jest.fn(), count: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../Services/AiCreditService", () => ({
  reserveCredits: jest.fn(),
  trueUpCredits: jest.fn(),
  refundCredits: jest.fn(),
  creditsForTokens: jest.fn(),
  estimateTokensFromText: jest.fn((t: string) => Math.ceil((t?.length ?? 0) / 4)),
  TOKENS_PER_IMAGE: 800,
  CREDITS_PER_GENERATED_IMAGE: 80,
}));
jest.mock("../Services/ExamPaperAiService", () => ({ chatTurn: jest.fn(), generateImage: jest.fn(), buildSystemPrompt: jest.fn(), PAPER_MAX_OUTPUT_TOKENS: 8192 }));
jest.mock("../Services/GeminiTextService", () => ({ buildContextExcerpt: jest.fn((text: string) => text) }));
jest.mock("../Services/ExamGenerator", () => {
  const actual = jest.requireActual("../Services/ExamGenerator");
  return { ...actual, generate: jest.fn() };
});
jest.mock("../Services/R2Service", () => ({
  uploadObject: jest.fn(),
  getPresignedUrl: jest.fn(async (k: string) => `https://r2.test/${k}`),
  getObjectBuffer: jest.fn(),
  deleteObject: jest.fn(),
}));
jest.mock("../controller/public/publicController", () => ({ schoolMediaUrl: jest.fn(async () => null) }));

const credits = require("../Services/AiCreditService");
const gemini = require("../Services/GeminiTextService");
const generator = require("../Services/ExamGenerator");
const r2 = require("../Services/R2Service");
const controller = require("../controller/teacher/ExamPaperChatController");
const { parsePaper } = require("../util/examPaper");
const { validateConfig } = require("../util/examConfig");
const { buildMarkingSchemeData, buildMarkingSchemePdf, buildMarkingSchemeDocx } = require("../util/markingScheme");
const { verifyPaper } = require("../util/examVerify");

const CHAT = { id: 4, schoolId: 5, staffId: 3, classId: 9, subjectId: 2, title: "Mathematics", paperJson: null };

const call = async (handler: any, req: any = {}) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await handler({ schoolId: 5, staffId: 3, params: { id: "4" }, body: {}, query: {}, ...req }, res, next);
  return { status: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0]?.[0], next };
};

const config = {
  examType: "First Term",
  topics: ["Fractions", "Decimals"],
  sections: [
    { type: "objective", count: 20, marksMode: "equal", marksEach: 1, options: 4 },
    { type: "sub_objective", count: 10, marksMode: "equal", marksEach: 2, formats: ["short_answer", "fill_gap"] },
    { type: "theory", count: 5, structure: "single", marksMode: "equal", marksEach: 4 },
  ],
};

/** What the generator hands back for a plan: every slot written, as it would be. */
function writtenFor(spec: any[]) {
  return {
    paper: {
      sections: spec.map((section: any, si: number) => ({
        type: section.type,
        title: `Section ${"ABC"[si]}`,
        instructions: "Answer all questions.",
        ...(section.answerCount ? { answerCount: section.answerCount } : {}),
        questions: section.questions.map((q: any, i: number) => {
          const base = { text: `Question ${si + 1}.${i + 1} written for the paper`, marks: q.marks };
          if (section.type === "objective") return { ...base, options: ["One", "Two", "Three", "Four"].slice(0, section.options).map((text, k) => ({ label: "ABCDEF"[k], text })), answer: "B" };
          if (section.type === "sub_objective") return { ...base, format: q.format, answer: "numerator" };
          return { ...base, answer: "The full answer", markingPoints: [{ point: "Method", marks: q.marks - 1 }, { point: "Answer", marks: 1 }] };
        }),
      })),
    },
    flagged: [],
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  credits.reserveCredits.mockResolvedValue({ reserved: 60 });
  credits.trueUpCredits.mockResolvedValue({ charged: 31 });
  credits.refundCredits.mockResolvedValue(undefined);
  credits.creditsForTokens.mockImplementation((u: any) => Math.ceil((u.inputTokens + u.outputTokens * 5) / 400));
  credits.estimateTokensFromText.mockImplementation((t: string) => Math.ceil((t?.length ?? 0) / 4));
  r2.getPresignedUrl.mockImplementation(async (k: string) => `https://r2.test/${k}`);
  r2.deleteObject.mockResolvedValue(undefined);
  mockPrisma.examPaperChat.findFirst.mockResolvedValue({ ...CHAT });
  mockPrisma.examPaperChat.update.mockResolvedValue({});
  mockPrisma.examPaperChatMessage.findMany.mockResolvedValue([]);
  mockPrisma.examPaperChatMessage.createMany.mockResolvedValue({});
  mockPrisma.class.findFirst.mockResolvedValue({ name: "JSS 1", customName: null, campusId: null });
  mockPrisma.subject.findFirst.mockResolvedValue({ name: "Mathematics" });
  mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 1, name: "First Term", session: { name: "2026/2027" } });
  mockPrisma.schemeOfWork.findFirst.mockResolvedValue({ extractedText: "Week 1: Fractions\nWeek 2: Decimals - rounding\nWeek 3: Revision" });
  gemini.buildContextExcerpt.mockImplementation((text: string) => text);
  generator.generate.mockImplementation(async ({ spec }: any) => writtenFor(spec));
});

describe("checking a configuration", () => {
  it("works out the totals, the topic spread and the credits, and uses no AI", async () => {
    const { status, body } = await call(controller.checkConfig, { body: { config } });

    expect(status).toBe(200);
    expect(body.data.valid).toBe(true);
    expect(body.data.errors).toEqual([]);
    expect(body.data.summary.totalQuestions).toBe(35);
    expect(body.data.summary.totalMarks).toBe(60);
    expect(body.data.blueprint.reduce((n: number, d: any) => n + d.total, 0)).toBe(35);
    expect(body.data.credits.held).toBeGreaterThanOrEqual(body.data.credits.typical);
    expect(generator.generate).not.toHaveBeenCalled();
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });

  it("lists what is wrong, in words, and says it is not valid", async () => {
    const { body } = await call(controller.checkConfig, { body: { config: { ...config, targetTotalMarks: 100 } } });

    expect(body.data.valid).toBe(false);
    expect(body.data.errors[0].message).toBe("Your questions add up to 60 marks, but you set the total to 100 marks. Change one of them so they match.");
  });

  it("asks for a topic when there is no scheme of work and none was chosen", async () => {
    mockPrisma.schemeOfWork.findFirst.mockResolvedValue(null);
    const { body } = await call(controller.checkConfig, { body: { config: { ...config, topics: [] } } });

    expect(body.data.valid).toBe(false);
    expect(body.data.errors.map((e: any) => e.field)).toContain("topics");
  });

  it("is happy without topics when the scheme of work is there to write from", async () => {
    const { body } = await call(controller.checkConfig, { body: { config: { ...config, topics: [] } } });

    expect(body.data.valid).toBe(true);
  });
});

describe("generating from a configuration", () => {
  it("saves the paper with the teacher's counts and marks, the configuration and the topic spread", async () => {
    const { status, body } = await call(controller.generate, { body: { config } });

    expect(status).toBe(200);
    expect(body.data.paper.totalMarks).toBe(60);
    expect(body.data.paper.sections.map((s: any) => s.questions.length)).toEqual([20, 10, 5]);
    expect(body.data.summary.totalQuestions).toBe(35);

    const saved = parsePaper(mockPrisma.examPaperChat.update.mock.calls[0][0].data.paperJson);
    expect(saved.config.sections.map((s: any) => s.count)).toEqual([20, 10, 5]);
    expect(saved.blueprint.reduce((n: number, d: any) => n + d.total, 0)).toBe(35);
    expect(saved.title).toBe("Mathematics First Term — JSS 1");
    // The saved paper passes the same check against the configuration.
    expect(verifyPaper(saved, validateConfig(config)).ok).toBe(true);
  });

  it("charges what was really used, after holding a ceiling, and records the exchange in the chat", async () => {
    const { body } = await call(controller.generate, { body: { config } });

    expect(credits.reserveCredits).toHaveBeenCalledTimes(1);
    expect(credits.trueUpCredits).toHaveBeenCalledWith(5, 60, expect.any(Object));
    expect(credits.refundCredits).not.toHaveBeenCalled();
    expect(body.data.creditsCharged).toBe(31);
    const messages = mockPrisma.examPaperChatMessage.createMany.mock.calls[0][0].data;
    expect(messages[0].content).toContain("20 objective (1 mark each), 10 sub-objective (2 marks each), 5 theory (4 marks each): 35 questions and 60 marks in all.");
    expect(messages[1].creditsCharged).toBe(31);
  });

  it("hands the generator the plan, the blueprint and the scheme, and nothing the AI could change", async () => {
    await call(controller.generate, { body: { config } });

    const input = generator.generate.mock.calls[0][0];
    expect(input.spec.map((s: any) => s.count)).toEqual([20, 10, 5]);
    expect(input.assignments[0].slice(0, 3)).toEqual(["Fractions", "Decimals", "Fractions"]);
    expect(input.context).toEqual(expect.objectContaining({ className: "JSS 1", subjectName: "Mathematics", termName: "First Term" }));
    expect(input.context.schemeExcerpt).toContain("Week 1: Fractions");
  });

  it("refuses a configuration that does not add up, before anything is held or spent", async () => {
    const { status, body } = await call(controller.generate, { body: { config: { ...config, sections: [{ type: "objective", count: 0 }] } } });

    expect(status).toBe(400);
    expect(body.code).toBe("INVALID_CONFIG");
    expect(body.data.errors.length).toBeGreaterThan(0);
    expect(credits.reserveCredits).not.toHaveBeenCalled();
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it("will not write over a paper that already has questions unless the teacher said to", async () => {
    const existing = { title: "Old", instructions: "", sections: [{ id: "s1", type: "objective", title: "A", instructions: "", questions: [{ id: "q1", text: "Old question?", marks: 1, options: [{ label: "A", text: "a" }, { label: "B", text: "b" }], answer: "A", imageKey: "exam-papers/5/4/old.png" }] }] };
    mockPrisma.examPaperChat.findFirst.mockResolvedValue({ ...CHAT, paperJson: JSON.stringify(existing) });

    const refused = await call(controller.generate, { body: { config } });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("PAPER_EXISTS");
    expect(credits.reserveCredits).not.toHaveBeenCalled();

    const replaced = await call(controller.generate, { body: { config, replace: true } });
    expect(replaced.status).toBe(200);
    expect(r2.deleteObject).toHaveBeenCalledWith("exam-papers/5/4/old.png");
  });

  it("saves nothing and gives the credits back when the AI cannot write every question", async () => {
    generator.generate.mockRejectedValue(new generator.ExamGenerationError("The AI could only write 18 of the 20 objective questions you asked for. Nothing was saved.", [{ type: "objective", slot: 7, problem: "it has no single correct option" }]));

    const { status, body } = await call(controller.generate, { body: { config } });

    expect(status).toBe(422);
    expect(body.code).toBe("EXAM_CONFIG_NOT_MET");
    expect(body.message).toContain("18 of the 20 objective questions");
    expect(body.data.problems[0]).toEqual({ type: "objective", slot: 7, problem: "it has no single correct option" });
    expect(credits.refundCredits).toHaveBeenCalledWith(5, 60);
    expect(credits.trueUpCredits).not.toHaveBeenCalled();
    expect(mockPrisma.examPaperChat.update).not.toHaveBeenCalled();
  });

  it("does not save a paper that, once stored, no longer matches the configuration", async () => {
    generator.generate.mockImplementation(async ({ spec }: any) => {
      const written = writtenFor(spec);
      written.paper.sections[0].questions.pop();
      return written;
    });

    const { status, body } = await call(controller.generate, { body: { config } });

    expect(status).toBe(422);
    expect(body.data.problems[0].problem).toContain("you asked for 20 but the paper has 19");
    expect(credits.refundCredits).toHaveBeenCalledWith(5, 60);
    expect(mockPrisma.examPaperChat.update).not.toHaveBeenCalled();
  });

  it("gives the credits back for any other failure, and says the AI failed", async () => {
    generator.generate.mockRejectedValue(new Error("The AI is busy"));

    const { status, body } = await call(controller.generate, { body: { config } });

    expect(status).toBe(502);
    expect(body.code).toBe("AI_FAILED");
    expect(credits.refundCredits).toHaveBeenCalledWith(5, 60);
  });

  it("stops before the AI is called when the school has too few credits", async () => {
    credits.reserveCredits.mockRejectedValue(Object.assign(new Error("Not enough AI credits"), { statusCode: 402 }));

    const { status, body } = await call(controller.generate, { body: { config } });

    expect(status).toBe(402);
    expect(body.code).toBe("CREDITS");
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it("tells the teacher when marking points had to be adjusted, and which paper they are in", async () => {
    generator.generate.mockImplementation(async ({ spec }: any) => {
      const written = writtenFor(spec);
      written.paper.sections[2].questions[0].needsSchemeReview = true;
      return { ...written, flagged: [{ type: "theory", slot: 1 }] };
    });

    const { body } = await call(controller.generate, { body: { config } });

    expect(body.data.notes[0]).toContain("1 question had marking points that did not add up");
    expect(body.data.paper.sections[2].questions[0].needsSchemeReview).toBe(true);
  });

  it("never reaches another teacher's paper", async () => {
    mockPrisma.examPaperChat.findFirst.mockResolvedValue(null);

    const { status } = await call(controller.generate, { body: { config } });

    expect(status).toBe(404);
    expect(credits.reserveCredits).not.toHaveBeenCalled();
  });
});

describe("the paper, as the teacher opens it", () => {
  it("lists the topics the scheme of work names, leaving revision out, and the session", async () => {
    const { body } = await call(controller.get);

    expect(body.data.schemeTopics).toEqual([
      { week: 1, topic: "Fractions" },
      { week: 2, topic: "Decimals - rounding" },
    ]);
    expect(body.data.sessionName).toBe("2026/2027");
  });
});

describe("editing a generated paper", () => {
  const stored = {
    title: "Exam", instructions: "", totalMarks: 4, layout: undefined,
    sections: [{
      id: "s1", type: "theory", title: "Theory", instructions: "",
      questions: [{ id: "q1", text: "Explain how to add fractions.", marks: 4, answer: "Common denominator first.", markingPoints: [{ point: "Method", marks: 3 }, { point: "Answer", marks: 1 }] }],
    }],
  };
  const withChange = (patch: any) => ({ ...stored, sections: [{ ...stored.sections[0], questions: [{ ...stored.sections[0].questions[0], ...patch }] }] });
  const save = async (paper: any, reviewed?: string[]) => {
    mockPrisma.examPaperChat.findFirst.mockResolvedValue({ ...CHAT, paperJson: JSON.stringify(stored) });
    await call(controller.savePaper, { body: { paper, ...(reviewed ? { reviewed } : {}) } });
    return parsePaper(mockPrisma.examPaperChat.update.mock.calls[0][0].data.paperJson).sections[0].questions[0];
  };

  it("marks a question 'check' when its words changed but its marking scheme did not", async () => {
    const q = await save(withChange({ text: "Describe how to add two fractions." }));
    expect(q.needsSchemeReview).toBe(true);
  });

  it("marks it 'check' when its marks changed, since the marking points no longer add up", async () => {
    const q = await save(withChange({ marks: 6 }));
    expect(q.needsSchemeReview).toBe(true);
  });

  it("does not mark a question that was not touched", async () => {
    const q = await save(withChange({}));
    expect(q.needsSchemeReview).toBeUndefined();
  });

  it("clears the mark when the teacher updates the answer, as they have then looked at the scheme", async () => {
    const q = await save(withChange({ text: "Describe how to add two fractions.", answer: "Find the LCM, then add the numerators.", needsSchemeReview: true }));
    expect(q.needsSchemeReview).toBeUndefined();
  });

  it("clears the mark when the teacher says they checked it", async () => {
    const q = await save(withChange({ text: "Describe how to add two fractions." }), ["q1"]);
    expect(q.needsSchemeReview).toBeUndefined();
  });
});

describe("the marking scheme", () => {
  const written = writtenFor(validateConfig(config).spec).paper;
  const paper = {
    title: "Mathematics First Term", totalMarks: 60,
    sections: written.sections.map((s: any, si: number) => ({
      id: `s${si}`, ...s,
      questions: s.questions.map((q: any, i: number) => ({ id: `q${si}_${i}`, ...q })),
    })),
  };

  it("lists every question with its answer and marks", () => {
    const data = buildMarkingSchemeData(paper);

    expect(data.sections.map((s: any) => s.items.length)).toEqual([20, 10, 5]);
    expect(data.sections[0].items[0]).toEqual(expect.objectContaining({ number: 1, kind: "objective", answer: "B", marks: 1 }));
    expect(data.sections[1].items[0]).toEqual(expect.objectContaining({ number: 21, kind: "sub_objective", answer: "numerator" }));
    expect(data.sections[2].items[0]).toEqual(expect.objectContaining({ number: 31, kind: "theory", points: [{ point: "Method", marks: 3 }, { point: "Answer", marks: 1 }] }));
  });

  it("shows the parts of a structured question, and which questions need checking", () => {
    const data = buildMarkingSchemeData({
      totalMarks: 10,
      sections: [{ id: "s", type: "theory", title: "Theory", questions: [{ id: "q", text: "Study the table.", marks: 10, needsSchemeReview: true, parts: [{ label: "a", text: "Read it", marks: 4, answer: "Reading", markingPoints: [{ point: "Value", marks: 4 }] }, { label: "b", text: "Explain it", marks: 6, answer: "Reason", markingPoints: [{ point: "Reason", marks: 6 }] }] }] }],
    });

    expect(data.sections[0].items[0].kind).toBe("parts");
    expect(data.sections[0].items[0].parts.map((p: any) => [p.label, p.marks])).toEqual([["a", 4], ["b", 6]]);
    expect(data.sections[0].items[0].check).toBe(true);
  });

  it("counts only the questions students choose to answer in a section's marks", () => {
    const data = buildMarkingSchemeData({
      totalMarks: 30,
      sections: [{ id: "s", type: "theory", title: "Theory", answerCount: 3, questions: Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, text: "Q", marks: 10, answer: "A", markingPoints: [{ point: "x", marks: 10 }] })) }],
    });

    expect(data.sections[0].marks).toBe(30);
    expect(data.sections[0].answerCount).toBe(3);
  });

  it("makes a PDF and a Word file", async () => {
    const ctx = { school: { name: "Qalox College" }, className: "JSS 1", subjectName: "Mathematics", termName: "First Term" };
    const pdf = await buildMarkingSchemePdf(paper, ctx);
    const docx = await buildMarkingSchemeDocx(paper, ctx);

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(docx.subarray(0, 2).toString()).toBe("PK");
    expect(pdf.length).toBeGreaterThan(1500);
    expect(docx.length).toBeGreaterThan(1500);
  });
});

describe("verifying a paper against its configuration", () => {
  const checked = validateConfig(config);
  const fresh = () => JSON.parse(JSON.stringify({ totalMarks: 60, sections: writtenFor(checked.spec).paper.sections }));

  it("passes a paper that matches", () => {
    expect(verifyPaper(fresh(), checked)).toEqual({ ok: true, problems: [] });
  });

  it("names a missing question type, a wrong count, wrong marks, a wrong option count and a wrong total", () => {
    const missing = fresh();
    missing.sections.pop();
    expect(verifyPaper(missing, checked).problems[0]).toContain("The paper has these question types: Objective, Sub-objective. You chose: Objective, Sub-objective, Theory.");

    const short = fresh();
    short.sections[0].questions.pop();
    expect(verifyPaper(short, checked).problems).toContain("Objective questions: you asked for 20 but the paper has 19.");

    const marks = fresh();
    marks.sections[1].questions[3].marks = 5;
    expect(verifyPaper(marks, checked).problems).toContain("Sub-objective questions, question 4: it carries 5 marks but you set 2.");

    const options = fresh();
    options.sections[0].questions[0].options.pop();
    expect(verifyPaper(options, checked).problems).toContain("Objective questions, question 1: it has 3 options but you asked for 4.");

    const total = fresh();
    total.totalMarks = 61;
    expect(verifyPaper(total, checked).problems.join(" ")).toContain("The total marks are 61 but your questions add up to 60.");
  });

  it("catches marking points that do not add up, and a question with no answer in the scheme", () => {
    const points = fresh();
    points.sections[2].questions[0].markingPoints = [{ point: "x", marks: 1 }];
    expect(verifyPaper(points, checked).problems).toContain("Theory questions, question 1: its marking points add up to 1, not 4.");

    const noAnswer = fresh();
    noAnswer.sections[1].questions[0].answer = "";
    expect(verifyPaper(noAnswer, checked).problems).toContain("Sub-objective questions, question 1: it has no answer in the marking scheme.");
  });

  it("catches a wrong number of parts and a type the teacher did not choose", () => {
    const partsConfig = validateConfig({ topics: ["A"], sections: [{ type: "theory", count: 1, structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 3 }] }] });
    const paper = { totalMarks: 5, sections: [{ type: "theory", questions: [{ marks: 5, answer: "", parts: [{ label: "a", marks: 2, answer: "x", markingPoints: [{ point: "p", marks: 2 }] }] }] }] };
    expect(verifyPaper(paper, partsConfig).problems).toContain("Theory questions, question 1: it has 1 parts but you asked for 2.");

    const extra = fresh();
    extra.sections.push({ type: "theory", questions: [] });
    expect(verifyPaper(extra, validateConfig({ ...config, sections: config.sections.slice(0, 2) })).ok).toBe(false);
  });
});
