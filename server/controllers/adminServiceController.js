// Admin service management. Mounted behind adminProxy + requireAdmin in adminRoutes.js.
//
//   GET   /api/admin/services              ?page=&limit=&published=&q=
//   POST  /api/admin/services              create (always as a draft: published = false)
//   GET   /api/admin/services/:id
//   PATCH /api/admin/services/:id          content fields only
//   PATCH /api/admin/services/:id/publish  body { "published": true | false } only
//
// There is deliberately no DELETE: services are hidden by unpublishing (projects,
// enquiries and site links refer to services by slug). The slug is fixed once created.
// Every input is validated before it reaches MongoDB. Uses the existing schema and indexes.
const Service = require("../models/Service");
const escapeRegex = require("../utils/escapeRegex");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PAGE = 1000;
const MAX_QUERY_LENGTH = 100;
const QUERY_TIMEOUT_MS = 5000;
const LIST_PARAMS = ["page", "limit", "published", "q"];
const DUPLICATE_KEY = 11000;

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const POSITIVE_INT = /^[1-9]\d*$/;
// NUL and other control characters (MongoDB can't store NUL in a regex: it would be a 500)
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f]/;
// Lowercase words joined by single hyphens; a subset of what the public API accepts
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MAX = 100;

// Editable content fields of the Service schema and their limits
const TEXT_FIELDS = {
  title: { max: 120, required: true },
  icon: { max: 16 },
  summary: { max: 300 },
  shortDescription: { max: 300 },
  description: { max: 5000 },
};
const LIST_FIELDS = ["features", "technologies", "whyChoose", "benefits"];
const LIST_MAX_ITEMS = 30;
const LIST_ITEM_MAX = 200;
const PROCESS_MAX_STEPS = 20;
const STEP_TITLE_MAX = 120;
const STEP_DESCRIPTION_MAX = 1000;
const ORDER_MAX = 10000;

const EDITABLE_FIELDS = [...Object.keys(TEXT_FIELDS), ...LIST_FIELDS, "process", "order"];
const CREATE_FIELDS = ["slug", ...EDITABLE_FIELDS];

// Card fields for the admin list (no long text)
const LIST_PROJECTION = "slug title icon summary order published createdAt updatedAt";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const badRequest = (res, message, errors) =>
  res.status(400).json({ success: false, message, ...(errors && { errors }) });
const notFound = (res) => res.status(404).json({ success: false, message: "Service not found" });
const FIELD_ERRORS = "Please correct the highlighted fields.";

// Fields a request may never set here, with the reason given back
const FORBIDDEN_FIELDS = {
  slug: "Slug cannot be changed",
  published: "Use PATCH /api/admin/services/:id/publish to publish or unpublish",
};

// Prototype-related keys are always rejected outright
const PROTOTYPE_KEYS = ["__proto__", "constructor", "prototype"];

// Slugs with a fixed meaning elsewhere ("other" is the contact form's built-in choice)
const RESERVED_SLUGS = ["other"];

const has = (object, key) => Object.hasOwn(object, key);

// Comparison key for duplicate checks only; stored values are not changed by it
const normalize = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();
const hasDuplicates = (values) => new Set(values.map(normalize)).size !== values.length;

// Validates a create (creating = true) or partial update body.
// Returns { errors } (field -> message) or { data } with trimmed, schema-ready values.
// errors and data have no prototype, so keys like "__proto__" are stored as plain keys.
const validateServiceBody = (body, creating) => {
  const errors = Object.create(null);
  const data = Object.create(null);

  if (!isPlainObject(body)) {
    errors.body = "Request body must be a JSON object";
    return { errors };
  }

  const keys = Object.keys(body);
  if (!creating && keys.length === 0) {
    errors.body = "No fields to update";
    return { errors };
  }

  // Unknown, protected or prototype-related fields are rejected, never ignored
  const allowed = creating ? CREATE_FIELDS : EDITABLE_FIELDS;
  for (const key of keys) {
    if (PROTOTYPE_KEYS.includes(key)) errors[key] = "This field is not allowed";
    else if (key === "published" || (key === "slug" && !creating)) errors[key] = FORBIDDEN_FIELDS[key];
    else if (!allowed.includes(key)) errors[key] = "This field cannot be set";
  }

  if (creating) {
    const slug = has(body, "slug") ? body.slug : undefined;
    if (typeof slug !== "string" || !slug) errors.slug = "Slug is required";
    else if (slug.length > SLUG_MAX || !SLUG.test(slug))
      errors.slug = `Slug must be lowercase letters, numbers and single hyphens (max ${SLUG_MAX})`;
    // The SLUG pattern already allows lowercase only, so no case folding is needed
    else if (RESERVED_SLUGS.includes(slug)) errors.slug = `"${slug}" is reserved`;
    else data.slug = slug;
  }

  for (const [field, { max, required }] of Object.entries(TEXT_FIELDS)) {
    if (!has(body, field)) {
      if (creating && required) errors[field] = "This field is required";
      continue;
    }
    const value = body[field];
    if (typeof value !== "string") {
      errors[field] = "Must be text";
      continue;
    }
    const trimmed = value.trim();
    if (required && !trimmed) errors[field] = "This field is required";
    else if (trimmed.length > max) errors[field] = `Must be ${max} characters or less`;
    else data[field] = trimmed;
  }

  for (const field of LIST_FIELDS) {
    if (!has(body, field)) continue;
    const value = body[field];
    if (!Array.isArray(value)) {
      errors[field] = "Must be a list of text items";
      continue;
    }
    if (value.length > LIST_MAX_ITEMS) {
      errors[field] = `At most ${LIST_MAX_ITEMS} items`;
      continue;
    }
    const items = value.map((item) => (typeof item === "string" ? item.trim() : null));
    if (items.some((item) => !item)) errors[field] = "Every item must be non-empty text";
    else if (items.some((item) => item.length > LIST_ITEM_MAX))
      errors[field] = `Each item must be ${LIST_ITEM_MAX} characters or less`;
    else if (hasDuplicates(items)) errors[field] = "Items must not repeat";
    else data[field] = items;
  }

  if (has(body, "process")) {
    const steps = body.process;
    if (!Array.isArray(steps) || steps.length > PROCESS_MAX_STEPS) {
      errors.process = `Must be a list of at most ${PROCESS_MAX_STEPS} steps`;
    } else {
      const clean = [];
      for (const step of steps) {
        const stepKeys = isPlainObject(step) ? Object.keys(step) : null;
        const validShape =
          stepKeys &&
          stepKeys.every((key) => key === "title" || key === "description") &&
          typeof step.title === "string" &&
          (!has(step, "description") || typeof step.description === "string");
        const title = validShape ? step.title.trim() : "";
        const description = validShape && has(step, "description") ? step.description.trim() : "";

        if (!validShape || !title) {
          errors.process = "Each step needs a title and an optional description (text only)";
          break;
        }
        if (title.length > STEP_TITLE_MAX || description.length > STEP_DESCRIPTION_MAX) {
          errors.process = `Step titles max ${STEP_TITLE_MAX} and descriptions max ${STEP_DESCRIPTION_MAX} characters`;
          break;
        }
        clean.push({ title, description });
      }
      if (!errors.process && hasDuplicates(clean.map((step) => step.title))) {
        errors.process = "Step titles must not repeat";
      }
      if (!errors.process) data.process = clean;
    }
  }

  if (has(body, "order")) {
    const { order } = body;
    if (!Number.isInteger(order) || order < 0 || order > ORDER_MAX) {
      errors.order = `Must be a whole number from 0 to ${ORDER_MAX}`;
    } else {
      data.order = order;
    }
  }

  if (Object.keys(errors).length) return { errors };

  // Never send an empty $set (e.g. a body whose only keys were ignored)
  if (!creating && Object.keys(data).length === 0) {
    errors.body = "No fields to update";
    return { errors };
  }

  return { data: { ...data } };
};

// { page, limit, published, q } or { error }
const parseListQuery = (query) => {
  const keys = Object.keys(query);

  if (keys.some((key) => !LIST_PARAMS.includes(key))) return { error: "Unknown query parameter" };
  // Repeated parameters arrive as arrays; only single string values are accepted
  if (keys.some((key) => typeof query[key] !== "string")) return { error: "Invalid query parameter" };

  const { page = "1", limit = String(DEFAULT_LIMIT), published, q = "" } = query;

  if (!POSITIVE_INT.test(page) || Number(page) > MAX_PAGE) {
    return { error: `page must be a whole number from 1 to ${MAX_PAGE}` };
  }
  if (!POSITIVE_INT.test(limit) || Number(limit) > MAX_LIMIT) {
    return { error: `limit must be a whole number from 1 to ${MAX_LIMIT}` };
  }
  if (published !== undefined && published !== "true" && published !== "false") {
    return { error: "published must be true or false" };
  }

  if (CONTROL_CHARS.test(q)) {
    return { error: "Search contains invalid characters" };
  }
  const search = q.trim();
  if (search.length > MAX_QUERY_LENGTH) {
    return { error: `Search must be ${MAX_QUERY_LENGTH} characters or less` };
  }

  return {
    page: Number(page),
    limit: Number(limit),
    published: published === undefined ? undefined : published === "true",
    q: search,
  };
};

const listServices = async (req, res) => {
  const parsed = parseListQuery(req.query);
  if (parsed.error) return badRequest(res, parsed.error);

  const { page, limit, published, q } = parsed;

  // Search applies to the list and the counts; the published filter only to the list
  const searchFilter = {};
  if (q) {
    const pattern = new RegExp(escapeRegex(q), "i");
    searchFilter.$or = ["title", "slug", "summary"].map((field) => ({ [field]: pattern }));
  }
  const listFilter = published === undefined ? searchFilter : { ...searchFilter, published };

  const [items, total, publishedCount, all] = await Promise.all([
    Service.find(listFilter)
      .sort({ order: 1, slug: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select(LIST_PROJECTION)
      .maxTimeMS(QUERY_TIMEOUT_MS)
      .lean(),
    Service.countDocuments(listFilter).maxTimeMS(QUERY_TIMEOUT_MS),
    Service.countDocuments({ ...searchFilter, published: true }).maxTimeMS(QUERY_TIMEOUT_MS),
    Service.countDocuments(searchFilter).maxTimeMS(QUERY_TIMEOUT_MS),
  ]);

  res.json({
    success: true,
    data: items,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    counts: { all, published: publishedCount, unpublished: all - publishedCount },
  });
};

const createService = async (req, res) => {
  const { errors, data } = validateServiceBody(req.body, true);
  if (errors) return badRequest(res, FIELD_ERRORS, errors);

  try {
    // published and timestamps are set by the server, never the client; order is
    // client-editable and defaults to 0 (the schema default) when omitted
    const service = await Service.create({ ...data, published: false });
    const { __v, ...saved } = service.toObject();
    res.status(201).json({ success: true, data: saved });
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) {
      return res.status(409).json({
        success: false,
        message: "A service with this slug already exists",
        errors: { slug: "This slug is already in use" },
      });
    }
    throw error;
  }
};

const getService = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid service id");

  const service = await Service.findById(req.params.id).select("-__v").lean();
  if (!service) return notFound(res);

  res.json({ success: true, data: service });
};

const updateService = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid service id");

  const { errors, data } = validateServiceBody(req.body, false);
  if (errors) return badRequest(res, FIELD_ERRORS, errors);

  const service = await Service.findByIdAndUpdate(
    req.params.id,
    { $set: data },
    { returnDocument: "after", runValidators: true }
  )
    .select("-__v")
    .lean();
  if (!service) return notFound(res);

  res.json({ success: true, data: service });
};

// Only { published: true | false } is accepted
const setPublished = async (req, res) => {
  if (!OBJECT_ID.test(req.params.id)) return badRequest(res, "Invalid service id");

  const body = req.body;
  const keys = isPlainObject(body) ? Object.keys(body) : [];
  if (keys.length !== 1 || keys[0] !== "published" || typeof body.published !== "boolean") {
    return badRequest(res, "Body must be exactly { \"published\": true } or { \"published\": false }");
  }

  const service = await Service.findByIdAndUpdate(
    req.params.id,
    { $set: { published: body.published } },
    { returnDocument: "after", runValidators: true }
  )
    .select("-__v")
    .lean();
  if (!service) return notFound(res);

  res.json({ success: true, data: service });
};

module.exports = {
  listServices,
  createService,
  getService,
  updateService,
  setPublished,
  validateServiceBody,
  parseListQuery,
};
