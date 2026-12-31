import { useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "../icons";

// Header of one Copilot page section, in the style of the Integrations panes.
export function PaneHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1 basis-60">
        <h2 tabIndex={-1} className="text-base text-foreground outline-none">
          {title}
        </h2>
        {description && (
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground/80">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}

// A titled block inside a section.
export function Block({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <div>
        <h3 className="text-xs font-semibold tracking-tight text-foreground">{title}</h3>
        {description && (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/80">{description}</p>
        )}
      </div>
      {children}
    </section>
  );
}

// One page of a long list. The page is clamped, so removing the last row of a page shows the one before.
export function usePaged<T>(items: T[], pageSize: number) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(page, pages - 1);
  return {
    rows: items.slice(current * pageSize, (current + 1) * pageSize),
    page: current,
    pages,
    setPage,
    total: items.length,
    pageSize,
  };
}

// "9–16 of 40" with previous/next; renders nothing for a single page.
export function Pager({
  page,
  pages,
  setPage,
  total,
  pageSize,
  label,
}: {
  page: number;
  pages: number;
  setPage: (p: number) => void;
  total: number;
  pageSize: number;
  label: string;
}) {
  if (pages <= 1) return null;
  const from = page * pageSize + 1;
  const to = Math.min(total, (page + 1) * pageSize);
  return (
    <nav
      aria-label={`${label} pages`}
      className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground dark:border-border-subtle/50"
    >
      <span className="tabular-nums">
        {from}–{to} of {total}
      </span>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          aria-label="Previous page"
          disabled={page === 0}
          onClick={() => setPage(page - 1)}
          className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-foreground/6 hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
        >
          <ChevronLeft size={13} />
        </button>
        <span className="min-w-10 text-center tabular-nums">
          {page + 1} / {pages}
        </span>
        <button
          type="button"
          aria-label="Next page"
          disabled={page >= pages - 1}
          onClick={() => setPage(page + 1)}
          className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-foreground/6 hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
        >
          <ChevronRight size={13} />
        </button>
      </div>
    </nav>
  );
}
