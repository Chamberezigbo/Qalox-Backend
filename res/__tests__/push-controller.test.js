// The four push endpoints (config, subscribe, unsubscribe, test) for admin, teacher, student and parent:
// who is asking, what they get back, and what is refused. PushService runs for real; Prisma, the logger and
// web-push are mocked, and the keys are made fresh for each run.
jest.mock("../util/prisma", () => ({
  pushSubscription: { findMany: jest.fn(), upsert: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
}));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("web-push", () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));

const crypto = require("crypto");
const prisma = require("../util/prisma");
const webpush = require("web-push");
const push = require("../Services/PushService");
const pushController = require("../controller/PushController");
const validate = require("../middleware/validator");
const pushSchemas = require("../schemas/pushSchemas");

const ENV_NAMES = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "SCHOOL_PORTAL_URL"];
const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

const jwk = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
const PRIVATE_KEY = jwk.d;

const setEnv = (values) => {
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, values);
};
const enable = () => setEnv({ VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY: PRIVATE_KEY, VAPID_SUBJECT: "mailto:ops@qalox.test" });

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc123";
const ENDPOINT_HASH = crypto.createHash("sha256").update(ENDPOINT).digest("hex");
// Shaped like what a browser sends (RFC 8291): p256dh is 65 bytes starting with 4 (87 characters), auth is 16 bytes (22 characters).
const P256DH = Buffer.from([4, ...Array.from({ length: 64 }, (_, i) => (i * 7 + 1) % 256)]).toString("base64url");
const AUTH = Buffer.from(Array.from({ length: 16 }, (_, i) => (i * 13 + 5) % 256)).toString("base64url");
const USER_AGENT = "Mozilla/5.0 (Test)";
const subscription = (over = {}) => ({ endpoint: ENDPOINT, expirationTime: null, keys: { p256dh: P256DH, auth: AUTH }, ...over });

/** One entry per role: what its auth middleware puts on the request, and what we expect to be stored. */
const ROLES = [
  { role: "admin", type: "admin", id: 2, schoolId: 7, identity: { user: { id: 2, schoolId: 7 }, schoolId: 7 }, withId: (id) => ({ user: { id } }) },
  { role: "teacher", type: "teacher", id: 3, schoolId: 7, identity: { staffId: 3, schoolId: 7 }, withId: (id) => ({ staffId: id, schoolId: 7 }) },
  { role: "student", type: "student", id: 40, schoolId: 7, identity: { studentId: 40, schoolId: 7 }, withId: (id) => ({ studentId: id, schoolId: 7 }) },
  { role: "parent", type: "parent", id: 6, schoolId: null, identity: { parentId: 6 }, withId: (id) => ({ parentId: id }) },
];

const makeReq = (identity, extra = {}) => ({ headers: { "user-agent": USER_AGENT }, body: {}, ...identity, ...extra });

const makeRes = () => {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload) => {
    res.body = payload;
    return res;
  });
  res.set = jest.fn((name, value) => {
    res.headers[name] = value;
    return res;
  });
  return res;
};

const call = async (handler, req) => {
  const res = makeRes();
  const next = jest.fn();
  await handler(req, res, next);
  return { res, next };
};

const databaseTouched = () => Object.values(prisma.pushSubscription).some((fn) => fn.mock.calls.length > 0);

beforeEach(() => {
  jest.resetAllMocks();
  jest.restoreAllMocks();
  push._reset();
  pushController._resetTestCooldown();
  enable();
  prisma.pushSubscription.findMany.mockResolvedValue([]);
  prisma.pushSubscription.upsert.mockResolvedValue({});
  prisma.pushSubscription.update.mockResolvedValue({});
  prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 0 });
  webpush.sendNotification.mockResolvedValue({ statusCode: 201 });
});

afterAll(() => {
  setEnv({});
  for (const [name, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[name] = value;
});

describe.each(ROLES)("$role push endpoints", ({ role, type, id, schoolId, identity, withId }) => {
  const handlers = pushController[role];
  const asRequest = (extra) => makeReq(identity, extra);

  describe("who is asking", () => {
    const names = ["config", "subscribe", "unsubscribe", "test"];

    it.each(names.flatMap((name) => [undefined, null, 0, -1, NaN, "5", 1.5, true].map((value) => [name, value])))(
      "%s answers 401 and does nothing when the person's id is %p",
      async (name, value) => {
        const { res, next } = await call(handlers[name], makeReq(withId(value), { body: subscription() }));

        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({ success: false, message: "Unauthorized" });
        expect(next).not.toHaveBeenCalled();
        expect(databaseTouched()).toBe(false);
        expect(webpush.sendNotification).not.toHaveBeenCalled();
      },
    );

    it.each(names)("%s answers 401 when the request carries no identity at all", async (name) => {
      const { res } = await call(handlers[name], { headers: {}, body: subscription() });
      expect(res.statusCode).toBe(401);
      expect(databaseTouched()).toBe(false);
    });
  });

  describe("config", () => {
    it("says pop-ups are on and gives the public key, and nothing else", async () => {
      const { res } = await call(handlers.config, asRequest());

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ success: true, data: { enabled: true, publicKey: PUBLIC_KEY } });
      expect(JSON.stringify(res.body)).not.toContain(PRIVATE_KEY);
    });

    it("says pop-ups are off, with no key, when the server is not set up", async () => {
      setEnv({});
      const { res } = await call(handlers.config, asRequest());
      expect(res.body).toEqual({ success: true, data: { enabled: false, publicKey: null } });
    });
  });

  describe("subscribe", () => {
    it("registers the device for this person, with their school and the browser's name, and says so", async () => {
      const { res, next } = await call(handlers.subscribe, asRequest({ body: subscription() }));

      expect(res.body).toEqual({ success: true, data: { subscribed: true } });
      expect(res.status).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(prisma.pushSubscription.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.pushSubscription.upsert.mock.calls[0][0].create).toEqual({
        endpointHash: ENDPOINT_HASH,
        recipientType: type,
        recipientId: id,
        schoolId,
        endpoint: ENDPOINT,
        p256dh: P256DH,
        auth: AUTH,
        userAgent: USER_AGENT,
      });
    });

    it("ignores what the browser sends besides the endpoint and keys (expirationTime, extra fields)", async () => {
      const body = subscription({ expirationTime: 1893456000000, somethingElse: "x", keys: { p256dh: P256DH, auth: AUTH, extra: "y" } });
      const { res } = await call(handlers.subscribe, asRequest({ body }));
      expect(res.body).toEqual({ success: true, data: { subscribed: true } });
      const stored = prisma.pushSubscription.upsert.mock.calls[0][0].create;
      expect(Object.keys(stored).sort()).toEqual(["auth", "endpoint", "endpointHash", "p256dh", "recipientId", "recipientType", "schoolId", "userAgent"]);
    });

    it("answers 503, and saves nothing, when pop-ups are not set up", async () => {
      setEnv({});
      const { res } = await call(handlers.subscribe, asRequest({ body: subscription() }));

      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ success: false, message: expect.stringMatching(/not set up/i) });
      expect(databaseTouched()).toBe(false);
    });

    it.each([
      ["no body", undefined],
      ["an empty body", {}],
      ["no endpoint", { keys: { p256dh: P256DH, auth: AUTH } }],
      ["an endpoint that is not text", subscription({ endpoint: 42 })],
      ["an empty endpoint", subscription({ endpoint: "" })],
      ["no keys", { endpoint: ENDPOINT }],
      ["keys that are not an object", { endpoint: ENDPOINT, keys: "abc" }],
      ["no p256dh", { endpoint: ENDPOINT, keys: { auth: AUTH } }],
      ["no auth", { endpoint: ENDPOINT, keys: { p256dh: P256DH } }],
      ["an empty auth", { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: "" } }],
    ])("answers 400, and saves nothing, for %s (even before checking the server's set-up)", async (_label, body) => {
      for (const set of [enable, () => setEnv({})]) {
        set();
        const { res } = await call(handlers.subscribe, asRequest({ body }));
        expect(res.statusCode).toBe(400);
        expect(res.body.success).toBe(false);
      }
      expect(databaseTouched()).toBe(false);
    });

    it.each([
      ["a site that is not a push service", "https://example.com/push/1"],
      ["plain http", "http://fcm.googleapis.com/fcm/send/abc"],
      ["an internal address", "https://127.0.0.1/fcm/send/abc"],
      ["a host that only looks like one", "https://fcm.googleapis.com.evil.example/x"],
      ["a login in the address", "https://user:pass@fcm.googleapis.com/x"],
    ])("answers 400, and saves nothing, for %s", async (_label, endpoint) => {
      const { res } = await call(handlers.subscribe, asRequest({ body: subscription({ endpoint }) }));

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ success: false, message: expect.stringMatching(/not supported/i) });
      expect(databaseTouched()).toBe(false);
    });

    it("hands a database failure to the error middleware and sends no reply itself", async () => {
      const failure = new Error("db down");
      prisma.pushSubscription.upsert.mockRejectedValue(failure);

      const { res, next } = await call(handlers.subscribe, asRequest({ body: subscription() }));

      expect(next).toHaveBeenCalledWith(failure);
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("unsubscribe", () => {
    it("removes the device, only for this person, and says so", async () => {
      prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

      const { res } = await call(handlers.unsubscribe, asRequest({ body: { endpoint: ENDPOINT } }));

      expect(res.body).toEqual({ success: true, data: { removed: true } });
      expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({
        where: { endpointHash: ENDPOINT_HASH, recipientType: type, recipientId: id },
      });
    });

    it("says removed: false, still with 200, when nothing matched (already removed, or someone else's)", async () => {
      const { res } = await call(handlers.unsubscribe, asRequest({ body: { endpoint: ENDPOINT } }));
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ success: true, data: { removed: false } });
    });

    it("works even when pop-ups are switched off on the server, so a device can always be cleaned up", async () => {
      setEnv({});
      prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });
      const { res } = await call(handlers.unsubscribe, asRequest({ body: { endpoint: ENDPOINT } }));
      expect(res.body).toEqual({ success: true, data: { removed: true } });
    });

    it.each([["no body", undefined], ["no endpoint", {}], ["an endpoint that is not text", { endpoint: 5 }], ["an empty endpoint", { endpoint: "" }]])(
      "answers 400 for %s",
      async (_label, body) => {
        const { res } = await call(handlers.unsubscribe, asRequest({ body }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ success: false, message: "endpoint is required" });
        expect(databaseTouched()).toBe(false);
      },
    );

    it("hands a database failure to the error middleware", async () => {
      const failure = new Error("db down");
      prisma.pushSubscription.deleteMany.mockRejectedValue(failure);
      const { res, next } = await call(handlers.unsubscribe, asRequest({ body: { endpoint: ENDPOINT } }));
      expect(next).toHaveBeenCalledWith(failure);
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("test", () => {
    const devices = (...ids) => ids.map((deviceId) => ({ id: deviceId, recipientId: id, endpoint: `https://fcm.googleapis.com/fcm/send/d${deviceId}`, p256dh: "p", auth: "a" }));

    it("sends a test pop-up to this person's own devices and says how many got it", async () => {
      prisma.pushSubscription.findMany.mockResolvedValue(devices(1, 2));

      const { res } = await call(handlers.test, asRequest());

      expect(res.body).toEqual({ success: true, data: { sent: 2 } });
      expect(prisma.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ recipientType: type, recipientId: { in: [id] } });
      expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
    });

    it("says sent: 0 when the person has no device yet", async () => {
      const { res } = await call(handlers.test, asRequest());
      expect(res.body).toEqual({ success: true, data: { sent: 0 } });
    });

    it("answers 503 when pop-ups are not set up", async () => {
      setEnv({});
      const { res } = await call(handlers.test, asRequest());
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ success: false, message: expect.stringMatching(/not set up/i) });
    });

    it("answers 429, and sends nothing, when asked again within 20 seconds, then allows it after that", async () => {
      const now = jest.spyOn(Date, "now");
      now.mockReturnValue(10_000_000);
      prisma.pushSubscription.findMany.mockResolvedValue(devices(1));

      expect((await call(handlers.test, asRequest())).res.statusCode).toBe(200);
      expect(webpush.sendNotification).toHaveBeenCalledTimes(1);

      now.mockReturnValue(10_000_000 + 5_000);
      const limited = await call(handlers.test, asRequest());
      expect(limited.res.statusCode).toBe(429);
      expect(limited.res.body.success).toBe(false);
      expect(Number(limited.res.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
      expect(Number(limited.res.headers["Retry-After"])).toBeLessThanOrEqual(20);
      expect(webpush.sendNotification).toHaveBeenCalledTimes(1);

      now.mockReturnValue(10_000_000 + 20_001);
      expect((await call(handlers.test, asRequest())).res.statusCode).toBe(200);
      expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
    });

    it("limits one person, not everybody: another person of the same role is not held back", async () => {
      await call(handlers.test, asRequest());
      const other = await call(handlers.test, makeReq(withId(id + 100)));
      expect(other.res.statusCode).toBe(200);
    });

    it("does not count a 503 or a 401 as a test", async () => {
      setEnv({});
      await call(handlers.test, asRequest());
      await call(handlers.test, makeReq(withId(undefined)));
      enable();
      expect((await call(handlers.test, asRequest())).res.statusCode).toBe(200);
    });
  });
});

describe("the test cooldown is per kind of person too", () => {
  it("does not hold back a student because a teacher with the same id just tested", async () => {
    await call(pushController.teacher.test, makeReq({ staffId: 9, schoolId: 7 }));
    expect((await call(pushController.teacher.test, makeReq({ staffId: 9, schoolId: 7 }))).res.statusCode).toBe(429);
    expect((await call(pushController.student.test, makeReq({ studentId: 9, schoolId: 7 }))).res.statusCode).toBe(200);
    expect((await call(pushController.admin.test, makeReq({ user: { id: 9 }, schoolId: 7 }))).res.statusCode).toBe(200);
    expect((await call(pushController.parent.test, makeReq({ parentId: 9 }))).res.statusCode).toBe(200);
  });

  it("allows everyone again once 20 seconds have passed", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(50_000_000);
    for (let i = 1; i <= 50; i += 1) await call(pushController.student.test, makeReq({ studentId: i, schoolId: 7 }));
    now.mockReturnValue(50_000_000 + 30_000);
    await call(pushController.student.test, makeReq({ studentId: 1000, schoolId: 7 }));
    // Everyone who tested 30 seconds ago is allowed again.
    now.mockReturnValue(50_000_000 + 30_001);
    for (let i = 1; i <= 50; i += 1) {
      expect((await call(pushController.student.test, makeReq({ studentId: i, schoolId: 7 }))).res.statusCode).toBe(200);
    }
  });
});

describe("the admin's school", () => {
  it("uses the school the auth middleware attached", async () => {
    await call(pushController.admin.subscribe, makeReq({ user: { id: 2, schoolId: 9 }, schoolId: 7 }, { body: subscription() }));
    expect(prisma.pushSubscription.upsert.mock.calls[0][0].create.schoolId).toBe(7);
  });

  it("falls back to the school on the admin's own record when none was attached", async () => {
    await call(pushController.admin.subscribe, makeReq({ user: { id: 2, schoolId: 9 } }, { body: subscription() }));
    expect(prisma.pushSubscription.upsert.mock.calls[0][0].create.schoolId).toBe(9);
  });

  it("stores no school, rather than a wrong one, when there is none", async () => {
    await call(pushController.admin.subscribe, makeReq({ user: { id: 2 } }, { body: subscription() }));
    expect(prisma.pushSubscription.upsert.mock.calls[0][0].create.schoolId).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe("what the routes check before the handlers run", () => {
  const run = (schema, body) => {
    const next = jest.fn();
    validate(schema)({ body }, {}, next);
    expect(next).toHaveBeenCalledTimes(1);
    return next.mock.calls[0][0];
  };
  describe("subscribe", () => {
    it("lets through what a browser's PushSubscription.toJSON() produces", () => {
      expect(run(pushSchemas.subscribeSchema, subscription())).toBeUndefined();
      expect(run(pushSchemas.subscribeSchema, { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } })).toBeUndefined();
    });

    it("lets through extra fields, because browsers add them", () => {
      expect(run(pushSchemas.subscribeSchema, subscription({ extra: 1, keys: { p256dh: P256DH, auth: AUTH, extra: 2 } }))).toBeUndefined();
    });

    it("accepts keys of exactly the shape a browser makes: p256dh 65 bytes starting with 4, auth 16 bytes", () => {
      for (let i = 0; i < 20; i += 1) {
        const ecdh = crypto.createECDH("prime256v1");
        ecdh.generateKeys();
        const p256dh = ecdh.getPublicKey().toString("base64url");
        const auth = crypto.randomBytes(16).toString("base64url");
        expect(p256dh).toHaveLength(87);
        expect(auth).toHaveLength(22);
        expect(run(pushSchemas.subscribeSchema, { endpoint: ENDPOINT, keys: { p256dh, auth } })).toBeUndefined();
      }
    });

    it("refuses keys of any other shape, which could never be sent to and would use up a device slot", () => {
      const sixtyFourBytes = Buffer.from([4, ...Array.from({ length: 63 }, (_, i) => i + 1)]).toString("base64url");
      const seventeenBytes = Buffer.from(Array.from({ length: 17 }, (_, i) => i + 1)).toString("base64url");
      for (const keys of [
        { p256dh: "A".repeat(87), auth: AUTH }, // the right length, but not a P-256 point: the first byte is not 4
        { p256dh: sixtyFourBytes, auth: AUTH }, // within the character bounds, but 64 bytes
        { p256dh: P256DH, auth: seventeenBytes }, // 23 characters, but 17 bytes
        { p256dh: P256DH, auth: `${AUTH.slice(0, 21)}B` }, // the right length, but not what a browser writes (stray trailing bits)
        { p256dh: "x".repeat(87), auth: "a".repeat(22) },
      ]) {
        const error = run(pushSchemas.subscribeSchema, { endpoint: ENDPOINT, keys });
        expect(error).toBeDefined();
        expect(error.statusCode).toBe(400);
      }
    });

    it("does not repeat a key it refused for its shape either", () => {
      const error = run(pushSchemas.subscribeSchema, subscription({ keys: { p256dh: `SECRETP256DH${"z".repeat(75)}`, auth: AUTH } }));
      expect(error.statusCode).toBe(400);
      expect(error.message).toMatch(/p256dh/);
      expect(error.message).not.toMatch(/SECRET/i);
    });

    it.each([
      ["no endpoint", { keys: { p256dh: P256DH, auth: AUTH } }],
      ["a plain http endpoint", subscription({ endpoint: "http://fcm.googleapis.com/fcm/send/abc" })],
      ["an endpoint that is not an address", subscription({ endpoint: "not a url" })],
      ["an endpoint over 2048 characters", subscription({ endpoint: `https://fcm.googleapis.com/${"a".repeat(2100)}` })],
      ["an endpoint that is not text", subscription({ endpoint: 42 })],
      ["no keys", { endpoint: ENDPOINT }],
      ["no p256dh", { endpoint: ENDPOINT, keys: { auth: AUTH } }],
      ["no auth", { endpoint: ENDPOINT, keys: { p256dh: P256DH } }],
      ["a p256dh that is too short", subscription({ keys: { p256dh: "B".repeat(79), auth: AUTH } })],
      ["a p256dh that is too long", subscription({ keys: { p256dh: "B".repeat(101), auth: AUTH } })],
      ["an auth that is too short", subscription({ keys: { p256dh: P256DH, auth: "a".repeat(19) } })],
      ["an auth that is too long", subscription({ keys: { p256dh: P256DH, auth: "a".repeat(31) } })],
      ["a p256dh with characters outside URL-safe base64", subscription({ keys: { p256dh: `${"B".repeat(80)}+/==`, auth: AUTH } })],
      ["an auth with a space", subscription({ keys: { p256dh: P256DH, auth: `${"a".repeat(21)} ` } })],
      ["a body that is not an object", "just text"],
      ["no body", undefined],
    ])("refuses %s with a 400", (_label, body) => {
      const error = run(pushSchemas.subscribeSchema, body);
      expect(error).toBeDefined();
      expect(error.statusCode).toBe(400);
      expect(error.message).toMatch(/^Validation error: /);
    });

    it("never repeats a key or a token it refused: every refusal is written to the log", () => {
      const body = {
        endpoint: "http://example.com/?token=SECRETTOKEN",
        keys: { p256dh: `SECRETP256DH+/=${"z".repeat(72)}`, auth: `SECRETAUTH!!${"y".repeat(10)}` },
      };
      const error = run(pushSchemas.subscribeSchema, body);

      expect(error.statusCode).toBe(400);
      expect(error.message).toMatch(/p256dh/);
      expect(error.message).toMatch(/auth/);
      expect(error.message).not.toMatch(/SECRET/i);
      expect(error.message).not.toContain("example.com");
    });

    it("does not repeat an endpoint that is not an address either", () => {
      const error = run(pushSchemas.subscribeSchema, subscription({ endpoint: "SECRETTOKEN is not an address" }));
      expect(error.message).not.toContain("SECRETTOKEN");
    });
  });

  describe("unsubscribe", () => {
    it("lets through an endpoint, with extra fields", () => {
      expect(run(pushSchemas.unsubscribeSchema, { endpoint: ENDPOINT })).toBeUndefined();
      expect(run(pushSchemas.unsubscribeSchema, { endpoint: ENDPOINT, extra: true })).toBeUndefined();
    });

    it("lets through an endpoint of any shape up to 2048 characters, so any old device can be cleaned up", () => {
      expect(run(pushSchemas.unsubscribeSchema, { endpoint: "http://old.example/device" })).toBeUndefined();
      expect(run(pushSchemas.unsubscribeSchema, { endpoint: "a".repeat(2048) })).toBeUndefined();
    });

    it.each([["no endpoint", {}], ["an empty endpoint", { endpoint: "" }], ["an endpoint that is not text", { endpoint: 7 }], ["an endpoint over 2048 characters", { endpoint: "a".repeat(2049) }], ["no body", undefined]])(
      "refuses %s with a 400",
      (_label, body) => {
        const error = run(pushSchemas.unsubscribeSchema, body);
        expect(error).toBeDefined();
        expect(error.statusCode).toBe(400);
      },
    );
  });
});
