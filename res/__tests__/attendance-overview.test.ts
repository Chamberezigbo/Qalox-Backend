jest.mock("../util/prisma", () => ({
  teacherAssignment: { findMany: jest.fn(), findFirst: jest.fn() },
  class: { findFirst: jest.fn(), findMany: jest.fn() },
  staff: { findFirst: jest.fn() },
  classGroup: { findFirst: jest.fn() },
  student: { findMany: jest.fn() },
  attendance: { findMany: jest.fn(), groupBy: jest.fn() },
}));

export {};
const prismaMock = require("../util/prisma");
const controller = require("../controller/admin/AttendanceOverviewController");
const { parseIsoDate, weekDays, summarizeStudent } = require("../util/attendanceWeek");

const mockRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const req = (query: any, extra: any = {}) => ({ schoolId: 1, campusIds: null, query, ...extra });
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("week helpers", () => {
  it("gives Monday to Friday for any day in the week", () => {
    const expected = ["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"];
    expect(weekDays(parseIsoDate("2026-11-11"))).toEqual(expected);
    expect(weekDays(parseIsoDate("2026-11-09"))).toEqual(expected);
    expect(weekDays(parseIsoDate("2026-11-15"))).toEqual(expected); // Sunday belongs to the week just ended
  });
  it("rejects dates that are not real", () => {
    expect(parseIsoDate("2026-02-31")).toBeNull();
    expect(parseIsoDate("11/11/2026")).toBeNull();
  });
  it("counts late as attended, over the days that were marked", () => {
    expect(summarizeStudent(["present", "late", "absent", null, null])).toEqual({ present: 1, absent: 1, late: 1, pct: 67 });
    expect(summarizeStudent([null, null, null, null, null]).pct).toBe(0);
  });
});

describe("listTeachers", () => {
  it("groups each teacher's classes once", async () => {
    prismaMock.teacherAssignment.findMany.mockResolvedValue([
      { staff: { id: 1, name: "Ade", registrationNumber: "T1" }, class: { id: 10, name: "JSS 1", customName: null, campusId: null } },
      { staff: { id: 1, name: "Ade", registrationNumber: "T1" }, class: { id: 10, name: "JSS 1", customName: null, campusId: null } },
      { staff: { id: 1, name: "Ade", registrationNumber: "T1" }, class: { id: 11, name: "JSS 2", customName: null, campusId: null } },
    ]);
    const res = mockRes();
    await controller.listTeachers(req({}), res, jest.fn());
    const data = res.json.mock.calls[0][0].data;
    expect(data).toHaveLength(1);
    expect(data[0].classes.map((c: any) => c.id)).toEqual([10, 11]);
  });

  it("limits a campus sub-admin to their campuses", async () => {
    prismaMock.teacherAssignment.findMany.mockResolvedValue([]);
    await controller.listTeachers(req({}, { campusIds: [4] }), mockRes(), jest.fn());
    const where = prismaMock.teacherAssignment.findMany.mock.calls.at(-1)[0].where;
    expect(JSON.stringify(where)).toContain('"campusId":{"in":[4]}');
    expect(where.class).toBeDefined();
  });
});

describe("broadsheet", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.class.findFirst.mockResolvedValue({ id: 10, name: "JSS 1", customName: null });
    prismaMock.staff.findFirst.mockResolvedValue({ id: 1, name: "Ade", registrationNumber: "T1" });
    prismaMock.teacherAssignment.findFirst.mockResolvedValue({ id: 99 });
    prismaMock.student.findMany.mockResolvedValue([
      { id: 5, name: "Bola", surname: "Ojo", otherNames: "", registrationNumber: "S5" },
      { id: 6, name: "Chi", surname: "Eze", otherNames: "", registrationNumber: "S6" },
    ]);
    prismaMock.attendance.findMany.mockResolvedValue([
      { studentId: 5, date: day("2026-11-09"), status: "present", markedByStaff: { name: "Ade" } },
      { studentId: 6, date: day("2026-11-09"), status: "absent", markedByStaff: { name: "Ade" } },
      { studentId: 5, date: day("2026-11-10"), status: "late", markedByStaff: { name: "Sub Teacher" } },
    ]);
  });

  it("builds the week with totals and which days were taken", async () => {
    const res = mockRes();
    await controller.broadsheet(req({ staffId: "1", classId: "10", weekStart: "2026-11-11" }), res, jest.fn());
    const { data } = res.json.mock.calls[0][0];
    expect(data.week.days[0]).toBe("2026-11-09");
    expect(data.students[0]).toMatchObject({ id: 5, days: ["present", "late", null, null, null], present: 1, late: 1, pct: 100 });
    expect(data.students[1]).toMatchObject({ id: 6, absent: 1, pct: 0 });
    expect(data.daySummary.map((d: any) => d.taken)).toEqual([true, true, false, false, false]);
    expect(data.daySummary[1].markedBy).toEqual(["Sub Teacher"]);
    expect(data.totals).toMatchObject({ present: 1, absent: 1, late: 1, classRate: 67, daysTaken: 2 });
  });

  it("404s a class or teacher the admin cannot see (another campus)", async () => {
    prismaMock.class.findFirst.mockResolvedValue(null);
    const res = mockRes();
    await controller.broadsheet(req({ staffId: "1", classId: "10" }, { campusIds: [4] }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(prismaMock.student.findMany).not.toHaveBeenCalled();
  });

  it("404s when the teacher is not assigned to the class", async () => {
    prismaMock.teacherAssignment.findFirst.mockResolvedValue(null);
    const res = mockRes();
    await controller.broadsheet(req({ staffId: "1", classId: "10" }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0].message).toContain("does not take attendance");
  });

  it("rejects bad input", async () => {
    let res = mockRes();
    await controller.broadsheet(req({ classId: "10" }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    res = mockRes();
    await controller.broadsheet(req({ staffId: "1", classId: "10", weekStart: "nonsense" }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe("stats", () => {
  const run = async (query: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const res = mockRes();
    const next = jest.fn();
    await controller.stats(req(query, extra), res, next);
    return { res, next, body: res.json.mock.calls[0]?.[0] };
  };
  // What groupBy hands back: one row per class and status, with how many attendance rows it grouped.
  const rowsOf = (...rows: Array<[number, string, number]>) =>
    rows.map(([classId, status, n]) => ({ classId, status, _count: { _all: n } }));
  // One class's day. A status nobody has is not in groupBy's answer at all, so it is left out here too.
  const dayOf = (present: number, late: number, absent: number) =>
    rowsOf([10, "present", present], [10, "late", late], [10, "absent", absent]).filter((r) => r._count._all > 0);

  beforeEach(() => {
    prismaMock.class.findMany.mockReset();
    prismaMock.attendance.groupBy.mockReset();
    prismaMock.class.findMany.mockResolvedValue([{ id: 10 }]);
    prismaMock.attendance.groupBy.mockResolvedValue([]);
  });
  afterEach(() => jest.useRealTimers());

  it("counts the classes and students from the day's attendance rows", async () => {
    prismaMock.class.findMany.mockResolvedValue([{ id: 10 }, { id: 11 }, { id: 12 }]);
    prismaMock.attendance.groupBy.mockResolvedValue(
      rowsOf([10, "present", 20], [10, "late", 2], [10, "absent", 3], [11, "present", 15], [11, "absent", 5]),
    );

    const { res, body } = await run({ date: "2026-11-11" });

    expect(res.status).not.toHaveBeenCalled();
    expect(body).toEqual({
      success: true,
      data: {
        date: "2026-11-11",
        isSchoolDay: true,
        // Class 10 has three rows and is still one class; class 12 has none.
        classes: { total: 3, marked: 2, notMarked: 1 },
        students: { marked: 45, present: 35, late: 2, absent: 8 },
        rate: 82, // (35 + 2) / 45
      },
    });
  });

  it("asks for that date's rows of active students, in the classes it found and no others", async () => {
    prismaMock.class.findMany.mockResolvedValue([{ id: 10 }, { id: 11 }]);

    await run({ date: "2026-11-11" });

    expect(prismaMock.attendance.groupBy).toHaveBeenCalledTimes(1);
    expect(prismaMock.attendance.groupBy.mock.calls[0][0]).toEqual({
      by: ["classId", "status"],
      where: { date: day("2026-11-11"), classId: { in: [10, 11] }, student: { status: "active" } },
      _count: { _all: true },
    });
  });

  it("only counts a class a teacher could mark: one with a teacher assigned and an active student", async () => {
    await run({ date: "2026-11-11" });

    expect(prismaMock.class.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.class.findMany.mock.calls[0][0]).toEqual({
      where: {
        schoolId: 1,
        assignments: { some: { staff: { schoolId: 1 } } },
        students: { some: { status: "active" } },
      },
      select: { id: true },
    });
  });

  describe("rate", () => {
    it.each([
      ["rounds down", 1, 0, 2, 33], // 1 of 3
      ["rounds up", 2, 0, 1, 67], // 2 of 3
      ["rounds a half up", 1, 0, 7, 13], // 12.5
      ["counts late as attended", 0, 3, 1, 75],
      ["is 0 when everyone marked is absent", 0, 0, 4, 0],
      ["is 100 when nobody is absent", 5, 0, 0, 100],
    ])("%s", async (_name, present, late, absent, rate) => {
      prismaMock.attendance.groupBy.mockResolvedValue(dayOf(present, late, absent));

      const { body } = await run({ date: "2026-11-11" });

      expect(body.data.students).toEqual({ marked: present + late + absent, present, late, absent });
      expect(body.data.rate).toBe(rate);
    });

    it("is null, not 0, while nothing is marked", async () => {
      prismaMock.class.findMany.mockResolvedValue([{ id: 10 }, { id: 11 }]);
      prismaMock.attendance.groupBy.mockResolvedValue([]);

      const { body } = await run({ date: "2026-11-11" });

      expect(body.data.rate).toBeNull();
      expect(body.data.students).toEqual({ marked: 0, present: 0, late: 0, absent: 0 });
      expect(body.data.classes).toEqual({ total: 2, marked: 0, notMarked: 2 });
    });
  });

  it("counts only present, late and absent as students, though a class with any row is marked", async () => {
    prismaMock.attendance.groupBy.mockResolvedValue(rowsOf([10, "excused", 4], [10, "constructor", 1], [10, "present", 2]));

    const { body } = await run({ date: "2026-11-11" });

    expect(body.data.students).toEqual({ marked: 2, present: 2, late: 0, absent: 0 });
    expect(body.data.classes).toEqual({ total: 1, marked: 1, notMarked: 0 });
  });

  describe("isSchoolDay", () => {
    it.each([
      ["2026-11-09", "Monday", true],
      ["2026-11-13", "Friday", true],
      ["2026-11-14", "Saturday", false],
      ["2026-11-15", "Sunday", false],
    ])("%s is a %s: %s", async (date, _weekday, isSchoolDay) => {
      const { body } = await run({ date });

      expect(body.data.date).toBe(date);
      expect(body.data.isSchoolDay).toBe(isSchoolDay);
    });

    it("still counts a weekend's rows, in case a school marked one", async () => {
      prismaMock.attendance.groupBy.mockResolvedValue(dayOf(3, 0, 1));

      const { body } = await run({ date: "2026-11-14" });

      expect(body.data.isSchoolDay).toBe(false);
      expect(body.data.students.marked).toBe(4);
    });
  });

  describe("date", () => {
    it.each(["nonsense", "2026-02-31", "11/11/2026", "2026-1-1", "2026-11-11T10:00:00Z"])(
      "answers 400 for %j without reading anything",
      async (date) => {
        const { res, next, body } = await run({ date });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(body).toEqual({ success: false, message: expect.stringContaining("date must be a date") });
        expect(next).not.toHaveBeenCalled();
        expect(prismaMock.class.findMany).not.toHaveBeenCalled();
        expect(prismaMock.attendance.groupBy).not.toHaveBeenCalled();
      },
    );

    it("answers 400 when the date is sent more than once, or as an object", async () => {
      for (const date of [["2026-11-11", "2026-11-12"], ["2026-11-11"], { a: "2026-11-11" }]) {
        const { res } = await run({ date });
        expect(res.status).toHaveBeenCalledWith(400);
      }
      expect(prismaMock.class.findMany).not.toHaveBeenCalled();
    });

    describe("today", () => {
      // Late on a Saturday in UTC, already Sunday in Lagos: the day has to be UTC's.
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date("2026-11-14T23:30:00.000Z") });
      });

      it("is the date when none is sent, in UTC", async () => {
        const { body } = await run({});

        expect(body.data.date).toBe("2026-11-14");
        expect(body.data.isSchoolDay).toBe(false);
        expect(prismaMock.attendance.groupBy.mock.calls[0][0].where.date).toEqual(day("2026-11-14"));
      });

      it("is the date when an empty one is sent", async () => {
        const { res, body } = await run({ date: "" });

        expect(res.status).not.toHaveBeenCalled();
        expect(body.data.date).toBe("2026-11-14");
      });

      it("gives way to a date that is sent", async () => {
        const { body } = await run({ date: "2026-11-11" });

        expect(body.data.date).toBe("2026-11-11");
        expect(prismaMock.attendance.groupBy.mock.calls[0][0].where.date).toEqual(day("2026-11-11"));
      });
    });
  });

  describe("scope", () => {
    it("limits a campus sub-admin to the classes and the teachers of their campuses", async () => {
      await run({ date: "2026-11-11" }, { campusIds: [4] });

      const where = prismaMock.class.findMany.mock.calls[0][0].where;
      const own = { campusId: { in: [4] } };
      expect(where.AND[1]).toEqual(own); // the class's campus
      expect(where.AND[0]).toMatchObject({ schoolId: 1, students: { some: { status: "active" } } });
      expect(where.AND[0].assignments.some.staff).toEqual({ AND: [{ schoolId: 1 }, own] }); // and the teacher's
      // The campus filter is on both, and nothing else in the query names a campus.
      expect(JSON.stringify(where).match(/"campusId"/g)).toHaveLength(2);
    });

    it("counts attendance only in the classes that passed that filter", async () => {
      prismaMock.class.findMany.mockResolvedValue([{ id: 31 }]);

      await run({ date: "2026-11-11" }, { campusIds: [4] });

      expect(prismaMock.attendance.groupBy.mock.calls[0][0].where.classId).toEqual({ in: [31] });
    });

    it("adds no campus filter for an admin who may work in every campus", async () => {
      await run({ date: "2026-11-11" }, { campusIds: null });

      const where = prismaMock.class.findMany.mock.calls[0][0].where;
      expect(JSON.stringify(where)).not.toContain("campusId");
      expect(where.schoolId).toBe(1);
    });

    it("takes the school and the campuses from the signed-in admin, never from the query string", async () => {
      await run({ date: "2026-11-11", schoolId: "2", campusId: "9", campusIds: "9" }, { campusIds: [4] });

      const where = JSON.stringify(prismaMock.class.findMany.mock.calls[0][0].where);
      expect(where).toContain('"schoolId":1');
      expect(where).toContain('"campusId":{"in":[4]}');
      expect(where).not.toContain('"schoolId":2');
      expect(where).not.toContain("9");
    });

    it("counts nothing when the request has no school, rather than every school", async () => {
      const { res } = await run({ date: "2026-11-11" }, { schoolId: undefined });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(prismaMock.class.findMany).not.toHaveBeenCalled();
      expect(prismaMock.attendance.groupBy).not.toHaveBeenCalled();
    });
  });

  it("answers with zeros, and asks for no attendance, when no class qualifies", async () => {
    prismaMock.class.findMany.mockResolvedValue([]);

    const { res, body } = await run({ date: "2026-11-11" });

    expect(res.status).not.toHaveBeenCalled();
    expect(body).toEqual({
      success: true,
      data: {
        date: "2026-11-11",
        isSchoolDay: true,
        classes: { total: 0, marked: 0, notMarked: 0 },
        students: { marked: 0, present: 0, late: 0, absent: 0 },
        rate: null,
      },
    });
    expect(prismaMock.attendance.groupBy).not.toHaveBeenCalled();
  });

  it("hands a failed query to the error handler", async () => {
    const down = new Error("db down");
    prismaMock.class.findMany.mockRejectedValue(down);

    const { res, next } = await run({ date: "2026-11-11" });

    expect(next).toHaveBeenCalledWith(down);
    expect(res.json).not.toHaveBeenCalled();
    expect(prismaMock.attendance.groupBy).not.toHaveBeenCalled();
  });

  it("hands a failed attendance count to the error handler too", async () => {
    const down = new Error("db down");
    prismaMock.attendance.groupBy.mockRejectedValue(down);

    const { res, next } = await run({ date: "2026-11-11" });

    expect(next).toHaveBeenCalledWith(down);
    expect(res.json).not.toHaveBeenCalled();
  });
});
