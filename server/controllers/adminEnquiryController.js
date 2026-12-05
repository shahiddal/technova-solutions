// Admin enquiry management. Mounted behind adminProxy + requireAdmin in adminRoutes.js.
//
//   GET    /api/admin/enquiries          ?page=&limit=&status=&q=
//   GET    /api/admin/enquiries/:id
//   PATCH  /api/admin/enquiries/:id      body { "status": "<status>" } only
//   DELETE /api/admin/enquiries/:id      permanent
//
// Every input is validated before it reaches MongoDB. Uses existing data and indexes only.
const Enquiry = require("../models/Enquiry");
const escapeRegex = require("../utils/escapeRegex");

// The model's enum is the single source of truth: new, contacted, in-progress, closed
const STATUSES = Enquiry.schema.path("status").enumValues;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PAGE = 10000;
const MAX_QUERY_LENGTH = 100;
const PREVIEW_LENGTH = 200;
const QUERY_TIMEOUT_MS = 5000;
const LIST_PARAMS = ["page", "limit", "status", "q"];

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const POSITIVE_INT = /^[1-9]\d*$/;
// NUL and other control characters (MongoDB can't store NUL in a regex: it would be a 500)
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f]/;

const badRequest = (res, message) => res.status(400).json({ success: false, message });
const notFound = (res) => res.status(404).json({ success: false, message: "Enquiry not found" });

// { page, limit, status, q } or { error }
const parseListQuery = (query) => {
  const keys = Object.keys(query);

  if (keys.some((key) => !LIST_PARAMS.includes(key))) {
    return { error: "Unknown query parameter" };
  }
  // Repeated parameters arrive as arrays; only single string values are accepted
  if (keys.some((key) => typeof query[key] !== "string")) {
    return { error: "Invalid query parameter" };
  }

  const { page = "1", limit = String(DEFAULT_LIMIT), status, q = "" } = query;

  if (!POSITIVE_INT.test(page) || Number(page) > MAX_PAGE) {
    return { error: `page must be a whole number from 1 to ${MAX_PAGE}` };
  }
  if (!POSITIVE_INT.test(limit) || Number(limit) > MAX_LIMIT) {
    return { error: `limit must be a whole number from 1 to ${MAX_LIMIT}` };
  }
  if (status !== undefined && !STATUSES.includes(status)) {
    return { error: "Invalid status" };
  }

  if (CONTROL_CHARS.test(q)) {
    return { error: "Search contains invalid characters" };
  }
  const search = q.trim();
  if (search.length > MAX_QUERY_LENGTH) {
    return { error: `Search must be ${MAX_QUERY_LENGTH} characters or less` };
  }

  return { page: Number(page), limit: Number(limit), status, q: search };
};

const listEnquiries = async (req, res) => {
  const parsed = parseListQuery(req.query);
  if (parsed.error) return badRequest(res, parsed.error);

  const { page, limit, status, q } = parsed;

  // Search applies to the list and to the per-status counts; the status filter only to the list
  const searchFilter = {};
  if (q) {
    const pattern = new RegExp(escapeRegex(q), "i");
    searchFilter.$or = ["name", "email", "company", "message"].map((field) => ({ [field]: pattern }));
  }
  const listFilter = status ? { ...searchFilter, status } : searchFilter;

  const [items, total, grouped] = await Promise.all([
    Enquiry.aggregate([
      { $match: listFilter },
      { $sort: { createdAt: -1, _id: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      {
        $project: {
          name: 1,
          email: 1,
          phone: 1,
          company: 1,
          service: 1,
          project: 1,
          status: 1,
          createdAt: 1,
          updatedAt: 1,
          messagePreview: { $substrCP: ["$message", 0, PREVIEW_LENGTH] },
        },
      },
    ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
    Enquiry.countDocuments(listFilter).maxTimeMS(QUERY_TIMEOUT_MS),
    Enquiry.aggregate([
      { $match: searchFilter },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
  ]);

  const statusCounts = { all: 0, ...Object.fromEntries(STATUSES.map((s) => [s, 0])) };
  for (const { _id, count } of grouped) {
    if (STATUSES.includes(_id)) statusCounts[_id] = count;
    statusCounts.all += count;
  }

  res.json({
    success: true,
    data: items,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    statusCounts,
  });
};

const getEnquiry = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid enquiry id");

  const enquiry = await Enquiry.findById(req.params.id).lean();
  if (!enquiry) return notFound(res);

  res.json({ success: true, data: enquiry });
};

// Only { status } is accepted; any other field is rejected rather than ignored
const updateEnquiryStatus = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid enquiry id");

  const body = req.body;
  const isPlainObject = body !== null && typeof body === "object" && !Array.isArray(body);
  const keys = isPlainObject ? Object.keys(body) : [];

  if (keys.length !== 1 || keys[0] !== "status") {
    return badRequest(res, "Only status can be updated");
  }
  if (typeof body.status !== "string" || !STATUSES.includes(body.status)) {
    return badRequest(res, "Invalid status");
  }

  const enquiry = await Enquiry.findByIdAndUpdate(
    req.params.id,
    { $set: { status: body.status } },
    { returnDocument: "after", runValidators: true }
  ).lean();
  if (!enquiry) return notFound(res);

  res.json({ success: true, data: enquiry });
};

const deleteEnquiry = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid enquiry id");

  const deleted = await Enquiry.findByIdAndDelete(req.params.id).lean();
  if (!deleted) return notFound(res);

  res.json({ success: true, message: "Enquiry deleted" });
};

module.exports = {
  listEnquiries,
  getEnquiry,
  updateEnquiryStatus,
  deleteEnquiry,
  escapeRegex,
  parseListQuery,
  STATUSES,
};
