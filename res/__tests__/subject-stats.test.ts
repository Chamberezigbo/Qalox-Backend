// The numbers above the Subjects page: classes with no subject, subjects no class uses, and class +
// subject pairs nobody is assigned to teach. Counts only, and only for the admin's own school and
// campuses. The last one is an anti-join Prisma cannot express, so the handler answers it from two
// lean lists; its fixture is built by hand, with a row for every case that has to be told apart.
//
// The `where`s below are typed with Prisma's own input types, so a relation name or filter the
// generated client does not know (the relation on Class is `ClassSubject`, capital C) fails to
// compile here instead of being found out against a real database.
import type { Prisma } from "@prisma/client";

const mockPrisma = {
  class: { count: jest.fn() },
  subject: { count: jest.fn() },
  classSubject: { findMany: jest.fn() },
  teacherAssignment: { findMany: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);

const { getSubjectStats } = require("../controller/admin/SubjectController");

type Req = { schoolId?: number; campusIds?: number[] | null; query?: Record<string, string> };

const run = async (req: Req) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getSubjectStats(req, res, next);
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

// What the four queries filter on, as the handler sent them.
type Asked = {
  classesWithoutSubjects: Prisma.ClassWhereInput;
  unassignedSubjects: Prisma.SubjectWhereInput;
  pairs: Prisma.ClassSubjectWhereInput;
  assignments: Prisma.TeacherAssignmentWhereInput;
};
const asked = (): Asked => ({
  classesWithoutSubjects: mockPrisma.class.count.mock.calls[0][0].where,
  unassignedSubjects: mockPrisma.subject.count.mock.calls[0][0].where,
  pairs: mockPrisma.classSubject.findMany.mock.calls[0][0].where,
  assignments: mockPrisma.teacherAssignment.findMany.mock.calls[0][0].where,
});

// School 7 and nothing else: the whole school, for an admin who is not limited to campuses.
const WHOLE_SCHOOL: Asked = {
  classesWithoutSubjects: { schoolId: 7, ClassSubject: { none: {} } },
  unassignedSubjects: { schoolId: 7, classSubjects: { none: {} } },
  pairs: { class: { schoolId: 7 } },
  // TeacherAssignment has no school of its own: it belongs to one through its class.
  assignments: { classId: { not: null }, subjectId: { not: null }, class: { schoolId: 7 } },
};

// The same questions for a sub-admin who was given only these campuses.
const onlyCampuses = (campusIds: number[]): Asked => {
  const campus = { campusId: { in: campusIds } };
  return {
    classesWithoutSubjects: { AND: [{ schoolId: 7, ClassSubject: { none: {} } }, campus] },
    unassignedSubjects: { AND: [{ schoolId: 7, classSubjects: { none: {} } }, campus] },
    pairs: { class: { AND: [{ schoolId: 7 }, campus] } },
    assignments: { classId: { not: null }, subjectId: { not: null }, class: { AND: [{ schoolId: 7 }, campus] } },
  };
};

const everyQuery = [
  mockPrisma.class.count,
  mockPrisma.subject.count,
  mockPrisma.classSubject.findMany,
  mockPrisma.teacherAssignment.findMany,
];

type Pair = { classId: number | null; subjectId: number | null };
const pair = (classId: number | null, subjectId: number | null): Pair => ({ classId, subjectId });

// Classes 1-3 are JSS 1-3; subjects 10-12 are Maths, English and Physics.
const LINKED = [pair(1, 10), pair(1, 11), pair(2, 10), pair(2, 11), pair(3, 12)];
const ASSIGNED = [
  pair(1, 10), //                     Maths in JSS 1: has a teacher
  pair(2, 10), pair(2, 10), //        Maths in JSS 2: has a teacher, two of them, and counts once
  pair(null, 11), //                  English, in no class: says nothing about English in JSS 1
  pair(2, null), //                   JSS 2, with no subject: says nothing about English in JSS 2
  pair(1, 12), pair(3, 10), //        pairs nobody linked: Physics in JSS 1, Maths in JSS 3
];
// So the pairs with no teacher are English in JSS 1, English in JSS 2 and Physics in JSS 3.
const LINKED_WITHOUT_TEACHER = 3;

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.class.count.mockResolvedValue(0);
  mockPrisma.subject.count.mockResolvedValue(0);
  mockPrisma.classSubject.findMany.mockResolvedValue([]);
  mockPrisma.teacherAssignment.findMany.mockResolvedValue([]);
});

describe("getSubjectStats: the answer", () => {
  it("is the three counts, each from its own question", async () => {
    mockPrisma.class.count.mockResolvedValue(4);
    mockPrisma.subject.count.mockResolvedValue(2);
    mockPrisma.classSubject.findMany.mockResolvedValue(LINKED);
    mockPrisma.teacherAssignment.findMany.mockResolvedValue(ASSIGNED);

    const { status, body, next } = await run(headAdmin());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: { classesWithoutSubjects: 4, unassignedSubjects: 2, classSubjectsWithoutTeacher: LINKED_WITHOUT_TEACHER },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("is all zeros for a school with nothing set up yet", async () => {
    const { status, body } = await run(headAdmin());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: { classesWithoutSubjects: 0, unassignedSubjects: 0, classSubjectsWithoutTeacher: 0 },
    });
  });

  it("asks for counts and bare id lists, and loads no class, subject or teacher rows", async () => {
    await run(headAdmin());

    expect(mockPrisma.class.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.subject.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.classSubject.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.teacherAssignment.findMany).toHaveBeenCalledTimes(1);
    for (const list of [mockPrisma.classSubject.findMany, mockPrisma.teacherAssignment.findMany]) {
      const query = list.mock.calls[0][0];
      expect(query.select).toEqual({ classId: true, subjectId: true });
      expect(query).not.toHaveProperty("include");
    }
  });

  it("asks all four questions together instead of one after another", async () => {
    const started: string[] = [];
    const release: Array<() => void> = [];
    // An answer that only arrives when released: nothing can finish until every question is out.
    const held = (name: string, answer: unknown) => () =>
      new Promise((resolve) => {
        started.push(name);
        release.push(() => resolve(answer));
      });
    mockPrisma.class.count.mockImplementation(held("classes", 0));
    mockPrisma.subject.count.mockImplementation(held("subjects", 0));
    mockPrisma.classSubject.findMany.mockImplementation(held("pairs", []));
    mockPrisma.teacherAssignment.findMany.mockImplementation(held("assignments", []));

    const done = run(headAdmin());
    await new Promise((resolve) => setImmediate(resolve));
    expect(started.sort()).toEqual(["assignments", "classes", "pairs", "subjects"]);

    release.forEach((answer) => answer());
    expect((await done).status).toBe(200);
  });
});

describe("getSubjectStats: the school", () => {
  it("looks only inside the signed-in admin's school, and reaches teachers through their class", async () => {
    await run(headAdmin());

    expect(asked()).toEqual(WHOLE_SCHOOL);
  });

  it("uses whichever school the request carries", async () => {
    await run(headAdmin({ schoolId: 9 }));

    const sent = JSON.stringify(asked());
    expect(sent).toContain('"schoolId":9');
    expect(sent).not.toContain('"schoolId":7');
  });

  it("ignores a school or campus named in the query string", async () => {
    await run(headAdmin({ query: { schoolId: "99", campusId: "3" } }));

    expect(asked()).toEqual(WHOLE_SCHOOL);
  });

  it("refuses a request with no school, without asking the database anything", async () => {
    const { status, body, next } = await run({ schoolId: undefined, campusIds: null, query: {} });

    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "School ID is required" });
    expect(next).not.toHaveBeenCalled();
    for (const query of everyQuery) expect(query).not.toHaveBeenCalled();
  });
});

describe("getSubjectStats: the campuses", () => {
  it("narrows all four questions to a restricted sub-admin's campuses", async () => {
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
});

describe("getSubjectStats: class + subject pairs with no teacher", () => {
  const withoutTeacher = async (linked: Pair[], assigned: Pair[]) => {
    mockPrisma.classSubject.findMany.mockResolvedValue(linked);
    mockPrisma.teacherAssignment.findMany.mockResolvedValue(assigned);
    const { body } = await run(headAdmin());
    return body.data.classSubjectsWithoutTeacher;
  };

  it("counts exactly the pairs no teacher is assigned to, whatever else is on file", async () => {
    expect(await withoutTeacher(LINKED, ASSIGNED)).toBe(LINKED_WITHOUT_TEACHER);
  });

  type Case = [name: string, linked: Pair[], assigned: Pair[], without: number];
  const cases: Case[] = [
    ["a pair a teacher takes is not counted", [pair(1, 10)], [pair(1, 10)], 0],
    ["a pair nobody takes is counted", [pair(1, 10)], [], 1],
    ["two teachers on one pair cover it once, and cover no other pair", [pair(1, 10), pair(1, 11)], [pair(1, 10), pair(1, 10)], 1],
    ["the same subject taught in another class does not cover this class", [pair(1, 10)], [pair(2, 10)], 1],
    ["another subject taught in this class does not cover this subject", [pair(1, 10)], [pair(1, 11)], 1],
    ["an assignment with no class covers nothing", [pair(1, 10)], [pair(null, 10)], 1],
    ["an assignment with no subject covers nothing", [pair(1, 10)], [pair(1, null)], 1],
    ["assignments for pairs that are not linked change nothing", [pair(1, 10)], [pair(5, 50), pair(1, 10)], 0],
    ["no assignments at all leaves every pair without a teacher", [pair(1, 10), pair(1, 11), pair(2, 10)], [], 3],
    ["no linked pairs means none lacks a teacher, whoever is assigned", [], [pair(1, 10), pair(2, 11)], 0],
  ];
  it.each(cases)("%s", async (_name, linked, assigned, without) => {
    expect(await withoutTeacher(linked, assigned)).toBe(without);
  });

  it("leaves assignments with no class or no subject out of the question it asks", async () => {
    await run(headAdmin());

    const where = mockPrisma.teacherAssignment.findMany.mock.calls[0][0].where;
    expect(where.classId).toEqual({ not: null });
    expect(where.subjectId).toEqual({ not: null });
  });
});

describe("getSubjectStats: when the database fails", () => {
  const queries: Array<[name: string, query: jest.Mock]> = [
    ["counting classes with no subject", mockPrisma.class.count],
    ["counting subjects no class uses", mockPrisma.subject.count],
    ["listing the class + subject pairs", mockPrisma.classSubject.findMany],
    ["listing the teacher assignments", mockPrisma.teacherAssignment.findMany],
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
