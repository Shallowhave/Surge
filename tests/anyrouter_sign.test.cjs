const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../Script/anyrouter_sign.js"), "utf8");

// 从脚本里读常量，避免测试与实现各写一份。
function sourceString(name) {
  const line = source.split(String.fromCharCode(10)).find((item) => item.startsWith(`const ${name} = "`));
  assert.ok(line, `脚本里找不到常量 ${name}`);
  return line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
}

const ACCOUNTS_KEY = sourceString("ACCOUNTS_KEY");
const CHALLENGE_COOKIE = sourceString("CHALLENGE_COOKIE");
const LAST_RESULT_KEY = sourceString("LAST_RESULT_KEY");

const REFRESH = "/api/user/auth/refresh";
const CHECKIN = "/api/user/checkin";
const SELF = "/api/user/self";
const STATUS = "/api/status";

// 上游脚本里的固定常量，用于校验动态验证算法是否原样复现。
const WAF_MASK = "3000176000856006061501533003690027800375";
const WAF_PERMUTATION = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23,
  25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17,
  5, 3, 28, 34, 37, 12, 36,
];

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) TestSafari/1.0";
const REFRESH_VALUE = "fake-refresh-101";
const SESSION_VALUE = "fake-session-101";
const NOW = Date.UTC(2030, 0, 1, 1, 0, 0); // 北京时间 2030-01-01 09:00
const NOW_SECONDS = Math.floor(NOW / 1000);

function accounts(list) {
  return { version: 2, accounts: list };
}

function account(overrides = {}) {
  return Object.assign({
    id: 101,
    refresh: REFRESH_VALUE,
    session: SESSION_VALUE,
    userAgent: UA,
    displayName: "tester",
    accessToken: "",
    accessExpiresAt: 0,
  }, overrides);
}

function storeWith(value) {
  const store = new Map();
  if (value !== undefined) store.set(ACCOUNTS_KEY, typeof value === "string" ? value : JSON.stringify(value));
  return store;
}

async function run({ store = new Map(), request, response, replies = [], clock = NOW } = {}) {
  const notifications = [];
  const logs = [];
  const calls = [];
  let doneValue;
  let doneCount = 0;
  let finish;
  const completed = new Promise((resolve) => { finish = resolve; });

  class MockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }

  const client = (method) => (options, callback) => {
    calls.push(Object.assign({ method }, options));
    const next = replies[calls.length - 1];
    if (!next) throw new Error(`测试未配置第 ${calls.length} 个请求`);
    if (next.throw) { callback(next.throw); return; }
    callback(next.error || null, next.response, next.body);
  };

  const context = {
    Date: MockDate,
    console: { log: (...args) => logs.push(args.map(String).join(" ")) },
    $persistentStore: {
      read: (key) => (store.has(key) ? store.get(key) : null),
      write: (value, key) => { store.set(key, value); return true; },
    },
    $notification: { post: (...args) => notifications.push(args) },
    $done: (value) => { doneCount += 1; doneValue = value; finish(); },
    $httpClient: { get: client("GET"), post: client("POST") },
  };
  if (request) context.$request = request;
  // response 与 replies 里的条目同形：{ response, body }，这里拆成 Surge 的两个全局。
  if (response) context.$response = Object.assign({}, response.response, { body: response.body });

  vm.runInNewContext(source, context, { timeout: 2000 });
  await completed;
  assert.equal(doneCount, 1, "$done 必须且只能调用一次");
  return {
    store,
    notifications,
    logs,
    calls,
    doneValue,
    saved: () => JSON.parse(store.get(ACCOUNTS_KEY)),
    notifyText: () => notifications.map((item) => item.join(" | ")).join("\n"),
    notifyTitles: () => notifications.map((item) => String(item[0])),
  };
}

function reply(body, status = 200, headers = {}) {
  return { response: { status, headers }, body: typeof body === "string" ? body : JSON.stringify(body) };
}

function refreshBody({ id = 101, token = "access-101", expiresAt = NOW_SECONDS + 900, name = "tester" } = {}) {
  return {
    success: true,
    data: {
      access_token: token,
      access_expires_at: expiresAt,
      token_type: "Bearer",
      session: { sid: "sid-1", current: true },
      user: { id, display_name: name, quota: 5000000, used_quota: 1250000 },
    },
  };
}

function checkinStateBody({ checkedToday = false, enabled = true, count = 0, records = [] } = {}) {
  return {
    success: true,
    data: {
      enabled,
      max_quota: 25000000,
      min_quota: 25000000,
      stats: { checked_in_today: checkedToday, checkin_count: count, records, total_checkins: count, total_quota: 0 },
    },
  };
}

function checkinBody({ awarded = 25000000, message = "Check-in successful" } = {}) {
  return { success: true, data: { checkin_date: "2030-01-01", quota_awarded: awarded }, message, message_key: message };
}

function selfBody({ id = 101, quota = 5250000, used = 1250000 } = {}) {
  return { success: true, data: { id, display_name: "tester", quota, used_quota: used } };
}

function challengeBody(arg = "0123456789abcdef0123456789abcdef01234567") {
  return `<html><script>var arg1='${arg}';for(var m=[${WAF_PERMUTATION.join(",")}],i=0;i<40;i++);` +
    `document.cookie="${CHALLENGE_COOKIE}";</script></html>`;
}

function expectedChallenge(arg) {
  const shuffled = WAF_PERMUTATION.map((position) => arg[position - 1]).join("");
  let out = "";
  for (let index = 0; index < 40; index += 2) {
    out += (parseInt(shuffled.slice(index, index + 2), 16) ^ parseInt(WAF_MASK.slice(index, index + 2), 16))
      .toString(16).padStart(2, "0");
  }
  return out;
}

// 抓取请求头是 Cookie: a=1; b=2 的字符串，不是对象。
function captureRequest({ url = `${"https://anyrouter.top"}${REFRESH}`, method = "POST", headers = {} } = {}) {
  const base = {
    Cookie: `new_api_has_session=1; new_api_refresh=${REFRESH_VALUE}; session=${SESSION_VALUE}`,
    "User-Agent": UA,
  };
  return { url, method, headers: Object.assign(base, headers) };
}

/* ------------------------------ 抓取凭证 ------------------------------ */

test("刷新接口的响应被校验后保存账号，并取响应轮换的 refresh", async () => {
  const result = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply(refreshBody(), 200, {
      "Set-Cookie": ["new_api_refresh=rotated-1; Path=/api/user/auth; HttpOnly", "new_api_has_session=1; Path=/"],
    }),
  });

  const saved = result.saved();
  assert.equal(saved.version, 2);
  assert.equal(saved.accounts.length, 1);
  assert.equal(saved.accounts[0].id, 101);
  // 响应里轮换的 refresh 优先，避免保存已被服务端作废的旧值。
  assert.equal(saved.accounts[0].refresh, "rotated-1");
  assert.equal(saved.accounts[0].session, SESSION_VALUE);
  assert.equal(saved.accounts[0].userAgent, UA);
  assert.equal(saved.accounts[0].displayName, "tester");
  assert.equal(saved.accounts[0].accessToken, "access-101");

  assert.equal(result.notifications.length, 1);
  assert.match(result.notifyTitles()[0], /成功/);
  assert.match(result.notifyText(), /账号 101/);
});

test("/api/user/self 响应也能补全账号（用于刷新 access_token）", async () => {
  const result = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest({
      url: "https://anyrouter.top" + SELF,
      method: "GET",
      headers: { Authorization: "Bearer new-access-2" },
    }),
    response: reply(selfBody()),
  });
  assert.equal(result.saved().accounts[0].accessToken, "new-access-2");
});

test("缺少 refresh cookie、非 200、非 JSON、ID 异常时都不保存", async () => {
  const noRefresh = await run({
    store: storeWith(),
    request: captureRequest({ headers: { Cookie: "new_api_has_session=1" } }),
    response: reply(refreshBody()),
  });
  assert.equal(noRefresh.store.has(ACCOUNTS_KEY), false);
  assert.equal(noRefresh.notifications.length, 0);

  const failed = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply({ success: false, code: "AUTH_UNAUTHORIZED" }, 401),
  });
  assert.equal(failed.store.has(ACCOUNTS_KEY), false);

  const html = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply("<html>login</html>"),
  });
  assert.equal(html.store.has(ACCOUNTS_KEY), false);

  const badId = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply(refreshBody({ id: 0 })),
  });
  assert.equal(badId.store.has(ACCOUNTS_KEY), false);

  const noUa = await run({
    store: storeWith(),
    request: captureRequest({ headers: { "User-Agent": "" } }),
    response: reply(refreshBody()),
  });
  assert.equal(noUa.store.has(ACCOUNTS_KEY), false);
});

test("同账号覆盖、不同账号追加，超过 10 个报错", async () => {
  const updated = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest(),
    response: reply(refreshBody(), 200, { "Set-Cookie": ["new_api_refresh=rotated-2; Path=/"] }),
  });
  assert.equal(updated.saved().accounts.length, 1);
  assert.equal(updated.saved().accounts[0].refresh, "rotated-2");

  const appended = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest({ headers: { Cookie: "new_api_refresh=second-refresh" } }),
    response: reply(refreshBody({ id: 202 })),
  });
  assert.equal(appended.saved().accounts.length, 2);
  assert.equal(appended.saved().accounts[1].id, 202);

  const full = [];
  for (let index = 0; index < 10; index += 1) full.push(account({ id: 100 + index }));
  const overflow = await run({
    store: storeWith(accounts(full)),
    request: captureRequest({ headers: { Cookie: "new_api_refresh=overflow" } }),
    response: reply(refreshBody({ id: 999 })),
  });
  assert.equal(overflow.saved().accounts.length, 10);
  assert.match(overflow.notifyText(), /最多支持 10 个账号/);
});

test("凭证无变化时不重复保存、不通知", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    request: captureRequest(),
    response: reply(refreshBody()),
  });
  assert.equal(result.notifications.length, 0);
});

/* ------------------------------ 签到主流程 ------------------------------ */

test("未配置账号时给出明确提示", async () => {
  const result = await run({ store: storeWith() });
  assert.equal(result.calls.length, 0);
  assert.match(result.notifyText(), /没有已保存账号/);
});

test("正常签到：续期 → 查状态 → 签到 → 查额度，通知含奖励与合计", async () => {
  const result = await run({
    store: storeWith(accounts([
      account(),
      // 第二个账号已有有效 token，跳过续期，直接查状态。
      account({ id: 202, refresh: "fake-refresh-202", displayName: "second", accessToken: "access-202", accessExpiresAt: NOW_SECONDS + 900 }),
    ])),
    replies: [
      // 账号 101
      reply(refreshBody()),
      reply(checkinStateBody({ checkedToday: false })),
      reply(checkinBody({ awarded: 25000000 })),
      reply(selfBody({ quota: 5250000, used: 1250000 })),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
      // 账号 202（已有有效 token，无需续期）
      reply(checkinStateBody({ checkedToday: true, count: 3 })),
      reply(selfBody({ id: 202, quota: 1250000, used: 500000 })),
    ],
  });

  assert.equal(result.calls.length, 7);
  assert.equal(result.calls[0].url, "https://anyrouter.top" + REFRESH);
  assert.equal(result.calls[0].method, "POST");
  assert.equal(result.calls[0].body, "");
  assert.match(result.calls[0].headers.Cookie, /new_api_refresh=fake-refresh-101/);
  // 续期请求本身不带 Authorization。
  assert.equal(result.calls[0].headers.Authorization, undefined);

  assert.equal(result.calls[1].url, `https://anyrouter.top${CHECKIN}?month=2030-01`);
  assert.equal(result.calls[1].headers.Authorization, "Bearer access-101");
  assert.equal(result.calls[2].url, "https://anyrouter.top" + CHECKIN);
  assert.equal(result.calls[2].method, "POST");
  assert.equal(result.calls[2].body, "");
  assert.equal(result.calls[2].headers.Origin, "https://anyrouter.top");
  // 额度换算接口全流程只请求一次。
  assert.equal(result.calls.filter((call) => call.url.endsWith(STATUS)).length, 1);

  const text = result.notifyText();
  assert.match(text, /成功 1，已签到 1，失败 0/);
  assert.match(text, /账号 101（tester）/);
  assert.match(text, /本次奖励: \$50\.00/); // 25000000 / 500000
  assert.match(text, /\$10\.50/); // 5250000 / 500000
  assert.match(text, /2 个账号合计/);
  assert.match(text, /总额度: \$16\.50/); // (6500000 + 1750000) / 500000
  assert.match(text, /🟡 账号 202（second）/);
});

test("今日已签到不再提交 POST，也不谎报为新签成功", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [
      reply(checkinStateBody({ checkedToday: true, count: 5 })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });
  // 只有状态查询、额度查询、额度配置三个请求，没有 POST /api/user/checkin。
  assert.equal(result.calls.length, 3);
  assert.equal(result.calls.filter((call) => call.method === "POST").length, 0);
  assert.match(result.notifyText(), /已签到 1，失败 0/);
  assert.match(result.notifyText(), /🟡/);
  assert.match(result.notifyText(), /今日已签到/);
});

test("站点关闭签到时明确提示，不提交请求", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [reply(checkinStateBody({ enabled: false }))],
  });
  assert.equal(result.calls.length, 1);
  assert.match(result.notifyText(), /未开启签到活动/);
  assert.match(result.notifyText(), /❌/);
});

test("签到失败与登录失效分别归类，且不泄漏凭证", async () => {
  const canary = "sess-leak-canary-9f9f";
  const rejected = await run({
    store: storeWith(accounts([account({
      refresh: canary,
      accessToken: "access-101",
      accessExpiresAt: NOW_SECONDS + 900,
    })])),
    replies: [
      reply(checkinStateBody({ checkedToday: false })),
      reply({ success: false, message: "checkin disabled" }),
    ],
  });
  assert.match(rejected.notifyText(), /签到失败/);
  assert.match(rejected.notifyText(), /❌ 账号 101/);
  assert.match(rejected.notifyText(), /checkin disabled/);
  assert.equal(rejected.notifyText().indexOf(canary), -1);

  const unauthorized = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [reply({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, 401)],
  });
  assert.match(unauthorized.notifyText(), /HTTP 401/);
  assert.equal(unauthorized.notifyText().indexOf("access-101"), -1);
});

test("access_token 过期时自动续期，并把轮换的 refresh 写回", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "old-token", accessExpiresAt: NOW_SECONDS - 10 })])),
    replies: [
      reply(refreshBody({ token: "fresh-token" }), 200, { "Set-Cookie": ["new_api_refresh=rotated-9; Path=/"] }),
      reply(checkinStateBody({ checkedToday: true })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });

  assert.equal(result.calls[0].url, "https://anyrouter.top" + REFRESH);
  assert.match(result.calls[0].headers.Cookie, /new_api_refresh=fake-refresh-101/);
  // 后续请求用新 token，且带上轮换后的 refresh。
  assert.equal(result.calls[1].headers.Authorization, "Bearer fresh-token");
  assert.match(result.calls[1].headers.Cookie, /new_api_refresh=rotated-9/);
  assert.equal(result.saved().accounts[0].refresh, "rotated-9");
  assert.equal(result.saved().accounts[0].accessToken, "fresh-token");
});

test("已有有效 token 时不调用续期接口", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 600 })])),
    replies: [
      reply(checkinStateBody({ checkedToday: true })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });
  assert.equal(result.calls.filter((call) => call.url.endsWith(REFRESH)).length, 0);
});

test("遇到动态验证时先解出 cookie 再重试", async () => {
  const arg = "abcdef0123456789abcdef0123456789abcdef01";
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [
      reply(challengeBody(arg)),
      reply(checkinStateBody({ checkedToday: true })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });

  assert.equal(result.calls.length, 4);
  assert.match(result.calls[1].headers.Cookie, new RegExp(`${CHALLENGE_COOKIE}=${expectedChallenge(arg)}`));
  assert.match(result.notifyText(), /今日已签到/);
});

test("动态验证格式变化时明确报错，不盲发请求", async () => {
  const bad = `<html><script>var arg1='zzz';for(var m=[1,2,3],i=0;i<3;i++);document.cookie="${CHALLENGE_COOKIE}";</script></html>`;
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [reply(bad)],
  });
  assert.equal(result.calls.length, 1);
  assert.match(result.notifyText(), /动态验证格式异常/);
  assert.match(result.notifyText(), /请更新脚本/);
});

test("动态验证重试次数用尽后报错，不无限重试", async () => {
  const arg = "0123456789abcdef0123456789abcdef01234567";
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [reply(challengeBody(arg)), reply(challengeBody(arg)), reply(challengeBody(arg))],
  });
  assert.equal(result.calls.length, 3);
  assert.match(result.notifyText(), /动态验证失败：重试已达上限/);
});

test("签到 POST 超时后用状态接口复核，不误报失败", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [
      reply(checkinStateBody({ checkedToday: false })),
      // POST 超时：结果未知
      { error: { message: "HTTP request timeout" } },
      // 复核：其实已经签上了
      reply(checkinStateBody({ checkedToday: true, count: 1 })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });
  const text = result.notifyText();
  assert.match(text, /签到已确认/);
  assert.match(text, /🟡/);
  assert.doesNotMatch(text, /❌/);
  assert.match(text, /剩余额度/);
});

test("签到结果写入最近一次记录，供 BoxJS 回看", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [
      reply(checkinStateBody({ checkedToday: false })),
      reply(checkinBody({ awarded: 12500000 })),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });
  const record = JSON.parse(result.store.get(LAST_RESULT_KEY));
  assert.equal(record.state, "签到成功");
  assert.match(record.at, /^2030-01-01 09:00$/);
  assert.equal(record.accounts.length, 1);
  assert.equal(record.accounts[0].kind, "success");
  assert.equal(record.accounts[0].awarded, 12500000);
  assert.equal(record.accounts[0].quota.remaining, 5250000);
});

test("额度接口失败只影响额度展示，签到结论仍然保留", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [
      reply(checkinStateBody({ checkedToday: false })),
      reply(checkinBody()),
      reply(selfBody()),
      reply({ success: true, data: {} }),
    ],
  });
  assert.match(result.notifyText(), /签到成功/);
  assert.match(result.notifyText(), /额度查询失败/);
});

test("网络错误不抛出未处理异常，按失败账号通知", async () => {
  const result = await run({
    store: storeWith(accounts([account({ accessToken: "access-101", accessExpiresAt: NOW_SECONDS + 900 })])),
    replies: [{ error: { code: "ENOTFOUND", message: "lookup failed" } }],
  });
  assert.match(result.notifyText(), /网络请求失败/);
  assert.match(result.notifyText(), /结果未确认/);
  assert.match(result.notifyText(), /❌ 账号 101/);
});

test("旧版 v1 凭证提示重新抓取，损坏 JSON 提示检查 BoxJS", async () => {
  const legacy = await run({ store: storeWith('{"version":1,"accounts":[]}') });
  assert.match(legacy.notifyText(), /旧版凭证/);
  assert.match(legacy.notifyText(), /重新登录抓取/);
  assert.equal(legacy.calls.length, 0);

  const notJson = await run({ store: storeWith("not-json") });
  assert.match(notJson.notifyText(), /账号存储格式无效/);

  const duplicate = await run({ store: storeWith(accounts([account(), account()])) });
  assert.match(duplicate.notifyText(), /无效或重复账号/);
});

test("http-request 触发时直接放行，不改写请求", async () => {
  const result = await run({
    request: { url: "https://anyrouter.top" + CHECKIN, method: "GET", headers: {} },
  });
  assert.equal(result.calls.length, 0);
  assert.equal(result.notifications.length, 0);
  assert.equal(result.doneValue && Object.keys(result.doneValue).length, 0);
});
