// The examination generator: it asks Gemini for the slots the teacher's plan names, and checks every answer.
// Google is stood in for by a fake examiner that answers whatever slots the request lists.
export {};

const GeminiTextService = require("../Services/GeminiTextService");
const Generator = require("../Services/ExamGenerator");
const { validateConfig, buildBlueprint } = require("../util/examConfig");
const { normalizePaper } = require("../util/examPaper");

const objective = (over = {}) => ({ type: "objective", count: 20, marksMode: "equal", marksEach: 1, options: 4, ...over });
const subObjective = (over = {}) => ({ type: "sub_objective", count: 10, marksMode: "equal", marksEach: 2, formats: ["fill_gap", "true_false", "short_answer"], ...over });
const theory = (over = {}) => ({ type: "theory", count: 5, structure: "single", marksMode: "equal", marksEach: 4, ...over });

const plan = (sections: any[], topics = ["Fractions", "Decimals"]) => {
  const checked = validateConfig({ examType: "First Term", topics, sections });
  expect(checked.errors).toEqual([]);
  return { checked, blueprint: buildBlueprint(checked.spec, topics) };
};

const context = { className: "JSS 1", subjectName: "Mathematics", termName: "First Term", schemeExcerpt: "Week 1: Fractions\nWeek 2: Decimals" };

/** The slots a request lists, and what it asks for. */
const slotsOf = (text: string) => [...text.matchAll(/^Slot (\d+)/gm)].map((m) => Number(m[1]));
const requestText = (body: any) => body.contents[0].parts[0].text as string;
const kindOf = (body: any) => {
  const t = requestText(body);
  return t.includes("multiple-choice question(s)") ? "objective" : t.includes("short-answer question(s)") ? "sub_objective" : "theory";
};

/** A fault the fake examiner can be told to make. */
type Fault = (kind: string, slot: number, item: any, call: number) => any | null;

function fakeExaminer(opts: { fault?: Fault; omit?: (kind: string, slot: number, call: number) => boolean } = {}) {
  const calls: any[] = [];
  const spy = jest.spyOn(GeminiTextService, "callGeminiStructured").mockImplementation(async (body: any) => {
    const call = calls.length + 1;
    const text = requestText(body);
    const kind = kindOf(body);
    calls.push({ kind, text, slots: slotsOf(text) });

    const questions: any[] = [];
    for (const slot of slotsOf(text)) {
      if (opts.omit?.(kind, slot, call)) continue;
      const line = text.split("\n").find((l) => l.startsWith(`Slot ${slot}`)) as string;
      let item: any;
      if (kind === "objective") {
        item = { slot, text: `Objective question number ${slot} about fractions?`, options: ["First choice", "Second choice", "Third choice", "Fourth choice"], answer: "B" };
      } else if (kind === "sub_objective") {
        const format = /true false/.test(line) ? "true_false" : /fill gap/.test(line) ? "fill_gap" : "short_answer";
        item = {
          slot,
          text: format === "fill_gap" ? `The top number of a fraction is the ______ (item ${slot}).` : `Sub-objective question ${slot} on decimals`,
          answer: format === "true_false" ? "True" : "numerator",
          alternatives: [],
        };
      } else if (/exactly \d+ parts/.test(line)) {
        const parts = [...line.matchAll(/\(([a-f])\) ([\d.]+) marks?/g)].map((m) => ({ label: m[1], marks: Number(m[2]) }));
        item = {
          slot,
          text: `Theory question ${slot}: study the fractions and answer.`,
          parts: parts.map((p) => ({ text: `Part ${p.label} of question ${slot}`, answer: `Answer to ${p.label}`, markingPoints: [{ point: "Correct working", marks: p.marks - 1 }, { point: "Correct answer", marks: 1 }] })),
          answer: "",
          markingPoints: [],
        };
      } else {
        const marks = Number(/worth ([\d.]+) marks?/.exec(line)?.[1]);
        item = { slot, text: `Theory question ${slot}: explain how to add fractions.`, parts: [], answer: "Find a common denominator, then add.", markingPoints: [{ point: "Method", marks: marks - 1 }, { point: "Answer", marks: 1 }] };
      }
      const changed = opts.fault?.(kind, slot, item, call);
      if (changed === "drop") continue;
      questions.push(changed ?? item);
    }
    return { candidates: [{ content: { parts: [{ text: JSON.stringify({ questions }) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 } };
  });
  return { calls, spy };
}

const run = async (sections: any[], topics?: string[]) => {
  const { checked, blueprint } = plan(sections, topics);
  const usage = { inputTokens: 0, outputTokens: 0 };
  const out = await Generator.generate({
    spec: checked.spec, config: checked.config, assignments: blueprint.assignments, context,
    addUsage: (u: any) => { usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens; },
  });
  return { ...out, usage, checked };
};

afterEach(() => jest.restoreAllMocks());

describe("the acceptance example: 20 objective, 10 sub-objective, 5 theory", () => {
  it("writes exactly those questions, with the teacher's marks", async () => {
    const examiner = fakeExaminer();
    const { paper, usage } = await run([objective(), subObjective(), theory()]);

    expect(paper.sections.map((s: any) => [s.type, s.questions.length])).toEqual([["objective", 20], ["sub_objective", 10], ["theory", 5]]);
    expect(paper.sections[0].questions.every((q: any) => q.marks === 1)).toBe(true);
    expect(paper.sections[1].questions.every((q: any) => q.marks === 2)).toBe(true);
    expect(paper.sections[2].questions.every((q: any) => q.marks === 4)).toBe(true);
    // Three requests: one per section, none repeated.
    expect(examiner.calls.map((c) => c.kind)).toEqual(["objective", "sub_objective", "theory"]);
    expect(usage.inputTokens).toBe(3000);
  });

  it("passes the cleaner with the totals worked out by the application: 35 questions, 60 marks", async () => {
    fakeExaminer();
    const { paper } = await run([objective(), subObjective(), theory()]);
    const cleaned = normalizePaper(paper, { imagePrefix: "x/", fallbackTitle: "Exam" }).paper;

    expect(cleaned.sections.reduce((n: number, s: any) => n + s.questions.length, 0)).toBe(35);
    expect(cleaned.totalMarks).toBe(60);
  });

  it("gives every objective question the chosen options and exactly one correct letter", async () => {
    fakeExaminer();
    const { paper } = await run([objective({ count: 5 })]);

    for (const q of paper.sections[0].questions) {
      expect(q.options.map((o: any) => o.label)).toEqual(["A", "B", "C", "D"]);
      expect(q.answer).toBe("B");
    }
  });

  it("gives every question a topic from the blueprint, spread over the topics", async () => {
    fakeExaminer();
    const { paper } = await run([objective({ count: 4 })], ["Fractions", "Decimals"]);

    expect(paper.sections[0].questions.map((q: any) => q.topic)).toEqual(["Fractions", "Decimals", "Fractions", "Decimals"]);
  });

  it("writes theory marking points that add up to the question's marks", async () => {
    fakeExaminer();
    const { paper } = await run([theory({ count: 2, marksEach: 6 })]);

    for (const q of paper.sections[0].questions) {
      expect(q.markingPoints.reduce((n: number, p: any) => n + p.marks, 0)).toBe(6);
    }
  });

  it("writes the parts the teacher chose, each worth what the teacher said", async () => {
    fakeExaminer();
    const { paper } = await run([theory({ count: 2, structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 3 }, { marks: 5 }] })]);

    const q = paper.sections[0].questions[0];
    expect(q.marks).toBe(10);
    expect(q.parts.map((p: any) => [p.label, p.marks])).toEqual([["a", 2], ["b", 3], ["c", 5]]);
    expect(q.parts[2].markingPoints.reduce((n: number, p: any) => n + p.marks, 0)).toBe(5);
  });

  it("says 'answer any N' in the section instructions when students choose", async () => {
    fakeExaminer();
    const { paper } = await run([theory({ count: 5, marksEach: 10, answerCount: 3 })]);

    expect(paper.sections[0].answerCount).toBe(3);
    expect(paper.sections[0].instructions).toBe("Answer any 3 questions. Each question carries 10 marks.");
  });

  it("writes only the sections that were chosen, and never one that was not", async () => {
    const examiner = fakeExaminer();
    const { paper } = await run([objective({ count: 5 })]);

    expect(paper.sections).toHaveLength(1);
    expect(examiner.calls).toHaveLength(1);
  });
});

describe("checking what Gemini returns", () => {
  it("asks again for a slot that was left out, and only for that slot, saying why", async () => {
    const examiner = fakeExaminer({ omit: (kind, slot, call) => kind === "objective" && slot === 3 && call === 1 });
    const { paper } = await run([objective({ count: 5 })]);

    expect(paper.sections[0].questions).toHaveLength(5);
    expect(examiner.calls[1].slots).toEqual([3]);
    expect(examiner.calls[1].text).toContain("Slot 3: it was left out of the reply");
  });

  it("refuses an objective question with the wrong number of options, and asks again", async () => {
    const examiner = fakeExaminer({
      fault: (kind, slot, item, call) => (kind === "objective" && slot === 2 && call === 1 ? { ...item, options: ["Only", "Three", "Options"] } : null),
    });
    const { paper } = await run([objective({ count: 3 })]);

    expect(examiner.calls[1].text).toContain("it must have exactly 4 options, but has 3");
    expect(paper.sections[0].questions[1].options).toHaveLength(4);
  });

  it("refuses duplicate options and an answer that is not one of the options", async () => {
    const examiner = fakeExaminer({
      fault: (kind, slot, item, call) => {
        if (kind !== "objective" || call !== 1) return null;
        if (slot === 1) return { ...item, options: ["Same", "Same", "Other", "Another"] };
        if (slot === 2) return { ...item, answer: "Z" };
        return null;
      },
    });
    await run([objective({ count: 3 })]);

    expect(examiner.calls[1].text).toContain("Slot 1: two of the options are the same");
    expect(examiner.calls[1].text).toContain("Slot 2: \"answer\" must be the letter of exactly one option");
  });

  it("accepts the correct option's text or 'B. text' in place of its letter", async () => {
    fakeExaminer({
      fault: (kind, slot, item) => {
        if (kind !== "objective") return null;
        if (slot === 1) return { ...item, answer: "Third choice" };
        if (slot === 2) return { ...item, answer: "D. Fourth choice" };
        return null;
      },
    });
    const { paper } = await run([objective({ count: 2 })]);

    expect(paper.sections[0].questions.map((q: any) => q.answer)).toEqual(["C", "D"]);
  });

  it("strips question numbers and option letters the AI wrote into the text", async () => {
    fakeExaminer({ fault: (kind, slot, item) => (kind === "objective" ? { ...item, text: `${slot}. ${item.text}`, options: item.options.map((o: string, i: number) => `${"ABCD"[i]}. ${o}`) } : null) });
    const { paper } = await run([objective({ count: 2 })]);

    expect(paper.sections[0].questions[0].text).toBe("Objective question number 1 about fractions?");
    expect(paper.sections[0].questions[0].options[0].text).toBe("First choice");
  });

  it("holds a true-or-false answer to True or False, and a gap question to having a gap", async () => {
    const examiner = fakeExaminer({
      fault: (kind, slot, item, call) => {
        if (kind !== "sub_objective" || call !== 1) return null;
        if (item.answer === "True") return { ...item, answer: "Yes, it is correct" };
        if (/______/.test(item.text)) return { ...item, text: "The top number of a fraction is the numerator." };
        return null;
      },
    });
    const { paper } = await run([subObjective({ count: 3, formats: ["fill_gap", "true_false", "short_answer"] })]);

    expect(examiner.calls[1].text).toContain('a true-or-false answer must be exactly "True" or "False"');
    expect(examiner.calls[1].text).toContain("a fill-in-the-gap question must show the gap");
    expect(paper.sections[0].questions[1].answer).toBe("True");
  });

  it("asks for each sub-objective question in the format the plan gave it", async () => {
    const examiner = fakeExaminer();
    await run([subObjective({ count: 3, formats: ["fill_gap", "true_false", "short_answer"] })]);

    const lines = examiner.calls[0].text.split("\n").filter((l: string) => l.startsWith("Slot "));
    expect(lines[0]).toContain("fill gap");
    expect(lines[1]).toContain("true false");
    expect(lines[2]).toContain("short answer");
  });

  it("asks again when a part is missing", async () => {
    const examiner = fakeExaminer({
      fault: (kind, slot, item, call) => (kind === "theory" && slot === 1 && call === 1 ? { ...item, parts: item.parts.slice(0, 2) } : null),
    });
    const { paper } = await run([theory({ count: 2, structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 3 }, { marks: 5 }] })]);

    expect(examiner.calls[1].text).toContain("it must have exactly 3 parts, but has 2");
    expect(paper.sections[0].questions[0].parts).toHaveLength(3);
  });

  it("asks again when marking points do not add up, and keeps the corrected question", async () => {
    const examiner = fakeExaminer({
      fault: (kind, slot, item, call) => (kind === "theory" && slot === 1 && call === 1 ? { ...item, markingPoints: [{ point: "Everything", marks: 1 }] } : null),
    });
    const { paper, flagged } = await run([theory({ count: 2, marksEach: 4 })]);

    expect(examiner.calls[1].text).toContain("the marking points add up to 1 but the question is worth 4");
    expect(paper.sections[0].questions[0].markingPoints.reduce((n: number, p: any) => n + p.marks, 0)).toBe(4);
    expect(flagged).toEqual([]);
  });

  it("rescales marking points that never add up, and flags the question for the teacher", async () => {
    fakeExaminer({
      fault: (kind, slot, item) => (kind === "theory" && slot === 1 ? { ...item, markingPoints: [{ point: "Method", marks: 1 }, { point: "Answer", marks: 1 }] } : null),
    });
    const { paper, flagged } = await run([theory({ count: 2, marksEach: 4 })]);

    const q = paper.sections[0].questions[0];
    expect(q.markingPoints.reduce((n: number, p: any) => n + p.marks, 0)).toBe(4);
    expect(q.needsSchemeReview).toBe(true);
    expect(flagged).toEqual([{ type: "theory", slot: 1 }]);
    expect(paper.sections[0].questions[1].needsSchemeReview).toBeUndefined();
  });

  it("never makes a paper that is short: it stops and says which questions failed", async () => {
    const examiner = fakeExaminer({ omit: (kind, slot) => kind === "objective" && slot >= 4 });

    const attempt = run([objective({ count: 5 }), theory({ count: 1 })]);
    await expect(attempt).rejects.toMatchObject({ code: "EXAM_CONFIG_NOT_MET" });
    await expect(attempt).rejects.toThrow(/could only write 3 of the 5 objective questions you asked for/);
    await expect(attempt).rejects.toThrow(/Nothing was saved/);
    // It tried three times, then stopped: the theory section was never asked for.
    expect(examiner.calls.filter((c) => c.kind === "objective")).toHaveLength(3);
    expect(examiner.calls.some((c) => c.kind === "theory")).toBe(false);
  });

  it("reports the failed slots with the reason", async () => {
    fakeExaminer({ fault: (kind, slot, item) => (kind === "objective" && slot === 2 ? { ...item, options: ["One", "Two"] } : null) });

    await expect(run([objective({ count: 3 })])).rejects.toMatchObject({
      problems: [{ type: "objective", slot: 2, problem: "it must have exactly 4 options, but has 2" }],
    });
  });

  it("ignores slots it did not ask for, and a slot given twice", async () => {
    fakeExaminer({
      fault: (kind, slot, item) => (kind === "objective" && slot === 1 ? "drop" : null),
    });
    const spy = GeminiTextService.callGeminiStructured as jest.Mock;
    spy.mockImplementationOnce(async (body: any) => {
      const q = (slot: number, text: string) => ({ slot, text, options: ["A1", "B1", "C1", "D1"], answer: "A" });
      return { candidates: [{ content: { parts: [{ text: JSON.stringify({ questions: [q(1, "First question text?"), q(1, "Duplicate of the first?"), q(99, "Not asked for at all?"), q(2, "Second question text?")] }) }] }, finishReason: "STOP" }], usageMetadata: {} };
    });
    const { paper } = await run([objective({ count: 2 })]);

    expect(paper.sections[0].questions.map((q: any) => q.text)).toEqual(["First question text?", "Second question text?"]);
  });

  it("asks again when a reply is cut off, rather than giving up", async () => {
    const real = fakeExaminer();
    const spy = GeminiTextService.callGeminiStructured as jest.Mock;
    spy.mockImplementationOnce(async () => ({ candidates: [{ content: { parts: [{ text: '{"questions":[{"slot":1,"te' }] }, finishReason: "MAX_TOKENS" }], usageMetadata: {} }));
    const { paper } = await run([objective({ count: 3 })]);

    expect(paper.sections[0].questions).toHaveLength(3);
    expect(real.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("does not hide a rate-limit or busy error: those are passed on", async () => {
    jest.spyOn(GeminiTextService, "callGeminiStructured").mockRejectedValue(Object.assign(new Error("The AI is busy"), { code: "AI_BUSY" }));

    await expect(run([objective({ count: 2 })])).rejects.toMatchObject({ code: "AI_BUSY" });
  });
});

describe("what the AI is told", () => {
  it("is told the structure is fixed and what it may not do", () => {
    const system = Generator.buildSystemPrompt({ ...context, examType: "Mock", difficulty: "hard" });

    expect(system).toContain("THE TEACHER HAS FIXED THE STRUCTURE OF THE PAPER");
    expect(system).toContain("Never add, skip, merge or renumber a slot");
    expect(system).toContain("Never change the marks, the number of options, the format or the parts");
    expect(system).toContain("Do not add any other kind of question");
    expect(system).toContain("Examination: Mock");
    expect(system).toContain("WAEC or NECO");
    expect(system).toContain("Week 2: Decimals");
  });

  it("is given each slot with its topic and marks", async () => {
    const examiner = fakeExaminer();
    await run([objective({ count: 2, marksEach: 2 })], ["Fractions", "Decimals"]);

    expect(examiner.calls[0].text).toContain("Slot 1 (topic: Fractions): a multiple-choice question worth 2 marks.");
    expect(examiner.calls[0].text).toContain("Slot 2 (topic: Decimals)");
    expect(examiner.calls[0].text).toContain("exactly 4 options");
  });
});

describe("what it will cost", () => {
  it("holds more than it expects to use, and counts one request per batch", () => {
    const { checked } = plan([objective({ count: 45 }), subObjective(), theory({ count: 10 })]);
    const e = Generator.estimate(checked.spec, { schemeChars: 12000 });

    // 45 objective in batches of 20 (3), 10 sub-objective (1), 10 theory in batches of 8 (2).
    expect(e.calls).toBe(6);
    expect(e.reservation.outputTokens).toBeGreaterThan(e.typical.outputTokens);
    expect(e.reservation.inputTokens).toBeGreaterThan(e.typical.inputTokens);
    expect(e.typical.outputTokens).toBeGreaterThan(0);
  });

  it("grows with the number of questions and with parts", () => {
    const small = Generator.estimate(plan([objective({ count: 5 })]).checked.spec).typical.outputTokens;
    const big = Generator.estimate(plan([objective({ count: 50 })]).checked.spec).typical.outputTokens;
    const plain = Generator.estimate(plan([theory({ count: 4 })]).checked.spec).typical.outputTokens;
    const parts = Generator.estimate(plan([theory({ count: 4, structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 2 }, { marks: 2 }] })]).checked.spec).typical.outputTokens;

    expect(big).toBeGreaterThan(small);
    expect(parts).toBeGreaterThan(plain);
  });
});

describe("fitPoints", () => {
  it("rescales to the marks in half marks, with nothing lost or gained", () => {
    const fitted = Generator.fitPoints([{ point: "a", marks: 1 }, { point: "b", marks: 1 }, { point: "c", marks: 1 }], 5);
    expect(fitted.reduce((n: number, p: any) => n + p.marks, 0)).toBe(5);
    expect(fitted.every((p: any) => p.marks >= 0.5 && Number.isInteger(p.marks * 2))).toBe(true);
  });

  it("falls back to one point when there are too many points for the marks", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ point: `p${i}`, marks: 1 }));
    expect(Generator.fitPoints(many, 2)).toEqual([{ point: expect.stringContaining("p0"), marks: 2 }]);
  });
});
