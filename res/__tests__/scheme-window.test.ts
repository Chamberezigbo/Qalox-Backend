// Which part of a long scheme of work the AI is shown. Getting this wrong is how a note for
// Week 7 ended up holding Week 1's material, so each way of finding the week is pinned here.
const { buildSchemeWindow, findWeekIndexes, findWeekHits, schemeMentionsWeeks, DEFAULT_MAX_CHARS } = require("../util/schemeWindow");

// A module, so its names stay its own.
export {};

const filler = (n: number) => "a".repeat(n);

describe("buildSchemeWindow", () => {
  it("returns a scheme that fits whole, and says the lesson was found", () => {
    const out = buildSchemeWindow("Week 1: Cells\nWeek 2: Tissues", { weekNumber: 2 });
    expect(out).toEqual({ text: "Week 1: Cells\nWeek 2: Tissues", located: true, truncated: false });
  });

  it("returns nothing for an empty or missing scheme", () => {
    expect(buildSchemeWindow("", { weekNumber: 1 })).toEqual({ text: "", located: false, truncated: false });
    expect(buildSchemeWindow(undefined, {})).toEqual({ text: "", located: false, truncated: false });
  });

  it("centres a long scheme on the week asked for, not on the opening", () => {
    const scheme = `Week 1: Cells\n${filler(20000)}\nWeek 7: Respiration in plants\n${filler(20000)}`;

    const out = buildSchemeWindow(scheme, { weekNumber: 7 });

    expect(out.text).toContain("Week 7: Respiration in plants");
    expect(out.text.startsWith("Week 1")).toBe(false);
    expect(out.text.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARS);
    expect(out).toMatchObject({ located: true, truncated: true });
  });

  it("keeps some text before the match so the heading above the row survives", () => {
    const scheme = `${filler(20000)}\nTERM 1 TOPIC TABLE\nWeek 7: Respiration\n${filler(20000)}`;
    expect(buildSchemeWindow(scheme, { weekNumber: 7 }).text).toContain("TERM 1 TOPIC TABLE");
  });

  it("uses the whole allowance when the match is near the end, by sliding the window back", () => {
    const scheme = `${filler(40000)}\nWeek 9: Genetics`;
    const out = buildSchemeWindow(scheme, { weekNumber: 9 });
    expect(out.text.length).toBe(DEFAULT_MAX_CHARS);
    expect(out.text.endsWith("Week 9: Genetics")).toBe(true);
  });

  it("honours a smaller allowance", () => {
    const scheme = `${filler(5000)}\nWeek 3: Fractions\n${filler(5000)}`;
    const out = buildSchemeWindow(scheme, { weekNumber: 3, maxChars: 3000 });
    expect(out.text.length).toBeLessThanOrEqual(3000);
    expect(out.text).toContain("Week 3: Fractions");
  });

  it.each([
    ["Wk 7", "Wk 7: Respiration"],
    ["the 7th week", "7th week: Respiration"],
    ["a range that holds it", "Weeks 6-8: Respiration"],
    ["an en dash range", "Weeks 6\u20138: Respiration"],
    ["a zero-padded number", "Week 07: Respiration"],
  ])("finds the week written as %s", (_label, entry) => {
    const scheme = `${filler(20000)}\n${entry}\n${filler(20000)}`;
    const out = buildSchemeWindow(scheme, { weekNumber: 7 });
    expect(out.located).toBe(true);
    expect(out.text).toContain(entry);
  });

  it("does not mistake Week 17 for Week 1", () => {
    expect(findWeekIndexes("Week 17: Revision", 1)).toEqual([]);
    expect(findWeekIndexes("Week 1: Cells and Week 17: Revision", 1)).toHaveLength(1);
  });

  it("takes the mention of the week nearest the topic when the week is named twice", () => {
    // Week 5 appears in a contents line near the start and again at its real row.
    const scheme = `Contents: Week 5 ... page 9\n${filler(20000)}\nWeek 5: Photosynthesis\n${filler(20000)}`;
    const out = buildSchemeWindow(scheme, { weekNumber: 5, topic: "Photosynthesis" });
    expect(out.text).toContain("Week 5: Photosynthesis");
    expect(out.text.startsWith("Contents")).toBe(false);
  });

  describe("when no topic is known, which mention of the week is the row", () => {
    it("prefers a line that starts with the week over a mention inside a sentence", () => {
      const scheme = `Revision: see Week 5 for the test\n${filler(20000)}\nWeek 5: Photosynthesis\n${filler(20000)}`;
      const out = buildSchemeWindow(scheme, { weekNumber: 5 });
      expect(out.text).toContain("Week 5: Photosynthesis");
      expect(out.text.startsWith("Revision")).toBe(false);
    });

    it("prefers a week named on its own over a heading that only covers it in a range", () => {
      const scheme = `TERM PLAN Weeks 1-13\n${filler(20000)}\nWeek 7: Respiration\n${filler(20000)}`;
      const out = buildSchemeWindow(scheme, { weekNumber: 7 });
      expect(out.text).toContain("Week 7: Respiration");
      expect(out.text.startsWith("TERM PLAN")).toBe(false);
    });

    it("still finds a week that is only ever written as a range", () => {
      const scheme = `${filler(20000)}\nWeeks 6-8: Respiration\n${filler(20000)}`;
      expect(buildSchemeWindow(scheme, { weekNumber: 7 }).text).toContain("Weeks 6-8: Respiration");
    });

    it("tells a row label (after a table bar or a bullet) from a mention in a sentence", () => {
      const hits = findWeekHits("| Week 5 | Photosynthesis |\n- Week 5: Light\nSee Week 5 later", 5);
      expect(hits.map((h: any) => [h.direct, h.lineStart])).toEqual([[true, true], [true, true], [true, false]]);
    });
  });

  it("falls back to the sub-topic, then the topic, when the scheme labels no weeks", () => {
    const scheme = `${filler(20000)}\nAdding unlike fractions\n${filler(10000)}\nPhotosynthesis\n${filler(20000)}`;

    const bySubTopic = buildSchemeWindow(scheme, { topic: "Photosynthesis", subTopic: "Adding unlike fractions" });
    expect(bySubTopic.located).toBe(true);
    expect(bySubTopic.text).toContain("Adding unlike fractions");

    const byTopic = buildSchemeWindow(scheme, { topic: "photosynthesis" });
    expect(byTopic.located).toBe(true);
    expect(byTopic.text).toContain("Photosynthesis");
  });

  it("sends the opening and admits it found nothing, rather than pretending", () => {
    const scheme = `START${filler(40000)}`;
    const out = buildSchemeWindow(scheme, { weekNumber: 12, topic: "something absent" });
    expect(out).toMatchObject({ located: false, truncated: true });
    expect(out.text.startsWith("START")).toBe(true);
    expect(out.text.length).toBe(DEFAULT_MAX_CHARS);
  });

  it("ignores a topic too short to search for", () => {
    const scheme = `START${filler(40000)}\nAb\n${filler(100)}`;
    expect(buildSchemeWindow(scheme, { topic: "Ab" }).located).toBe(false);
  });
});

describe("a scheme full of spaces", () => {
  // Text read out of a PDF can hold thousands of spaces in a row. An earlier pattern took time that grew with the
  // square of the run: a run of a few hundred thousand froze the whole server for minutes.
  const spaces = "Week" + " ".repeat(300000) + "x\nWeek 5: Fractions";

  it("is searched in a moment, not minutes", () => {
    const started = Date.now();
    expect(findWeekIndexes(spaces, 5)).toHaveLength(1);
    expect(schemeMentionsWeeks("Week" + " ".repeat(300000) + "x")).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("still reads a number set well away from its label", () => {
    expect(findWeekIndexes(`Week${" ".repeat(10)}5`, 5)).toHaveLength(1);
  });
});

describe("schemeMentionsWeeks", () => {
  it("is true when the scheme labels rows by week, in any common way", () => {
    expect(schemeMentionsWeeks("Week 1: Cells")).toBe(true);
    expect(schemeMentionsWeeks("wk. 3 - Fractions")).toBe(true);
    expect(schemeMentionsWeeks("Weeks 2-3: Algebra")).toBe(true);
  });

  it("is false when it does not, so a week number can prove nothing", () => {
    expect(schemeMentionsWeeks("Term plan: Cells, Tissues, Organs")).toBe(false);
    expect(schemeMentionsWeeks("")).toBe(false);
    expect(schemeMentionsWeeks(null)).toBe(false);
  });
});
