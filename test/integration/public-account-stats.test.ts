import { describe, expect, it, vi } from "vitest";
import { listPublicAccountArticleStats, listPublicAccountArticleStatsBatch } from "../../src/public-account-stats.js";

const COOKIE = "wr_vid=42; wr_skey=session; wr_rt=refresh";

function review(reviewId: string, time: number) {
  return {
    createTime: time,
    subReviews: [
      {
        review: {
          reviewId,
          mpInfo: {
            title: `Article ${reviewId}`,
            mp_name: "Example account",
            content: "Summary",
            originalId: `original-${reviewId}`,
            readNum: 100 + time,
            likeNum: 10 + time,
            time,
          },
        },
      },
    ],
  };
}

describe("public-account article stats", () => {
  it("reads readNum and likeNum and follows the Web cursor", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    fetchImpl
      .mockResolvedValueOnce(
        Response.json({ reviews: Array.from({ length: 10 }, (_, index) => review(`r-${index}`, 20 - index)) }),
      )
      .mockResolvedValueOnce(Response.json({ reviews: [review("r-10", 10)] }));

    const result = await listPublicAccountArticleStats("MP_WXS_42", {
      cookie: COOKIE,
      fetchImpl,
      limit: 11,
    });

    expect(result.articles).toHaveLength(11);
    expect(result.articles[0]).toMatchObject({
      reviewId: "r-0",
      originalId: "original-r-0",
      readCount: 120,
      likeCount: 30,
      accountName: "Example account",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("bookId=MP_WXS_42&offset=0");
    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain("bookId=MP_WXS_42&offset=11");
    const firstInit = fetchImpl.mock.calls[0]?.[1];
    expect(firstInit).toBeDefined();
    expect((firstInit as RequestInit).headers).toMatchObject({ cookie: COOKIE });
  });

  it("handles terminal pages and rejects upstream business errors", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ reviews: [review("r-1", 1)], clearAll: 1 }));
    const first = await listPublicAccountArticleStats("MP_WXS_42", { cookie: COOKIE, fetchImpl });
    expect(first.articles[0]).toMatchObject({ readCount: 101, likeCount: 11 });

    const failure = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ errCode: -2041, errMsg: "verify" }));
    await expect(
      listPublicAccountArticleStats("MP_WXS_42", { cookie: COOKIE, fetchImpl: failure }),
    ).rejects.toMatchObject({
      path: "/web/mp/articles",
      errCode: -2041,
    });
  });

  it("validates the account and cookie before making a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(listPublicAccountArticleStats("book", { cookie: COOKIE, fetchImpl })).rejects.toThrow("accountId");
    await expect(listPublicAccountArticleStats("MP_WXS_42", { cookie: " ", fetchImpl })).rejects.toThrow("cookie");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("deduplicates accounts and bounds concurrent jobs behind one request queue", async () => {
    let active = 0;
    let maximumActive = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      const accountId = new URL(String(input)).searchParams.get("bookId");
      return Response.json({ reviews: [review(`r-${accountId}`, 1)], clearAll: 1 });
    });

    const result = await listPublicAccountArticleStatsBatch(["MP_WXS_1", "MP_WXS_1", "MP_WXS_2", "MP_WXS_3"], {
      cookie: COOKIE,
      concurrency: 2,
      intervalMs: 0,
      fetchImpl,
    });

    expect(result.requestedCount).toBe(3);
    expect(result.completedCount).toBe(3);
    expect(result.items).toHaveLength(3);
    expect(maximumActive).toBeLessThanOrEqual(2);
  });

  it("supports caller-owned checkpoints when resuming a batch", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const accountId = new URL(String(input)).searchParams.get("bookId");
      return Response.json({ reviews: [review(`r-${accountId}`, 1)], clearAll: 1 });
    });
    const progress = vi.fn();

    const result = await listPublicAccountArticleStatsBatch(["MP_WXS_1", "MP_WXS_2"], {
      cookie: COOKIE,
      intervalMs: 0,
      skipAccountIds: ["MP_WXS_1"],
      onProgress: progress,
      fetchImpl,
    });

    expect(result.items.map(({ accountId }) => accountId)).toEqual(["MP_WXS_2"]);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ accountId: "MP_WXS_2", completed: 1, total: 1 }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops scheduling new accounts after a risk-control response", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const accountId = new URL(String(input)).searchParams.get("bookId");
      return accountId === "MP_WXS_1"
        ? Response.json({ errCode: -2041, errMsg: "verify" })
        : Response.json({ reviews: [review(`r-${accountId}`, 1)], clearAll: 1 });
    });

    const result = await listPublicAccountArticleStatsBatch(["MP_WXS_1", "MP_WXS_2", "MP_WXS_3"], {
      cookie: COOKIE,
      concurrency: 1,
      intervalMs: 0,
      fetchImpl,
    });

    expect(result).toMatchObject({ completedCount: 1, stopped: true, stopReason: "risk-control" });
    expect(result.items[0]?.error).toMatchObject({ errCode: -2041 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
