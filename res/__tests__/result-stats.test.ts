// The totals above the Generate Result page: results waiting for the admin, returned, approved this
// term, and classes that cannot produce results for want of a grading scheme. They are counts only,
// scoped to the school and, for a campus-restricted admin, to the campuses they were given.
const mockPrisma = {
  class: { findMany: jest.fn(), count: jest.fn() },
  academicTerm: { findFirst: jest.fn() },
  academicSession: { findFirst: jest.fn() },
  classCompilation: { groupBy: jest.fn(), count: jest.fn(), findMany: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../util/notify", () => ({ createNotification: jest.fn() }));
jest.mock("../util/sendPdf", () => ({ sendPdf: jest.fn() }));
jest.mock("../util/reportCardPdf", () => ({ buildReportCardsPdf: jest.fn(), buildBroadsheetPdf: jest.fn() }));

const Workflow = require("../Services/ResultWorkflowService");
const controller = require("../controller/admin/ClassSubmissionController");

const SCHOOL = 5;
const COUNTS = {
  submitted: 4,
  returned: 2,
  approvedThisTerm: 9,
  classesWithoutGradingScheme: 5,
  term: { id: 3, name: "Second Term" },
};

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.academicTerm.findFirst.mockResolvedValue({ id: 3, name: "Second Term" });
  mockPrisma.academicSession.findFirst.mockResolvedValue({ id: 8 });
  mockPrisma.classCompilation.groupBy.mockResolvedValue([
    { status: "SUBMITTED", _count: { _all: 4 } },
    { status: "RETURNED", _count: { _all: 2 } },
  ]);
  mockPrisma.classCompilation.count.mockResolvedValue(9);
  mockPrisma.class.count.mockResolvedValue(5);
  mockPrisma.class.findMany.mockResolvedValue([]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("resultCounts", () => {
  it("answers with the four counts and the active term, and nothing else", async () => {
    expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toStrictEqual(COUNTS);
  });

  it("counts what is waiting and what was returned across every term, in one grouped query", async () => {
    await Workflow.resultCounts({ schoolId: SCHOOL });

    expect(mockPrisma.classCompilation.groupBy).toHaveBeenCalledTimes(1);
    // No term in the filter: a class sent in an earlier term still needs a decision.
    expect(mockPrisma.classCompilation.groupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: { schoolId: SCHOOL, status: { in: ["SUBMITTED", "RETURNED"] } },
      _count: { _all: true },
    });
  });

  it("reads a state that has no rows as zero", async () => {
    mockPrisma.classCompilation.groupBy.mockResolvedValue([{ status: "RETURNED", _count: { _all: 3 } }]);
    expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toMatchObject({ submitted: 0, returned: 3 });

    mockPrisma.classCompilation.groupBy.mockResolvedValue([]);
    expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toMatchObject({ submitted: 0, returned: 0 });
  });

  it("counts approvals of the active term only", async () => {
    await Workflow.resultCounts({ schoolId: SCHOOL });

    expect(mockPrisma.classCompilation.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.classCompilation.count).toHaveBeenCalledWith({
      where: { schoolId: SCHOOL, status: "APPROVED", termId: 3 },
    });
  });

  it("counts classes that have a subject and an active student this session but no grading scheme", async () => {
    await Workflow.resultCounts({ schoolId: SCHOOL });

    expect(mockPrisma.class.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.class.count).toHaveBeenCalledWith({
      where: {
        schoolId: SCHOOL,
        GradingSchemeClass: { none: {} },
        ClassSubject: { some: {} },
        students: { some: { academicSessionId: 8, status: "active" } },
      },
    });
  });

  it("asks which term and session are active for this school", async () => {
    await Workflow.resultCounts({ schoolId: SCHOOL });

    expect(mockPrisma.academicTerm.findFirst).toHaveBeenCalledWith({
      where: { schoolId: SCHOOL, isActive: true },
      select: { id: true, name: true },
    });
    expect(mockPrisma.academicSession.findFirst).toHaveBeenCalledWith({
      where: { schoolId: SCHOOL, isActive: true },
      select: { id: true },
    });
  });

  it("keeps a real zero as 0: only a missing term or session is null", async () => {
    mockPrisma.classCompilation.groupBy.mockResolvedValue([]);
    mockPrisma.classCompilation.count.mockResolvedValue(0);
    mockPrisma.class.count.mockResolvedValue(0);

    expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toStrictEqual({
      submitted: 0,
      returned: 0,
      approvedThisTerm: 0,
      classesWithoutGradingScheme: 0,
      term: { id: 3, name: "Second Term" },
    });
  });

  describe("with no active term", () => {
    beforeEach(() => {
      mockPrisma.academicTerm.findFirst.mockResolvedValue(null);
    });

    it("has no approved count and no term, and does not ask for one", async () => {
      const counts = await Workflow.resultCounts({ schoolId: SCHOOL });

      expect(counts.approvedThisTerm).toBeNull();
      expect(counts.term).toBeNull();
      expect(mockPrisma.classCompilation.count).not.toHaveBeenCalled();
    });

    it("still counts what is waiting, what was returned and the classes without a grading scheme", async () => {
      expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toMatchObject({
        submitted: 4,
        returned: 2,
        classesWithoutGradingScheme: 5,
      });
    });
  });

  describe("with no active session", () => {
    beforeEach(() => {
      mockPrisma.academicSession.findFirst.mockResolvedValue(null);
    });

    it("has no grading-scheme count, and does not count classes at all", async () => {
      const counts = await Workflow.resultCounts({ schoolId: SCHOOL });

      expect(counts.classesWithoutGradingScheme).toBeNull();
      expect(mockPrisma.class.count).not.toHaveBeenCalled();
    });

    it("still counts the queue and the approved results of the active term", async () => {
      expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toMatchObject({
        submitted: 4,
        returned: 2,
        approvedThisTerm: 9,
        term: { id: 3, name: "Second Term" },
      });
    });
  });

  it("is null for both when neither a term nor a session is active, and still counts the queue", async () => {
    mockPrisma.academicTerm.findFirst.mockResolvedValue(null);
    mockPrisma.academicSession.findFirst.mockResolvedValue(null);

    expect(await Workflow.resultCounts({ schoolId: SCHOOL })).toStrictEqual({
      submitted: 4,
      returned: 2,
      approvedThisTerm: null,
      classesWithoutGradingScheme: null,
      term: null,
    });
  });

  describe("school and campus scope", () => {
    const classScope = { campusId: { in: [2, 3] } };

    it("asks every question about this school only", async () => {
      await Workflow.resultCounts({ schoolId: SCHOOL });

      const asked = [
        mockPrisma.academicTerm.findFirst,
        mockPrisma.academicSession.findFirst,
        mockPrisma.classCompilation.groupBy,
        mockPrisma.classCompilation.count,
        mockPrisma.class.count,
      ].map((query) => query.mock.calls[0][0].where.schoolId);
      expect(asked).toEqual([SCHOOL, SCHOOL, SCHOOL, SCHOOL, SCHOOL]);
    });

    it("adds no class filter and looks no class up for an admin with no restriction", async () => {
      await Workflow.resultCounts({ schoolId: SCHOOL, classScope: {} });

      expect(mockPrisma.class.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.classCompilation.groupBy.mock.calls[0][0].where).not.toHaveProperty("classId");
      expect(mockPrisma.classCompilation.count.mock.calls[0][0].where).not.toHaveProperty("classId");
      expect(mockPrisma.class.count.mock.calls[0][0].where).not.toHaveProperty("campusId");
    });

    it("limits a restricted admin's results to the classes their campuses reach", async () => {
      mockPrisma.class.findMany.mockResolvedValue([{ id: 11 }, { id: 12 }]);

      await Workflow.resultCounts({ schoolId: SCHOOL, classScope });

      expect(mockPrisma.class.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.class.findMany).toHaveBeenCalledWith({
        where: { schoolId: SCHOOL, campusId: { in: [2, 3] } },
        select: { id: true },
      });
      expect(mockPrisma.classCompilation.groupBy.mock.calls[0][0].where).toStrictEqual({
        schoolId: SCHOOL,
        classId: { in: [11, 12] },
        status: { in: ["SUBMITTED", "RETURNED"] },
      });
      expect(mockPrisma.classCompilation.count.mock.calls[0][0].where).toStrictEqual({
        schoolId: SCHOOL,
        classId: { in: [11, 12] },
        status: "APPROVED",
        termId: 3,
      });
    });

    it("applies the campus scope to the classes without a grading scheme directly", async () => {
      mockPrisma.class.findMany.mockResolvedValue([{ id: 11 }]);

      await Workflow.resultCounts({ schoolId: SCHOOL, classScope });

      expect(mockPrisma.class.count.mock.calls[0][0].where).toStrictEqual({
        schoolId: SCHOOL,
        campusId: { in: [2, 3] },
        GradingSchemeClass: { none: {} },
        ClassSubject: { some: {} },
        students: { some: { academicSessionId: 8, status: "active" } },
      });
    });

    it("keeps an empty reach as a filter that matches nothing, never as no filter", async () => {
      // The restricted admin's campuses hold no class. Dropping `classId` here would show them the whole school.
      mockPrisma.class.findMany.mockResolvedValue([]);
      mockPrisma.classCompilation.groupBy.mockResolvedValue([]);
      mockPrisma.classCompilation.count.mockResolvedValue(0);
      mockPrisma.class.count.mockResolvedValue(0);

      const counts = await Workflow.resultCounts({ schoolId: SCHOOL, classScope });

      expect(mockPrisma.classCompilation.groupBy.mock.calls[0][0].where.classId).toStrictEqual({ in: [] });
      expect(mockPrisma.classCompilation.count.mock.calls[0][0].where.classId).toStrictEqual({ in: [] });
      expect(counts).toMatchObject({ submitted: 0, returned: 0, approvedThisTerm: 0, classesWithoutGradingScheme: 0 });
    });

    it("finds a restricted admin's classes exactly as the Waiting for approval list does", async () => {
      mockPrisma.class.findMany.mockResolvedValue([{ id: 11 }, { id: 12 }]);
      mockPrisma.classCompilation.findMany.mockResolvedValue([]);

      await Workflow.listCompilations({ schoolId: SCHOOL, status: "SUBMITTED", classScope });
      await Workflow.resultCounts({ schoolId: SCHOOL, classScope });

      // The same class lookup...
      expect(mockPrisma.class.findMany.mock.calls[1][0]).toStrictEqual(mockPrisma.class.findMany.mock.calls[0][0]);
      // ...feeding the same school and class filter on the compilations.
      const listed = mockPrisma.classCompilation.findMany.mock.calls[0][0].where;
      const counted = mockPrisma.classCompilation.groupBy.mock.calls[0][0].where;
      expect(counted.schoolId).toBe(listed.schoolId);
      expect(counted.classId).toStrictEqual(listed.classId);
    });
  });
});

describe("GET /results/stats handler", () => {
  type Req = { schoolId?: number; campusIds: number[] | null; query: Record<string, string> };
  const admin = (over: Partial<Req> = {}): Req => ({ schoolId: SCHOOL, campusIds: null, query: {}, ...over });

  const call = async (req: Req) => {
    const res = { status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    const next = jest.fn();
    await controller.stats(req, res, next);
    return { res, next, status: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0]?.[0] };
  };

  it("answers 200 with { success: true, data } holding the counts", async () => {
    const { status, body, next } = await call(admin());

    expect(status).toBe(200);
    expect(body).toStrictEqual({ success: true, data: COUNTS });
    expect(next).not.toHaveBeenCalled();
  });

  it("hands the service the school and no class scope for an admin with no restriction", async () => {
    const counts = jest.spyOn(Workflow, "resultCounts").mockResolvedValue(COUNTS);

    await call(admin());

    expect(counts).toHaveBeenCalledWith({ schoolId: SCHOOL, classScope: {} });
  });

  it("hands the service a restricted admin's campuses as the class scope", async () => {
    const counts = jest.spyOn(Workflow, "resultCounts").mockResolvedValue(COUNTS);

    await call(admin({ campusIds: [1, 2] }));

    expect(counts).toHaveBeenCalledWith({ schoolId: SCHOOL, classScope: { campusId: { in: [1, 2] } } });
  });

  it("reaches the database with the restricted admin's campuses", async () => {
    mockPrisma.class.findMany.mockResolvedValue([{ id: 11 }]);

    await call(admin({ campusIds: [1, 2] }));

    expect(mockPrisma.class.findMany.mock.calls[0][0].where).toStrictEqual({ schoolId: SCHOOL, campusId: { in: [1, 2] } });
    expect(mockPrisma.classCompilation.groupBy.mock.calls[0][0].where.classId).toStrictEqual({ in: [11] });
  });

  it("takes no scope from the query string: a campus, class, term or school there changes nothing", async () => {
    const counts = jest.spyOn(Workflow, "resultCounts").mockResolvedValue(COUNTS);
    const query = { campusId: "9", classId: "7", termId: "2", schoolId: "99" };

    await call(admin({ query }));
    await call(admin({ campusIds: [1, 2], query }));

    expect(counts).toHaveBeenNthCalledWith(1, { schoolId: SCHOOL, classScope: {} });
    // Another campus named by a restricted admin is not refused and not honoured: it is not read at all.
    expect(counts).toHaveBeenNthCalledWith(2, { schoolId: SCHOOL, classScope: { campusId: { in: [1, 2] } } });
  });

  it("hands an unexpected failure to the error handler and sends no answer", async () => {
    const failure = new Error("db down");
    mockPrisma.classCompilation.groupBy.mockRejectedValue(failure);

    const { res, next } = await call(admin());

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("answers 401 and asks the database nothing when no school was attached", async () => {
    const { status, body, next } = await call(admin({ schoolId: undefined }));

    expect(status).toBe(401);
    expect(body).toMatchObject({ success: false });
    expect(next).not.toHaveBeenCalled();
    expect(mockPrisma.classCompilation.groupBy).not.toHaveBeenCalled();
    expect(mockPrisma.academicTerm.findFirst).not.toHaveBeenCalled();
  });
});

export {};
