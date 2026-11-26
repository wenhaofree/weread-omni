import { afterEach, describe, expect, it, vi } from "vitest";
import type { BookInfo, ReviewSingleResponse } from "../../src/api/types.js";
import { createProgram, runCli } from "../../src/cli.js";
import { AuthError, WeReadApiError } from "../../src/errors.js";
import { inspectPublicAccountArticle } from "../../src/public-accounts.js";

const SHORT_URL = "https://mp.weixin.qq.com/s/example";
const BIZ = "MzU2MDYzMjgyMQ==";
const BIZ_NUMERIC = "3560632821";
const ACCOUNT_ID = `MP_WXS_${BIZ_NUMERIC}`;
const REVIEW_ID = `${ACCOUNT_ID}_CX8HeQxdVXq97RxeY3n60g`;
const LONG_URL = `https://mp.weixin.qq.com/s?__biz=MzU2MDYzMjgyMQ%3D%3D&mid=2247495310&idx=1&sn=b7c5d46309bf3c40a574c8843ef141d5&scene=45#rd`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createClient(overrides?: {
  bookInfo?: BookInfo & { readerLink?: string; coverBoxInfo?: { mp_avatar?: string } };
  review?: ReviewSingleResponse;
}) {
  return {
    book: {
      info: vi.fn(
        async (): Promise<BookInfo & { readerLink?: string; coverBoxInfo?: { mp_avatar?: string } }> =>
          overrides?.bookInfo ?? {
            bookId: ACCOUNT_ID,
            title: "Python面试官+",
            intro: "大厂全栈开发，分享编程经验和技术干货",
            cover: "https://wx.qlogo.cn/mmhead/example/0",
            deepLink: "https://weread.qq.com/book-detail?type=1&v=example",
            readerLink: "https://weread.qq.com/web/mp/reader/example",
          },
      ),
    },
    publicAccounts: {
      resolveArticle: vi.fn(async (url: string) => ({ url, reviewId: REVIEW_ID })),
    },
    review: {
      single: vi.fn(
        async (): Promise<ReviewSingleResponse> =>
          overrides?.review ?? {
            review: {
              reviewId: REVIEW_ID,
              bookId: "",
              createTime: 1_700_000_000,
              mpInfo: {
                title: "示例文章标题",
                mp_name: "Python面试官+",
                avatar: "https://wx.qlogo.cn/mmhead/fallback/0",
                doc_url: "https://mp.weixin.qq.com/s?__biz=MzU2MDYzMjgyMQ==&mid=2247495310&idx=1&sn=example",
                time: 1_700_000_000,
              },
            },
          },
      ),
    },
  };
}

function sink() {
  const chunks: string[] = [];
  return { write: (chunk: string) => chunks.push(chunk), read: () => chunks.join("") };
}

describe("inspect public account from article URL", () => {
  it("inspects account and article metadata from a URL with __biz without hitting mp.weixin.qq.com", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = createClient();

    const result = await inspectPublicAccountArticle(client, LONG_URL);

    expect(fetch).not.toHaveBeenCalled();
    expect(client.book.info).toHaveBeenCalledWith(ACCOUNT_ID, { signal: undefined });
    expect(result).toEqual({
      inputUrl:
        "https://mp.weixin.qq.com/s?__biz=MzU2MDYzMjgyMQ%3D%3D&mid=2247495310&idx=1&sn=b7c5d46309bf3c40a574c8843ef141d5&scene=45",
      source: "biz+resolve-article",
      account: {
        accountId: ACCOUNT_ID,
        biz: BIZ,
        bizNumericId: BIZ_NUMERIC,
        name: "Python面试官+",
        intro: "大厂全栈开发，分享编程经验和技术干货",
        avatar: "https://wx.qlogo.cn/mmhead/example/0",
        deepLink: "https://weread.qq.com/book-detail?type=1&v=example",
        readerLink: "https://weread.qq.com/web/mp/reader/example",
        entitySubject: null,
        entitySubjectAvailable: false,
      },
      article: {
        reviewId: REVIEW_ID,
        title: "示例文章标题",
        url: "https://mp.weixin.qq.com/s?__biz=MzU2MDYzMjgyMQ==&mid=2247495310&idx=1&sn=example",
        publishedAt: "2023-11-14T22:13:20.000Z",
      },
      diagnostics: [],
    });
  });

  it("derives accountId and __biz for short URLs via resolveArticle", async () => {
    const client = createClient();
    const result = await inspectPublicAccountArticle(client, `${SHORT_URL}#rd`);

    expect(client.publicAccounts.resolveArticle).toHaveBeenCalledWith(SHORT_URL, { signal: undefined });
    expect(client.book.info).toHaveBeenCalledWith(ACCOUNT_ID, { signal: undefined });
    expect(result.source).toBe("resolve-article");
    expect(result.account).toMatchObject({
      accountId: ACCOUNT_ID,
      biz: BIZ,
      bizNumericId: BIZ_NUMERIC,
      name: "Python面试官+",
    });
  });

  it("resolves accountId from review.bookId when reviewId is opaque", async () => {
    const client = createClient({
      review: {
        review: {
          reviewId: "opaque-review-1",
          bookId: ACCOUNT_ID,
          mpInfo: { title: "Opaque", mp_name: "Python面试官+" },
        },
      },
    });
    client.publicAccounts.resolveArticle.mockResolvedValue({ url: SHORT_URL, reviewId: "opaque-review-1" });

    const result = await inspectPublicAccountArticle(client, SHORT_URL);
    expect(client.book.info).toHaveBeenCalledWith(ACCOUNT_ID, { signal: undefined });
    expect(result.account.accountId).toBe(ACCOUNT_ID);
    expect(result.account.biz).toBe(BIZ);
  });

  it.each([
    "http://mp.weixin.qq.com/s/example",
    "https://example.com/s/article",
    "https://user:pass@mp.weixin.qq.com/s/example",
  ])("rejects unsafe input before calling WeRead: %s", async (url) => {
    const client = createClient();
    await expect(inspectPublicAccountArticle(client, url)).rejects.toThrow("article source");
    expect(client.publicAccounts.resolveArticle).not.toHaveBeenCalled();
    expect(client.book.info).not.toHaveBeenCalled();
  });

  it("falls back to __biz and book.info when article resolution fails for a __biz URL", async () => {
    const client = createClient();
    client.publicAccounts.resolveArticle.mockRejectedValue(new Error("upstream error: access_token=FAKE_TOKEN_SECRET"));

    const result = await inspectPublicAccountArticle(client, LONG_URL);
    expect(result.source).toBe("biz");
    expect(result.account.accountId).toBe(ACCOUNT_ID);
    expect(result.account.name).toBe("Python面试官+");
    expect(result.article).toEqual({ reviewId: null, title: null, url: null, publishedAt: null });
    expect(result.diagnostics[0]?.code).toBe("ARTICLE_UNAVAILABLE");
    expect(result.diagnostics[0]?.message).toContain("access_token=[REDACTED]");
  });

  it("falls back to review mpInfo when book.info fails with a non-auth error", async () => {
    const client = createClient();
    client.book.info.mockRejectedValue(new WeReadApiError("not found", { path: "/book/info", status: 404 }));

    const result = await inspectPublicAccountArticle(client, SHORT_URL);
    expect(result.account.name).toBe("Python面试官+");
    expect(result.account.avatar).toBe("https://wx.qlogo.cn/mmhead/fallback/0");
    expect(result.diagnostics[0]?.code).toBe("ARTICLE_UNAVAILABLE");
  });

  it("propagates authentication failures without falling back", async () => {
    const client = createClient();
    client.publicAccounts.resolveArticle.mockRejectedValue(new AuthError("invalid session"));
    await expect(inspectPublicAccountArticle(client, LONG_URL)).rejects.toThrow("invalid session");
    expect(client.book.info).not.toHaveBeenCalled();
  });

  it("runs via CLI in both JSON and human-readable modes", async () => {
    const client = createClient();
    const jsonOut = sink();
    const jsonErr = sink();
    const jsonCode = await runCli(["node", "weread-omni", "--json", "public-accounts", "inspect-article", LONG_URL], {
      stores: [{ name: "default", backend: "eink", client }],
      store: "default",
      stdout: jsonOut,
      stderr: jsonErr,
      env: { WEREAD_READONLY: "1" },
    });
    expect(jsonCode).toBe(0);
    expect(jsonErr.read()).toBe("");
    expect(JSON.parse(jsonOut.read())).toMatchObject({
      account: {
        accountId: ACCOUNT_ID,
        name: "Python面试官+",
        entitySubject: null,
        entitySubjectAvailable: false,
      },
    });

    const textOut = sink();
    const textCode = await runCli(["node", "weread-omni", "public-accounts", "inspect-article", LONG_URL], {
      stores: [{ name: "default", backend: "eink", client }],
      store: "default",
      stdout: textOut,
      stderr: sink(),
    });
    expect(textCode).toBe(0);
    expect(textOut.read()).toContain("Python面试官+");
    expect(textOut.read()).toContain(ACCOUNT_ID);
    expect(textOut.read()).toContain("账号主体");
  });

  it("hides inspect-article when book.info is unavailable on the configured store", () => {
    const program = createProgram({
      stores: [
        {
          name: "default",
          backend: "eink",
          client: {
            publicAccounts: { resolveArticle: vi.fn() },
            review: { single: vi.fn() },
          },
        },
      ],
    });
    expect(
      program.commands
        .find((command) => command.name() === "public-accounts")
        ?.commands.some((command) => command.name() === "inspect-article"),
    ).not.toBe(true);
  });
});
