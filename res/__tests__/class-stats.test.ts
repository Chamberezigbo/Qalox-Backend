// The totals above the Classes page: the classes and class groups an admin manages, and how many of
// them still have no class teacher. That last number is the one the Generate Result banner prints, so
// it comes from the very same function and the two screens cannot disagree.
const mockPrisma = {
  class: { count: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
  classGroup: { count: jest.fn(), findMany: jest.fn() },
  student: { groupBy: jest.fn() },
  academicSession: { findFirst: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../util/notify", () => ({ createNotification: jest.fn() }));
jest.mock("../util/sendPdf", () => ({ sendPdf: jest.fn() }));
jest.mock("../util/reportCardPdf", () => ({ buildReportCardsPdf: jest.fn(), buildBroadsheetPdf: jest.fn() }));

const Workflow = require("../Services/ResultWorkflowService");
const classes = require("../controller/admin/ClassController");
const submissions = require("../controller/admin/ClassSubmissionController");

const SCHOOL = 7;

type Req = { schoolId: number; campusIds: number[] | null; query: Record<string, string>; params: object; body: object };
const unrestricted = (over: Partial<Req> = {}): Req => ({ schoolId: SCHOOL, campusIds: null, query: {}, params: {}, body: {}, ...over });
const restricted = (campusIds: number[], over: Partial<Req> = {}): Req => unrestricted({ campusIds, ...over });

type Handler = (req: Req, res: object, next: jest.Mock) => Promise<void>;
const run = async (handler: Handler, req: Req) => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler(req, res, next);
  return { res, next, status: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0]?.[0] };
};
const getStats = (req: Req) => run(classes.getClassStats, req);

afterEach(() => {
  jest.restoreAllMocks();
});

describe("getClassStats", () => {
  // One entry as the real function returns it: one per class OR class group without a class teacher.
  const entry = (id: number, classGroupId = 0) => ({ id, classGroupId, name: `Class ${id}`, customName: null, groupName: null, campus: null });

  beforeEach(() => {
    jest.resetAllMocks();
    mockPrisma.class.count.mockResolvedValue(12);
    mockPrisma.classGroup.count.mockResolvedValue(5);
    jest.spyOn(Workflow, "classesWithoutClassTeacher").mockResolvedValue([entry(1), entry(2), entry(3)]);
  });

  it("answers 200 with { success: true, data: { total, groups, withoutClassTeacher } } and nothing else", async () => {
    const { status, body, next } = await getStats(unrestricted());

    expect(status).toBe(200);
    expect(body).toStrictEqual({ success: true, data: { total: 12, groups: 5, withoutClassTeacher: 3 } });
    expect(next).not.toHaveBeenCalled();
  });

  describe("withoutClassTeacher", () => {
    it.each([[0], [1], [4], [37]])("is exactly the length of what classesWithoutClassTeacher returns (%i)", async (length) => {
      jest.spyOn(Workflow, "classesWithoutClassTeacher").mockResolvedValue(Array.from({ length }, (_, i) => entry(i + 1)));

      const { body } = await getStats(unrestricted());

      expect(body.data.withoutClassTeacher).toBe(length);
    });

    it("counts each entry: a class and its groups lacking a teacher are one each, as the banner counts them", async () => {
      // Class 9 has no class teacher itself, and neither of its groups (4 and 5) has one: three entries, one class.
      jest.spyOn(Workflow, "classesWithoutClassTeacher").mockResolvedValue([entry(9, 0), entry(9, 4), entry(9, 5)]);

      const { body } = await getStats(unrestricted());

      expect(body.data.withoutClassTeacher).toBe(3);
    });

    it("calls that function once, for this school and no class scope, for an admin with no restriction", async () => {
      await getStats(unrestricted());

      expect(Workflow.classesWithoutClassTeacher).toHaveBeenCalledTimes(1);
      expect(Workflow.classesWithoutClassTeacher).toHaveBeenCalledWith({ schoolId: SCHOOL, classScope: {} });
    });

    it("calls it with a restricted admin's campuses as the class scope", async () => {
      await getStats(restricted([1, 2]));

      expect(Workflow.classesWithoutClassTeacher).toHaveBeenCalledWith({
        schoolId: SCHOOL,
        classScope: { campusId: { in: [1, 2] } },
      });
    });
  });

  describe("school and campus scope", () => {
    it("counts every class and group of the school, and adds no campus filter, for an admin with no restriction", async () => {
      await getStats(unrestricted());

      expect(mockPrisma.class.count).toHaveBeenCalledWith({ where: { schoolId: SCHOOL } });
      expect(mockPrisma.classGroup.count).toHaveBeenCalledWith({ where: { class: { schoolId: SCHOOL } } });
    });

    it("counts only the classes and groups of a restricted admin's campuses", async () => {
      await getStats(restricted([1, 2]));

      const inScope = { AND: [{ schoolId: SCHOOL }, { campusId: { in: [1, 2] } }] };
      expect(mockPrisma.class.count).toHaveBeenCalledWith({ where: inScope });
      // A group is in scope through its class.
      expect(mockPrisma.classGroup.count).toHaveBeenCalledWith({ where: { class: inScope } });
    });

    it("counts the same classes the Classes list shows", async () => {
      mockPrisma.class.findMany.mockResolvedValue([]);
      const req = restricted([1, 2]);

      await run(classes.getAllClasses, req);
      await getStats(req);

      expect(mockPrisma.class.count.mock.calls[0][0].where).toStrictEqual(mockPrisma.class.findMany.mock.calls[0][0].where);
    });

    it("counts the same groups the Groups list pages through", async () => {
      mockPrisma.classGroup.findMany.mockResolvedValue([]);
      const req = restricted([1, 2]);

      await run(classes.getClassGroups, req);
      await getStats(req);

      // getClassGroups counts first, for its pagination total; the stats count is the next call.
      const listed = mockPrisma.classGroup.count.mock.calls[0][0].where;
      const counted = mockPrisma.classGroup.count.mock.calls[1][0].where;
      expect(counted).toStrictEqual(listed);
    });

    it("takes no scope from the query string: a campus or name there changes nothing, and is not refused", async () => {
      const query = { campusId: "9", name: "JSS", schoolId: "99" };

      const free = await getStats(unrestricted({ query }));
      const bound = await getStats(restricted([1, 2], { query }));

      expect(free.status).toBe(200);
      expect(bound.status).toBe(200);
      expect(bound.next).not.toHaveBeenCalled();
      expect(mockPrisma.class.count.mock.calls[0][0].where).toStrictEqual({ schoolId: SCHOOL });
      expect(mockPrisma.class.count.mock.calls[1][0].where).toStrictEqual({
        AND: [{ schoolId: SCHOOL }, { campusId: { in: [1, 2] } }],
      });
      expect(Workflow.classesWithoutClassTeacher).toHaveBeenNthCalledWith(1, { schoolId: SCHOOL, classScope: {} });
      expect(Workflow.classesWithoutClassTeacher).toHaveBeenNthCalledWith(2, {
        schoolId: SCHOOL,
        classScope: { campusId: { in: [1, 2] } },
      });
    });
  });

  describe("when something fails", () => {
    it("hands a failing count to the error handler and sends no answer", async () => {
      const failure = new Error("db down");
      mockPrisma.class.count.mockRejectedValue(failure);

      const { res, next } = await getStats(unrestricted());

      expect(next).toHaveBeenCalledWith(failure);
      expect(res.json).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it("hands a failing group count to the error handler", async () => {
      const failure = new Error("groups unavailable");
      mockPrisma.classGroup.count.mockRejectedValue(failure);

      const { res, next } = await getStats(unrestricted());

      expect(next).toHaveBeenCalledWith(failure);
      expect(res.json).not.toHaveBeenCalled();
    });

    it("hands a failure of the class-teacher check to the error handler, instead of answering with a partial count", async () => {
      const failure = new Error("class teacher check failed");
      jest.spyOn(Workflow, "classesWithoutClassTeacher").mockRejectedValue(failure);

      const { res, next } = await getStats(unrestricted());

      expect(next).toHaveBeenCalledWith(failure);
      expect(res.json).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });
});

describe("agreement with the Generate Result banner", () => {
  // A small school, as the database holds it. A class with groups has a class teacher per group; its
  // own teacher only covers the students who are in no group.
  type Group = { id: number; name: string; staffId: number | null };
  type FakeClass = {
    id: number;
    name: string;
    campusId: number;
    staffId: number | null;
    groups: Group[];
    students: { classGroupId: number | null; count: number }[];
  };
  const SCHOOL_CLASSES: FakeClass[] = [
    // No groups, no class teacher: 1 entry.
    { id: 1, name: "JSS 1", campusId: 1, staffId: null, groups: [], students: [{ classGroupId: null, count: 10 }] },
    // Group A has a teacher, group B has none: 1 entry (group B).
    {
      id: 2, name: "JSS 2", campusId: 1, staffId: 50,
      groups: [{ id: 21, name: "A", staffId: 61 }, { id: 22, name: "B", staffId: null }],
      students: [{ classGroupId: 21, count: 5 }, { classGroupId: 22, count: 5 }],
    },
    // Group A has none, group B has one, and four students are in no group while the class has no teacher: 2 entries.
    {
      id: 3, name: "SS 1", campusId: 2, staffId: null,
      groups: [{ id: 31, name: "A", staffId: null }, { id: 32, name: "B", staffId: 62 }],
      students: [{ classGroupId: 31, count: 3 }, { classGroupId: 32, count: 3 }, { classGroupId: null, count: 4 }],
    },
    // Has a class teacher: no entry.
    { id: 4, name: "SS 2", campusId: 2, staffId: 51, groups: [], students: [{ classGroupId: null, count: 8 }] },
  ];

  type Where = { id?: number; classId?: number; campusId?: { in: number[] }; AND?: Where[]; class?: Where };
  // The campuses a `where` limits to: directly, or inside withScope's AND. Null means no limit.
  const campusesOf = (where: Where): number[] | null => {
    for (const part of where.AND ?? [where]) if (part.campusId) return part.campusId.in;
    return null;
  };
  const classesIn = (where: Where) => {
    const campuses = campusesOf(where);
    return SCHOOL_CLASSES.filter((c) => !campuses || campuses.includes(c.campusId));
  };
  const byId = (id?: number) => SCHOOL_CLASSES.find((c) => c.id === id);

  const useDatabase = (activeSession: { id: number } | null) => {
    jest.resetAllMocks();
    mockPrisma.academicSession.findFirst.mockResolvedValue(activeSession);
    mockPrisma.class.findMany.mockImplementation(async ({ where }: { where: Where }) =>
      classesIn(where).map((c) => ({ id: c.id, name: c.name, customName: null, campus: { name: `Campus ${c.campusId}` } }))
    );
    mockPrisma.class.findFirst.mockImplementation(async ({ where }: { where: Where }) => {
      const found = byId(where.id);
      return found ? { staffId: found.staffId } : null;
    });
    mockPrisma.classGroup.findMany.mockImplementation(async ({ where }: { where: Where }) => byId(where.classId)?.groups ?? []);
    mockPrisma.student.groupBy.mockImplementation(async ({ where }: { where: Where }) =>
      (byId(where.classId)?.students ?? []).map((s) => ({ classGroupId: s.classGroupId, _count: { _all: s.count } }))
    );
    mockPrisma.class.count.mockImplementation(async ({ where }: { where: Where }) => classesIn(where).length);
    mockPrisma.classGroup.count.mockImplementation(async ({ where }: { where: Where }) =>
      classesIn(where.class ?? {}).reduce((n, c) => n + c.groups.length, 0)
    );
  };

  const banner = async (req: Req) => (await run(submissions.classesWithoutTeacher, req)).body.data as unknown[];

  describe("with an active session (each class's groups and students decide)", () => {
    beforeEach(() => useDatabase({ id: 4 }));

    it.each([
      ["no restriction", null, { total: 4, groups: 4, withoutClassTeacher: 4 }],
      ["campus 1", [1], { total: 2, groups: 2, withoutClassTeacher: 2 }],
      ["campus 2", [2], { total: 2, groups: 2, withoutClassTeacher: 2 }],
      ["both campuses", [1, 2], { total: 4, groups: 4, withoutClassTeacher: 4 }],
      ["a campus with no class", [9], { total: 0, groups: 0, withoutClassTeacher: 0 }],
      ["no campus at all", [], { total: 0, groups: 0, withoutClassTeacher: 0 }],
    ])("prints the number the banner prints (%s)", async (_scope, campusIds, expected) => {
      const req = campusIds ? restricted(campusIds) : unrestricted();

      const { body } = await getStats(req);
      const entries = await banner(req);

      expect(body.data).toStrictEqual(expected);
      expect(entries).toHaveLength(expected.withoutClassTeacher);
      expect(body.data.withoutClassTeacher).toBe(entries.length);
    });

    it("lists a class once per class or group that lacks a teacher, which is what both screens count", async () => {
      const entries = (await banner(unrestricted())) as { id: number; groupName: string | null }[];

      expect(entries.map((e) => `${e.id}:${e.groupName ?? "-"}`).sort()).toEqual(["1:-", "2:B", "3:-", "3:A"]);
    });
  });

  describe("with no active session (only each class's own teacher can be checked)", () => {
    beforeEach(() => useDatabase(null));

    it.each([
      ["no restriction", null, 2],
      ["campus 1", [1], 1],
      ["campus 2", [2], 1],
    ])("still prints the number the banner prints (%s)", async (_scope, campusIds, expected) => {
      const req = campusIds ? restricted(campusIds) : unrestricted();

      const { body } = await getStats(req);
      const entries = await banner(req);

      expect(body.data.withoutClassTeacher).toBe(expected);
      expect(entries).toHaveLength(expected);
    });
  });
});

export {};
