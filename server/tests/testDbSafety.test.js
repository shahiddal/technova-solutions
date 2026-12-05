// Proves the database guards:
// - in every test file, a TEST_MONGO_URI that doesn't name a "_test" database is refused
//   BEFORE any connection, and no cleanup/seed runs;
// - the test server always uses the given test URI: dotenv override variables can't make
//   it load the server/.env database instead.
// Needs no database: the real test files are run in a child process with a tripwire
// that records (and blocks) any connect, write or delete.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { databaseNameFromUri, assertTestDatabaseUri } = require("./helpers/testDb");
const { startServer, buildServerEnv } = require("./helpers/server");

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
// Every connection path ends in Connection#openUri (e.g. mongoose.connection.openUri(...))
mongoose.Connection.prototype.openUri = async function () { mark("openUri"); throw new Error("tripwire: openUri blocked"); };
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

const runWithTripwire = (code) =>
  withTripwire((tripwire) =>
    spawnSync(process.execPath, ["--require", tripwire, "-e", code], {
      cwd: SERVER_DIR,
      encoding: "utf8",
      timeout: 30000,
    }).stdout
  );

test("control: the tripwire does catch a connect and a delete", () => {
  const output = runWithTripwire(
    `const m = require("mongoose"); const Service = require("./models/Service");
     m.connect("mongodb://127.0.0.1:9/technova_test").catch(() => {});
     try { Service.deleteMany({}); } catch {}`
  );
  assert.match(output, /TRIPWIRE:connect/);
  assert.match(output, /TRIPWIRE:deleteMany/);
});

test("control: the tripwire catches a connection attempted through Connection#openUri", () => {
  const output = runWithTripwire(
    `const m = require("mongoose");
     m.connection.openUri("mongodb://127.0.0.1:9/technova_test").catch(() => {});`
  );
  assert.match(output, /TRIPWIRE:openUri/);
});

// Every test file that connects to MongoDB
const DB_TEST_FILES = [
  "adminAuth.test.js",
  "adminEnquiries.test.js",
  "adminProxy.test.js",
  "adminServices.test.js",
  "content.test.js",
  "enquiry.test.js",
];

test("every test file that connects to MongoDB is covered here", () => {
  const connecting = fs
    .readdirSync(__dirname)
    .filter((name) => name.endsWith(".test.js") && /mongoose\.connect\(/.test(fs.readFileSync(path.join(__dirname, name), "utf8")))
    .sort();
  assert.deepStrictEqual(connecting, [...DB_TEST_FILES].sort());
});

for (const file of DB_TEST_FILES) {
  for (const uri of [
    "mongodb+srv://user:pw-do-not-print@cluster0.example.invalid/technova?retryWrites=true",
    "mongodb://127.0.0.1:9/technova-dev",
    "mongodb://127.0.0.1:9/",
  ]) {
    test(`${file}: TEST_MONGO_URI for "${databaseNameFromUri(uri) || "(none)"}" never connects or cleans up`, () => {
      // A standalone child run (not reporting into this one), with only the bad URI
      const env = { ...process.env, TEST_MONGO_URI: uri };
      delete env.NODE_TEST_CONTEXT;

      const child = withTripwire((tripwire) =>
        spawnSync(
          process.execPath,
          ["--require", tripwire, "--test", "--test-concurrency=1", path.join(__dirname, file)],
          { cwd: SERVER_DIR, env, encoding: "utf8", timeout: 60000 }
        )
      );
      const output = `${child.stdout}\n${child.stderr}`;

      assert.ok(!output.includes("TRIPWIRE:"), `database touched:\n${output.split("\n").filter((l) => l.includes("TRIPWIRE:")).join("\n")}`);
      assert.match(output, /refusing to run against database/);
      assert.notStrictEqual(child.status, 0, "the run must fail, not pass silently");
      assert.ok(!output.includes("pw-do-not-print"), "the URI's password must not be printed");
    });
  }
}

// ---- Test server environment: dotenv must never replace the test MONGO_URI ----------

const TEST_URI = "mongodb://127.0.0.1:9/technova_test";
const DOTENV_FILE_URI = "mongodb://127.0.0.1:9/technova-dev";

// Runs the same dotenv call server.js makes, in a directory whose .env names the dev database
const mongoUriSeenByServer = (env) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "technova-dotenv-"));
  try {
    fs.writeFileSync(path.join(dir, ".env"), `MONGO_URI=${DOTENV_FILE_URI}\n`);
    const dotenvPath = require.resolve("dotenv", { paths: [SERVER_DIR] });
    const child = spawnSync(
      process.execPath,
      ["-e", `require(${JSON.stringify(dotenvPath)}).config({ quiet: true }); process.stdout.write(process.env.MONGO_URI || "")`],
      { cwd: dir, env, encoding: "utf8", timeout: 30000 }
    );
    return child.stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

// Sets variables on process.env just for fn, then restores them
const withProcessEnv = (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const OVERRIDE_CASES = [
  { DOTENV_OVERRIDE: "true" },
  { DOTENV_CONFIG_OVERRIDE: "true" },
  { DOTENV_CONFIG_OVERRIDE: "1" },
  { DOTENV_OVERRIDE: "true", DOTENV_CONFIG_OVERRIDE: "true" },
];

test("control: with a dotenv override variable set, dotenv really would replace MONGO_URI", () => {
  for (const vars of OVERRIDE_CASES) {
    const env = { ...process.env, ...vars, MONGO_URI: TEST_URI };
    assert.strictEqual(mongoUriSeenByServer(env), DOTENV_FILE_URI, JSON.stringify(vars));
  }
});

test("test server env: dotenv overrides are forced off, whatever the shell or caller sets", () => {
  for (const vars of OVERRIDE_CASES) {
    // From the developer's shell
    const fromShell = withProcessEnv(vars, () => buildServerEnv({ mongoUri: TEST_URI, port: 5555 }));
    // And from a caller's env option
    const fromCaller = buildServerEnv({ mongoUri: TEST_URI, env: vars, port: 5555 });

    for (const env of [fromShell, fromCaller]) {
      assert.strictEqual(env.DOTENV_OVERRIDE, "false", JSON.stringify(vars));
      assert.strictEqual(env.DOTENV_CONFIG_OVERRIDE, "false", JSON.stringify(vars));
      assert.strictEqual(env.MONGO_URI, TEST_URI);
      // The real dotenv call keeps the test database
      assert.strictEqual(mongoUriSeenByServer(env), TEST_URI, JSON.stringify(vars));
    }
  }
});

test("test server refuses a non-_test database before starting anything", async () => {
  for (const uri of ["mongodb://127.0.0.1:9/technova", "mongodb://127.0.0.1:9/technova-dev", "mongodb://127.0.0.1:9/"]) {
    assert.throws(() => buildServerEnv({ mongoUri: uri, port: 5555 }), /refusing to run against database/, uri);
    await assert.rejects(startServer({ mongoUri: uri }), /refusing to run against database/, uri);
  }
});
