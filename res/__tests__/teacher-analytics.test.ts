// Student Analytics on the teacher portal. A teacher sees the subjects they teach in a class and
// nothing else, each read at its latest published term so that a student is counted once. It used
// to add up every subject of the class across every term: a subject teacher saw other teachers'
// subjects, and a class of 7 with two terms published showed 14 "students" in a subject.
jest.mock("../util/prisma", () => ({
  teacherAssignment: { findMany: jest.fn() },
  publishedResult: { findMany: jest.fn() },
  student: { findMany: jest.fn() },
}));

import prisma from "../util/prisma";
import { TeacherAnalyticsService } from "../Services/teacher/TeacherAnalyticsService";
import { TeacherAnalyticsController } from "../controller/teacher/TeacherAnalyticsController";

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const STAFF = 9;
const CLASS = 3;
const MATHS = 1;
const ENGLISH = 2;
const HISTORY = 5; // taught in the same class by somebody else

const SESSION = { name: "2025/2026", createdAt: new Date("2025-09-01") };
const TERM_1 = { name: "First Term", createdAt: new Date("2025-09-01") };
const TERM_2 = { name: "Second Term", createdAt: new Date("2026-01-05") };

const ADA = 11;
const BOLA = 12;
const CHIDI = 13;
const MOVED = 99; // has a published row, but is no longer in the class

type Row = { studentId: number; total: number; grade?: string | null };
const publication = (subjectId: number, termId: number, rows: Row[]) => ({
  subjectId,
  academicSessionId: 5,
  termId,
  academicSession: SESSION,
  term: termId === 1 ? TERM_1 : TERM_2,
  rows: rows.map((r) => ({ grade: null, ...r })),
});

const teaches = (...subjects: Array<{ id: number; name: string } | null>) =>
  db.teacherAssignment.findMany.mockResolvedValue(subjects.map((subject) => ({ subject })));

const service = new TeacherAnalyticsService();
const scope = { staffId: STAFF, classId: CLASS };

beforeEach(() => {
  jest.clearAllMocks();

  teaches({ id: MATHS, name: "Mathematics" }, { id: ENGLISH, name: "English" });

  db.student.findMany.mockResolvedValue([
    { id: ADA, name: "Ada", surname: "Obi", class: { name: "JSS 1", customName: null } },
    { id: BOLA, name: "Bola", surname: "Ade", class: { name: "JSS 1", customName: null } },
    { id: CHIDI, name: "Chidi", surname: "Eze", class: { name: "JSS 1", customName: null } },
  ]);

  // Oldest term first on purpose: the service has to find the latest one itself, whatever order
  // the database hands them over in.
  db.publishedResult.findMany.mockResolvedValue([
    publication(MATHS, 1, [
      { studentId: ADA, total: 60 },
      { studentId: BOLA, total: 45 },
      { studentId: CHIDI, total: 55 },
    ]),
    publication(MATHS, 2, [
      { studentId: ADA, total: 80, grade: "A" },
      { studentId: BOLA, total: 30, grade: "F" },
      { studentId: CHIDI, total: 55, grade: "C" },
      { studentId: MOVED, total: 10, grade: "F" },
    ]),
    publication(ENGLISH, 1, [
      { studentId: ADA, total: 70 },
      { studentId: BOLA, total: 50 },
      { studentId: CHIDI, total: 35 },
    ]),
  ]);
});

describe("which results a teacher is shown", () => {
  it("asks only for the subjects the teacher teaches in the class", async () => {
    await service.getOverview(scope);

    expect(db.teacherAssignment.findMany.mock.calls[0][0].where).toEqual({ staffId: STAFF, classId: CLASS });
    expect(db.publishedResult.findMany.mock.calls[0][0].where).toEqual({
      classId: CLASS,
      subjectId: { in: [MATHS, ENGLISH] },
    });
  });

  it("narrows to one subject when asked", async () => {
    await service.getOverview({ ...scope, subjectId: ENGLISH });

    expect(db.publishedResult.findMany.mock.calls[0][0].where.subjectId).toEqual({ in: [ENGLISH] });
  });

  it("refuses a subject the teacher does not teach in the class", async () => {
    await expect(service.getOverview({ ...scope, subjectId: HISTORY })).rejects.toThrow("do not teach this subject");
    expect(db.publishedResult.findMany).not.toHaveBeenCalled();
  });

  it("refuses a class the teacher is not assigned to", async () => {
    teaches();

    await expect(service.getOverview(scope)).rejects.toThrow("not assigned to this class");
  });

  it("has nothing to show a teacher who has the class but no subject in it", async () => {
    teaches(null);

    expect(await service.getSubjectFailureRates(scope)).toEqual([]);
    expect(await service.getOverview(scope)).toMatchObject({ totalStudents: 0, subjectCount: 0, failRate: 0 });
    expect(db.publishedResult.findMany).not.toHaveBeenCalled();
  });

  it("counts only active students who are in the class today", async () => {
    const rates = await service.getSubjectFailureRates({ ...scope, subjectId: MATHS });

    expect(db.student.findMany.mock.calls[0][0].where).toEqual({ classId: CLASS, status: "active" });
    // The student who moved has a row in the publication, and is not one of the three.
    expect(rates[0].totalStudents).toBe(3);
    expect(rates[0].failing.map((f: { name: string }) => f.name)).toEqual(["Bola Ade"]);
  });
});

describe("subject failure rates", () => {
  it("reads each subject at its latest term, so a student is counted once", async () => {
    const rates = await service.getSubjectFailureRates(scope);

    expect(rates).toEqual([
      {
        subjectId: ENGLISH,
        subject: "English",
        period: "First Term, 2025/2026",
        totalStudents: 3,
        failedStudents: 1,
        failureRate: 33.3,
        failing: [{ id: CHIDI, name: "Chidi Eze", score: 35 }],
      },
      {
        subjectId: MATHS,
        subject: "Mathematics",
        // Second Term, not both terms added together (which would be 6 "students").
        period: "Second Term, 2025/2026",
        totalStudents: 3,
        failedStudents: 1,
        failureRate: 33.3,
        failing: [{ id: BOLA, name: "Bola Ade", score: 30 }],
      },
    ]);
  });

  it("keeps a subject with nothing published, with no students", async () => {
    teaches({ id: MATHS, name: "Mathematics" }, { id: 7, name: "Civic Education" });

    const rates = await service.getSubjectFailureRates(scope);

    expect(rates.find((r: { subject: string }) => r.subject === "Civic Education")).toMatchObject({
      period: null,
      totalStudents: 0,
      failedStudents: 0,
      failureRate: 0,
    });
  });

  it("does not take a re-published older term for the newest", async () => {
    // First Term was published again after Second Term, as when an admin re-publishes it to fix a
    // score. It is still the older term: what counts is when the term happened.
    db.publishedResult.findMany.mockResolvedValue([
      { ...publication(MATHS, 1, [{ studentId: ADA, total: 20 }]), publishedAt: new Date("2026-04-01") },
      { ...publication(MATHS, 2, [{ studentId: ADA, total: 80 }]), publishedAt: new Date("2026-03-01") },
    ]);

    const [maths] = await service.getSubjectFailureRates({ ...scope, subjectId: MATHS });

    expect(maths).toMatchObject({ period: "Second Term, 2025/2026", failedStudents: 0 });
  });
});

describe("overview", () => {
  it("adds up the teacher's own subjects", async () => {
    // Six results: Maths 80, 30, 55 and English 70, 50, 35. Two are below 40.
    expect(await service.getOverview(scope)).toEqual({
      totalStudents: 3,
      averageClassScore: 53.3,
      passRate: 66.7,
      failRate: 33.3,
      totalResults: 6,
      passedResults: 4,
      failingStudents: 2,
      passMark: 40,
      subjectCount: 2,
      subjectsWithResults: 2,
      periods: ["First Term, 2025/2026", "Second Term, 2025/2026"],
    });
  });

  it("does not report a 100% fail rate when nothing is published", async () => {
    db.publishedResult.findMany.mockResolvedValue([]);

    expect(await service.getOverview(scope)).toMatchObject({
      totalStudents: 0,
      averageClassScore: 0,
      passRate: 0,
      failRate: 0,
      periods: [],
    });
  });
});

describe("best and at-risk students", () => {
  it("ranks by the average of the teacher's subjects, best first", async () => {
    const best = await service.getBestStudents(scope);

    expect(best.map((s: { name: string }) => s.name)).toEqual(["Ada Obi", "Chidi Eze", "Bola Ade"]);
    expect(best[0]).toMatchObject({ rank: 1, averageScore: 75, totalSubjects: 2, passedSubjects: 2, failedSubjects: [], grade: null });
  });

  it("lists as at risk only students who are failing, weakest first", async () => {
    const weak = await service.getWeakStudents(scope);

    // Ada passed both subjects, so she is not on the list at all.
    expect(weak.map((s: { name: string }) => s.name)).toEqual(["Bola Ade", "Chidi Eze"]);
    expect(weak[0]).toMatchObject({ rank: 3, averageScore: 40, failedSubjects: ["Mathematics"] });
    expect(weak[1]).toMatchObject({ rank: 2, averageScore: 45, failedSubjects: ["English"] });
  });

  it("has nobody at risk when everyone passed", async () => {
    expect(await service.getWeakStudents({ ...scope, subjectId: ENGLISH, limit: 1 })).toHaveLength(1);

    db.publishedResult.findMany.mockResolvedValue([publication(ENGLISH, 1, [{ studentId: ADA, total: 70 }])]);
    expect(await service.getWeakStudents({ ...scope, subjectId: ENGLISH })).toEqual([]);
  });

  it("compares this term with the one before, and says nothing when there is none", async () => {
    const maths = await service.getBestStudents({ ...scope, subjectId: MATHS });
    const trend = Object.fromEntries(maths.map((s: { name: string; trend: string | null }) => [s.name, s.trend]));
    // Ada 60 -> 80, Bola 45 -> 30, Chidi 55 -> 55.
    expect(trend).toEqual({ "Ada Obi": "up", "Bola Ade": "down", "Chidi Eze": "stable" });
    // One subject in view, so the grade it was given comes with it.
    expect(maths[0]).toMatchObject({ name: "Ada Obi", grade: "A", averageScore: 80 });

    // English has only one term published: no earlier result, so no trend.
    const english = await service.getBestStudents({ ...scope, subjectId: ENGLISH });
    expect(english.every((s: { trend: string | null }) => s.trend === null)).toBe(true);
  });

  it("returns as many students as asked for", async () => {
    expect(await service.getBestStudents({ ...scope, limit: 2 })).toHaveLength(2);
  });
});

describe("the endpoints", () => {
  const controller = new TeacherAnalyticsController();

  type Handler = (req: never, res: never, next: never) => Promise<unknown>;
  const call = async (handler: Handler, req: { staffId?: number; query: Record<string, string> }) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    await handler(req as never, res as never, next as never);
    return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
  };

  it("answers with the figures for the class and subject in the query", async () => {
    const { status, body } = await call(controller.getSubjectFailureRates, {
      staffId: STAFF,
      query: { classId: String(CLASS), subjectId: String(MATHS) },
    });

    expect(status).toBeUndefined(); // a plain 200
    expect(body.success).toBe(true);
    expect(body.data.map((r: { subject: string }) => r.subject)).toEqual(["Mathematics"]);
  });

  it("needs a signed-in teacher and a class", async () => {
    expect((await call(controller.getOverview, { query: { classId: "3" } })).status).toBe(401);
    expect((await call(controller.getOverview, { staffId: STAFF, query: {} })).status).toBe(400);
    expect((await call(controller.getOverview, { staffId: STAFF, query: { classId: "abc" } })).status).toBe(400);
    expect((await call(controller.getOverview, { staffId: STAFF, query: { classId: "3", subjectId: "x" } })).status).toBe(400);
    expect(db.teacherAssignment.findMany).not.toHaveBeenCalled();
  });

  it("answers 403, not 500, for a class or subject that is not the teacher's", async () => {
    const other = await call(controller.getBestStudents, { staffId: STAFF, query: { classId: "3", subjectId: String(HISTORY) } });
    expect(other.status).toBe(403);
    expect(other.body.message).toContain("do not teach this subject");

    teaches();
    const notMine = await call(controller.getWeakStudents, { staffId: STAFF, query: { classId: "3" } });
    expect(notMine.status).toBe(403);
    expect(notMine.next).not.toHaveBeenCalled();
  });

  it("passes the limit on, and caps a huge one", async () => {
    const two = await call(controller.getBestStudents, { staffId: STAFF, query: { classId: "3", limit: "2" } });
    expect(two.body.data).toHaveLength(2);

    const spy = jest.spyOn(TeacherAnalyticsService.prototype, "getBestStudents");
    await call(controller.getBestStudents, { staffId: STAFF, query: { classId: "3", limit: "9999" } });
    expect(spy.mock.calls[0][0]).toMatchObject({ limit: 50 });
    spy.mockRestore();
  });
});
