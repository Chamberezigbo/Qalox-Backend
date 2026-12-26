// The four push routes sit on each role's own router, behind that role's own sign-in, with the right check
// on the request, and nothing else under /push exists. This walks the real routers, so a route that loses
// its sign-in (or a student route that relies on the file-wide one, which accepts any role) fails here.
jest.mock("../util/prisma", () => ({}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

const adminAuth = require("../middleware/authenticateSuperAdmin");
const { teacherAuthMiddleware } = require("../middleware/teacherMiddleware");
const { studentAuthMiddleware } = require("../middleware/studentMiddleware");
const { parentAuthMiddleware } = require("../middleware/parentMiddleware");
const pushController = require("../controller/PushController");
const adminRouter = require("../routes/admin/admin");
const teacherRouter = require("../routes/teacher");
const studentRouter = require("../routes/student");
const parentRouter = require("../routes/parent");

const ROLES = [
  { role: "admin", router: adminRouter, guards: [adminAuth.authenticateSchoolLevelAdmin, adminAuth.attachSchoolId] },
  { role: "teacher", router: teacherRouter, guards: [teacherAuthMiddleware] },
  // The student router also has a file-wide sign-in that accepts a token of ANY role, so the student check
  // must be on each push route itself, and it is the first thing asserted below.
  { role: "student", router: studentRouter, guards: [studentAuthMiddleware] },
  { role: "parent", router: parentRouter, guards: [parentAuthMiddleware] },
];

const PUSH_ROUTES = [
  { method: "GET", path: "/push/config", name: "config", validates: false },
  { method: "POST", path: "/push/subscribe", name: "subscribe", validates: true },
  { method: "POST", path: "/push/unsubscribe", name: "unsubscribe", validates: true },
  { method: "POST", path: "/push/test", name: "test", validates: false },
];

const routesOf = (router) =>
  router.stack
    .filter((layer) => layer.route)
    .map((layer) => ({ method: Object.keys(layer.route.methods)[0].toUpperCase(), path: layer.route.path, handlers: layer.route.stack.map((s) => s.handle) }));

const goodSubscription = () => ({
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
  expirationTime: null,
  // The exact shape of a browser's keys: p256dh is 65 bytes starting with 4, auth is 16 bytes.
  keys: {
    p256dh: Buffer.from([4, ...Array.from({ length: 64 }, (_, i) => (i * 7 + 1) % 256)]).toString("base64url"),
    auth: Buffer.from(Array.from({ length: 16 }, (_, i) => (i * 13 + 5) % 256)).toString("base64url"),
  },
});

const runMiddleware = (middleware, body) => {
  const next = jest.fn();
  middleware({ body }, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
  return next.mock.calls[0][0];
};

describe.each(ROLES)("$role router", ({ role, router, guards }) => {
  const routes = routesOf(router);

  it("has exactly the four push routes under /push", () => {
    const pushRoutes = routes.filter((r) => r.path.startsWith("/push")).map((r) => `${r.method} ${r.path}`);
    expect(pushRoutes.sort()).toEqual(PUSH_ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  describe.each(PUSH_ROUTES)("$method $path", ({ method, path, name, validates }) => {
    const matches = routes.filter((r) => r.method === method && r.path === path);

    it("is registered once", () => {
      expect(matches).toHaveLength(1);
    });

    it("signs the person in first, with this role's own middleware, and nothing before it", () => {
      expect(matches[0].handlers.slice(0, guards.length)).toEqual(guards);
    });

    it("ends in this role's handler, with a body check in between only where a body is read", () => {
      const { handlers } = matches[0];
      expect(handlers[handlers.length - 1]).toBe(pushController[role][name]);
      expect(handlers).toHaveLength(guards.length + (validates ? 2 : 1));
    });

    it("is open to every person of the role: no permission gate", () => {
      expect(matches[0].handlers.some((handler) => handler.isPermissionGate)).toBe(false);
    });

    if (validates) {
      it("rejects a body without an endpoint with a 400, and lets a good one through", () => {
        const check = matches[0].handlers[guards.length];
        const bad = runMiddleware(check, {});
        expect(bad).toBeDefined();
        expect(bad.statusCode).toBe(400);

        const good = name === "subscribe" ? goodSubscription() : { endpoint: goodSubscription().endpoint };
        expect(runMiddleware(check, good)).toBeUndefined();
      });
    }
  });
});

describe("the check on a subscription body is the right one for each route", () => {
  it("subscribe also needs the keys, while unsubscribe only needs the endpoint", () => {
    const route = (router, path) => routesOf(router).find((r) => r.method === "POST" && r.path === path);
    for (const { router, guards } of ROLES) {
      const subscribeCheck = route(router, "/push/subscribe").handlers[guards.length];
      const unsubscribeCheck = route(router, "/push/unsubscribe").handlers[guards.length];
      const endpointOnly = { endpoint: goodSubscription().endpoint };

      expect(runMiddleware(subscribeCheck, endpointOnly)).toBeDefined();
      expect(runMiddleware(unsubscribeCheck, endpointOnly)).toBeUndefined();
    }
  });
});

