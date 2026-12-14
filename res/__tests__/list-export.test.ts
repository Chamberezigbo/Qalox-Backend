// How a stored value becomes a cell in the student and staff spreadsheets.
const { EXPORT_ROW_CAP, textCell, genderCell, dateCell, joinUnique } = require("../util/listExport");

describe("EXPORT_ROW_CAP", () => {
  it("is 20000", () => {
    expect(EXPORT_ROW_CAP).toBe(20000);
  });
});

describe("textCell", () => {
  it("trims text", () => {
    expect(textCell("  Ada Okafor ")).toBe("Ada Okafor");
  });

  it("makes anything that was never recorded null", () => {
    for (const nothing of [null, undefined, "", "   ", "\t\n"]) expect(textCell(nothing)).toBeNull();
  });

  it("keeps a number as text", () => {
    expect(textCell(0)).toBe("0");
    expect(textCell(12)).toBe("12");
  });
});

describe("genderCell", () => {
  it("reads every spelling of male, female and other as the one the lists show", () => {
    for (const value of ["Male", "male", "MALE", "M", "m", " male "]) expect(genderCell(value)).toBe("Male");
    for (const value of ["Female", "female", "FEMALE", "F", "f"]) expect(genderCell(value)).toBe("Female");
    expect(genderCell("other")).toBe("Other");
  });

  it("keeps anything else as written", () => {
    expect(genderCell("Prefer not to say")).toBe("Prefer not to say");
    expect(genderCell("Femle")).toBe("Femle");
  });

  it("is null when there is none", () => {
    expect(genderCell(null)).toBeNull();
    expect(genderCell("")).toBeNull();
    expect(genderCell(undefined)).toBeNull();
  });

  it("is not fooled by a value that is also an object property", () => {
    expect(genderCell("constructor")).toBe("constructor");
    expect(genderCell("__proto__")).toBe("__proto__");
    expect(genderCell("toString")).toBe("toString");
  });
});

describe("dateCell", () => {
  it("keeps a yyyy-mm-dd date", () => {
    expect(dateCell("2012-03-04")).toBe("2012-03-04");
  });

  it("drops the time from a date that has one", () => {
    expect(dateCell("2012-03-04T00:00:00.000Z")).toBe("2012-03-04");
    expect(dateCell("2012-03-04T23:30:00+01:00")).toBe("2012-03-04");
    expect(dateCell("2012-03-04 10:15:00")).toBe("2012-03-04");
  });

  it("writes a Date as its UTC calendar day", () => {
    expect(dateCell(new Date("2011-11-30T00:00:00.000Z"))).toBe("2011-11-30");
    expect(dateCell(new Date("2011-11-30T23:59:59.000Z"))).toBe("2011-11-30");
  });

  it("accepts 29 February in a leap year only", () => {
    expect(dateCell("2012-02-29")).toBe("2012-02-29");
    // Not a real day, so it is shown as written instead of being turned into 1 March.
    expect(dateCell("2011-02-29")).toBe("2011-02-29");
  });

  it("shows a date typed another way exactly as written, rather than guessing day or month first", () => {
    expect(dateCell("03/04/2010")).toBe("03/04/2010");
    expect(dateCell("4 March 2010")).toBe("4 March 2010");
    expect(dateCell(" 2010/03/04 ")).toBe("2010/03/04");
    expect(dateCell("2012-03-04abc")).toBe("2012-03-04abc");
  });

  it("is null when there is none", () => {
    for (const nothing of [null, undefined, "", "   ", new Date("not a date")]) expect(dateCell(nothing)).toBeNull();
  });
});

describe("joinUnique", () => {
  it("joins with '; ', each value once", () => {
    expect(joinUnique(["English", "Mathematics", "English"])).toBe("English; Mathematics");
  });

  it("puts them in a stable order, numbers by value", () => {
    expect(joinUnique(["JSS 10", "JSS 2", "JSS 1"])).toBe("JSS 1; JSS 2; JSS 10");
    expect(joinUnique(["Physics", "biology", "Chemistry"])).toBe("biology; Chemistry; Physics");
  });

  it("trims, and treats the same name with stray spaces as one", () => {
    expect(joinUnique([" Maths", "Maths ", "Maths"])).toBe("Maths");
  });

  it("leaves out blanks", () => {
    expect(joinUnique(["JSS 1", null, undefined, "", "  "])).toBe("JSS 1");
  });

  it("is null when there is nothing to join", () => {
    expect(joinUnique([])).toBeNull();
    expect(joinUnique([null, "", "   "])).toBeNull();
  });

  it("can join with another separator", () => {
    expect(joinUnique(["A", "B"], " / ")).toBe("A / B");
  });
});

export {};
