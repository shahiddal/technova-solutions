import { getStatus } from "../data/enquiries";

function EnquiryStatusBadge({ status, className = "" }) {
  const meta = getStatus(status);

  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
        meta?.badge ?? "border-slate-600 bg-slate-800 text-slate-300"
      } ${className}`}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
      {meta?.label ?? "Unknown"}
    </span>
  );
}

export default EnquiryStatusBadge;
