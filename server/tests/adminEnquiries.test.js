// Admin enquiry management API, against a real server and a throwaway "_test" database.
//   TEST_MONGO_URI=mongodb://127.0.0.1:27017/technova_test npm test
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");

const { startServer } = require("./helpers/server");
const { assertTestDatabaseUri } = require("./helpers/testDb");
const { upsertAdmin } = require("../scripts/createAdmin");
const { escapeRegex } = require("../controllers/adminEnquiryController");
const Admin = require("../models/Admin");
const Enquiry = require("../models/Enquiry");

const { TEST_MONGO_URI } = process.env;
const skip = !TEST_MONGO_URI && "set TEST_MONGO_URI to run the admin enquiry tests";

const AUTH_SECRET = "test-secret-" + "x".repeat(40);
const PROXY_SECRET = "proxy-secret-" + "p".repeat(40);
const EMAIL = "admin@example.com";
const PASSWORD = "correct horse battery staple";
const VERCEL_EGRESS = "76.76.21.1";

let server;
let cookie;
let nextIp = 1;
// True only once the connected database is verified to be a "_test" one; nothing is
// deleted or seeded unless it is (a failed before() hook can't reach real data)
let cleanupAllowed = false;

// Like the Vercel rewrite: proxy secret header + the visitor IP it reports.
// proxy: false leaves the proxy secret out; cookie: null sends no session.
const request = async (method, route, { body, raw, proxy = true, session = true } = {}) => {
  const headers = {
    "X-Forwarded-For": `198.51.100.${nextIp++ % 250}, ${VERCEL_EGRESS}`,
    ...(proxy && { "X-Technova-Proxy-Secret": PROXY_SECRET }),
    ...(session && cookie && { Cookie: cookie }),
    ...((body !== undefined || raw !== undefined) && { "Content-Type": "application/json" }),
  };
  const response = await fetch(server.baseUrl + route, {
    method,
    headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
};

const list = (qs = "") => request("GET", `/api/admin/enquiries${qs}`);

// Oldest first; createdAt is fixed so ordering is deterministic
const LONG_MESSAGE = "Long enquiry ".repeat(40).trim(); // 519 characters
const SEED = [
  { name: "Alice Johnson", email: "alice@acme.test", company: "Acme Corp", message: "Need a website redesign for our online store", status: "new" },
  { name: "Bob Smith", email: "bob@globex.test", company: "Globex", message: "Mobile app for deliveries, please call me", status: "contacted" },
  { name: "Carol White", email: "carol@initech.test", message: "Is the price 100$ (approx.) for SEO? Thanks", status: "in-progress" },
  { name: "Dan Brown", email: "dan@acme.test", company: "Acme Labs", message: "Question about cloud migration timelines", status: "closed" },
  { name: "Eve Black", email: "eve@example.test", message: "Our logs match a.*b sometimes, can you help?", status: "new" },
  { name: "Frank Green", email: "frank@umbrella.test", company: "Umbrella", message: LONG_MESSAGE, status: "new" },
];
let ids; // SEED order

const seed = async () => {
  await Enquiry.deleteMany({});
  const base = Date.UTC(2026, 0, 1);
  const docs = SEED.map((doc, i) => ({
    _id: new mongoose.Types.ObjectId(),
    phone: "+91 98765 43210",
    service: "other",
    ...doc,
    createdAt: new Date(base + i * 60_000),
    updatedAt: new Date(base + i * 60_000),
  }));
  // Raw insert keeps the fixed timestamps
  await Enquiry.collection.insertMany(docs);
  ids = docs.map((doc) => String(doc._id));
};

const namesOf = (res) => res.body.data.map((item) => item.name);
const missingId = () => String(new mongoose.Types.ObjectId());

before(async () => {
  if (skip) return;

  // Checked from the URI text before connecting; throws for anything not ending in "_test"
  const databaseName = assertTestDatabaseUri(TEST_MONGO_URI);
  await mongoose.connect(TEST_MONGO_URI);
  assert.strictEqual(mongoose.connection.db.databaseName, databaseName, "connected to an unexpected database");
  cleanupAllowed = true;

  await Admin.deleteMany({});
  await upsertAdmin(EMAIL, PASSWORD);

  server = await startServer({
    mongoUri: TEST_MONGO_URI,
    env: { ADMIN_AUTH_SECRET: AUTH_SECRET, ADMIN_PROXY_SECRET: PROXY_SECRET },
  });

  const login = await request("POST", "/api/admin/login", { body: { email: EMAIL, password: PASSWORD } });
  assert.strictEqual(login.status, 200);
  cookie = login.headers.get("set-cookie").split(";")[0];
});

beforeEach(async () => {
  if (cleanupAllowed) await seed();
});

after(async () => {
  server?.stop();
  if (cleanupAllowed) await Enquiry.deleteMany({});
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

// ---- Protection ---------------------------------------------------------------

const ROUTES = () => [
  ["GET", "/api/admin/enquiries"],
  ["GET", `/api/admin/enquiries/${ids[0]}`],
  ["PATCH", `/api/admin/enquiries/${ids[0]}`, { status: "closed" }],
  ["DELETE", `/api/admin/enquiries/${ids[0]}`],
];

test("every enquiry endpoint needs a session (401) and changes nothing without one", { skip }, async () => {
  for (const [method, route, body] of ROUTES()) {
    const res = await request(method, route, { body, session: false });
    assert.strictEqual(res.status, 401, `${method} ${route}`);
    assert.deepStrictEqual(res.body, { success: false, message: "Authentication required" });
  }
  const first = await Enquiry.findById(ids[0]).lean();
  assert.strictEqual(first.status, "new");
});

test("every enquiry endpoint rejects requests that bypass the proxy (403), even with a valid session", { skip }, async () => {
  for (const [method, route, body] of ROUTES()) {
    const res = await request(method, route, { body, proxy: false });
    assert.strictEqual(res.status, 403, `${method} ${route}`);
    assert.deepStrictEqual(res.body, { success: false, message: "Forbidden" });
  }
  assert.strictEqual(await Enquiry.countDocuments(), SEED.length);
});

test("a tampered session cookie gets 401", { skip }, async () => {
  const saved = cookie;
  cookie = saved.slice(0, -2) + (saved.endsWith("a") ? "bb" : "aa");
  try {
    assert.strictEqual((await list()).status, 401);
  } finally {
    cookie = saved;
  }
});

test("responses are never cached", { skip }, async () => {
  assert.strictEqual((await list()).headers.get("cache-control"), "no-store");
  assert.strictEqual((await request("GET", `/api/admin/enquiries/${ids[0]}`)).headers.get("cache-control"), "no-store");
});

// ---- List --------------------------------------------------------------------

test("list: newest first, default page size, pagination metadata and status counts", { skip }, async () => {
  const res = await list();

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.deepStrictEqual(namesOf(res), [...SEED].reverse().map((doc) => doc.name));
  assert.deepStrictEqual(res.body.pagination, { page: 1, limit: 20, total: 6, totalPages: 1 });
  assert.deepStrictEqual(res.body.statusCounts, { all: 6, new: 3, contacted: 1, "in-progress": 1, closed: 1 });
});

test("list items carry a 200-character message preview, not the full message", { skip }, async () => {
  const frank = (await list()).body.data[0];

  assert.strictEqual(frank.name, "Frank Green");
  assert.strictEqual(frank.messagePreview, LONG_MESSAGE.slice(0, 200));
  assert.strictEqual(frank.message, undefined);
  // Seeds have no project slug, so it is simply absent
  assert.deepStrictEqual(
    Object.keys(frank).sort(),
    ["_id", "company", "createdAt", "email", "messagePreview", "name", "phone", "service", "status", "updatedAt"]
  );
});

test("list: pagination pages through every enquiry exactly once", { skip }, async () => {
  const page1 = await list("?limit=4&page=1");
  const page2 = await list("?limit=4&page=2");
  const page3 = await list("?limit=4&page=3");

  assert.deepStrictEqual(page1.body.pagination, { page: 1, limit: 4, total: 6, totalPages: 2 });
  assert.deepStrictEqual(page2.body.pagination, { page: 2, limit: 4, total: 6, totalPages: 2 });
  assert.deepStrictEqual([...namesOf(page1), ...namesOf(page2)], [...SEED].reverse().map((doc) => doc.name));
  assert.deepStrictEqual(page3.body.data, []);
  assert.strictEqual((await list("?limit=50")).status, 200);
});

test("list: status filter (counts still cover every status)", { skip }, async () => {
  const res = await list("?status=new");

  assert.deepStrictEqual(namesOf(res), ["Frank Green", "Eve Black", "Alice Johnson"]);
  assert.strictEqual(res.body.pagination.total, 3);
  assert.deepStrictEqual(res.body.statusCounts, { all: 6, new: 3, contacted: 1, "in-progress": 1, closed: 1 });

  for (const [status, name] of [["contacted", "Bob Smith"], ["in-progress", "Carol White"], ["closed", "Dan Brown"]]) {
    assert.deepStrictEqual(namesOf(await list(`?status=${status}`)), [name]);
  }
});

test("list: search over name, email, company and message, case-insensitive", { skip }, async () => {
  assert.deepStrictEqual(namesOf(await list("?q=alice")), ["Alice Johnson"]); // name
  assert.deepStrictEqual(namesOf(await list("?q=GLOBEX.TEST")), ["Bob Smith"]); // email
  assert.deepStrictEqual(namesOf(await list("?q=acme")), ["Dan Brown", "Alice Johnson"]); // company + email
  assert.deepStrictEqual(namesOf(await list("?q=cloud%20migration")), ["Dan Brown"]); // message
  assert.deepStrictEqual(namesOf(await list("?q=%20%20umbrella%20")), ["Frank Green"]); // trimmed
  assert.deepStrictEqual(namesOf(await list("?q=")), namesOf(await list())); // empty = no search
  assert.deepStrictEqual((await list("?q=nobody-matches-this")).body.data, []);
});

test("list: search combined with status; counts follow the search", { skip }, async () => {
  const res = await list("?q=acme&status=closed");

  assert.deepStrictEqual(namesOf(res), ["Dan Brown"]);
  assert.strictEqual(res.body.pagination.total, 1);
  assert.deepStrictEqual(res.body.statusCounts, { all: 2, new: 1, contacted: 0, "in-progress": 0, closed: 1 });
});

test("list: regex special characters are matched literally", { skip }, async () => {
  const q = (text) => list(`?q=${encodeURIComponent(text)}`);

  assert.deepStrictEqual(namesOf(await q(".*")), ["Eve Black"]); // literal ".*", not "match everything"
  assert.deepStrictEqual(namesOf(await q("a.*b")), ["Eve Black"]);
  assert.deepStrictEqual(namesOf(await q("100$ (approx.)")), ["Carol White"]);
  assert.deepStrictEqual(namesOf(await q("SEO?")), ["Carol White"]);
  // Only Carol's message really contains these characters
  for (const text of ["(", ")", "$", "$ ("]) {
    assert.deepStrictEqual(namesOf(await q(text)), ["Carol White"], text);
  }

  // Would be invalid or catastrophic as regexes; as literal text they match nothing
  assert.deepStrictEqual(namesOf(await q("*")), ["Eve Black"]);
  assert.deepStrictEqual(namesOf(await q("?")), ["Eve Black", "Carol White"]);

  for (const text of ["[", "\\", "^", "|", "+", "{2}", "(a+)+$", "(?=x)", "[^]", "\\d+", "(.*)*"]) {
    const res = await q(text);
    assert.strictEqual(res.status, 200, text);
    assert.deepStrictEqual(res.body.data, [], text);
  }
});

test("list: NUL and other control characters in the search get 400, not 500", { skip }, async () => {
  for (const q of ["a%00b", "%00", "a%01", "a%0Ab", "a%0Db", "%09tab", "a%1Fb", "%20%00%20"]) {
    const res = await list(`?q=${q}`);
    assert.strictEqual(res.status, 400, q);
    assert.deepStrictEqual(res.body, { success: false, message: "Search contains invalid characters" }, q);
  }
  // Ordinary spaces and punctuation are still fine
  assert.strictEqual((await list("?q=%20alice%20")).status, 200);
});

test("escapeRegex escapes every RegExp metacharacter", () => {
  const specials = ".*+?^${}()|[]\\";
  assert.ok(new RegExp(`^${escapeRegex(specials)}$`).test(specials));
  assert.ok(!new RegExp(escapeRegex(".*")).test("anything"));
});

test("list: invalid query parameters get 400 and no data", { skip }, async () => {
  const invalid = [
    "?page=0",
    "?page=-1",
    "?page=1.5",
    "?page=abc",
    "?page=",
    "?page=10001",
    "?page=01",
    "?limit=0",
    "?limit=51",
    "?limit=-5",
    "?limit=2e1",
    "?limit=",
    "?status=unknown",
    "?status=NEW",
    "?status=",
    "?status=new&status=closed", // repeated -> array
    `?q=${"a".repeat(101)}`,
    "?q=a&q=b",
    "?q[$ne]=x", // operator injection attempt -> unknown parameter
    "?status[$ne]=closed",
    "?sort=name",
    "?page=1&extra=1",
  ];
  for (const qs of invalid) {
    const res = await list(qs);
    assert.strictEqual(res.status, 400, qs);
    assert.strictEqual(res.body.success, false, qs);
    assert.strictEqual(res.body.data, undefined, qs);
  }
  assert.strictEqual((await list(`?q=${"a".repeat(100)}`)).status, 200);
});

// ---- Detail ------------------------------------------------------------------

test("detail returns the full enquiry", { skip }, async () => {
  const res = await request("GET", `/api/admin/enquiries/${ids[5]}`);

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.data._id, ids[5]);
  assert.strictEqual(res.body.data.name, "Frank Green");
  assert.strictEqual(res.body.data.message, LONG_MESSAGE);
  assert.strictEqual(res.body.data.status, "new");
});

test("detail, update and delete: malformed id 400, unknown id 404", { skip }, async () => {
  const malformed = ["123", "not-an-id", "zzzzzzzzzzzzzzzzzzzzzzzz", `${ids[0]}0`, "aaaaaaaaaaaa"];

  for (const id of malformed) {
    for (const [method, body] of [["GET"], ["PATCH", { status: "closed" }], ["DELETE"]]) {
      const res = await request(method, `/api/admin/enquiries/${id}`, { body });
      assert.strictEqual(res.status, 400, `${method} ${id}`);
      assert.deepStrictEqual(res.body, { success: false, message: "Invalid enquiry id" });
    }
  }

  for (const [method, body] of [["GET"], ["PATCH", { status: "closed" }], ["DELETE"]]) {
    const res = await request(method, `/api/admin/enquiries/${missingId()}`, { body });
    assert.strictEqual(res.status, 404, method);
    assert.deepStrictEqual(res.body, { success: false, message: "Enquiry not found" });
  }
  assert.strictEqual(await Enquiry.countDocuments(), SEED.length);
});

// ---- Status update -------------------------------------------------------------

test("status can be set to every allowed value and is saved", { skip }, async () => {
  for (const status of ["contacted", "in-progress", "closed", "new"]) {
    const res = await request("PATCH", `/api/admin/enquiries/${ids[0]}`, { body: { status } });

    assert.strictEqual(res.status, 200, status);
    assert.strictEqual(res.body.data.status, status);
    assert.strictEqual(res.body.data._id, ids[0]);
    assert.strictEqual((await Enquiry.findById(ids[0]).lean()).status, status);
  }
  const saved = await Enquiry.findById(ids[0]).lean();
  assert.ok(saved.updatedAt > saved.createdAt, "updatedAt moves forward");
});

test("invalid statuses are rejected and nothing changes", { skip }, async () => {
  for (const status of ["read", "replied", "NEW", "Closed", "", " new", null, 1, true, ["new"], { $ne: "new" }]) {
    const res = await request("PATCH", `/api/admin/enquiries/${ids[0]}`, { body: { status } });
    assert.strictEqual(res.status, 400, JSON.stringify(status));
    assert.deepStrictEqual(res.body, { success: false, message: "Invalid status" });
  }
  assert.strictEqual((await Enquiry.findById(ids[0]).lean()).status, "new");
});

test("mass assignment is rejected: only { status } is accepted", { skip }, async () => {
  const before = await Enquiry.findById(ids[0]).lean();
  const bodies = [
    {},
    { status: "closed", name: "Hacked" },
    { status: "closed", email: "evil@example.test" },
    { status: "closed", message: "changed" },
    { status: "closed", createdAt: "2000-01-01T00:00:00.000Z" },
    { status: "closed", _id: missingId() },
    { name: "Hacked" },
    { $set: { status: "closed" } },
    { "status.$": "closed" },
  ];
  for (const body of bodies) {
    const res = await request("PATCH", `/api/admin/enquiries/${ids[0]}`, { body });
    assert.strictEqual(res.status, 400, JSON.stringify(body));
    assert.deepStrictEqual(res.body, { success: false, message: "Only status can be updated" });
  }

  for (const raw of ["[]", '["closed"]', '"closed"', "null"]) {
    const res = await request("PATCH", `/api/admin/enquiries/${ids[0]}`, { raw });
    assert.strictEqual(res.status, 400, raw);
  }
  // No JSON body at all
  assert.strictEqual((await request("PATCH", `/api/admin/enquiries/${ids[0]}`)).status, 400);

  assert.deepStrictEqual(await Enquiry.findById(ids[0]).lean(), before);
});

// ---- Delete --------------------------------------------------------------------

test("delete removes the enquiry permanently and only that one", { skip }, async () => {
  const res = await request("DELETE", `/api/admin/enquiries/${ids[2]}`);

  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, { success: true, message: "Enquiry deleted" });
  assert.strictEqual(await Enquiry.findById(ids[2]), null);
  assert.strictEqual(await Enquiry.countDocuments(), SEED.length - 1);

  assert.strictEqual((await request("GET", `/api/admin/enquiries/${ids[2]}`)).status, 404);
  assert.strictEqual((await request("DELETE", `/api/admin/enquiries/${ids[2]}`)).status, 404);
  assert.ok(!namesOf(await list()).includes("Carol White"));
});

// ---- Dashboard -------------------------------------------------------------------

test("dashboard counts follow status updates and deletes", { skip }, async () => {
  const counts = async () => {
    const { data } = (await request("GET", "/api/admin/dashboard")).body;
    return { enquiries: data.enquiries, newEnquiries: data.newEnquiries };
  };

  assert.deepStrictEqual(await counts(), { enquiries: 6, newEnquiries: 3 });

  await request("PATCH", `/api/admin/enquiries/${ids[0]}`, { body: { status: "contacted" } });
  assert.deepStrictEqual(await counts(), { enquiries: 6, newEnquiries: 2 });

  await request("DELETE", `/api/admin/enquiries/${ids[4]}`); // a "new" one
  assert.deepStrictEqual(await counts(), { enquiries: 5, newEnquiries: 1 });

  await request("DELETE", `/api/admin/enquiries/${ids[3]}`); // a "closed" one
  assert.deepStrictEqual(await counts(), { enquiries: 4, newEnquiries: 1 });

  const res = await list();
  assert.deepStrictEqual(res.body.statusCounts, { all: 4, new: 1, contacted: 2, "in-progress": 1, closed: 0 });
});

test("the server log never contains enquiry contents or credentials", { skip }, () => {
  const output = server.output();
  for (const secret of [PASSWORD, AUTH_SECRET, PROXY_SECRET, "alice@acme.test", "Need a website redesign"]) {
    assert.ok(!output.includes(secret), "log must not contain test data or secrets");
  }
});
