// Admin service management API, against a real server and a throwaway "_test" database.
//   TEST_MONGO_URI=mongodb://127.0.0.1:27017/technova_test npm test
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");

const { startServer } = require("./helpers/server");
const { assertTestDatabaseUri } = require("./helpers/testDb");
const { upsertAdmin } = require("../scripts/createAdmin");
const { seedContent, loadStaticContent } = require("../scripts/seedContent");
const { validateServiceBody } = require("../controllers/adminServiceController");
const Admin = require("../models/Admin");
const Service = require("../models/Service");

const { TEST_MONGO_URI } = process.env;
const skip = !TEST_MONGO_URI && "set TEST_MONGO_URI to run the admin service tests";

const AUTH_SECRET = "test-secret-" + "x".repeat(40);
const PROXY_SECRET = "proxy-secret-" + "p".repeat(40);
const EMAIL = "admin@example.com";
const PASSWORD = "correct horse battery staple";
const VERCEL_EGRESS = "76.76.21.1";
const FIELD_ERRORS = "Please correct the highlighted fields.";

let server;
let cookie;
let nextIp = 1;
// True only once the connected database is verified to be a "_test" one; nothing is
// deleted or seeded unless it is (a failed before() hook can't reach real data)
let cleanupAllowed = false;

// Like the Vercel rewrite: proxy secret header + the visitor IP it reports.
// proxy: false leaves the proxy secret out; session: false sends no cookie.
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
const publicGet = async (route) => {
  const response = await fetch(server.baseUrl + route);
  return { status: response.status, body: await response.json() };
};

const list = (qs = "") => request("GET", `/api/admin/services${qs}`);
const missingId = () => String(new mongoose.Types.ObjectId());
const slugsOf = (res) => res.body.data.map((item) => item.slug);

// order 0..4; published: 3, unpublished: 2
const FIXTURES = [
  { slug: "web-development", title: "Web Development", icon: "💻", summary: "Fast websites", published: true },
  { slug: "app-development", title: "App Development", icon: "📱", summary: "Mobile apps", published: true },
  { slug: "ui-ux-design", title: "UI/UX Design", icon: "🎨", summary: "Interfaces people enjoy", published: false },
  { slug: "cloud-solutions", title: "Cloud Solutions", icon: "☁️", summary: "AWS (cloud) setups at 100$+", published: true },
  { slug: "draft-service", title: "Draft Service", icon: "📝", summary: "Work in progress", published: false },
];
let ids;

const seedFixtures = async () => {
  await Service.deleteMany({});
  const base = Date.UTC(2026, 0, 1);
  const docs = FIXTURES.map((doc, order) => ({
    _id: new mongoose.Types.ObjectId(),
    shortDescription: `${doc.title} short`,
    description: `${doc.title} description`,
    features: ["Feature A"],
    technologies: ["React"],
    whyChoose: ["Reason"],
    process: [{ title: "Discovery", description: "We listen" }],
    benefits: ["Benefit"],
    ...doc,
    order,
    createdAt: new Date(base + order * 60_000),
    updatedAt: new Date(base + order * 60_000),
  }));
  await Service.collection.insertMany(docs);
  ids = Object.fromEntries(docs.map((doc) => [doc.slug, String(doc._id)]));
};

const validBody = (overrides = {}) => ({
  slug: "data-engineering",
  title: "  Data Engineering  ",
  icon: "📊",
  summary: "Pipelines and warehouses",
  shortDescription: "Reliable data platforms",
  description: "We design and run data pipelines.",
  features: [" ETL ", "Dashboards"],
  technologies: ["Python", "SQL"],
  whyChoose: ["Experienced team"],
  process: [{ title: "Assess", description: "Review current data" }, { title: "Build" }],
  benefits: ["Faster reporting"],
  order: 7,
  ...overrides,
});

before(async () => {
  if (skip) return;

  // Checked from the URI text before connecting; throws for anything not ending in "_test"
  const databaseName = assertTestDatabaseUri(TEST_MONGO_URI);
  await mongoose.connect(TEST_MONGO_URI);
  assert.strictEqual(mongoose.connection.db.databaseName, databaseName, "connected to an unexpected database");
  cleanupAllowed = true;

  await Service.init(); // the existing unique slug index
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
  if (cleanupAllowed) await seedFixtures();
});

after(async () => {
  server?.stop();
  if (cleanupAllowed) await Service.deleteMany({});
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

// ---- Protection -------------------------------------------------------------------

const ROUTES = () => [
  ["GET", "/api/admin/services"],
  ["POST", "/api/admin/services", validBody()],
  ["GET", `/api/admin/services/${ids["web-development"]}`],
  ["PATCH", `/api/admin/services/${ids["web-development"]}`, { title: "Changed" }],
  ["PATCH", `/api/admin/services/${ids["web-development"]}/publish`, { published: false }],
];

test("every service endpoint needs a session (401) and changes nothing without one", { skip }, async () => {
  for (const [method, route, body] of ROUTES()) {
    const res = await request(method, route, { body, session: false });
    assert.strictEqual(res.status, 401, `${method} ${route}`);
    assert.deepStrictEqual(res.body, { success: false, message: "Authentication required" });
  }
  const web = await Service.findById(ids["web-development"]).lean();
  assert.strictEqual(web.title, "Web Development");
  assert.strictEqual(web.published, true);
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
});

test("every service endpoint rejects requests that bypass the proxy (403), even with a valid session", { skip }, async () => {
  for (const [method, route, body] of ROUTES()) {
    const res = await request(method, route, { body, proxy: false });
    assert.strictEqual(res.status, 403, `${method} ${route}`);
    assert.deepStrictEqual(res.body, { success: false, message: "Forbidden" });
  }
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
});

test("responses are never cached", { skip }, async () => {
  assert.strictEqual((await list()).headers.get("cache-control"), "no-store");
  assert.strictEqual((await request("GET", `/api/admin/services/${ids["web-development"]}`)).headers.get("cache-control"), "no-store");
  assert.strictEqual((await request("POST", "/api/admin/services", { body: validBody() })).headers.get("cache-control"), "no-store");
});

test("there is no delete (or put) endpoint, and nothing is removed", { skip }, async () => {
  for (const method of ["DELETE", "PUT"]) {
    const res = await request(method, `/api/admin/services/${ids["draft-service"]}`, { body: method === "PUT" ? validBody() : undefined });
    assert.strictEqual(res.status, 404, method);
    assert.deepStrictEqual(res.body, { success: false, message: "API route not found" });
  }
  assert.ok(await Service.findById(ids["draft-service"]));
});

// ---- List ----------------------------------------------------------------------------

test("list: site order, pagination metadata, counts and card fields only", { skip }, async () => {
  const res = await list();

  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(slugsOf(res), FIXTURES.map((s) => s.slug));
  assert.deepStrictEqual(res.body.pagination, { page: 1, limit: 20, total: 5, totalPages: 1 });
  assert.deepStrictEqual(res.body.counts, { all: 5, published: 3, unpublished: 2 });
  assert.deepStrictEqual(
    Object.keys(res.body.data[0]).sort(),
    ["_id", "createdAt", "icon", "order", "published", "slug", "summary", "title", "updatedAt"]
  );
});

test("list: pagination pages through every service once", { skip }, async () => {
  const pages = [];
  for (const page of [1, 2, 3]) {
    const res = await list(`?limit=2&page=${page}`);
    assert.deepStrictEqual(res.body.pagination, { page, limit: 2, total: 5, totalPages: 3 });
    pages.push(...slugsOf(res));
  }
  assert.deepStrictEqual(pages, FIXTURES.map((s) => s.slug));
  assert.deepStrictEqual((await list("?limit=2&page=4")).body.data, []);
  assert.strictEqual((await list("?limit=50")).status, 200);
});

test("list: published filter (counts still cover both)", { skip }, async () => {
  const published = await list("?published=true");
  assert.deepStrictEqual(slugsOf(published), ["web-development", "app-development", "cloud-solutions"]);
  assert.strictEqual(published.body.pagination.total, 3);
  assert.deepStrictEqual(published.body.counts, { all: 5, published: 3, unpublished: 2 });

  assert.deepStrictEqual(slugsOf(await list("?published=false")), ["ui-ux-design", "draft-service"]);
});

test("list: search over title, slug and summary, case-insensitive, with the published filter", { skip }, async () => {
  assert.deepStrictEqual(slugsOf(await list("?q=DEVELOPMENT")), ["web-development", "app-development"]); // title
  assert.deepStrictEqual(slugsOf(await list("?q=ui-ux")), ["ui-ux-design"]); // slug
  assert.deepStrictEqual(slugsOf(await list("?q=mobile")), ["app-development"]); // summary
  assert.deepStrictEqual(slugsOf(await list("?q=%20%20draft%20")), ["draft-service"]); // trimmed
  assert.deepStrictEqual(slugsOf(await list("?q=development&published=false")), []);

  const res = await list("?q=design");
  assert.deepStrictEqual(res.body.counts, { all: 1, published: 0, unpublished: 1 });
  assert.deepStrictEqual((await list("?q=")).body.pagination.total, 5);
});

test("list: regex special characters are matched literally", { skip }, async () => {
  const q = (text) => list(`?q=${encodeURIComponent(text)}`);
  assert.deepStrictEqual(slugsOf(await q("(cloud)")), ["cloud-solutions"]);
  assert.deepStrictEqual(slugsOf(await q("100$+")), ["cloud-solutions"]);
  assert.deepStrictEqual(slugsOf(await q("/")), ["ui-ux-design"]); // "UI/UX"
  for (const text of [".*", "[", "(a+)+$", "\\d", "^", "|", "{2}"]) {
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
  assert.strictEqual((await list("?q=%20web%20")).status, 200);
});

test("list: invalid query parameters get 400 and no data", { skip }, async () => {
  for (const qs of [
    "?page=0", "?page=-1", "?page=1.5", "?page=abc", "?page=", "?page=01", "?page=1001",
    "?limit=0", "?limit=51", "?limit=2e1", "?limit=",
    "?published=yes", "?published=TRUE", "?published=1", "?published=", "?published=true&published=false",
    `?q=${"a".repeat(101)}`, "?q=a&q=b", "?q[$ne]=x", "?published[$ne]=true",
    "?status=new", "?sort=title",
  ]) {
    const res = await list(qs);
    assert.strictEqual(res.status, 400, qs);
    assert.strictEqual(res.body.success, false, qs);
    assert.strictEqual(res.body.data, undefined, qs);
  }
  assert.strictEqual((await list(`?q=${"a".repeat(100)}`)).status, 200);
});

// ---- Create ----------------------------------------------------------------------------

test("create: 201, trimmed values, always a draft, server-set timestamps", { skip }, async () => {
  const before = Date.now();
  const res = await request("POST", "/api/admin/services", { body: validBody() });

  assert.strictEqual(res.status, 201);
  const data = res.body.data;
  assert.strictEqual(data.slug, "data-engineering");
  assert.strictEqual(data.title, "Data Engineering");
  assert.deepStrictEqual(data.features, ["ETL", "Dashboards"]);
  assert.deepStrictEqual(data.process, [{ title: "Assess", description: "Review current data" }, { title: "Build", description: "" }]);
  assert.strictEqual(data.order, 7);
  assert.strictEqual(data.published, false);
  assert.strictEqual(data.__v, undefined);
  assert.ok(new Date(data.createdAt).getTime() >= before - 5000);

  const saved = await Service.findById(data._id).lean();
  assert.strictEqual(saved.title, "Data Engineering");
  assert.strictEqual(saved.published, false);

  // A draft is not on the public site
  assert.strictEqual((await publicGet("/api/services/data-engineering")).status, 404);
});

test("create: only slug and title are required; optional fields may be omitted", { skip }, async () => {
  const res = await request("POST", "/api/admin/services", { body: { slug: "minimal", title: "Minimal" } });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.body.data.order, 0); // schema default
});

test("create: missing required fields", { skip }, async () => {
  for (const [body, fields] of [
    [{}, ["slug", "title"]],
    [{ title: "No slug" }, ["slug"]],
    [{ slug: "no-title" }, ["title"]],
    [{ slug: "blank-title", title: "   " }, ["title"]],
  ]) {
    const res = await request("POST", "/api/admin/services", { body });
    assert.strictEqual(res.status, 400, JSON.stringify(body));
    assert.strictEqual(res.body.message, FIELD_ERRORS);
    assert.deepStrictEqual(Object.keys(res.body.errors).sort(), fields.sort(), JSON.stringify(body));
  }
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
});

test("create: invalid field formats are rejected", { skip }, async () => {
  const invalid = {
    slug: ["Data-Engineering", "data engineering", "-data", "data-", "data--eng", "data_eng", "a".repeat(101), 123, ["x"], ""],
    title: [42, null, ["t"], "t".repeat(121)],
    icon: ["x".repeat(17), 1],
    summary: ["s".repeat(301), {}],
    shortDescription: ["s".repeat(301)],
    description: ["d".repeat(5001), false],
    features: ["not a list", [1], [""], ["   "], Array(31).fill("x"), ["f".repeat(201)], [{ $gt: "" }]],
    technologies: [{}],
    process: ["text", [{}], [{ title: "" }], [{ title: "A", extra: 1 }], [{ title: 5 }], [{ title: "A", description: 5 }], Array(21).fill({ title: "A" }), [{ title: "t".repeat(121) }], [null]],
    order: [-1, 1.5, "1", 10001, null, true],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      const res = await request("POST", "/api/admin/services", { body: validBody({ [field]: value }) });
      assert.strictEqual(res.status, 400, `${field}=${JSON.stringify(value).slice(0, 40)}`);
      assert.ok(res.body.errors[field], `${field} error for ${JSON.stringify(value).slice(0, 40)}`);
    }
  }
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
});

test("create: unknown and internal fields are rejected (mass assignment)", { skip }, async () => {
  for (const extra of [
    { published: true },
    { _id: missingId() },
    { createdAt: "2000-01-01T00:00:00.000Z" },
    { updatedAt: "2000-01-01T00:00:00.000Z" },
    { __v: 3 },
    { isAdmin: true },
    { $set: { published: true } },
  ]) {
    const res = await request("POST", "/api/admin/services", { body: { ...validBody(), ...extra } });
    const key = Object.keys(extra)[0];
    assert.strictEqual(res.status, 400, key);
    assert.ok(res.body.errors[key], key);
  }
  for (const raw of ["[]", '"text"', "null"]) {
    assert.strictEqual((await request("POST", "/api/admin/services", { raw })).status, 400, raw);
  }
  assert.strictEqual((await request("POST", "/api/admin/services")).status, 400); // no body
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
});

test("create: duplicate slug gets 409 and changes nothing", { skip }, async () => {
  const before = await Service.findById(ids["web-development"]).lean();
  const res = await request("POST", "/api/admin/services", { body: validBody({ slug: "web-development" }) });

  assert.strictEqual(res.status, 409);
  assert.deepStrictEqual(res.body, {
    success: false,
    message: "A service with this slug already exists",
    errors: { slug: "This slug is already in use" },
  });
  assert.strictEqual(await Service.countDocuments(), FIXTURES.length);
  assert.deepStrictEqual(await Service.findById(ids["web-development"]).lean(), before);

  // Two creates racing for the same new slug: exactly one wins
  const results = await Promise.all([1, 2, 3].map(() => request("POST", "/api/admin/services", { body: validBody({ slug: "race" }) })));
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
});

// ---- Detail ------------------------------------------------------------------------------

test("detail returns the full service without internal fields", { skip }, async () => {
  const res = await request("GET", `/api/admin/services/${ids["ui-ux-design"]}`);

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.data._id, ids["ui-ux-design"]);
  assert.strictEqual(res.body.data.description, "UI/UX Design description");
  assert.deepStrictEqual(res.body.data.process, [{ title: "Discovery", description: "We listen" }]);
  assert.strictEqual(res.body.data.published, false);
  assert.strictEqual(res.body.data.__v, undefined);
});

test("detail, update and publish: malformed id 400, unknown id 404", { skip }, async () => {
  const calls = (id) => [
    ["GET", `/api/admin/services/${id}`],
    ["PATCH", `/api/admin/services/${id}`, { title: "X" }],
    ["PATCH", `/api/admin/services/${id}/publish`, { published: true }],
  ];
  for (const id of ["123", "not-an-id", "zzzzzzzzzzzzzzzzzzzzzzzz", `${ids["web-development"]}0`, "aaaaaaaaaaaa"]) {
    for (const [method, route, body] of calls(id)) {
      const res = await request(method, route, { body });
      assert.strictEqual(res.status, 400, `${method} ${route}`);
      assert.deepStrictEqual(res.body, { success: false, message: "Invalid service id" });
    }
  }
  for (const [method, route, body] of calls(missingId())) {
    const res = await request(method, route, { body });
    assert.strictEqual(res.status, 404, `${method} ${route}`);
    assert.deepStrictEqual(res.body, { success: false, message: "Service not found" });
  }
});

// ---- Update --------------------------------------------------------------------------------

test("update: changes only the given fields; slug, published and createdAt stay", { skip }, async () => {
  const before = await Service.findById(ids["web-development"]).lean();
  const res = await request("PATCH", `/api/admin/services/${ids["web-development"]}`, {
    body: { title: " Web Development Pro ", features: ["SEO", "Speed"], order: 9 },
  });

  assert.strictEqual(res.status, 200);
  const after = await Service.findById(ids["web-development"]).lean();
  assert.strictEqual(after.title, "Web Development Pro");
  assert.deepStrictEqual(after.features, ["SEO", "Speed"]);
  assert.strictEqual(after.order, 9);
  for (const field of ["slug", "published", "summary", "description", "technologies", "process", "createdAt"]) {
    assert.deepStrictEqual(after[field], before[field], field);
  }
  assert.ok(after.updatedAt > before.updatedAt);
  assert.strictEqual(res.body.data.title, "Web Development Pro");
  assert.strictEqual(res.body.data.__v, undefined);
});

test("update: empty body, slug, published, unknown and invalid values are rejected; nothing changes", { skip }, async () => {
  const before = await Service.findById(ids["web-development"]).lean();
  const route = `/api/admin/services/${ids["web-development"]}`;

  const cases = [
    [{}, "body", "No fields to update"],
    [{ slug: "new-slug" }, "slug", "Slug cannot be changed"],
    [{ published: false }, "published", "Use PATCH /api/admin/services/:id/publish to publish or unpublish"],
    [{ _id: missingId() }, "_id"],
    [{ createdAt: "2000-01-01" }, "createdAt"],
    [{ updatedAt: "2000-01-01" }, "updatedAt"],
    [{ __v: 0 }, "__v"],
    [{ title: "OK", hacked: true }, "hacked"],
    [{ "title.$": "x" }, "title.$"],
    [{ $set: { title: "x" } }, "$set"],
    [{ title: "" }, "title"],
    [{ title: null }, "title"],
    [{ order: -5 }, "order"],
    [{ features: "SEO" }, "features"],
    [{ process: [{ description: "no title" }] }, "process"],
  ];
  for (const [body, field, message] of cases) {
    const res = await request("PATCH", route, { body });
    assert.strictEqual(res.status, 400, JSON.stringify(body));
    assert.strictEqual(res.body.message, FIELD_ERRORS);
    assert.ok(res.body.errors[field], JSON.stringify(body));
    if (message) assert.strictEqual(res.body.errors[field], message);
  }
  for (const raw of ["[]", '"text"', "null"]) {
    assert.strictEqual((await request("PATCH", route, { raw })).status, 400, raw);
  }
  assert.deepStrictEqual(await Service.findById(ids["web-development"]).lean(), before);
});

// ---- Publish ---------------------------------------------------------------------------------

test("publish/unpublish controls the public site", { skip }, async () => {
  const draft = ids["draft-service"];

  assert.strictEqual((await publicGet("/api/services/draft-service")).status, 404);

  const published = await request("PATCH", `/api/admin/services/${draft}/publish`, { body: { published: true } });
  assert.strictEqual(published.status, 200);
  assert.strictEqual(published.body.data.published, true);
  assert.strictEqual((await publicGet("/api/services/draft-service")).status, 200);
  assert.ok((await publicGet("/api/services")).body.data.some((s) => s.slug === "draft-service"));

  const hidden = await request("PATCH", `/api/admin/services/${draft}/publish`, { body: { published: false } });
  assert.strictEqual(hidden.body.data.published, false);
  assert.strictEqual((await publicGet("/api/services/draft-service")).status, 404);
  assert.ok(!(await publicGet("/api/services")).body.data.some((s) => s.slug === "draft-service"));
});

test("publish: only a strict boolean { published } body is accepted", { skip }, async () => {
  const route = `/api/admin/services/${ids["web-development"]}/publish`;
  for (const body of [
    {}, { published: "true" }, { published: "false" }, { published: 1 }, { published: 0 },
    { published: null }, { published: [true] }, { published: { $ne: false } },
    { published: true, title: "x" }, { isPublished: true },
  ]) {
    const res = await request("PATCH", route, { body });
    assert.strictEqual(res.status, 400, JSON.stringify(body));
  }
  for (const raw of ["true", "[]", "null"]) {
    assert.strictEqual((await request("PATCH", route, { raw })).status, 400, raw);
  }
  const web = await Service.findById(ids["web-development"]).lean();
  assert.strictEqual(web.published, true);
  assert.strictEqual(web.title, "Web Development");
});

// ---- Public API regression -----------------------------------------------------------------------

test("public API: only published services, card fields only, no internal data", { skip }, async () => {
  const listRes = await publicGet("/api/services");
  assert.strictEqual(listRes.status, 200);
  assert.deepStrictEqual(listRes.body.data.map((s) => s.slug), ["web-development", "app-development", "cloud-solutions"]);
  for (const item of listRes.body.data) {
    assert.deepStrictEqual(Object.keys(item).sort(), ["icon", "slug", "summary", "title"]);
  }

  const detail = await publicGet("/api/services/web-development");
  for (const hidden of ["_id", "__v", "published", "order", "createdAt", "updatedAt"]) {
    assert.ok(!(hidden in detail.body.data), hidden);
  }
  assert.strictEqual((await publicGet("/api/services/ui-ux-design")).status, 404);
});

test("public API reflects admin edits", { skip }, async () => {
  await request("PATCH", `/api/admin/services/${ids["app-development"]}`, { body: { summary: "Native and cross-platform apps" } });
  const detail = await publicGet("/api/services/app-development");
  assert.strictEqual(detail.body.data.summary, "Native and cross-platform apps");
});

// ---- Seed script --------------------------------------------------------------------------------

test("re-running the seed never overwrites admin edits or re-publishes services", { skip }, async () => {
  await request("PATCH", `/api/admin/services/${ids["web-development"]}`, { body: { title: "Edited By Admin", features: ["Only this"] } });
  await request("PATCH", `/api/admin/services/${ids["web-development"]}/publish`, { body: { published: false } });

  const before = await Service.find().lean();
  const seedStart = Date.now();
  const summary = await seedContent();

  const web = await Service.findById(ids["web-development"]).lean();
  assert.strictEqual(web.title, "Edited By Admin");
  assert.deepStrictEqual(web.features, ["Only this"]);
  assert.strictEqual(web.published, false);
  assert.strictEqual(await Service.countDocuments({ slug: "web-development" }), 1);

  // Existing services are not written to at all, not even updatedAt
  for (const doc of before) {
    assert.deepStrictEqual(await Service.findById(doc._id).lean(), doc, doc.slug);
  }

  // Seed still adds the static services that are missing, published and timestamped
  assert.ok(summary.services.created > 0);
  assert.strictEqual(summary.services.created + summary.services.existing, summary.services.total);
  const inserted = await Service.find({ _id: { $nin: before.map((doc) => doc._id) } }).lean();
  assert.strictEqual(inserted.length, summary.services.created);
  for (const doc of inserted) {
    assert.strictEqual(doc.published, true, doc.slug);
    assert.ok(doc.createdAt instanceof Date && doc.createdAt.getTime() >= seedStart - 5000, doc.slug);
    assert.deepStrictEqual(doc.updatedAt, doc.createdAt, doc.slug);
  }

  // A second run changes nothing
  const afterFirst = await Service.find().sort({ slug: 1 }).lean();
  const second = await seedContent();
  assert.strictEqual(second.services.created, 0);
  assert.deepStrictEqual(await Service.find().sort({ slug: 1 }).lean(), afterFirst);
});

// ---- Hardening: prototype keys, reserved slug, duplicates ------------------------------------------

test("raw JSON with __proto__, constructor or prototype is rejected everywhere", { skip }, async () => {
  const web = `/api/admin/services/${ids["web-development"]}`;
  const before = await Service.findById(ids["web-development"]).lean();

  const cases = [
    ["POST", "/api/admin/services", '{"slug":"proto-test","title":"Proto","__proto__":{"published":true}}', "__proto__"],
    ["POST", "/api/admin/services", '{"slug":"proto-test","title":"Proto","constructor":{"prototype":{"x":1}}}', "constructor"],
    ["POST", "/api/admin/services", '{"slug":"proto-test","title":"Proto","prototype":{}}', "prototype"],
    ["PATCH", web, '{"__proto__":{"title":"Hacked"}}', "__proto__"],
    ["PATCH", web, '{"title":"Hacked","__proto__":{}}', "__proto__"],
    ["PATCH", web, '{"constructor":{}}', "constructor"],
    ["PATCH", web, '{"features":["A"],"prototype":1}', "prototype"],
  ];
  for (const [method, route, raw, key] of cases) {
    const res = await request(method, route, { raw });
    assert.strictEqual(res.status, 400, raw);
    assert.strictEqual(res.body.message, FIELD_ERRORS, raw);
    assert.strictEqual(res.body.errors[key], "This field is not allowed", raw);
  }
  // Process steps with a __proto__ key are rejected too
  const step = await request("PATCH", web, { raw: '{"process":[{"title":"A","__proto__":{"x":1}}]}' });
  assert.strictEqual(step.status, 400);
  assert.ok(step.body.errors.process);
  // Publish endpoint
  assert.strictEqual((await request("PATCH", `${web}/publish`, { raw: '{"__proto__":{"published":false}}' })).status, 400);

  assert.strictEqual(await Service.countDocuments({ slug: "proto-test" }), 0);
  assert.deepStrictEqual(await Service.findById(ids["web-development"]).lean(), before);
});

test("validation never pollutes Object.prototype and never yields an empty update", () => {
  const results = [
    validateServiceBody(JSON.parse('{"__proto__":{"title":"x","published":true}}'), false),
    validateServiceBody(JSON.parse('{"slug":"a","title":"B","__proto__":{"isAdmin":true}}'), true),
  ];
  for (const result of results) {
    assert.ok(result.errors && !result.data);
  }
  assert.strictEqual({}.title, undefined);
  assert.strictEqual({}.published, undefined);
  assert.strictEqual({}.isAdmin, undefined);

  const empty = validateServiceBody({}, false);
  assert.deepStrictEqual({ ...empty.errors }, { body: "No fields to update" });
});

test("the reserved slug 'other' cannot be used", { skip }, async () => {
  for (const slug of ["other", "Other", "OTHER"]) {
    const res = await request("POST", "/api/admin/services", { body: validBody({ slug }) });
    assert.strictEqual(res.status, 400, slug);
    assert.ok(res.body.errors.slug, slug);
  }
  assert.strictEqual((await request("POST", "/api/admin/services", { body: validBody({ slug: "other" }) })).body.errors.slug, '"other" is reserved');
  // Slugs that merely contain the word are fine
  assert.strictEqual((await request("POST", "/api/admin/services", { body: validBody({ slug: "other-services" }) })).status, 201);
  assert.strictEqual(await Service.countDocuments({ slug: "other" }), 0);
});

test("duplicate list items and process step titles are rejected (trim/case/space-insensitive)", { skip }, async () => {
  const route = `/api/admin/services/${ids["web-development"]}`;
  const before = await Service.findById(ids["web-development"]).lean();

  for (const field of ["features", "technologies", "whyChoose", "benefits"]) {
    for (const items of [["SEO", "SEO"], ["SEO", " seo "], ["Fast  pages", "fast pages"]]) {
      const res = await request("PATCH", route, { body: { [field]: items } });
      assert.strictEqual(res.status, 400, `${field} ${JSON.stringify(items)}`);
      assert.strictEqual(res.body.errors[field], "Items must not repeat");
    }
  }
  for (const process of [
    [{ title: "Build" }, { title: "Build" }],
    [{ title: "Build", description: "a" }, { title: " build ", description: "b" }],
  ]) {
    const res = await request("PATCH", route, { body: { process } });
    assert.strictEqual(res.status, 400, JSON.stringify(process));
    assert.strictEqual(res.body.errors.process, "Step titles must not repeat");
  }
  const created = await request("POST", "/api/admin/services", { body: validBody({ features: ["A", "a"] }) });
  assert.strictEqual(created.status, 400);
  assert.deepStrictEqual(await Service.findById(ids["web-development"]).lean(), before);
});

test("unique values are accepted and stored exactly as sent (only trimmed)", { skip }, async () => {
  const res = await request("PATCH", `/api/admin/services/${ids["web-development"]}`, {
    body: {
      features: [" SEO-Friendly Structure ", "Fast  Pages", "Mobile First"],
      process: [{ title: "Discovery" }, { title: "Design", description: "Plan the layout" }],
    },
  });
  assert.strictEqual(res.status, 200);
  const saved = await Service.findById(ids["web-development"]).lean();
  assert.deepStrictEqual(saved.features, ["SEO-Friendly Structure", "Fast  Pages", "Mobile First"]);
  assert.deepStrictEqual(saved.process, [{ title: "Discovery", description: "" }, { title: "Design", description: "Plan the layout" }]);
});

test("every existing static service passes the admin validation", async () => {
  const { services } = await loadStaticContent();
  assert.ok(services.length > 0);
  for (const service of services) {
    const result = validateServiceBody(service, true);
    assert.ok(result.data, `${service.slug}: ${JSON.stringify({ ...result.errors })}`);
  }
});

test("the server log never contains credentials", { skip }, () => {
  const output = server.output();
  for (const secret of [PASSWORD, AUTH_SECRET, PROXY_SECRET]) {
    assert.ok(!output.includes(secret));
  }
});
