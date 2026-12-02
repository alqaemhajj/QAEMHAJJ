/**
 * Performance & Reliability Guardrails:
 * 1. In-flight request deduplication (prevents duplicate concurrent fetches/mutations for the same key)
 * 2. Client-side table pagination helper for large datasets
 */

const inflightRequests = new Map<string, Promise<unknown>>();

export async function dedupeAsyncRequest<T>(
  key: string,
  executor: () => Promise<T>
): Promise<T> {
  const existing = inflightRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = Promise.resolve()
    .then(() => executor())
    .finally(() => {
      inflightRequests.delete(key);
    });
  inflightRequests.set(key, promise);
  return promise;
}

export function getInflightRequestCount(): number {
  return inflightRequests.size;
}

export interface PaginatedSlice<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

export function paginateList<T>(
  list: T[],
  page: number,
  pageSize: number
): PaginatedSlice<T> {
  const safeSize = Math.max(1, Math.floor(pageSize || 25));
  const totalItems = list.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  const safePage = Math.max(1, Math.min(Math.floor(page || 1), totalPages));
  const startIndex = (safePage - 1) * safeSize;
  const endIndex = Math.min(startIndex + safeSize, totalItems);
  return {
    items: list.slice(startIndex, endIndex),
    page: safePage,
    pageSize: safeSize,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
  };
}
