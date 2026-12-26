const PushService = require("../Services/PushService");

/**
 * Pop-up alerts: one controller mounted four times (admin, teacher, student, parent routes), because each
 * role's auth middleware exposes the caller under a different request property:
 *   admin   -> req.user.id (+ req.schoolId from attachSchoolId)   (authenticateSchoolLevelAdmin)
 *   teacher -> req.staffId + req.schoolId                         (teacherAuthMiddleware)
 *   student -> req.studentId + req.schoolId                       (studentAuthMiddleware)
 *   parent  -> req.parentId (a parent belongs to no one school)   (parentAuthMiddleware)
 * The rules live in PushService.
 */

const NOT_SET_UP = "Pop-up notifications are not set up on this server yet";
const TEST_COOLDOWN_MS = 20 * 1000;

// "STAFF:3" -> when this person last asked for a test pop-up.
const lastTestAt = new Map();

const asId = (value) => (Number.isInteger(value) && value > 0 ? value : null);

const buildHandlers = (recipientType, getIdentity) => {
  /** Who is asking, or null after answering 401: an id that is not a positive whole number is no one. */
  const identify = (req, res) => {
    const who = getIdentity(req) || {};
    const id = asId(who.id);
    if (!id) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return null;
    }
    return { id, schoolId: asId(who.schoolId) };
  };

  const notSetUp = (res) => res.status(503).json({ success: false, message: NOT_SET_UP });

  return {
    // Is this server set up for pop-ups, and which public key must the browser subscribe with?
    config: async (req, res, next) => {
      try {
        if (!identify(req, res)) return;
        const { enabled, publicKey } = PushService.getConfig();
        res.json({ success: true, data: { enabled, publicKey: enabled ? publicKey : null } });
      } catch (err) {
        next(err);
      }
    },

    // Registers this device (the browser's own PushSubscription) for the signed-in person.
    subscribe: async (req, res, next) => {
      try {
        const who = identify(req, res);
        if (!who) return;

        const body = req.body && typeof req.body === "object" ? req.body : {};
        const keys = body.keys && typeof body.keys === "object" ? body.keys : {};
        const shapeOk = [body.endpoint, keys.p256dh, keys.auth].every((value) => typeof value === "string" && value.length > 0);
        if (!shapeOk) {
          return res.status(400).json({ success: false, message: "Send the browser's push subscription: an endpoint and its keys." });
        }

        if (!PushService.getConfig().enabled) return notSetUp(res);

        // The endpoint is a URL this server will call, so only the browsers' own push services are accepted.
        if (!PushService.isAllowedEndpoint(body.endpoint)) {
          return res.status(400).json({ success: false, message: "That browser's push service is not supported." });
        }

        await PushService.subscribe({
          recipientType,
          recipientId: who.id,
          schoolId: who.schoolId,
          subscription: { endpoint: body.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
          userAgent: req.headers && req.headers["user-agent"],
        });
        res.json({ success: true, data: { subscribed: true } });
      } catch (err) {
        next(err);
      }
    },

    // Forgets a device. Only the person it belongs to can remove it; asking twice is fine.
    unsubscribe: async (req, res, next) => {
      try {
        const who = identify(req, res);
        if (!who) return;
        const endpoint = req.body && typeof req.body.endpoint === "string" ? req.body.endpoint : "";
        if (!endpoint) return res.status(400).json({ success: false, message: "endpoint is required" });
        const removed = await PushService.unsubscribe({ recipientType, recipientId: who.id, endpoint });
        res.json({ success: true, data: { removed } });
      } catch (err) {
        next(err);
      }
    },

    // A test pop-up to the caller's own devices, so they can see it work. Once every 20 seconds.
    test: async (req, res, next) => {
      try {
        const who = identify(req, res);
        if (!who) return;
        if (!PushService.getConfig().enabled) return notSetUp(res);

        const key = `${recipientType}:${who.id}`;
        const now = Date.now();
        const last = lastTestAt.get(key);
        if (last !== undefined && now - last < TEST_COOLDOWN_MS) {
          if (typeof res.set === "function") res.set("Retry-After", String(Math.ceil((TEST_COOLDOWN_MS - (now - last)) / 1000)));
          return res.status(429).json({ success: false, message: "Please wait a few seconds before sending another test pop-up." });
        }
        lastTestAt.set(key, now);
        for (const [other, at] of lastTestAt) {
          if (now - at >= TEST_COOLDOWN_MS) lastTestAt.delete(other);
        }

        const sent = await PushService.sendTest(recipientType, who.id);
        res.json({ success: true, data: { sent } });
      } catch (err) {
        next(err);
      }
    },
  };
};

module.exports = {
  admin: buildHandlers("admin", (req) => ({ id: req.user && req.user.id, schoolId: req.schoolId !== undefined ? req.schoolId : req.user && req.user.schoolId })),
  teacher: buildHandlers("teacher", (req) => ({ id: req.staffId, schoolId: req.schoolId })),
  student: buildHandlers("student", (req) => ({ id: req.studentId, schoolId: req.schoolId })),
  parent: buildHandlers("parent", (req) => ({ id: req.parentId, schoolId: null })),
  _resetTestCooldown: () => lastTestAt.clear(),
};
