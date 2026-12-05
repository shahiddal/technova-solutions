// Proves the database guard in the test files: a TEST_MONGO_URI that doesn't name a
// "_test" database is refused BEFORE any connection, and no cleanup/seed runs.
// Needs no database: the real test files are run in a child process with a tripwire
// that records (and blocks) any connect, write or delete.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { databaseNameFromUri, assertTestDatabaseUri } = require("./helpers/testDb");

const SERVER_DIR = path.join(__dirname, "..");

test("database name is read from the URI text", () => {
  for (const [uri, name] of [
    ["mongodb://127.0.0.1:27017/technova_test", "technova_test"],
    ["mongodb://user:p%40ss@host:27017/technova_test?authSource=admin", "technova_test"],
    ["mongodb+srv://user:pass@cluster0.abc.mongodb.net/technova?retryWrites=true&w=majority", "technova"],
    ["mongodb://h1:27017,h2:27017,h3:27017/technova-dev?replicaSet=rs0", "technova-dev"],
    ["mongodb://127.0.0.1:27017/", ""],
    ["mongodb://127.0.0.1:27017", ""],
    ["mongodb://127.0.0.1:27017/?retryWrites=true", ""],
    ["postgres://host/technova_test", ""],
    ["", ""],
    [undefined, ""],
  ]) {
    assert.strictEqual(databaseNameFromUri(uri), name, String(uri));
  }
});

test("only database names ending in _test are accepted", () => {
  assert.strictEqual(assertTestDatabaseUri("mongodb://127.0.0.1:27017/technova_test"), "technova_test");
  assert.strictEqual(assertTestDatabaseUri("mongodb+srv://u:p@c.example.net/my-app_test?x=1"), "my-app_test");

  for (const uri of [
    "mongodb+srv://user:pass@cluster0.abc.mongodb.net/technova?retryWrites=true",
    "mongodb://127.0.0.1:27017/technova",
    "mongodb://127.0.0.1:27017/technova-dev",
    "mongodb://127.0.0.1:27017/technova_test_backup",
    "mongodb://127.0.0.1:27017/test",
    "mongodb://127.0.0.1:27017/_test",
    "mongodb://127.0.0.1:27017/technova_TEST",
    "mongodb://127.0.0.1:27017/",
    "mongodb://127.0.0.1:27017/technova%2F_test",
    "not a uri",
  ]) {
    assert.throws(() => assertTestDatabaseUri(uri), /refusing to run against database/, uri);
  }
});

// Loaded with --require in the child: records and blocks every connect, write and delete
const TRIPWIRE = `
const mongoose = require(${JSON.stringify(require.resolve("mongoose", { paths: [SERVER_DIR] }))});
const mark = (what) => process.stdout.write("TRIPWIRE:" + what + "\\n");
mongoose.connect = async () => { mark("connect"); throw new Error("tripwire: connect blocked"); };
mongoose.createConnection = () => { mark("createConnection"); throw new Error("tripwire: connect blocked"); };
// (Model.init is left alone: Mongoose calls it itself when a model is compiled, and it only buffers)
for (const name of ["deleteMany", "deleteOne", "findOneAndDelete", "findByIdAndDelete", "insertMany", "create",
  "updateOne", "updateMany", "findOneAndUpdate", "findByIdAndUpdate", "bulkWrite"]) {
  mongoose.Model[name] = function () { mark(name); throw new Error("tripwire: " + name + " blocked"); };
}
`;

const withTripwire = (run) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "technova-tripwire-"));
  const tripwire = path.join(dir, "tripwire.js");
  fs.writeFileSync(tripwire, TRIPWIRE);
  try {
    return run(tripwire);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("control: the tripwire does catch a connect and a delete", () => {
  const output = withTripwire((tripwire) =>
    spawnSync(
      process.execPath,
      [
        "--require", tripwire, "-e",
        `const m = require("mongoose"); const Service = require("./models/Service");
         m.connect("mongodb://127.0.0.1:9/technova_test").catch(() => {});
         try { Service.deleteMany({}); } catch {}`,
      ],
      { cwd: SERVER_DIR, encoding: "utf8", timeout: 30000 }
    ).stdout
  );
  assert.match(output, /TRIPWIRE:connect/);
  assert.match(output, /TRIPWIRE:deleteMany/);
});

for (const file of ["adminServices.test.js", "adminEnquiries.test.js"]) {
  for (const uri of [
    "mongodb+srv://user:pw-do-not-print@cluster0.example.invalid/technova?retryWrites=true",
    "mongodb://127.0.0.1:9/technova-dev",
    "mongodb://127.0.0.1:9/",
  ]) {
    test(`${file}: TEST_MONGO_URI for "${databaseNameFromUri(uri) || "(none)"}" never connects or cleans up`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "technova-tripwire-"));
      const tripwire = path.join(dir, "tripwire.js");
      fs.writeFileSync(tripwire, TRIPWIRE);

      // A standalone child run (not reporting into this one), with only the bad URI
      const env = { ...process.env, TEST_MONGO_URI: uri };
      delete env.NODE_TEST_CONTEXT;

      try {
        const child = spawnSync(
          process.execPath,
          ["--require", tripwire, "--test", "--test-concurrency=1", path.join(__dirname, file)],
          { cwd: SERVER_DIR, env, encoding: "utf8", timeout: 60000 }
        );
        const output = `${child.stdout}\n${child.stderr}`;

        assert.ok(!output.includes("TRIPWIRE:"), `database touched:\n${output.split("\n").filter((l) => l.includes("TRIPWIRE:")).join("\n")}`);
        assert.match(output, /refusing to run against database/);
        assert.notStrictEqual(child.status, 0, "the run must fail, not pass silently");
        assert.ok(!output.includes("pw-do-not-print"), "the URI's password must not be printed");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
