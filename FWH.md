# weread-omni 本地使用说明

本文说明如何从当前源码运行 `weread-omni`，并获取公众号文章阅读量。

## 适用范围

`public-accounts article-stats` 是当前源码新增的命令。已经安装的旧版全局包可能没有这个命令，因此本文统一使用仓库里的本地启动器：

```bash
./bin/weread-omni.js
```

不要在未构建或修改源码后未重新构建的情况下运行这个启动器。

## 1. 安装依赖并构建

在仓库根目录执行：

```bash
npm ci --ignore-scripts
npm run build
```

为了简化后续命令，可以设置一个 shell 变量：

```bash
CLI='./bin/weread-omni.js'
```

先确认当前命令确实来自源码目录：

```bash
$CLI public-accounts article-stats --help
```

以后源码发生变化，重新执行：

```bash
npm run build
```

## 2. 登录微信读书

```bash
$CLI login --json
```

这个命令使用微信扫码登录。终端会显示二维码和登录状态，不需要输入用户名或密码。
登录后检查状态：

```bash
$CLI doctor --json
```

如果使用多个账号，可以指定账号别名：

```bash
$CLI --account work login --json
$CLI --account work doctor --json
```

如果看到 `login:`、`Login incorrect` 或用户名密码提示，说明调用的不是当前源码启动器。
不要执行旧的全局命令，直接使用：

```bash
./bin/weread-omni.js login --json
```

## 3. 搜索公众号

公众号使用搜索范围 `--scope 2`：

```bash
$CLI search books "公众号名称" --scope 2 --json
```

从结果中找到公众号 ID。ID 格式通常是：

```text
MP_WXS_1234567890
MP_WXS_2390745668
```

设置变量，后续命令可以直接复用：

```bash
ACCOUNT_ID=MP_WXS_2390745668
```

`public-accounts articles` 可以查看公众号文章列表，但不保证返回阅读量：

```bash
$CLI public-accounts articles "$ACCOUNT_ID" --count 20 --json
```

### 按文章链接反查公众号信息

如果手头只有微信文章链接（长链接或短链接都可以），可以直接反查所属公众号的 `MP_WXS_<数字>` ID、名称、简介、头像和微信读书主页链接，无需先搜名称，也不需要 `WEREAD_WEB_COOKIE`：

```bash
ARTICLE_URL='https://mp.weixin.qq.com/s?__biz=MzU2MDYzMjgyMQ%3D%3D&mid=2247495310&idx=1&sn=b7c5d46309bf3c40a574c8843ef141d5&scene=45&poc_token=HO4VCGujv0cXnLuD7cBau8kvwn9hkNf1epLH_63k'

$CLI public-accounts inspect-article "$ARTICLE_URL" --json
```

提取 `accountId`，直接接续查询文章列表或阅读量：

```bash
ACCOUNT_ID=$($CLI public-accounts inspect-article "$ARTICLE_URL" --json | jq -r '.account.accountId')
$CLI public-accounts articles "$ACCOUNT_ID" --count 20 --json
```

该命令只请求微信读书接口，不直接访问 `mp.weixin.qq.com` 原文页，也不会返回微信工商注册意义上的“账号主体”（`account.entitySubject` 固定为 `null`）。

## 4. 设置微信读书 Web Cookie

阅读量来自微信读书 Web 端，需要一个已经登录 `weread.qq.com` 的浏览器会话。
从浏览器请求中复制 Cookie，并设置到当前 shell：

参考接口：https://weread.qq.com/web/book/underlines?bookId=33641196&chapterUid=25
- https://weread.qq.com/i/hera/chlog



```bash
export WEREAD_WEB_COOKIE='wr_vid=...; wr_skey=...; wr_rt=...'
export WEREAD_WEB_COOKIE='pgv_pvid=3623941098; _clck=3573746822|1|gb0|0; wr_gid=220687196; wr_fp=1068309316; wr_vid=27656795; wr_ql=0; wr_rt=web%40WwD2qqgoc9UzHRx3EBy_AL; wr_localvid=3c032f8071a6025b3c05a73; wr_gender=1; wr_skey=iag9n2KJ; wr_pf=undefined; wr_name=momo%20; wr_avatar=https%3A%2F%2Fthirdwx.qlogo.cn%2Fmmopen%2Fvi_32%2FajNVdqHZLLDUMoH4BosetrprPI2jkf7jQB2zqia0EYLampSR5n19ibiaBZPEGFueRcjSia42hTYCibcOYMbqDBj2e9A%2F132'
```

也可以保存到 `.env`。项目不会自动加载 `.env`，执行命令前需要手动加载：

```bash
chmod 600 .env
set -a
source .env
set +a
```

`.env` 内容示例：

```bash
WEREAD_WEB_COOKIE='wr_vid=...; wr_skey=...; wr_rt=...'
```

二维码登录和 Web Cookie 是两套认证信息：

- 二维码登录：用于搜索公众号和调用微信读书移动端接口。
- Web Cookie：用于获取文章阅读量和点赞量。

## 5. 获取文章阅读量

```bash
$CLI public-accounts article-stats "$ACCOUNT_ID" \
  --limit 20 \
  --json
```

保存为 JSON 文件：

```bash
$CLI public-accounts article-stats "$ACCOUNT_ID" \
  --limit 100 \
  --json > article-stats.json
```

查看主要字段：

```bash
jq '.articles[] | {
  title,
  readCount,
  likeCount,
  publishedAt
}' article-stats.json
```

返回结果中的重要字段：

| 字段 | 说明 |
| --- | --- |
| `accountId` | 公众号 ID |
| `articles` | 文章统计列表 |
| `articles[].title` | 文章标题 |
| `articles[].readCount` | 阅读量 |
| `articles[].likeCount` | 点赞量 |
| `articles[].originalId` | 公众号文章原始 ID |
| `articles[].publishedAt` | 发布时间，通常为 Unix 毫秒时间戳 |
| `observedAt` | 本次抓取时间 |

`--limit` 默认是 `20`，最大是 `100`。`--offset` 用于指定 Web 接口的起始游标：

```bash
$CLI public-accounts article-stats "$ACCOUNT_ID" \
  --offset 0 \
  --limit 20 \
  --json
```

## 6. 批量获取多个公众号

批量场景建议使用 SDK 的批量接口。默认并发数是 `1`，整个批次共用请求间隔；最多允许 `3` 个并发任务，避免调用方直接创建无限并发。

```ts
import { listPublicAccountArticleStatsBatch } from "weread-omni";

const result = await listPublicAccountArticleStatsBatch(
  ["MP_WXS_1001", "MP_WXS_1002", "MP_WXS_1003"],
  {
    cookie: process.env.WEREAD_WEB_COOKIE!,
    limit: 20,
    concurrency: 1,
    intervalMs: 1500,
    onProgress: ({ accountId, completed, total }) => {
      console.error(`${completed}/${total} ${accountId}`);
    },
  },
);
```

批量结果中的 `stopped: true` 表示任务提前停止。`stopReason: "risk-control"` 表示遇到 401、403、429 或 `-2041` 验证错误，应该暂停任务并检查 Cookie，不要立即重试。
`onProgress` 会在每个账号完成后返回完整结果，调用方可以把结果落盘；下次把已经成功保存的账号传给 `skipAccountIds`，实现断点续跑。

CLI 也支持批量查询：

```bash
$CLI public-accounts article-stats-batch \
  MP_WXS_1001 MP_WXS_1002 MP_WXS_1003 \
  --limit 20 \
  --concurrency 1 \
  --interval-ms 1500 \
  --json
```

## 7. 可选：注册为全局命令

如果不想每次输入 `./bin/weread-omni.js`，可以在构建后执行：

```bash
npm link
```

之后可以使用：

```bash
weread-omni public-accounts article-stats "$ACCOUNT_ID" --limit 20 --json
```

源码修改后仍要重新构建：

```bash
npm run build
```

## 常见问题

### 找不到 `article-stats`

通常是调用了旧版全局包。确认使用的是：

```bash
./bin/weread-omni.js public-accounts article-stats --help
```

或者重新执行：

```bash
npm run build
npm link
```

### 提示 `WEREAD_WEB_COOKIE is required`

当前 shell 没有 Cookie。重新执行：

```bash
export WEREAD_WEB_COOKIE='wr_vid=...; wr_skey=...; wr_rt=...'
```

### 返回验证、风控或请求失败

Cookie 可能已经过期，也可能触发了微信读书 Web 端风控。该接口使用非公开 Web 会话，不会绕过验证码或 JavaScript 验证。

## 安全注意事项

- 只使用自己的微信读书账号和浏览器 Cookie。
- 不要把 Cookie 提交到 Git，也不要粘贴到公开日志中。
- `.env` 建议保持 `0600` 权限。
- 阅读量是接口抓取时看到的数值，不保证实时或长期稳定。
