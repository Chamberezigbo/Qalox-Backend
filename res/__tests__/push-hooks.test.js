// Where a pop-up is triggered: a chat message, a bell notification, published results, a parent alert (new
// fee, low grade, absence). Each trigger must (a) fire only once its own database work has committed,
// (b) send the right message to the right person, and (c) never break, delay or fail what triggered it.
// PushService itself is only spied on here (see push-service.test.js for what it does with a call).
const mockPrisma = {
  school: { findUnique: jest.fn(), update: jest.fn() },
  staff: { findFirst: jest.fn() },
  student: { findFirst: jest.fn(), findMany: jest.fn() },
  class: { findFirst: jest.fn() },
  classGroup: { findFirst: jest.fn() },
  teacherAssignment: { findFirst: jest.fn() },
  chatConversation: { update: jest.fn() },
  chatParticipant: { findFirst: jest.fn(), update: jest.fn() },
  chatMessage: { create: jest.fn() },
  userNotification: { create: jest.fn(), createMany: jest.fn() },
  parentAlert: { create: jest.fn(), createMany: jest.fn(), findMany: jest.fn() },
  studentFee: { findMany: jest.fn() },
  academicTerm: { findFirst: jest.fn() },
  publishedResult: { findFirst: jest.fn(), create: jest.fn() },
  publishedResultRow: { createMany: jest.fn(), findMany: jest.fn() },
  resultSubmission: { deleteMany: jest.fn() },
  subject: { findFirst: jest.fn() },
  attendance: { upsert: jest.fn(), findMany: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../Services/R2Service", () => ({ uploadObject: jest.fn(), getPresignedUrl: jest.fn() }));
jest.mock("../Services/EmailService", () => ({ sendEmail: jest.fn(), sendBulkEmail: jest.fn() }));
jest.mock("../Services/BulkSmsService", () => ({ sendSms: jest.fn() }));
jest.mock("../controller/public/publicController", () => ({ schoolMediaUrl: jest.fn() }));

const PushService = require("../Services/PushService");
const bulkSms = require("../Services/BulkSmsService");
const { createNotification } = require("../util/notify");
const chat = require("../Services/ChatService");
const { notifyNewFees } = require("../Services/FeeNotifyService");
const { AssessmentService } = require("../Services/AssessmentService");
const { AttendanceService } = require("../Services/teacher/AttendanceService");

let notifyUser;
let notifyUsers;
let notifyParentAlerts;

afterAll(() => {
  delete process.env.PUSH_SHOW_DETAILS;
});

/** Lets a promise that nobody waits for settle, so an unhandled rejection would show up inside the test. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.resetAllMocks();
  jest.restoreAllMocks();
  delete process.env.PUSH_SHOW_DETAILS;
  chat._resetRateLimit();
  notifyUser = jest.spyOn(PushService, "notifyUser").mockResolvedValue(1);
  notifyUsers = jest.spyOn(PushService, "notifyUsers").mockResolvedValue(1);
  notifyParentAlerts = jest.spyOn(PushService, "notifyParentAlerts").mockResolvedValue(1);
});

// ---------------------------------------------------------------------------

describe("a bell notification (createNotification)", () => {
  const base = { recipientType: "teacher", recipientId: 3, schoolId: 7, title: "New assignment", message: "Maths is due on Friday", type: "assignment" };

  beforeEach(() => {
    mockPrisma.userNotification.create.mockResolvedValue({});
  });

  it("saves the notification (with its full message), then sends a pop-up that opens its own page", async () => {
    await createNotification({ ...base, link: "/staff/assignments/4" });

    expect(mockPrisma.userNotification.create).toHaveBeenCalledWith({ data: { ...base, link: "/staff/assignments/4" } });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    // The message names children and amounts, so the pop-up (readable on a locked phone) carries the title only.
    expect(notifyUser).toHaveBeenCalledWith("teacher", 3, { title: "New assignment", body: "Open Qalox to see the details.", url: "/staff/assignments/4" });
  });

  it("puts the message in the pop-up when the school has switched details on (PUSH_SHOW_DETAILS=true)", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";

    await createNotification({ ...base, link: "/staff/assignments/4" });

    expect(notifyUser).toHaveBeenCalledWith("teacher", 3, { title: "New assignment", body: "Maths is due on Friday", url: "/staff/assignments/4" });
  });

  it.each([
    ["admin", "/admin/dashboard"],
    ["teacher", "/staff/dashboard"],
    ["student", "/student/dashboard"],
  ])("opens the %s's home page when the notification has no page of its own", async (recipientType, home) => {
    await createNotification({ ...base, recipientType, recipientId: 9 });

    expect(notifyUser).toHaveBeenCalledWith(recipientType, 9, { title: "New assignment", body: "Open Qalox to see the details.", url: home });
  });

  it("sends the pop-up only after the notification has been saved", async () => {
    const order = [];
    mockPrisma.userNotification.create.mockImplementation(async () => {
      await settle();
      order.push("saved");
    });
    notifyUser.mockImplementation(() => {
      order.push("popup");
      return Promise.resolve(1);
    });

    await createNotification(base);

    expect(order).toEqual(["saved", "popup"]);
  });

  it("sends no pop-up for a notification that could not be saved, and still does not throw", async () => {
    mockPrisma.userNotification.create.mockRejectedValue(new Error("db down"));

    await expect(createNotification(base)).resolves.toBeUndefined();

    expect(notifyUser).not.toHaveBeenCalled();
  });

  it("is not broken by a pop-up that throws", async () => {
    notifyUser.mockImplementation(() => {
      throw new Error("boom");
    });
    await expect(createNotification(base)).resolves.toBeUndefined();
  });

  it("is not broken, or left with an unhandled error, by a pop-up that rejects", async () => {
    notifyUser.mockRejectedValue(new Error("boom"));
    await expect(createNotification(base)).resolves.toBeUndefined();
    await settle();
  });

  it("does not wait for the pop-up to finish", async () => {
    notifyUser.mockReturnValue(new Promise(() => {})); // never settles
    await expect(createNotification(base)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------

describe("a chat message (ChatService.sendMessage)", () => {
  const teacher = { type: "STAFF", id: 3, schoolId: 7 };
  const colleague = { type: "STAFF", id: 4, schoolId: 7 };
  const pupil = { type: "STUDENT", id: 40, schoolId: 7 };

  const staffRow = (id) => ({ id, name: `Staff ${id}`, duty: "Teacher", campusId: null });
  const studentRow = (id, classId = 11) => ({ id, name: "Ada", surname: "Obi", classId, campusId: 2, class: { name: "SS 1", campusId: 2 } });
  const thread = (me, other, id = 1) => ({
    id,
    lastReadMessageId: 0,
    conversation: { participants: [{ userType: me.type, userId: me.id }, { userType: other.type, userId: other.id }] },
  });

  function world({ chatStudentsEnabled = true } = {}) {
    mockPrisma.school.findUnique.mockResolvedValue({ id: 7, chatStudentsEnabled });
    mockPrisma.staff.findFirst.mockImplementation(async ({ where }) => staffRow(where.id));
    mockPrisma.student.findFirst.mockImplementation(async ({ where }) => studentRow(where.id));
    mockPrisma.class.findFirst.mockResolvedValue(null);
    mockPrisma.teacherAssignment.findFirst.mockResolvedValue({ id: 1 });
  }

  beforeEach(() => {
    mockPrisma.chatMessage.create.mockResolvedValue({ id: 10, body: "hi", sentAt: new Date(), senderType: "STAFF", senderId: 3, attachmentKey: null });
    mockPrisma.chatConversation.update.mockResolvedValue({});
    mockPrisma.chatParticipant.update.mockResolvedValue({});
  });

  it("pops up for the student when a teacher writes to them: that there is a message, not who or what, the conversation, high urgency", async () => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));

    await chat.sendMessage(teacher, 12, { body: "  Bring your notebook  " });

    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser).toHaveBeenCalledWith(
      "student",
      40,
      { title: "New message", body: "Open Qalox to read it.", url: "/student/messages?c=12", tag: "chat-12", renotify: true },
      { urgency: "high" },
    );
  });

  it("shows the sender's name and the text when the school has switched details on (PUSH_SHOW_DETAILS=true)", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));

    await chat.sendMessage(teacher, 12, { body: "  Bring your notebook  " });

    expect(notifyUser).toHaveBeenCalledWith(
      "student",
      40,
      { title: "Staff 3", body: "Bring your notebook", url: "/student/messages?c=12", tag: "chat-12", renotify: true },
      { urgency: "high" },
    );
  });

  it("pops up for the teacher when a student writes to them, under the student's full name (details on)", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(pupil, teacher, 12));
    mockPrisma.chatMessage.create.mockResolvedValue({ id: 11, body: "x", sentAt: new Date(), senderType: "STUDENT", senderId: 40, attachmentKey: null });

    await chat.sendMessage(pupil, 12, { body: "Good morning sir" });

    expect(notifyUser).toHaveBeenCalledWith(
      "teacher",
      3,
      { title: "Ada Obi", body: "Good morning sir", url: "/staff/messages?c=12", tag: "chat-12", renotify: true },
      { urgency: "high" },
    );
  });

  it("pops up for a colleague as a teacher, opening the staff messages page", async () => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, colleague, 5));

    await chat.sendMessage(teacher, 5, { body: "Staff meeting at 2" });

    expect(notifyUser).toHaveBeenCalledWith("teacher", 4, expect.objectContaining({ url: "/staff/messages?c=5", tag: "chat-5" }), { urgency: "high" });
  });

  it("shows the file's name for a message that is only an attachment (details on)", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));

    await chat.sendMessage(teacher, 12, { file: { originalname: "my work.pdf", buffer: Buffer.from("x"), mimetype: "application/pdf" } });

    expect(notifyUser).toHaveBeenCalledWith("student", 40, expect.objectContaining({ body: "my work.pdf" }), { urgency: "high" });
  });

  it("never pops up for the sender, only for the other person", async () => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));
    await chat.sendMessage(teacher, 12, { body: "hello" });
    expect(notifyUser.mock.calls.map((call) => `${call[0]}:${call[1]}`)).toEqual(["student:40"]);
  });

  it("sends the pop-up after the message, the thread preview and the read marker are saved", async () => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));
    const order = [];
    mockPrisma.chatMessage.create.mockImplementation(async () => {
      order.push("message");
      return { id: 10, body: "hi", sentAt: new Date(), senderType: "STAFF", senderId: 3, attachmentKey: null };
    });
    mockPrisma.chatConversation.update.mockImplementation(async () => order.push("preview"));
    mockPrisma.chatParticipant.update.mockImplementation(async () => order.push("read"));
    notifyUser.mockImplementation(() => {
      order.push("popup");
      return Promise.resolve(1);
    });

    await chat.sendMessage(teacher, 12, { body: "hi" });

    expect(order).toEqual(["message", "preview", "read", "popup"]);
  });

  it.each([
    ["throws", () => notifyUser.mockImplementation(() => { throw new Error("boom"); })],
    ["rejects", () => notifyUser.mockRejectedValue(new Error("boom"))],
    ["never finishes", () => notifyUser.mockReturnValue(new Promise(() => {}))],
  ])("still delivers the message, unharmed, when the pop-up %s", async (_label, breakIt) => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));
    breakIt();

    const sent = await chat.sendMessage(teacher, 12, { body: "hello" });
    await settle();

    expect(sent).toMatchObject({ id: 10, mine: true });
  });

  it.each([
    ["the school has switched student chat off (403)", async () => {
      world({ chatStudentsEnabled: false });
      mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));
      return chat.sendMessage(teacher, 12, { body: "hi" });
    }, 403],
    ["the thread is not theirs (404)", async () => {
      world();
      mockPrisma.chatParticipant.findFirst.mockResolvedValue(null);
      return chat.sendMessage(teacher, 12, { body: "hi" });
    }, 404],
    ["the message is empty (400)", async () => {
      world();
      return chat.sendMessage(teacher, 12, { body: "   " });
    }, 400],
  ])("sends no pop-up when the message is refused: %s", async (_label, attempt, statusCode) => {
    await expect(attempt()).rejects.toMatchObject({ statusCode });
    expect(mockPrisma.chatMessage.create).not.toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it("sends no pop-up when saving the message fails", async () => {
    world();
    mockPrisma.chatParticipant.findFirst.mockResolvedValue(thread(teacher, pupil, 12));
    mockPrisma.chatMessage.create.mockRejectedValue(new Error("db down"));

    await expect(chat.sendMessage(teacher, 12, { body: "hi" })).rejects.toThrow("db down");

    expect(notifyUser).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe("published results (AssessmentService.publishResults)", () => {
  const PUBLISH = { classId: 9, subjectId: 5, academicSessionId: 5, schoolId: 7, adminId: 2 };
  const row = (studentId, total) => ({
    studentId,
    position: studentId,
    scores: { Maths: { caTotal: 10, examTotal: total - 10, subjectTotal: total, grade: total < 40 ? "F" : "B", hasScores: true } },
  });

  function setup(rows) {
    const service = new AssessmentService();
    jest.spyOn(service, "computeBroadsheet").mockResolvedValue({ rows });
    mockPrisma.class.findFirst.mockResolvedValue({ id: 9 });
    mockPrisma.subject.findFirst.mockResolvedValue({ id: 5, name: "Maths" });
    mockPrisma.academicTerm.findFirst.mockImplementation(async ({ where }) => ({ id: where.id || 2 }));
    mockPrisma.publishedResult.findFirst.mockResolvedValue(null);
    mockPrisma.publishedResult.create.mockResolvedValue({ id: 50, publishedAt: new Date("2026-12-01T10:00:00Z") });
    mockPrisma.publishedResultRow.createMany.mockResolvedValue({ count: rows.length });
    mockPrisma.userNotification.createMany.mockResolvedValue({ count: rows.length });
    mockPrisma.resultSubmission.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.parentAlert.createMany.mockResolvedValue({ count: 0 });
    mockPrisma.parentAlert.findMany.mockResolvedValue([]);
    mockPrisma.student.findMany.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
    return service;
  }

  const lowGradeAlert = { parentId: 7, studentId: 12, type: "low_grade", message: "Bola Ojo scored below the pass mark in Maths" };

  it("sends every student of the publication one 'Results published' pop-up that opens their results, folded for 5 minutes", async () => {
    const service = setup([row(11, 70), row(12, 65), row(13, 55)]);

    const outcome = await service.publishResults(PUBLISH);

    expect(notifyUsers).toHaveBeenCalledTimes(1);
    expect(notifyUsers).toHaveBeenCalledWith(
      "student",
      [11, 12, 13],
      { title: "Results published", body: "Your results have been published. Open Qalox to see them.", url: "/student/check-result", tag: "results-published" },
      { collapseSeconds: 300 },
    );
    expect(outcome).toMatchObject({ publicationId: 50, classId: 9, subjectId: 5, totalStudents: 3 });
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("sends the pop-ups only after the transaction has committed", async () => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);
    const order = [];
    mockPrisma.$transaction.mockImplementation(async (callback) => {
      const result = await callback(mockPrisma);
      await settle();
      order.push("committed");
      return result;
    });
    notifyUsers.mockImplementation(() => {
      order.push("students");
      return Promise.resolve(1);
    });
    notifyParentAlerts.mockImplementation(() => {
      order.push("parents");
      return Promise.resolve(1);
    });

    await service.publishResults(PUBLISH);

    expect(order).toEqual(["committed", "students", "parents"]);
  });

  it("alerts the linked parent of a student under the pass mark, with the very text that was saved", async () => {
    const service = setup([row(11, 70), row(12, 30), row(13, 20)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);

    await service.publishResults(PUBLISH);

    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({ data: [lowGradeAlert] });
    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts).toHaveBeenCalledWith([lowGradeAlert]);
  });

  const passAlert = { parentId: 5, studentId: 11, type: "result_published", message: "New results have been published for Ada Obi." };

  it("also tells the parent of a student who PASSED, in their alerts and with a pop-up (before, only a failing score got one)", async () => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([
      { id: 11, parentId: 5, name: "Ada", surname: "Obi" },
      { id: 12, parentId: 7, name: "Bola", surname: "Ojo" },
    ]);

    await service.publishResults(PUBLISH);

    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({ data: [passAlert, lowGradeAlert] });
    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts).toHaveBeenCalledWith([passAlert, lowGradeAlert]);
  });

  it("counts exactly 40 as a pass", async () => {
    const service = setup([row(11, 40), row(12, 39)]);
    mockPrisma.student.findMany.mockResolvedValue([
      { id: 11, parentId: 5, name: "Ada", surname: "Obi" },
      { id: 12, parentId: 7, name: "Bola", surname: "Ojo" },
    ]);

    await service.publishResults(PUBLISH);

    expect(mockPrisma.parentAlert.createMany.mock.calls[0][0].data.map((a) => [a.studentId, a.type])).toEqual([[11, "result_published"], [12, "low_grade"]]);
  });

  it("does not tell a parent about the same child twice in one burst (a class is published subject by subject)", async () => {
    const service = setup([row(11, 70)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 11, parentId: 5, name: "Ada", surname: "Obi" }]);
    mockPrisma.parentAlert.findMany.mockResolvedValue([{ studentId: 11 }]); // told a minute ago, for another subject

    await service.publishResults(PUBLISH);

    const where = mockPrisma.parentAlert.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ type: "result_published", studentId: { in: [11] } });
    expect(Date.now() - where.createdAt.gte.getTime()).toBeGreaterThan(9 * 60 * 1000);
    expect(Date.now() - where.createdAt.gte.getTime()).toBeLessThan(11 * 60 * 1000);
    expect(mockPrisma.parentAlert.createMany).not.toHaveBeenCalled();
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("still sends a low-grade alert for every failed subject, even right after a 'results published' alert", async () => {
    const service = setup([row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);
    mockPrisma.parentAlert.findMany.mockResolvedValue([{ studentId: 12 }]);

    await service.publishResults(PUBLISH);

    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({ data: [lowGradeAlert] });
  });

  it("says nothing to a parent about a student who has no recorded score (it is not a 0)", async () => {
    const noScore = { studentId: 13, position: 3, scores: { Maths: { caTotal: 0, examTotal: 0, subjectTotal: 0, grade: "F", hasScores: false } } };
    const service = setup([row(11, 70), noScore]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 11, parentId: 5, name: "Ada", surname: "Obi" }]);

    await service.publishResults(PUBLISH);

    expect(mockPrisma.student.findMany.mock.calls[0][0].where.id).toEqual({ in: [11] });
    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({ data: [passAlert] });
  });

  it("sends no parent pop-up when no student who has a score has a linked parent", async () => {
    await setup([row(11, 70), row(12, 65)]).publishResults(PUBLISH);
    await setup([row(11, 70), row(12, 20)]).publishResults({ ...PUBLISH, classId: 9 });
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("sends nothing at all when the transaction fails", async () => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.$transaction.mockRejectedValue(new Error("deadlock"));

    await expect(service.publishResults(PUBLISH)).rejects.toThrow("deadlock");

    expect(notifyUsers).not.toHaveBeenCalled();
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("sends nothing when a later step inside the transaction fails and everything is rolled back", async () => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);
    mockPrisma.parentAlert.createMany.mockRejectedValue(new Error("db down"));

    await expect(service.publishResults(PUBLISH)).rejects.toThrow("db down");

    // By then the students were already collected for the pop-up: they must still not get one.
    expect(notifyUsers).not.toHaveBeenCalled();
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("does not count a student twice when the transaction body runs more than once", async () => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);
    mockPrisma.$transaction.mockImplementation(async (callback) => {
      await callback(mockPrisma);
      return callback(mockPrisma);
    });

    await service.publishResults(PUBLISH);

    expect(notifyUsers.mock.calls[0][1]).toEqual([11, 12]);
    expect(notifyParentAlerts.mock.calls[0][0]).toEqual([lowGradeAlert]);
  });

  it.each([
    ["throws", () => { notifyUsers.mockImplementation(() => { throw new Error("boom"); }); notifyParentAlerts.mockImplementation(() => { throw new Error("boom"); }); }],
    ["rejects", () => { notifyUsers.mockRejectedValue(new Error("boom")); notifyParentAlerts.mockRejectedValue(new Error("boom")); }],
    ["never finishes", () => { notifyUsers.mockReturnValue(new Promise(() => {})); notifyParentAlerts.mockReturnValue(new Promise(() => {})); }],
  ])("still publishes, with the same result, when the pop-up %s", async (_label, breakIt) => {
    const service = setup([row(11, 70), row(12, 30)]);
    mockPrisma.student.findMany.mockResolvedValue([{ id: 12, parentId: 7, name: "Bola", surname: "Ojo" }]);
    breakIt();

    const outcome = await service.publishResults(PUBLISH);
    await settle();

    expect(outcome).toMatchObject({ publicationId: 50, totalStudents: 2 });
  });
});

// ---------------------------------------------------------------------------

describe("a new fee (FeeNotifyService.notifyNewFees)", () => {
  const invoices = [
    { id: 1, totalFee: 5000, student: { id: 1, name: "Bola", surname: "Ojo", parentId: 7, guardianEmail: null, campusId: null }, feeStructure: { title: "PTA Levy", dueDate: null } },
    { id: 2, totalFee: 5000, student: { id: 2, name: "Chi", surname: "Eze", parentId: null, guardianEmail: null, campusId: null }, feeStructure: { title: "PTA Levy", dueDate: null } },
  ];
  const savedAlert = { parentId: 7, studentId: 1, type: "fee_reminder", message: "New fee: PTA Levy for Bola: \u20a65,000." };

  beforeEach(() => {
    mockPrisma.studentFee.findMany.mockResolvedValue(invoices);
    mockPrisma.parentAlert.createMany.mockResolvedValue({ count: 1 });
  });

  it("pops up for each parent who was given an alert, with the alert that was saved", async () => {
    const summary = await notifyNewFees({ schoolId: 1, studentFeeIds: [1, 2] });

    expect(summary).toMatchObject({ considered: 2, alerts: 1 });
    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({ data: [savedAlert] });
    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts).toHaveBeenCalledWith([savedAlert]);
  });

  it("sends the pop-up after the alerts are saved", async () => {
    const order = [];
    mockPrisma.parentAlert.createMany.mockImplementation(async () => {
      await settle();
      order.push("saved");
      return { count: 1 };
    });
    notifyParentAlerts.mockImplementation(() => {
      order.push("popup");
      return Promise.resolve(1);
    });

    await notifyNewFees({ schoolId: 1, studentFeeIds: [1, 2] });

    expect(order).toEqual(["saved", "popup"]);
  });

  it("sends no pop-up when no parent is linked, or when the alerts could not be saved", async () => {
    mockPrisma.studentFee.findMany.mockResolvedValue([invoices[1]]);
    await notifyNewFees({ schoolId: 1, studentFeeIds: [2] });

    mockPrisma.studentFee.findMany.mockResolvedValue(invoices);
    mockPrisma.parentAlert.createMany.mockRejectedValue(new Error("db down"));
    const summary = await notifyNewFees({ schoolId: 1, studentFeeIds: [1, 2] });

    expect(summary.alerts).toBe(0);
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it.each([
    ["throws", () => notifyParentAlerts.mockImplementation(() => { throw new Error("boom"); })],
    ["rejects", () => notifyParentAlerts.mockRejectedValue(new Error("boom"))],
    ["never finishes", () => notifyParentAlerts.mockReturnValue(new Promise(() => {}))],
  ])("still reports the fee as notified when the pop-up %s", async (_label, breakIt) => {
    breakIt();
    const summary = await notifyNewFees({ schoolId: 1, studentFeeIds: [1, 2] });
    await settle();
    expect(summary).toMatchObject({ considered: 2, alerts: 1 });
  });
});

// ---------------------------------------------------------------------------

describe("an absence (AttendanceService.markAttendance)", () => {
  const students = [
    { id: 11, parentId: 7, name: "Ada", surname: "Obi", guardianNumber: null },
    { id: 12, parentId: null, name: "Chi", surname: "Eze", guardianNumber: null },
    { id: 13, parentId: 8, name: "Dayo", surname: "Bello", guardianNumber: null },
    { id: 14, parentId: 7, name: "Emeka", surname: "Obi", guardianNumber: null },
  ];
  const MARK = (records) => ({ staffId: 3, schoolId: 7, classId: 9, date: "2026-12-01", records });
  const absent = (studentId) => ({ studentId, status: "absent" });

  beforeEach(() => {
    mockPrisma.class.findFirst.mockResolvedValue({ staffId: 3 });
    mockPrisma.student.findMany.mockResolvedValue(students);
    mockPrisma.attendance.upsert.mockResolvedValue({});
    mockPrisma.attendance.findMany.mockResolvedValue([]); // nobody was marked yet
    mockPrisma.parentAlert.create.mockResolvedValue({});
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
  });

  it("pops up for the parent of each absent child, with the alert that was saved", async () => {
    const result = await new AttendanceService().markAttendance(MARK([absent(11), absent(12), { studentId: 13, status: "late" }, absent(99)]));

    expect(result).toEqual({ marked: 3, skipped: 1 });
    const saved = mockPrisma.parentAlert.create.mock.calls.map((call) => call[0].data);
    expect(saved).toEqual([{ parentId: 7, studentId: 11, type: "absence", message: "Ada Obi was marked absent on 2026-12-01" }]);
    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts).toHaveBeenCalledWith(saved);
  });

  it("does not alert a parent again when the register is saved again with the child still absent", async () => {
    mockPrisma.attendance.findMany.mockResolvedValue([{ studentId: 11, status: "absent" }]); // saved earlier today

    await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));

    const saved = mockPrisma.parentAlert.create.mock.calls.map((call) => call[0].data);
    expect(saved.map((alert) => alert.studentId)).toEqual([13]); // only the child who is NEWLY absent
    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts).toHaveBeenCalledWith(saved);
  });

  it("sends nothing at all when every absent child was already absent", async () => {
    mockPrisma.attendance.findMany.mockResolvedValue([{ studentId: 11, status: "absent" }, { studentId: 13, status: "absent" }]);

    const result = await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));

    expect(result).toEqual({ marked: 2, skipped: 0 }); // the register itself is still saved
    expect(mockPrisma.attendance.upsert).toHaveBeenCalledTimes(2);
    expect(mockPrisma.parentAlert.create).not.toHaveBeenCalled();
    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("alerts when a child who was present or late is marked absent: that is a new absence", async () => {
    mockPrisma.attendance.findMany.mockResolvedValue([{ studentId: 11, status: "present" }, { studentId: 13, status: "late" }]);

    await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));

    expect(mockPrisma.parentAlert.create).toHaveBeenCalledTimes(2);
  });

  it("reads who was already absent BEFORE it overwrites the register, for this date and these children only", async () => {
    const order = [];
    mockPrisma.attendance.findMany.mockImplementation(async () => { order.push("read"); return []; });
    mockPrisma.attendance.upsert.mockImplementation(async () => { order.push("write"); return {}; });

    await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));

    expect(order[0]).toBe("read");
    expect(mockPrisma.attendance.findMany.mock.calls[0][0].where).toEqual({ date: new Date("2026-12-01T00:00:00.000Z"), studentId: { in: [11, 13] } });
  });

  describe("the guardian's absence SMS follows the same rule", () => {
    beforeEach(() => {
      mockPrisma.student.findMany.mockResolvedValue(students.map((student) => ({ ...student, guardianNumber: "08031234567" })));
      mockPrisma.school.findUnique.mockResolvedValue({ name: "Qalox High", prefix: "QH", smsUsedThisTerm: 0, smsQuotaOverride: 100 });
      mockPrisma.school.update.mockResolvedValue({});
      bulkSms.sendSms.mockResolvedValue({ success: true, totalSent: 1 });
    });

    it("texts the guardian of a newly absent child", async () => {
      await new AttendanceService().markAttendance(MARK([absent(11)]));

      expect(bulkSms.sendSms).toHaveBeenCalledTimes(1);
      expect(bulkSms.sendSms.mock.calls[0][0].message).toBe("Qalox High: Ada Obi was marked absent on 2026-12-01.");
    });

    it("does not text again (and spend an SMS) when the register is saved again with the child still absent", async () => {
      mockPrisma.attendance.findMany.mockResolvedValue([{ studentId: 11, status: "absent" }]);

      await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));

      expect(bulkSms.sendSms).toHaveBeenCalledTimes(1);
      expect(bulkSms.sendSms.mock.calls[0][0].message).toContain("Dayo Bello");
    });
  });

  it("gives a parent of two absent children both alerts, in one call", async () => {
    await new AttendanceService().markAttendance(MARK([absent(11), absent(14)]));

    expect(notifyParentAlerts).toHaveBeenCalledTimes(1);
    expect(notifyParentAlerts.mock.calls[0][0].map((alert) => [alert.parentId, alert.studentId])).toEqual([[7, 11], [7, 14]]);
  });

  it("sends the pop-ups after the register has committed", async () => {
    const order = [];
    mockPrisma.$transaction.mockImplementation(async (callback) => {
      const result = await callback(mockPrisma);
      await settle();
      order.push("committed");
      return result;
    });
    notifyParentAlerts.mockImplementation(() => {
      order.push("popup");
      return Promise.resolve(1);
    });

    await new AttendanceService().markAttendance(MARK([absent(11)]));

    expect(order).toEqual(["committed", "popup"]);
  });

  it("sends no pop-up when the register could not be saved", async () => {
    mockPrisma.$transaction.mockImplementation(async (callback) => {
      await callback(mockPrisma);
      throw new Error("could not commit");
    });

    await expect(new AttendanceService().markAttendance(MARK([absent(11)]))).rejects.toThrow("could not commit");

    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it("sends no pop-up when nobody was absent, or the absent child has no linked parent", async () => {
    await new AttendanceService().markAttendance(MARK([{ studentId: 11, status: "present" }, { studentId: 13, status: "late" }]));
    await new AttendanceService().markAttendance(MARK([absent(12)]));

    expect(notifyParentAlerts).not.toHaveBeenCalled();
  });

  it.each([
    ["throws", () => notifyParentAlerts.mockImplementation(() => { throw new Error("boom"); })],
    ["rejects", () => notifyParentAlerts.mockRejectedValue(new Error("boom"))],
    ["never finishes", () => notifyParentAlerts.mockReturnValue(new Promise(() => {}))],
  ])("still records the register, with the same result, when the pop-up %s", async (_label, breakIt) => {
    breakIt();
    const result = await new AttendanceService().markAttendance(MARK([absent(11), absent(13)]));
    await settle();
    expect(result).toEqual({ marked: 2, skipped: 0 });
  });
});
