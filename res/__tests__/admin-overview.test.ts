// The dashboard's overview (GET /overview). Its Students total, and the boys and girls split,
// have to be the same people the Students page counts: current (active) students. A withdrawn
// or graduated student stays on record, but is not part of the school's day-to-day numbers, so
// counting one here made the dashboard disagree with the page it links to.
const mockPrisma = {
  student: { count: jest.fn() },
  staff: { count: jest.fn() },
  campus: { count: jest.fn() },
  exam: { findMany: jest.fn() },
  academicSession: { findFirst: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../util/logLoginEvent", () => ({ logLoginEvent: jest.fn() }));
jest.mock("../Services/EmailService", () => ({ sendEmail: jest.fn() }));
jest.mock("../controller/public/publicController", () => ({ schoolMediaUrl: jest.fn() }));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { getOverview } = require("../controller/admin/admin");
const { buildStudentListWhere } = require("../util/studentListFilter");

const SCOPE_IDS = [1, 2];

const reqFor = (over: object = {}) => ({ schoolId: 7, campusIds: null, user: { id: 9 }, query: {}, params: {}, body: {}, ...over });
const restricted = () => reqFor({ campusIds: SCOPE_IDS });

const call = async (req: object) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getOverview(req, res, next);
  return { res, next, status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0] };
};

// The three student counts, in the order the handler asks for them: everyone, boys, girls.
const studentWheres = () => mockPrisma.student.count.mock.calls.map(([arg]) => arg.where);

// A small school: 8 current students, and 6 who have left (they are still on record).
type Row = { status: string; gender: string };
const rows = (n: number, status: string, gender: string): Row[] => Array.from({ length: n }, () => ({ status, gender }));
const SCHOOL: Row[] = [
  ...rows(5, "active", "Male"),
  ...rows(3, "active", "Female"),
  ...rows(2, "withdrawn", "Male"),
  ...rows(4, "graduated", "Female"),
];
// Answers a student count the way the database would, for a plain (unscoped) where.
const countIn = (table: Row[], where: Record<string, unknown>) =>
  table.filter((row) => Object.entries(where).every(([key, value]) => key === "schoolId" || row[key as keyof Row] === value)).length;

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.student.count.mockResolvedValue(0);
  mockPrisma.staff.count.mockResolvedValue(0);
  mockPrisma.campus.count.mockResolvedValue(0);
  mockPrisma.exam.findMany.mockResolvedValue([]);
  mockPrisma.academicSession.findFirst.mockResolvedValue(null);
});

describe("getOverview students", () => {
  it("counts current students only: every student count asks for status active", async () => {
    await call(reqFor());

    const wheres = studentWheres();
    expect(wheres).toHaveLength(3);
    expect(wheres).toEqual([
      { schoolId: 7, status: "active" },
      { schoolId: 7, status: "active", gender: "Male" },
      { schoolId: 7, status: "active", gender: "Female" },
    ]);
  });

  it("asks for exactly the students the Students page counts", async () => {
    await call(reqFor());

    // The page's own where-building, for its total and its male and female counts.
    expect(studentWheres()).toEqual([
      buildStudentListWhere(reqFor(), {}),
      buildStudentListWhere(reqFor(), { gender: "Male" }),
      buildStudentListWhere(reqFor(), { gender: "Female" }),
    ]);
  });

  it("keeps the campus scope next to the status, for a campus sub-admin", async () => {
    await call(restricted());

    const wheres = studentWheres();
    expect(wheres).toHaveLength(3);
    for (const where of wheres) {
      expect(JSON.stringify(where)).toContain('"status":"active"');
      expect(JSON.stringify(where)).toContain('"in":[1,2]');
      expect(JSON.stringify(where)).toContain('"schoolId":7');
    }
    // And still the same people as the Students page for that admin.
    expect(wheres).toEqual([
      buildStudentListWhere(restricted(), {}),
      buildStudentListWhere(restricted(), { gender: "Male" }),
      buildStudentListWhere(restricted(), { gender: "Female" }),
    ]);
  });

  it("leaves withdrawn and graduated students out of the total and the percentages", async () => {
    mockPrisma.student.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => countIn(SCHOOL, where));

    const { body } = await call(reqFor());

    // 5 boys and 3 girls are current. Counting the 6 who left as well would give 14 students, 50% each.
    expect(body.data.students).toEqual({ total: 8, boys: 63, girls: 37 });
  });

  it("gives 0 and 0 when no current student has a gender on record", async () => {
    mockPrisma.student.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      countIn([...rows(3, "active", ""), ...rows(2, "withdrawn", "Male")], where),
    );

    const { body } = await call(reqFor());

    expect(body.data.students).toEqual({ total: 3, boys: 0, girls: 0 });
  });

  it("gives 100 and 0 when every current student is a boy", async () => {
    mockPrisma.student.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      countIn([...rows(4, "active", "Male"), ...rows(9, "graduated", "Female")], where),
    );

    const { body } = await call(reqFor());

    expect(body.data.students).toEqual({ total: 4, boys: 100, girls: 0 });
  });
});

describe("getOverview", () => {
  it("keeps its response shape, and counts staff and campuses as before", async () => {
    mockPrisma.student.count.mockResolvedValueOnce(8).mockResolvedValueOnce(5).mockResolvedValueOnce(3);
    mockPrisma.staff.count.mockResolvedValue(12);
    mockPrisma.campus.count.mockResolvedValue(2);
    const exam = { id: 1, name: "Mid-term", createdAt: new Date("2026-11-01T00:00:00.000Z"), class: { name: "JSS 1", customName: null }, subject: { name: "Maths" } };
    mockPrisma.exam.findMany.mockResolvedValue([exam]);
    mockPrisma.academicSession.findFirst.mockResolvedValue({ id: 3, name: "2026/2027", terms: [{ id: 5, name: "First Term" }] });

    const { status, body } = await call(reqFor());

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: {
        students: { total: 8, boys: 63, girls: 37 },
        staff: { total: 12 },
        campuses: { total: 2 },
        bill: null,
        upcomingExams: [exam],
        activeSession: { id: 3, name: "2026/2027" },
        activeTerm: { id: 5, name: "First Term" },
        noticeBoard: null,
      },
    });
    // Only students are limited to current ones: staff and campuses are asked for as they always were.
    expect(mockPrisma.staff.count.mock.calls[0][0].where).toEqual({ schoolId: 7 });
    expect(mockPrisma.campus.count.mock.calls[0][0].where).toEqual({ schoolId: 7 });
  });

  it("has no session or term to show before the school sets one", async () => {
    const { body } = await call(reqFor());

    expect(body.data.activeSession).toBeNull();
    expect(body.data.activeTerm).toBeNull();
  });

  it("answers 400 and counts nothing without a school", async () => {
    const { res, body } = await call(reqFor({ schoolId: undefined }));

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body).toEqual({ message: "School ID required" });
    expect(mockPrisma.student.count).not.toHaveBeenCalled();
  });

  it("hands a failed query to the error handler", async () => {
    const down = new Error("db down");
    mockPrisma.student.count.mockRejectedValue(down);

    const { res, next } = await call(reqFor());

    expect(next).toHaveBeenCalledWith(down);
    expect(res.json).not.toHaveBeenCalled();
  });
});

export {};
