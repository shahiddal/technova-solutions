const crypto = require("node:crypto");

// Constant-time string comparison; hashing first makes the lengths equal
const digest = (value) => crypto.createHash("sha256").update(value).digest();

const safeEqual = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

module.exports = safeEqual;
