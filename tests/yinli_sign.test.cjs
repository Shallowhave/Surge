const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../Script/yinli_sign.js"), "utf8");
const STATE_KEY = "shallowhave_yinli_state";
const PLAZAS_KEY = "shallowhave_yinli_plazas";

const PLAZA = "G002Z008C0010"; // 龙城万科里，唯一已知开启签到活动的商场
const OTHER_PLAZA = "G001Z003C0002"; // 抓包里的另一个商场（深圳印力中心，status=N）
const BANTIAN = "G002Z008C0006"; // 坂田万科广场（另一个有签到活动的商场）
const MEMBER = "134680196343653635";
const PHONE = "13800138000";

// 2026-11-29 实机抓包的请求头（脱敏），抓取规则应只保留白名单内的字段。
const HAR_HEADERS = {
  Host: "crm.scpgroup.com.cn",
  Connection: "keep-alive",
  "Content-Length": "99",
  plazaCode: PLAZA,
  appid: "wxeee2a26f00bc7701",
  appType: "0",
  title: "%E5%8D%B0%E4%BA%AB%E6%98%9F",
  openId: "o-1U348g-XAxzx-3L8lcCR9YuXA4",
  plazzaCode: PLAZA,
  shopId: "",
  vUnionCode: "U001",
  version: "20261126153040",
  type: "0",
  nonce: "46a10223",
  sign: "7ded32e0a95d21318fcf6d31b48381fe5a36f6f3fe30affa014dafde66d3fe9d",
  token: "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.test.token",
  orgCode: PLAZA,
  timestamp: "1795922253107",
  sysType: "0",
  memberId: MEMBER,
  "content-type": "application/json",
  phoneNumber: PHONE,
  userId: "",
  Cookie: "test-cookie-value",
  "User-Agent": "TEST-UA",
  Referer: "https://servicewechat.com/wxeee2a26f00bc7701/700/page-frame.html",
};

function state(overrides = {}) {
  return Object.assign(
    {
      token: "test-token-value",
      memberId: MEMBER,
      phoneNumber: PHONE,
      plazaCode: PLAZA,
      headers: { "content-type": "application/json", appid: "wxeee2a26f00bc7701", appType: "0", version: "20261126153040" },
      capturedAt: "2026-11-29T03:00:00.000Z",
      version: "1.0.0",
    },
    overrides
  );
}

function json(body, status = 200, headers = {}) {
  return { response: { status, headers }, body: JSON.stringify(Object.assign({ status }, body)) };
}

// 生成一个 payload 里带 exp 的假 JWT（脚本只用第二段解过期时间）。
function makeToken(expSeconds) {
  const payload = Buffer.from(JSON.stringify({ memberId: MEMBER, iat: expSeconds - 86400, exp: expSeconds })).toString(
    "base64url"
  );
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}

function rulesReply({ isSign = "N", status = "Y", point = 5 } = {}) {
  return json({ message: "请求成功", data: { plazaCode: PLAZA, status, point, isSign } });
}

function memberReply(points, plazaName = "深圳印力中心") {
  return json({ message: "请求成功", data: { points, plazaName } });
}

function signReply(body, status = 200) {
  return json(body, status);
}

async function run({
  store = new Map(),
  request,
  replies = [],
  plazas = PLAZA,
  plazaNames = {},
  clock = Date.UTC(2026, 10, 29, 3, 0, 0),
} = {}) {
  const notifications = [];
  const logs = [];
  const calls = [];
  const plazaInfoCalls = [];
  const keys = plazas ? { [PLAZAS_KEY]: plazas } : {};
  let doneCount = 0;
  let finish;
  const completed = new Promise((resolve) => { finish = resolve; });

  class MockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }

  const context = {
    Date: MockDate,
    console: { log: (line) => logs.push(String(line)) },
    $persistentStore: {
      read: (key) => (keys[key] !== undefined ? keys[key] : store.has(key) ? store.get(key) : null),
      write: (value, key) => { store.set(key, value); return true; },
    },
    $notification: { post: (...args) => notifications.push(args) },
    $done: (value) => { doneCount += 1; finish(value); },
    $httpClient: {
      get: (options, callback) => {
        // 商场名称查询自动应答，不占用 replies 序号，避免每个用例都要为它排队。
        if (options.url.indexOf("/square/plazaInfo") >= 0) {
          plazaInfoCalls.push(options.url);
          const code = decodeURIComponent(String(options.url).split("plazaCode=")[1] || "");
          const data = { plazaCode: code, plazaName: plazaNames[code] || "测试商场" };
          callback(null, { status: 200 }, JSON.stringify({ status: 200, message: "请求成功", data }));
          return;
        }
        calls.push(options);
        const reply = replies[calls.length - 1];
        if (!reply) throw new Error(`测试未配置第 ${calls.length} 个请求：${options.url}`);
        callback(reply.error || null, reply.response, reply.body);
      },
      post: (options, callback) => {
        calls.push(options);
        const reply = replies[calls.length - 1];
        if (!reply) throw new Error(`测试未配置第 ${calls.length} 个请求：${options.url}`);
        callback(reply.error || null, reply.response, reply.body);
      },
    },
  };
  if (request) context.$request = request;

  vm.runInNewContext(source, context, { timeout: 1000 });
  await completed;
  assert.equal(doneCount, 1, "$done 必须且只能调用一次");
  return { store, notifications, logs, calls, plazaInfoCalls, saved: () => JSON.parse(store.get(STATE_KEY)) };
}

function captureRequest(headers = HAR_HEADERS, url = `https://crm.scpgroup.com.cn/yinli-minapp/api/v1/member?phoneNumber=${PHONE}`) {
  return { url, method: "GET", headers: Object.assign({}, headers) };
}

/* ------------------------------ 抓取 ------------------------------ */

test("抓取：保存 token/会员/商场，丢掉签名、时间戳与 Cookie", async () => {
  const result = await run({ request: captureRequest() });
  const saved = result.saved();

  assert.equal(saved.token, HAR_HEADERS.token);
  assert.equal(saved.memberId, MEMBER);
  assert.equal(saved.phoneNumber, PHONE);
  assert.equal(saved.plazaCode, PLAZA);
  assert.equal(saved.headers.token, undefined);
  assert.equal(saved.headers.sign, undefined);
  assert.equal(saved.headers.nonce, undefined);
  assert.equal(saved.headers.timestamp, undefined);
  assert.equal(saved.headers.Cookie, undefined);
  assert.equal(saved.headers["Content-Length"], undefined);
  assert.equal(saved.headers["User-Agent"], "TEST-UA");
  assert.deepEqual(saved.plazas, [PLAZA]);
  assert.equal(result.notifications.length, 1);
  assert.equal(result.notifications[0][1], "已获取凭证");
  assert.deepEqual(result.calls, []);
});

test("抓取：没有 token 的请求直接放行，不写库", async () => {
  const headers = Object.assign({}, HAR_HEADERS);
  delete headers.token;
  const result = await run({ request: captureRequest(headers) });
  assert.equal(result.store.has(STATE_KEY), false);
  assert.equal(result.notifications.length, 0);
});

test("抓取：只有 token 没有会员参数时不写库", async () => {
  const headers = Object.assign({}, HAR_HEADERS, { memberId: "", phoneNumber: "" });
  delete headers.plazaCode;
  delete headers.plazzaCode;
  const result = await run({
    request: captureRequest(headers, "https://crm.scpgroup.com.cn/yinli-minapp/api/v1/index/template"),
  });
  assert.equal(result.store.has(STATE_KEY), false);
});

test("抓取：凭证无变化时不重复通知", async () => {
  const store = new Map([[STATE_KEY, JSON.stringify(state({ token: HAR_HEADERS.token }))]]);
  const result = await run({ store, request: captureRequest() });
  assert.equal(result.notifications.length, 0);
  assert.equal(result.saved().token, HAR_HEADERS.token);
});

test("抓取：更换账号会通知", async () => {
  const store = new Map([[STATE_KEY, JSON.stringify(state({ token: "old-token", memberId: "999999" }))]]);
  const result = await run({ store, request: captureRequest() });
  assert.equal(result.notifications.length, 1);
  assert.equal(result.saved().token, HAR_HEADERS.token);
  assert.equal(result.saved().memberId, MEMBER);
});

test("抓取：并发请求带来更旧的 token 时静默丢弃，不覆盖新 token", async () => {
  const fresh = makeToken(Math.floor(Date.UTC(2026, 11, 2, 0, 0, 0) / 1000));
  const stale = makeToken(Math.floor(Date.UTC(2026, 10, 30, 0, 0, 0) / 1000));
  const store = new Map([
    [STATE_KEY, JSON.stringify(state({ token: fresh, tokenExp: Date.UTC(2026, 11, 2, 0, 0, 0) }))],
  ]);
  const headers = Object.assign({}, HAR_HEADERS, { token: stale });
  const result = await run({ store, request: captureRequest(headers) });
  assert.equal(result.saved().token, fresh, "旧 token 不能覆盖新 token");
  assert.equal(result.notifications.length, 0, "并发带来的旧 token 不应通知");
});

test("抓取：token 更新但 10 分钟内已通知过，不再重复推送", async () => {
  const older = makeToken(Math.floor(Date.UTC(2026, 10, 30, 0, 0, 0) / 1000));
  const newer = makeToken(Math.floor(Date.UTC(2026, 11, 2, 0, 0, 0) / 1000));
  const store = new Map([
    [
      STATE_KEY,
      JSON.stringify(
        state({
          token: older,
          tokenExp: Date.UTC(2026, 10, 30, 0, 0, 0),
          notifiedAt: Date.UTC(2026, 10, 29, 2, 55, 0), // 5 分钟前刚通知过
        })
      ),
    ],
  ]);
  const headers = Object.assign({}, HAR_HEADERS, { token: newer });
  const result = await run({ store, request: captureRequest(headers) });
  assert.equal(result.saved().token, newer, "新 token 仍然要落库");
  assert.equal(result.notifications.length, 0, "冷却期内不推送");
});


/* ------------------------------ token 过期 ------------------------------ */

test("token 已过期：本地直接拦下，不再打接口", async () => {
  const expiredToken = makeToken(Math.floor(Date.UTC(2026, 10, 29, 2, 0, 0) / 1000)); // 早于 clock
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state({ token: expiredToken }))]]),
    replies: [],
  });
  assert.deepEqual(result.calls, [], "token 过期后不应再发任何请求");
  assert.equal(result.notifications.length, 1);
  assert.equal(result.notifications[0][1], "token 已过期");
  assert.match(result.notifications[0][2], /打开印享星小程序/);
});

test("服务端返回 100002：判过期而不是泛泛的失效", async () => {
  const fresh = makeToken(Math.floor(clockSeconds() + 20 * 3600));
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state({ token: fresh, tokenExp: clockSeconds() * 1000 + 20 * 3600000 }))]]),
    replies: [
      { response: { status: 200 }, body: JSON.stringify({ message: "token已过期", status: 100002, data: null }) },
    ],
  });
  assert.equal(result.calls.length, 1, "续期报过期后应立刻收工");
  assert.equal(result.notifications[0][1], "token 已过期");
  assert.match(result.notifications[0][2], /100002|已过期/);
});

test("响应头下发新 token 时自动跟随", async () => {
  const oldToken = makeToken(Math.floor(Date.UTC(2026, 10, 29, 20, 0, 0) / 1000));
  const newToken = makeToken(Math.floor(Date.UTC(2026, 11, 2, 20, 0, 0) / 1000));
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state({ token: oldToken, tokenExp: Date.UTC(2026, 10, 29, 20, 0, 0) }))]]),
    replies: [
      json({ message: "OK", data: true }, 200, { token: newToken }),
      rulesReply({ isSign: "Y" }),
      memberReply(133),
    ],
  });
  assert.equal(result.saved().token, newToken, "应改用响应头里的新 token");
  assert.equal(result.saved().tokenExp, Date.UTC(2026, 11, 2, 20, 0, 0));
  assert.equal(result.notifications[0][1], "今日已签到");
});

function clockSeconds() {
  return Math.floor(Date.UTC(2026, 10, 29, 3, 0, 0) / 1000);
}

/* ------------------------------ token 保活 ------------------------------ */

test("当天已签且 token 还久：0 请求退出", async () => {
  const future = Math.floor(Date.UTC(2026, 10, 30, 3, 0, 0) / 1000) + 20 * 3600;
  const result = await run({
    store: new Map([
      [
        STATE_KEY,
        JSON.stringify(
          state({ token: makeToken(future), tokenExp: future * 1000, lastSignDate: "2026-11-29", lastCheck: true })
        ),
      ],
    ]),
    replies: [],
  });
  assert.deepEqual(result.calls, []);
  assert.equal(result.notifications.length, 0);
});

test("当天已签但 token 快过期：只发一次续期，并从 set-cookie 里接住新 token", async () => {
  const oldExp = Math.floor(Date.UTC(2026, 10, 29, 3, 0, 0) / 1000) + 3600; // 1 小时后过期
  const newExp = Math.floor(Date.UTC(2026, 10, 30, 5, 0, 0) / 1000); // 24 小时后的新 token
  const result = await run({
    store: new Map([
      [
        STATE_KEY,
        JSON.stringify(
          state({ token: makeToken(oldExp), tokenExp: oldExp * 1000, lastSignDate: "2026-11-29", lastCheck: true })
        ),
      ],
    ]),
    replies: [
      json({ message: "OK", data: true }, 200, {
        "set-cookie": `sid=abc; Path=/; HttpOnly, token=${makeToken(newExp)}; Path=/`,
      }),
    ],
  });

  assert.equal(result.calls.length, 1, "只应有续期这一个请求，不能打签到接口");
  assert.match(result.calls[0].url, /authorizations\?memberId=.*refreshFlag=1/);
  assert.equal(result.saved().token, makeToken(newExp), "set-cookie 里的新 token 应落库");
  assert.equal(result.saved().tokenExp, newExp * 1000);
  assert.equal(result.notifications[0][1], "token 已自动续期");
});

test("当天已签、token 已过期：静默退出，不发请求也不打扰", async () => {
  const past = Math.floor(Date.UTC(2026, 10, 29, 1, 0, 0) / 1000);
  const result = await run({
    store: new Map([
      [
        STATE_KEY,
        JSON.stringify(
          state({ token: makeToken(past), tokenExp: past * 1000, lastSignDate: "2026-11-29", lastCheck: true })
        ),
      ],
    ]),
    replies: [],
  });
  assert.deepEqual(result.calls, []);
  assert.equal(result.notifications.length, 0, "今天已签到，token 过期不该再推通知");
});

test("set-cookie 里没有 JWT 时不误判为新 token", async () => {
  const oldExp = Math.floor(Date.UTC(2026, 10, 29, 3, 0, 0) / 1000) + 3600;
  const result = await run({
    store: new Map([
      [
        STATE_KEY,
        JSON.stringify(
          state({ token: makeToken(oldExp), tokenExp: oldExp * 1000, lastSignDate: "2026-11-29", lastCheck: true })
        ),
      ],
    ]),
    replies: [json({ message: "OK", data: true }, 200, { "set-cookie": "SESSION=xyz; Path=/; HttpOnly" })],
  });
  assert.equal(result.saved().token, makeToken(oldExp), "token 不应被改动");
  // 2026-12-05 证实这是 Max-Age=1800 的会话 cookie，不是 token：不推通知，只落库诊断
  assert.equal(result.notifications.length, 0, "没换到 token 就不该打扰用户");
  assert.match(result.saved().lastSetCookie, /SESSION=xyz/);
});

/* ------------------------------ 商场选择 ------------------------------ */

test("默认只签龙城万科里（不配置候选时不探别的商场）", async () => {
  const result = await run({
    plazas: "", // 不配置候选列表 → 内置默认只有龙城万科里
    store: new Map([[STATE_KEY, JSON.stringify(state({ plazaCode: OTHER_PLAZA }))]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "Y", point: 5 }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y", status: "Y", point: null }),
      memberReply(133),
    ],
  });

  const ruleCalls = result.calls.filter((call) => call.url.indexOf("/signDay/rules") >= 0);
  assert.equal(ruleCalls.length, 2, "签到前探 1 次 + 签到后复查 1 次");
  ruleCalls.forEach((call) => assert.equal(call.headers.plazaCode, PLAZA));
  assert.equal(result.notifications[0][1], "签到成功 ✅");
  assert.match(result.notifications[0][2], /积分 133（\+5）/);
  assert.equal(result.notifications[0][2].indexOf("签到成功"), -1, "正文不应重复标题结论");
});

test("配置两个候选时比较奖励，签积分多的", async () => {
  const result = await run({
    plazas: "龙城万科里,坂田万科广场",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "Y", point: 5 }),
      rulesReply({ isSign: "N", status: "Y", point: 10 }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y", status: "Y", point: null }),
      memberReply(138),
    ],
  });

  const sign = result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0)[0];
  assert.equal(sign.headers.plazaCode, BANTIAN);
  assert.equal(sign.headers.orgCode, BANTIAN);
  assert.match(result.notifications[0][2], /积分 138（\+10）/);
  assert.match(result.logs.join("\n"), /奖励10/);
});

test("只配坂田万科广场时就只探它，不会混入抓包商场", async () => {
  const result = await run({
    plazas: "坂田万科广场",
    store: new Map([[STATE_KEY, JSON.stringify(state({ plazaCode: OTHER_PLAZA, plazas: [OTHER_PLAZA] }))]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "Y", point: 10 }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y", point: null }),
      memberReply(138),
    ],
  });
  const ruleCalls = result.calls.filter((call) => call.url.indexOf("/signDay/rules") >= 0);
  assert.equal(ruleCalls.length, 2);
  assert.equal(ruleCalls[0].headers.plazaCode, BANTIAN);
  assert.equal(result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0)[0].headers.plazaCode, BANTIAN);
});

test("奖励相同时按候选顺序取第一个", async () => {
  const result = await run({
    plazas: "",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "Y", point: 5 }),
      rulesReply({ isSign: "N", status: "Y", point: 5 }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y", point: null }),
      memberReply(133),
    ],
  });
  const sign = result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0)[0];
  assert.equal(sign.headers.plazaCode, PLAZA);
});

test("任一候选商场已签到：立刻停止探测，也不再提交", async () => {
  const result = await run({
    plazas: "",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [json({ message: "OK", data: true }), rulesReply({ isSign: "Y" }), memberReply(133)],
  });
  assert.equal(result.calls.length, 3, "已签到不应继续探第二个商场，也不应提交");
  assert.equal(result.notifications[0][1], "今日已签到");
});

test("所有候选商场都没活动：退回第一个候选仍然提交", async () => {
  const result = await run({
    plazas: "龙城万科里,坂田万科广场",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "N", point: null }),
      rulesReply({ isSign: "N", status: "N", point: null }),
      memberReply(128),
      signReply({ message: "请勿重复签到", status: -2, data: null }),
    ],
  });
  const sign = result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0)[0];
  assert.equal(sign.headers.plazaCode, PLAZA);
  assert.equal(result.notifications[0][1], "今日已签到");
});

/* ------------------------------ 定时签到 ------------------------------ */

test("今天已签到：直接退出，一个请求都不发", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state({ lastSignDate: "2026-11-29", lastCheck: true }))]]),
    replies: [],
  });
  assert.deepEqual(result.calls, []);
  assert.equal(result.notifications.length, 0, "已签到的重复运行不应推送");
});

test("缺少凭证：不发请求，给出操作指引", async () => {
  const result = await run({});
  assert.deepEqual(result.calls, []);
  assert.equal(result.notifications.length, 1);
  assert.equal(result.notifications[0][1], "缺少凭证");
});

test("缺少商场参数视为缺少凭证", async () => {
  const result = await run({ store: new Map([[STATE_KEY, JSON.stringify(state({ plazaCode: "" }))]]) });
  assert.deepEqual(result.calls, []);
  assert.equal(result.notifications[0][1], "缺少凭证");
});

test("今日已签到：只查状态，不提交签到", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [json({ message: "OK", data: true }), rulesReply({ isSign: "Y" }), memberReply(133)],
  });

  assert.equal(result.calls.length, 3);
  assert.equal(result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0).length, 0, "已签到不应再 POST 签到接口");
  assert.equal(result.notifications[0][1], "今日已签到");
  assert.match(result.notifications[0][2], /测试商场/);
});

test("未签到：空 body 提交 → 复查已签 → 报签到成功并算积分差值", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }), // token 续期
      rulesReply({ isSign: "N" }), // 签到前
      memberReply(128), // 签到前积分
      signReply({ message: "请求成功", data: "签到成功" }), // 签到
      rulesReply({ isSign: "Y", point: null }), // 复查
      memberReply(133), // 签到后积分
    ],
  });

  assert.equal(result.calls.length, 6);
  const sign = result.calls[3];
  assert.match(sign.url, /\/yinli-minapp\/api\/v1\/signDay\/sign\?memberId=134680196343653635$/);
  assert.equal(sign.body, undefined, "签到请求必须不带 body，否则会被判 100001 非法请求");
  assert.equal(sign.headers.token, "test-token-value");
  assert.equal(sign.headers.memberId, MEMBER);
  assert.equal(sign.headers.phoneNumber, PHONE);
  assert.equal(sign.headers.appType, "0");
  assert.equal(sign.headers.plazaCode, PLAZA);
  assert.equal(sign.headers.plazzaCode, PLAZA);
  assert.match(result.calls[2].url, /\/yinli-minapp\/api\/v1\/member\?phoneNumber=/);

  assert.equal(result.notifications[0][1], "签到成功 ✅");
  assert.match(result.notifications[0][2], /积分 133（\+5）/);
  assert.equal(result.saved().lastSignDate, "2026-11-29");
  assert.equal(result.saved().lastCheck, true);
});

test("服务端回「请勿重复签到」：报今日已签到，且不再复查", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N" }),
      memberReply(133),
      signReply({ message: "请勿重复签到", status: -2, data: null }, 200),
    ],
  });
  assert.equal(result.calls.length, 4, "已重复签到不应再发复查请求");
  assert.equal(result.notifications[0][1], "今日已签到");
});

test("状态查不到时仍然提交（宁多签不漏签）", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      { response: { status: 500 }, body: "<html>gateway error</html>" },
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y" }),
      memberReply(133),
    ],
  });
  assert.equal(result.calls.length, 6);
  assert.equal(result.notifications[0][1], "签到成功 ✅");
});

test("提交成功但复查仍未签：报签到未确认，不谎报成功", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N" }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "N" }),
      memberReply(128),
    ],
  });
  assert.equal(result.notifications[0][1], "签到未确认");
  assert.match(result.notifications[0][2], /状态复查仍未签到/);
});

test("100001：判定 token 失效并提示重新抓取", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N" }),
      memberReply(128),
      signReply({ message: "非法请求", status: 100001, data: null }),
    ],
  });
  assert.equal(result.notifications[0][1], "签到失败");
  assert.match(result.notifications[0][2], /token 已失效/);
});

test("操作太频繁：判定限流并提示稍后重试，不误报 token 失效", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N" }),
      memberReply(128),
      json({ message: "操作太频繁，请稍后再试", status: 500, data: null }, 500),
    ],
  });
  assert.equal(result.notifications[0][1], "签到失败");
  assert.match(result.notifications[0][2], /服务端限流/);
  assert.match(result.notifications[0][2], /过一会儿再手动运行/);
  assert.equal(/token 已失效/.test(result.notifications[0][2]), false);
});

test("303：判定商场参数缺失", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N" }),
      memberReply(128),
      signReply({ message: "签到异常", status: 303, data: null }),
    ],
  });
  assert.equal(result.notifications[0][1], "签到失败");
  assert.match(result.notifications[0][2], /plazaCode/);
});

test("网络失败：报签到失败并带上原因", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      { error: "The request timed out." },
      { error: "The request timed out." },
      { error: "The request timed out." },
      { error: "The request timed out." },
    ],
  });
  assert.equal(result.notifications[0][1], "签到失败");
  assert.match(result.notifications[0][2], /The request timed out/);
});

test("候选商场支持填名称：坂田万科广场 → G002Z008C0006", async () => {
  const result = await run({
    plazas: "坂田万科广场",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [json({ message: "OK", data: true }), rulesReply({ isSign: "Y" }), memberReply(133)],
  });
  assert.equal(result.calls[1].headers.plazaCode, BANTIAN);
  assert.equal(result.notifications[0][1], "今日已签到");
});

test("候选商场支持名称反查：用 state.plazaNames 里见过的商场名", async () => {
  const result = await run({
    plazas: "深圳壹海城one mall",
    store: new Map([[STATE_KEY, JSON.stringify(state({ plazaNames: { G002Z008C0009: "深圳壹海城one mall" } }))]]),
    replies: [json({ message: "OK", data: true }), rulesReply({ isSign: "Y" }), memberReply(133)],
  });
  assert.equal(result.calls[1].headers.plazaCode, "G002Z008C0009");
});

test("候选商场可用逗号混填名称与代码", async () => {
  const result = await run({
    plazas: "龙城万科里,G002Z008C0006,G001Z003C0002",
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "N", status: "N", point: null }),
      rulesReply({ isSign: "N", status: "N", point: null }),
      rulesReply({ isSign: "N", status: "Y", point: 8 }),
      memberReply(128),
      signReply({ message: "请求成功", data: "签到成功" }),
      rulesReply({ isSign: "Y", point: null }),
      memberReply(136),
    ],
  });
  const sign = result.calls.filter((call) => call.url.indexOf("/signDay/sign") >= 0)[0];
  assert.equal(sign.headers.plazaCode, OTHER_PLAZA);
});

test("自定义候选列表：BoxJS 配了就只探这些商场", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state())]]),
    plazas: "OVERRIDE_PLAZA",
    replies: [
      json({ message: "OK", data: true }),
      rulesReply({ isSign: "Y" }),
      memberReply(133),
    ],
  });
  assert.equal(result.calls[1].headers.plazaCode, "OVERRIDE_PLAZA");
  assert.equal(result.calls[1].headers.plazzacode, undefined);
  assert.equal(result.calls[1].headers.plazzaCode, "OVERRIDE_PLAZA");
});

test("日志与通知不出现完整 token", async () => {
  const result = await run({
    store: new Map([[STATE_KEY, JSON.stringify(state({ token: "abcdefghijklmnopqrstuvwxyz" }))]]),
    replies: [json({ message: "OK", data: true }), rulesReply({ isSign: "Y" }), memberReply(133)],
  });
  const text = result.logs.join("\n") + JSON.stringify(result.notifications);
  assert.equal(text.includes("abcdefghijklmnopqrstuvwxyz"), false);
});
