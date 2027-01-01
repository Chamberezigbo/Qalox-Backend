// The structured lesson note is built from the AI's reply and from what a teacher's browser sends
// back, so both are untrusted. These tests pin what survives cleaning and what the server keeps for itself.
const Structure = require("../util/lessonNoteStructure");
const { goodScienceReply, goodCalculationReply, SCIENCE_INFO } = require("./helpers/lessonNoteFixtures");

// A module, so its names stay its own.
export {};

const note = (overrides = {}) => Structure.normalizeStructuredNote(goodScienceReply(overrides), { info: SCIENCE_INFO });

describe("cleanText", () => {
  it("keeps only plain text: numbers and booleans become strings, everything else is empty", () => {
    expect(Structure.cleanText(42, 10)).toBe("42");
    expect(Structure.cleanText(true, 10)).toBe("true");
    expect(Structure.cleanText({ a: 1 }, 10)).toBe("");
    expect(Structure.cleanText(["x"], 10)).toBe("");
    expect(Structure.cleanText(null, 10)).toBe("");
    expect(Structure.cleanText(undefined, 10)).toBe("");
  });

  it("trims, removes control characters, joins Windows line endings and squeezes blank runs", () => {
    expect(Structure.cleanText("  a\u0000b\u0007c  ", 20)).toBe("abc");
    expect(Structure.cleanText("one\r\ntwo\rthree", 40)).toBe("one\ntwo\nthree");
    expect(Structure.cleanText("one\n\n\n\n\ntwo", 40)).toBe("one\n\ntwo");
  });

  it("cuts to the limit without leaving a trailing space", () => {
    expect(Structure.cleanText("abcd efgh", 5)).toBe("abcd");
  });

  it("never cuts an emoji in half, which would leave a character the database refuses", () => {
    // The emoji is two code units; a cut of three characters would end between them.
    const cut = Structure.cleanText("ab\ud83d\ude00cd", 3);
    expect(cut).toBe("ab");
    expect(Structure.cleanText("ab\ud83d\ude00cd", 4)).toBe("ab\ud83d\ude00");
    expect(/[\ud800-\udbff]$/.test(cut)).toBe(false);
  });
});

describe("cleanItems", () => {
  it("removes the numbering and bullets the AI types itself, and drops empties", () => {
    expect(Structure.cleanItems(["1. Define it", "- State it", "\u2022 List it", "(2) Draw it", "  ", 7], 10, 100)).toEqual([
      "Define it",
      "State it",
      "List it",
      "Draw it",
      "7",
    ]);
  });

  it("caps how many items are kept, and tolerates a non-list", () => {
    expect(Structure.cleanItems(["a", "b", "c"], 2, 10)).toEqual(["a", "b"]);
    expect(Structure.cleanItems("not a list", 2, 10)).toEqual([]);
    expect(Structure.cleanItems(undefined, 2, 10)).toEqual([]);
  });
});

describe("the working of a worked example", () => {
  const stepsOf = (steps: unknown) =>
    Structure.normalizeStructuredNote({ presentation: [{ heading: "H", examples: [{ problem: "P", steps, answer: "A" }] }] })
      .presentation[0].examples[0].steps;

  it("loses the 'Step 1:' label the AI wrote, because the document numbers the lines itself", () => {
    expect(stepsOf(["Step 1: Add the numerators.", "2. Step 2: Simplify.", "step 3 - Write the answer.", "STEP 4) Check."])).toEqual([
      "Add the numerators.",
      "Simplify.",
      "Write the answer.",
      "Check.",
    ]);
  });

  it("keeps a line that only looks like a label, and a line that is nothing but one", () => {
    expect(stepsOf(["Step 2 + 3 = 5", "3.5 cm is the length", "Step 1:"])).toEqual(["Step 2 + 3 = 5", "3.5 cm is the length", "Step 1:"]);
  });
});

describe("dates and weeks", () => {
  it("accepts only real calendar dates", () => {
    expect(Structure.isIsoDate("2026-12-28")).toBe(true);
    expect(Structure.isIsoDate("2026-02-30")).toBe(false);
    expect(Structure.isIsoDate("28/12/2026")).toBe(false);
    expect(Structure.isIsoDate(20261228)).toBe(false);
  });

  it("writes a date the way a note prints it, whatever the time zone", () => {
    expect(Structure.formatLongDate("2026-12-28")).toBe("28 December 2026");
    expect(Structure.formatLongDate("2026-01-01")).toBe("1 January 2026");
    expect(Structure.formatLongDate("nonsense")).toBe("");
  });

  it("takes a week number from 1 to 40 and nothing else", () => {
    expect(Structure.toWeekNumber(5)).toBe(5);
    expect(Structure.toWeekNumber("12")).toBe(12);
    expect(Structure.toWeekNumber(40)).toBe(40);
    for (const bad of [0, 41, -1, 2.5, "x", "", null, undefined]) expect(Structure.toWeekNumber(bad)).toBeNull();
  });
});

describe("normalizeStructuredNote", () => {
  it("returns null for anything that is not an object", () => {
    for (const bad of [null, undefined, "text", 5, [], [{}]]) expect(Structure.normalizeStructuredNote(bad)).toBeNull();
  });

  it("gives every field of a good note, with the server's general information", () => {
    const n = note();
    expect(n.schemaVersion).toBe(2);
    expect(n.info).toEqual(SCIENCE_INFO);
    expect(n.objectives).toHaveLength(4);
    expect(n.presentation).toHaveLength(3);
    expect(n.evaluation[0]).toEqual({
      question: "Define photosynthesis.",
      answer: "The way green plants make food from carbon dioxide and water using light.",
      marks: 2,
    });
    expect(n.warnings).toEqual([]);
  });

  it("fills a missing field with an empty one instead of failing, so a thin reply is still a note", () => {
    const n = Structure.normalizeStructuredNote({ title: "Only a title" });
    expect(n).toMatchObject({
      title: "Only a title",
      subjectType: "other",
      objectives: [],
      presentation: [],
      evaluation: [],
      assignment: [],
      references: [],
      conclusion: "",
    });
    expect(n.info.subject).toBe("");
    expect(n.schemeMatch).toEqual({ week: "", topic: "", subTopic: "", quote: "" });
  });

  it("takes the opening words off an objective, because the page prints them once above the list", () => {
    const n = Structure.normalizeStructuredNote({
      objectives: [
        "By the end of the lesson, students should be able to define a cell.",
        "At the end of this lesson the pupils will be able to: list the organelles.",
        "Students should be able to explain osmosis.",
        "Explain diffusion.",
      ],
    });
    expect(n.objectives).toEqual(["Define a cell.", "List the organelles.", "Explain osmosis.", "Explain diffusion."]);
  });

  it("keeps an objective whole when nothing would be left of it", () => {
    expect(Structure.normalizeStructuredNote({ objectives: ["Students should be able to"] }).objectives).toEqual([
      "Students should be able to",
    ]);
  });

  it("makes every row of a table as wide as the widest, so it is always a rectangle", () => {
    const n = Structure.normalizeStructuredNote({
      presentation: [
        { heading: "h", explanation: "e", table: { caption: "c", headers: ["A", "B", "C"], rows: [["1"], ["1", "2", "3", "4"]] } },
      ],
    });
    const table = n.presentation[0].table;
    expect(table.headers).toEqual(["A", "B", "C", ""]);
    expect(table.rows.map((r: any) => r.cells)).toEqual([["1", "", "", ""], ["1", "2", "3", "4"]]);
  });

  it("does not invent headers for a table that has none", () => {
    const n = Structure.normalizeStructuredNote({ presentation: [{ heading: "h", explanation: "e", table: { rows: [["1", "2"], ["3"]] } }] });
    expect(n.presentation[0].table.headers).toEqual([]);
    expect(n.presentation[0].table.rows.map((r: any) => r.cells)).toEqual([["1", "2"], ["3", ""]]);
  });

  it("keeps only the fields it knows", () => {
    const n = Structure.normalizeStructuredNote({ ...goodScienceReply(), role: "admin", __proto__: { polluted: true }, extra: "x" });
    expect(n).not.toHaveProperty("role");
    expect(n).not.toHaveProperty("extra");
    expect(n).not.toHaveProperty("polluted");
    expect(Object.keys(n).sort()).toEqual(
      [
        "assignment", "conclusion", "evaluation", "info", "introduction", "materials", "objectives", "presentation",
        "previousKnowledge", "references", "schemaVersion", "schemeMatch", "subjectType", "title", "warnings",
      ].sort()
    );
  });

  it("takes the subject type from a fixed list", () => {
    expect(note({ subjectType: "language" }).subjectType).toBe("language");
    expect(note({ subjectType: "wizardry" }).subjectType).toBe("other");
  });

  it("uses the given general information, not whatever the reply claims", () => {
    const n = Structure.normalizeStructuredNote(
      { ...goodScienceReply(), info: { subject: "Physics", className: "SS 3" } },
      { info: SCIENCE_INFO }
    );
    expect(n.info.subject).toBe("Biology");
    expect(n.info.className).toBe("SS 2");
  });

  it("keeps a table whichever way the rows were written, and drops an empty one", () => {
    const withTable = (table: unknown) =>
      Structure.normalizeStructuredNote({ presentation: [{ heading: "H", explanation: "E", table }] }).presentation[0].table;

    expect(withTable({ caption: "C", headers: ["A", "B"], rows: [{ cells: ["1", "2"] }, ["3", "4"]] })).toEqual({
      caption: "C",
      headers: ["A", "B"],
      rows: [{ cells: ["1", "2"] }, { cells: ["3", "4"] }],
    });
    expect(withTable({ caption: "C", headers: [], rows: [] })).toBeNull();
    expect(withTable("a table")).toBeNull();
  });

  it("drops steps and examples that say nothing", () => {
    const n = Structure.normalizeStructuredNote({
      presentation: [{}, { heading: "Real", explanation: "Text", examples: [{}, { problem: "1 + 1", steps: ["add"], answer: "2" }] }, "junk"],
    });
    expect(n.presentation).toHaveLength(1);
    expect(n.presentation[0].examples).toEqual([{ problem: "1 + 1", steps: ["add"], answer: "2" }]);
  });

  it("reads marks in whole or half marks from 0 to 100, and keeps nothing else", () => {
    const marks = (value: unknown) =>
      Structure.normalizeStructuredNote({ evaluation: [{ question: "Q", answer: "A", marks: value }] }).evaluation[0].marks;
    expect(marks(3)).toBe(3);
    expect(marks("2")).toBe(2);
    expect(marks(1.5)).toBe(1.5);
    expect(marks(2.6)).toBe(2.5);
    expect(marks(2.8)).toBe(3);
    expect(marks(500)).toBe(100);
    expect(marks(-1)).toBeNull();
    expect(marks("lots")).toBeNull();
    expect(marks(undefined)).toBeNull();
  });

  it("limits how much a runaway reply or a hostile browser can store", () => {
    const n = Structure.normalizeStructuredNote({
      title: "t".repeat(5000),
      objectives: Array.from({ length: 100 }, (_, i) => `Define ${i}`),
      presentation: Array.from({ length: 100 }, (_, i) => ({ heading: `Step ${i}`, explanation: "x".repeat(20000) })),
    });
    expect(n.title.length).toBe(Structure.LIMITS.title);
    expect(n.objectives).toHaveLength(Structure.LIMITS.objectives);
    expect(n.presentation).toHaveLength(Structure.LIMITS.steps);
    expect(n.presentation[0].explanation.length).toBe(Structure.LIMITS.paragraph);
  });

  it("keeps markup as inert text; drawing it safely is the screen's job", () => {
    const n = note({ conclusion: "<script>alert(1)</script> Sum up." });
    expect(n.conclusion).toBe("<script>alert(1)</script> Sum up.");
  });
});

describe("applyTeacherEdits", () => {
  const stored = note();

  it("lets the teacher correct the week, date, duration, topic and sub-topic", () => {
    const edited = {
      ...stored,
      info: { ...stored.info, week: "Week 6", weekNumber: 6, date: "2027-01-05", duration: "80 minutes", topic: "Respiration", subTopic: "Aerobic" },
    };
    const out = Structure.applyTeacherEdits(stored, edited);
    expect(out.info).toMatchObject({ week: "Week 6", weekNumber: 6, date: "2027-01-05", duration: "80 minutes", topic: "Respiration", subTopic: "Aerobic" });
  });

  it("keeps the subject, class, session and term as the school recorded them", () => {
    const edited = { ...stored, info: { ...stored.info, subject: "Chemistry", className: "SS 3", session: "1999/2000", term: "Third Term" } };
    const out = Structure.applyTeacherEdits(stored, edited);
    expect(out.info).toMatchObject({ subject: "Biology", className: "SS 2", session: "2026/2027", term: "First Term" });
  });

  it("keeps the generator's own record of what it did", () => {
    const edited = { ...stored, subjectType: "language", schemeMatch: { week: "Week 1", topic: "x", subTopic: "", quote: "forged" } };
    const out = Structure.applyTeacherEdits(stored, edited);
    expect(out.subjectType).toBe("science");
    expect(out.schemeMatch).toEqual(stored.schemeMatch);
  });

  it("takes the edited sections", () => {
    const out = Structure.applyTeacherEdits(stored, { ...stored, conclusion: "My own conclusion.", objectives: ["Define it."] });
    expect(out.conclusion).toBe("My own conclusion.");
    expect(out.objectives).toEqual(["Define it."]);
  });

  it("returns null when what came back is not a note at all", () => {
    expect(Structure.applyTeacherEdits(stored, "nope")).toBeNull();
    expect(Structure.applyTeacherEdits(stored, [])).toBeNull();
  });

  it("copes with a stored note that is itself partly missing", () => {
    const out = Structure.applyTeacherEdits({ info: null }, { title: "T", info: { topic: "New topic" } });
    expect(out.info.topic).toBe("New topic");
    expect(out.info.subject).toBe("");
  });
});

describe("renderNoteMarkdown", () => {
  const md = Structure.renderNoteMarkdown(note());

  it("writes every section from A to L in order", () => {
    const headings = md.split("\n").filter((l: string) => l.startsWith("## "));
    expect(headings.map((h: string) => h.slice(3, 4))).toEqual(["A", "B", "C", "D", "E", "F", "I", "J", "K", "L"]);
  });

  it("prints the lesson date, not today's", () => {
    expect(md).toContain("- **Date:** 28 December 2026");
    expect(md).toContain("- **Week:** Week 5");
  });

  it("numbers the objectives under the standard stem", () => {
    expect(md).toContain("By the end of the lesson, students should be able to:\n1. Define photosynthesis.");
  });

  it("writes each step with its activities, and each answer after its question", () => {
    expect(md).toContain("### Step 1: Meaning and raw materials (10 min)");
    expect(md).toContain("**Teacher's activity:**");
    expect(md).toContain("**Students' activity:**");
    expect(md).toContain("1. Define photosynthesis. (2 marks)\n   **Answer:**");
  });

  it("says so when the scheme names no reference book, and lists one when it does", () => {
    expect(md).toContain("## L. References\nNo reference books are named in the scheme of work.");
    expect(Structure.renderNoteMarkdown(note({ references: ["New School Biology, Book 2"] }))).toContain("- New School Biology, Book 2");
  });

  it("writes worked examples with numbered working and the answer last", () => {
    const maths = Structure.normalizeStructuredNote(goodCalculationReply());
    const text = Structure.renderNoteMarkdown(maths);
    expect(text).toContain("**Worked example 1**\nProblem: Add 1/2 + 1/3.\n1. The LCM of 2 and 3 is 6.");
    expect(text).toContain("**Answer:** 5/6");
  });

  it("uses the singular for one mark", () => {
    const one = Structure.renderNoteMarkdown(
      Structure.normalizeStructuredNote({ evaluation: [{ question: "Q", answer: "A", marks: 1 }] })
    );
    expect(one).toContain("1. Q (1 mark)");
  });
});

describe("toLegacyFields and noteTextLength", () => {
  it("derives the three columns the rest of the app reads", () => {
    const out = Structure.toLegacyFields(note());
    expect(out.title).toBe("Photosynthesis");
    expect(out.objectives).toHaveLength(4);
    expect(out.content).toContain("## A. General Lesson Information");
  });

  it("falls back to the topic, then a plain title, when the note has none", () => {
    expect(Structure.toLegacyFields({ ...note(), title: "" }).title).toBe("Photosynthesis");
    expect(Structure.toLegacyFields({ info: {}, objectives: [], presentation: [], evaluation: [] }).title).toBe("Lesson Note");
  });

  it("never hands back a title longer than the 255 characters the column holds", () => {
    // A long topic stands in for a missing title; it must not make the save fail.
    const out = Structure.toLegacyFields({ info: { topic: "t".repeat(400) }, title: "", objectives: [], presentation: [], evaluation: [] });
    expect(out.title).toHaveLength(255);
  });

  it("keeps a whole note under the size the server will take back from the browser", () => {
    expect(Structure.MAX_STRUCTURED_JSON_CHARS).toBeLessThan(100 * 1024);
    expect(JSON.stringify(note()).length).toBeLessThan(Structure.MAX_STRUCTURED_JSON_CHARS);
  });

  it("measures how much a note has to say", () => {
    expect(Structure.noteTextLength(note())).toBeGreaterThan(2500);
    expect(Structure.noteTextLength(Structure.normalizeStructuredNote({ title: "x" }))).toBe(0);
  });
});

// ---- diagrams -----------------------------------------------------------------------------

describe("a diagram on a step", () => {
  const leaf = {
    title: "A leaf",
    whatToDraw: "A section through a leaf.",
    labels: ["Cuticle", "1. Palisade layer", "Stoma"],
    drawingSteps: ["- Draw the outline.", "Add the veins."],
  };
  const steps = () => goodScienceReply().presentation;
  const withDiagram = (diagram: unknown, index = 0) => {
    const presentation = steps().map((s: object, i: number) => (i === index ? { ...s, diagram } : s));
    return Structure.normalizeStructuredNote(goodScienceReply({ presentation }), { info: SCIENCE_INFO });
  };

  it("keeps its words, takes the numbering the AI typed off each item, and starts with no picture", () => {
    const d = withDiagram(leaf).presentation[0].diagram;
    expect(d).toEqual({
      title: "A leaf",
      whatToDraw: "A section through a leaf.",
      labels: ["Cuticle", "Palisade layer", "Stoma"],
      drawingSteps: ["Draw the outline.", "Add the veins."],
      imageKey: "",
    });
  });

  it("is null for a step without one, and for one with nothing in it", () => {
    expect(note().presentation[0].diagram).toBeNull();
    expect(withDiagram({ title: "", labels: [], drawingSteps: [] }).presentation[0].diagram).toBeNull();
    expect(withDiagram("a diagram").presentation[0].diagram).toBeNull();
    expect(withDiagram(["x"]).presentation[0].diagram).toBeNull();
  });

  it("counts as something in a step, so a step holding only a diagram is kept", () => {
    const n = Structure.normalizeStructuredNote(
      goodScienceReply({ presentation: [{ diagram: leaf }] }),
      { info: SCIENCE_INFO }
    );
    expect(n.presentation).toHaveLength(1);
  });

  it("limits the labels and the drawing steps", () => {
    const d = withDiagram({
      ...leaf,
      labels: Array.from({ length: 60 }, (_, i) => `Part ${i}`),
      drawingSteps: Array.from({ length: 60 }, (_, i) => `Do ${i}`),
    }).presentation[0].diagram;
    expect(d.labels).toHaveLength(Structure.LIMITS.diagramLabels);
    expect(d.drawingSteps).toHaveLength(Structure.LIMITS.diagramSteps);
  });

  it.each([
    ["a path that climbs", "lesson-notes/1/2/diagrams/../../3/x.png"],
    ["a web address", "https://evil.example/x.png"],
    ["spaces", "lesson notes/x.png"],
    ["a leading slash", "/etc/passwd"],
    ["an object", { a: 1 }],
  ])("refuses a picture key that is %s", (_label, imageKey) => {
    expect(withDiagram({ ...leaf, imageKey }).presentation[0].diagram.imageKey).toBe("");
  });

  it("keeps a plain storage key", () => {
    const key = "lesson-notes/7/9/diagrams/aaaaaaaaaaaaaaaa.png";
    expect(withDiagram({ ...leaf, imageKey: key }).presentation[0].diagram.imageKey).toBe(key);
  });

  it("is written into the readable copy with its labels and drawing steps", () => {
    const md = Structure.renderNoteMarkdown(withDiagram(leaf));
    expect(md).toContain("**Diagram: A leaf**");
    expect(md).toContain("A section through a leaf.");
    expect(md).toContain("Label: Cuticle, Palisade layer, Stoma");
    expect(md).toContain("1. Draw the outline.");
  });
});

describe("the pictures of a note", () => {
  const key = (n: string) => `lesson-notes/7/9/diagrams/${n.repeat(16)}.png`;
  const build = (diagrams: Array<{ title: string; imageKey?: string } | null>): any => ({
    presentation: diagrams.map((diagram) => ({ heading: "h", diagram: diagram && { labels: [], drawingSteps: [], whatToDraw: "", imageKey: "", ...diagram } })),
  });

  it("lists the keys in the order of the steps", () => {
    expect(Structure.pictureKeys(build([{ title: "A", imageKey: key("a") }, null, { title: "B", imageKey: key("b") }]))).toEqual([key("a"), key("b")]);
    expect(Structure.pictureKeys({})).toEqual([]);
  });

  it("forgets every key of a note the AI wrote, whatever it claimed", () => {
    const n = build([{ title: "A", imageKey: key("a") }]);
    Structure.clearPictures(n);
    expect(Structure.pictureKeys(n)).toEqual([]);
  });

  it("keeps only the keys in the note's own folder", () => {
    const n = build([{ title: "A", imageKey: key("a") }, { title: "B", imageKey: "lesson-notes/7/10/diagrams/bbbbbbbbbbbbbbbb.png" }]);
    Structure.keepPicturesUnder(n, Structure.diagramPrefix(7, 9));
    expect(Structure.pictureKeys(n)).toEqual([key("a")]);
    expect(Structure.diagramPrefix(7, 9)).toBe("lesson-notes/7/9/diagrams/");
  });

  describe("after the AI rewrites the note", () => {
    it("gives each diagram its picture back when the title still agrees, wherever the diagram moved to", () => {
      const before = build([{ title: "A leaf", imageKey: key("a") }, { title: "A stoma", imageKey: key("b") }]);
      const after = build([{ title: "a stoma" }, { title: "A leaf " }]);

      const dropped = Structure.carryPictures(after, before);

      expect(after.presentation[0].diagram.imageKey).toBe(key("b"));
      expect(after.presentation[1].diagram.imageKey).toBe(key("a"));
      expect(dropped).toEqual([]);
    });

    it("gives no picture to a diagram that is about something else now, and reports the old picture as dropped", () => {
      const before = build([{ title: "A leaf", imageKey: key("a") }]);
      const after = build([{ title: "The heart" }]);

      expect(Structure.carryPictures(after, before)).toEqual([key("a")]);
      expect(after.presentation[0].diagram.imageKey).toBe("");
    });

    it("reports the picture of a diagram the AI removed", () => {
      const before = build([{ title: "A leaf", imageKey: key("a") }]);
      expect(Structure.carryPictures(build([null]), before)).toEqual([key("a")]);
    });

    it("never gives one picture to two diagrams", () => {
      const before = build([{ title: "A leaf", imageKey: key("a") }]);
      const after = build([{ title: "A leaf" }, { title: "A leaf" }]);
      Structure.carryPictures(after, before);
      expect(Structure.pictureKeys(after)).toEqual([key("a")]);
    });
  });
});
