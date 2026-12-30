import Link from "next/link";

import styles from "./integrations.module.css";

interface PaginationProps {
  path: string;
  offset: number;
  limit: number;
  count: number;
  hasMore: boolean;
  label: string;
}

export function Pagination({
  path,
  offset,
  limit,
  count,
  hasMore,
  label,
}: PaginationProps) {
  const previous = Math.max(0, offset - limit);
  const next = offset + limit;

  if (offset === 0 && !hasMore) {
    return null;
  }

  return (
    <nav className={styles.pagination} aria-label={label}>
      <div>
        {offset > 0 && (
          <Link href={`${path}?offset=${previous}`} prefetch={false}>
            ← Previous
          </Link>
        )}
      </div>

      <span className={styles.muted}>
        {count > 0 ? `${offset + 1}–${offset + count}` : "No results"}
      </span>

      <div>
        {hasMore && next <= 100000 && (
          <Link href={`${path}?offset=${next}`} prefetch={false}>
            Next →
          </Link>
        )}
      </div>
    </nav>
  );
}
