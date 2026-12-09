const SCRIPT_NAME = "PP停车签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "shallowhave_pptc_state";

// 抓包结论（2026-12-05 PP停车小程序 HAR，app_id=wxa204074068ad40ef，后端 4pyun 泊云）：
// 1. 鉴权只靠 Authorization: Bearer <token>。token 是微信登录通道（mmtls）下发的，
//    不经过 HTTPS，抓不到也伪造不了，所以只能在小程序请求经过 Surge 时顺手接住。
// 2. 每日签到两步（都是 GET，query 里带 app_id 与 purpose）：
//      GET /rest/2.0/bonus/reward/task/status?app_id=..&purpose=app%3Auser%3Acheckin
//      GET /rest/2.0/bonus/reward/acquire?app_id=..&purpose=app%3Auser%3Acheckin&subscribe=0
// 3. 响应 code "1001" 表示成功；acquire 成功时 payload.message 形如
//    「签到获得1积分\r\n还差2天，签到更多积分」，payload.combo 是连续签到天数。
// 4. status 的 payload.cycle 是本周期的签到列表，name 为 MM-DD（北京时间），
//    progress 为当日签到进度：0 表示还没签，签到后实测为 2。
const DEFAULT_APP_ID = "wxa204074068ad40ef";
const ORIGIN = "https://user-api.4pyun.com";
const PATH_STATUS = "/rest/2.0/bonus/reward/task/status";
const PATH_ACQUIRE = "/rest/2.0/bonus/reward/acquire";
const PURPOSE = "app:user:checkin";
const SUCCESS_CODE = "1001";

// 照抓包原样回放：小程序版本号 1093 只用于拼 Referer，不影响鉴权。
const MINIAPP_VERSION = "1093";
const WECHAT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.81(0x18005125) NetType/4G Language/zh_CN";

const CHECK_TIMEOUT = 15;
const SIGN_TIMEOUT = 20;

const ALREADY_SIGNED_PATTERN = /已签到|已经签到|重复签到|请勿重复|今日已签|already\s*sign/i;
const AUTH_ERROR_PATTERN = /未授权|未登录|请登录|登录已|token.*(失效|过期|无效)|unauthor|forbidden|expired/i;

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response，
// 否则响应脚本会被当成请求脚本执行（奈雪、印享星模块都踩过这个坑）。
if (typeof $response !== "undefined") {
  $done({});
} else if (typeof $request !== "undefined") {
  captureRequest();
} else {
  runSignIn();
}

/* ------------------------------ 抓取 token ------------------------------ */

function captureRequest() {
  const headers = $request.headers || {};
  const raw = getHeader(headers, "authorization");
  const token = String(raw || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    // 图片、埋点等不需要鉴权的请求直接放行。
    $done({});
    return;
  }

  const query = parseQuery($request.url);
  const previous = readStateRaw() || {};
  const appId = String(query.app_id || previous.appId || DEFAULT_APP_ID);

  if (previous.token === token && previous.appId === appId) {
    // 小程序一次启动会并发几十个请求，token 没变就不写库、不打扰。
    $done({});
    return;
  }

  const next = Object.assign({}, previous, {
    token,
    appId,
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  // token 何时换、上一代活多久，只用于观察有效期：
  // 服务端响应头不下发新 token（2026-12-05 抓包确认），token 由微信 mmtls 通道签发，
  // 所以只能靠「每次打开小程序时看 token 变没变」反推它多久失效。
  if (previous.token && previous.token !== token) {
    const lastSeen = Date.parse(previous.capturedAt || "");
    next.tokenChangedAt = new Date().toISOString();
    next.tokenChangedCount = (Number(previous.tokenChangedCount) || 0) + 1;
    if (lastSeen) next.lastTokenLifeHours = Math.round(((Date.now() - lastSeen) / 3600000) * 10) / 10;
  }

  if (!writeState(next)) {
    log("写入 token 失败");
    $done({});
    return;
  }

  const first = !previous.token;
  log(`已更新 token（app_id=${appId}，${first ? "首次获取" : "token 变化"}）`);

  // 同一分钟内可能抓到多个不同 token（多账号/多设备），节流一下。
  const cooled = Date.now() - (Number(previous.notifiedAt) || 0) > 10 * 60 * 1000;
  if (first || cooled) {
    writeState(Object.assign({}, next, { notifiedAt: Date.now() }));
    $notification.post(
      SCRIPT_NAME,
      first ? "已获取凭证" : "凭证已更新",
      first ? "定时签到可正常执行，之后每天自动签。" : "已接住小程序的新 token。"
    );
  }
  $done({});
}

/* ------------------------------ 定时签到 ------------------------------ */

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少凭证");
    $notification.post(
      SCRIPT_NAME,
      "缺少凭证",
      "请在微信中打开「PP停车」小程序任意页面一次，让脚本抓到 token 后再试。"
    );
    $done();
    return;
  }

  const today = todayInChina();
  if (state.lastSignDate === today && state.lastCheck === true) {
    // 当天已经确认签过：不再请求、不再通知。cron 一天跑多次也不会重复。
    log(`今天（${today}）已签到，跳过`);
    $done();
    return;
  }

  log(`v${SCRIPT_VERSION} 开始，app_id=${state.appId}`);
  const statusPath = `${PATH_STATUS}?app_id=${encodeURIComponent(state.appId)}&purpose=${encodeURIComponent(PURPOSE)}`;

  sendGet(state, statusPath, CHECK_TIMEOUT, (status) => {
    if (status.error) {
      finish(`状态查询失败：${status.error}`, { lastCheck: null }, "签到失败", `查询签到状态失败：${status.error}`);
      return;
    }
    if (isAuthError(status)) {
      reportAuthError();
      return;
    }
    if (!status.json || String(status.json.code) !== SUCCESS_CODE) {
      const reason = describeResponse(status);
      finish(`状态查询失败：${reason}`, { lastCheck: null }, "签到失败", `查询签到状态失败：${reason}`);
      return;
    }

    const payload = status.json.payload || {};
    const todayEntry = findTodayEntry(payload, today);

    // 抓包实测：签到后当日条目的 progress 为 2，未签时为 0。
    // 已签到就不再打 acquire，避免无谓的重复提交。
    if (todayEntry && Number(todayEntry.progress) > 0) {
      const summary = describeStatus(payload, todayEntry);
      finish(
        summary,
        { lastCheck: true, lastSignDate: today, lastResult: summary },
        "今日已签到",
        summary
      );
      return;
    }

    const acquirePath = `${PATH_ACQUIRE}?app_id=${encodeURIComponent(state.appId)}&purpose=${encodeURIComponent(
      PURPOSE
    )}&subscribe=0`;

    sendGet(state, acquirePath, SIGN_TIMEOUT, (sign) => {
      if (sign.error) {
        finish(`签到请求失败：${sign.error}`, { lastCheck: null }, "签到失败", `签到请求失败：${sign.error}`);
        return;
      }
      if (isAuthError(sign)) {
        reportAuthError();
        return;
      }

      const signPayload = (sign.json && sign.json.payload) || {};
      const message = String(signPayload.message || "")
        .replace(/\r\n?/g, "\n")
        .trim();

      if (sign.json && String(sign.json.code) === SUCCESS_CODE) {
        const combo = Number(signPayload.combo) || (todayEntry && Number(todayEntry.combo)) || 0;
        const lines = [message || `签到成功，+${Number(signPayload.value) || 0} 积分`];
        if (combo > 0) lines.push(`连续签到 ${combo} 天`);
        const summary = lines.join("\n");
        finish(
          summary.replace(/\n/g, " / "),
          { lastCheck: true, lastSignDate: today, lastResult: summary, lastSignAt: new Date().toISOString() },
          "签到成功 ✅",
          summary
        );
        return;
      }

      const reason = describeResponse(sign);
      if (ALREADY_SIGNED_PATTERN.test(reason)) {
        const summary = `今日已签到（${reason}）`;
        finish(summary, { lastCheck: true, lastSignDate: today, lastResult: summary }, "今日已签到", summary);
        return;
      }

      finish(`签到失败：${reason}`, { lastCheck: false }, "签到失败", `签到失败：${reason}`);
    });
  });
}

/* ------------------------------ 请求 ------------------------------ */

function buildHeaders(state) {
  return {
    Authorization: `Bearer ${state.token}`,
    "content-type": "application/x-www-form-urlencoded",
    // 抓包里所有 user-api 请求都带这个头，缺了可能触发加密体校验。
    "X-ENCRYPTION": "0",
    "User-Agent": WECHAT_UA,
    Referer: `https://servicewechat.com/${state.appId}/${MINIAPP_VERSION}/page-frame.html`,
  };
}

function sendGet(state, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ GET ${truncate(path, 140)}`);
  $httpClient.get({ url, headers: buildHeaders(state), timeout: timeoutSeconds }, (error, response, data) => {
    callback(wrapResponse(error, response, data));
  });
}

function wrapResponse(error, response, data) {
  const headers = (response && response.headers) || {};
  if (error) return { error: String(error), status: 0, text: "", json: null, headers };
  const status = Number((response && (response.status || response.statusCode)) || 0);
  const text = typeof data === "string" ? data : String(data == null ? "" : data);
  return { error: "", status, text, json: safeParse(text), headers };
}

function isAuthError(res) {
  if (res.status === 401 || res.status === 403) return true;
  const code = res.json ? String(res.json.code || "") : "";
  if (code === SUCCESS_CODE) return false;
  return AUTH_ERROR_PATTERN.test(`${res.text || ""}`);
}

function reportAuthError() {
  const message = "token 已失效，请在微信中打开「PP停车」小程序任意页面一次，脚本会自动接住新 token。";
  log(message);
  finish(message, { lastCheck: null, lastSignDate: undefined }, "凭证已失效", message);
}

/* ------------------------------ 结果 ------------------------------ */

function findTodayEntry(payload, today) {
  const monthDay = today.slice(5); // YYYY-MM-DD → MM-DD，cycle 里的 name 就是这种格式
  const cycle = (payload && payload.cycle) || [];
  for (let i = 0; i < cycle.length; i += 1) {
    if (String(cycle[i].name || "") === monthDay) return cycle[i];
  }
  return null;
}

function describeStatus(payload, entry) {
  const combo = Number((entry && entry.combo) || payload.combo) || 0;
  const value = Number((entry && entry.value) || payload.value) || 0;
  const parts = ["今日已签到"];
  if (value > 0) parts.push(`今日 +${value} 积分`);
  if (combo > 0) parts.push(`连续 ${combo} 天`);
  return parts.join("，");
}

function describeResponse(res) {
  const payload = (res.json && res.json.payload) || {};
  const message = String(payload.message || (res.json && res.json.message) || "").trim();
  if (message) return message.replace(/\s+/g, " ");
  const text = String(res.text || "").replace(/\s+/g, " ").trim();
  if (text) return truncate(text, 160);
  return `HTTP ${res.status || "未知"}`;
}

// 同一天同一个结果只推一次通知：cron 一天跑多次时，重复的失败/已签到不刷屏。
function finish(logMessage, patch, title, body) {
  log(String(logMessage).replace(/\n/g, " / "));
  const today = todayInChina();
  const previous = readStateRaw() || {};
  const sameResult = previous.lastResult === logMessage && previous.lastNotifyDate === today;

  writeState(
    Object.assign({}, previous, patch, {
      lastResult: logMessage,
      lastRunAt: new Date().toISOString(),
      lastNotifyDate: sameResult ? previous.lastNotifyDate : today,
    })
  );

  if (!sameResult) {
    $notification.post(SCRIPT_NAME, title, body);
  }
  $done();
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

function parseQuery(url) {
  const query = {};
  const index = String(url || "").indexOf("?");
  if (index < 0) return query;
  String(url)
    .slice(index + 1)
    .split("#")[0]
    .split("&")
    .forEach((pair) => {
      if (!pair) return;
      const parts = pair.split("=");
      const key = decodeURIComponent(parts[0] || "");
      if (!key) return;
      query[key] = decodeURIComponent(parts.slice(1).join("=") || "");
    });
  return query;
}

function todayInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
}

function readStateRaw() {
  const raw = $persistentStore.read(STATE_KEY);
  return safeParse(raw);
}

function readState() {
  const state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  if (typeof state.token !== "string" || !state.token) return null;
  return Object.assign({ appId: DEFAULT_APP_ID }, state);
}

function writeState(state) {
  return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
}

function safeParse(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function truncate(value, limit) {
  const text = String(value == null ? "" : value);
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}
