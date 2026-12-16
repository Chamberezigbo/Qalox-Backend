// The totals above the student list (GET /students/stats) and the list as a spreadsheet
// (GET /students/export). Both must mean exactly the students the list means, for the
// same school and campus scope, so the first block pins what the list asks the database
// for (it was written before the where-building was moved into util/studentListFilter, and
// passed against the old code), and the rest checks the stats and the export against it.
const mockPrisma = {
  student: { findMany: jest.fn(), count: jest.fn() },
};
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../config/logger", () => mockLogger);
// The list's own controller is loaded too, to compare against it.
jest.mock("../util/studentFeeSync", () => ({ syncStudentFeeInvoices: jest.fn() }));
jest.mock("../util/getActivePlanForSchool", () => ({ getActivePlanForSchool: jest.fn() }));
jest.mock("../config/compress", () => jest.fn());
jest.mock("../util/notify", () => ({ createNotification: jest.fn() }));
jest.mock("../Models/generateUniqueIdentifier", () => ({ generateUniqueIdentifier: jest.fn() }));

const { getStudentDetails } = require("../controller/admin/StudentController");
const { getStudentStats, exportStudents, buildStudentExport } = require("../controller/admin/StudentRosterController");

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
  mockPrisma.student.findMany.mockResolvedValue([]);
  mockPrisma.student.count.mockResolvedValue(0);
});

// What the list asks for, to compare the stats and the export with.
const listWhere = async (req: object) => {
  mockPrisma.student.findMany.mockClear();
  await run(getStudentDetails, req);
  return mockPrisma.student.findMany.mock.calls[0][0].where;
};

describe("the student list still builds the same where", () => {
  const ACTIVE = { schoolId: 7, status: "active" };
  const SCOPE = {
    OR: [{ campusId: { in: SCOPE_IDS } }, { campusId: null, class: { campusId: { in: SCOPE_IDS } } }],
  };

  it.each([
    ["no filters", {}, ACTIVE],
    ["withdrawn", { status: "withdrawn" }, { schoolId: 7, status: "withdrawn" }],
    ["graduated", { status: "graduated" }, { schoolId: 7, status: "graduated" }],
    ["an unknown status", { status: "deleted" }, ACTIVE],
    ["a status sent twice", { status: ["withdrawn", "graduated"] }, ACTIVE],
    ["a name", { name: "dan" }, { ...ACTIVE, OR: [{ name: { contains: "dan" } }, { surname: { contains: "dan" } }, { registrationNumber: { contains: "dan" } }] }],
    ["a gender", { gender: "Female" }, { ...ACTIVE, gender: "Female" }],
    ["a class", { classId: "3" }, { ...ACTIVE, classId: 3 }],
    ["a group", { classGroupId: "4" }, { ...ACTIVE, classGroupId: 4 }],
    ["a campus", { campusId: "2" }, { ...ACTIVE, campusId: 2 }],
    ["a blank campus", { campusId: "" }, ACTIVE],
    ["only a page", { page: "3" }, ACTIVE],
    [
      "every filter at once",
      { status: "graduated", campusId: "2", name: "ade", gender: "Male", classId: "3", classGroupId: "4", page: "2" },
      {
        schoolId: 7,
        status: "graduated",
        campusId: 2,
        OR: [{ name: { contains: "ade" } }, { surname: { contains: "ade" } }, { registrationNumber: { contains: "ade" } }],
        gender: "Male",
        classId: 3,
        classGroupId: 4,
      },
    ],
  ])("for %s", async (_label, query, expected) => {
    await run(getStudentDetails, reqFor(query));
    expect(mockPrisma.student.findMany.mock.calls[0][0].where).toEqual(expected);
    expect(mockPrisma.student.count.mock.calls[0][0].where).toEqual(expected);
  });

  it("adds the campus scope for a restricted admin", async () => {
    await run(getStudentDetails, restricted());
    expect(mockPrisma.student.findMany.mock.calls[0][0].where).toEqual({ AND: [ACTIVE, SCOPE] });
    expect(mockPrisma.student.count.mock.calls[0][0].where).toEqual({ AND: [ACTIVE, SCOPE] });
  });

  it("keeps a named campus inside the scope for a restricted admin", async () => {
    await run(getStudentDetails, restricted({ campusId: "1", gender: "Male" }));
    expect(mockPrisma.student.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ ...ACTIVE, campusId: 1, gender: "Male" }, SCOPE],
    });
  });

  it("refuses a campus that is not theirs and queries nothing", async () => {
    const { error } = await run(getStudentDetails, restricted({ campusId: "3" }));
    expect(error.statusCode).toBe(403);
    expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
  });

  it("answers 400 without a school", async () => {
    const { res } = await run(getStudentDetails, reqFor({}, { schoolId: undefined }));
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: "School ID is required" });
    expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
  });

  it("pages nine at a time, newest first, with the class, campus, session and group", async () => {
    await run(getStudentDetails, reqFor({ page: "3" }));
    expect(mockPrisma.student.findMany.mock.calls[0][0]).toEqual({
      where: ACTIVE,
      take: 9,
      skip: 18,
      orderBy: { createdAt: "desc" },
      include: {
        class: { include: { classGroups: { select: { id: true, name: true } } } },
        campus: { select: { id: true, name: true } },
        academicSession: { select: { id: true, name: true, isActive: true } },
        classGroup: { select: { id: true, name: true } },
      },
    });
  });

  it("honors the requested page size up to 500", async () => {
    await run(getStudentDetails, reqFor({ page: "2", pageSize: "500" }));
    expect(mockPrisma.student.findMany.mock.calls[0][0].take).toBe(500);
    expect(mockPrisma.student.findMany.mock.calls[0][0].skip).toBe(500);
  });

  it("caps oversized page sizes", async () => {
    await run(getStudentDetails, reqFor({ pageSize: "1000" }));
    expect(mockPrisma.student.findMany.mock.calls[0][0].take).toBe(500);
  });

  it("answers { students, meta }", async () => {
    mockPrisma.student.findMany.mockResolvedValue([{ id: 1 }]);
    mockPrisma.student.count.mockResolvedValue(20);
    const { res } = await run(getStudentDetails, reqFor({ page: "2" }));
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      students: [{ id: 1 }],
      meta: { total: 20, page: 2, pageSize: 9, totalPages: 3 },
    });
  });

  it("reports the actual requested page size", async () => {
    const { res } = await run(getStudentDetails, reqFor({ pageSize: "50" }));
    expect(res.json).toHaveBeenCalledWith({
      students: [],
      meta: { total: 0, page: 1, pageSize: 50, totalPages: 0 },
    });
  });
});

describe("GET /students/stats", () => {
  // A database that answers each of the five questions differently, so a number can only
  // come out right by being asked the right question.
  const answerByQuestion = () =>
    mockPrisma.student.count.mockImplementation(async ({ where }: { where: unknown }) => {
      const asked = json(where);
      if (asked.includes('"status":"withdrawn"')) return 4;
      if (asked.includes('"status":"graduated"')) return 2;
      if (asked.includes('"gender":{"in":["Male","M"]}')) return 10;
      if (asked.includes('"gender":{"in":["Female","F"]}')) return 12;
      return 25;
    });

  const wheres = (): Record<string, unknown>[] => mockPrisma.student.count.mock.calls.map(([arg]) => arg.where);

  it("answers the five totals, each from its own count", async () => {
    answerByQuestion();
    const { status, body } = await run(getStudentStats, reqFor());

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: { total: 25, male: 10, female: 12, withdrawn: 4, graduated: 2 } });
    expect(Object.keys(body.data)).toEqual(["total", "male", "female", "withdrawn", "graduated"]);
  });

  it("only counts: it never loads a student", async () => {
    await run(getStudentStats, reqFor());
    expect(mockPrisma.student.count).toHaveBeenCalledTimes(5);
    expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
  });

  it("counts current students for the total, male and female, and the two statuses for the rest", async () => {
    await run(getStudentStats, reqFor());
    const [total, male, female, withdrawn, graduated] = wheres();
    expect(total).toEqual({ schoolId: 7, status: "active" });
    // The spellings GENDER_LABELS shows as Male/Female: legacy rows hold "M"/"F", and MySQL's
    // ci collation makes each entry also match its case variants ("male", "m", ...).
    expect(male).toEqual({ schoolId: 7, status: "active", gender: { in: ["Male", "M"] } });
    expect(female).toEqual({ schoolId: 7, status: "active", gender: { in: ["Female", "F"] } });
    expect(withdrawn).toEqual({ schoolId: 7, status: "withdrawn" });
    expect(graduated).toEqual({ schoolId: 7, status: "graduated" });
  });

  it("asks exactly what the list asks for the matching filter, so a card equals the list's total", async () => {
    await run(getStudentStats, reqFor());
    const [total, male, female, withdrawn, graduated] = wheres();
    expect(total).toEqual(await listWhere(reqFor()));
    // male and female are the list's where with its exact-gender filter widened to the legacy
    // spellings the export shows as Male/Female, so an "M" student the file calls Male is counted.
    expect(male).toEqual({ ...(await listWhere(reqFor())), gender: { in: ["Male", "M"] } });
    expect(female).toEqual({ ...(await listWhere(reqFor())), gender: { in: ["Female", "F"] } });
    expect(withdrawn).toEqual(await listWhere(reqFor({ status: "withdrawn" })));
    expect(graduated).toEqual(await listWhere(reqFor({ status: "graduated" })));
  });

  it("counts a legacy 'M' or 'F' student in the bucket the export's Gender column gives them", async () => {
    // Rows as old records hold them. MySQL compares text case-insensitively (ci collation),
    // so the fake database does too.
    const genders = ["Male", "M", "m", "Female", "F", "f", "Other"];
    mockPrisma.student.count.mockImplementation(async ({ where }: { where: { gender?: { in: string[] } } }) => {
      if (!where.gender) return genders.length;
      const accepted = where.gender.in.map((spelling) => spelling.toLowerCase());
      return genders.filter((gender) => accepted.includes(gender.toLowerCase())).length;
    });

    const { body } = await run(getStudentStats, reqFor());

    expect(body.data.male).toBe(3); // "Male", "M" and "m": the spellings GENDER_LABELS calls Male
    expect(body.data.female).toBe(3); // "Female", "F" and "f"
  });

  it("puts the school in every count", async () => {
    await run(getStudentStats, reqFor());
    expect(wheres()).toHaveLength(5);
    for (const where of wheres()) expect(where.schoolId).toBe(7);

    // For a restricted admin the school sits inside the AND with the campus scope.
    mockPrisma.student.count.mockClear();
    await run(getStudentStats, restricted());
    expect(wheres()).toHaveLength(5);
    for (const where of wheres()) expect(json(where)).toContain('"schoolId":7');
  });

  it("counts only a restricted admin's campuses, in every count", async () => {
    await run(getStudentStats, restricted());
    expect(wheres()).toHaveLength(5);
    for (const where of wheres()) expect(json(where)).toContain('"in":[1,2]');
  });

  it("adds no campus filter for an unrestricted admin", async () => {
    await run(getStudentStats, reqFor());
    expect(wheres()).toHaveLength(5);
    // The gender buckets are `in` lists too, so look for the campus scope itself, not for `in`.
    for (const where of wheres()) expect(json(where)).not.toContain("campusId");
  });

  it("narrows every count to the campus asked for", async () => {
    await run(getStudentStats, reqFor({ campusId: "2" }));
    expect(wheres()).toHaveLength(5);
    for (const where of wheres()) expect(where.campusId).toBe(2);

    mockPrisma.student.count.mockClear();
    await run(getStudentStats, restricted({ campusId: "1" }));
    expect(wheres()).toHaveLength(5);
    for (const where of wheres()) {
      expect(json(where)).toContain('"campusId":1');
      expect(json(where)).toContain('"in":[1,2]');
    }
  });

  it("refuses a campus that is not theirs, and counts nothing", async () => {
    const { error, res } = await run(getStudentStats, restricted({ campusId: "3" }));
    expect(error.statusCode).toBe(403);
    expect(res.json).not.toHaveBeenCalled();
    expect(mockPrisma.student.count).not.toHaveBeenCalled();
  });

  it("ignores the list's name, class, group, gender, status and page filters", async () => {
    await run(getStudentStats, reqFor());
    const plain = wheres().map(json);
    expect(plain).toHaveLength(5);

    mockPrisma.student.count.mockClear();
    await run(
      getStudentStats,
      reqFor({ name: "ada", classId: "3", classGroupId: "4", gender: "Female", status: "withdrawn", page: "2", pageSize: "50" })
    );
    expect(wheres().map(json)).toEqual(plain);
  });

  it("answers zeros for a school with no students", async () => {
    const { status, body } = await run(getStudentStats, reqFor());
    expect(status).toBe(200);
    expect(body.data).toEqual({ total: 0, male: 0, female: 0, withdrawn: 0, graduated: 0 });
  });

  it("answers 400 without a school, and counts nothing", async () => {
    const { status, body } = await run(getStudentStats, reqFor({}, { schoolId: undefined }));
    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "School ID is required" });
    expect(mockPrisma.student.count).not.toHaveBeenCalled();
  });

  it("hands a database failure to next and sends nothing", async () => {
    const failure = new Error("connection lost");
    mockPrisma.student.count.mockRejectedValue(failure);
    const { error, res } = await run(getStudentStats, reqFor());
    expect(error).toBe(failure);
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe("GET /students/export", () => {
  const COLUMNS = [
    "Reg. No.",
    "Surname",
    "First name",
    "Other names",
    "Gender",
    "Date of birth",
    "Class",
    "Group",
    "Campus",
    "Status",
    "Parent/Guardian",
    "Parent phone",
    "Parent email",
  ];

  const student = (over: Record<string, unknown> = {}) => ({
    registrationNumber: "DSCS-0001-STD",
    surname: "Okafor",
    name: "Ada",
    otherNames: "Chioma",
    gender: "Female",
    dateOfBirth: "2012-03-04",
    status: "active",
    guardianName: "Mrs Okafor",
    guardianNumber: "+2348012345678",
    guardianEmail: "mum@example.com",
    class: { name: "JSS 1", campus: { name: "Main Campus" } },
    classGroup: { name: "A" },
    campus: { name: "Main Campus" },
    ...over,
  });

  const exported = async (query: Query = {}, over: object = {}) => run(exportStudents, reqFor(query, over));
  const findManyArgs = () => mockPrisma.student.findMany.mock.calls[0][0];
  const countArgs = () => mockPrisma.student.count.mock.calls[0][0];

  it("answers { success, data: { columns, rows, total, truncated } } with the agreed headers", async () => {
    mockPrisma.student.findMany.mockResolvedValue([student()]);
    mockPrisma.student.count.mockResolvedValue(1);

    const { status, body } = await exported();

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["success", "data"]);
    expect(body.success).toBe(true);
    expect(Object.keys(body.data)).toEqual(["columns", "rows", "total", "truncated"]);
    expect(body.data.columns).toEqual(COLUMNS);
    expect(body.data.rows).toEqual([
      [
        "DSCS-0001-STD",
        "Okafor",
        "Ada",
        "Chioma",
        "Female",
        "2012-03-04",
        "JSS 1",
        "A",
        "Main Campus",
        "active",
        "Mrs Okafor",
        "+2348012345678",
        "mum@example.com",
      ],
    ]);
    expect(body.data.total).toBe(1);
    expect(body.data.truncated).toBe(false);
  });

  it("has no Address column, because a student has no address on record", async () => {
    const { body } = await exported();
    expect(body.data.columns).not.toContain("Address");
  });

  it("gives every row one cell per column", async () => {
    mockPrisma.student.findMany.mockResolvedValue([student(), student({ otherNames: "" }), student({ guardianName: null })]);
    mockPrisma.student.count.mockResolvedValue(3);
    const { body } = await exported();
    for (const row of body.data.rows) expect(row).toHaveLength(COLUMNS.length);
  });

  it("writes dates of birth as yyyy-mm-dd", async () => {
    mockPrisma.student.findMany.mockResolvedValue([
      student({ dateOfBirth: "2012-03-04" }),
      student({ dateOfBirth: "2012-03-04T00:00:00.000Z" }),
      student({ dateOfBirth: new Date("2011-11-30T00:00:00.000Z") }),
    ]);
    mockPrisma.student.count.mockResolvedValue(3);
    const { body } = await exported();
    expect(body.data.rows.map((row: unknown[]) => row[5])).toEqual(["2012-03-04", "2012-03-04", "2011-11-30"]);
  });

  it("shows a date typed some other way as it was written, rather than guessing the order", async () => {
    mockPrisma.student.findMany.mockResolvedValue([student({ dateOfBirth: "03/04/2010" })]);
    mockPrisma.student.count.mockResolvedValue(1);
    const { body } = await exported();
    expect(body.data.rows[0][5]).toBe("03/04/2010");
  });

  it("writes a value that was never recorded as null, never as a blank", async () => {
    mockPrisma.student.findMany.mockResolvedValue([
      student({
        otherNames: "",
        gender: null,
        dateOfBirth: null,
        classGroup: null,
        campus: null,
        class: { name: "JSS 1", campus: null },
        guardianName: "   ",
        guardianNumber: null,
        guardianEmail: undefined,
      }),
    ]);
    mockPrisma.student.count.mockResolvedValue(1);

    const { body } = await exported();

    expect(body.data.rows[0]).toEqual([
      "DSCS-0001-STD",
      "Okafor",
      "Ada",
      null, // other names
      null, // gender
      null, // date of birth
      "JSS 1",
      null, // group
      null, // campus
      "active",
      null, // guardian
      null, // phone
      null, // email
    ]);
  });

  it("writes gender the way the list shows it", async () => {
    mockPrisma.student.findMany.mockResolvedValue(
      ["Male", "male", "M", "FEMALE", "f", "Other", "Prefer not to say"].map((gender) => student({ gender }))
    );
    mockPrisma.student.count.mockResolvedValue(7);
    const { body } = await exported();
    expect(body.data.rows.map((row: unknown[]) => row[4])).toEqual([
      "Male",
      "Male",
      "Male",
      "Female",
      "Female",
      "Other",
      "Prefer not to say",
    ]);
  });

  it("takes the class's campus for a student with none of their own", async () => {
    mockPrisma.student.findMany.mockResolvedValue([student({ campus: null, class: { name: "JSS 1", campus: { name: "North" } } })]);
    mockPrisma.student.count.mockResolvedValue(1);
    const { body } = await exported();
    expect(body.data.rows[0][8]).toBe("North");
  });

  it("says withdrawn and graduated students are, in the Status column", async () => {
    mockPrisma.student.findMany.mockResolvedValue([student({ status: "withdrawn" }), student({ status: "graduated" })]);
    mockPrisma.student.count.mockResolvedValue(2);
    const { body } = await exported({ status: "any" });
    expect(body.data.rows.map((row: unknown[]) => row[9])).toEqual(["withdrawn", "graduated"]);
  });

  describe("which students", () => {
    it.each([
      ["no filter", {}],
      ["a name", { name: "dan" }],
      ["a gender", { gender: "Female" }],
      ["a class", { classId: "3" }],
      ["a group", { classGroupId: "4" }],
      ["a campus", { campusId: "2" }],
      ["withdrawn", { status: "withdrawn" }],
      ["graduated", { status: "graduated" }],
      ["an unknown status", { status: "deleted" }],
      ["every filter at once", { status: "graduated", campusId: "2", name: "ade", gender: "Male", classId: "3", classGroupId: "4" }],
    ])("is exactly the list's where for %s", async (_label, query) => {
      const expected = await listWhere(reqFor(query));
      mockPrisma.student.findMany.mockClear();

      await exported(query);

      expect(findManyArgs().where).toEqual(expected);
      expect(countArgs().where).toEqual(expected);
    });

    it("is exactly the list's where for a restricted admin, with and without a campus named", async () => {
      for (const query of [{}, { campusId: "1" }, { campusId: "1", name: "ade", gender: "Male" }]) {
        const expected = await listWhere(restricted(query));
        mockPrisma.student.findMany.mockClear();
        mockPrisma.student.count.mockClear();

        await run(exportStudents, restricted(query));

        expect(findManyArgs().where).toEqual(expected);
        expect(countArgs().where).toEqual(expected);
      }
    });

    it("reads each filter into the query", async () => {
      await exported({ status: "withdrawn", campusId: "2", name: "ade", gender: "Male", classId: "3", classGroupId: "4" });
      expect(findManyArgs().where).toEqual({
        schoolId: 7,
        status: "withdrawn",
        campusId: 2,
        OR: [{ name: { contains: "ade" } }, { surname: { contains: "ade" } }, { registrationNumber: { contains: "ade" } }],
        gender: "Male",
        classId: 3,
        classGroupId: 4,
      });
    });

    it("exports current students unless withdrawn or graduated is asked for", async () => {
      await exported({});
      expect(findManyArgs().where.status).toBe("active");
    });

    it("puts the school in both queries", async () => {
      await exported();
      expect(json(findManyArgs().where)).toContain('"schoolId":7');
      expect(json(countArgs().where)).toContain('"schoolId":7');
    });

    it("exports only a restricted admin's campuses", async () => {
      await run(exportStudents, restricted());
      expect(json(findManyArgs().where)).toContain('"in":[1,2]');
      expect(json(countArgs().where)).toContain('"in":[1,2]');
    });

    it("adds no campus filter for an unrestricted admin", async () => {
      await exported();
      expect(json(findManyArgs().where)).not.toContain('"in"');
    });

    it("refuses a campus that is not theirs, and reads nothing", async () => {
      const { error, res } = await run(exportStudents, restricted({ campusId: "3" }));
      expect(error.statusCode).toBe(403);
      expect(res.json).not.toHaveBeenCalled();
      expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.student.count).not.toHaveBeenCalled();
    });
  });

  describe("how many, and in what order", () => {
    it("has no paging: page and pageSize are ignored and there is no skip", async () => {
      await exported({ page: "3", pageSize: "10" });
      expect(findManyArgs().skip).toBeUndefined();
      expect(findManyArgs().take).toBe(20000);
    });

    it("sorts by surname, then first name, then id so the same file comes out every time", async () => {
      await exported();
      expect(findManyArgs().orderBy).toEqual([{ surname: "asc" }, { name: "asc" }, { id: "asc" }]);
    });

    it("returns every row when the matches fit", async () => {
      mockPrisma.student.findMany.mockResolvedValue([student(), student({ registrationNumber: "DSCS-0002-STD" })]);
      mockPrisma.student.count.mockResolvedValue(2);
      const { body } = await exported();
      expect(body.data.rows).toHaveLength(2);
      expect(body.data.total).toBe(2);
      expect(body.data.truncated).toBe(false);
    });

    it("keeps the first 20000 and says so when more match, never silently", async () => {
      const first = Array.from({ length: 20000 }, (_, index) => student({ registrationNumber: `R-${index}` }));
      mockPrisma.student.findMany.mockResolvedValue(first);
      mockPrisma.student.count.mockResolvedValue(23517);

      const { status, body } = await exported();

      expect(status).toBe(200);
      expect(findManyArgs().take).toBe(20000);
      expect(body.data.rows).toHaveLength(20000);
      expect(body.data.rows[0][0]).toBe("R-0");
      expect(body.data.rows[19999][0]).toBe("R-19999");
      expect(body.data.total).toBe(23517); // how many matched, not how many came back
      expect(body.data.truncated).toBe(true);
    });

    it("is not truncated when exactly the cap matches", async () => {
      mockPrisma.student.findMany.mockResolvedValue(Array.from({ length: 20000 }, () => student()));
      mockPrisma.student.count.mockResolvedValue(20000);
      const { body } = await exported();
      expect(body.data.truncated).toBe(false);
      expect(body.data.total).toBe(20000);
    });

    describe("with a small cap", () => {
      const build = (cap: number) => buildStudentExport(reqFor(), { cap });

      it("asks for no more than the cap and flags the cut", async () => {
        mockPrisma.student.findMany.mockResolvedValue([student(), student()]);
        mockPrisma.student.count.mockResolvedValue(5);

        const data = await build(2);

        expect(findManyArgs().take).toBe(2);
        expect(data.rows).toHaveLength(2);
        expect(data.total).toBe(5);
        expect(data.truncated).toBe(true);
      });

      it("does not flag a file that holds everything that matched", async () => {
        mockPrisma.student.findMany.mockResolvedValue([student(), student()]);
        mockPrisma.student.count.mockResolvedValue(2);
        expect((await build(2)).truncated).toBe(false);

        mockPrisma.student.findMany.mockResolvedValue([student()]);
        mockPrisma.student.count.mockResolvedValue(1);
        expect((await build(2)).truncated).toBe(false);
      });
    });
  });

  describe("what never leaves the server", () => {
    // Stand-ins for everything the file must not carry, planted on the row as if a query had
    // returned them. None may appear anywhere in the response.
    const SECRETS: Record<string, unknown> = {
      id: 7340291,
      parentId: 4455,
      passportUrl: "https://cdn.example.com/passports/private-photo.jpeg",
      password: "$2a$10$abcdefghijklmnopqrstuv",
      token: "tok_live_abc123",
      resetPasswordToken: "reset-code-778899",
      lifestyle: "allergic to peanuts",
      feeCategory: "returning",
      withdrawnReason: "could not pay fees",
      email: "ada.private@student.example",
    };

    it("leaves every one of them out of the response", async () => {
      mockPrisma.student.findMany.mockResolvedValue([student(SECRETS)]);
      mockPrisma.student.count.mockResolvedValue(1);

      const { body } = await exported();
      const sent = json(body);

      for (const [key, value] of Object.entries(SECRETS)) {
        expect(sent).not.toContain(String(value));
        expect(sent).not.toContain(`"${key}"`);
      }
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

      for (const forbidden of ["id", "parentId", "passportUrl", "password", "token", "lifestyle", "feeCategory", "withdrawnReason", "email"]) {
        expect(read).not.toContain(forbidden);
      }
      expect(findManyArgs()).not.toHaveProperty("include");
    });

    it("reads exactly the columns it shows", async () => {
      await exported();
      expect(findManyArgs().select).toEqual({
        registrationNumber: true,
        surname: true,
        name: true,
        otherNames: true,
        gender: true,
        dateOfBirth: true,
        status: true,
        guardianName: true,
        guardianNumber: true,
        guardianEmail: true,
        class: { select: { name: true, campus: { select: { name: true } } } },
        classGroup: { select: { name: true } },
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
      const { status, body } = await run(exportStudents, reqFor({}, { schoolId: undefined }));
      expect(status).toBe(400);
      expect(body).toEqual({ success: false, message: "School ID is required" });
      expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.student.count).not.toHaveBeenCalled();
    });

    it("hands a failed read to next and sends nothing", async () => {
      const failure = new Error("connection lost");
      mockPrisma.student.findMany.mockRejectedValue(failure);
      const { error, res } = await exported();
      expect(error).toBe(failure);
      expect(res.json).not.toHaveBeenCalled();
      expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it("hands a failed count to next too", async () => {
      const failure = new Error("count failed");
      mockPrisma.student.count.mockRejectedValue(failure);
      const { error } = await exported();
      expect(error).toBe(failure);
    });
  });

  describe("the record of who took it", () => {
    it("logs who, for which school, and how much, without a name or any search text", async () => {
      mockPrisma.student.findMany.mockResolvedValue([student(), student()]);
      mockPrisma.student.count.mockResolvedValue(2);

      await exported({ name: "Ada Okafor" });

      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith("[STUDENT_EXPORT]", {
        schoolId: 7,
        actorId: 9,
        rows: 2,
        total: 2,
        truncated: false,
      });
      expect(json(mockLogger.info.mock.calls)).not.toContain("Okafor");
    });
  });
});

export {};
