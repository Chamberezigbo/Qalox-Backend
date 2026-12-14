// Editing, deleting and reading the school's remark scheme (the score-range remarks on
// report cards). Replacing or deleting changes the scheme and every one of its rules
// together, so each runs in one transaction; a scheme that is another school's is a 404
// and nothing is written. Reading a school that has no scheme is an answer, not an error.
const mockPrisma = {
  remarkScheme: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), delete: jest.fn() },
  remarkRule: { deleteMany: jest.fn(), createMany: jest.fn() },
  // Remarks a teacher wrote by hand live here. Nothing about a scheme may touch them.
  studentTermRemark: { deleteMany: jest.fn(), updateMany: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

// The client a transaction callback is handed. Everything a transaction does has to go
// through it: the plain client above must stay untouched while the callback runs.
const tx = {
  remarkScheme: { findFirst: jest.fn(), update: jest.fn(), delete: jest.fn() },
  remarkRule: { deleteMany: jest.fn(), createMany: jest.fn() },
};

const { AssessmentController } = require("../controller/admin/AssessmentController");
const { AssessmentService } = require("../Services/AssessmentService");
const { updateRemarkSchemeSchema } = require("../schemas/adminSchemas");

const controller = new AssessmentController();

// In the "database", scheme 3 belongs to school 8. Everyone else asking for it finds nothing.
const SCHEME_ID = 3;
const OWNER = 8;
const ownerOnly = async ({ where }: { where: { id: number; schoolId: number } }) =>
  where.id === SCHEME_ID && where.schoolId === OWNER ? { id: SCHEME_ID } : null;

type Rule = { minScore: number; maxScore: number; remark: string };
const rule = (over: Partial<Rule> = {}): Rule => ({
  minScore: 50,
  maxScore: 100,
  remark: "{studentName} is doing well",
  ...over,
});
const validBody = (over: object = {}) => ({
  name: "Standard remarks",
  rules: [rule(), rule({ minScore: 0, maxScore: 49, remark: "{studentName} must try harder" })],
  ...over,
});

// What the database hands back after the update, with the rules it was asked for.
const savedScheme = (name: string) => ({
  id: SCHEME_ID,
  schoolId: OWNER,
  name,
  createdAt: "2026-01-01",
  rules: [
    { id: 21, schemeId: SCHEME_ID, ...rule() },
    { id: 22, schemeId: SCHEME_ID, ...rule({ minScore: 0, maxScore: 49, remark: "{studentName} must try harder" }) },
  ],
});

type Body = { success?: boolean; message?: string; data?: unknown };
// An Express handler or middleware as these tests call it (permission gates carry a marker).
type Handler = ((req: object, res: object, next: jest.Mock) => unknown) & { isPermissionGate?: boolean };

const run = async (handler: Handler, req: object = {}) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await handler({ schoolId: OWNER, params: { schemeId: String(SCHEME_ID) }, body: validBody(), ...req }, res, next);
  const status: number | undefined = res.status.mock.calls[0]?.[0];
  const body: Body | undefined = res.json.mock.calls[0]?.[0];
  return { status, body, next };
};

// When each mock was called, on one shared clock, so the order of different mocks compares.
const at = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];

const BAD_IDS = ["abc", "0", "-1", "1.5", "1e3", "", " 3", "3 ", "0x10", "2147483648", "99999999999999999999", "create"];

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
  tx.remarkScheme.findFirst.mockImplementation(ownerOnly);
  tx.remarkRule.deleteMany.mockResolvedValue({ count: 2 });
  tx.remarkRule.createMany.mockResolvedValue({ count: 2 });
  tx.remarkScheme.update.mockImplementation(async ({ data }: { data: { name: string } }) => savedScheme(data.name));
  tx.remarkScheme.delete.mockResolvedValue({ id: SCHEME_ID });
});

const nothingWrittenInside = () => {
  expect(tx.remarkRule.deleteMany).not.toHaveBeenCalled();
  expect(tx.remarkRule.createMany).not.toHaveBeenCalled();
  expect(tx.remarkScheme.update).not.toHaveBeenCalled();
  expect(tx.remarkScheme.delete).not.toHaveBeenCalled();
};

const nothingTouchedOutside = () => {
  for (const fn of [
    mockPrisma.remarkScheme.findFirst,
    mockPrisma.remarkScheme.update,
    mockPrisma.remarkScheme.delete,
    mockPrisma.remarkRule.deleteMany,
    mockPrisma.remarkRule.createMany,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
};

describe("PUT /remark-scheme/:schemeId (updateRemarkScheme)", () => {
  const update = (req: object = {}) => run(controller.updateRemarkScheme, req);

  it("replaces the name and every rule, and answers with the scheme", async () => {
    const { status, body } = await update();

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      message: "Remark scheme updated successfully",
      data: savedScheme("Standard remarks"),
    });
    expect(tx.remarkScheme.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: "Standard remarks" } })
    );
  });

  it("creates exactly the rules that were sent, for this scheme", async () => {
    await update();

    expect(tx.remarkRule.createMany).toHaveBeenCalledWith({
      data: [
        { schemeId: SCHEME_ID, minScore: 50, maxScore: 100, remark: "{studentName} is doing well" },
        { schemeId: SCHEME_ID, minScore: 0, maxScore: 49, remark: "{studentName} must try harder" },
      ],
    });
  });

  it("asks for the rules highest range first, the order report cards try them", async () => {
    await update();
    expect(tx.remarkScheme.update.mock.calls[0][0].include).toEqual({ rules: { orderBy: { minScore: "desc" } } });
  });

  it("does it all in one transaction: look up, delete the old rules, create the new ones, rename", async () => {
    await update();

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(at(tx.remarkScheme.findFirst)).toBeLessThan(at(tx.remarkRule.deleteMany));
    expect(at(tx.remarkRule.deleteMany)).toBeLessThan(at(tx.remarkRule.createMany));
    expect(at(tx.remarkRule.createMany)).toBeLessThan(at(tx.remarkScheme.update));
    nothingTouchedOutside();
  });

  it("looks the scheme up with the signed-in school, and keeps every later statement tied to it", async () => {
    await update();

    expect(tx.remarkScheme.findFirst).toHaveBeenCalledWith({ where: { id: SCHEME_ID, schoolId: OWNER }, select: { id: true } });
    expect(tx.remarkRule.deleteMany).toHaveBeenCalledWith({ where: { schemeId: SCHEME_ID, scheme: { schoolId: OWNER } } });
    expect(tx.remarkScheme.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SCHEME_ID, schoolId: OWNER } })
    );
  });

  it("takes the school from the sign-in, never from the body", async () => {
    await update({ body: validBody({ schoolId: 999, id: 999 }) });

    expect(tx.remarkScheme.findFirst.mock.calls[0][0].where).toEqual({ id: SCHEME_ID, schoolId: OWNER });
    expect(tx.remarkScheme.update.mock.calls[0][0].data).toEqual({ name: "Standard remarks" });
  });

  it("saves the name and the remarks trimmed, since the validator hands the body on as it came", async () => {
    await update({
      body: validBody({ name: "  Standard remarks  ", rules: [rule({ remark: "  {studentName} is doing well \n" })] }),
    });

    expect(tx.remarkScheme.update.mock.calls[0][0].data.name).toBe("Standard remarks");
    expect(tx.remarkRule.createMany.mock.calls[0][0].data[0].remark).toBe("{studentName} is doing well");
  });

  it("is a 404 for a scheme that is another school's, and writes nothing", async () => {
    const { status, body } = await update({ schoolId: 7 });

    expect(status).toBe(404);
    expect(body).toEqual({ success: false, message: "Remark scheme not found" });
    // It was looked up for school 7, so school 8's scheme was never in reach.
    expect(tx.remarkScheme.findFirst.mock.calls[0][0].where).toEqual({ id: SCHEME_ID, schoolId: 7 });
    nothingWrittenInside();
    nothingTouchedOutside();
  });

  it("is a 404 for a scheme that does not exist", async () => {
    const { status, body } = await update({ params: { schemeId: "404" } });

    expect(status).toBe(404);
    expect(body).toEqual({ success: false, message: "Remark scheme not found" });
    nothingWrittenInside();
  });

  it("still works for the school that owns it (the 404 above is about ownership, not the id)", async () => {
    const { status } = await update({ schoolId: OWNER });
    expect(status).toBe(200);
  });

  it.each(BAD_IDS)("is a 400 for the id %j, before anything is looked up", async (id) => {
    const { status, body } = await update({ params: { schemeId: id } });

    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "Invalid scheme id" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("accepts the largest id the database column holds", async () => {
    const { status } = await update({ params: { schemeId: "2147483647" } });
    // Past the id check; this id is simply nobody's.
    expect(status).toBe(404);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("does not swallow a failure: the transaction callback rejects, so Prisma rolls everything back", async () => {
    const boom = new Error("db down");
    tx.remarkRule.createMany.mockRejectedValue(boom);

    const { status, next } = await update();

    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(boom);
    // It stopped at the failure: the scheme was not renamed on top of a half-replaced rule list.
    expect(tx.remarkScheme.update).not.toHaveBeenCalled();
  });

  it("answers 401 when no school was attached", async () => {
    const { status, body } = await update({ schoolId: undefined });

    expect(status).toBe(401);
    expect(body).toEqual({ message: "Unauthorized" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("DELETE /remark-scheme/:schemeId (deleteRemarkScheme)", () => {
  const remove = (req: object = {}) => run(controller.deleteRemarkScheme, req);

  it("deletes the scheme and answers { deleted: true, schemeId }", async () => {
    const { status, body } = await remove();

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      message: "Remark scheme deleted successfully",
      data: { deleted: true, schemeId: SCHEME_ID },
    });
  });

  it("deletes the rules before the scheme, in one transaction (the rules have no cascade)", async () => {
    await remove();

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(at(tx.remarkScheme.findFirst)).toBeLessThan(at(tx.remarkRule.deleteMany));
    expect(at(tx.remarkRule.deleteMany)).toBeLessThan(at(tx.remarkScheme.delete));
    nothingTouchedOutside();
  });

  it("ties every statement to the signed-in school", async () => {
    await remove();

    expect(tx.remarkScheme.findFirst).toHaveBeenCalledWith({ where: { id: SCHEME_ID, schoolId: OWNER }, select: { id: true } });
    expect(tx.remarkRule.deleteMany).toHaveBeenCalledWith({ where: { schemeId: SCHEME_ID, scheme: { schoolId: OWNER } } });
    expect(tx.remarkScheme.delete).toHaveBeenCalledWith({ where: { id: SCHEME_ID, schoolId: OWNER } });
  });

  it("leaves the remarks teachers wrote by hand alone", async () => {
    await remove();

    expect(mockPrisma.studentTermRemark.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.studentTermRemark.updateMany).not.toHaveBeenCalled();
  });

  it("is a 404 for a scheme that is another school's, and deletes nothing", async () => {
    const { status, body } = await remove({ schoolId: 7 });

    expect(status).toBe(404);
    expect(body).toEqual({ success: false, message: "Remark scheme not found" });
    expect(tx.remarkScheme.findFirst.mock.calls[0][0].where).toEqual({ id: SCHEME_ID, schoolId: 7 });
    nothingWrittenInside();
    nothingTouchedOutside();
  });

  it("is a 404 for a scheme that does not exist", async () => {
    const { status, body } = await remove({ params: { schemeId: "404" } });

    expect(status).toBe(404);
    expect(body).toEqual({ success: false, message: "Remark scheme not found" });
    nothingWrittenInside();
  });

  it.each(BAD_IDS)("is a 400 for the id %j, before anything is looked up", async (id) => {
    const { status, body } = await remove({ params: { schemeId: id } });

    expect(status).toBe(400);
    expect(body).toEqual({ success: false, message: "Invalid scheme id" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not swallow a failure: if the scheme cannot be deleted, the rules' deletion is rolled back with it", async () => {
    const boom = new Error("constraint failed");
    tx.remarkScheme.delete.mockRejectedValue(boom);

    const { status, next } = await remove();

    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(boom);
  });

  it("answers 401 when no school was attached", async () => {
    const { status, body } = await remove({ schoolId: undefined });

    expect(status).toBe(401);
    expect(body).toEqual({ message: "Unauthorized" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("GET /remark-scheme (getRemarkScheme)", () => {
  const read = (req: object = {}) => run(controller.getRemarkScheme, req);

  it("answers 200 with data: null when the school has no scheme", async () => {
    mockPrisma.remarkScheme.findUnique.mockResolvedValue(null);

    const { status, body, next } = await read();

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: null });
    expect(next).not.toHaveBeenCalled();
  });

  it("answers with the scheme and its rules when there is one", async () => {
    const scheme = savedScheme("Standard remarks");
    mockPrisma.remarkScheme.findUnique.mockResolvedValue(scheme);

    const { status, body } = await read();

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: scheme });
  });

  it("reads only the signed-in school's scheme, rules highest range first", async () => {
    mockPrisma.remarkScheme.findUnique.mockResolvedValue(null);

    await read({ schoolId: 12 });

    expect(mockPrisma.remarkScheme.findUnique).toHaveBeenCalledWith({
      where: { schoolId: 12 },
      include: { rules: { orderBy: { minScore: "desc" } } },
    });
  });

  it("hands a database failure to the error handler", async () => {
    const boom = new Error("db down");
    mockPrisma.remarkScheme.findUnique.mockRejectedValue(boom);

    const { status, next } = await read();

    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(boom);
  });

  it("answers 401 when no school was attached", async () => {
    const { status } = await read({ schoolId: undefined });
    expect(status).toBe(401);
    expect(mockPrisma.remarkScheme.findUnique).not.toHaveBeenCalled();
  });
});

describe("AssessmentService.getRemarkScheme (kept as it was)", () => {
  // The older service method still throws for a school with no scheme; the live-database
  // suite (admin-endpoints.test.ts) relies on that. Only the route stopped using it.
  const service = new AssessmentService();

  it("throws when the school has no scheme", async () => {
    mockPrisma.remarkScheme.findUnique.mockResolvedValue(null);
    await expect(service.getRemarkScheme(7)).rejects.toThrow("No remark scheme found for this school");
  });

  it("returns the scheme when there is one", async () => {
    const scheme = savedScheme("Standard remarks");
    mockPrisma.remarkScheme.findUnique.mockResolvedValue(scheme);
    await expect(service.getRemarkScheme(OWNER)).resolves.toEqual(scheme);
  });
});

describe("updateRemarkSchemeSchema", () => {
  const check = (body: object) => updateRemarkSchemeSchema.validate(body, { abortEarly: false });
  const complaints = (body: object): string =>
    (check(body).error?.details ?? []).map((d: { message: string }) => d.message).join(" | ");

  it("accepts a name and rules", () => {
    expect(check(validBody()).error).toBeUndefined();
  });

  it("accepts every limit exactly: 100-character name, 50 rules, scores 0 and 100, a 500-character remark", () => {
    expect(check(validBody({ name: "n".repeat(100) })).error).toBeUndefined();
    expect(check(validBody({ rules: Array.from({ length: 50 }, () => rule()) })).error).toBeUndefined();
    expect(check(validBody({ rules: [rule({ minScore: 0, maxScore: 100 })] })).error).toBeUndefined();
    expect(check(validBody({ rules: [rule({ remark: "r".repeat(500) })] })).error).toBeUndefined();
  });

  it("accepts a rule whose range is a single score (min equal to max)", () => {
    expect(check(validBody({ rules: [rule({ minScore: 50, maxScore: 50 })] })).error).toBeUndefined();
  });

  it("accepts a name and remark with spaces around them (they are trimmed when saved)", () => {
    expect(check(validBody({ name: "  Standard  ", rules: [rule({ remark: "  fine  " })] })).error).toBeUndefined();
  });

  it("counts the name and remark length after trimming", () => {
    expect(check(validBody({ name: `  ${"n".repeat(100)}  ` })).error).toBeUndefined();
    expect(check(validBody({ rules: [rule({ remark: ` ${"r".repeat(500)} ` })] })).error).toBeUndefined();
  });

  it.each([
    ["a minimum above the maximum", validBody({ rules: [rule({ minScore: 60, maxScore: 50 })] }), /minScore greater than its maxScore/],
    ["a score over 100", validBody({ rules: [rule({ maxScore: 101 })] }), /less than or equal to 100/],
    ["a minimum over 100", validBody({ rules: [rule({ minScore: 101, maxScore: 101 })] }), /less than or equal to 100/],
    ["a negative score", validBody({ rules: [rule({ minScore: -1, maxScore: 10 })] }), /greater than or equal to 0/],
    ["a score that is not a whole number", validBody({ rules: [rule({ maxScore: 49.5 })] }), /must be an integer/],
    ["a score sent as text", validBody({ rules: [{ minScore: "50", maxScore: 100, remark: "r" }] }), /must be a number/],
    ["a rule with no minScore", validBody({ rules: [{ maxScore: 49, remark: "r" }] }), /"rules\[0\]\.minScore" is required/],
    ["an empty remark", validBody({ rules: [rule({ remark: "" })] }), /needs a remark/],
    ["a remark that is only spaces", validBody({ rules: [rule({ remark: "   " })] }), /needs a remark/],
    ["a remark over 500 characters", validBody({ rules: [rule({ remark: "r".repeat(501) })] }), /at most 500 characters/],
    ["an empty list of rules", validBody({ rules: [] }), /At least one rule/],
    ["no rules at all", { name: "Standard" }, /"rules" is required/],
    ["more than 50 rules", validBody({ rules: Array.from({ length: 51 }, () => rule()) }), /at most 50 rules/],
    ["a name that is only spaces", validBody({ name: "   " }), /Scheme name is required/],
    ["no name", { rules: [rule()] }, /Scheme name is required/],
    ["a name over 100 characters", validBody({ name: "n".repeat(101) }), /at most 100 characters/],
    ["a field the API does not know (a rule's id)", validBody({ rules: [{ ...rule(), id: 4 }] }), /"rules\[0\]\.id" is not allowed/],
  ])("refuses %s", (_name, body, reason) => {
    expect(check(body).error).toBeDefined();
    expect(complaints(body)).toMatch(reason);
  });

  it("names every problem, not just the first", () => {
    const text = complaints({ name: "", rules: [rule({ minScore: -1, remark: "" })] });
    expect(text).toMatch(/Scheme name is required/);
    expect(text).toMatch(/greater than or equal to 0/);
    expect(text).toMatch(/needs a remark/);
  });
});

describe("the remark-scheme routes", () => {
  type Layer = {
    route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> };
    match: (path: string) => boolean;
  };

  let auth: Record<string, Handler>;
  let layers: Layer[];

  beforeAll(() => {
    // The real router, as admin-routes-have-school.test.ts walks it.
    auth = require("../middleware/authenticateSuperAdmin");
    layers = require("../routes/admin/admin").stack;
  });

  // What Express does with a request: the first route, in the order they were registered,
  // that matches the path and handles the method. A route registered earlier that also
  // matched would win, which is how a parameter route can shadow a literal one.
  const resolve = (method: string, url: string) =>
    layers.find((l) => l.route && l.route.methods[method] && l.match(url))?.route;
  const handlersOf = (method: string, url: string) => (resolve(method, url)?.stack ?? []).map((s) => s.handle);
  const routesFor = (method: string, path: string) =>
    layers.filter((l) => l.route && l.route.path === path && l.route.methods[method]);

  it("registers one PUT and one DELETE for /remark-scheme/:schemeId", () => {
    expect(routesFor("put", "/remark-scheme/:schemeId")).toHaveLength(1);
    expect(routesFor("delete", "/remark-scheme/:schemeId")).toHaveLength(1);
  });

  it("PUT is head-admin only, attaches the school, then checks the body, then updates", () => {
    const handlers = handlersOf("put", "/remark-scheme/3");

    expect(resolve("put", "/remark-scheme/3")?.path).toBe("/remark-scheme/:schemeId");
    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSuperAdmin);
    expect(handlers[1]).toBe(auth.attachSchoolId);
    expect(typeof handlers[2]).toBe("function"); // validate(updateRemarkSchemeSchema)
  });

  it("DELETE is head-admin only, attaches the school, then deletes", () => {
    const handlers = handlersOf("delete", "/remark-scheme/3");

    expect(resolve("delete", "/remark-scheme/3")?.path).toBe("/remark-scheme/:schemeId");
    expect(handlers).toHaveLength(3);
    expect(handlers[0]).toBe(auth.authenticateSuperAdmin);
    expect(handlers[1]).toBe(auth.attachSchoolId);
  });

  it("neither route lets a sub-admin or any other admin through", () => {
    for (const handlers of [handlersOf("put", "/remark-scheme/3"), handlersOf("delete", "/remark-scheme/3")]) {
      expect(handlers).not.toContain(auth.authenticateSchoolLevelAdmin);
      expect(handlers).not.toContain(auth.authenticateAdmin);
      expect(handlers.some((h) => h.isPermissionGate)).toBe(false);
    }
  });

  it("PUT's validator answers a bad body with the project's standard 400", () => {
    const validator = handlersOf("put", "/remark-scheme/3")[2];
    const next = jest.fn();

    validator({ body: validBody({ rules: [rule({ minScore: 60, maxScore: 50 })] }) }, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: expect.stringContaining("Validation error: ") })
    );
  });

  it("PUT's validator lets a good body through", () => {
    const validator = handlersOf("put", "/remark-scheme/3")[2];
    const next = jest.fn();

    validator({ body: validBody() }, {}, next);

    expect(next).toHaveBeenCalledWith();
  });

  it("PUT ends at the update handler and DELETE at the delete handler (not swapped)", async () => {
    const last = (method: string) => {
      const handlers = handlersOf(method, "/remark-scheme/3");
      return handlers[handlers.length - 1];
    };

    const put = await run(last("put"));
    const del = await run(last("delete"));

    expect(put.body?.message).toBe("Remark scheme updated successfully");
    expect(del.body?.message).toBe("Remark scheme deleted successfully");
  });

  it("keeps /remark-scheme/create, /remark-scheme/:schemeId/rules and GET /remark-scheme on their own routes", () => {
    expect(resolve("post", "/remark-scheme/create")?.path).toBe("/remark-scheme/create");
    expect(resolve("post", "/remark-scheme/3/rules")?.path).toBe("/remark-scheme/:schemeId/rules");
    expect(resolve("get", "/remark-scheme")?.path).toBe("/remark-scheme");
  });

  it("does not let PUT or DELETE /remark-scheme/:schemeId catch the rules path or the collection", () => {
    const ours = "/remark-scheme/:schemeId";
    // /remark-scheme/3/rules has a segment more than /remark-scheme/:schemeId, so neither matches it...
    expect(resolve("put", "/remark-scheme/3/rules")?.path).not.toBe(ours);
    expect(resolve("delete", "/remark-scheme/3/rules")?.path).not.toBe(ours);
    // ...and the collection path has no id. (One segment, it still falls to the older
    // PUT and DELETE /:id admin routes exactly as it did before these routes existed.)
    expect(resolve("put", "/remark-scheme")?.path).not.toBe(ours);
    expect(resolve("delete", "/remark-scheme")?.path).not.toBe(ours);
  });

  it("does not let POST or GET reach the new routes", () => {
    expect(resolve("post", "/remark-scheme/3")?.path).not.toBe("/remark-scheme/:schemeId");
    expect(resolve("get", "/remark-scheme/3")?.path).not.toBe("/remark-scheme/:schemeId");
  });

  it("is not shadowed by an earlier route (the /:id admin routes take one segment, these take two)", () => {
    expect(resolve("put", "/remark-scheme/3")?.path).not.toBe("/:id");
    expect(resolve("delete", "/remark-scheme/3")?.path).not.toBe("/:id");
  });
});

export {};
