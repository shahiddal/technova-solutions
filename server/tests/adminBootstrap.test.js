// TEMPORARY one-time admin bootstrap (POST /api/admin/bootstrap), against a "_test" database.
//   TEST_MONGO_URI=mongodb://127.0.0.1:27017/technova_test npm test
const { test, before, after, beforeEach, describe } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const mongoose = require("mongoose");

const { startServer } = require("./helpers/server");
const { createBootstrapHandler, LOCK_COLLECTION, LOCK_ID } = require("../controllers/adminBootstrapController");
const { upsertAdmin } = require("../scripts/createAdmin");
const Admin = require("../models/Admin");

const { TEST_MONGO_URI } = process.env;
const skip = !TEST_MONGO_URI && "set TEST_MONGO_URI to run the admin bootstrap tests";

const PROXY_SECRET = "proxy-secret-" + "p".repeat(40);
const BOOTSTRAP_SECRET = "bootstrap-secret-" + "b".repeat(40);
const EMAIL = "owner@example.com";
const PASSWORD = "a long bootstrap password";
const VERCEL_EGRESS = "76.76.21.1";

const lockDocs = () => mongoose.connection.collection(LOCK_COLLECTION);

let nextIp = 1;
const newIp = () => `203.0.113.${nextIp++}`;

// proxySecret / bootstrapSecret: null leaves that header out
const post = async (baseUrl, { body, viaVercel = newIp(), proxySecret = PROXY_SECRET, bootstrapSecret = BOOTSTRAP_SECRET, method = "POST", raw } = {}) => {
  const headers = {
    "Content-Type": "application/json",
    "X-Forwarded-For": `${viaVercel}, ${VERCEL_EGRESS}`,
    ...(proxySecret !== null && { "X-Technova-Proxy-Secret": proxySecret }),
    ...(bootstrapSecret !== null && { "X-Admin-Bootstrap-Secret": bootstrapSecret }),
  };
  const response = await fetch(baseUrl + "/api/admin/bootstrap", {
    method,
    headers,
    body: method === "GET" ? undefined : raw ?? JSON.stringify(body ?? { email: EMAIL, password: PASSWORD }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

before(async () => {
  if (skip) return;
  await mongoose.connect(TEST_MONGO_URI);
  assert.match(mongoose.connection.db.databaseName, /_test$/, "refusing to run against a non-test database");
});

after(async () => {
  await mongoose.disconnect();
});

describe("through the real server (database is not \"technova\")", { skip }, () => {
  let server;
  let off;

  before(async () => {
    await Admin.deleteMany({});
    await lockDocs().deleteMany({});
    server = await startServer({
      mongoUri: TEST_MONGO_URI,
      env: {
        ADMIN_AUTH_SECRET: "test-secret-" + "x".repeat(40),
        ADMIN_PROXY_SECRET: PROXY_SECRET,
        ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      },
    });
    // Bootstrap secret set but no proxy secret: the route must not exist
    off = await startServer({
      mongoUri: TEST_MONGO_URI,
      env: { ADMIN_AUTH_SECRET: "test-secret-" + "x".repeat(40), ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
    });
  });

  after(() => {
    server?.stop();
    off?.stop();
  });

  test("requests that bypass the Vercel proxy are rejected", async () => {
    for (const proxySecret of [null, "", "wrong", PROXY_SECRET.slice(0, -1)]) {
      const res = await post(server.baseUrl, { proxySecret });
      assert.strictEqual(res.status, 403);
      assert.deepStrictEqual(res.body, { success: false, message: "Forbidden" });
    }
  });

  test("a missing or wrong bootstrap secret is rejected", async () => {
    for (const bootstrapSecret of [null, "", "wrong", BOOTSTRAP_SECRET.slice(0, -1), BOOTSTRAP_SECRET + "x"]) {
      const res = await post(server.baseUrl, { bootstrapSecret });
      assert.strictEqual(res.status, 403);
      assert.deepStrictEqual(res.body, { success: false, message: "Forbidden" });
    }
  });

  test("only POST exists", async () => {
    assert.strictEqual((await post(server.baseUrl, { method: "GET" })).status, 404);
  });

  test("refuses any database other than \"technova\" and creates nothing", async () => {
    const res = await post(server.baseUrl);
    assert.strictEqual(res.status, 409);
    assert.deepStrictEqual(res.body, { success: false, message: "Bootstrap is not available" });
    assert.strictEqual(await Admin.countDocuments(), 0);
    assert.strictEqual(await lockDocs().countDocuments(), 0, "no lock written in a non-technova database");
  });

  test("per-visitor rate limit", async () => {
    const ip = newIp();
    for (let i = 0; i < 5; i++) {
      assert.notStrictEqual((await post(server.baseUrl, { viaVercel: ip })).status, 429);
    }
    assert.strictEqual((await post(server.baseUrl, { viaVercel: ip })).status, 429);
  });

  test("the route does not exist without ADMIN_PROXY_SECRET", async () => {
    const res = await post(off.baseUrl, { proxySecret: null });
    assert.strictEqual(res.status, 404);
  });

  test("nothing secret is logged", () => {
    for (const output of [server.output(), off.output()]) {
      assert.ok(!output.includes(BOOTSTRAP_SECRET));
      assert.ok(!output.includes(PROXY_SECRET));
      assert.ok(!output.includes(PASSWORD));
      assert.ok(!output.includes(EMAIL));
    }
  });
});

describe("handlers pointed at the _test database as if it were production", { skip }, () => {
  let listener;
  let baseA;
  let baseB;
  // Two independent handler instances: stand-ins for two app processes
  let handlerA;
  let handlerB;

  const newHandler = (expectedDatabase = mongoose.connection.db.databaseName) =>
    createBootstrapHandler({ secret: BOOTSTRAP_SECRET, expectedDatabase });

  const lock = () => lockDocs().findOne({ _id: LOCK_ID });

  // Makes the next Admin.create run `during` and then fail
  const failNextCreate = (during = async () => {}) => {
    const original = Admin.create;
    Admin.create = async function () {
      Admin.create = original;
      await during();
      throw new Error("simulated failure for owner@example.com");
    };
  };

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post("/a/api/admin/bootstrap", (req, res) => handlerA(req, res));
    app.post("/b/api/admin/bootstrap", (req, res) => handlerB(req, res));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ success: false, message: "Invalid request" }));
    await new Promise((resolve) => {
      listener = app.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${listener.address().port}`;
    baseA = `${base}/a`;
    baseB = `${base}/b`;
  });

  // Empty database and fresh handlers per test, like a fresh deploy
  beforeEach(async () => {
    await Admin.deleteMany({});
    await lockDocs().deleteMany({});
    handlerA = newHandler();
    handlerB = newHandler();
  });

  after(() => listener?.close());

  test("creates the first admin with a bcrypt (12 rounds) hash and keeps the lock as completed", async () => {
    const res = await post(baseA, { body: { email: "  Owner@Example.com ", password: PASSWORD } });
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(res.body, { success: true, message: "Admin created" });

    const admins = await Admin.find().select("+passwordHash").lean();
    assert.strictEqual(admins.length, 1);
    assert.strictEqual(admins[0].email, EMAIL);
    assert.strictEqual(admins[0].active, true);
    assert.match(admins[0].passwordHash, /^\$2[aby]\$12\$/);
    assert.ok(!JSON.stringify(admins[0]).includes(PASSWORD));

    const held = await lock();
    assert.strictEqual(held.state, "completed");
    assert.ok(held.completedAt instanceof Date);
  });

  test("concurrent requests across two processes create exactly one admin", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        post(i % 2 ? baseB : baseA, { body: { email: `owner${i}@example.com`, password: PASSWORD } })
      )
    );
    assert.strictEqual(results.filter((r) => r.status === 201).length, 1);
    assert.ok(results.every((r) => r.status === 201 || r.status === 409));
    assert.strictEqual(await Admin.countDocuments(), 1);
    assert.strictEqual(await lockDocs().countDocuments(), 1);
  });

  test("after success, every process (including restarted ones) refuses and the admin is untouched", async () => {
    assert.strictEqual((await post(baseA)).status, 201);
    const before = await Admin.find().select("+passwordHash").lean();

    handlerA = newHandler(); // "restart" process A
    for (const base of [baseA, baseB]) {
      for (const body of [{ email: EMAIL, password: "another password!!" }, { email: "x@example.com", password: PASSWORD }]) {
        const res = await post(base, { body });
        assert.strictEqual(res.status, 409);
        assert.deepStrictEqual(res.body, { success: false, message: "Bootstrap is not available" });
      }
    }
    assert.deepStrictEqual(await Admin.find().select("+passwordHash").lean(), before);
  });

  test("a lock held by another process means 409, nothing created, lock untouched", async () => {
    await lockDocs().insertOne({ _id: LOCK_ID, token: "other-process", state: "acquired", acquiredAt: new Date() });

    for (const base of [baseA, baseB]) {
      assert.strictEqual((await post(base)).status, 409);
    }
    assert.strictEqual(await Admin.countDocuments(), 0);
    assert.strictEqual((await lock()).token, "other-process");
  });

  test("the lock survives even if the admin is later removed (stays unusable)", async () => {
    assert.strictEqual((await post(baseA)).status, 201);
    await Admin.deleteMany({});

    handlerA = newHandler();
    assert.strictEqual((await post(baseA)).status, 409);
    assert.strictEqual(await Admin.countDocuments(), 0);
  });

  test("refuses when an admin already exists, and keeps the lock", async () => {
    await upsertAdmin("existing@example.com", PASSWORD);
    const before = await Admin.find().select("+passwordHash").lean();

    assert.strictEqual((await post(baseA)).status, 409);
    assert.strictEqual((await post(baseB, { body: { email: "existing@example.com", password: "new password here" } })).status, 409);
    assert.deepStrictEqual(await Admin.find().select("+passwordHash").lean(), before);
    assert.strictEqual((await lock()).state, "acquired");
  });

  test("if creating the admin fails, the lock is released and a retry works", async () => {
    failNextCreate(async () => {
      assert.strictEqual((await lock()).state, "acquired"); // held while creating
    });

    const failed = await post(baseA);
    assert.strictEqual(failed.status, 500);
    assert.deepStrictEqual(failed.body, { success: false, message: "Something went wrong" });
    assert.strictEqual(await lock(), null);
    assert.strictEqual(await Admin.countDocuments(), 0);

    assert.strictEqual((await post(baseB)).status, 201);
    assert.strictEqual(await Admin.countDocuments(), 1);
  });

  test("a failing request never releases a lock it does not own", async () => {
    // While A is creating, the lock document ends up owned by someone else
    failNextCreate(async () => {
      await lockDocs().updateOne({ _id: LOCK_ID }, { $set: { token: "someone-else" } });
    });

    assert.strictEqual((await post(baseA)).status, 500);
    const held = await lock();
    assert.ok(held, "lock must not be deleted");
    assert.strictEqual(held.token, "someone-else");
    assert.strictEqual((await post(baseB)).status, 409);
  });

  test("a completed lock is never released, even by its owner's failure path", async () => {
    await lockDocs().insertOne({ _id: LOCK_ID, token: "t", state: "completed", completedAt: new Date() });
    assert.strictEqual((await post(baseA)).status, 409);
    assert.strictEqual((await lock()).state, "completed");
  });

  test("checks the secret before anything else", async () => {
    const res = await post(baseA, { bootstrapSecret: "wrong", body: { email: 1 } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(await lockDocs().countDocuments(), 0);
  });

  test("strict input validation (no lock taken)", async () => {
    const invalid = [
      {},
      { email: EMAIL },
      { password: PASSWORD },
      { email: "not-an-email", password: PASSWORD },
      { email: "a@b", password: PASSWORD },
      { email: `${"a".repeat(250)}@example.com`, password: PASSWORD },
      { email: ["owner@example.com"], password: PASSWORD },
      { email: { $gt: "" }, password: PASSWORD },
      { email: EMAIL, password: "short" },
      { email: EMAIL, password: "x".repeat(73) },
      { email: EMAIL, password: "é".repeat(37) }, // 74 bytes
      { email: EMAIL, password: 123456789012345 },
      { email: EMAIL, password: PASSWORD, role: "superadmin" },
      { email: EMAIL, password: PASSWORD, active: false },
    ];
    for (const body of invalid) {
      const res = await post(baseA, { body });
      assert.strictEqual(res.status, 400, JSON.stringify(body));
      assert.deepStrictEqual(res.body, {
        success: false,
        message: "A valid email and a password of 12 to 72 bytes are required",
      });
    }
    for (const raw of ["[]", "null", '"text"']) {
      assert.strictEqual((await post(baseA, { raw })).status, 400, raw);
    }
    assert.strictEqual(await Admin.countDocuments(), 0);
    assert.strictEqual(await lockDocs().countDocuments(), 0);
  });

  test("refuses when connected to a different database, without taking the lock", async () => {
    handlerA = newHandler("technova");
    assert.strictEqual((await post(baseA)).status, 409);
    assert.strictEqual(await Admin.countDocuments(), 0);
    assert.strictEqual(await lockDocs().countDocuments(), 0);
  });
});
