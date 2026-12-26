const Joi = require("joi");

// What a browser's PushSubscription.toJSON() sends: the endpoint plus two keys, both URL-safe base64
// with no padding. expirationTime (and anything else a browser adds) is allowed and ignored.
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// Joi's stock "pattern" message prints the value that failed. These two values are secrets, and every
// failed validation is written to the log by the error middleware, so say what is wrong without
// repeating what was sent.
const NOT_VALID = { "string.pattern.base": "{{#label}} is not valid", "any.invalid": "{{#label}} is not valid" };

// A browser's two keys have one exact shape (RFC 8291): p256dh is an uncompressed P-256 point, 65 bytes
// starting with 4 (87 characters), and auth is 16 random bytes (22 characters). Keys of any other shape
// would be stored, then fail on every send for ever and use up one of the person's ten device slots, so
// they are refused here. Re-encoding checks the text is exactly what a browser writes (nothing trailing).
const exactKey = (byteLength, firstByte) => (value, helpers) => {
  const raw = Buffer.from(value, "base64url");
  const shaped = raw.length === byteLength && raw.toString("base64url") === value && (firstByte === undefined || raw[0] === firstByte);
  return shaped ? value : helpers.error("any.invalid");
};

const subscribeSchema = Joi.object({
  endpoint: Joi.string().uri({ scheme: ["https"] }).max(2048).required(),
  keys: Joi.object({
    p256dh: Joi.string().pattern(BASE64URL).min(80).max(100).custom(exactKey(65, 0x04)).required().messages(NOT_VALID),
    auth: Joi.string().pattern(BASE64URL).min(20).max(30).custom(exactKey(16)).required().messages(NOT_VALID),
  })
    .required()
    .unknown(true),
})
  .unknown(true)
  .required();

// Removing a device only needs to say which one. Any string up to the same length is accepted, so a
// device can always be cleaned up, even one registered before a rule was tightened.
const unsubscribeSchema = Joi.object({
  endpoint: Joi.string().max(2048).required(),
})
  .unknown(true)
  .required();

module.exports = { BASE64URL, subscribeSchema, unsubscribeSchema };
