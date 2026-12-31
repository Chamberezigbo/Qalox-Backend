// The teacher's examination configuration: every count and every mark comes from this module, never from the AI.
export {};

const { validateConfig, buildBlueprint, sectionMarks, LIMITS } = require("../util/examConfig");

const objective = (over = {}) => ({ type: "objective", count: 20, marksMode: "equal", marksEach: 1, options: 4, ...over });
const subObjective = (over = {}) => ({ type: "sub_objective", count: 10, marksMode: "equal", marksEach: 2, formats: ["fill_gap", "short_answer"], ...over });
const theory = (over = {}) => ({ type: "theory", count: 5, structure: "single", marksMode: "equal", marksEach: 4, ...over });

const config = (sections: any[], over: Record<string, unknown> = {}) => ({ examType: "First Term", topics: ["Fractions"], sections, ...over });
const messages = (result: any) => result.errors.map((e: any) => e.message);

describe("the acceptance example", () => {
  const result = validateConfig(config([objective(), subObjective(), theory()]));

  it("is valid, with 35 questions and 60 marks worked out by the application", () => {
    expect(result.ok).toBe(true);
    expect(result.summary.totalQuestions).toBe(35);
    expect(result.summary.totalMarks).toBe(60);
    expect(result.summary.sections).toEqual([
      { type: "objective", label: "Objective", count: 20, marks: 20, answerCount: null },
      { type: "sub_objective", label: "Sub-objective", count: 10, marks: 20, answerCount: null },
      { type: "theory", label: "Theory", count: 5, marks: 20, answerCount: null },
    ]);
  });

  it("spells out every question's marks, so nothing is left for the AI to decide", () => {
    expect(result.spec.map((s: any) => s.count)).toEqual([20, 10, 5]);
    expect(result.spec[0].questions.every((q: any) => q.marks === 1)).toBe(true);
    expect(result.spec[1].questions.every((q: any) => q.marks === 2)).toBe(true);
    expect(result.spec[2].questions.every((q: any) => q.marks === 4)).toBe(true);
  });

  it("gives out the chosen sub-objective formats in turn, so each is used", () => {
    expect(result.spec[1].questions.map((q: any) => q.format).slice(0, 4)).toEqual(["fill_gap", "short_answer", "fill_gap", "short_answer"]);
  });

  it("defaults the number of options to four", () => {
    const noOptions = validateConfig(config([{ type: "objective", count: 5, marksMode: "equal", marksEach: 1 }]));
    expect(noOptions.ok).toBe(true);
    expect(noOptions.spec[0].options).toBe(4);
  });
});

describe("marks", () => {
  it("lets each question carry its own marks", () => {
    const r = validateConfig(config([objective({ count: 3, marksMode: "custom", customMarks: [1, 2, 3] })]));
    expect(r.ok).toBe(true);
    expect(r.spec[0].questions.map((q: any) => q.marks)).toEqual([1, 2, 3]);
    expect(r.summary.totalMarks).toBe(6);
  });

  it("splits a theory question into parts, and the question is worth their sum", () => {
    const r = validateConfig(config([theory({ count: 2, structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 3 }, { marks: 5 }] })]));
    expect(r.ok).toBe(true);
    expect(r.spec[0].questions[0]).toEqual({ marks: 10, parts: [{ label: "a", marks: 2 }, { label: "b", marks: 3 }, { label: "c", marks: 5 }] });
    expect(r.summary.totalMarks).toBe(20);
  });

  it("lets every theory question have different parts", () => {
    const r = validateConfig(
      config([theory({ count: 2, structure: "parts", partsMode: "custom", customParts: [[{ marks: 5 }, { marks: 5 }], [{ marks: 2 }, { marks: 3 }, { marks: 5 }]] })])
    );
    expect(r.ok).toBe(true);
    expect(r.spec[0].questions.map((q: any) => q.marks)).toEqual([10, 10]);
    expect(r.spec[0].questions[1].parts).toHaveLength(3);
  });

  it("counts only the questions students answer, when they may choose", () => {
    const r = validateConfig(config([theory({ count: 5, marksEach: 10, answerCount: 3 })]));
    expect(r.ok).toBe(true);
    expect(r.summary.totalMarks).toBe(30);
    expect(r.summary.totalQuestions).toBe(5);
    expect(r.summary.sections[0].answerCount).toBe(3);
  });

  it("allows half marks", () => {
    const r = validateConfig(config([objective({ count: 4, marksEach: 0.5 })]));
    expect(r.ok).toBe(true);
    expect(r.summary.totalMarks).toBe(2);
  });
});

describe("what is refused, in plain words", () => {
  it("asks for at least one question type", () => {
    const r = validateConfig(config([]));
    expect(r.ok).toBe(false);
    expect(messages(r)).toContain("Choose at least one question type: objective, sub-objective or theory.");
  });

  it("refuses a missing, zero or too large number of questions", () => {
    expect(messages(validateConfig(config([objective({ count: 0 })])))[0]).toContain("Objective questions: choose how many questions you want, from 1 to 60.");
    expect(validateConfig(config([objective({ count: "" })])).ok).toBe(false);
    expect(validateConfig(config([objective({ count: 61 })])).ok).toBe(false);
    expect(validateConfig(config([objective({ count: 2.5 })])).ok).toBe(false);
  });

  it("refuses missing marks, and marks that are not in half marks", () => {
    expect(messages(validateConfig(config([objective({ marksEach: undefined })])))[0]).toContain("enter the marks for each question");
    expect(validateConfig(config([objective({ marksEach: 0 })])).ok).toBe(false);
    expect(validateConfig(config([objective({ marksEach: 0.3 })])).ok).toBe(false);
    expect(validateConfig(config([objective({ marksEach: LIMITS.marksPerQuestion + 1 })])).ok).toBe(false);
  });

  it("refuses a list of custom marks that does not cover every question", () => {
    const r = validateConfig(config([objective({ count: 3, marksMode: "custom", customMarks: [1, 2] })]));
    expect(messages(r)[0]).toContain("give every one of the 3 questions its own marks");
  });

  it("refuses an odd number of options and no formats", () => {
    expect(validateConfig(config([objective({ options: 2 })])).ok).toBe(false);
    expect(validateConfig(config([objective({ options: 7 })])).ok).toBe(false);
    expect(messages(validateConfig(config([subObjective({ formats: [] })])))[0]).toContain("choose at least one format");
    expect(validateConfig(config([subObjective({ formats: ["essay"] })])).ok).toBe(false);
  });

  it("refuses the same question type twice and a type it does not know", () => {
    expect(messages(validateConfig(config([objective(), objective()])))).toContain("Objective questions were chosen twice. Choose each type once.");
    expect(validateConfig(config([{ type: "oral", count: 3 }])).ok).toBe(false);
  });

  it("refuses to let students answer more questions than there are, or choose among unequal questions", () => {
    expect(messages(validateConfig(config([theory({ count: 3, answerCount: 4 })])))[0]).toContain("between 1 and 3");
    const unequal = validateConfig(config([theory({ count: 3, marksMode: "custom", customMarks: [5, 5, 10], answerCount: 2 })]));
    expect(messages(unequal)[0]).toContain("every question must carry the same marks");
  });

  it("refuses parts that do not each have marks", () => {
    const r = validateConfig(config([theory({ structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 0 }] })]));
    expect(r.ok).toBe(false);
    expect(messages(r)[0]).toContain("every part needs marks above 0");
    expect(validateConfig(config([theory({ structure: "parts", partsMode: "same", parts: [] })])).ok).toBe(false);
  });

  it("refuses a paper with too many questions in all", () => {
    const r = validateConfig(config([objective({ count: 60 }), subObjective({ count: 30 })]));
    expect(messages(r)).toContain("One paper holds at most 80 questions. You have chosen 90.");
  });

  it("refuses a total that does not match what the sections add up to, and says both numbers", () => {
    const r = validateConfig(config([objective(), subObjective(), theory()], { targetTotalMarks: 100 }));
    expect(r.ok).toBe(false);
    expect(messages(r)).toContain("Your questions add up to 60 marks, but you set the total to 100 marks. Change one of them so they match.");
    expect(validateConfig(config([objective(), subObjective(), theory()], { targetTotalMarks: 60 })).ok).toBe(true);
  });

  it("refuses a duration or date that is not real", () => {
    expect(validateConfig(config([objective()], { durationMinutes: 2 })).ok).toBe(false);
    expect(validateConfig(config([objective()], { durationMinutes: 90.5 })).ok).toBe(false);
    expect(validateConfig(config([objective()], { date: "2026-13-45" })).ok).toBe(false);
    expect(validateConfig(config([objective()], { durationMinutes: 90, date: "2026-12-20" })).ok).toBe(true);
  });

  it("copes with something that is not a configuration at all", () => {
    for (const junk of [null, undefined, "x", 5, [], { sections: "nope" }]) {
      const r = validateConfig(junk);
      expect(r.ok).toBe(false);
      expect(r.summary.totalMarks).toBe(0);
    }
  });
});

describe("the configuration that comes back", () => {
  it("is in paper order whatever order the types were chosen in", () => {
    const r = validateConfig(config([theory(), objective()]));
    expect(r.spec.map((s: any) => s.type)).toEqual(["objective", "theory"]);
    expect(r.config.sections.map((s: any) => s.type)).toEqual(["objective", "theory"]);
  });

  it("keeps only what is known, and caps and cleans the text", () => {
    const r = validateConfig(
      config([objective({ evil: "<script>" })], {
        examType: `  Mock   Examination ${"x".repeat(100)}`,
        topics: ["Fractions", "Fractions", "  ", `${"t".repeat(300)}`, 7],
        difficulty: "impossible",
        extra: "dropped",
      })
    );
    expect(r.config.examType.length).toBeLessThanOrEqual(60);
    expect(r.config.examType.startsWith("Mock Examination")).toBe(true);
    expect(r.config.topics[0]).toBe("Fractions");
    expect(r.config.topics).toHaveLength(2);
    expect(r.config.topics[1].length).toBe(200);
    expect(r.config.difficulty).toBe("mixed");
    expect(JSON.stringify(r.config)).not.toContain("script");
    expect(JSON.stringify(r.config)).not.toContain("dropped");
  });

  it("can be put back through the checker unchanged, so a stored one can be edited again", () => {
    const first = validateConfig(config([objective(), subObjective(), theory({ structure: "parts", partsMode: "same", parts: [{ marks: 2 }, { marks: 2 }] })], { durationMinutes: 90 }));
    const again = validateConfig(first.config);
    expect(again.ok).toBe(true);
    expect(again.config).toEqual(first.config);
    expect(again.summary).toEqual(first.summary);
  });
});

describe("the topic blueprint", () => {
  const spec = validateConfig(config([objective({ count: 5 }), subObjective({ count: 3 }), theory({ count: 2 })])).spec;

  it("deals the topics out in turn across the whole paper", () => {
    const { assignments, distribution } = buildBlueprint(spec, ["A", "B", "C"]);
    expect(assignments[0]).toEqual(["A", "B", "C", "A", "B"]);
    expect(assignments[1]).toEqual(["C", "A", "B"]);
    expect(assignments[2]).toEqual(["C", "A"]);
    expect(distribution.reduce((n, d) => n + d.total, 0)).toBe(10);
    expect(distribution.find((d) => d.topic === "A")).toEqual({ topic: "A", objective: 2, sub_objective: 1, theory: 1, total: 4 });
  });

  it("leaves no topic out while another is asked twice more", () => {
    const { distribution } = buildBlueprint(spec, ["A", "B", "C", "D"]);
    const totals = distribution.map((d) => d.total);
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(1);
  });

  it("gives every question an empty topic when none was chosen", () => {
    const { assignments, distribution } = buildBlueprint(spec, []);
    expect(assignments.flat().every((t) => t === "")).toBe(true);
    expect(distribution).toEqual([]);
  });
});

describe("sectionMarks", () => {
  it("adds up every question, or only the best ones students are asked to answer", () => {
    expect(sectionMarks([{ marks: 5 }, { marks: 10 }, { marks: 10 }], null)).toBe(25);
    expect(sectionMarks([{ marks: 5 }, { marks: 10 }, { marks: 10 }], 2)).toBe(20);
    expect(sectionMarks([{ marks: 5 }], 3)).toBe(5);
  });
});
