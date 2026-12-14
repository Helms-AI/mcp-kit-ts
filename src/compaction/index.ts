export const DEFAULT_MIN_BUDGET_BYTES = 1024;
export const DEFAULT_MAX_BUDGET_BYTES = 65_536;

export interface BudgetBounds {
  readonly minBytes?: number;
  readonly maxBytes?: number;
}

export interface CompactListOptions {
  readonly budgetBytes: number;
  readonly cursor?: number;
}

export interface CompactedListResult<T> {
  readonly items: readonly T[];
  readonly totalCount: number;
  readonly returnedCount: number;
  readonly truncated: boolean;
  readonly byteSize: number;
  readonly nextCursor?: number;
}

export interface CompactedTextResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly byteSize: number;
}

const encoder = new TextEncoder();

export function measureBytes(value: unknown): number {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return encoder.encode(serialized).length;
}

export function clampBudget(requestedBytes: number, bounds?: BudgetBounds): number {
  const min = bounds?.minBytes ?? DEFAULT_MIN_BUDGET_BYTES;
  const max = bounds?.maxBytes ?? DEFAULT_MAX_BUDGET_BYTES;
  if (!Number.isFinite(requestedBytes) || requestedBytes < min) {
    return min;
  }
  if (requestedBytes > max) {
    return max;
  }
  return Math.floor(requestedBytes);
}

export function compactList<T>(
  allItems: readonly T[],
  options: CompactListOptions,
): CompactedListResult<T> {
  const start = Math.max(0, options.cursor ?? 0);
  const budget = Math.max(2, Math.floor(options.budgetBytes));
  const kept: T[] = [];
  let currentBytes = 2; // "[]"

  for (let i = start; i < allItems.length; i += 1) {
    const item = allItems[i] as T;
    const itemBytes = measureBytes(item) + (kept.length > 0 ? 1 : 0);
    if (currentBytes + itemBytes > budget) {
      return {
        items: kept,
        totalCount: allItems.length,
        returnedCount: kept.length,
        truncated: true,
        byteSize: currentBytes,
        nextCursor: i,
      };
    }
    kept.push(item);
    currentBytes += itemBytes;
  }

  return {
    items: kept,
    totalCount: allItems.length,
    returnedCount: kept.length,
    truncated: false,
    byteSize: currentBytes,
  };
}

export function compactText(
  text: string,
  budgetBytes: number,
  ellipsis = "...",
): CompactedTextResult {
  const originalBytes = measureBytes(text);
  const budget = Math.max(0, Math.floor(budgetBytes));
  if (originalBytes <= budget) {
    return {
      text,
      truncated: false,
      originalBytes,
      byteSize: originalBytes,
    };
  }

  const ellipsisBytes = measureBytes(ellipsis);
  if (budget <= ellipsisBytes) {
    const sliced = ellipsis.slice(0, budget);
    return {
      text: sliced,
      truncated: true,
      originalBytes,
      byteSize: measureBytes(sliced),
    };
  }

  const target = budget - ellipsisBytes;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measureBytes(text.slice(0, mid)) <= target) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  const result = `${text.slice(0, low)}${ellipsis}`;
  return {
    text: result,
    truncated: true,
    originalBytes,
    byteSize: measureBytes(result),
  };
}
