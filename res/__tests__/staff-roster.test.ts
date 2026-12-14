// The totals above the staff list (GET /staff/stats) and the list as a spreadsheet
// (GET /staff/export). Both must mean exactly the staff the list means, for the same
// school and campus scope, so the first block pins what the list asks the database for
// (it was written before the where-building was moved into util/staffListFilter, and
// passed against the old code), and the rest checks the stats and the export against it.
const mockPrisma = {
  staff: { findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
  teacherAssignment: { findMany: jest.fn() },
};
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../config/logger", () => mockLogger);
// The list's own controller is loaded too, to compare against it.
jest.mock("../util/notify", () => ({ createNotification: jest.fn() }));
jest.mock("../Models/generateUniqueIdentifier", () => ({ generateUniqueIdentifier: jest.fn() }));

const { getAllStaff } = require("../controller/admin/StaffController");
const { getStaffStats, exportStaff, buildStaffExport } = require("../controller/admin/StaffRosterController");

const SCOPE_IDS = [1, 2];

type Query = Record<string, unknown>;
type Handler = (req: object, res: object, next: jest.Mock) => Promise<void>;

const reqFor = (query: Query = {}, over: object = {}) => ({
  schoolId: 7,
  campusIds: null,
  user: { id: 9 },
  query,
  params: {},
  body: {},
  ...over,
});
const restricted = (query: Query = {}) => reqFor(query, { campusIds: SCOPE_IDS });

const run = async (handler: Handler, req: object) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await handler(req, res, next);
  return {
    res,
    next,
    status: res.status.mock.calls[0]?.[0],
    body: res.json.mock.calls[0]?.[0],
    error: next.mock.calls[0]?.[0],
  };
};

const json = (value: unknown) => JSON.stringify(value);

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.staff.findMany.mockResolvedValue([]);
  mockPrisma.staff.count.mockResolvedValue(0);
  mockPrisma.staff.groupBy.mockResolvedValue([]);
  mockPrisma.teacherAssignment.findMany.mockResolvedValue([]);
});

// What the list asks for, to compare the stats and the export with.
const listWhere = async (req: object) => {
  mockPrisma.staff.findMany.mockClear();
  await run(getAllStaff, req);
  return mockPrisma.staff.findMany.mock.calls[0][0].where;
};

describe("the staff list still builds the same where", () => {
  it.each([
    ["no filters", {}, { schoolId: 7, AND: [{}] }],
    ["a name", { name: "ada" }, { schoolId: 7, AND: [{}, { name: { contains: "ada" } }] }],
    ["a campus", { campusId: "2" }, { schoolId: 7, AND: [{}, { campusId: 2 }] }],
    ["a duty", { duty: "Teacher" }, { schoolId: 7, AND: [{}, { duty: { equals: "Teacher" } }] }],
    ["a class", { classId: "3" }, { schoolId: 7, AND: [{}, { assignments: { some: { classId: 3 } } }] }],
    ["a subject", { subjectId: "5" }, { schoolId: 7, AND: [{}, { assignments: { some: { subjectId: 5 } } }] }],
    ["a blank campus", { campusId: "" }, { schoolId: 7, AND: [{}] }],
    ["only a page", { page: "2", pageSize: "4" }, { schoolId: 7, AND: [{}] }],
    [
      "every filter at once",
      { name: "ada", campusId: "2", duty: "Teacher", classId: "3", subjectId: "5" },
      {
        schoolId: 7,
        AND: [
          {},
          { name: { contains: "ada" } },
          { campusId: 2 },
          { duty: { equals: "Teacher" } },
          { assignments: { some: { classId: 3 } } },
          { assignments: { some: { subjectId: 5 } } },
        ],
      },
    ],
  ])("for %s", async (_label, query, expected) => {
    await run(getAllStaff, reqFor(query));
    expect(mockPrisma.staff.findMany.mock.calls[0][0].where).toEqual(expected);
    expect(mockPrisma.staff.count.mock.calls[0][0].where).toEqual(expected);
  });

  it("adds the campus scope for a restricted admin", async () => {
    await run(getAllStaff, restricted());
    expect(mockPrisma.staff.findMany.mock.calls[0][0].where).toEqual({
      schoolId: 7,
      AND: [{ campusId: { in: SCOPE_IDS } }],
    });
  });

  it("keeps a named campus inside the scope for a restricted admin", async () => {
    await run(getAllStaff, restricted({ campusId: "2" }));
    expect(mockPrisma.staff.findMany.mock.calls[0][0].where).toEqual({
      schoolId: 7,
      AND: [{ campusId: { in: SCOPE_IDS } }, { campusId: 2 }],
    });
  });

  it("refuses a campus that is not theirs and queries nothing", async () => {
    const { error } = await run(getAllStaff, restricted({ campusId: "4" }));
    expect(error.statusCode).toBe(403);
    expect(mockPrisma.staff.findMany).not.toHaveBeenCalled();
  });

  it("pages seven at a time, newest first, with the campus and assignments", async () => {
    await run(getAllStaff, reqFor({ page: "3" }));
    expect(mockPrisma.staff.findMany.mock.calls[0][0]).toEqual({
      where: { schoolId: 7, AND: [{}] },
      skip: 14,
      take: 7,
      include: {
        campus: true,
        assignments: { include: { class: true, subject: true, campus: true } },
      },
      orderBy: { createdAt: "desc" },
    });
  });

  it("answers { success, pagination, staff }", async () => {
    mockPrisma.staff.findMany.mockResolvedValue([{ id: 1 }]);
    mockPrisma.staff.count.mockResolvedValue(15);
    const { res } = await run(getAllStaff, reqFor({ page: "2" }));
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      pagination: { total: 15, page: 2, pageSize: 7, totalPages: 3 },
      staff: [{ id: 1 }],
    });
  });
});

describe("GET /staff/stats", () => {
  type Group = { duty: string | null; _count: { _all: number } };
  const group = (duty: string | null, count: number): Group => ({ duty, _count: { _all: count } });

  // Everyone, counted by duty. Spellings an old record can have ("teacher ", "TEACHER") are
  // still teachers; "Teachers" and "Teacher Assistant" are not, and neither is a missing duty.
  const EVERYONE = [
    group("Teacher", 5),
    group("teacher ", 1),
    group("TEACHER", 1),
    group("Teachers", 1),
    group("Teacher Assistant", 1),
    group("Bursar", 2),
    group(null, 1),
  ];
  // Those with no complete assignment: no row holding BOTH a class and a subject. A teacher
  // with only one of the two still cannot record scores, so they count here too. Only the
  // teachers among them count towards unassignedTeachers.
  const UNASSIGNED = [group("Teacher", 2), group("teacher ", 1), group("Bursar", 4), group("Security", 1), group(null, 1)];

  const withoutAssignments = (args: { where: unknown }) => json(args.where).includes('"none"');
  const answer = (everyone: Group[], unassigned: Group[]) =>
    mockPrisma.staff.groupBy.mockImplementation(async (args: { where: unknown }) =>
      withoutAssignments(args) ? unassigned : everyone
    );

  const queries = (): { by: string[]; where: Record<string, unknown>; _count: unknown }[] =>
    mockPrisma.staff.groupBy.mock.calls.map(([args]) => args);
  const everyoneQuery = () => queries().find((q) => !withoutAssignments(q))!;
  const unassignedQuery = () => queries().find((q) => withoutAssignments(q))!;

  it("answers the four totals", async () => {
    answer(EVERYONE, UNASSIGNED);
    const { status, body } = await run(getStaffStats, reqFor());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: { total: 12, teachers: 7, nonTeaching: 5, unassignedTeachers: 3 },
    });
    expect(Object.keys(body.data)).toEqual(["total", "teachers", "nonTeaching", "unassignedTeachers"]);
  });

  it("counts a teacher by what the teacher portal accepts, not by an exact match on the text", async () => {
    answer([group("Teacher", 2), group("teacher ", 3), group("  TEACHER", 4)], []);
    const { body } = await run(getStaffStats, reqFor());
    expect(body.data).toMatchObject({ total: 9, teachers: 9, nonTeaching: 0 });
  });

  it("makes everyone who is not a teacher non-teaching, so the two add up to the total", async () => {
    answer([group("Bursar", 3), group("Driver", 1), group(null, 2)], []);
    const { body } = await run(getStaffStats, reqFor());
    expect(body.data).toEqual({ total: 6, teachers: 0, nonTeaching: 6, unassignedTeachers: 0 });
    expect(body.data.teachers + body.data.nonTeaching).toBe(body.data.total);
  });

  it("does not count a non-teacher with nothing assigned as an unassigned teacher", async () => {
    answer([group("Teacher", 1), group("Bursar", 2)], [group("Bursar", 2)]);
    const { body } = await run(getStaffStats, reqFor());
    expect(body.data.unassignedTeachers).toBe(0);
  });

  it("only counts: it never loads a staff member", async () => {
    await run(getStaffStats, reqFor());
    expect(mockPrisma.staff.groupBy).toHaveBeenCalledTimes(2);
    expect(mockPrisma.staff.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.teacherAssignment.findMany).not.toHaveBeenCalled();
    for (const query of queries()) {
      expect(query.by).toEqual(["duty"]);
      expect(query._count).toEqual({ _all: true });
    }
  });

  it("finds the unassigned teachers by staff with no complete class-and-subject assignment", async () => {
    await run(getStaffStats, reqFor());
    expect(everyoneQuery().where).toEqual({ schoolId: 7, AND: [{}] });
    // Recording scores needs an assignment row naming BOTH the class and the subject, so a
    // legacy row holding only one of them must not stop its teacher counting as unassigned.
    expect(unassignedQuery().where).toEqual({
      schoolId: 7,
      AND: [{}, { assignments: { none: { classId: { not: null }, subjectId: { not: null } } } }],
    });
  });

  it("puts the school in both counts", async () => {
    await run(getStaffStats, reqFor());
    expect(queries()).toHaveLength(2);
    for (const query of queries()) expect(query.where.schoolId).toBe(7);

    mockPrisma.staff.groupBy.mockClear();
    await run(getStaffStats, restricted());
    expect(queries()).toHaveLength(2);
    for (const query of queries()) expect(query.where.schoolId).toBe(7);
  });

  it("counts only a restricted admin's campuses, in both counts", async () => {
    await run(getStaffStats, restricted());
    expect(queries()).toHaveLength(2);
    for (const query of queries()) expect(json(query.where)).toContain('{"campusId":{"in":[1,2]}}');
  });

  it("adds no campus filter for an unrestricted admin", async () => {
    await run(getStaffStats, reqFor());
    expect(queries()).toHaveLength(2);
    for (const query of queries()) expect(json(query.where)).not.toContain('"in"');
  });

  it("narrows both counts to the campus asked for, exactly as the list does", async () => {
    await run(getStaffStats, reqFor({ campusId: "2" }));
    expect(everyoneQuery().where).toEqual(await listWhere(reqFor({ campusId: "2" })));
    expect(json(unassignedQuery().where)).toContain('{"campusId":2}');

    mockPrisma.staff.groupBy.mockClear();
    await run(getStaffStats, restricted({ campusId: "1" }));
    expect(everyoneQuery().where).toEqual(await listWhere(restricted({ campusId: "1" })));
  });

  it("refuses a campus that is not theirs, and counts nothing", async () => {
    const { error, res } = await run(getStaffStats, restricted({ campusId: "4" }));
    expect(error.statusCode).toBe(403);
    expect(res.json).not.toHaveBeenCalled();
    expect(mockPrisma.staff.groupBy).not.toHaveBeenCalled();
  });

  it("ignores the list's name, duty, class, subject and page filters", async () => {
    await run(getStaffStats, reqFor());
    const plain = queries().map((q) => json(q.where));
    expect(plain).toHaveLength(2);

    mockPrisma.staff.groupBy.mockClear();
    await run(getStaffStats, reqFor({ name: "ada", duty: "Teacher", classId: "3", subjectId: "5", page: "2", pageSize: "50" }));
    expect(queries().map((q) => json(q.where))).toEqual(plain);
  });

  it("answers zeros for a school with no staff", async () => {
    const { status, body } = await run(getStaffStats, reqFor());
    expect(status).toBe(200);
    expect(body.data).toEqual({ total: 0, teachers: 0, nonTeaching: 0, unassignedTeachers: 0 });
  });

  it("answers 400 without a school, and counts nothing", async () => {
    const { status, body } = await run(getStaffStats, reqFor({}, { schoolId: undefined }));
    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "School ID is required" });
    expect(mockPrisma.staff.groupBy).not.toHaveBeenCalled();
  });

  it("hands a database failure to next and sends nothing", async () => {
    const failure = new Error("connection lost");
    mockPrisma.staff.groupBy.mockRejectedValue(failure);
    const { error, res } = await run(getStaffStats, reqFor());
    expect(error).toBe(failure);
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe("GET /staff/export", () => {
  const COLUMNS = ["Staff ID", "Name", "Gender", "Duty", "Email", "Phone", "Campus", "Classes", "Subjects"];

  const member = (over: Record<string, unknown> = {}) => ({
    id: 11,
    registrationNumber: "DSCS-0011-STA",
    name: "Ngozi Eze",
    gender: "Female",
    duty: "Teacher",
    email: "ngozi@example.com",
    phoneNumber: "+2348098765432",
    campus: { name: "Main Campus" },
    ...over,
  });
  const taught = (staffId: number, className: string | null, subjectName: string | null) => ({
    staffId,
    class: className === null ? null : { name: className },
    subject: subjectName === null ? null : { name: subjectName },
  });

  const exported = async (query: Query = {}, over: object = {}) => run(exportStaff, reqFor(query, over));
  const findManyArgs = () => mockPrisma.staff.findMany.mock.calls[0][0];
  const countArgs = () => mockPrisma.staff.count.mock.calls[0][0];
  const assignmentArgs = () => mockPrisma.teacherAssignment.findMany.mock.calls[0][0];

  it("answers { success, data: { columns, rows, total, truncated } } with the agreed headers", async () => {
    mockPrisma.staff.findMany.mockResolvedValue([member()]);
    mockPrisma.staff.count.mockResolvedValue(1);
    mockPrisma.teacherAssignment.findMany.mockResolvedValue([taught(11, "JSS 1", "Mathematics")]);

    const { status, body } = await exported();

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["success", "data"]);
    expect(body.success).toBe(true);
    expect(Object.keys(body.data)).toEqual(["columns", "rows", "total", "truncated"]);
    expect(body.data.columns).toEqual(COLUMNS);
    expect(body.data.rows).toEqual([
      [
        "DSCS-0011-STA",
        "Ngozi Eze",
        "Female",
        "Teacher",
        "ngozi@example.com",
        "+2348098765432",
        "Main Campus",
        "JSS 1",
        "Mathematics",
      ],
    ]);
    expect(body.data.total).toBe(1);
    expect(body.data.truncated).toBe(false);
  });

  it("has one Name column and no Status, because staff have a single name and no status on record", async () => {
    const { body } = await exported();
    expect(body.data.columns).toContain("Name");
    for (const absent of ["Surname", "First name", "Other names", "Status"]) {
      expect(body.data.columns).not.toContain(absent);
    }
  });

  it("gives every row one cell per column", async () => {
    mockPrisma.staff.findMany.mockResolvedValue([member(), member({ id: 12, email: null }), member({ id: 13, campus: null })]);
    mockPrisma.staff.count.mockResolvedValue(3);
    const { body } = await exported();
    for (const row of body.data.rows) expect(row).toHaveLength(COLUMNS.length);
  });

  it("writes a value that was never recorded as null, never as a blank", async () => {
    mockPrisma.staff.findMany.mockResolvedValue([
      member({ gender: null, duty: null, email: null, phoneNumber: "  ", campus: null }),
    ]);
    mockPrisma.staff.count.mockResolvedValue(1);

    const { body } = await exported();

    expect(body.data.rows[0]).toEqual([
      "DSCS-0011-STA",
      "Ngozi Eze",
      null, // gender
      null, // duty
      null, // email
      null, // phone
      null, // campus
      null, // classes: nothing assigned
      null, // subjects: nothing assigned
    ]);
  });

  it("writes gender and duty the way the list and the stats read them", async () => {
    mockPrisma.staff.findMany.mockResolvedValue([
      member({ id: 1, gender: "female", duty: "teacher " }),
      member({ id: 2, gender: "M", duty: "Hostel  Matron" }),
    ]);
    mockPrisma.staff.count.mockResolvedValue(2);
    const { body } = await exported();
    expect(body.data.rows.map((row: unknown[]) => [row[2], row[3]])).toEqual([
      ["Female", "Teacher"],
      ["Male", "Hostel Matron"],
    ]);
  });

  describe("classes and subjects", () => {
    it("lists each once, in order, joined with '; '", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member()]);
      mockPrisma.staff.count.mockResolvedValue(1);
      mockPrisma.teacherAssignment.findMany.mockResolvedValue([
        taught(11, "JSS 2", "Mathematics"),
        taught(11, "JSS 1", "Mathematics"),
        taught(11, "JSS 1", "English"),
        taught(11, "JSS 10", "English"),
        taught(11, "JSS 2", "English"),
      ]);

      const { body } = await exported();

      expect(body.data.rows[0][7]).toBe("JSS 1; JSS 2; JSS 10");
      expect(body.data.rows[0][8]).toBe("English; Mathematics");
    });

    it("skips an assignment that has only a class or only a subject, for the part it lacks", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member()]);
      mockPrisma.staff.count.mockResolvedValue(1);
      mockPrisma.teacherAssignment.findMany.mockResolvedValue([taught(11, "JSS 1", null), taught(11, null, "Physics")]);

      const { body } = await exported();

      expect(body.data.rows[0][7]).toBe("JSS 1");
      expect(body.data.rows[0][8]).toBe("Physics");
    });

    it("fetches them for everyone in ONE query and gives each person their own", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([
        member({ id: 11, name: "Ada A" }),
        member({ id: 12, name: "Bayo B", registrationNumber: "DSCS-0012-STA" }),
        member({ id: 13, name: "Chidi C", registrationNumber: "DSCS-0013-STA" }),
      ]);
      mockPrisma.staff.count.mockResolvedValue(3);
      mockPrisma.teacherAssignment.findMany.mockResolvedValue([
        taught(12, "SS 1", "Biology"),
        taught(11, "JSS 1", "Mathematics"),
        taught(12, "SS 2", "Biology"),
      ]);

      const { body } = await exported();

      expect(mockPrisma.teacherAssignment.findMany).toHaveBeenCalledTimes(1);
      expect(assignmentArgs().where.staffId).toEqual({ in: [11, 12, 13] });
      expect(body.data.rows.map((row: unknown[]) => [row[1], row[7], row[8]])).toEqual([
        ["Ada A", "JSS 1", "Mathematics"],
        ["Bayo B", "SS 1; SS 2", "Biology"],
        ["Chidi C", null, null], // nothing assigned
      ]);
    });

    it("looks assignments up inside the school as well as by staff id", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member()]);
      mockPrisma.staff.count.mockResolvedValue(1);
      await exported();
      expect(assignmentArgs().where).toEqual({ staffId: { in: [11] }, staff: { schoolId: 7 } });
    });

    it("reads only the id, class name and subject name of an assignment", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member()]);
      mockPrisma.staff.count.mockResolvedValue(1);
      await exported();
      expect(assignmentArgs().select).toEqual({
        staffId: true,
        class: { select: { name: true } },
        subject: { select: { name: true } },
      });
    });

    it("asks nothing about assignments when nobody matched", async () => {
      await exported({ name: "nobody" });
      expect(mockPrisma.teacherAssignment.findMany).not.toHaveBeenCalled();
    });
  });

  describe("which staff", () => {
    it.each([
      ["no filter", {}],
      ["a name", { name: "ada" }],
      ["a duty", { duty: "Teacher" }],
      ["a class", { classId: "3" }],
      ["a subject", { subjectId: "5" }],
      ["a campus", { campusId: "2" }],
      ["every filter at once", { name: "ada", campusId: "2", duty: "Teacher", classId: "3", subjectId: "5" }],
    ])("is exactly the list's where for %s", async (_label, query) => {
      const expected = await listWhere(reqFor(query));
      mockPrisma.staff.findMany.mockClear();

      await exported(query);

      expect(findManyArgs().where).toEqual(expected);
      expect(countArgs().where).toEqual(expected);
    });

    it("is exactly the list's where for a restricted admin, with and without a campus named", async () => {
      for (const query of [{}, { campusId: "1" }, { campusId: "1", duty: "Teacher", subjectId: "5" }]) {
        const expected = await listWhere(restricted(query));
        mockPrisma.staff.findMany.mockClear();
        mockPrisma.staff.count.mockClear();

        await run(exportStaff, restricted(query));

        expect(findManyArgs().where).toEqual(expected);
        expect(countArgs().where).toEqual(expected);
      }
    });

    it("reads each filter into the query", async () => {
      await exported({ name: "ada", campusId: "2", duty: "Teacher", classId: "3", subjectId: "5" });
      expect(findManyArgs().where).toEqual({
        schoolId: 7,
        AND: [
          {},
          { name: { contains: "ada" } },
          { campusId: 2 },
          { duty: { equals: "Teacher" } },
          { assignments: { some: { classId: 3 } } },
          { assignments: { some: { subjectId: 5 } } },
        ],
      });
    });

    it("puts the school in both queries", async () => {
      await exported();
      expect(findManyArgs().where.schoolId).toBe(7);
      expect(countArgs().where.schoolId).toBe(7);
    });

    it("exports only a restricted admin's campuses", async () => {
      await run(exportStaff, restricted());
      expect(json(findManyArgs().where)).toContain('{"campusId":{"in":[1,2]}}');
      expect(json(countArgs().where)).toContain('{"campusId":{"in":[1,2]}}');
    });

    it("adds no campus filter for an unrestricted admin", async () => {
      await exported();
      expect(json(findManyArgs().where)).not.toContain('"in"');
    });

    it("refuses a campus that is not theirs, and reads nothing", async () => {
      const { error, res } = await run(exportStaff, restricted({ campusId: "4" }));
      expect(error.statusCode).toBe(403);
      expect(res.json).not.toHaveBeenCalled();
      expect(mockPrisma.staff.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.staff.count).not.toHaveBeenCalled();
    });
  });

  describe("how many, and in what order", () => {
    it("has no paging: page and pageSize are ignored and there is no skip", async () => {
      await exported({ page: "3", pageSize: "10" });
      expect(findManyArgs().skip).toBeUndefined();
      expect(findManyArgs().take).toBe(20000);
    });

    it("sorts by name, then id so the same file comes out every time", async () => {
      await exported();
      expect(findManyArgs().orderBy).toEqual([{ name: "asc" }, { id: "asc" }]);
    });

    it("keeps the first 20000 and says so when more match, never silently", async () => {
      mockPrisma.staff.findMany.mockResolvedValue(
        Array.from({ length: 20000 }, (_, index) => member({ id: index + 1, registrationNumber: `S-${index}` }))
      );
      mockPrisma.staff.count.mockResolvedValue(20001);

      const { status, body } = await exported();

      expect(status).toBe(200);
      expect(findManyArgs().take).toBe(20000);
      expect(body.data.rows).toHaveLength(20000);
      expect(body.data.rows[0][0]).toBe("S-0");
      expect(body.data.rows[19999][0]).toBe("S-19999");
      expect(body.data.total).toBe(20001); // how many matched, not how many came back
      expect(body.data.truncated).toBe(true);
    });

    it("is not truncated when exactly the cap matches", async () => {
      mockPrisma.staff.findMany.mockResolvedValue(Array.from({ length: 20000 }, (_, index) => member({ id: index + 1 })));
      mockPrisma.staff.count.mockResolvedValue(20000);
      const { body } = await exported();
      expect(body.data.truncated).toBe(false);
      expect(body.data.total).toBe(20000);
    });

    describe("with a small cap", () => {
      const build = (cap: number) => buildStaffExport(reqFor(), { cap });

      it("asks for no more than the cap and flags the cut", async () => {
        mockPrisma.staff.findMany.mockResolvedValue([member({ id: 1 }), member({ id: 2 })]);
        mockPrisma.staff.count.mockResolvedValue(5);

        const data = await build(2);

        expect(findManyArgs().take).toBe(2);
        expect(data.rows).toHaveLength(2);
        expect(data.total).toBe(5);
        expect(data.truncated).toBe(true);
      });

      it("fetches the assignments of the staff it kept, and only those", async () => {
        mockPrisma.staff.findMany.mockResolvedValue([member({ id: 1 }), member({ id: 2 })]);
        mockPrisma.staff.count.mockResolvedValue(5);

        await build(2);

        expect(assignmentArgs().where.staffId).toEqual({ in: [1, 2] });
      });

      it("does not flag a file that holds everything that matched", async () => {
        mockPrisma.staff.findMany.mockResolvedValue([member({ id: 1 }), member({ id: 2 })]);
        mockPrisma.staff.count.mockResolvedValue(2);
        expect((await build(2)).truncated).toBe(false);
      });
    });
  });

  describe("what never leaves the server", () => {
    // Stand-ins for everything the file must not carry, planted on the row as if a query had
    // returned them. None may appear anywhere in the response.
    const SECRETS: Record<string, unknown> = {
      payroll: 250000,
      salary: 987123,
      nextOfKin: "Chief Next-of-Kin Obi",
      address: "14 Private Close, Ikeja",
      dateEmployed: "2019-09-01T00:00:00.000Z",
      password: "$2a$10$abcdefghijklmnopqrstuv",
      token: "tok_live_abc123",
      resetPasswordToken: "reset-code-778899",
      bankAccount: "0123456789",
      nationalId: "NIN-55501234567",
    };

    it("leaves every one of them out of the response, and the staff id too", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member({ ...SECRETS, id: 7340291 })]);
      mockPrisma.staff.count.mockResolvedValue(1);
      mockPrisma.teacherAssignment.findMany.mockResolvedValue([taught(7340291, "JSS 1", "Mathematics")]);

      const { body } = await exported();
      const sent = json(body);

      for (const [key, value] of Object.entries(SECRETS)) {
        expect(sent).not.toContain(String(value));
        expect(sent).not.toContain(`"${key}"`);
      }
      expect(sent).not.toContain("7340291");
      expect(sent).not.toContain('"id"');
      // Rows hold values only: arrays of strings and nulls, with no keys to leak under.
      for (const row of body.data.rows) {
        for (const cell of row) expect(cell === null || typeof cell === "string").toBe(true);
      }
    });

    it("never even reads them from the database", async () => {
      await exported();

      const keys = (select: object): string[] =>
        Object.entries(select).flatMap(([key, value]) =>
          typeof value === "object" && value !== null ? [key, ...keys((value as { select?: object }).select ?? {})] : [key]
        );
      const read = keys(findManyArgs().select);

      for (const forbidden of ["payroll", "salary", "nextOfKin", "address", "dateEmployed", "password", "token", "bankAccount", "nationalId"]) {
        expect(read).not.toContain(forbidden);
      }
      expect(findManyArgs()).not.toHaveProperty("include");
    });

    it("reads exactly the columns it shows (the id only to match assignments)", async () => {
      await exported();
      expect(findManyArgs().select).toEqual({
        id: true,
        registrationNumber: true,
        name: true,
        gender: true,
        duty: true,
        email: true,
        phoneNumber: true,
        campus: { select: { name: true } },
      });
    });
  });

  describe("when nothing matches", () => {
    it("answers the headers with no rows", async () => {
      const { status, body } = await exported({ name: "nobody" });
      expect(status).toBe(200);
      expect(body).toEqual({ success: true, data: { columns: COLUMNS, rows: [], total: 0, truncated: false } });
    });
  });

  describe("when it cannot be done", () => {
    it("answers 400 without a school, and reads nothing", async () => {
      const { status, body } = await run(exportStaff, reqFor({}, { schoolId: undefined }));
      expect(status).toBe(400);
      expect(body).toEqual({ success: false, message: "School ID is required" });
      expect(mockPrisma.staff.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.staff.count).not.toHaveBeenCalled();
    });

    it("hands a failed read to next and sends nothing", async () => {
      const failure = new Error("connection lost");
      mockPrisma.staff.findMany.mockRejectedValue(failure);
      const { error, res } = await exported();
      expect(error).toBe(failure);
      expect(res.json).not.toHaveBeenCalled();
      expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it("hands a failed assignments read to next too", async () => {
      const failure = new Error("assignments failed");
      mockPrisma.staff.findMany.mockResolvedValue([member()]);
      mockPrisma.staff.count.mockResolvedValue(1);
      mockPrisma.teacherAssignment.findMany.mockRejectedValue(failure);
      const { error, res } = await exported();
      expect(error).toBe(failure);
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("the record of who took it", () => {
    it("logs who, for which school, and how much, without a name or any search text", async () => {
      mockPrisma.staff.findMany.mockResolvedValue([member({ id: 1 }), member({ id: 2 })]);
      mockPrisma.staff.count.mockResolvedValue(2);

      await exported({ name: "Ngozi Eze" });

      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith("[STAFF_EXPORT]", {
        schoolId: 7,
        actorId: 9,
        rows: 2,
        total: 2,
        truncated: false,
      });
      expect(json(mockLogger.info.mock.calls)).not.toContain("Ngozi");
    });
  });
});

export {};
