const SCRIPT_NAME = "AnyRouter 签到";
const SCRIPT_VERSION = "2.0.0";
const ACCOUNTS_KEY = "shallowhave_anyrouter_accounts";
// 最近一次签到结果，供 BoxJS 随时查看，不依赖日志。
const LAST_RESULT_KEY = "shallowhave_anyrouter_last_result";

const BASE = "https://anyrouter.top";
const PATH_REFRESH = "/api/user/auth/refresh";
const PATH_CHECKIN = "/api/user/checkin";
const PATH_SELF = "/api/user/self";
const PATH_STATUS = "/api/status";

// 与模块里的 http-response 抓取 pattern 保持一致：
//   ^https:\/\/anyrouter\.top\/api\/user\/(?:auth\/refresh|self)(?:\?.*)?$
const CAPTURE_PATTERN = /^https:\/\/anyrouter\.top\/api\/user\/(?:auth\/refresh|self)(?:\?.*)?$/i;

const MAX_ACCOUNTS = 10;
const REQUEST_TIMEOUT = 8;
// 签到要写库并结算额度，比查询慢；给足 20 秒，避免误判超时。
const CHECKIN_TIMEOUT = 20;
const MAX_ATTEMPTS = 3;
const TOTAL_BUDGET_MS = 240000;
// access_token 有效期只有 15 分钟，提前 60 秒续期，避免签到途中过期。
const TOKEN_SKEW_SECONDS = 60;

// 动态验证（阿里云 WAF 挑战）：服务端下发 40 位十六进制 arg1 与置换表，
// 这里只复现「按置换表重排 + 与固定掩码逐字节 XOR」这一已验证的变换，不执行下发脚本。
const WAF_MASK = "3000176000856006061501533003690027800375";
const WAF_PERMUTATION = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23,
  25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17,
  5, 3, 28, 34, 37, 12, 36,
];
const CHALLENGE_COOKIE = "acw_sc__v2";
// 只保存会话重建所需的 cookie；统计类（_ga 等）一律丢弃。
const KEEP_COOKIES = ["new_api_refresh", "new_api_has_session", "session", "acw_tc", "cdn_sec_tc", CHALLENGE_COOKIE];

const ALREADY_SIGNED_PATTERN = /已经签到|今日已签到|重复签到|已签到|already\s*(?:signed|checked?[- ]?in)/i;
const LOGIN_INVALID_PATTERN = /AUTH_UNAUTHORIZED|Unauthorized|未登录|请登录|登录已失效|token.*(?:expired|invalid)/i;

// 通知与日志里需要遮蔽的凭证。
const secrets = [];

/* ------------------------------ 入口 ------------------------------ */

// Surge 的 http-response 脚本里 $request 同样存在，必须先判断 $response。
if (typeof $response !== "undefined") {
  capture();
} else if (typeof $request !== "undefined") {
  // http-request 触发（一般不会发生），放行即可。
  $done({});
} else {
  runCron();
}

/* ------------------------------ 抓取凭证 ------------------------------ */

// 站点 v1.0.0-rc.52 起改为「刷新 cookie 换 access_token」：
//   POST /api/user/auth/refresh  Cookie: new_api_refresh=<sid>.<hash>
//     → {access_token, access_expires_at, user:{id,...}}
//     → Set-Cookie: new_api_refresh=<新值>（每次刷新都轮换）
// 其余接口用 Authorization: Bearer <access_token>。
// 所以真正要长期保存的是 new_api_refresh，access_token 只是 15 分钟的缓存。
function capture() {
  try {
    const url = String(($request && $request.url) || "");
    if (!CAPTURE_PATTERN.test(url)) return;
    const status = Number($response.status != null ? $response.status : $response.statusCode);
    if (status !== 200) return;

    const result = safeParse($response.body);
    if (!result || result.success !== true || !result.data) return;

    const isRefresh = url.indexOf(PATH_REFRESH) >= 0;
    const payload = isRefresh ? (result.data.user || {}) : result.data;
    const id = payload.id;
    if (!positiveId(id)) return;

    const agents = headerValues($request.headers, "User-Agent");
    if (agents.length !== 1 || !validUserAgent(agents[0])) return;
    const userAgent = agents[0].trim();

    // 请求头是 Cookie: a=1; b=2，响应头是 Set-Cookie，两种格式分开解析；
    // 响应里轮换的新值覆盖请求里的旧值。
    const jar = {};
    for (const name of KEEP_COOKIES) {
      const values = cookieValues($request.headers, name);
      if (values.length === 1 && validSession(values[0])) jar[name] = values[0];
    }
    mergeCookies(jar, $response.headers);

    const accessToken = isRefresh ? String(result.data.access_token || "") : bearerFromHeaders($request.headers);
    const accessExpiresAt = isRefresh ? Number(result.data.access_expires_at) || 0 : 0;

    const accounts = readAccounts();
    const index = accounts.findIndex((account) => account.id === id);
    const previous = index >= 0 ? accounts[index] : null;
    const account = {
      id,
      refresh: validSession(jar.new_api_refresh) ? jar.new_api_refresh : (previous && previous.refresh) || "",
      session: validSession(jar.session) ? jar.session : (previous && previous.session) || "",
      userAgent,
      displayName: String(payload.display_name || (previous && previous.displayName) || ""),
      accessToken: validSession(accessToken) ? accessToken : (previous && previous.accessToken) || "",
      accessExpiresAt: accessExpiresAt || (previous && previous.accessExpiresAt) || 0,
    };

    // refresh 是唯一能长期续期的凭证，抓不到就别存半条记录。
    if (!account.refresh) {
      log("未取到 new_api_refresh cookie，跳过保存");
      return;
    }
    if (index >= 0 && sameAccount(previous, account)) return;

    if (index >= 0) accounts[index] = account;
    else {
      if (accounts.length >= MAX_ACCOUNTS) throw new Error(`最多支持 ${MAX_ACCOUNTS} 个账号，请先在 BoxJS 里移除停用账号`);
      accounts.push(account);
    }

    if (!writeAccounts(accounts)) throw new Error("写入持久化存储失败，原凭证已保留");
    log(`已保存账号 ${id}`);
    notify(`${SCRIPT_NAME}｜凭证获取成功`, `账号 ${id}`, `已验证登录，刷新凭证已保存，定时签到可正常执行。\n用户：${account.displayName || "未知"}`);
  } catch (error) {
    notify(`${SCRIPT_NAME}｜凭证获取失败`, "保存失败", errorText(error));
  } finally {
    $done({});
  }
}

function bearerFromHeaders(headers) {
  const values = headerValues(headers, "Authorization");
  if (values.length !== 1) return "";
  return String(values[0]).replace(/^Bearer\s+/i, "").trim();
}

function sameAccount(a, b) {
  return a.refresh === b.refresh && a.session === b.session && a.userAgent === b.userAgent &&
    a.displayName === b.displayName && a.accessToken === b.accessToken && a.accessExpiresAt === b.accessExpiresAt;
}

/* ------------------------------ 签到主流程 ------------------------------ */

async function runCron() {
  try {
    const accounts = readAccounts();
    if (!accounts.length) throw new Error("没有已保存账号，请在 Surge 生效的设备上登录 anyrouter.top 并打开「个人设置」");
    secrets.push(...accounts.map((account) => account.refresh).filter(Boolean));
    secrets.push(...accounts.map((account) => account.session).filter(Boolean));
    log(`v${SCRIPT_VERSION} 开始签到，共 ${accounts.length} 个账号`);

    const deadline = Date.now() + TOTAL_BUDGET_MS;
    // 额度单位是公开接口，所有账号共享一次请求；失败后允许下一个账号重试。
    let unitPromise = null;
    const getUnit = (jar) => {
      if (!unitPromise) {
        unitPromise = api(jar, "GET", PATH_STATUS)
          .then((response) => {
            const result = parseResponse(response, "额度配置");
            const unit = result && result.data && result.data.quota_per_unit;
            if (!result || result.success !== true || typeof unit !== "number" || !Number.isFinite(unit) || unit <= 0) {
              throw new Error("额度换算参数缺失或无效");
            }
            return unit;
          })
          .catch((error) => {
            unitPromise = null;
            throw error;
          });
      }
      return unitPromise;
    };

    // 按账号顺序执行：多账号同时请求容易触发动态验证与风控。
    const results = [];
    for (const account of accounts) {
      if (Date.now() > deadline) {
        results.push({ id: account.id, kind: "skipped", message: "超出本次时间预算，已跳过，请手动重跑" });
        continue;
      }
      try {
        const result = await checkinAccount(account, getUnit);
        log(`账号 ${account.id}：${result.kind}，${result.message}`);
        results.push(result);
      } catch (error) {
        log(`账号 ${account.id}：失败，${errorText(error)}`);
        results.push({ id: account.id, kind: "failed", message: errorText(error), name: account.displayName });
      }
    }
    notifyResult(results);
  } catch (error) {
    log(`签到中断：${errorText(error)}`);
    saveLastResult({ state: "签到失败", summary: "配置或存储错误", accounts: [], error: errorText(error) });
    notify(`${SCRIPT_NAME}｜签到失败`, "配置或存储错误", errorText(error));
  } finally {
    $done();
  }
}

async function checkinAccount(account, getUnit) {
  const jar = newJar(account);
  await ensureAccessToken(account, jar);

  // 先查状态：签到接口是幂等的，只靠 POST 返回无法区分「今天首签」和「早就签过」。
  const state = await checkinState(jar);
  if (!state.enabled) throw new Error("站点当前未开启签到活动");
  if (state.checkedInToday) {
    return withQuota({ id: account.id, name: account.displayName, kind: "repeat", message: "今日已签到" }, jar, getUnit);
  }

  let result;
  try {
    const response = parseResponse(await api(jar, "POST", PATH_CHECKIN, { timeout: CHECKIN_TIMEOUT }), "签到");
    if (!response || response.success !== true) {
      const message = typeof (response && response.message) === "string" ? `：${clip(response.message, 180)}` : "";
      throw new Error(`签到未成功${message}`);
    }
    const message = typeof response.message === "string" && response.message.trim()
      ? clip(response.message, 180)
      : "签到成功";
    result = {
      id: account.id,
      name: account.displayName,
      kind: ALREADY_SIGNED_PATTERN.test(message) ? "repeat" : "success",
      message,
      awarded: response.data && Number.isSafeInteger(response.data.quota_awarded) ? response.data.quota_awarded : null,
    };
  } catch (error) {
    // 超时/网络错误时结果未知，用状态接口复核，避免把已经签上的当成失败。
    const confirmed = await checkinState(jar).then((next) => next.checkedInToday, () => false);
    if (!confirmed) throw error;
    result = {
      id: account.id,
      name: account.displayName,
      kind: "repeat",
      message: `签到已确认（原请求${clip(errorText(error), 80)}）`,
      awarded: null,
    };
  }

  return withQuota(result, jar, getUnit);
}

async function checkinState(jar) {
  const state = parseResponse(await api(jar, "GET", `${PATH_CHECKIN}?month=${monthInChina()}`), "签到状态");
  if (!state || state.success !== true || !state.data || !state.data.stats) {
    throw new Error("签到状态响应结构异常，结果未确认");
  }
  return {
    enabled: state.data.enabled !== false,
    checkedInToday: state.data.stats.checked_in_today === true,
  };
}

// 额度查询失败只影响额度文案，不能把签到判成失败。
async function withQuota(result, jar, getUnit) {
  try {
    const self = parseResponse(await api(jar, "GET", PATH_SELF), "额度查询");
    if (!self || self.success !== true || !self.data || self.data.id !== result.id) {
      throw new Error("额度查询的登录状态或用户 ID 无效");
    }
    const quota = self.data.quota;
    const used = self.data.used_quota;
    if (![quota, used, quota + used].every(Number.isSafeInteger) || used < 0) throw new Error("额度字段缺失或格式无效");
    return Object.assign({}, result, { quota: { remaining: quota, used, unit: await getUnit(jar) } });
  } catch (error) {
    return Object.assign({}, result, { quotaError: errorText(error) });
  }
}

/* ------------------------------ 令牌续期 ------------------------------ */

function tokenValid(account) {
  if (!validSession(account.accessToken) || !account.accessExpiresAt) return false;
  return account.accessExpiresAt - TOKEN_SKEW_SECONDS > Math.floor(Date.now() / 1000);
}

async function ensureAccessToken(account, jar) {
  if (tokenValid(account)) {
    jar.accessToken = account.accessToken;
    return;
  }
  if (!validSession(account.refresh)) {
    throw new Error("刷新凭证缺失，请重新登录 anyrouter.top 并打开「个人设置」抓取");
  }

  jar.new_api_refresh = account.refresh;
  if (account.session) jar.session = account.session;
  const response = await api(jar, "POST", PATH_REFRESH, { anonymous: true });
  const result = parseResponse(response, "刷新登录态");
  if (!result || result.success !== true || !result.data) {
    const reason = typeof (result && result.message) === "string" ? `：${clip(result.message, 120)}` : "";
    throw new Error(`刷新登录态失败${reason}，请重新登录抓取`);
  }

  const token = result.data.access_token;
  if (!validSession(token)) throw new Error("刷新登录态返回的 access_token 无效");
  jar.accessToken = token;

  const expiresAt = Number(result.data.access_expires_at);
  const patch = { accessToken: token, accessExpiresAt: Number.isSafeInteger(expiresAt) ? expiresAt : 0 };
  // 服务端每次刷新都会轮换 new_api_refresh，不同步写回下一次必然 401。
  if (validSession(jar.new_api_refresh) && jar.new_api_refresh !== account.refresh) patch.refresh = jar.new_api_refresh;
  if (validSession(jar.session) && jar.session !== account.session) patch.session = jar.session;
  persistAccount(account, patch);
}

// 服务端会轮换 refresh/session，签到过程中被换掉要立刻写回。
function persistAccount(account, patch) {
  const accounts = readAccounts();
  const index = accounts.findIndex((item) => item.id === account.id);
  if (index < 0) throw new Error(`账号 ${account.id} 已从本地存储移除`);
  const current = accounts[index];
  if (current.refresh !== account.refresh) throw new Error(`账号 ${account.id} 的凭证已被更新，请重新验证账号`);
  const next = Object.assign({}, current, patch);
  if (sameAccount(current, next)) {
    Object.assign(account, patch);
    return;
  }
  accounts[index] = next;
  if (!writeAccounts(accounts)) throw new Error(`账号 ${account.id} 的新凭证保存失败`);
  Object.assign(account, patch);
}

/* ------------------------------ 通知文案 ------------------------------ */

function notifyResult(results) {
  const count = (kind) => results.filter((result) => result.kind === kind).length;
  const summary = `成功 ${count("success")}，已签到 ${count("repeat")}，失败 ${count("failed")}` +
    (count("skipped") ? `，跳过 ${count("skipped")}` : "");
  const state = count("failed") === results.length ? "签到失败"
    : count("success") === results.length ? "签到成功"
    : count("failed") || count("skipped") ? "签到完成（有异常）" : "签到完成";
  const text = results.map(accountMessage).join("\n\n") + totalsMessage(results);
  saveLastResult({ state, summary, accounts: results });
  notify(`${SCRIPT_NAME}｜${state}（${results.length} 个账号）`, summary, text);
}

// 写入最近一次结果；失败只记日志，不能因为存储问题搞挂签到流程。
function saveLastResult(payload) {
  try {
    const record = {
      at: nowInChina(),
      state: payload.state,
      summary: payload.summary,
      accounts: (payload.accounts || []).map((result) => ({
        id: result.id,
        name: result.name || "",
        kind: result.kind,
        message: redact(result.message || ""),
        awarded: result.awarded == null ? null : result.awarded,
        quota: result.quota || null,
        quotaError: result.quotaError || "",
      })),
    };
    if (payload.error) record.error = redact(payload.error);
    $persistentStore.write(JSON.stringify(record), LAST_RESULT_KEY);
  } catch (error) {
    log(`最近结果保存失败：${errorText(error)}`);
  }
}

function accountMessage(result) {
  const icon = { success: "✅", repeat: "🟡", failed: "❌", skipped: "⏭" }[result.kind];
  const who = result.name ? `账号 ${result.id}（${result.name}）` : `账号 ${result.id}`;
  const lines = [result.message];
  if (result.awarded != null && result.quota) {
    lines.push(`本次奖励: $${(result.awarded / result.quota.unit).toFixed(2)}`);
  }
  const balance = result.quota ? quotaMessage(result.quota)
    : result.quotaError ? `额度查询失败: ${result.quotaError}` : "账户额度: 未获取";
  lines.push(balance);
  return `${icon} ${who}\n${lines.join("\n")}`;
}

function totalsMessage(results) {
  const valid = results.filter((result) => result.quota);
  if (results.length < 2 || !valid.length) return "";
  const total = valid.reduce(
    (sum, result) => ({ remaining: sum.remaining + result.quota.remaining, used: sum.used + result.quota.used, unit: result.quota.unit }),
    { remaining: 0, used: 0 }
  );
  if (![total.remaining, total.used, total.remaining + total.used].every(Number.isSafeInteger)) {
    return "\n\n额度合计失败: 数值超出精确计算范围";
  }
  const label = valid.length === results.length
    ? `${valid.length} 个账号合计`
    : `${valid.length}/${results.length} 个账号合计（已获取额度的）`;
  return `\n\n📊 ${label}\n${quotaMessage(total)}`;
}

function quotaMessage(quota) {
  const money = (value) => `$${(value / quota.unit).toFixed(2)}`;
  return `剩余额度: ${money(quota.remaining)}｜已用: ${money(quota.used)}｜总额度: ${money(quota.remaining + quota.used)}`;
}

/* ------------------------------ 请求 ------------------------------ */

function newJar(account) {
  const jar = { new_api_has_session: "1" };
  if (account && validUserAgent(account.userAgent)) jar.userAgent = account.userAgent;
  return jar;
}

function cookieHeader(jar, anonymous) {
  return Object.keys(jar)
    .filter((name) => jar[name] && !(anonymous && name === "accessToken"))
    .map((name) => `${name}=${jar[name]}`)
    .join("; ");
}

function http(method, url, headers, timeout) {
  const options = {
    url,
    headers,
    timeout: timeout || REQUEST_TIMEOUT,
    "auto-cookie": false,
    "auto-redirect": false,
    "full-header-mode": true,
  };
  if (method === "POST") options.body = "";
  return new Promise((resolve, reject) => {
    $httpClient[method.toLowerCase()](options, (error, response, data) => {
      if (error) {
        const endpoint = url.replace(/^https?:\/\/[^/]+/i, "").split("?")[0];
        const code = error && typeof error === "object" ? error.code : "";
        const message = error && typeof error === "object"
          ? error.message || error.localizedDescription
          : error;
        const detail = redact([code, message]
          .filter((value) => value !== undefined && value !== null && String(value).trim())
          .map(String)
          .join(": ") || "网络层未提供错误详情");
        return reject(new Error(`${method} ${endpoint} 网络请求失败：${clip(detail, 160)}；结果未确认`));
      }
      resolve({
        status: Number(response && (response.status != null ? response.status : response.statusCode)),
        headers: (response && response.headers) || {},
        body: String(data == null ? "" : data),
      });
    });
  });
}

// 带动态验证重试的接口调用；jar 同时充当 cookie 与 token 载体。
async function api(jar, method, path, options) {
  const opts = options || {};
  const anonymous = !!opts.anonymous;
  const timeout = opts.timeout;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // 尽量贴近控制台页面的 XHR：带 Sec-Fetch-* 与语言头，POST 不带 body 也不带 Content-Type（与抓包一致）。
    const headers = {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh-Hans;q=0.9",
      "Cache-Control": "no-cache, no-store",
      Referer: `${BASE}/profile`,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
      Cookie: cookieHeader(jar, anonymous),
    };
    if (jar.userAgent) headers["User-Agent"] = jar.userAgent;
    if (jar.accessToken && !anonymous) headers.Authorization = `Bearer ${jar.accessToken}`;
    if (method === "POST") headers.Origin = BASE;

    const response = await http(method, `${BASE}${path}`, headers, timeout);
    mergeCookies(jar, response.headers);

    const challenge = [200, 403].includes(response.status) &&
      /<script\b/i.test(response.body) && /arg1\s*=/.test(response.body);
    if (!challenge) return response;

    if (attempt === MAX_ATTEMPTS - 1) {
      throw new Error(`动态验证失败：重试已达上限（HTTP ${response.status || "未知"}；${responseReason(response)}）`);
    }
    try {
      jar[CHALLENGE_COOKIE] = solveChallenge(response.body);
    } catch (error) {
      throw new Error(`动态验证格式异常（HTTP ${response.status || "未知"}；${responseReason(response)}）：${errorText(error)}`);
    }
  }
}

function parseResponse(response, label) {
  if (response.status !== 200) {
    throw new Error(`${label} HTTP ${response.status || "未知"}：${responseReason(response)}`);
  }
  const result = safeParse(response.body);
  if (!result) throw new Error(`${label} HTTP ${response.status}：返回不是 JSON（${responseReason(response)}），结果未确认`);
  if (result.success === false && LOGIN_INVALID_PATTERN.test(String(result.message || result.code || ""))) {
    throw new Error(`${label}：登录态失效（${clip(String(result.message || result.code), 120)}），请重新登录抓取`);
  }
  return result;
}

function responseReason(response) {
  let reason = "";
  const parsed = safeParse(response.body);
  if (parsed && typeof parsed === "object") {
    const fields = ["message", "msg", "code", "error_description", "error", "detail", "description", "reason"];
    for (const field of fields) {
      const value = parsed[field];
      if (typeof value === "string" && value.trim()) {
        reason = value.trim();
        if (parsed.code && parsed.code !== reason) reason += ` (code: ${parsed.code})`;
        break;
      }
    }
  } else {
    const body = String(response.body || "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
    const matched = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
      body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
      body.match(/class=["']eext["'][^>]*>([\s\S]*?)<\//i);
    reason = (matched ? matched[1] : body.replace(/<[^>]*>/g, " "))
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (!reason) reason = "响应正文未提供可读原因";

  const gateway = clip(getHeader(response.headers, "x-tengine-error"), 48);
  const metadata = [];
  if (gateway && response.status === 403 && /denied by http_custom/i.test(gateway)) {
    metadata.push("ESA 自定义规则拒绝；登录状态未知");
  }
  if (gateway) metadata.push(`x-tengine-error=${gateway}`);

  const suffix = metadata.length ? `（${metadata.join("；")}）` : "";
  const budget = Math.max(0, 130 - suffix.length);
  return `${clip(redact(reason), budget)}${suffix}`;
}

/* ------------------------------ 动态验证 ------------------------------ */

function solveChallenge(body) {
  const arg = (body.match(/\barg1\s*=\s*['"]([0-9a-f]{40})['"]/i) || [])[1];
  const vector = (body.match(/\bfor\s*\(\s*var\s+m\s*=\s*\[([^\]]+)\]/) || [])[1];
  const positions = vector && vector.split(",").map((value) => Number(value.trim()));
  const same = positions && positions.length === WAF_PERMUTATION.length &&
    positions.every((value, index) => value === WAF_PERMUTATION[index]);
  if (!arg || !same) throw new Error("动态验证格式已变化，请更新脚本");

  const shuffled = WAF_PERMUTATION.map((position) => arg[position - 1]).join("");
  let cookie = "";
  for (let index = 0; index < 40; index += 2) {
    const byte = parseInt(shuffled.slice(index, index + 2), 16) ^ parseInt(WAF_MASK.slice(index, index + 2), 16);
    cookie += byte.toString(16).padStart(2, "0");
  }
  return cookie;
}

/* ------------------------------ Cookie 与会话 ------------------------------ */

function mergeCookies(jar, headers) {
  for (const header of headerValues(headers, "Set-Cookie")) {
    for (const cookie of header.split(/,(?=\s*[^;,=\s]+\s*=)/)) {
      const parts = cookie.split(";").map((part) => part.trim());
      const index = parts[0].indexOf("=");
      if (index < 1) continue;
      const name = parts[0].slice(0, index);
      const value = parts[0].slice(index + 1);
      if (KEEP_COOKIES.indexOf(name) < 0) continue;

      const attribute = (key) => {
        const hit = parts.slice(1).find((part) => part.toLowerCase().indexOf(`${key}=`) === 0);
        return hit === undefined ? undefined : hit.slice(key.length + 1);
      };
      const domain = attribute("domain");
      if (domain && domain.toLowerCase().replace(/^\./, "") !== "anyrouter.top") continue;
      const maxAge = attribute("max-age");
      const expires = attribute("expires");
      const expired = maxAge !== undefined ? Number(maxAge) <= 0 : expires && Date.parse(expires) <= Date.now();
      if (!value || expired) delete jar[name];
      else if (validSession(value)) jar[name] = value;
    }
  }
}

// 从 Cookie 请求头里取指定 cookie 的值（一个请求头可能带多个同名 cookie）。
function cookieValues(headers, name) {
  const values = [];
  for (const header of headerValues(headers, "Cookie")) {
    if (/[\r\n]/.test(header)) return [];
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index > 0 && part.slice(0, index).trim() === name) values.push(part.slice(index + 1).trim());
    }
  }
  return values;
}

/* ------------------------------ 存储 ------------------------------ */

function readAccounts() {
  const raw = $persistentStore.read(ACCOUNTS_KEY);
  if (!raw) return [];
  const record = safeParse(raw);
  if (!record || !Array.isArray(record.accounts) || record.accounts.length > MAX_ACCOUNTS) {
    throw new Error("账号存储格式无效（版本或数量不对），请检查 BoxJS 里的「账号凭证」");
  }
  if (record.version === 1) {
    throw new Error("旧版凭证（session + New-API-User）已随站点改版失效，请重新登录抓取");
  }
  if (record.version !== 2) {
    throw new Error("账号存储版本未知，请检查 BoxJS 里的「账号凭证」");
  }
  const seen = new Set();
  for (const account of record.accounts) {
    if (!account || !positiveId(account.id) || !validSession(account.refresh) ||
      !validUserAgent(account.userAgent) || seen.has(account.id)) {
      throw new Error("账号存储包含无效或重复账号，请检查 BoxJS 里的「账号凭证」");
    }
    seen.add(account.id);
  }
  return record.accounts;
}

function writeAccounts(accounts) {
  return $persistentStore.write(JSON.stringify({ version: 2, accounts }), ACCOUNTS_KEY) !== false;
}

/* ------------------------------ 工具 ------------------------------ */

function headerValues(headers, name) {
  const entries = Array.isArray(headers)
    ? headers.map((item) => [item.field, item.value])
    : Object.keys(headers || {}).map((key) => [key, headers[key]]);
  return entries
    .filter(([key]) => String(key).toLowerCase() === name.toLowerCase())
    .reduce((all, [, value]) => all.concat(Array.isArray(value) ? value.map(String) : [String(value == null ? "" : value)]), []);
}

function getHeader(headers, name) {
  const values = headerValues(headers, name);
  return values.length ? String(values[0]).trim() : "";
}

function positiveId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validSession(value) {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value) && !/[;,"\\]/.test(value);
}

function validUserAgent(value) {
  return typeof value === "string" && !!value.trim() && !/[\r\n\x00]/.test(value);
}

// 与站点一致：按北京时间取月份（YYYY-MM），跨月签到统计不会错位。
function monthInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function nowInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ` +
    `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
}

function redact(value) {
  let text = String(value == null ? "" : value);
  for (const secret of secrets) {
    if (!secret) continue;
    for (const variant of [secret, encodeURIComponent(secret)]) text = text.split(variant).join("[已隐藏]");
  }
  return text
    .replace(/(new_api_refresh|session|access_token|Authorization)\s*=\s*[^;\s]+/gi, "$1=[已隐藏]")
    .replace(/Bearer\s+[\x21-\x7e]+/gi, "Bearer [已隐藏]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

function errorText(error) {
  const message = String((error && error.message) || error || "未知错误");
  return clip(redact(message), 300);
}

function clip(value, limit) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function safeParse(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function notify(title, subtitle, body) {
  $notification.post(title, subtitle, redact(String(body == null ? "" : body)));
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}
