import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";

import { adminApi } from "../../api";
import { LoadError } from "../../components/PageStatus";
import EnquiryStatusBadge from "../../components/EnquiryStatusBadge";
import { ENQUIRY_STATUSES, formatDate, getStatus, isEnquiry, serviceLabel } from "../../data/enquiries";

const cardClass = "rounded-2xl border border-slate-800 bg-slate-900 p-6";

function Field({ label, children }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wider text-slate-500">{label}</dt>
      <dd className="mt-1 break-words text-slate-200">{children}</dd>
    </div>
  );
}

function AdminEnquiryDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  // Back to the list with the filters it had (only a query string is accepted)
  const from = location.state?.from;
  const backTo = `/admin/enquiries${typeof from === "string" && from.startsWith("?") ? from : ""}`;

  const [result, setResult] = useState({ key: null });
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedStatus, setSelectedStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null); // { type: "success" | "error", text }
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Blocks a second save/delete before React has re-rendered the disabled buttons
  const busy = useRef(false);
  const dialogRef = useRef(null);
  const deleteTriggerRef = useRef(null);
  const dialogWasOpen = useRef(false);

  const requestKey = `${id}|${reloadKey}`;
  const loading = result.key !== requestKey;
  const enquiry = loading ? null : result.enquiry;

  useEffect(() => {
    const controller = new AbortController();

    adminApi
      .get(`/enquiries/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        const data = res.data?.data;
        if (!isEnquiry(data)) throw new Error("Unexpected response");
        setResult({ key: requestKey, enquiry: data });
        setSelectedStatus(data.status);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const status = err.response?.status;
        if (status === 401) {
          navigate("/admin/login", { replace: true });
          return;
        }
        setResult({ key: requestKey, error: status === 400 || status === 404 ? "notFound" : "failed" });
      });

    return () => controller.abort();
  }, [id, requestKey, navigate]);

  // Delete dialog keyboard handling: Escape closes it (not while deleting), and
  // Tab / Shift+Tab cycle through the dialog's buttons without leaving it
  useEffect(() => {
    if (!confirmingDelete) return;

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!busy.current) setConfirmingDelete(false);
        return;
      }
      if (e.key !== "Tab") return;

      const dialog = dialogRef.current;
      if (!dialog) return;

      const focusable = [...dialog.querySelectorAll("button:not([disabled]), a[href]")];
      if (focusable.length === 0) {
        // Both buttons are disabled while deleting: keep focus on the dialog itself
        e.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const inside = dialog.contains(document.activeElement);

      if (e.shiftKey && (!inside || document.activeElement === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmingDelete]);

  // When the dialog closes (and the page is still here), return focus to the Delete button
  useEffect(() => {
    if (confirmingDelete) {
      dialogWasOpen.current = true;
    } else if (dialogWasOpen.current) {
      dialogWasOpen.current = false;
      deleteTriggerRef.current?.focus();
    }
  }, [confirmingDelete]);

  const saveStatus = async () => {
    if (busy.current || !enquiry || selectedStatus === enquiry.status) return;

    busy.current = true;
    setSaving(true);
    setNotice(null);

    try {
      const res = await adminApi.patch(`/enquiries/${encodeURIComponent(id)}`, { status: selectedStatus });
      const updated = res.data?.data;
      if (!isEnquiry(updated)) throw new Error("Unexpected response");

      setResult({ key: requestKey, enquiry: updated });
      setSelectedStatus(updated.status);
      setNotice({ type: "success", text: `Status updated to ${getStatus(updated.status).label}.` });
    } catch (err) {
      const status = err.response?.status;
      if (status === 401) {
        navigate("/admin/login", { replace: true });
        return;
      }
      setNotice({
        type: "error",
        text:
          status === 404
            ? "This enquiry no longer exists."
            : "We couldn't update the status. Please try again.",
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const deleteEnquiry = async () => {
    if (busy.current) return;

    busy.current = true;
    setDeleting(true);

    try {
      await adminApi.delete(`/enquiries/${encodeURIComponent(id)}`);
      navigate(backTo, { replace: true, state: { flash: "Enquiry deleted permanently." } });
    } catch (err) {
      const status = err.response?.status;
      if (status === 401) {
        navigate("/admin/login", { replace: true });
      } else if (status === 404) {
        navigate(backTo, { replace: true, state: { flash: "That enquiry had already been deleted." } });
      } else {
        setConfirmingDelete(false);
        setNotice({ type: "error", text: "We couldn't delete this enquiry. Please try again." });
      }
    } finally {
      busy.current = false;
      setDeleting(false);
    }
  };

  const backLink = (
    <Link to={backTo} className="inline-flex items-center gap-2 text-sm font-medium text-slate-400 transition hover:text-cyan-300">
      ← Back to Enquiries
    </Link>
  );

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl animate-pulse" aria-busy="true" aria-label="Loading">
        {backLink}
        <div className="mt-6 h-9 w-64 rounded bg-slate-800" />
        <div className="mt-8 grid gap-6 lg:grid-cols-3">
          <div className="h-80 rounded-2xl border border-slate-800 bg-slate-900 lg:col-span-2" />
          <div className="h-56 rounded-2xl border border-slate-800 bg-slate-900" />
        </div>
      </div>
    );
  }

  if (result.error === "notFound") {
    return (
      <div className="mx-auto max-w-5xl">
        {backLink}
        <div className="mt-6 rounded-2xl border border-slate-800 bg-slate-900 px-6 py-14 text-center">
          <p className="font-semibold text-white">Enquiry not found.</p>
          <p className="mt-2 text-sm text-slate-400">It may have been deleted, or the link is incorrect.</p>
        </div>
      </div>
    );
  }

  if (result.error) {
    return (
      <div className="mx-auto max-w-5xl">
        {backLink}
        <div className="mt-6">
          <LoadError
            message="We couldn't load this enquiry. Please check your connection and try again."
            onRetry={() => setReloadKey((key) => key + 1)}
          />
        </div>
      </div>
    );
  }

  const statusChanged = selectedStatus !== enquiry.status;

  return (
    <div className="mx-auto max-w-5xl">
      {backLink}

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 break-words text-3xl font-bold">{enquiry.name}</h1>
        <EnquiryStatusBadge status={enquiry.status} />
      </div>
      <p className="mt-2 text-sm text-slate-400">Received {formatDate(enquiry.createdAt, true)}</p>

      <div className="mt-8 grid gap-6 lg:grid-cols-3">
        {/* Enquiry */}
        <div className="space-y-6 lg:col-span-2">
          <section className={cardClass} aria-labelledby="contact-heading">
            <h2 id="contact-heading" className="text-lg font-semibold">Contact</h2>
            <dl className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Email">
                <a href={`mailto:${encodeURIComponent(enquiry.email)}`} className="text-cyan-300 hover:text-cyan-200">
                  {enquiry.email}
                </a>
              </Field>
              <Field label="Phone">
                {enquiry.phone ? (
                  <a href={`tel:${enquiry.phone.replace(/[^\d+]/g, "")}`} className="text-cyan-300 hover:text-cyan-200">
                    {enquiry.phone}
                  </a>
                ) : (
                  "—"
                )}
              </Field>
              <Field label="Company">{enquiry.company || "—"}</Field>
              <Field label="Service">{serviceLabel(enquiry.service)}</Field>
              <Field label="Project">
                {enquiry.project ? (
                  <a
                    href={`/projects/${encodeURIComponent(enquiry.project)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-cyan-300 hover:text-cyan-200"
                  >
                    {serviceLabel(enquiry.project)} ↗
                  </a>
                ) : (
                  "—"
                )}
              </Field>
              <Field label="Last updated">{formatDate(enquiry.updatedAt, true)}</Field>
            </dl>
          </section>

          <section className={cardClass} aria-labelledby="message-heading">
            <h2 id="message-heading" className="text-lg font-semibold">Message</h2>
            <p className="mt-4 whitespace-pre-wrap break-words leading-7 text-slate-200">{enquiry.message}</p>
          </section>
        </div>

        {/* Actions */}
        <div className="space-y-6">
          <section className={cardClass} aria-labelledby="status-heading">
            <h2 id="status-heading" className="text-lg font-semibold">Status</h2>

            <label htmlFor="enquiry-status" className="mt-4 block text-sm text-slate-400">
              Update status
            </label>
            <select
              id="enquiry-status"
              value={selectedStatus}
              onChange={(e) => {
                setSelectedStatus(e.target.value);
                setNotice(null);
              }}
              disabled={saving || deleting}
              className="mt-2 w-full rounded-xl border border-white/10 bg-slate-950 px-4 py-3 text-white outline-none transition focus:border-cyan-400 disabled:opacity-60"
            >
              {ENQUIRY_STATUSES.map((status) => (
                <option key={status.value} value={status.value}>
                  {status.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={saveStatus}
              disabled={!statusChanged || saving || deleting}
              className="mt-4 w-full rounded-lg bg-cyan-500 px-5 py-3 font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-cyan-500"
            >
              {saving ? "Saving..." : "Save status"}
            </button>

            {notice && (
              <p
                role={notice.type === "error" ? "alert" : "status"}
                className={`mt-4 text-sm ${notice.type === "error" ? "text-red-300" : "text-emerald-300"}`}
              >
                {notice.text}
              </p>
            )}
          </section>

          <section className="rounded-2xl border border-red-500/30 bg-red-500/5 p-6" aria-labelledby="danger-heading">
            <h2 id="danger-heading" className="text-lg font-semibold text-red-300">Delete enquiry</h2>
            <p className="mt-2 text-sm text-slate-400">Permanently removes this enquiry. This cannot be undone.</p>
            <button
              ref={deleteTriggerRef}
              type="button"
              onClick={() => setConfirmingDelete(true)}
              aria-haspopup="dialog"
              disabled={saving || deleting}
              className="mt-4 w-full rounded-lg border border-red-500/50 px-5 py-3 font-semibold text-red-300 transition hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Delete permanently
            </button>
          </section>
        </div>
      </div>

      {confirmingDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
          onClick={() => !busy.current && setConfirmingDelete(false)}
        >
          <div
            ref={dialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-dialog-title"
            aria-describedby="delete-dialog-description"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-red-500/30 bg-slate-900 p-6 shadow-2xl outline-none"
          >
            <h2 id="delete-dialog-title" className="text-xl font-bold text-white">
              Delete this enquiry permanently?
            </h2>
            <p id="delete-dialog-description" className="mt-3 text-sm leading-6 text-slate-300">
              The enquiry from <span className="font-semibold text-white">{enquiry.name}</span> will be
              permanently deleted. <span className="font-semibold text-red-300">This cannot be undone.</span>
            </p>

            <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                type="button"
                autoFocus
                onClick={() => setConfirmingDelete(false)}
                disabled={deleting}
                className="rounded-lg border border-white/20 px-5 py-2.5 text-sm font-semibold transition hover:border-white/40 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={deleteEnquiry}
                disabled={deleting}
                className="rounded-lg bg-red-500 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-red-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {deleting ? "Deleting..." : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminEnquiryDetail;
