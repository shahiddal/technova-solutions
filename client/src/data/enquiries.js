// Enquiry statuses, labels and response checks for the admin enquiry pages.
// The values match the server's Enquiry model; the server rejects anything else.

export const ENQUIRY_STATUSES = [
  {
    value: "new",
    label: "New",
    badge: "border-cyan-400/40 bg-cyan-400/10 text-cyan-300",
  },
  {
    value: "contacted",
    label: "Contacted",
    badge: "border-violet-400/40 bg-violet-400/10 text-violet-300",
  },
  {
    value: "in-progress",
    label: "In Progress",
    badge: "border-amber-400/40 bg-amber-400/10 text-amber-300",
  },
  {
    value: "closed",
    label: "Closed",
    badge: "border-slate-500/40 bg-slate-500/10 text-slate-300",
  },
];

export const STATUS_VALUES = ENQUIRY_STATUSES.map((status) => status.value);

export const getStatus = (value) => ENQUIRY_STATUSES.find((status) => status.value === value);

// "web-development" -> "Web Development"; "other" -> "Other"
export const serviceLabel = (slug) =>
  typeof slug === "string" && slug
    ? slug
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ")
    : "—";

export const formatDate = (value, withTime = false) => {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "—";

  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    ...(withTime && { timeStyle: "short" }),
  });
};

const isString = (value) => typeof value === "string";
const isOptionalString = (value) => value === undefined || value === null || isString(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;

// Fields every enquiry (list item or detail) must have before it is rendered
const isEnquiryBase = (item) =>
  item !== null &&
  typeof item === "object" &&
  isString(item._id) &&
  isString(item.name) &&
  isString(item.email) &&
  isOptionalString(item.phone) &&
  isOptionalString(item.company) &&
  isOptionalString(item.service) &&
  isOptionalString(item.project) &&
  STATUS_VALUES.includes(item.status) &&
  isString(item.createdAt);

export const isEnquiry = (item) => isEnquiryBase(item) && isString(item.message);

// GET /api/admin/enquiries -> { data, pagination, statusCounts }
export const isEnquiryList = (body) =>
  body !== null &&
  typeof body === "object" &&
  Array.isArray(body.data) &&
  body.data.every((item) => isEnquiryBase(item) && isOptionalString(item.messagePreview)) &&
  body.pagination !== null &&
  typeof body.pagination === "object" &&
  ["page", "limit", "total", "totalPages"].every((key) => isCount(body.pagination[key])) &&
  body.statusCounts !== null &&
  typeof body.statusCounts === "object" &&
  ["all", ...STATUS_VALUES].every((key) => isCount(body.statusCounts[key]));
