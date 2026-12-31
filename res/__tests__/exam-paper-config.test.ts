// The parts of the exam paper that came with the teacher-set configuration: the topics a scheme names, the new
// question types and parts in the paper cleaner, and their print.
export {};

const { extractSchemeTopics } = require("../util/schemeOutline");
const { normalizePaper } = require("../util/examPaper");
const { validateConfig } = require("../util/examConfig");
const { buildExamPaperPdf } = require("../util/examPaperPdf");
const { buildExamPaperDocx } = require("../util/examPaperDocx");

describe("the topics a scheme of work names", () => {
  it("reads 'Week N: topic' lines in the usual spellings", () => {
    const text = ["WEEK 1: Fractions", "Week 2 - Decimals and rounding", "Wk 3. Percentages", "week 4 Ratio and proportion"].join("\n");

    expect(extractSchemeTopics(text)).toEqual([
      { week: 1, topic: "Fractions" },
      { week: 2, topic: "Decimals and rounding" },
      { week: 3, topic: "Percentages" },
      { week: 4, topic: "Ratio and proportion" },
    ]);
  });

  it("reads table rows that start with the week number, and keeps the first cell", () => {
    const text = ["| Week | Topic | Activities |", "| 1 | Photosynthesis | Draw a leaf |", "| 2 | Respiration | Breathing rate |"].join("\n");

    expect(extractSchemeTopics(text)).toEqual([
      { week: 1, topic: "Photosynthesis" },
      { week: 2, topic: "Respiration" },
    ]);
  });

  it("leaves out revision, examination and break weeks, and a topic already listed", () => {
    const text = ["Week 1: Fractions", "Week 2: Fractions", "Week 11: Revision", "Week 12: Examination", "Week 13: Mid-term break"].join("\n");

    expect(extractSchemeTopics(text)).toEqual([{ week: 1, topic: "Fractions" }]);
  });

  it("cuts a long description at a clean place and ignores text that is not a list of weeks", () => {
    const long = `Week 1: ${"Adding and subtracting fractions with different denominators, ".repeat(5)}`;
    const [first] = extractSchemeTopics(long);

    expect(first.topic.length).toBeLessThanOrEqual(120);
    expect(extractSchemeTopics("This scheme is one paragraph with no weeks in it at all.")).toEqual([]);
    expect(extractSchemeTopics("")).toEqual([]);
    expect(extractSchemeTopics(null as any)).toEqual([]);
  });
});

describe("the paper cleaner, with the new question types", () => {
  const ctx = { imagePrefix: "exam-papers/5/4/" };
  const clean = (raw: any) => normalizePaper(raw, ctx).paper;

  it("keeps a sub-objective section, its answers, alternatives and format", () => {
    const paper = clean({
      sections: [{ type: "sub_objective", questions: [{ text: "The top number is the ______.", marks: 2, answer: "numerator", alternatives: ["Numerator", "top number", " "], format: "fill_gap", evil: 1 }] }],
    });

    expect(paper.sections[0].type).toBe("sub_objective");
    expect(paper.sections[0].title).toBe("Section A: Sub-objective");
    expect(paper.sections[0].questions[0]).toEqual(expect.objectContaining({ answer: "numerator", alternatives: ["Numerator", "top number"], format: "fill_gap", marks: 2 }));
    expect(paper.sections[0].questions[0].evil).toBeUndefined();
  });

  it("makes a question with parts worth the sum of its parts, whatever total it was sent with", () => {
    const paper = clean({
      sections: [{
        type: "theory",
        questions: [{ text: "Study the table.", marks: 99, parts: [{ text: "Read it", marks: 2, answer: "x" }, { text: "Explain it", marks: 3.5, answer: "y" }, { text: "", marks: 4 }] }],
      }],
    });

    const q = paper.sections[0].questions[0];
    expect(q.parts.map((p: any) => [p.label, p.marks])).toEqual([["a", 2], ["b", 3.5]]);
    expect(q.marks).toBe(5.5);
    expect(paper.totalMarks).toBe(5.5);
  });

  it("counts only the best questions a student is asked to answer", () => {
    const questions = [10, 10, 10, 5, 5].map((marks, i) => ({ text: `Question ${i}?`, marks, answer: "a" }));
    const paper = clean({ sections: [{ type: "theory", answerCount: 3, questions }] });

    expect(paper.sections[0].answerCount).toBe(3);
    expect(paper.totalMarks).toBe(30);
  });

  it("ignores an 'answer any' that is not a real choice", () => {
    const questions = [1, 2, 3].map((n) => ({ text: `Question ${n}?`, marks: 4, answer: "a" }));

    for (const answerCount of [0, 3, 4, -1, 1.5, "x"]) {
      const paper = clean({ sections: [{ type: "theory", answerCount, questions }] });
      expect(paper.sections[0].answerCount).toBeUndefined();
      expect(paper.totalMarks).toBe(12);
    }
  });

  it("keeps marking points and the 'check' flag, and drops anything else", () => {
    const paper = clean({
      sections: [{ type: "theory", questions: [{ text: "Explain.", marks: 4, answer: "a", needsSchemeReview: true, topic: "Fractions", markingPoints: [{ point: "Method", marks: 3 }, { point: "Answer", marks: 1 }, { point: "", marks: 5 }] }] }],
    });

    expect(paper.sections[0].questions[0]).toEqual(expect.objectContaining({ needsSchemeReview: true, topic: "Fractions", markingPoints: [{ point: "Method", marks: 3 }, { point: "Answer", marks: 1 }] }));
    expect(clean({ sections: [{ type: "theory", questions: [{ text: "Explain.", needsSchemeReview: "yes" }] }] }).sections[0].questions[0].needsSchemeReview).toBeUndefined();
  });

  it("keeps the configuration the paper was set up from, checked again, and the topic spread", () => {
    const config = validateConfig({ topics: ["A"], sections: [{ type: "objective", count: 2, marksMode: "equal", marksEach: 1 }] }).config;
    const paper = clean({
      config,
      blueprint: [{ topic: "A", objective: 2, sub_objective: 0, theory: 0, total: 2 }, { topic: "", total: 1 }, { topic: "B", total: -4, objective: "x" }],
      sections: [{ type: "objective", questions: [{ text: "Q?", options: ["a", "b"], answer: "A" }] }],
    });

    expect(paper.config.sections[0].count).toBe(2);
    expect(paper.blueprint).toEqual([
      { topic: "A", objective: 2, sub_objective: 0, theory: 0, total: 2 },
      { topic: "B", objective: 0, sub_objective: 0, theory: 0, total: 0 },
    ]);
  });

  it("drops a configuration that does not pass the checker, and keeps the old one when an edit does not send one", () => {
    expect(clean({ config: { sections: [{ type: "objective", count: -3 }] }, sections: [] }).config).toBeUndefined();

    const config = validateConfig({ topics: ["A"], sections: [{ type: "objective", count: 2, marksMode: "equal", marksEach: 1 }] }).config;
    const previous = clean({ config, sections: [{ type: "objective", questions: [{ text: "Q?", options: ["a", "b"], answer: "A" }] }] });
    const edited = normalizePaper({ sections: previous.sections }, { ...ctx, previous }).paper;

    expect(edited.config).toEqual(previous.config);
  });

  it("still treats a paper from before as it always was", () => {
    const paper = clean({ sections: [{ type: "objective", questions: [{ text: "Q?", options: ["a", "b", "c", "d"], answer: "C", marks: 2 }] }, { type: "theory", questions: [{ text: "Explain.", marks: 5, answer: "guide" }] }] });

    expect(paper.totalMarks).toBe(7);
    expect(paper.config).toBeUndefined();
    expect(paper.blueprint).toBeUndefined();
    expect(paper.sections[0].questions[0].answer).toBe("C");
  });
});

describe("printing a paper with the new question types", () => {
  const paper = normalizePaper(
    {
      title: "Mathematics First Term",
      sections: [
        { type: "objective", questions: [{ text: "What is 1/2 + 1/2?", options: ["1", "2", "3", "4"], answer: "A", marks: 1 }] },
        {
          type: "sub_objective",
          questions: [
            { text: "The top number is the ______.", marks: 2, answer: "numerator", alternatives: ["top number"], format: "fill_gap" },
            { text: "A half is bigger than a third.", marks: 1, answer: "True", format: "true_false" },
          ],
        },
        {
          type: "theory",
          answerCount: 1,
          instructions: "Answer any 1 question.",
          questions: [
            { text: "Study the fractions.", parts: [{ text: "Add them.", marks: 2, answer: "5/6" }, { text: "Explain your working.", marks: 3, answer: "Common denominator" }] },
            { text: "Explain a fraction.", marks: 5, answer: "A part of a whole." },
          ],
        },
      ],
    },
    { imagePrefix: "exam-papers/5/4/" }
  ).paper;
  const print = { school: { name: "Qalox College", logo: null }, className: "JSS 1", subjectName: "Mathematics", termName: "First Term", images: new Map() };

  it("makes a student's PDF and a teacher's PDF, and Word files too", async () => {
    for (const answers of [false, true]) {
      const pdf = await buildExamPaperPdf(paper, { ...print, answers });
      const docx = await buildExamPaperDocx(paper, { ...print, answers });
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      expect(docx.subarray(0, 2).toString()).toBe("PK");
      expect(pdf.length).toBeGreaterThan(1500);
      expect(docx.length).toBeGreaterThan(1500);
    }
  });

  it("works out the total from the questions students answer", () => {
    // 1 + (2 + 1) + the best one theory question (5).
    expect(paper.totalMarks).toBe(9);
  });

  it("prints the compact layout with the new types too", async () => {
    const compact = { ...paper, layout: { ...paper.layout, compact: true } };

    expect((await buildExamPaperPdf(compact, print)).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await buildExamPaperDocx(compact, print)).subarray(0, 2).toString()).toBe("PK");
  });
});
