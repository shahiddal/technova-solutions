import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { adminApi } from "../../api";
import { LoadError, SkeletonGrid } from "../../components/PageStatus";
import EnquiryStatusBadge from "../../components/EnquiryStatusBadge";
import {
  ENQUIRY_STATUSES,
  STATUS_VALUES,
  formatDate,
  isEnquiryList,
  serviceLabel,
} from "../../data/enquiries";

const PAGE_SIZE = 20;
const MAX_PAGE = 10000;
const MAX_SEARCH = 100;
const SEARCH_DELAY_MS = 350;

const FILTERS = [{ value: "", label: "All", countKey: "all" }, ...ENQUIRY_STATUSES.map((s) => ({ ...s, countKey: s.value }))];

// page, status and q live in the URL (shareable, survive refresh and back/forward);
// anything invalid falls back to the default instead of reaching the API
const readParams = (params) => {
  const page = Number(params.get("page"));
  const status = params.get("status");

  return {
    page: Number.isInteger(page) && page >= 1 && page <= MAX_PAGE ? page : 1,
    status: STATUS_VALUES.includes(status) ? status : "",
    q: (params.get("q") || "").trim().slice(0, MAX_SEARCH),
  };
};

const pageButtonClass =
  "rounded-lg border border-white/10 px-4 py-2 text-sm font-semibold transition hover:border-cyan-400 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-white/10 disabled:hover:text-current";

function AdminEnquiries() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { page, status, q } = readParams(searchParams);

  // Last good response (kept on screen while the next one loads) and the state of the latest request
  const [data, setData] = useState(null);
  const [response, setResponse] = useState({ key: null });
  const [reloadKey, setReloadKey] = useState(0);

  const [searchInput, setSearchInput] = useState(q);
  const [syncedQ, setSyncedQ] = useState(q);
  const [flash, setFlash] = useState(location.state?.flash ?? "");

  // q changed from outside the box (back/forward, Clear filters): show it in the box
  if (q !== syncedQ) {
    setSyncedQ(q);
    if (q !== searchInput.trim()) setSearchInput(q);
  }

  const requestKey = JSON.stringify([page, status, q, reloadKey]);
  const loading = response.key !== requestKey;
  const failed = !loading && response.error;

  const updateParams = (changes, replace = false) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [key, value] of Object.entries(changes)) {
          if (!value || (key === "page" && value === 1)) next.delete(key);
          else next.set(key, String(value));
        }
        return next;
      },
      { replace }
    );
  };

  // A one-time message from the detail page (e.g. after a delete); drop it from history
  useEffect(() => {
    if (location.state?.flash) {
      navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
    }
  }, [location, navigate]);

  // Debounced search: typing doesn't fire a request per keystroke or add history entries
  useEffect(() => {
    const next = searchInput.trim().slice(0, MAX_SEARCH);
    if (next === q) return;

    const timer = setTimeout(() => updateParams({ q: next, page: 1 }, true), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
    // updateParams is recreated each render; searchInput and q are what matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput, q]);

  // Each new request aborts the previous one, and only the latest request's result is stored
  useEffect(() => {
    const controller = new AbortController();

    adminApi
      .get("/enquiries", {
        params: { page, limit: PAGE_SIZE, ...(status && { status }), ...(q && { q }) },
        signal: controller.signal,
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!isEnquiryList(res.data)) throw new Error("Unexpected response");
        setData(res.data);
        setResponse({ key: requestKey });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err.response?.status === 401) {
          navigate("/admin/login", { replace: true });
          return;
        }
        setResponse({ key: requestKey, error: true });
      });

    return () => controller.abort();
  }, [page, status, q, requestKey, navigate]);

  // Past the last page (e.g. after deletes): go to the last page that exists
  const totalPages = data?.pagination.totalPages ?? 0;
  useEffect(() => {
    if (!loading && !failed && totalPages > 0 && page > totalPages) {
      updateParams({ page: totalPages }, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, failed, page, totalPages]);

  const retry = () => setReloadKey((key) => key + 1);
  const hasFilters = Boolean(q || status);
  const clearFilters = () => {
    setSearchInput("");
    updateParams({ q: "", status: "", page: 1 });
  };

  const items = data?.data ?? [];
  const { total = 0 } = data?.pagination ?? {};
  const firstShown = total ? (data.pagination.page - 1) * data.pagination.limit + 1 : 0;
  const lastShown = firstShown ? firstShown + items.length - 1 : 0;

  // Detail links remember the current filters for the "Back to Enquiries" link
  const linkState = { from: location.search };

  return (
    <div className="mx-auto max-w-6xl">
      <p className="text-sm font-semibold uppercase tracking-widest text-cyan-400">Inbox</p>
      <h1 className="mt-3 text-3xl font-bold">Enquiries</h1>
      <p className="mt-2 text-sm text-slate-400">
        Enquiries sent through the website contact form, newest first.
      </p>

      {flash && (
        <div
          role="status"
          className="mt-6 flex items-start justify-between gap-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300"
        >
          <span>{flash}</span>
          <button
            type="button"
            onClick={() => setFlash("")}
            className="text-emerald-300/80 transition hover:text-emerald-200"
            aria-label="Dismiss message"
          >
            ✕
          </button>
        </div>
      )}

      {/* Search and status filter */}
      <div className="mt-8 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="relative w-full lg:max-w-sm">
          <label htmlFor="enquiry-search" className="sr-only">
            Search enquiries
          </label>
          <input
            id="enquiry-search"
            type="search"
            value={searchInput}
            maxLength={MAX_SEARCH}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search name, email, company or message"
            autoComplete="off"
            className="w-full rounded-xl border border-white/10 bg-slate-900 px-4 py-3 text-sm text-white outline-none transition placeholder:text-slate-500 focus:border-cyan-400"
          />
        </div>

        <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
          {FILTERS.map((filter) => {
            const active = status === filter.value;
            const count = data?.statusCounts[filter.countKey];

            return (
              <button
                key={filter.label}
                type="button"
                aria-pressed={active}
                onClick={() => updateParams({ status: filter.value, page: 1 })}
                className={`rounded-full border px-3.5 py-1.5 text-sm font-medium transition ${
                  active
                    ? "border-cyan-400 bg-cyan-400/10 text-cyan-300"
                    : "border-white/10 text-slate-300 hover:border-white/30 hover:text-white"
                }`}
              >
                {filter.label}
                {count !== undefined && <span className="ml-1.5 text-xs text-slate-400">{count}</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-6">
        {failed ? (
          <LoadError
            message="We couldn't load enquiries. Please check your connection and try again."
            onRetry={retry}
          />
        ) : !data ? (
          <SkeletonGrid count={5} className="grid gap-3" cardClassName="h-20" />
        ) : items.length === 0 ? (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 px-6 py-14 text-center">
            {hasFilters ? (
              <>
                <p className="font-semibold text-white">No enquiries match your filters.</p>
                <p className="mt-2 text-sm text-slate-400">Try a different search or status.</p>
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-5 rounded-lg border border-white/20 px-5 py-2 text-sm font-semibold transition hover:border-cyan-400 hover:text-cyan-400"
                >
                  Clear filters
                </button>
              </>
            ) : (
              <>
                <p className="font-semibold text-white">No enquiries yet.</p>
                <p className="mt-2 text-sm text-slate-400">
                  New enquiries from the contact form will appear here.
                </p>
              </>
            )}
          </div>
        ) : (
          <div aria-busy={loading} className={`transition-opacity ${loading ? "opacity-60" : ""}`}>
            {/* Desktop: table */}
            <div className="hidden overflow-hidden rounded-2xl border border-slate-800 lg:block">
              <table className="w-full table-fixed text-left text-sm">
                <thead className="bg-slate-900 text-xs uppercase tracking-wider text-slate-400">
                  <tr>
                    <th scope="col" className="w-[22%] px-4 py-3 font-semibold">Name</th>
                    <th scope="col" className="w-[13%] px-4 py-3 font-semibold">Company</th>
                    <th scope="col" className="w-[14%] px-4 py-3 font-semibold">Service</th>
                    <th scope="col" className="px-4 py-3 font-semibold">Message</th>
                    <th scope="col" className="w-[9.5rem] px-4 py-3 font-semibold">Status</th>
                    <th scope="col" className="w-[8.5rem] px-4 py-3 text-right font-semibold">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {items.map((item) => (
                    <tr
                      key={item._id}
                      onClick={() => navigate(`/admin/enquiries/${item._id}`, { state: linkState })}
                      className="cursor-pointer bg-slate-950 align-top transition hover:bg-slate-900/70"
                    >
                      <td className="px-4 py-4">
                        <Link
                          to={`/admin/enquiries/${item._id}`}
                          state={linkState}
                          onClick={(e) => e.stopPropagation()}
                          className="block truncate rounded font-semibold text-white outline-none hover:text-cyan-300 focus-visible:text-cyan-300 focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950"
                        >
                          {item.name}
                        </Link>
                        <p className="mt-0.5 truncate text-slate-400">{item.email}</p>
                      </td>
                      <td className="break-words px-4 py-4 text-slate-300">{item.company || "—"}</td>
                      <td className="break-words px-4 py-4 text-slate-300">{serviceLabel(item.service)}</td>
                      <td className="px-4 py-4 text-slate-400">
                        <p className="line-clamp-2 break-words">{item.messagePreview}</p>
                      </td>
                      <td className="px-4 py-4">
                        <EnquiryStatusBadge status={item.status} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-4 text-right text-slate-400">
                        {formatDate(item.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile and tablet: cards */}
            <ul className="grid gap-3 lg:hidden">
              {items.map((item) => (
                <li key={item._id}>
                  <Link
                    to={`/admin/enquiries/${item._id}`}
                    state={linkState}
                    className="block rounded-2xl border border-slate-800 bg-slate-900 p-4 transition hover:border-cyan-500/40"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-white">{item.name}</p>
                        <p className="truncate text-sm text-slate-400">{item.email}</p>
                      </div>
                      <EnquiryStatusBadge status={item.status} className="shrink-0" />
                    </div>

                    <p className="mt-3 line-clamp-2 break-words text-sm text-slate-400">{item.messagePreview}</p>

                    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                      {item.company && <span>{item.company}</span>}
                      <span>{serviceLabel(item.service)}</span>
                      <span>{formatDate(item.createdAt)}</span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>

            {/* Pagination */}
            <nav
              aria-label="Pagination"
              className="mt-6 flex flex-col items-center justify-between gap-3 sm:flex-row"
            >
              <p className="text-sm text-slate-400" aria-live="polite">
                Showing {firstShown}–{lastShown} of {total} · Page {data.pagination.page} of{" "}
                {Math.max(totalPages, 1)}
              </p>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => updateParams({ page: page - 1 })}
                  disabled={page <= 1 || loading}
                  className={pageButtonClass}
                >
                  ← Previous
                </button>
                <button
                  type="button"
                  onClick={() => updateParams({ page: page + 1 })}
                  disabled={page >= totalPages || loading}
                  className={pageButtonClass}
                >
                  Next →
                </button>
              </div>
            </nav>
          </div>
        )}
      </div>
    </div>
  );
}

export default AdminEnquiries;
