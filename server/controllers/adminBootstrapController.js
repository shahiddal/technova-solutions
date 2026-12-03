// TEMPORARY: one-time creation of the first production admin, for hosts without a shell
// (Render Free). Remove this file, its route, ADMIN_BOOTSTRAP_SECRET and the
// "adminbootstraplocks" collection once the admin exists.
//
// POST /api/admin/bootstrap  (only through the Vercel proxy)
//   header X-Admin-Bootstrap-Secret: <ADMIN_BOOTSTRAP_SECRET>
//   body   { "email": "...", "password": "..." }
//
// Creates an admin only when the connected database is exactly the expected one and it
// has no admin at all. Never updates, resets or replaces an existing admin.
//
// Lock: inserting { _id: "first-admin" } into its own collection is atomic in MongoDB,
// so across every process and restart exactly one request can hold it. The holder's
// random token is stored with it; only a delete matching that token releases it, and it
// is released only when creating the admin fails. Otherwise it stays for good, which
// keeps the endpoint unusable after the first success.
const crypto = require("node:crypto");
const mongoose = require("mongoose");

const Admin = require("../models/Admin");
const safeEqual = require("../utils/safeEqual");
const { validateCredentials, hashPassword } = require("../scripts/createAdmin");

const HEADER = "x-admin-bootstrap-secret";
const PRODUCTION_DATABASE = "technova";
const LOCK_COLLECTION = "adminbootstraplocks";
const LOCK_ID = "first-admin";
const DUPLICATE_KEY = 11000;

const FORBIDDEN = { success: false, message: "Forbidden" };
const INVALID = { success: false, message: "A valid email and a password of 12 to 72 bytes are required" };
const UNAVAILABLE = { success: false, message: "Bootstrap is not available" };
const FAILED = { success: false, message: "Something went wrong" };

const locks = () => mongoose.connection.collection(LOCK_COLLECTION);

// Owner token, or null when another request (any process) already holds the lock
const acquireLock = async () => {
  const token = crypto.randomUUID();
  try {
    await locks().insertOne({ _id: LOCK_ID, token, state: "acquired", acquiredAt: new Date() });
    return token;
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return null;
    throw error;
  }
};

// Only the owner can release, and only a lock that never completed
const releaseLock = (token) =>
  locks().deleteOne({ _id: LOCK_ID, token, state: "acquired" });

const completeLock = (token) =>
  locks().updateOne({ _id: LOCK_ID, token }, { $set: { state: "completed", completedAt: new Date() } });

// expectedDatabase is fixed to "technova" in the app; tests pass their "_test" database
const createBootstrapHandler = ({ secret, expectedDatabase = PRODUCTION_DATABASE }) => async (req, res) => {
  if (!safeEqual(req.get(HEADER) || "", secret)) {
    return res.status(403).json(FORBIDDEN);
  }

  const body = req.body;
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;

  if (!keys || keys.length !== 2 || !keys.includes("email") || !keys.includes("password")) {
    return res.status(400).json(INVALID);
  }

  let email;
  try {
    if (typeof body.email !== "string") throw new Error("invalid email");
    email = validateCredentials(body.email, body.password);
  } catch {
    return res.status(400).json(INVALID);
  }

  // Checked before anything is written, so no lock lands in another database either
  const connection = mongoose.connection;
  if (connection.readyState !== 1 || connection.db?.databaseName !== expectedDatabase) {
    console.log("Admin bootstrap refused: not connected to the expected database");
    return res.status(409).json(UNAVAILABLE);
  }

  let token = null;
  let created = false;

  try {
    token = await acquireLock();
    if (!token) {
      console.log("Admin bootstrap refused: already used or in progress");
      return res.status(409).json(UNAVAILABLE);
    }

    // Lock kept: an admin exists, so the endpoint must stay unusable
    if (await Admin.exists({})) {
      token = null;
      console.log("Admin bootstrap refused: an admin already exists");
      return res.status(409).json(UNAVAILABLE);
    }

    // create(), never upsert: this can only insert a new document
    await Admin.create({ email, passwordHash: await hashPassword(body.password) });
    created = true;
    await completeLock(token);

    console.log("Admin bootstrap: first admin created; remove the bootstrap endpoint and ADMIN_BOOTSTRAP_SECRET");
    return res.status(201).json({ success: true, message: "Admin created" });
  } catch {
    // No error details: driver messages can echo the submitted email
    console.error("Admin bootstrap failed");

    if (created) {
      // Admin exists; only marking the lock completed failed. The lock stays held.
      return res.status(201).json({ success: true, message: "Admin created" });
    }
    if (token) {
      try {
        await releaseLock(token);
      } catch {
        console.error("Admin bootstrap: could not release the lock");
      }
    }
    return res.status(500).json(FAILED);
  }
};

module.exports = { createBootstrapHandler, PRODUCTION_DATABASE, LOCK_COLLECTION, LOCK_ID };
