// How far this term's scheme-of-work upload has got. A slot is one class + subject the school teaches
// (a ClassSubject row); it is covered when an active scheme exists for it in the active term. Counts
// only, and only for the admin's own school and campuses. "Slots with no scheme" is an anti-join
// Prisma cannot express, so the handler answers it from two lean lists; the fixture for it below is
// built by hand, with a row for every case that has to be told apart.
//
// The `where`s below are typed with Prisma's own input types, so a field or relation the generated
// client does not know fails to compile here instead of being found out against a real database.
import type { Prisma } from "@prisma/client";

const mockPrisma = {
  academicTerm: { findFirst: jest.fn() },
  classSubject: { findMany: jest.fn() },
  schemeOfWork: { findMany: jest.fn() },
  class: { findFirst: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../Services/SchemeOfWorkService", () => ({ createSchemeOfWork: jest.fn() }));
jest.mock("../util/getAiCreditsAllowanceForSchool", () => ({ getAiCreditsStatusForSchool: jest.fn() }));

const { getSchemeOfWorkStats, uploadSchemeOfWork } = require("../controller/admin/SchemeOfWorkController");
const SchemeOfWorkService = require("../Services/SchemeOfWorkService");
const campusScope = require("../util/campusScope");

type Req = { schoolId?: number; campusIds?: number[] | null; query?: Record<string, string> };

const run = async (req: Req) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getSchemeOfWorkStats(req, res, next);
  return {
    res,
    next,
    status: res.status.mock.calls[0]?.[0],
    body: res.json.mock.calls[0]?.[0],
  };
};

// A head admin works in every campus (req.campusIds is null); a restricted sub-admin has a list.
const headAdmin = (over: Req = {}): Req => ({ schoolId: 7, campusIds: null, query: {}, ...over });
const campusAdmin = (campusIds: number[], over: Req = {}): Req => ({ schoolId: 7, campusIds, query: {}, ...over });

const TERM = { id: 3, name: "First Term" };

// What the two list queries filter on, as the handler sent them.
type Asked = { slots: Prisma.ClassSubjectWhereInput; schemes: Prisma.SchemeOfWorkWhereInput };
const asked = (): Asked => ({
  slots: mockPrisma.classSubject.findMany.mock.calls[0][0].where,
  schemes: mockPrisma.schemeOfWork.findMany.mock.calls[0][0].where,
});

// School 7, term 3, active schemes: the whole school, for an admin who is not limited to campuses.
const WHOLE_SCHOOL: Asked = {
  slots: { class: { schoolId: 7 } },
  schemes: { schoolId: 7, academicTermId: TERM.id, status: "active" },
};

// The same questions for a sub-admin who was given only these campuses. The schemes are narrowed to
// the admin's classes the way GET /scheme-of-work narrows them, so both read the same set.
const onlyCampuses = (campusIds: number[]): Asked => {
  const campus = { campusId: { in: campusIds } };
  return {
    slots: { class: { AND: [{ schoolId: 7 }, campus] } },
    schemes: { schoolId: 7, academicTermId: TERM.id, status: "active", class: campus },
  };
};

type Pair = { classId: number; subjectId: number };
const pair = (classId: number, subjectId: number): Pair => ({ classId, subjectId });

// Classes 1-3 are JSS 1-3; subjects 10-12 are Maths, English and Physics.
const SLOTS = [pair(1, 10), pair(1, 11), pair(2, 10), pair(2, 11), pair(3, 12)];
const SCHEMES = [
  pair(1, 10), //             Maths in JSS 1: covered
  pair(2, 10), pair(2, 10), // Maths in JSS 2: covered, and two rows for it count once
  pair(3, 10), //             Maths in JSS 3: not a slot (an admin may upload one), so it covers nothing
  pair(9, 99), //             a class and subject nobody teaches
];
// So English in JSS 1, English in JSS 2 and Physics in JSS 3 are missing.

const allQueries = [mockPrisma.academicTerm.findFirst, mockPrisma.classSubject.findMany, mockPrisma.schemeOfWork.findMany];

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.academicTerm.findFirst.mockResolvedValue(TERM);
  mockPrisma.classSubject.findMany.mockResolvedValue([]);
  mockPrisma.schemeOfWork.findMany.mockResolvedValue([]);
});

describe("getSchemeOfWorkStats: the answer", () => {
  it("is the term and how many of the school's slots have a scheme", async () => {
    mockPrisma.classSubject.findMany.mockResolvedValue(SLOTS);
    mockPrisma.schemeOfWork.findMany.mockResolvedValue(SCHEMES);

    const { status, body, next } = await run(headAdmin());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: { term: { id: 3, name: "First Term" }, totalSlots: 5, covered: 2, missing: 3 },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("gives out the term's id and name and nothing else about it", async () => {
    mockPrisma.academicTerm.findFirst.mockResolvedValue({ ...TERM, schoolId: 7, isActive: true, sessionId: 1 });

    const { body } = await run(headAdmin());

    expect(body.data.term).toEqual({ id: 3, name: "First Term" });
  });

  type Case = [name: string, slots: Pair[], schemes: Pair[], expected: { totalSlots: number; covered: number; missing: number }];
  const cases: Case[] = [
    ["covers every slot that has a scheme", [pair(1, 10), pair(2, 11)], [pair(1, 10), pair(2, 11)], { totalSlots: 2, covered: 2, missing: 0 }],
    ["misses every slot when there are no schemes", [pair(1, 10), pair(2, 11)], [], { totalSlots: 2, covered: 0, missing: 2 }],
    ["does not let a scheme for the same subject in another class cover the slot", [pair(1, 10)], [pair(2, 10)], { totalSlots: 1, covered: 0, missing: 1 }],
    ["does not let a scheme for another subject in the same class cover the slot", [pair(1, 10)], [pair(1, 11)], { totalSlots: 1, covered: 0, missing: 1 }],
    ["covers a slot once when two schemes are for it, and it is still one slot", [pair(1, 10)], [pair(1, 10), pair(1, 10)], { totalSlots: 1, covered: 1, missing: 0 }],
    ["is not changed by schemes for pairs that are not slots", [pair(1, 10)], [pair(5, 50), pair(1, 10), pair(6, 60)], { totalSlots: 1, covered: 1, missing: 0 }],
    ["has nothing to count when there are schemes but no slots", [], [pair(1, 10), pair(2, 11)], { totalSlots: 0, covered: 0, missing: 0 }],
  ];
  it.each(cases)("%s", async (_name, slots, schemes, expected) => {
    mockPrisma.classSubject.findMany.mockResolvedValue(slots);
    mockPrisma.schemeOfWork.findMany.mockResolvedValue(schemes);

    const { body } = await run(headAdmin());

    expect(body.data).toMatchObject(expected);
    expect(body.data.covered + body.data.missing).toBe(body.data.totalSlots);
  });

  it("answers a school with an active term and nothing set up with the term and zeros", async () => {
    const { status, body } = await run(headAdmin());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: { term: { id: 3, name: "First Term" }, totalSlots: 0, covered: 0, missing: 0 },
    });
  });

  it("asks for bare id lists, and loads no scheme text, files or class rows", async () => {
    await run(headAdmin());

    for (const list of [mockPrisma.classSubject.findMany, mockPrisma.schemeOfWork.findMany]) {
      expect(list).toHaveBeenCalledTimes(1);
      const query = list.mock.calls[0][0];
      expect(query.select).toEqual({ classId: true, subjectId: true });
      expect(query).not.toHaveProperty("include");
    }
  });

  it("asks for the slots and the schemes together, once the term is known", async () => {
    const started: string[] = [];
    const release: Record<string, () => void> = {};
    // An answer that only arrives when released: it shows what has been asked while others wait.
    const held = (name: string, answer: unknown) => () =>
      new Promise((resolve) => {
        started.push(name);
        release[name] = () => resolve(answer);
      });
    mockPrisma.academicTerm.findFirst.mockImplementation(held("term", TERM));
    mockPrisma.classSubject.findMany.mockImplementation(held("slots", []));
    mockPrisma.schemeOfWork.findMany.mockImplementation(held("schemes", []));
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    const done = run(headAdmin());
    await tick();
    expect(started).toEqual(["term"]); // the schemes are asked for by term id, so the term comes first

    release.term();
    await tick();
    expect(started.slice(1).sort()).toEqual(["schemes", "slots"]); // neither waits for the other

    release.slots();
    release.schemes();
    expect((await done).status).toBe(200);
  });
});

describe("getSchemeOfWorkStats: the term", () => {
  it("is the school's latest active term, looked up exactly as the upload route looks it up", async () => {
    mockPrisma.class.findFirst.mockResolvedValue({ id: 5, campusId: null });
    SchemeOfWorkService.createSchemeOfWork.mockResolvedValue({ id: 1 });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await uploadSchemeOfWork({ schoolId: 7, user: { id: 2 }, body: { classId: "5", subjectId: "10" }, files: [] }, res, jest.fn());
    const upload = mockPrisma.academicTerm.findFirst.mock.calls[0][0];
    mockPrisma.academicTerm.findFirst.mockClear();

    await run(headAdmin());
    const stats = mockPrisma.academicTerm.findFirst.mock.calls[0][0];

    expect(stats.where).toEqual({ schoolId: 7, isActive: true });
    expect(stats.orderBy).toEqual({ createdAt: "desc" });
    expect(stats.select).toEqual({ id: true, name: true });
    // The upload route reads the same rows in the same order, so both always mean the same term.
    expect({ where: stats.where, orderBy: stats.orderBy }).toEqual({ where: upload.where, orderBy: upload.orderBy });
  });

  it("is the term the schemes are counted in, and only the active schemes of it", async () => {
    mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 12, name: "Second Term" });

    await run(headAdmin());

    expect(mockPrisma.schemeOfWork.findMany.mock.calls[0][0].where).toMatchObject({
      academicTermId: 12,
      status: "active",
    });
  });

  it("answers term null and zeros when the school has no active term, and counts nothing", async () => {
    mockPrisma.academicTerm.findFirst.mockResolvedValue(null);

    const { status, body, next } = await run(headAdmin());

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: { term: null, totalSlots: 0, covered: 0, missing: 0 } });
    expect(next).not.toHaveBeenCalled();
    expect(mockPrisma.classSubject.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.schemeOfWork.findMany).not.toHaveBeenCalled();
  });
});

describe("getSchemeOfWorkStats: the school", () => {
  it("looks only inside the signed-in admin's school", async () => {
    await run(headAdmin());

    expect(mockPrisma.academicTerm.findFirst.mock.calls[0][0].where).toEqual({ schoolId: 7, isActive: true });
    expect(asked()).toEqual(WHOLE_SCHOOL);
  });

  it("uses whichever school the request carries", async () => {
    await run(headAdmin({ schoolId: 9 }));

    const sent = JSON.stringify([
      mockPrisma.academicTerm.findFirst.mock.calls[0][0].where,
      asked(),
    ]);
    expect(sent).toContain('"schoolId":9');
    expect(sent).not.toContain('"schoolId":7');
  });

  it("ignores everything in the query string, the list's filters and a campus included", async () => {
    // GET /scheme-of-work narrows by these; the counters above it never do.
    const query = { schoolId: "99", campusId: "3", classId: "5", subjectId: "10", academicTermId: "99", includeArchived: "true" };

    await run(headAdmin({ query }));

    expect(asked()).toEqual(WHOLE_SCHOOL);
    expect(mockPrisma.academicTerm.findFirst.mock.calls[0][0].where).toEqual({ schoolId: 7, isActive: true });
  });

  it("refuses a request with no school, without asking the database anything", async () => {
    const { status, body, next } = await run({ schoolId: undefined, campusIds: null, query: {} });

    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "School ID is required" });
    expect(next).not.toHaveBeenCalled();
    for (const query of allQueries) expect(query).not.toHaveBeenCalled();
  });
});

describe("getSchemeOfWorkStats: the campuses", () => {
  it("narrows both lists to a restricted sub-admin's campuses", async () => {
    await run(campusAdmin([1, 2]));

    expect(asked()).toEqual(onlyCampuses([1, 2]));
  });

  it("puts no campus filter anywhere for an admin who works in every campus", async () => {
    await run(headAdmin());

    expect(JSON.stringify(asked())).not.toContain("campusId");
  });

  it("takes the campuses from the admin, never from a campus named in the query string", async () => {
    await run(campusAdmin([1, 2], { query: { campusId: "41" } }));

    expect(asked()).toEqual(onlyCampuses([1, 2]));
    expect(JSON.stringify(asked())).not.toContain("41");
  });

  it("keeps the filter for an admin restricted to no campus at all, so they count nothing instead of everything", async () => {
    await run(campusAdmin([]));

    expect(asked()).toEqual(onlyCampuses([]));
    expect(JSON.stringify(asked())).toContain('"in":[]');
  });

  it("narrows the schemes exactly as the scheme list does, by the admin's class scope", async () => {
    // GET /scheme-of-work hands listSchemesOfWork campusScope.classWhere(req) and filters on `class`.
    const req = campusAdmin([1, 2]);

    await run(req);

    expect(mockPrisma.schemeOfWork.findMany.mock.calls[0][0].where.class).toEqual(campusScope.classWhere(req));
  });
});

describe("getSchemeOfWorkStats: when the database fails", () => {
  const queries: Array<[name: string, query: jest.Mock]> = [
    ["looking up the active term", mockPrisma.academicTerm.findFirst],
    ["listing the class + subject slots", mockPrisma.classSubject.findMany],
    ["listing the schemes of work", mockPrisma.schemeOfWork.findMany],
  ];

  it.each(queries)("hands the error to next, and sends no answer, when %s fails", async (_name, query) => {
    const failure = new Error("connection lost");
    query.mockRejectedValue(failure);

    const { res, next } = await run(headAdmin());

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(failure);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});

export {};
