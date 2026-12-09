// Editing the subjects and classes a teacher teaches. The list is saved as a whole:
// what is already there stays untouched, what is missing is removed, what is new is
// added, and either everything applies or nothing does.
const mockPrisma: any = {
  staff: { findFirst: jest.fn() },
  class: { findMany: jest.fn() },
  subject: { findMany: jest.fn() },
  teacherAssignment: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("../util/prisma", () => mockPrisma);
const mockNotify = jest.fn();
jest.mock("../util/notify", () => ({ createNotification: (...a: any[]) => mockNotify(...a) }));

/* eslint-disable @typescript-eslint/no-var-requires */
const { setStaffAssignments } = require("../controller/admin/StaffController");
const { setStaffAssignmentsSchema } = require("../schemas/adminSchemas");

const call = async (body: object, over: object = {}) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await setStaffAssignments({ schoolId: 7, params: { staffId: "12" }, body, ...over }, res, next);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

const JSS1 = { id: 1, name: "JSS 1" };
const JSS2 = { id: 2, name: "JSS 2" };
const MATHS = { id: 10, name: "Mathematics" };
const ENGLISH = { id: 11, name: "English" };
const row = (id: number, classId: number | null, subjectId: number | null) => ({ id, staffId: 12, classId, subjectId, campusId: null });

// Like the database: only the ids asked for come back. (The id list sits at the top of
// the filter, or first inside AND when a campus scope is added to it.)
const askedFor = (where: any) => (where.AND ? where.AND[0] : where).id.in as number[];
const lookup = (rows: { id: number }[]) => async ({ where }: any) => rows.filter((r) => askedFor(where).includes(r.id));

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.staff.findFirst.mockResolvedValue({ id: 12, schoolId: 7 });
  mockPrisma.class.findMany.mockImplementation(lookup([JSS1, JSS2]));
  mockPrisma.subject.findMany.mockImplementation(lookup([MATHS, ENGLISH]));
  mockPrisma.teacherAssignment.findMany.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockPrisma));
});

const created = () => mockPrisma.teacherAssignment.createMany.mock.calls[0]?.[0].data;
const removed = () => mockPrisma.teacherAssignment.deleteMany.mock.calls[0]?.[0].where.id.in;

describe("saving a teacher's subjects and classes", () => {
  it("adds what is new, removes what is gone and leaves the rest alone", async () => {
    // on the teacher now: Maths in JSS 1, English in JSS 1.   Wanted: Maths in JSS 1, Maths in JSS 2.
    mockPrisma.teacherAssignment.findMany
      .mockResolvedValueOnce([row(1, 1, 10), row(2, 1, 11)]) // inside the transaction
      .mockResolvedValueOnce([row(1, 1, 10), row(3, 2, 10)]); // the list sent back
    const { status, body } = await call({
      assignments: [{ classId: 1, subjectId: 10 }, { classId: 2, subjectId: 10 }],
    });
    expect(status).toBe(200);
    expect(removed()).toEqual([2]); // English in JSS 1
    expect(created()).toEqual([{ staffId: 12, classId: 2, subjectId: 10 }]); // Maths in JSS 2
    expect(body.data).toMatchObject({ added: 1, removed: 1, unchanged: 1 });
    expect(body.data.assignments).toHaveLength(2);
  });

  it("writes nothing and tells nobody when the list has not changed", async () => {
    mockPrisma.teacherAssignment.findMany.mockResolvedValue([row(1, 1, 10)]);
    const { body } = await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(mockPrisma.teacherAssignment.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.teacherAssignment.createMany).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(body.data).toMatchObject({ added: 0, removed: 0, unchanged: 1 });
  });

  it("an empty list takes every assignment off the teacher", async () => {
    mockPrisma.teacherAssignment.findMany.mockResolvedValue([row(1, 1, 10), row(2, 2, 11)]);
    const { status } = await call({ assignments: [] });
    expect(status).toBe(200);
    expect(removed()).toEqual([1, 2]);
    expect(mockPrisma.teacherAssignment.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.class.findMany).not.toHaveBeenCalled(); // nothing to look up
  });

  it("counts the same pair sent twice once", async () => {
    await call({ assignments: [{ classId: 1, subjectId: 10 }, { classId: 1, subjectId: 10 }] });
    expect(created()).toEqual([{ staffId: 12, classId: 1, subjectId: 10 }]);
  });

  it("tidies a pair that was on the teacher twice: one stays, the repeat goes", async () => {
    mockPrisma.teacherAssignment.findMany.mockResolvedValue([row(1, 1, 10), row(4, 1, 10)]);
    await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(removed()).toEqual([4]);
    expect(mockPrisma.teacherAssignment.createMany).not.toHaveBeenCalled();
  });

  it("clears out a half-filled old row (no class or no subject)", async () => {
    mockPrisma.teacherAssignment.findMany.mockResolvedValue([row(5, null, 10), row(6, 1, null)]);
    await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(removed()).toEqual([5, 6]);
    expect(created()).toEqual([{ staffId: 12, classId: 1, subjectId: 10 }]);
  });

  it("runs the removals and additions inside one transaction", async () => {
    await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("telling the teacher", () => {
  it("sends one note that names what was added and how many were removed", async () => {
    mockPrisma.teacherAssignment.findMany.mockResolvedValueOnce([row(2, 1, 11)]).mockResolvedValue([]);
    await call({ assignments: [{ classId: 2, subjectId: 10 }] });
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify.mock.calls[0][0]).toMatchObject({
      recipientType: "teacher",
      recipientId: 12,
      schoolId: 7,
      type: "assignment",
      message: "Added: Mathematics (JSS 2). 1 removed.",
    });
  });
});

describe("refusing a bad request, and writing nothing", () => {
  const nothingWritten = () => {
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.teacherAssignment.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.teacherAssignment.deleteMany).not.toHaveBeenCalled();
  };

  it("a staff id that is not a number", async () => {
    const { status } = await call({ assignments: [] }, { params: { staffId: "abc" } });
    expect(status).toBe(400);
    nothingWritten();
  });

  it("a staff member who is not in this school (or the admin's campus)", async () => {
    mockPrisma.staff.findFirst.mockResolvedValue(null);
    const { status, body } = await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(status).toBe(404);
    expect(body.message).toBe("Staff not found");
    nothingWritten();
  });

  it("looks the staff member up inside this school", async () => {
    await call({ assignments: [] });
    expect(JSON.stringify(mockPrisma.staff.findFirst.mock.calls[0][0].where)).toContain('"schoolId":7');
  });

  it("a class that is not in this school", async () => {
    // class 99 does not exist here, so only class 1 comes back
    const { status, body } = await call({ assignments: [{ classId: 1, subjectId: 10 }, { classId: 99, subjectId: 10 }] });
    expect(status).toBe(404);
    expect(body.message).toBe("Class not found");
    nothingWritten();
  });

  it("a subject that is not in this school", async () => {
    const { status, body } = await call({ assignments: [{ classId: 1, subjectId: 10 }, { classId: 1, subjectId: 99 }] });
    expect(status).toBe(404);
    expect(body.message).toBe("Subject not found");
    nothingWritten();
  });

  it("hands an unexpected failure to the error middleware", async () => {
    mockPrisma.$transaction.mockRejectedValue(new Error("db down"));
    const { next, status } = await call({ assignments: [{ classId: 1, subjectId: 10 }] });
    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe("a campus-restricted admin", () => {
  it("cannot remove a teacher's assignments to classes in campuses they do not manage", async () => {
    const restricted = { campusIds: [3] };
    // inside the transaction the teacher has JSS 1 (this admin's campus) and a class 99 elsewhere
    mockPrisma.teacherAssignment.findMany.mockResolvedValueOnce([row(1, 1, 10), row(8, 99, 10)]).mockResolvedValue([]);
    // the one lookup that happens: which of the teacher's existing classes (1 and 99) the admin can reach
    mockPrisma.class.findMany.mockResolvedValueOnce([{ id: 1 }]);
    await call({ assignments: [] }, restricted);
    expect(removed()).toEqual([1]); // class 99's row is left alone
  });

  it("is limited to their own campuses when checking the classes named", async () => {
    await call({ assignments: [{ classId: 1, subjectId: 10 }] }, { campusIds: [3] });
    expect(JSON.stringify(mockPrisma.class.findMany.mock.calls[0][0].where)).toContain('"campusId":{"in":[3]}');
  });
});

describe("the request body check", () => {
  const ok = (v: unknown) => setStaffAssignmentsSchema.validate(v).error === undefined;

  it("accepts a list of pairs, and an empty list", () => {
    expect(ok({ assignments: [{ classId: 1, subjectId: 2 }] })).toBe(true);
    expect(ok({ assignments: [] })).toBe(true);
  });

  it.each([
    ["no list at all", {}],
    ["a list that is not a list", { assignments: "x" }],
    ["a pair with no class", { assignments: [{ subjectId: 2 }] }],
    ["a pair with no subject", { assignments: [{ classId: 1 }] }],
    ["a class that is not a whole number", { assignments: [{ classId: 1.5, subjectId: 2 }] }],
    ["more than 500 pairs", { assignments: Array.from({ length: 501 }, (_, i) => ({ classId: i + 1, subjectId: 1 })) }],
  ])("refuses %s", (_name, body) => {
    expect(ok(body)).toBe(false);
  });
});

export {};
