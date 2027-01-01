// The checks a lesson note must pass before it is saved. Each one exists because the AI, told what a
// good note holds, still sometimes returns one that does not. A blocking issue stops the note; an advisory
// one is shown to the teacher. These tests break a good note in exactly one way at a time.
const Structure = require("../util/lessonNoteStructure");
const Validator = require("../util/lessonNoteValidator");
const { goodScienceReply, goodCalculationReply, SCIENCE_INFO, MATHS_INFO, BIOLOGY_SCHEME, MATHS_SCHEME } = require("./helpers/lessonNoteFixtures");

// A module, so its names stay its own.
export {};

const science = (overrides = {}) => Structure.normalizeStructuredNote(goodScienceReply(overrides), { info: SCIENCE_INFO });
const maths = (overrides = {}) => Structure.normalizeStructuredNote(goodCalculationReply(overrides), { info: MATHS_INFO });

const scienceContext = { schemeText: BIOLOGY_SCHEME, weekNumber: 5, topic: "Photosynthesis", subTopic: "" };
const mathsContext = { schemeText: MATHS_SCHEME, weekNumber: 3, topic: "Fractions", subTopic: "" };

const codes = (issues: Array<{ code: string }>) => issues.map((i) => i.code);
const issueFor = (issues: Array<{ code: string; message: string; blocking: boolean }>, code: string) =>
  issues.find((i) => i.code === code);

describe("validateNote: a good note", () => {
  it("passes every check", () => {
    expect(Validator.validateNote(science(), scienceContext)).toEqual([]);
    expect(Validator.validateNote(maths(), mathsContext)).toEqual([]);
  });
});

describe("validateNote: what a note must hold", () => {
  it("blocks a note with fewer than two objectives, and only advises on two", () => {
    const one = Validator.validateNote(science({ objectives: ["Define it."] }), scienceContext);
    expect(issueFor(one, "objectives_few")).toMatchObject({ blocking: true });

    const two = Validator.validateNote(science({ objectives: ["Define it.", "List it."] }), scienceContext);
    expect(issueFor(two, "objectives_few")).toMatchObject({ blocking: false });
  });

  it("flags an objective that cannot be measured, but not one that also has an action verb", () => {
    const vague = Validator.validateNote(
      science({ objectives: ["Understand photosynthesis.", "Know the raw materials.", "Define chlorophyll."] }),
      scienceContext
    );
    expect(issueFor(vague, "objectives_vague")?.message).toContain("Understand photosynthesis.");
    expect(issueFor(vague, "objectives_vague")?.message).not.toContain("Define chlorophyll.");

    const mixed = Validator.validateNote(
      science({ objectives: ["Understand and explain photosynthesis.", "Define it.", "List it."] }),
      scienceContext
    );
    expect(codes(mixed)).not.toContain("objectives_vague");
  });

  it("reads an action verb as a whole word, so 'formula' is not 'form' and 'user' is not 'use'", () => {
    const issues = Validator.validateNote(
      science({ objectives: ["Know the formula for area.", "Understand how a user reads a chart.", "Know how to add fractions."] }),
      scienceContext
    );
    const message = issueFor(issues, "objectives_vague")?.message;
    expect(message).toContain("Know the formula for area.");
    expect(message).toContain("Understand how a user reads a chart.");
    expect(message).not.toContain("Know how to add fractions.");
  });

  it("asks for materials, previous knowledge, an introduction, a conclusion and an assignment", () => {
    const issues = Validator.validateNote(
      science({ materials: [], previousKnowledge: "", introduction: "Short.", conclusion: "", assignment: [] }),
      scienceContext
    );
    const expected = ["materials_missing", "previous_knowledge_missing", "introduction_thin", "conclusion_missing", "assignment_missing"];
    expect(codes(issues)).toEqual(expect.arrayContaining(expected));
    // Missing minor sections are for the teacher to look at; they never stop the note.
    for (const code of expected) expect(issueFor(issues, code)).toMatchObject({ blocking: false });
  });

  it("blocks a note with too few steps, and one too thin to teach from", () => {
    const steps = goodScienceReply().presentation;

    const oneStep = Validator.validateNote(science({ presentation: [steps[0]] }), scienceContext);
    expect(issueFor(oneStep, "presentation_few")).toMatchObject({ blocking: true });

    const thin = steps.map((s: any) => ({ ...s, explanation: "Plants make food in leaves using light and water.", keyPoints: [] }));
    const thinIssues = Validator.validateNote(science({ presentation: thin }), scienceContext);
    expect(issueFor(thinIssues, "content_thin")).toMatchObject({ blocking: true });
  });

  it("points at the steps that have no heading or no explanation, or lack an activity", () => {
    const steps = goodScienceReply().presentation;
    steps[1] = { ...steps[1], heading: "" };
    steps[2] = { ...steps[2], teacherActivity: "" };
    const issues = Validator.validateNote(science({ presentation: steps }), scienceContext);
    expect(issueFor(issues, "step_incomplete")?.message).toContain("Step 2 has");
    expect(issueFor(issues, "activities_missing")?.message).toContain("Step 3 lacks");
  });

  it("blocks a note with no evaluation, and asks for answers to the questions it has", () => {
    const none = Validator.validateNote(science({ evaluation: [] }), scienceContext);
    expect(issueFor(none, "evaluation_missing")).toMatchObject({ blocking: true });

    const some = Validator.validateNote(
      science({ evaluation: [{ question: "Define it.", answer: "", marks: 1 }, { question: "List it.", answer: "A, B", marks: 1 }] }),
      scienceContext
    );
    expect(issueFor(some, "evaluation_few")).toMatchObject({ blocking: false });
    expect(issueFor(some, "evaluation_no_answer")).toBeDefined();
  });
});

describe("validateNote: calculation subjects", () => {
  it("blocks a calculation lesson with no worked example", () => {
    const steps = goodCalculationReply().presentation.map((s: any) => ({ ...s, examples: [] }));
    const issues = Validator.validateNote(maths({ presentation: steps }), mathsContext);
    expect(issueFor(issues, "examples_missing")).toMatchObject({ blocking: true });
  });

  it("advises when there is only one worked example", () => {
    const steps = goodCalculationReply().presentation;
    steps[1] = { ...steps[1], examples: [steps[1].examples[0]] };
    const issues = Validator.validateNote(maths({ presentation: steps }), mathsContext);
    expect(issueFor(issues, "examples_missing")).toMatchObject({ blocking: false });
  });

  it("wants each example to have a problem, working of at least two steps and an answer", () => {
    const steps = goodCalculationReply().presentation;
    steps[1] = { ...steps[1], examples: [{ problem: "Add 1/2 + 1/3.", steps: ["Add them."], answer: "5/6" }, steps[1].examples[1]] };
    expect(codes(Validator.validateNote(maths({ presentation: steps }), mathsContext))).toContain("example_incomplete");
  });

  it("does not ask a science or language lesson for worked examples", () => {
    expect(codes(Validator.validateNote(science(), scienceContext))).not.toContain("examples_missing");
  });

  it("lets the caller override the type the AI reported", () => {
    const steps = goodScienceReply().presentation;
    const issues = Validator.validateNote(science(), { ...scienceContext, subjectType: "calculation" });
    expect(steps.every((s: any) => s.examples.length === 0)).toBe(true);
    expect(issueFor(issues, "examples_missing")).toMatchObject({ blocking: true });
  });
});

describe("validateNote: placeholders", () => {
  it.each([
    ["lorem ipsum dolor", "Lorem ipsum dolor sit amet."],
    ["TBD", "The set induction is TBD."],
    ["to be added", "Details to be added later."],
    ["[insert topic]", "Today we study [insert topic] in detail."],
    ["insert ... here", "Insert the story here."],
    ["a run of dots", "Students will ...... in groups."],
  ])("finds %s", (_label, text) => {
    const issues = Validator.validateNote(science({ introduction: `${text} The teacher greets the class warmly and starts.` }), scienceContext);
    expect(issueFor(issues, "placeholder")).toMatchObject({ blocking: true });
  });

  it.each([
    ["a bracketed marker", "[To be completed] Then the teacher greets the class warmly and starts."],
    ["a marker standing as a sentence", "To be added. The teacher greets the class warmly and starts the lesson."],
    ["an instruction left in brackets", "[Insert a short story about farming here] The teacher greets the class."],
  ])("finds %s", (_label, text) => {
    const issues = Validator.validateNote(science({ introduction: text }), scienceContext);
    expect(issueFor(issues, "placeholder")).toMatchObject({ blocking: true });
  });

  it("finds a field that is nothing but dots", () => {
    const issues = Validator.validateNote(science({ conclusion: "......" }), scienceContext);
    expect(issueFor(issues, "placeholder")).toMatchObject({ blocking: false });
  });

  it("says what was found and where, so a repair knows what to change", () => {
    const issues = Validator.validateNote(
      science({ introduction: `The class sings a song first. Details to be added later. Then the teacher starts the lesson properly.` }),
      scienceContext
    );
    const message = issueFor(issues, "placeholder")?.message;
    expect(message).toContain("(introduction)");
    expect(message).toContain("Details to be added later");
  });

  it("is only advisory when the placeholder is in a minor section", () => {
    const issues = Validator.validateNote(science({ materials: ["Chart", "TBD"] }), scienceContext);
    expect(issueFor(issues, "placeholder")).toMatchObject({ blocking: false });
  });

  it("does not mistake ordinary writing for a placeholder", () => {
    expect(Validator.findPlaceholders(science())).toEqual([]);
  });

  // Each of these is a real lesson that an earlier, cruder check refused, and the repair could not fix.
  describe("leaves teaching alone that only looks unfinished", () => {
    const stepWith = (fields: object) => ({
      heading: "A step (10 min)", explanation: "", keyPoints: [], examples: [], teacherActivity: "", studentActivity: "", ...fields,
    });
    const found = (overrides: object) =>
      Validator.findPlaceholders({
        objectives: [], materials: [], assignment: [], presentation: [], evaluation: [],
        introduction: "", previousKnowledge: "", conclusion: "", ...overrides,
      });

    it("Roman numerals", () => {
      expect(found({ presentation: [stepWith({ keyPoints: ["X = 10, XX = 20, XXX = 30"] })] })).toEqual([]);
      expect(found({ evaluation: [{ question: "Write 30 in Roman numerals.", answer: "XXX", marks: 1 }] })).toEqual([]);
    });

    it("a blank to fill in, in a question or an exercise", () => {
      expect(found({ evaluation: [{ question: "She ...... to school every day.", answer: "goes", marks: 1 }] })).toEqual([]);
      expect(found({ assignment: ["Fill in the blanks: The sun ...... in the east."] })).toEqual([]);
      expect(found({ presentation: [stepWith({ keyPoints: ["2, 4, 6, 8, ...."] })] })).toEqual([]);
    });

    it("a task that happens to say what is to be written, added or completed", () => {
      expect(found({ presentation: [stepWith({ studentActivity: "Copy the sentences to be written on the board." })] })).toEqual([]);
      expect(found({ introduction: "Find the sum of the numbers to be added: 3, 4 and 5, and say it aloud together." })).toEqual([]);
      expect(found({ presentation: [stepWith({ explanation: "To be completed successfully, the experiment needs clean water." })] })).toEqual([]);
    });

    it("a template the students are asked to use", () => {
      expect(found({ presentation: [stepWith({ explanation: "My name is [Name]. I am [age] years old." })] })).toEqual([]);
    });
  });
});

describe("validateNote: does it belong to the week asked for", () => {
  it("wants the line of the scheme the note was written from, and finds it", () => {
    const missing = Validator.validateNote(science({ schemeMatch: { week: "Week 5", quote: "", topic: "Photosynthesis", subTopic: "" } }), scienceContext);
    expect(codes(missing)).toContain("quote_missing");

    const invented = Validator.validateNote(
      science({ schemeMatch: { week: "Week 5", quote: "Week 5: The history of the Roman empire", topic: "Photosynthesis", subTopic: "" } }),
      scienceContext
    );
    expect(codes(invented)).toContain("quote_not_found");
  });

  it("blocks a note written from the wrong week when the topic does not explain it", () => {
    const wrong = Validator.validateNote(
      science({
        schemeMatch: { week: "Week 4", quote: "Week 4: Cell division - mitosis and meiosis", topic: "Cell division", subTopic: "" },
      }),
      { ...scienceContext, topic: "" }
    );
    expect(issueFor(wrong, "week_mismatch")).toMatchObject({ blocking: true });
  });

  it("only warns when the teacher's own topic really is listed under another week", () => {
    const elsewhere = Validator.validateNote(
      science({
        schemeMatch: { week: "Week 4", quote: "Week 4: Cell division - mitosis and meiosis", topic: "Cell division", subTopic: "" },
      }),
      { ...scienceContext, topic: "Cell division" }
    );
    expect(issueFor(elsewhere, "week_mismatch")).toMatchObject({ blocking: false });
    expect(issueFor(elsewhere, "week_mismatch")?.message).toContain('"Week 4"');
  });

  it("accepts a range that holds the week", () => {
    const issues = Validator.validateNote(
      science({ schemeMatch: { week: "Weeks 4-6", quote: "Week 5: Photosynthesis - how green plants make food", topic: "Photosynthesis", subTopic: "" } }),
      scienceContext
    );
    expect(codes(issues)).not.toContain("week_mismatch");
  });

  it("asks for the week label when it is missing", () => {
    const issues = Validator.validateNote(
      science({ schemeMatch: { week: "", quote: "Week 5: Photosynthesis - how green plants make food", topic: "Photosynthesis", subTopic: "" } }),
      scienceContext
    );
    expect(codes(issues)).toContain("week_missing");
  });

  it("proves nothing about the week when the scheme does not label its rows by week", () => {
    const scheme = "Photosynthesis - how green plants make food\nRespiration - aerobic and anaerobic";
    const issues = Validator.validateNote(
      science({ schemeMatch: { week: "Week 9", quote: "Photosynthesis - how green plants make food", topic: "Photosynthesis", subTopic: "" } }),
      { ...scienceContext, schemeText: scheme }
    );
    expect(codes(issues)).not.toContain("week_mismatch");
  });

  it("warns when the topic the teacher gave is not what the scheme lists", () => {
    const issues = Validator.validateNote(science(), { ...scienceContext, topic: "Volcanoes and earthquakes" });
    expect(issueFor(issues, "topic_mismatch")).toMatchObject({ blocking: false });
  });

  it("warns when the lesson never mentions its topic, even though it quotes the right line of the scheme", () => {
    // The quote and the week are right; the teaching is about photosynthesis, not about letters.
    const issues = Validator.validateNote(science(), { ...scienceContext, topic: "Formal letter writing" });
    expect(issueFor(issues, "off_topic")).toMatchObject({ blocking: false });
    expect(issueFor(issues, "off_topic")?.message).toContain("Formal letter writing");
  });

  it("holds the lesson to the scheme's topic when the teacher left the topic blank", () => {
    const wrongTopic = maths({
      schemeMatch: { week: "Week 3", quote: "Week 3: Fractions - adding and subtracting unlike fractions", topic: "Volcanoes", subTopic: "" },
    });
    const issues = Validator.validateNote(wrongTopic, { ...mathsContext, topic: "" });
    expect(issueFor(issues, "off_topic")).toMatchObject({ blocking: false });
  });

  it("needs only one of the topic's words, and never accuses when the topic has no meaningful word", () => {
    const oneWord = Validator.validateNote(science(), { ...scienceContext, topic: "Photosynthesis in green plants and fungi" });
    expect(codes(oneWord)).not.toContain("off_topic");

    const nothingToCompare = Validator.validateNote(science(), { ...scienceContext, topic: "Week 5" });
    expect(codes(nothingToCompare)).not.toContain("off_topic");
  });

  it("makes no scheme check at all when no scheme text is given", () => {
    const bare = science({ schemeMatch: { week: "", quote: "", topic: "", subTopic: "" } });
    expect(Validator.validateNote(bare, {})).toEqual([]);
  });
});

describe("quoteFoundInScheme", () => {
  const scheme = "WEEK 5:  Photosynthesis  -  how green plants make food (Chlorophyll, light)";

  it("ignores case, spacing and punctuation, because the scheme came from a PDF or a photograph", () => {
    expect(Validator.quoteFoundInScheme("week 5: photosynthesis - how green plants make food", scheme)).toBe(true);
  });

  it("allows a word to differ in a long quote, because a photographed scheme is rarely read perfectly", () => {
    const longScheme = "Week 5 Photosynthesis how green plants make their own food using carbon dioxide water and light";
    const misread = "Week 5 Photosynthesis how green plants produce their own food using carbon dioxide water and light";
    expect(Validator.quoteFoundInScheme(misread, longScheme)).toBe(true);
  });

  it("rejects a line that is not there, and a quote too short to mean anything", () => {
    expect(Validator.quoteFoundInScheme("Week 5: The causes of the civil war", scheme)).toBe(false);
    expect(Validator.quoteFoundInScheme("Wk", scheme)).toBe(false);
    expect(Validator.quoteFoundInScheme("", scheme)).toBe(false);
    expect(Validator.quoteFoundInScheme("Week 5: Photosynthesis", "")).toBe(false);
  });

  it("ignores accents", () => {
    expect(Validator.quoteFoundInScheme("Week 5: Photosynthèse", "Week 5: Photosynthese")).toBe(true);
  });
});

describe("weekMatches", () => {
  it("reads the number out of a label, or a range that holds it", () => {
    expect(Validator.weekMatches("Week 5", 5)).toBe(true);
    expect(Validator.weekMatches("Wk. 5", 5)).toBe(true);
    expect(Validator.weekMatches("Weeks 4-6", 5)).toBe(true);
    expect(Validator.weekMatches("Weeks 4-6", 7)).toBe(false);
    expect(Validator.weekMatches("Week 4", 5)).toBe(false);
    expect(Validator.weekMatches("", 5)).toBe(false);
    expect(Validator.weekMatches("Revision week", 5)).toBe(false);
  });

  it("does not read the term, or anything in brackets, as the week", () => {
    expect(Validator.weekMatches("Week 5 (Term 1)", 1)).toBe(false);
    expect(Validator.weekMatches("Week 5 (Term 1)", 5)).toBe(true);
    expect(Validator.weekMatches("Week 5, First Term 2026", 1)).toBe(false);
  });

  it("reads a range even when other weeks are listed with it", () => {
    expect(Validator.weekMatches("Weeks 4-6, 8", 5)).toBe(true);
    expect(Validator.weekMatches("Weeks 4-6, 8", 8)).toBe(true);
    expect(Validator.weekMatches("Weeks 4-6, 8", 7)).toBe(false);
    expect(Validator.weekMatches("Weeks 4 to 6", 5)).toBe(true);
    expect(Validator.weekMatches("4th-6th week", 5)).toBe(true);
  });

  it("does not turn two separate weeks into a range", () => {
    expect(Validator.weekMatches("Weeks 4 & 6", 5)).toBe(false);
    expect(Validator.weekMatches("Week 4 & 5", 5)).toBe(true);
  });
});

describe("sharesSignificantWord", () => {
  it("counts fraction and fractions as the same word", () => {
    expect(Validator.sharesSignificantWord("Fractions", "Adding a fraction")).toBe(true);
  });

  it("ignores filler words such as types, introduction and week", () => {
    expect(Validator.sharesSignificantWord("Introduction to types of cells", "Introduction to types of fractions")).toBe(false);
  });

  it("does not accuse when there is nothing meaningful to compare", () => {
    expect(Validator.sharesSignificantWord("Week 5", "Anything at all")).toBe(true);
  });
});

describe("extractNumbers and answersAgree", () => {
  it("reads fractions, mixed numbers, decimals, thousands separators and minus signs", () => {
    expect(Validator.extractNumbers("3/4")).toEqual([0.75]);
    expect(Validator.extractNumbers("1 1/2")).toEqual([1.5]);
    expect(Validator.extractNumbers("-2 1/4")).toEqual([-2.25]);
    expect(Validator.extractNumbers("1,250 naira")).toEqual([1250]);
    expect(Validator.extractNumbers("x = \u22123.5")).toEqual([-3.5]);
    expect(Validator.extractNumbers("no numbers here")).toEqual([]);
  });

  it("reads a mixed number whose fraction is in brackets, as the AI sometimes writes it", () => {
    expect(Validator.extractNumbers("5 (3/4)")).toEqual([5.75]);
    expect(Validator.extractNumbers("Result: 3 (1/4) metres")).toEqual([3.25]);
    expect(Validator.extractNumbers("-2 ( 1 / 2 )")).toEqual([-2.5]);
    // A bracket holding anything but a fraction is not part of the number.
    expect(Validator.extractNumbers("5 (cm)")).toEqual([5]);
  });

  it("does not call two spellings of the same mixed number a disagreement", () => {
    expect(Validator.answersAgree("3 (3/4)", "3 3/4")).toBe(true);
    expect(Validator.answersAgree("5 (3/4)", "23/4")).toBe(true);
    expect(Validator.answersAgree("3 (3/4)", "3 1/4")).toBe(false);
  });

  it("says two answers agree when they name the same number in different forms", () => {
    expect(Validator.answersAgree("1 5/12", "17/12")).toBe(true);
    expect(Validator.answersAgree("0.75", "3/4")).toBe(true);
    expect(Validator.answersAgree("x = 4 cm", "4")).toBe(true);
    expect(Validator.answersAgree("1,000", "1000")).toBe(true);
  });

  it("calls only a clear numeric disagreement a disagreement", () => {
    expect(Validator.answersAgree("5/6", "7/12")).toBe(false);
    expect(Validator.answersAgree("12", "21")).toBe(false);
  });

  it("does not raise an alarm over wording or over text with no numbers", () => {
    expect(Validator.answersAgree("The stomata", "stomata")).toBeNull();
    expect(Validator.answersAgree("Stomata", "stomata")).toBe(true);
    expect(Validator.answersAgree("", "5")).toBeNull();
  });

  it("tolerates a small rounding difference", () => {
    expect(Validator.answersAgree("3.1416", "3.1415")).toBe(true);
    expect(Validator.answersAgree("3.14", "3.5")).toBe(false);
  });

  describe("compares what an answer comes to, not the numbers it works through", () => {
    it("catches a wrong result that shares a number with the working", () => {
      expect(Validator.answersAgree("8 \u00d7 5 = 45 cm\u00b2", "Area = 8 \u00d7 5 = 40 cm\u00b2")).toBe(false);
      expect(Validator.answersAgree("2x = 8, x = 5", "x = 2")).toBe(false);
      expect(Validator.answersAgree("(a) 12 (b) 15", "(a) 12 (b) 17")).toBe(false);
      expect(Validator.answersAgree("x = 5, y = 2", "x = 4, y = 2")).toBe(false);
      expect(Validator.answersAgree("3 : 2", "3 : 4")).toBe(false);
    });

    it("still agrees when the working is shown on one side only", () => {
      expect(Validator.answersAgree("8 \u00d7 5 = 40 cm\u00b2", "40 cm\u00b2")).toBe(true);
      expect(Validator.answersAgree("2/3 + 1/4 = 8/12 + 3/12 = 11/12", "11/12")).toBe(true);
      expect(Validator.answersAgree("x = 5 (because 2x = 10)", "5")).toBe(true);
      expect(Validator.answersAgree("x = 5 (to 1 d.p.)", "5")).toBe(true);
    });

    it("matches several answers in any order", () => {
      expect(Validator.answersAgree("x = 3 or x = -2", "x = -2 and x = 3")).toBe(true);
      expect(Validator.answersAgree("(a) 12 (b) 15", "(b) 15 (a) 12")).toBe(true);
      expect(Validator.answersAgree("x = 3 or x = -2", "x = 3 or x = 2")).toBe(false);
    });

    it("treats a percentage and its decimal or fraction as the same answer", () => {
      expect(Validator.answersAgree("25%", "0.25")).toBe(true);
      expect(Validator.answersAgree("50%", "1/2")).toBe(true);
      expect(Validator.answersAgree("25%", "0.5")).toBe(false);
      // Only when one side says percent: 25 and 0.25 are different answers otherwise.
      expect(Validator.answersAgree("25", "0.25")).toBe(false);
    });

    it("reads powers of ten, and does not take the power of a unit for an answer", () => {
      expect(Validator.answersAgree("3 \u00d7 10\u2078 m/s", "300,000,000")).toBe(true);
      expect(Validator.answersAgree("3 x 10^8", "300000000")).toBe(true);
      expect(Validator.answersAgree("4.5 \u00d7 10\u207b\u00b3", "0.0045")).toBe(true);
      expect(Validator.extractNumbers("40 cm^2")).toEqual([40]);
      expect(Validator.extractNumbers("9.8 m/s^2")).toEqual([9.8]);
    });

    it("reads two fractions side by side as two fractions", () => {
      expect(Validator.extractNumbers("1/2 3/4")).toEqual([0.5, 0.75]);
      expect(Validator.extractNumbers("1 1/2 and 3/4")).toEqual([1.5, 0.75]);
    });

    it("reads a thousands separator written as a narrow space", () => {
      expect(Validator.extractNumbers("1\u202f500 naira")).toEqual([1500]);
    });
  });
});

describe("filterReferences", () => {
  const scheme = "Textbook: New School Chemistry for Senior Secondary Schools, Osei Yaw Ababio. Week 1: Matter";

  it("keeps a reference the scheme itself names", () => {
    const out = Validator.filterReferences(["New School Chemistry by Osei Yaw Ababio"], scheme);
    expect(out).toEqual({ kept: ["New School Chemistry by Osei Yaw Ababio"], removed: [] });
  });

  it("removes a book the scheme never mentions, however real it sounds", () => {
    const out = Validator.filterReferences(["Essential Biology for Senior Secondary Schools by A. Writer"], scheme);
    expect(out.kept).toEqual([]);
    expect(out.removed).toHaveLength(1);
  });

  it("removes everything when the scheme names no book, and copes with no references", () => {
    expect(Validator.filterReferences(["Some Book"], "Week 1: Matter").kept).toEqual([]);
    expect(Validator.filterReferences(undefined, scheme)).toEqual({ kept: [], removed: [] });
  });
});

describe("blockingIssues and describeIssues", () => {
  const issues = [
    { code: "a", message: "First thing.", blocking: true },
    { code: "b", message: "Second thing.", blocking: false },
  ];

  it("separates the issues that stop a note", () => {
    expect(Validator.blockingIssues(issues)).toEqual([issues[0]]);
  });

  it("numbers the issues for asking the AI to repair its note", () => {
    expect(Validator.describeIssues(issues)).toBe("1. First thing.\n2. Second thing.");
  });

  it("words what is left over for the teacher, who has never seen the note's field names", () => {
    const note = science({ schemeMatch: { week: "", topic: "", subTopic: "", quote: "" } });
    const found = Validator.validateNote(note, scienceContext);

    for (const code of ["quote_missing", "week_missing"]) {
      // The AI is told which field to fill; the teacher is told what it means for them.
      expect(issueFor(found, code)?.message).toContain("schemeMatch.");
    }
    const shown = Validator.teacherMessages(found).join(" ");
    expect(shown).not.toContain("schemeMatch");
    expect(shown).toContain("did not say which line of your scheme of work");
    expect(shown).toContain("did not say which week");
  });

  it("falls back to the ordinary message when an issue has no wording of its own for the teacher", () => {
    expect(Validator.teacherMessages(issues)).toEqual(["First thing.", "Second thing."]);
  });
});

// ---- the teacher's own textbook, and diagrams -----------------------------------------------

describe("filterReferences: the teacher's own words", () => {
  it("keeps a book the teacher named even though the scheme never does", () => {
    const sources = `${BIOLOGY_SCHEME}\nEssential Biology`;
    expect(Validator.filterReferences(["Essential Biology"], sources)).toEqual({ kept: ["Essential Biology"], removed: [] });
  });

  it("still removes a book nobody named", () => {
    const sources = `${BIOLOGY_SCHEME}\nEssential Biology`;
    expect(Validator.filterReferences(["Modern Biology Explained"], sources).removed).toEqual(["Modern Biology Explained"]);
  });
});

describe("listsReference and withTeacherBook", () => {
  it("knows a book however it is worded", () => {
    expect(Validator.listsReference(["Essential Biology, 3rd edition"], "Essential Biology")).toBe(true);
    expect(Validator.listsReference(["Essential Biology"], "essential  BIOLOGY for SS2")).toBe(true);
    expect(Validator.listsReference(["New School Biology"], "Essential Biology")).toBe(false);
    expect(Validator.listsReference([], "")).toBe(true);
  });

  it("puts the teacher's book first when the AI left it out, and leaves the list alone when it is there or none was chosen", () => {
    expect(Validator.withTeacherBook(["New School Biology"], "Essential Biology")).toEqual(["Essential Biology", "New School Biology"]);
    expect(Validator.withTeacherBook([], "Essential Biology")).toEqual(["Essential Biology"]);
    expect(Validator.withTeacherBook(["Essential Biology, Book 2"], "Essential Biology")).toEqual(["Essential Biology, Book 2"]);
    expect(Validator.withTeacherBook(["New School Biology"], "")).toEqual(["New School Biology"]);
    expect(Validator.withTeacherBook(undefined, "")).toEqual([]);
  });

  it("never grows the list past its limit", () => {
    const many = Array.from({ length: 10 }, (_, i) => `Book number ${i}`);
    expect(Validator.withTeacherBook(many, "Essential Biology", 10)).toHaveLength(10);
    expect(Validator.withTeacherBook(many, "Essential Biology", 10)[0]).toBe("Essential Biology");
  });
});

describe("validateNote: diagrams", () => {
  const diagram = { title: "A leaf", whatToDraw: "A section through a leaf.", labels: ["Cuticle", "Stoma", "Palisade layer"], drawingSteps: ["Draw the outline."] };
  const steps = goodScienceReply().presentation;
  const withDiagram = () => science({ presentation: [{ ...steps[0], diagram }, ...steps.slice(1)] });

  it("asks for a diagram when the teacher asked for one and the note has none", () => {
    const issues = Validator.validateNote(science(), { ...scienceContext, wantsDiagram: true });
    const found = issueFor(issues, "diagram_missing");
    expect(found).toBeDefined();
    expect(found?.blocking).toBe(false);
    expect(found?.message).toContain("teacher asked for diagrams");
    expect(Validator.teacherMessages([found])[0]).toContain("You asked for a diagram");
  });

  it("is content when the teacher asked and a step has a diagram", () => {
    expect(codes(Validator.validateNote(withDiagram(), { ...scienceContext, wantsDiagram: true }))).not.toContain("diagram_missing");
  });

  it("does not ask for a diagram nobody wanted", () => {
    expect(codes(Validator.validateNote(science(), scienceContext))).not.toContain("diagram_missing");
  });

  it("notices a science lesson that talks about a diagram it does not give", () => {
    const talking = science({ presentation: [{ ...steps[0], explanation: `${steps[0].explanation} Look at the diagram on the board and name the parts.` }, ...steps.slice(1)] });
    expect(codes(Validator.validateNote(talking, scienceContext))).toContain("diagram_missing");
    expect(Validator.teacherMessages([issueFor(Validator.validateNote(talking, scienceContext), "diagram_missing")!])[0]).toContain("mentions a diagram");
  });
});
