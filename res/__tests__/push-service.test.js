// Pop-up alerts (Web Push): the settings, which endpoints are accepted, who owns which device, and how a
// pop-up is built and sent. Prisma, the logger and web-push are mocked: nothing here touches a database
// or a push service, and the keys are made fresh for each run.
jest.mock("../util/prisma", () => ({
  pushSubscription: { findMany: jest.fn(), upsert: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
}));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("web-push", () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));

const crypto = require("crypto");
const prisma = require("../util/prisma");
const logger = require("../config/logger");
const webpush = require("web-push");
const push = require("../Services/PushService");

const ENV_NAMES = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "SCHOOL_PORTAL_URL", "PUSH_SHOW_DETAILS"];
const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

/** A brand-new throwaway P-256 key pair in the form web-push wants (URL-safe base64). */
const makeKeys = () => {
  const jwk = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
  return { publicKey, privateKey: jwk.d };
};
const KEYS = makeKeys();
const SUBJECT = "mailto:ops@qalox.test";

const setEnv = (values) => {
  for (const name of ENV_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(values)) process.env[name] = value;
};
const enable = (over = {}) =>
  setEnv({ VAPID_PUBLIC_KEY: KEYS.publicKey, VAPID_PRIVATE_KEY: KEYS.privateKey, VAPID_SUBJECT: SUBJECT, ...over });

const bytes = (n, first) => {
  const buf = crypto.randomBytes(n);
  if (first !== undefined) buf[0] = first;
  return buf.toString("base64url");
};

/** One registered device of a person. The secrets are recognisable so a test can look for them in the logs. */
const device = (id, recipientId, host = "fcm.googleapis.com") => ({
  id,
  recipientId,
  endpoint: `https://${host}/fcm/send/device-${id}-path`,
  p256dh: `p256dh-secret-${id}`,
  auth: `auth-secret-${id}`,
});

const everythingLogged = () =>
  JSON.stringify(["info", "warn", "error", "debug"].flatMap((level) => logger[level].mock.calls));

const ok = { statusCode: 201, body: "", headers: {} };
const failure = (statusCode) => Object.assign(new Error("Received unexpected response code"), { name: "WebPushError", statusCode, body: "x", headers: {}, endpoint: "https://fcm.googleapis.com/secret-path" });

const sentBodies = () => webpush.sendNotification.mock.calls.map((call) => JSON.parse(call[1]));

beforeEach(() => {
  jest.resetAllMocks();
  jest.restoreAllMocks();
  push._reset();
  enable();
  prisma.pushSubscription.findMany.mockResolvedValue([]);
  prisma.pushSubscription.upsert.mockResolvedValue({});
  prisma.pushSubscription.update.mockResolvedValue({});
  prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 0 });
  webpush.sendNotification.mockResolvedValue(ok);
});

afterAll(() => {
  setEnv({});
  for (const [name, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[name] = value;
});

// ---------------------------------------------------------------------------

describe("getConfig", () => {
  it("is enabled when all three settings are valid, and hands them back", () => {
    expect(push.getConfig()).toEqual({ enabled: true, publicKey: KEYS.publicKey, privateKey: KEYS.privateKey, subject: SUBJECT });
  });

  it("is off, with nothing handed out, when nothing is set", () => {
    setEnv({});
    expect(push.getConfig()).toEqual({ enabled: false, publicKey: null, privateKey: null, subject: null });
  });

  it.each([
    ["the public key", "VAPID_PUBLIC_KEY"],
    ["the private key", "VAPID_PRIVATE_KEY"],
  ])("is off when %s is missing", (_label, name) => {
    enable();
    delete process.env[name];
    expect(push.getConfig().enabled).toBe(false);
  });

  it("is off when the subject is missing and there is no https portal address to use", () => {
    enable();
    delete process.env.VAPID_SUBJECT;
    expect(push.getConfig().enabled).toBe(false);
    process.env.SCHOOL_PORTAL_URL = "http://school.test";
    expect(push.getConfig().enabled).toBe(false);
    process.env.SCHOOL_PORTAL_URL = "school.test";
    expect(push.getConfig().enabled).toBe(false);
  });

  it("takes the subject from SCHOOL_PORTAL_URL when it starts with https://", () => {
    enable();
    delete process.env.VAPID_SUBJECT;
    process.env.SCHOOL_PORTAL_URL = "https://app.qalox.test";
    expect(push.getConfig()).toMatchObject({ enabled: true, subject: "https://app.qalox.test" });
  });

  it("does not fall back to the portal address when VAPID_SUBJECT is set but wrong", () => {
    enable({ VAPID_SUBJECT: "ops@qalox.test", SCHOOL_PORTAL_URL: "https://app.qalox.test" });
    expect(push.getConfig().enabled).toBe(false);
  });

  it.each(["https://qalox.test", "https://qalox.test/contact", "mailto:ops@qalox.test", "mailto: ops@qalox.test"])("accepts the subject %s", (subject) => {
    enable({ VAPID_SUBJECT: subject });
    expect(push.getConfig().enabled).toBe(true);
  });

  it.each(["http://qalox.test", "ftp://qalox.test", "mailto:", "mailto:nobody", "https://", "qalox.test", "   "])("rejects the subject %p", (subject) => {
    enable({ VAPID_SUBJECT: subject });
    expect(push.getConfig().enabled).toBe(false);
  });

  it.each([
    ["too short (64 bytes)", () => bytes(64, 4)],
    ["too long (66 bytes)", () => bytes(66, 4)],
    ["not starting with 0x04", () => bytes(65, 3)],
    ["padded", () => `${bytes(65, 4)}=`],
    ["standard base64 characters", () => Buffer.concat([Buffer.from([4, 0xfb, 0xff]), crypto.randomBytes(62)]).toString("base64")],
    ["a private key's length", () => bytes(32)],
    ["text", () => "not a key"],
  ])("rejects a public key that is %s", (_label, make) => {
    enable({ VAPID_PUBLIC_KEY: make() });
    expect(push.getConfig().enabled).toBe(false);
  });

  it.each([
    ["too short (31 bytes)", () => bytes(31)],
    ["too long (33 bytes)", () => bytes(33)],
    ["a public key's length", () => bytes(65, 4)],
    ["padded", () => `${bytes(32)}=`],
    ["text", () => "not a key"],
  ])("rejects a private key that is %s", (_label, make) => {
    enable({ VAPID_PRIVATE_KEY: make() });
    expect(push.getConfig().enabled).toBe(false);
  });

  it("treats a private key from a different pair as not set up, because every push service would refuse its pop-ups", () => {
    // Both keys are fine on their own, which is what makes this the easiest mistake to make.
    enable({ VAPID_PRIVATE_KEY: makeKeys().privateKey });
    expect(push.getConfig()).toEqual({ enabled: false, publicKey: null, privateKey: null, subject: null });
  });

  it("ignores spaces around a setting", () => {
    enable({ VAPID_PUBLIC_KEY: ` ${KEYS.publicKey}\n`, VAPID_PRIVATE_KEY: `${KEYS.privateKey} ` });
    expect(push.getConfig()).toMatchObject({ enabled: true, publicKey: KEYS.publicKey, privateKey: KEYS.privateKey });
  });

  it("reads the settings every time, not once at load", () => {
    expect(push.getConfig().enabled).toBe(true);
    setEnv({});
    expect(push.getConfig().enabled).toBe(false);
    const other = makeKeys();
    enable({ VAPID_PUBLIC_KEY: other.publicKey, VAPID_PRIVATE_KEY: other.privateKey });
    expect(push.getConfig().publicKey).toBe(other.publicKey);
  });
});

describe("logStatus", () => {
  it("says pop-ups are on in one line, without printing any key", () => {
    push.logStatus();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info.mock.calls[0][0]).toMatch(/^\[PUSH\].*ON/);
    expect(everythingLogged()).not.toContain(KEYS.privateKey);
    expect(everythingLogged()).not.toContain(KEYS.publicKey);
  });

  it("names every missing setting in one line, and never prints a value", () => {
    setEnv({});
    push.logStatus();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0][0];
    expect(line).toMatch(/^\[PUSH\].*OFF/);
    expect(line).toContain("VAPID_PUBLIC_KEY");
    expect(line).toContain("VAPID_PRIVATE_KEY");
    expect(line).toContain("VAPID_SUBJECT");
  });

  it("names the setting that is wrong without printing it", () => {
    enable({ VAPID_PRIVATE_KEY: "secret-but-wrong" });
    push.logStatus();
    const line = logger.warn.mock.calls[0][0];
    expect(line).toContain("VAPID_PRIVATE_KEY");
    expect(everythingLogged()).not.toContain("secret-but-wrong");
  });

  it("says pop-ups are OFF, and why, when the two keys come from different pairs", () => {
    enable({ VAPID_PRIVATE_KEY: makeKeys().privateKey });
    push.logStatus();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/OFF.*does not belong/);
  });

  it("never throws, even if the logger does", () => {
    logger.info.mockImplementation(() => {
      throw new Error("log failure");
    });
    expect(() => push.logStatus()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------

describe("isAllowedEndpoint", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc:APA91b-def_ghi",
    "https://fcm.googleapis.com/wp/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://push.services.mozilla.com/wpush/v1/abc",
    "https://web.push.apple.com/QOq-abc_def",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYA%2Fabc%3D",
    "https://FCM.GoogleAPIs.com/fcm/send/abc",
    "https://fcm.googleapis.com:443/fcm/send/abc",
    "https://fcm.googleapis.com",
  ])("accepts %s", (endpoint) => {
    expect(push.isAllowedEndpoint(endpoint)).toBe(true);
  });

  it.each([
    ["plain http", "http://fcm.googleapis.com/fcm/send/abc"],
    ["another scheme", "ftp://fcm.googleapis.com/x"],
    ["a look-alike that continues the name", "https://fcm.googleapis.com.evil.com/fcm/send/abc"],
    ["a look-alike that prefixes the name", "https://evilfcm.googleapis.com/fcm/send/abc"],
    ["a look-alike with a hyphen", "https://evil-push.apple.com/x"],
    ["the allowed name in the path", "https://evil.com/fcm.googleapis.com"],
    ["the allowed name in the query", "https://evil.com/?h=fcm.googleapis.com"],
    ["a user name and password", "https://user:pass@fcm.googleapis.com/x"],
    ["a user name only", "https://fcm.googleapis.com@evil.com/x"],
    ["an empty user name", "https://@evil.com/x"],
    ["another port", "https://fcm.googleapis.com:8443/x"],
    ["port 80", "https://fcm.googleapis.com:80/x"],
    ["an IP address", "https://127.0.0.1/x"],
    ["an internal name", "https://localhost/x"],
    ["an IPv6 address", "https://[::1]/x"],
    ["a host ended early by a semicolon", "https://localhost;.fcm.googleapis.com/x"],
    ["a host ended early by a percent sign", "https://localhost%2f.fcm.googleapis.com/x"],
    ["a backslash before the real host", "https://evil.com\\@fcm.googleapis.com/x"],
    ["a backslash in the path", "https://fcm.googleapis.com/a\\b"],
    ["a tab inside the scheme", "ht\ttps://fcm.googleapis.com/x"],
    ["a line break", "https://fcm.googleapis.com/x\nHost: evil.com"],
    ["a space", "https://fcm.googleapis.com/x y"],
    ["a trailing dot on the host", "https://fcm.googleapis.com./x"],
    ["a query right after the host", "https://fcm.googleapis.com?x=1"],
    ["non-ASCII text", "https://fcm.googleapis.com/é"],
    ["a protocol-relative URL", "//fcm.googleapis.com/x"],
    ["an empty string", ""],
    ["no value", undefined],
    ["a number", 5],
    ["an object", { toString: () => "https://fcm.googleapis.com/x" }],
    ["an over-long endpoint", `https://fcm.googleapis.com/${"a".repeat(2100)}`],
  ])("rejects %s", (_label, endpoint) => {
    expect(push.isAllowedEndpoint(endpoint)).toBe(false);
  });

  it("only accepts a host that the standard URL parser and the one web-push uses read the same way", () => {
    const url = require("url");
    const samples = [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=abc%2Fdef",
      "https://fcm.googleapis.com:443/x",
    ];
    for (const endpoint of samples) {
      expect(push.isAllowedEndpoint(endpoint)).toBe(true);
      expect(url.parse(endpoint).hostname).toBe(new URL(endpoint).hostname);
    }
  });
});

// ---------------------------------------------------------------------------

describe("subscribe", () => {
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc123";
  const subscription = { endpoint: ENDPOINT, keys: { p256dh: "P".repeat(87), auth: "A".repeat(22) } };
  const input = (over = {}) => ({ recipientType: "teacher", recipientId: 3, schoolId: 7, subscription, userAgent: "Mozilla/5.0 Test", ...over });
  const hash = crypto.createHash("sha256").update(ENDPOINT).digest("hex");

  it("hashes the endpoint the way the table expects", () => {
    expect(push.hashEndpoint(ENDPOINT)).toBe(hash);
    expect(hash).toHaveLength(64);
  });

  it("saves the device for the person, keyed by the hash of its endpoint", async () => {
    await push.subscribe(input());

    expect(prisma.pushSubscription.upsert).toHaveBeenCalledTimes(1);
    const call = prisma.pushSubscription.upsert.mock.calls[0][0];
    expect(call.where).toEqual({ endpointHash: hash });
    expect(call.create).toEqual({
      endpointHash: hash,
      recipientType: "teacher",
      recipientId: 3,
      schoolId: 7,
      endpoint: ENDPOINT,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      userAgent: "Mozilla/5.0 Test",
    });
  });

  it("takes a device over from whoever had it: the update carries the new owner and keys", async () => {
    await push.subscribe(input({ recipientType: "student", recipientId: 40, schoolId: 9 }));
    const { update } = prisma.pushSubscription.upsert.mock.calls[0][0];
    expect(update).toMatchObject({ recipientType: "student", recipientId: 40, schoolId: 9, endpoint: ENDPOINT, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth });
    expect(update).not.toHaveProperty("endpointHash");
  });

  it("saves a parent with no school", async () => {
    await push.subscribe(input({ recipientType: "parent", recipientId: 6, schoolId: null }));
    expect(prisma.pushSubscription.upsert.mock.calls[0][0].create).toMatchObject({ recipientType: "parent", recipientId: 6, schoolId: null });
  });

  it("keeps a long or odd user agent to 255 clean characters, or none", async () => {
    await push.subscribe(input({ userAgent: `Agent\n${"x".repeat(400)}` }));
    const stored = prisma.pushSubscription.upsert.mock.calls[0][0].create.userAgent;
    expect(stored.length).toBeLessThanOrEqual(255);
    expect(stored).not.toMatch(/[\r\n]/);

    await push.subscribe(input({ userAgent: undefined }));
    expect(prisma.pushSubscription.upsert.mock.calls[1][0].create.userAgent).toBeNull();
  });

  it("retries once as an update when another request registered the same device a moment earlier", async () => {
    prisma.pushSubscription.upsert.mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));

    await expect(push.subscribe(input())).resolves.toBeUndefined();

    expect(prisma.pushSubscription.update).toHaveBeenCalledTimes(1);
    expect(prisma.pushSubscription.update.mock.calls[0][0]).toMatchObject({
      where: { endpointHash: hash },
      data: { recipientType: "teacher", recipientId: 3, schoolId: 7, endpoint: ENDPOINT },
    });
  });

  it("does not hide any other database error", async () => {
    prisma.pushSubscription.upsert.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "P1001" }));
    await expect(push.subscribe(input())).rejects.toThrow("connection lost");
    expect(prisma.pushSubscription.update).not.toHaveBeenCalled();
  });

  it("keeps a person's newest 10 devices: it looks for the ones past the tenth, newest first, and removes them", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([
      { id: 91, endpointHash: "old-1" },
      { id: 92, endpointHash: "old-2" },
    ]);

    await push.subscribe(input());

    expect(prisma.pushSubscription.findMany).toHaveBeenCalledWith({
      where: { recipientType: "teacher", recipientId: 3 },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: 10,
      select: { id: true, endpointHash: true },
    });
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [91, 92] } } });
  });

  it("never drops the device it has just registered", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([{ id: 5, endpointHash: hash }, { id: 6, endpointHash: "old" }]);
    await push.subscribe(input());
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [6] } } });
  });

  it("removes nothing when the person has 10 devices or fewer", async () => {
    await push.subscribe(input());
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });

  it("still succeeds when the clean-up of old devices fails", async () => {
    prisma.pushSubscription.findMany.mockRejectedValue(new Error("db"));
    await expect(push.subscribe(input())).resolves.toBeUndefined();
  });

  it.each([
    ["an endpoint that is not on a push service", { subscription: { ...subscription, endpoint: "https://example.com/push/1" } }],
    ["a plain http endpoint", { subscription: { ...subscription, endpoint: "http://fcm.googleapis.com/x" } }],
    ["no keys", { subscription: { endpoint: ENDPOINT } }],
    ["an empty auth key", { subscription: { endpoint: ENDPOINT, keys: { p256dh: "P".repeat(87), auth: "" } } }],
    ["a key too long for its column", { subscription: { endpoint: ENDPOINT, keys: { p256dh: "P".repeat(300), auth: "A".repeat(22) } } }],
    ["no subscription", { subscription: undefined }],
    ["an unknown kind of person", { recipientType: "principal" }],
    ["no person id", { recipientId: undefined }],
    ["a person id of zero", { recipientId: 0 }],
  ])("refuses %s with a 400 and saves nothing", async (_label, over) => {
    await expect(push.subscribe(input(over))).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.pushSubscription.upsert).not.toHaveBeenCalled();
  });
});

describe("unsubscribe", () => {
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc123";
  const hash = crypto.createHash("sha256").update(ENDPOINT).digest("hex");

  it("removes the device only for its owner: the owner is part of the filter", async () => {
    prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

    await expect(push.unsubscribe({ recipientType: "student", recipientId: 40, endpoint: ENDPOINT })).resolves.toBe(true);

    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({
      where: { endpointHash: hash, recipientType: "student", recipientId: 40 },
    });
  });

  it("is fine to ask twice, or for a device that is someone else's: nothing matched, so false", async () => {
    prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 0 });
    await expect(push.unsubscribe({ recipientType: "student", recipientId: 41, endpoint: ENDPOINT })).resolves.toBe(false);
  });

  it.each([undefined, null, 0, -3, NaN, "abc", 1.5])("never reaches the database for the person id %p", async (recipientId) => {
    // Prisma drops a filter whose value is undefined, which would remove the device whoever owns it.
    await expect(push.unsubscribe({ recipientType: "student", recipientId, endpoint: ENDPOINT })).resolves.toBe(false);
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });

  it("does nothing for an unknown kind of person or an empty endpoint", async () => {
    await expect(push.unsubscribe({ recipientType: "principal", recipientId: 1, endpoint: ENDPOINT })).resolves.toBe(false);
    await expect(push.unsubscribe({ recipientType: "student", recipientId: 1, endpoint: "" })).resolves.toBe(false);
    await expect(push.unsubscribe({ recipientType: "student", recipientId: 1, endpoint: undefined })).resolves.toBe(false);
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe("the message that is sent (sanitisePayload)", () => {
  it("keeps a good message as it is", () => {
    expect(push.sanitisePayload("student", { title: "Results published", body: "Your result is ready.", url: "/student/check-result", tag: "results-published" })).toEqual({
      title: "Results published",
      body: "Your result is ready.",
      url: "/student/check-result",
      tag: "results-published",
    });
  });

  it("leaves tag and renotify out when there are none", () => {
    expect(push.sanitisePayload("student", { title: "T", body: "B", url: "/student/dashboard" })).toEqual({ title: "T", body: "B", url: "/student/dashboard" });
  });

  it("trims, flattens line breaks and other control characters, and collapses spaces", () => {
    const out = push.sanitisePayload("teacher", { title: "  Mr\nAda\tObi\u0000 ", body: "line one\r\nline two\u2028line   three\u0007" });
    expect(out.title).toBe("Mr Ada Obi");
    expect(out.body).toBe("line one line two line three");
  });

  it("strips characters that flip the text direction", () => {
    expect(push.sanitisePayload("teacher", { title: "Pay\u202Eroot", body: "x" }).title).toBe("Payroot");
  });

  it("cuts a long title to 80 and a long body to 140 characters, ending in an ellipsis", () => {
    const out = push.sanitisePayload("teacher", { title: "t".repeat(200), body: "b ".repeat(200) });
    expect(out.title).toHaveLength(80);
    expect(out.title.endsWith("\u2026")).toBe(true);
    expect(out.body.length).toBeLessThanOrEqual(140);
    expect(out.body.endsWith("\u2026")).toBe(true);
  });

  it("does not leave half an emoji at the end of a cut", () => {
    const out = push.sanitisePayload("teacher", { title: "x", body: `${"a".repeat(138)}\u{1F600}\u{1F600}` });
    expect(out.body.length).toBeLessThanOrEqual(140);
    // A lone first half of a surrogate pair would be a broken character.
    expect(/[\ud800-\udbff]$/.test(out.body.slice(0, -1))).toBe(false);
    expect(Buffer.from(out.body, "utf8").toString("utf8")).toBe(out.body);
  });

  it("falls back to Qalox for an empty title and to an empty body", () => {
    expect(push.sanitisePayload("admin", { title: "  \n ", body: undefined })).toMatchObject({ title: "Qalox", body: "" });
    expect(push.sanitisePayload("admin", null)).toEqual({ title: "Qalox", body: "", url: "/admin/dashboard" });
    expect(push.sanitisePayload("admin", "just text")).toEqual({ title: "Qalox", body: "", url: "/admin/dashboard" });
  });

  it("turns numbers and other values into text instead of failing", () => {
    expect(push.sanitisePayload("admin", { title: 42, body: { toString: () => "obj" } })).toMatchObject({ title: "42", body: "obj" });
  });

  it.each([
    ["a protocol-relative URL", "//evil.example/steal"],
    ["a slash and a backslash", "/\\evil.example"],
    ["a full URL", "https://evil.example/x"],
    ["a javascript URL", "javascript:alert(1)"],
    ["a relative path", "staff/messages"],
    ["a path with a space", "/staff/a b"],
    ["a path with a line break", "/staff/a\nb"],
    ["a path with a backslash", "/staff/a\\b"],
    ["a path that is too long", `/${"a".repeat(255)}`],
    ["nothing", undefined],
    ["a number", 5],
    ["an empty string", "   "],
  ])("replaces %s with the person's home page", (_label, url) => {
    expect(push.sanitisePayload("teacher", { title: "T", url }).url).toBe("/staff/dashboard");
  });

  it("keeps a path inside the portal, with its query, and trims it", () => {
    expect(push.sanitisePayload("student", { title: "T", url: " /student/messages?c=12 " }).url).toBe("/student/messages?c=12");
    expect(push.sanitisePayload("student", { title: "T", url: "/" }).url).toBe("/");
    expect(push.sanitisePayload("student", { title: "T", url: `/${"a".repeat(254)}` }).url).toHaveLength(255);
  });

  it("falls back to each role's own home page", () => {
    expect(push.sanitisePayload("admin", { title: "T" }).url).toBe("/admin/dashboard");
    expect(push.sanitisePayload("teacher", { title: "T" }).url).toBe("/staff/dashboard");
    expect(push.sanitisePayload("student", { title: "T" }).url).toBe("/student/dashboard");
    expect(push.sanitisePayload("parent", { title: "T" }).url).toBe("/parent/dashboard");
  });

  it("cuts the tag to 64 characters and removes spaces from it", () => {
    expect(push.sanitisePayload("student", { title: "T", tag: ` ${"x".repeat(100)} ` }).tag).toHaveLength(64);
    expect(push.sanitisePayload("student", { title: "T", tag: "a b\nc" }).tag).toBe("abc");
    expect(push.sanitisePayload("student", { title: "T", tag: "   " })).not.toHaveProperty("tag");
  });

  it("only passes renotify on when it is exactly true and there is a tag (the browser refuses it otherwise)", () => {
    expect(push.sanitisePayload("student", { title: "T", tag: "chat-1", renotify: true }).renotify).toBe(true);
    expect(push.sanitisePayload("student", { title: "T", tag: "chat-1", renotify: "yes" })).not.toHaveProperty("renotify");
    expect(push.sanitisePayload("student", { title: "T", tag: "chat-1", renotify: false })).not.toHaveProperty("renotify");
    expect(push.sanitisePayload("student", { title: "T", renotify: true })).not.toHaveProperty("renotify");
  });
});

describe("the pop-ups the app builds", () => {
  it("gives every role its home page", () => {
    expect(["admin", "teacher", "student", "parent"].map(push.roleHomeUrl)).toEqual(["/admin/dashboard", "/staff/dashboard", "/student/dashboard", "/parent/dashboard"]);
    expect(push.roleHomeUrl("somebody")).toBe("/");
  });

  it("titles a parent alert by its kind", () => {
    expect(push.parentAlertPayload("absence", "Ada was absent").title).toBe("Absence alert");
    expect(push.parentAlertPayload("low_grade", "m").title).toBe("Low grade alert");
    expect(push.parentAlertPayload("fee_reminder", "m").title).toBe("School fee reminder");
    expect(push.parentAlertPayload("result_published", "m").title).toBe("Results published");
    expect(push.parentAlertPayload("payment", "m").title).toBe("Payment received");
    expect(push.parentAlertPayload("general", "m").title).toBe("Qalox");
    expect(push.parentAlertPayload("constructor", "m").title).toBe("Qalox");
    expect(push.parentAlertPayload(undefined, "m").title).toBe("Qalox");
  });

  // What a locked phone shows. The text of an alert names a child, a score or an amount: it stays in
  // the bell, and the pop-up only says what kind of thing happened.
  describe("what a pop-up shows on a locked screen", () => {
    const absence = "Ada Obi was marked absent on 2026-12-01";

    it("keeps a parent alert's details out of the pop-up, and tags it by kind so a burst shows once", () => {
      expect(push.parentAlertPayload("absence", absence)).toEqual({
        title: "Absence alert", body: "Open Qalox to see the details.", url: "/parent/dashboard", tag: "parent-absence",
      });
      expect(push.parentAlertPayload(undefined, "m")).toMatchObject({ tag: "parent-alert" });
    });

    it("puts a parent alert's own text back, untagged, when the school switches details on (PUSH_SHOW_DETAILS=true)", () => {
      process.env.PUSH_SHOW_DETAILS = "true";
      expect(push.parentAlertPayload("absence", absence)).toEqual({ title: "Absence alert", body: absence, url: "/parent/dashboard" });
      process.env.PUSH_SHOW_DETAILS = "  TRUE ";
      expect(push.showDetails()).toBe(true);
    });

    it.each(["", "false", "yes", "1"])("treats PUSH_SHOW_DETAILS=%j as off: only the word true switches it on", (value) => {
      process.env.PUSH_SHOW_DETAILS = value;
      expect(push.showDetails()).toBe(false);
      expect(push.privateBody("Ada Obi paid ₦5,000")).toBe("Open Qalox to see the details.");
    });

    it("always tags a published-results alert, so a class's results make one pop-up whatever the setting", () => {
      expect(push.parentAlertPayload("result_published", "m")).toMatchObject({ tag: "parent-result_published" });
      process.env.PUSH_SHOW_DETAILS = "true";
      expect(push.parentAlertPayload("result_published", "New results have been published for Ada Obi.")).toMatchObject({
        body: "New results have been published for Ada Obi.", tag: "parent-result_published",
      });
    });

    it("does not show who wrote a chat message or what they wrote", () => {
      expect(push.chatPayload({ recipientType: "teacher", conversationId: 12, senderName: "Ada Obi", text: "I need to tell you something private" })).toEqual({
        title: "New message", body: "Open Qalox to read it.", url: "/staff/messages?c=12", tag: "chat-12", renotify: true,
      });
      expect(push.chatPayload({ recipientType: "student", conversationId: 3, senderName: "Mr Eze", text: "", attachmentName: "marks.pdf" })).toMatchObject({
        title: "New message", body: "Open Qalox to read it.",
      });
    });
  });

  it("builds a chat pop-up that opens the conversation for a teacher or a student", () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    expect(push.chatPayload({ recipientType: "teacher", conversationId: 12, senderName: "Ada Obi", text: "Hello" })).toEqual({
      title: "Ada Obi", body: "Hello", url: "/staff/messages?c=12", tag: "chat-12", renotify: true,
    });
    expect(push.chatPayload({ recipientType: "student", conversationId: 12, senderName: "Mr Eze", text: "Hi" }).url).toBe("/student/messages?c=12");
  });

  it("shows the attachment's name when a chat message has no text (details on)", () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    expect(push.chatPayload({ recipientType: "student", conversationId: 3, senderName: "Mr Eze", text: "", attachmentName: "notes.pdf" }).body).toBe("notes.pdf");
    expect(push.chatPayload({ recipientType: "student", conversationId: 3, senderName: "", text: "" })).toMatchObject({ title: "New message", body: "Sent you a message" });
  });
});

// ---------------------------------------------------------------------------

describe("notifyUsers and notifyUser: when pop-ups are not set up", () => {
  it.each([
    ["nothing is set", {}],
    ["only the keys are set", { VAPID_PUBLIC_KEY: KEYS.publicKey, VAPID_PRIVATE_KEY: KEYS.privateKey }],
    ["a key is wrong", { VAPID_PUBLIC_KEY: "bad", VAPID_PRIVATE_KEY: KEYS.privateKey, VAPID_SUBJECT: SUBJECT }],
  ])("resolve to 0 and do nothing when %s", async (_label, values) => {
    setEnv(values);

    await expect(push.notifyUser("student", 5, { title: "T", body: "B" })).resolves.toBe(0);
    await expect(push.notifyUsers("student", [1, 2, 3], { title: "T", body: "B" })).resolves.toBe(0);
    await expect(push.notifyParentAlerts([{ parentId: 1, type: "absence", message: "m" }])).resolves.toBe(0);
    await expect(push.sendTest("admin", 1)).resolves.toBe(0);

    expect(prisma.pushSubscription.findMany).not.toHaveBeenCalled();
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(webpush.setVapidDetails).not.toHaveBeenCalled();
  });

  it("does not even reach for the database table, so a database without it cannot matter", async () => {
    const table = prisma.pushSubscription;
    let reached = 0;
    Object.defineProperty(prisma, "pushSubscription", {
      configurable: true,
      get() {
        reached += 1;
        throw new Error("the table must not be touched");
      },
    });
    try {
      setEnv({});
      const results = await Promise.all([
        push.notifyUser("student", 5, { title: "T" }),
        push.notifyUsers("teacher", [1, 2], { title: "T" }),
        push.notifyParentAlerts([{ parentId: 1, type: "absence", message: "m" }]),
      ]);
      expect(results).toEqual([0, 0, 0]);
      expect(reached).toBe(0);
    } finally {
      Object.defineProperty(prisma, "pushSubscription", { configurable: true, enumerable: true, writable: true, value: table });
    }
  });

  it("answers at once, as an already-resolved promise", async () => {
    setEnv({});
    const result = push.notifyUser("student", 5, { title: "T" });
    expect(result).toBeInstanceOf(Promise);
    await expect(result).resolves.toBe(0);
  });
});

describe("notifyUsers and notifyUser: sending", () => {
  it("sends one encrypted message to each device of each person, after one lookup", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5), device(2, 5, "web.push.apple.com"), device(3, 6)]);

    const sent = await push.notifyUsers("student", [5, 6], { title: "Results published", body: "Your result is ready.", url: "/student/check-result", tag: "results-published" });

    expect(sent).toBe(3);
    expect(prisma.pushSubscription.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.pushSubscription.findMany).toHaveBeenCalledWith({
      where: { recipientType: "student", recipientId: { in: [5, 6] } },
      select: { id: true, recipientId: true, endpoint: true, p256dh: true, auth: true },
    });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(3);
    const [subscription, body, options] = webpush.sendNotification.mock.calls[0];
    expect(subscription).toEqual({ endpoint: "https://fcm.googleapis.com/fcm/send/device-1-path", keys: { p256dh: "p256dh-secret-1", auth: "auth-secret-1" } });
    expect(JSON.parse(body)).toEqual({ title: "Results published", body: "Your result is ready.", url: "/student/check-result", tag: "results-published" });
    expect(options).toEqual({ TTL: 86400, urgency: "normal", timeout: 10000 });
  });

  it("notifyUser is notifyUsers for one person", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    await expect(push.notifyUser("teacher", 5, { title: "T", body: "B" })).resolves.toBe(1);
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ recipientType: "teacher", recipientId: { in: [5] } });
  });

  it("sends the message sanitised, not as the caller wrote it", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    await push.notifyUser("student", 5, { title: `Hi\n${"x".repeat(200)}`, body: "a\nb", url: "//evil.example" });
    const [message] = sentBodies();
    expect(message.title.length).toBeLessThanOrEqual(80);
    expect(message.body).toBe("a b");
    expect(message.url).toBe("/student/dashboard");
  });

  it("asks for high urgency when told to, and for normal otherwise", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    await push.notifyUser("student", 5, { title: "T" }, { urgency: "high" });
    await push.notifyUser("student", 5, { title: "T" }, { urgency: "whenever" });
    await push.notifyUser("student", 5, { title: "T" });
    expect(webpush.sendNotification.mock.calls.map((call) => call[2].urgency)).toEqual(["high", "normal", "normal"]);
  });

  it("tells web-push who we are once, and again only when the settings change", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);

    await push.notifyUser("student", 5, { title: "T" });
    await push.notifyUser("student", 5, { title: "T" });
    expect(webpush.setVapidDetails).toHaveBeenCalledTimes(1);
    expect(webpush.setVapidDetails).toHaveBeenCalledWith(SUBJECT, KEYS.publicKey, KEYS.privateKey);

    const other = makeKeys();
    enable({ VAPID_PUBLIC_KEY: other.publicKey, VAPID_PRIVATE_KEY: other.privateKey });
    await push.notifyUser("student", 5, { title: "T" });
    expect(webpush.setVapidDetails).toHaveBeenCalledTimes(2);
    expect(webpush.setVapidDetails).toHaveBeenLastCalledWith(SUBJECT, other.publicKey, other.privateKey);
  });

  it("looks people up in chunks of 500", async () => {
    const ids = Array.from({ length: 1200 }, (_v, i) => i + 1);
    await push.notifyUsers("student", ids, { title: "T" });

    const lookups = prisma.pushSubscription.findMany.mock.calls.map((call) => call[0].where.recipientId.in.length);
    expect(lookups).toEqual([500, 500, 200]);
  });

  it("sends to nobody who has no device, and says 0", async () => {
    await expect(push.notifyUsers("student", [1, 2], { title: "T" })).resolves.toBe(0);
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("ignores ids that are not positive whole numbers, repeated ids, and a non-list", async () => {
    await push.notifyUsers("student", [5, "5", 0, -1, NaN, null, undefined, 1.5, "x", 7, 7], { title: "T" });
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where.recipientId.in).toEqual([5, 7]);

    prisma.pushSubscription.findMany.mockClear();
    await push.notifyUsers("student", 9, { title: "T" });
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where.recipientId.in).toEqual([9]);

    prisma.pushSubscription.findMany.mockClear();
    await push.notifyUsers("student", new Set([3, 4]), { title: "T" });
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where.recipientId.in).toEqual([3, 4]);

    prisma.pushSubscription.findMany.mockClear();
    await expect(push.notifyUsers("student", [], { title: "T" })).resolves.toBe(0);
    await expect(push.notifyUsers("student", null, { title: "T" })).resolves.toBe(0);
    expect(prisma.pushSubscription.findMany).not.toHaveBeenCalled();
  });

  it("does nothing for a kind of person that does not exist", async () => {
    await expect(push.notifyUser("staff", 5, { title: "T" })).resolves.toBe(0);
    await expect(push.notifyUser(undefined, 5, { title: "T" })).resolves.toBe(0);
    expect(prisma.pushSubscription.findMany).not.toHaveBeenCalled();
  });

  it("sends at most 8 at a time, and uses all 8 when there is work for them", async () => {
    let inFlight = 0;
    let peak = 0;
    webpush.sendNotification.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return ok;
    });
    prisma.pushSubscription.findMany.mockResolvedValue(Array.from({ length: 30 }, (_v, i) => device(i + 1, 5)));

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(30);

    expect(peak).toBe(8);
  });

  it("counts only the devices that accepted the message", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5), device(2, 5), device(3, 5)]);
    webpush.sendNotification.mockResolvedValueOnce(ok).mockRejectedValueOnce(failure(500)).mockResolvedValueOnce(ok);
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(2);
  });
});

describe("notifyUsers: when a push service says no", () => {
  it.each([404, 410])("forgets a device that answers %i (gone) and still reaches the others", async (status) => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5), device(2, 5), device(3, 5)]);
    webpush.sendNotification.mockImplementation(async (subscription) => {
      if (subscription.endpoint.includes("device-2-")) throw failure(status);
      return ok;
    });
    prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(2);

    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 2 } });
  });

  it("keeps the device when forgetting it fails, and does not say anything secret", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    webpush.sendNotification.mockRejectedValue(failure(410));
    prisma.pushSubscription.deleteMany.mockRejectedValue(new Error("db down"));

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(everythingLogged()).not.toContain("secret");
  });

  it.each([401, 403])("does not forget a device that answers %i (our keys were refused) and logs one error line", async (status) => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5), device(2, 5), device(3, 6)]);
    webpush.sendNotification.mockRejectedValue(failure(status));

    await expect(push.notifyUsers("student", [5, 6], { title: "T" })).resolves.toBe(0);

    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toMatch(/^\[PUSH\].*VAPID/);
    expect(logger.error.mock.calls[0][1]).toEqual({ status, host: "fcm.googleapis.com" });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs the refused keys again only after an hour", async () => {
    const now = jest.spyOn(Date, "now");
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    webpush.sendNotification.mockRejectedValue(failure(403));

    now.mockReturnValue(1_000_000);
    await push.notifyUser("student", 5, { title: "T" });
    now.mockReturnValue(1_000_000 + 59 * 60 * 1000);
    await push.notifyUser("student", 5, { title: "T" });
    expect(logger.error).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 61 * 60 * 1000);
    await push.notifyUser("student", 5, { title: "T" });
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("logs one warning per other failure, with only the status and the push service's host", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5, "web.push.apple.com"), device(2, 5)]);
    webpush.sendNotification.mockRejectedValue(failure(500));

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls.map((call) => call[1])).toEqual(expect.arrayContaining([
      { host: "web.push.apple.com", status: 500 },
      { host: "fcm.googleapis.com", status: 500 },
    ]));
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });

  it("logs a network failure by its code and the host only", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
    webpush.sendNotification.mockRejectedValue(Object.assign(new Error("connect ECONNRESET 1.2.3.4:443"), { code: "ECONNRESET" }));

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ host: "fcm.googleapis.com", code: "ECONNRESET" });
    expect(everythingLogged()).not.toContain("1.2.3.4");
  });

  it("never writes a subscription, an endpoint path, p256dh, auth or a key to the log", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5), device(2, 5), device(3, 5), device(4, 5)]);
    const statuses = [500, 403, 410, 429];
    webpush.sendNotification.mockImplementation(async (subscription) => {
      const status = statuses[Number(/device-(\d)/.exec(subscription.endpoint)[1]) - 1];
      throw failure(status);
    });
    prisma.pushSubscription.deleteMany.mockRejectedValue(new Error("db down"));
    await push.notifyUser("student", 5, { title: "T" });
    push.logStatus();

    const logged = everythingLogged();
    for (const secret of ["p256dh-secret", "auth-secret", "/fcm/send/device", "secret-path", KEYS.privateKey, KEYS.publicKey]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("notifyUsers: it never throws and never rejects", () => {
  const sendOne = () => push.notifyUser("student", 5, { title: "T" });

  beforeEach(() => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 5)]);
  });

  it("survives a database failure", async () => {
    prisma.pushSubscription.findMany.mockRejectedValue(new Error("db down"));
    await expect(sendOne()).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("survives a database that has no such table in its client", async () => {
    const original = prisma.pushSubscription;
    prisma.pushSubscription = undefined;
    try {
      await expect(sendOne()).resolves.toBe(0);
    } finally {
      prisma.pushSubscription = original;
    }
  });

  it("survives web-push throwing at once instead of rejecting", async () => {
    webpush.sendNotification.mockImplementation(() => {
      throw new Error("sync failure");
    });
    await expect(sendOne()).resolves.toBe(0);
  });

  it("survives web-push returning nothing or having no sendNotification", async () => {
    webpush.sendNotification.mockReturnValue(undefined);
    await expect(sendOne()).resolves.toBe(1);
    const original = webpush.sendNotification;
    webpush.sendNotification = undefined;
    try {
      await expect(sendOne()).resolves.toBe(0);
    } finally {
      webpush.sendNotification = original;
    }
  });

  it("survives web-push refusing the settings, and does not ask again for the same settings", async () => {
    webpush.setVapidDetails.mockImplementation(() => {
      throw new Error("Vapid subject is not valid");
    });
    await expect(sendOne()).resolves.toBe(0);
    await expect(sendOne()).resolves.toBe(0);
    expect(webpush.setVapidDetails).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("survives a logger that throws", async () => {
    logger.warn.mockImplementation(() => {
      throw new Error("log failure");
    });
    webpush.sendNotification.mockRejectedValue(failure(500));
    await expect(sendOne()).resolves.toBe(0);
  });

  it("survives a payload that throws when read", async () => {
    const hostile = {
      get title() {
        throw new Error("getter");
      },
    };
    await expect(push.notifyUser("student", 5, hostile)).resolves.toBe(0);
    expect(() => push.notifyUser("student", 5, hostile)).not.toThrow();
  });

  it("never throws at once, whatever it is given", () => {
    for (const args of [[undefined, undefined, undefined], [null, null, null], ["student", () => {}, Symbol("x")], ["student", { length: -1 }, {}]]) {
      expect(() => push.notifyUsers(...args)).not.toThrow();
      expect(() => push.notifyUser(...args)).not.toThrow();
    }
    expect(() => push.notifyParentAlerts("not a list")).not.toThrow();
    expect(() => push.notifyParentAlerts(undefined)).not.toThrow();
  });
});

describe("notifyUsers: folding repeats (collapseSeconds)", () => {
  const options = { collapseSeconds: 300 };
  const payload = { title: "Results published", body: "b", url: "/student/check-result", tag: "results-published" };

  beforeEach(() => {
    prisma.pushSubscription.findMany.mockImplementation(async ({ where }) => where.recipientId.in.map((id) => device(id * 10, id)));
  });

  it("sends a student a second pop-up with the same tag only after the window", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(5_000_000);
    await expect(push.notifyUsers("student", [1, 2], payload, options)).resolves.toBe(2);

    now.mockReturnValue(5_000_000 + 60 * 1000);
    await expect(push.notifyUsers("student", [1, 2], payload, options)).resolves.toBe(0);
    expect(webpush.sendNotification).toHaveBeenCalledTimes(2);

    now.mockReturnValue(5_000_000 + 301 * 1000);
    await expect(push.notifyUsers("student", [1, 2], payload, options)).resolves.toBe(2);
    expect(webpush.sendNotification).toHaveBeenCalledTimes(4);
  });

  it("holds back only the people already sent one", async () => {
    await push.notifyUsers("student", [1], payload, options);
    prisma.pushSubscription.findMany.mockClear();

    await expect(push.notifyUsers("student", [1, 2, 3], payload, options)).resolves.toBe(2);
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where.recipientId.in).toEqual([2, 3]);
  });

  it("is per person, per kind of person and per tag", async () => {
    await push.notifyUsers("student", [1], payload, options);
    await expect(push.notifyUsers("teacher", [1], payload, options)).resolves.toBe(1);
    await expect(push.notifyUsers("student", [1], { ...payload, tag: "other" }, options)).resolves.toBe(1);
    await expect(push.notifyUsers("student", [2], payload, options)).resolves.toBe(1);
  });

  it("does nothing without the option, or without a tag", async () => {
    await push.notifyUsers("student", [1], payload);
    await expect(push.notifyUsers("student", [1], payload)).resolves.toBe(1);
    await push.notifyUsers("student", [1], { ...payload, tag: undefined }, options);
    await expect(push.notifyUsers("student", [1], { ...payload, tag: undefined }, options)).resolves.toBe(1);
    await expect(push.notifyUsers("student", [1], payload, { collapseSeconds: 0 })).resolves.toBe(1);
    await expect(push.notifyUsers("student", [1], payload, { collapseSeconds: -5 })).resolves.toBe(1);
  });

  it("does not count someone with no device, so they get the next one once they have a device", async () => {
    prisma.pushSubscription.findMany.mockResolvedValueOnce([]);
    await expect(push.notifyUsers("student", [1], payload, options)).resolves.toBe(0);

    await expect(push.notifyUsers("student", [1], payload, options)).resolves.toBe(1);
  });

  it("gives the window back when the lookup itself fails", async () => {
    prisma.pushSubscription.findMany.mockRejectedValueOnce(new Error("db down"));
    await expect(push.notifyUsers("student", [1], payload, options)).resolves.toBe(0);

    await expect(push.notifyUsers("student", [1], payload, options)).resolves.toBe(1);
  });

  it("sends once when the same person is listed twice", async () => {
    await expect(push.notifyUsers("student", [1, 1, "1"], payload, options)).resolves.toBe(1);
  });

  it("keeps the memory it uses bounded", async () => {
    const many = Array.from({ length: 5200 }, (_v, i) => i + 1);
    await push.notifyUsers("student", many, payload, options);
    expect(push._collapseSize()).toBeGreaterThan(0);
    // The next call finds the map over its limit and trims it before adding anything.
    await push.notifyUsers("student", [99999], payload, options);
    expect(push._collapseSize()).toBeLessThanOrEqual(5001);
  });
});

describe("notifyParentAlerts", () => {
  it("sends each parent a pop-up titled by the kind of alert, with no names or amounts in it, to that parent's devices", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7), device(2, 8)]);

    const sent = await push.notifyParentAlerts([
      { parentId: 7, type: "absence", message: "Ada Obi was marked absent on 2026-12-01" },
      { parentId: 8, type: "fee_reminder", message: "New fee: School Fees for Bola: ₦5,000." },
    ]);

    expect(sent).toBe(2);
    expect(prisma.pushSubscription.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ recipientType: "parent", recipientId: { in: [7, 8] } });
    const bySubscription = Object.fromEntries(webpush.sendNotification.mock.calls.map((call) => [call[0].endpoint, JSON.parse(call[1])]));
    expect(bySubscription["https://fcm.googleapis.com/fcm/send/device-1-path"]).toEqual({ title: "Absence alert", body: "Open Qalox to see the details.", url: "/parent/dashboard", tag: "parent-absence" });
    expect(bySubscription["https://fcm.googleapis.com/fcm/send/device-2-path"]).toEqual({ title: "School fee reminder", body: "Open Qalox to see the details.", url: "/parent/dashboard", tag: "parent-fee_reminder" });
    expect(webpush.sendNotification.mock.calls[0][2].urgency).toBe("normal");
    expect(JSON.stringify(sentBodies())).not.toMatch(/Ada|Bola|5,000/);
  });

  it("sends each alert its own message when the school has switched details on", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7), device(2, 8)]);

    await push.notifyParentAlerts([
      { parentId: 7, type: "absence", message: "Ada Obi was marked absent on 2026-12-01" },
      { parentId: 8, type: "fee_reminder", message: "New fee: School Fees for Bola: ₦5,000." },
    ]);

    const bySubscription = Object.fromEntries(webpush.sendNotification.mock.calls.map((call) => [call[0].endpoint, JSON.parse(call[1])]));
    expect(bySubscription["https://fcm.googleapis.com/fcm/send/device-1-path"]).toEqual({ title: "Absence alert", body: "Ada Obi was marked absent on 2026-12-01", url: "/parent/dashboard" });
    expect(bySubscription["https://fcm.googleapis.com/fcm/send/device-2-path"]).toEqual({ title: "School fee reminder", body: "New fee: School Fees for Bola: ₦5,000.", url: "/parent/dashboard" });
  });

  it("gives a parent with two absent children one pop-up (they would read the same), and does not repeat it within five minutes", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7)]);

    await push.notifyParentAlerts([
      { parentId: 7, type: "absence", message: "Ada was absent" },
      { parentId: 7, type: "absence", message: "Bola was absent" },
    ]);
    expect(sentBodies()).toHaveLength(1);

    // A sibling marked absent a minute later, by another teacher: the same pop-up is still on the phone.
    await push.notifyParentAlerts([{ parentId: 7, type: "absence", message: "Chi was absent" }]);
    expect(sentBodies()).toHaveLength(1);
  });

  it("still gives a parent one pop-up of EACH kind, and each parent their own", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7), device(2, 8)]);

    await push.notifyParentAlerts([
      { parentId: 7, type: "absence", message: "a" },
      { parentId: 7, type: "payment", message: "b" },
      { parentId: 8, type: "absence", message: "c" },
    ]);

    expect(sentBodies().map((m) => m.title).sort()).toEqual(["Absence alert", "Absence alert", "Payment received"]);
  });

  it("gives a parent with two children two separate pop-ups, which do not replace one another, when details are on", async () => {
    process.env.PUSH_SHOW_DETAILS = "true";
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7)]);

    await push.notifyParentAlerts([
      { parentId: 7, type: "absence", message: "Ada was absent" },
      { parentId: 7, type: "absence", message: "Bola was absent" },
    ]);

    const messages = sentBodies();
    expect(messages.map((m) => m.body)).toEqual(["Ada was absent", "Bola was absent"]);
    expect(messages.every((m) => !("tag" in m))).toBe(true);
  });

  it("shows a class's published results once, however many subjects (and children) there are", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7)]);

    await push.notifyParentAlerts([
      { parentId: 7, type: "result_published", message: "New results have been published for Ada Obi." },
      { parentId: 7, type: "result_published", message: "New results have been published for Bola Obi." },
    ]);

    expect(sentBodies()).toEqual([{ title: "Results published", body: "Open Qalox to see the details.", url: "/parent/dashboard", tag: "parent-result_published" }]);
  });

  it("uses a generic title for a kind of alert it does not know, and skips an alert with no parent", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 7)]);
    await push.notifyParentAlerts([{ parentId: 7, type: "general", message: "Hello" }, { parentId: null, type: "absence", message: "x" }, null, undefined, {}]);
    expect(sentBodies().map((m) => m.title)).toEqual(["Qalox"]);
    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where.recipientId.in).toEqual([7]);
  });

  it("does not look anything up when there are no alerts", async () => {
    await expect(push.notifyParentAlerts([])).resolves.toBe(0);
    expect(prisma.pushSubscription.findMany).not.toHaveBeenCalled();
  });
});

describe("sendTest", () => {
  it("sends a test pop-up to the person's own devices and says how many got it", async () => {
    prisma.pushSubscription.findMany.mockResolvedValue([device(1, 3), device(2, 3)]);

    await expect(push.sendTest("teacher", 3)).resolves.toBe(2);

    expect(prisma.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ recipientType: "teacher", recipientId: { in: [3] } });
    const [message] = sentBodies();
    expect(message).toMatchObject({ url: "/staff/dashboard", tag: "qalox-test", renotify: true });
    expect(message.title.length).toBeLessThanOrEqual(80);
    expect(message.body.length).toBeLessThanOrEqual(140);
    expect(webpush.sendNotification.mock.calls[0][2].urgency).toBe("high");
  });
});
