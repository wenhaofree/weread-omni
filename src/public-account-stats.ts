import { abortableDelay } from "./api/signal.js";
import { TransportError, WeReadApiError } from "./errors.js";

const ACCOUNT_ID = /^MP_WXS_\d+$/;
const WEB_MP_PATH = "/web/mp/articles";
const WEB_MP_URL = "https://weread.qq.com";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const UPSTREAM_PAGE_SIZE = 10;
const DEFAULT_BATCH_CONCURRENCY = 1;
const MAX_BATCH_CONCURRENCY = 3;
const DEFAULT_BATCH_INTERVAL_MS = 1_500;
const MAX_BATCH_INTERVAL_MS = 60_000;
const WEB_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

export interface PublicAccountArticleStats {
  reviewId: string | null;
  originalId: string | null;
  title: string;
  accountName: string | null;
  summary: string | null;
  readCount: number | null;
  likeCount: number | null;
  publishedAt: number | null;
}

export interface PublicAccountArticleStatsOptions {
  /** A user-authorized WeRead Web cookie string. Never log or commit it. */
  cookie: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PublicAccountArticleStatsResult {
  accountId: string;
  articles: PublicAccountArticleStats[];
  requestedOffset: number;
  observedAt: string;
}

export interface PublicAccountArticleStatsBatchProgress {
  accountId: string;
  completed: number;
  total: number;
  item: PublicAccountArticleStatsBatchItem;
}

export interface PublicAccountArticleStatsBatchError {
  message: string;
  status: number | null;
  errCode: number | null;
}

export interface PublicAccountArticleStatsBatchItem {
  accountId: string;
  result: PublicAccountArticleStatsResult | null;
  error: PublicAccountArticleStatsBatchError | null;
}

export interface PublicAccountArticleStatsBatchOptions extends PublicAccountArticleStatsOptions {
  /** Maximum simultaneous account jobs. Keep this low; the default is one. */
  concurrency?: number;
  /** Minimum delay between Web request starts across the whole batch. */
  intervalMs?: number;
  /** Account IDs already persisted by the caller and safe to skip when resuming a batch. */
  skipAccountIds?: readonly string[];
  onProgress?: (progress: PublicAccountArticleStatsBatchProgress) => void | Promise<void>;
}

export interface PublicAccountArticleStatsBatchResult {
  items: PublicAccountArticleStatsBatchItem[];
  requestedCount: number;
  completedCount: number;
  stopped: boolean;
  stopReason: "risk-control" | "aborted" | null;
}

interface WebArticleResponse {
  reviews?: unknown;
  clearAll?: unknown;
  errCode?: unknown;
  errMsg?: unknown;
}

const integer = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
};

const optionalNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const optionalString = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function checkedLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return limit;
}

function checkedOffset(value: number | undefined): number {
  const offset = value ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("offset must be a non-negative integer");
  return offset;
}

function checkedConcurrency(value: number | undefined): number {
  const concurrency = value ?? DEFAULT_BATCH_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new RangeError(`concurrency must be an integer from 1 to ${MAX_BATCH_CONCURRENCY}`);
  }
  return concurrency;
}

function checkedInterval(value: number | undefined): number {
  const interval = value ?? DEFAULT_BATCH_INTERVAL_MS;
  if (!Number.isSafeInteger(interval) || interval < 0 || interval > MAX_BATCH_INTERVAL_MS) {
    throw new RangeError(`intervalMs must be an integer from 0 to ${MAX_BATCH_INTERVAL_MS}`);
  }
  return interval;
}

function validateCookie(cookie: string): void {
  if (!cookie.trim()) throw new TypeError("cookie must not be blank");
}

function validateAccountId(accountId: string): void {
  if (!ACCOUNT_ID.test(accountId)) throw new TypeError("accountId must match MP_WXS_<digits>");
}

function batchError(error: unknown): PublicAccountArticleStatsBatchError {
  return {
    message: error instanceof Error ? error.message : String(error),
    status: error instanceof WeReadApiError ? error.status : null,
    errCode: error instanceof WeReadApiError ? (error.errCode ?? null) : null,
  };
}

function stopsBatch(error: unknown): boolean {
  return error instanceof WeReadApiError && ([401, 403, 429].includes(error.status) || error.errCode === -2041);
}

class RequestGate {
  #nextAt = 0;
  #tail = Promise.resolve();

  constructor(private readonly intervalMs: number) {}

  async wait(signal: AbortSignal | undefined): Promise<void> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const delay = this.#nextAt - Date.now();
      if (delay > 0) await abortableDelay(delay, "Web article stats request interval", signal);
      this.#nextAt = Date.now() + this.intervalMs;
    } finally {
      release();
    }
  }
}

interface StatsRequestOptions {
  requestGate?: RequestGate;
}

function articleFrom(value: unknown): PublicAccountArticleStats | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const review = (value as { review?: unknown }).review;
  if (review === null || typeof review !== "object" || Array.isArray(review)) return undefined;
  const mpInfo = (review as { mpInfo?: unknown }).mpInfo;
  if (mpInfo === null || typeof mpInfo !== "object" || Array.isArray(mpInfo)) return undefined;
  const info = mpInfo as Record<string, unknown>;
  const title = optionalString(info.title);
  if (title === null) return undefined;
  const reviewId = optionalString((review as Record<string, unknown>).reviewId);
  return {
    reviewId,
    originalId: optionalString(info.originalId),
    title,
    accountName: optionalString(info.mp_name),
    summary: optionalString(info.content),
    readCount: optionalNumber(info.readNum),
    likeCount: optionalNumber(info.likeNum),
    publishedAt: optionalNumber(info.time) ?? optionalNumber((value as Record<string, unknown>).createTime),
  };
}

function responseError(body: WebArticleResponse, status: number): WeReadApiError | undefined {
  const code = integer(body.errCode);
  if (code === undefined || code === 0) return undefined;
  const message = typeof body.errMsg === "string" && body.errMsg ? body.errMsg : "request rejected";
  return new WeReadApiError(`web ${WEB_MP_PATH}: ${message}`, { path: WEB_MP_PATH, status, errCode: code });
}

async function fetchPage(
  accountId: string,
  offset: number,
  options: Required<Pick<PublicAccountArticleStatsOptions, "cookie" | "fetchImpl" | "timeoutMs">> &
    Pick<PublicAccountArticleStatsOptions, "signal"> &
    StatsRequestOptions,
): Promise<{ reviews: unknown[]; clearAll: boolean; createTimes: number[] }> {
  const url = new URL(WEB_MP_PATH, WEB_MP_URL);
  url.searchParams.set("bookId", accountId);
  url.searchParams.set("offset", String(offset));
  await options.requestGate?.wait(options.signal);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await options.fetchImpl(url, {
      headers: {
        accept: "application/json, text/plain, */*",
        cookie: options.cookie,
        referer: `${WEB_MP_URL}/`,
        "user-agent": WEB_USER_AGENT,
      },
      redirect: "error",
      signal,
    });
  } catch (cause) {
    throw new TransportError(`web ${WEB_MP_PATH}: request failed`, { cause });
  }
  let body: WebArticleResponse;
  try {
    body = (await response.json()) as WebArticleResponse;
  } catch (cause) {
    throw new WeReadApiError(`web ${WEB_MP_PATH}: invalid JSON response`, {
      path: WEB_MP_PATH,
      status: response.status,
      cause,
    });
  }
  const failure = responseError(body, response.status);
  if (failure) throw failure;
  if (!response.ok) {
    throw new WeReadApiError(`web ${WEB_MP_PATH}: HTTP ${response.status}`, {
      path: WEB_MP_PATH,
      status: response.status,
    });
  }
  if (!Array.isArray(body.reviews)) {
    throw new WeReadApiError(`web ${WEB_MP_PATH}: reviews is not an array`, {
      path: WEB_MP_PATH,
      status: response.status,
    });
  }
  return {
    reviews: body.reviews,
    clearAll: body.clearAll === true || body.clearAll === 1 || body.clearAll === "1",
    createTimes: body.reviews.flatMap((review) => {
      if (review === null || typeof review !== "object" || Array.isArray(review)) return [];
      const time = optionalNumber((review as Record<string, unknown>).createTime);
      return time === null ? [] : [time];
    }),
  };
}

/** Read publisher-facing article metrics from WeRead's Web MP list endpoint. */
export async function listPublicAccountArticleStats(
  accountId: string,
  options: PublicAccountArticleStatsOptions,
): Promise<PublicAccountArticleStatsResult> {
  return listPublicAccountArticleStatsInternal(accountId, options);
}

async function listPublicAccountArticleStatsInternal(
  accountId: string,
  options: PublicAccountArticleStatsOptions,
  requestGate?: RequestGate,
): Promise<PublicAccountArticleStatsResult> {
  validateAccountId(accountId);
  validateCookie(options.cookie);
  const limit = checkedLimit(options.limit);
  let offset = checkedOffset(options.offset);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("timeoutMs must be positive");

  const articles: PublicAccountArticleStats[] = [];
  const seen = new Set<string>();
  const seenOffsets = new Set<number>();
  const requestedOffset = offset;
  while (articles.length < limit && !seenOffsets.has(offset)) {
    seenOffsets.add(offset);
    const page = await fetchPage(accountId, offset, {
      cookie: options.cookie,
      fetchImpl,
      timeoutMs,
      signal: options.signal,
      requestGate,
    });
    for (const item of page.reviews) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const subReviews = (item as { subReviews?: unknown }).subReviews;
      if (!Array.isArray(subReviews)) continue;
      for (const subReview of subReviews) {
        const article = articleFrom(subReview);
        if (!article) continue;
        const key = article.reviewId ?? article.originalId ?? `${article.title}:${article.publishedAt ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        articles.push(article);
        if (articles.length >= limit) break;
      }
      if (articles.length >= limit) break;
    }
    if (page.clearAll || page.reviews.length < UPSTREAM_PAGE_SIZE || page.createTimes.length === 0) break;
    const nextOffset = Math.min(...page.createTimes);
    if (!Number.isSafeInteger(nextOffset) || (offset > 0 && nextOffset >= offset)) break;
    offset = nextOffset;
  }
  return {
    accountId,
    articles: articles.slice(0, limit),
    requestedOffset,
    observedAt: new Date().toISOString(),
  };
}

/** Run multiple account jobs through one bounded, rate-limited Web request queue. */
export async function listPublicAccountArticleStatsBatch(
  accountIds: readonly string[],
  options: PublicAccountArticleStatsBatchOptions,
): Promise<PublicAccountArticleStatsBatchResult> {
  validateCookie(options.cookie);
  const uniqueAccountIds = [...new Set(accountIds)];
  if (uniqueAccountIds.length === 0) throw new RangeError("accountIds must not be empty");
  for (const accountId of uniqueAccountIds) validateAccountId(accountId);
  const skipped = new Set(options.skipAccountIds ?? []);
  for (const accountId of skipped) validateAccountId(accountId);
  const pendingAccountIds = uniqueAccountIds.filter((accountId) => !skipped.has(accountId));
  const limit = checkedLimit(options.limit);
  const offset = checkedOffset(options.offset);
  const concurrency = checkedConcurrency(options.concurrency);
  const intervalMs = checkedInterval(options.intervalMs);
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("timeoutMs must be positive");

  const requestGate = new RequestGate(intervalMs);
  const items = new Array<PublicAccountArticleStatsBatchItem | undefined>(pendingAccountIds.length);
  let nextIndex = 0;
  let completedCount = 0;
  let stopped = false;
  let stopReason: PublicAccountArticleStatsBatchResult["stopReason"] = null;

  const worker = async (): Promise<void> => {
    while (!stopped && nextIndex < pendingAccountIds.length) {
      if (options.signal?.aborted) {
        stopped = true;
        stopReason = "aborted";
        return;
      }
      const index = nextIndex++;
      const accountId = pendingAccountIds[index] as string;
      let item: PublicAccountArticleStatsBatchItem;
      try {
        const result = await listPublicAccountArticleStatsInternal(
          accountId,
          { ...options, limit, offset, timeoutMs },
          requestGate,
        );
        item = { accountId, result, error: null };
      } catch (error) {
        item = { accountId, result: null, error: batchError(error) };
        if (stopsBatch(error)) {
          stopped = true;
          stopReason = "risk-control";
        } else if (options.signal?.aborted) {
          stopped = true;
          stopReason = "aborted";
        }
      }
      items[index] = item;
      completedCount += 1;
      await options.onProgress?.({
        accountId,
        completed: completedCount,
        total: pendingAccountIds.length,
        item,
      });
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, pendingAccountIds.length) }, () => worker()));
  return {
    items: items.filter((item): item is PublicAccountArticleStatsBatchItem => item !== undefined),
    requestedCount: uniqueAccountIds.length,
    completedCount,
    stopped,
    stopReason,
  };
}
