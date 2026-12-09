const SCRIPT_NAME = "印享星签到";
const SCRIPT_VERSION = "1.4.2";
const STATE_KEY = "shallowhave_yinli_state";
const PLAZAS_KEY = "shallowhave_yinli_plazas";

// 深圳已知有签到活动的商场：龙城万科里（签到奖励 5）、坂田万科广场（奖励未知）。其它商场（如深圳印力中心）status=N，没有签到入口。
// 签到记录跨商场共享——同一天只能在其中一个商场签一次，所以有多个候选时会先把 rules 都探一遍，
// 谁当天返回的 point（签到奖励积分）高就签谁；point 相同则按列表顺序取第一个。
// 默认只签龙城万科里（已验证 5 分）；想签/比较别的商场，在 BoxJS「候选商场」里填，不填就只签这里这一个。
const DEFAULT_PLAZAS = ["G002Z008C0010"];

// BoxJS 里除了 plazaCode 也允许直接填商场名称，内置这两个已知商场的别名。
const PLAZA_ALIASES = {
  "龙城万科里": "G002Z008C0010",
  "深圳龙城万科里": "G002Z008C0010",
  "坂田万科广场": "G002Z008C0006",
  "深圳坂田万科广场": "G002Z008C0006",
};
const MAX_PLAZA_PROBES = 4;

const ORIGIN = "https://crm.scpgroup.com.cn";
const PATH_SIGN = "/yinli-minapp/api/v1/signDay/sign";
const PATH_RULES = "/yinli-minapp/api/v1/signDay/rules";
const PATH_MEMBER = "/yinli-minapp/api/v1/member";
const PATH_REFRESH = "/yinli-minapp/api/v1/login/wechat/user/authorizations";
const PATH_PLAZA = "/yinli-minapp/api/v1/square/plazaInfo";

// 抓包结论（2026-11-29 印享星小程序 HAR）：
// 1. 小程序对带请求体的 POST 会先做 AES 加密并附上 nonce/timestamp/sign，伪造签名或重放过期签名都会被判 100001 非法请求。
// 2. 但 /signDay/sign 在不带请求体时不会触发那套校验，服务端依旧按 header 里的 appType/plazaCode/memberId/phoneNumber
//    走完签到逻辑（实测无 body 时返回「请勿重复签到」/「签到成功」），所以这里只用空 body 发请求。
// 3. 必填 header：token、memberId、phoneNumber、appType、plazaCode；缺 plazaCode 会返回 303 签到异常。
// 其余 header（orgCode/openId/version/version 等）随抓包一起回放，尽量贴近小程序真实请求。

const CHECK_TIMEOUT = 12;
const SIGN_TIMEOUT = 18;
const TOTAL_BUDGET_MS = 45000;

const HEADER_WHITELIST = [
  "appid",
  "appType",
  "type",
  "sysType",
  "version",
  "title",
  "openId",
  "orgCode",
  "vUnionCode",
  "shopId",
  "userId",
  "Content-Type",
  "User-Agent",
  "Referer",
];

// 这些 header 参与签名/传输，回放会导致校验失败或请求异常。
const HEADER_BLACKLIST = ["host", "connection", "content-length", "accept-encoding", "cookie", "sign", "nonce", "timestamp", "token", "memberid", "phonenumber", "plazacode", "plazzacode"];

const ALREADY_SIGNED_PATTERN = /请勿重复签到|已签到|已经签到|重复签到|今日已签|already\s*sign/i;
const RATE_LIMIT_PATTERN = /操作太频繁|过于频繁|稍后再试|请稍候|too many requests|rate limit/i;
const TOKEN_EXPIRED_PATTERN = /token\s*已过期|已过期|登录已过期|expired/i;
const TOKEN_INVALID_PATTERN = /非法请求|未登录|请登录|登录已|授权|token/i;

// token 是 JWT，payload 里有 iat/exp，实测 TTL 恰好 24 小时且 refreshFlag=1 不延长。
// 所以要在本地先算过期时间：过期了就别再打 5 个请求，直接提示重新抓取。
const TOKEN_EXPIRED_KEY_MS = 60 * 1000;

// 响应头里可能带轮换后的新 token（服务端滑动续期放在 header 里下发），按这些名字找。
const RESPONSE_TOKEN_HEADERS = ["token", "x-token", "authorization", "access-token", "new-token", "refresh-token"];

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response，
// 否则响应抓取会被当成请求抓取（奈雪模块踩过这个坑）。
if (typeof $response !== "undefined") {
  captureResponse();
} else if (typeof $request !== "undefined") {
  captureRequest();
} else {
  runSignIn();
}

/* ------------------------------ 抓取凭证 ------------------------------ */

function captureRequest() {
  const headers = $request.headers || {};
  const token = getHeader(headers, "token");
  if (!token) {
    // 未登录/无需鉴权的请求（图片、配置、埋点等）直接放行。
    $done({});
    return;
  }

  const url = String($request.url || "");
  const query = parseQuery(url);
  const memberId = getHeader(headers, "memberId") || query.memberId;
  const phoneNumber = getHeader(headers, "phoneNumber") || query.phoneNumber;
  const plazaCode = getHeader(headers, "plazaCode") || getHeader(headers, "plazzaCode") || query.plazaCode;

  if (!memberId || !plazaCode) {
    // 只有 token 没有会员上下文时先不写库，等首页那批带全量 header 的请求。
    log(`收到 token 但缺少 memberId/plazaCode，跳过：${truncate(url, 80)}`);
    $done({});
    return;
  }

  const previous = readStateRaw();
  const incomingExp = readTokenExp(token);
  const storedExp = Number(previous && previous.tokenExp) || readTokenExp(previous && previous.token);

  // 小程序一次启动会并发十几个请求，各自带着可能不同代的 token。
  // 只保留「过期时间更晚」的那个，避免旧 token 把新 token 覆盖回去造成来回抖动。
  const keepStored = previous && previous.token && incomingExp && storedExp && incomingExp < storedExp;

  const next = Object.assign({}, previous || {}, {
    token: keepStored ? previous.token : token,
    tokenExp: keepStored ? previous.tokenExp : incomingExp,
    memberId,
    plazas: mergePlazas(previous && previous.plazas, plazaCode),
    phoneNumber: phoneNumber || (previous && previous.phoneNumber) || "",
    plazaCode,
    headers: pickHeaders(headers),
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  if (!writeState(next)) {
    log("写入凭证失败");
    $done({});
    return;
  }

  if (keepStored) {
    // 静默：并发请求带的是旧 token，不是新信息。
    $done({});
    return;
  }

  // 只在「第一次拿到凭证」「换了账号/商场」「token 过期时间明显推进」时通知，
  // 并且 10 分钟内最多通知一次——小程序一次启动会触发几十次捕获，不能每次都推。
  const first = !previous || !previous.token;
  const accountChanged =
    first ||
    previous.memberId !== next.memberId ||
    previous.plazaCode !== next.plazaCode;
  const renewed = !first && incomingExp && storedExp && incomingExp - storedExp > 60 * 1000;
  const lastNotified = Number(previous && previous.notifiedAt) || 0;
  const cooled = Date.now() - lastNotified > 10 * 60 * 1000;

  if (!first && !accountChanged && !(renewed && cooled)) {
    $done({});
    return;
  }

  patchState({ notifiedAt: Date.now() });
  log(`已更新凭证：memberId=${maskValue(next.memberId)} plaza=${next.plazaCode} exp=${formatTime(next.tokenExp) || "未知"}`);
  $notification.post(
    SCRIPT_NAME,
    first ? "已获取凭证" : "凭证已更新",
    accountChanged && !first
      ? `会员 ${maskValue(next.memberId)}，商场 ${next.plazaCode}，定时签到可正常执行。`
      : `token 有效期至 ${formatTime(next.tokenExp) || "未知"}，定时签到可正常执行。`
  );
  $done({});
}

function pickHeaders(headers) {
  const picked = {};
  Object.keys(headers || {}).forEach((name) => {
    const lower = String(name).toLowerCase();
    if (HEADER_BLACKLIST.indexOf(lower) >= 0) return;
    const allowed =
      HEADER_WHITELIST.some((item) => item.toLowerCase() === lower) || lower.indexOf("content-type") === 0;
    if (!allowed) return;
    const value = headers[name];
    picked[name] = Array.isArray(value) ? String(value[0]) : String(value);
  });
  // 小程序固定发送的小写 content-type，保持原样即可；缺省时补一个。
  if (!Object.keys(picked).some((name) => name.toLowerCase() === "content-type")) {
    picked["content-type"] = "application/json";
  }
  return picked;
}

/* ------------------------------ 跟随轮换 token ------------------------------ */

// 小程序的 token 只有 24 小时，服务端可能通过响应头下发新 token（滑动续期）。
// 一旦发现，立刻落库，后续请求就用新的。
function captureResponse() {
  const headers = ($response && $response.headers) || {};
  rememberSetCookie(headers);
  const fresh = findResponseToken(headers);
  if (!fresh) {
    $done({});
    return;
  }

  const state = readStateRaw();
  if (!state || state.token === fresh) {
    $done({});
    return;
  }

  const next = Object.assign({}, state, {
    token: fresh,
    tokenExp: readTokenExp(fresh),
    tokenUpdatedAt: new Date().toISOString(),
  });
  writeState(next);
  log(`响应头下发新 token，已更新（过期时间 ${formatTime(readTokenExp(fresh)) || "未知"}）`);
  $notification.post(SCRIPT_NAME, "token 已自动续期", `新 token 过期时间 ${formatTime(readTokenExp(fresh)) || "未知"}。`);
  $done({});
}

function findResponseToken(headers) {
  let best = "";
  let bestExp = 0;
  const consider = (candidate) => {
    const exp = readTokenExp(candidate);
    if (exp && exp > bestExp) {
      best = candidate;
      bestExp = exp;
    }
  };

  for (let i = 0; i < RESPONSE_TOKEN_HEADERS.length; i += 1) {
    consider(getHeader(headers, RESPONSE_TOKEN_HEADERS[i]));
  }

  // 2026-12-02 实测：token 快过期（剩 0.4 小时）时，续期响应会多出 set-cookie。
  // 新 token 可能就藏在 cookie 里，所以把 cookie 里的 JWT 也一起捞出来比较 exp。
  ["set-cookie", "cookie"].forEach((name) => {
    const raw = getHeader(headers, name);
    if (!raw) return;
    const found = extractJwt(raw);
    if (found) consider(found);
  });

  return best;
}

// 从 "a=1; token=eyJ...; Path=/" 这种串里揪出 JWT 形态的值。
function extractJwt(text) {
  const match = String(text || "").match(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g);
  if (!match || !match.length) return "";
  let best = "";
  let bestExp = 0;
  match.forEach((item) => {
    const exp = readTokenExp(item);
    if (exp && exp > bestExp) {
      best = item;
      bestExp = exp;
    }
  });
  return best;
}

/* ------------------------------ 定时签到 ------------------------------ */

// 当天已签到、只为尝试续期：只打一个续期请求，不碰签到接口。
function keepAlive(state, today) {
  const before = state.token;
  sendGet(state, DEFAULT_PLAZAS[0], `${PATH_REFRESH}?memberId=${encodeURIComponent(state.memberId)}&refreshFlag=1`, CHECK_TIMEOUT, (refresh) => {
    log(`续期返回：${refresh.error || preview(refresh.text)}`);
    log(`续期响应头字段：${Object.keys(refresh.headers || {}).join(", ") || "无"}`);
    const cookie = getHeader(refresh.headers || {}, "set-cookie");
    if (cookie) log(`续期下发 set-cookie：${maskJwts(cookie)}`);

    const after = readStateRaw();
    const renewed = after && after.token && after.token !== before;
    if (renewed) {
      log(`token 已被续期接口更换，新过期时间 ${formatTime(after.tokenExp) || "未知"}`);
      $notification.post(
        SCRIPT_NAME,
        "token 已自动续期",
        `新 token 有效期至 ${formatTime(after.tokenExp) || "未知"}，可以不用每天打开小程序了。`
      );
    } else {
      // 2026-12-05 实测：这里下发的 set-cookie 是 Max-Age=1800 的会话 cookie，不是 token。
      // 续期拿不到新 token，所以「每天打开一次小程序」是硬性要求，不再为它推通知。
      log("续期没有下发新 token（service 端只在登录时签发 24 小时 JWT）");
    }
    patchState({ lastRunAt: new Date().toISOString() });
    $done();
  });
}

// 记一条最近见过的 set-cookie（脱敏），诊断用；BoxJS 里能直接看到。
function rememberSetCookie(headers) {
  const raw = getHeader(headers || {}, "set-cookie");
  if (!raw) return;
  patchState({
    lastSetCookie: maskJwts(raw),
    lastSetCookieAt: new Date().toISOString(),
  });
}

// 打日志用：把 JWT 换成占位，其余保留（便于看结构），并截断长度。
function maskJwts(raw) {
  return truncate(
    String(raw || "").replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt>"),
    240
  );
}

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少凭证");
    $notification.post(SCRIPT_NAME, "缺少凭证", "请在微信中打开印享星小程序（任意页面）一次，让脚本抓到 token 后重试。");
    $done();
    return;
  }

  // token 只有 24 小时，定时任务一天跑多次（8-20 点每 2 小时）才能真正兜住，
  // 所以当天已签过就直接退出：不请求、不通知、不写库。
  const today = todayInChina();
  if (state.lastSignDate === today && (state.lastCheck === true || state.lastResult === "already")) {
    if (tokenExpiredAt(state)) {
      // 今天已经签过了，token 过期也不影响今天；明天再提醒用户打开小程序即可。
      log(`今天（${today}）已签到，token 已过期，今天不需要再处理`);
      $done();
      return;
    }
    // 已签过也要在 token 快到期时续一次：2026-12-02 观察到「token 剩 0.4 小时」时
    // 续期响应会带 set-cookie，新 token 就在里面。续成了就能一直活下去。
    if (!tokenExpiresWithin(state, 6 * 3600 * 1000)) {
      log(`今天（${today}）已签到，token 还剩不少时间，本次不再请求`);
      $done();
      return;
    }
    log("今天已签到，但 token 快过期，做一次保活续期");
    keepAlive(state, today);
    return;
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  log(`v${SCRIPT_VERSION} 开始，memberId=${maskValue(state.memberId)}`);

  logTokenLifetime(state);
  const expired = tokenExpiredAt(state);
  if (expired) {
    const message = `token 已于 ${formatTime(expired)} 过期（按 JWT 的 exp 判定）。请在微信中打开印享星小程序任意页面重新抓取，之后当天下一次定时任务会自动补签。`;
    log(message);
    patchState({ lastResult: message, lastRunAt: new Date().toISOString(), lastCheck: null });
    $notification.post(SCRIPT_NAME, "token 已过期", message);
    $done();
    return;
  }

  // 与小程序启动时一致：带 refreshFlag=1 续期，失败不影响签到。
  sendGet(state, DEFAULT_PLAZAS[0], `${PATH_REFRESH}?memberId=${encodeURIComponent(state.memberId)}&refreshFlag=1`, CHECK_TIMEOUT, (refresh) => {
    if (refresh.error || !refresh.json) log(`token 续期未成功：${refresh.error || preview(refresh.text)}`);
    else log(`token 续期返回：${preview(refresh.text)}`);
    log(`续期响应头字段：${Object.keys(refresh.headers || {}).join(", ") || "无"}`);
    const refreshCookie = getHeader(refresh.headers || {}, "set-cookie");
    if (refreshCookie) log(`续期下发 set-cookie：${maskJwts(refreshCookie)}`);

    // 续期就明确报过期，说明本地 tokenExp 判断可能不准（例如服务端提前作废），
    // 这时立即收工，别再拿过期 token 去打 4 个必失败的请求。
    if (refresh.json && (refresh.json.status === 100002 || TOKEN_EXPIRED_PATTERN.test(String(refresh.json.message || "")))) {
      const message = "token 已过期（服务端 100002），请在微信中打开印享星小程序任意页面重新抓取。";
      finish(message, { lastCheck: null, lastSignDate: undefined, tokenExp: 0 }, "token 已过期", message);
      return;
    }

    choosePlaza(state, (choice) => {
      log(
        `候选商场：${describeProbes(choice.probed)} → 选 ${choice.plaza}${choice.reason === "reward" ? "（当日奖励更高）" : ""}`
      );
      resolvePlazaName(state, choice.plaza, (plazaName) => {
        runSignForPlaza(state, choice, plazaName || choice.plaza, deadline);
      });
    });
  });
}

function runSignForPlaza(state, choice, plazaLabel, deadline) {
  const plaza = choice.plaza;
  const check = choice.rules || { signed: null, activityEnabled: null, rewardPoint: 0, error: choice.error || "" };
  log(`目标商场：${plazaLabel}（${plaza}，isSign=${check.signed}，活动开启=${check.activityEnabled}）`);

  if (check.signed === true) {
    getMember(state, plaza, (member) => {
      const summary = buildSummary(check, member, plazaLabel);
      finish(
        summary,
        { lastCheck: true, lastSignDate: todayInChina(), checkedBeforeSign: true, plazaCode: plaza },
        "今日已签到",
        summary
      );
    });
    return;
  }

  if (check.error) log(`状态查询失败，仍继续签到：${check.error}`);
  if (check.activityEnabled === false) log(`商场 ${plaza} 签到活动未开启（status=N），仍尝试提交`);

  getMember(state, plaza, (before) => {
    sendPost(state, plaza, `${PATH_SIGN}?memberId=${encodeURIComponent(state.memberId)}`, SIGN_TIMEOUT, (sign) => {
      const outcome = classifySign(sign);
      if (!outcome.ok) {
        finish(
          `失败：${outcome.message}`,
          { lastCheck: check.signed, plazaCode: plaza, lastResult: outcome.message },
          "签到失败",
          outcome.message
        );
        return;
      }
      log(`签到请求返回：${preview(sign.text)}`);
      if (outcome.alreadySigned) {
        const summary = buildSummary(check, before, plazaLabel);
        finish(summary, { lastCheck: true, lastSignDate: todayInChina(), plazaCode: plaza }, "今日已签到", summary);
        return;
      }

      if (Date.now() > deadline) {
        const message = "签到请求已提交，但超出时间预算未复查，请在小程序确认。";
        finish(message, { lastCheck: null, lastSignDate: todayInChina(), plazaCode: plaza }, "签到已提交", message);
        return;
      }

      // 复查 + 取最新积分：只有当服务端确实记为已签时才报「签到成功」。
      checkRules(state, plaza, (verify) => {
        getMember(state, plaza, (after) => {
          const beforePoints = readPoints(before);
          const afterPoints = readPoints(after);
          const gained = beforePoints != null && afterPoints != null ? afterPoints - beforePoints : 0;
          if (verify.signed === true) {
            const summary = buildSummary(verify, after, plazaLabel, gained);
            finish(summary, { lastCheck: true, lastSignDate: todayInChina(), plazaCode: plaza }, "签到成功 ✅", summary);
            return;
          }
          const reason = verify.error ? `复查失败（${verify.error}）` : "状态复查仍未签到";
          const message = `签到请求已提交，但${reason}，请稍后在小程序确认。`;
          finish(message, { lastCheck: verify.signed, lastSignDate: todayInChina(), plazaCode: plaza }, "签到未确认", message);
        });
      });
    });
  });
}

// 商场名称只在第一次用到时请求一次，之后走 state.plazaNames 缓存。
function resolvePlazaName(state, plaza, callback) {
  const cache = (state && state.plazaNames) || {};
  if (cache[plaza]) {
    callback(cache[plaza]);
    return;
  }
  sendGet(state, plaza, `${PATH_PLAZA}?plazaCode=${encodeURIComponent(plaza)}&appType=0`, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    const name = data && typeof data === "object" ? String(data.plazaName || "").trim() : "";
    if (!name) {
      callback("");
      return;
    }
    const nextCache = Object.assign({}, cache);
    nextCache[plaza] = name;
    patchState({ plazaNames: nextCache });
    callback(name);
  });
}

// 候选商场：BoxJS 配置列表 > 默认列表（只有龙城万科里）。
function candidatePlazas(state) {
  const list = [];
  const push = (value) => {
    const code = value == null ? "" : String(value).trim();
    if (!code || list.indexOf(code) >= 0) return;
    list.push(code);
  };

  // 只认 BoxJS 配置或内置默认，不再把「抓包时所在的商场」塞进来——
  // 小程序默认打开的是印力中心（没有签到活动），混进候选只会浪费请求、还可能被兜底逻辑选中。
  const configured = parsePlazaList($persistentStore.read(PLAZAS_KEY), state);
  (configured.length ? configured : DEFAULT_PLAZAS).forEach(push);
  return list.slice(0, MAX_PLAZA_PROBES);
}

// BoxJS 里允许填多个商场，用逗号分隔；填 plazaCode 或商场名称都行（名称里可能有空格，所以不能按空格切）。
function parsePlazaList(raw, state) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text) return [];
  return text
    .split(/[,，;；\r\n]+/)
    .map((item) => resolvePlazaInput(item, state))
    .filter(Boolean);
}

// 名称 → plazaCode：先查内置别名，再用抓包/查询过的 state.plazaNames 反查；都不中就按原样当代码用。
function resolvePlazaInput(value, state) {
  const text = value == null ? "" : String(value).trim();
  if (!text) return "";
  if (PLAZA_ALIASES[text]) return PLAZA_ALIASES[text];

  const cache = (state && state.plazaNames) || {};
  const hit = Object.keys(cache).filter((code) => String(cache[code]).trim() === text)[0];
  return hit || text;
}

// 把所有候选商场都探一遍（rules 是只读接口），任何一个已签到就停——反正今天已经签过了。
function choosePlaza(state, callback) {
  const list = candidatePlazas(state);
  const probed = [];
  const next = (index) => {
    if (index >= list.length) {
      callback(pickPlaza(probed));
      return;
    }
    const plaza = list[index];
    checkRules(state, plaza, (rules) => {
      probed.push({ plaza, rules });
      if (rules.signed === true) {
        callback(pickPlaza(probed));
        return;
      }
      next(index + 1);
    });
  };
  next(0);
}

// 选中规则：已签到 > 活动开启且奖励最高 > 退化到第一个候选（宁多签不漏签）。
function pickPlaza(probed) {
  if (!probed.length) return { plaza: DEFAULT_PLAZAS[0], rules: null, probed, reason: "empty" };

  const signed = probed.filter((item) => item.rules && item.rules.signed === true)[0];
  if (signed) return { plaza: signed.plaza, rules: signed.rules, probed, reason: "signed" };

  const enabled = probed.filter((item) => item.rules && item.rules.activityEnabled === true);
  if (enabled.length) {
    let best = enabled[0];
    enabled.forEach((item) => {
      if ((item.rules.rewardPoint || 0) > (best.rules.rewardPoint || 0)) best = item;
    });
    return { plaza: best.plaza, rules: best.rules, probed, reason: enabled.length > 1 ? "reward" : "only" };
  }

  const first = probed[0];
  return { plaza: first.plaza, rules: first.rules, probed, reason: "fallback" };
}

function describeProbes(probed) {
  if (!probed || !probed.length) return "无";
  return probed
    .map((item) => {
      const rules = item.rules || {};
      const flags = [];
      if (rules.signed === true) flags.push("已签");
      else if (rules.activityEnabled === false) flags.push("无活动");
      if (rules.rewardPoint) flags.push(`奖励${rules.rewardPoint}`);
      return `${item.plaza}${flags.length ? `（${flags.join("/")}）` : ""}`;
    })
    .join(" / ");
}

function checkRules(state, plaza, callback) {
  const url = `${PATH_RULES}?memberId=${encodeURIComponent(state.memberId)}&phoneNumber=${encodeURIComponent(state.phoneNumber || "")}`;
  sendGet(state, plaza, url, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    if (!data || typeof data !== "object") {
      callback({
        signed: null,
        activityEnabled: null,
        rewardPoint: 0,
        error: result.error || preview(result.text) || `HTTP ${result.status || "未知"}`,
      });
      return;
    }
    callback({
      signed: normalizeFlag(data.isSign),
      activityEnabled: data.status == null ? null : String(data.status).toUpperCase() === "Y",
      rewardPoint: Number(data.point) || 0,
      raw: data,
      error: "",
    });
  });
}

function getMember(state, plaza, callback) {
  const url = `${PATH_MEMBER}?phoneNumber=${encodeURIComponent(state.phoneNumber || "")}`;
  sendGet(state, plaza, url, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    callback(data && typeof data === "object" ? data : null);
  });
}

// 抓包时会先后经过多个商场，把它们记下来当兜底候选。
function mergePlazas(previous, plazaCode) {
  const list = [];
  const push = (value) => {
    const code = value == null ? "" : String(value).trim();
    if (!code || list.indexOf(code) >= 0) return;
    list.push(code);
  };
  (Array.isArray(previous) ? previous : []).forEach(push);
  push(plazaCode);
  return list.slice(-5);
}

function classifySign(sign) {
  if (sign.error) return { ok: false, message: `网络请求失败：${sign.error}` };
  const json = sign.json || {};
  const message = String(json.message || "").trim();
  // 先把业务语义判完，再看 status：限流也可能回 200 或别的 envelope。
  if (json.status === -2 || ALREADY_SIGNED_PATTERN.test(message)) return { ok: true, alreadySigned: true };
  // 限流与凭证失效是两回事：提示稍后重试，不要再连着重跑。
  if (RATE_LIMIT_PATTERN.test(message)) {
    return { ok: false, message: `服务端限流（${message}），过一会儿再手动运行一次` };
  }
  if (json.status === 100002 || TOKEN_EXPIRED_PATTERN.test(message)) {
    return { ok: false, message: `token 已过期（${message || "100002"}），请在微信中打开印享星小程序任意页面重新抓取` };
  }
  if (json.status === 100001) {
    return { ok: false, message: "token 已失效（服务端返回 100001），请重新打开小程序抓取" };
  }
  if (json.status === 303) {
    return { ok: false, message: "签到异常（服务端返回 303）：商场参数 plazaCode 缺失或不匹配，请重新打开要签到的小程序页面后重试" };
  }
  // 接口没有业务 code，status=200 即视为已受理；是否真的签上由后续复查判定。
  if (json.status === 200) return { ok: true };
  if (TOKEN_INVALID_PATTERN.test(message)) {
    return { ok: false, message: `token 已失效（${message}），请重新打开小程序抓取` };
  }
  if (!sign.json) return { ok: false, message: `HTTP ${sign.status || "未知"}：${preview(sign.text)}` };
  return { ok: false, message: `status ${json.status == null ? "未知" : json.status}：${message || preview(sign.text)}` };
}

// 通知标题已经说明结论，正文只放细节，不要把结论再重复一遍。
function buildSummary(check, member, plazaLabel, gained) {
  const parts = [];
  if (plazaLabel) parts.push(plazaLabel);
  const points = readPoints(member);
  if (points != null) parts.push(`积分 ${points}${gained > 0 ? `（+${gained}）` : ""}`);
  // 只有在拿不到积分变化时才退回展示规则里的固定奖励值，避免两处重复。
  if (!(gained > 0) && check && check.rewardPoint) parts.push(`签到奖励 ${check.rewardPoint}`);
  return parts.join("，");
}

function readPoints(member) {
  if (!member) return null;
  const value = Number(member.points);
  return Number.isFinite(value) ? value : null;
}

function finish(logMessage, patch, title, body) {
  log(String(logMessage).replace(/\n/g, " / "));
  patchState(Object.assign({ lastResult: logMessage, lastRunAt: new Date().toISOString() }, patch));
  const state = readStateRaw();
  const hint = state && tokenExpiresWithin(state, 4 * 3600 * 1000) ? "⚠️ token 今天到期，记得打开一次小程序" : "";
  $notification.post(SCRIPT_NAME, title, hint ? `${body}\n${hint}` : body);
  $done();
}

// token 剩余有效期小于给定毫秒数时返回 true。
function tokenExpiresWithin(state, ms) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) return false;
  return exp - Date.now() < ms;
}

/* ------------------------------ 请求 ------------------------------ */

function buildHeaders(state, plazaCode) {
  const headers = Object.assign({}, (state && state.headers) || {});
  // 服务端按 header 校验，缺一个都会 401/303，这里保证关键项一定存在。
  headers.token = state.token;
  headers.memberId = state.memberId;
  headers.plazaCode = plazaCode;
  headers.plazzaCode = plazaCode;
  // 小程序里 orgCode 与 plazaCode 始终相等，覆盖商场时一起跟随。
  headers.orgCode = plazaCode;
  headers.appType = headers.appType || "0";
  headers.type = headers.type || "0";
  headers.sysType = headers.sysType || "0";
  headers.vUnionCode = headers.vUnionCode || "U001";
  headers.appid = headers.appid || "wxeee2a26f00bc7701";
  if (state.phoneNumber) headers.phoneNumber = state.phoneNumber;
  return headers;
}

function sendGet(state, plazaCode, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ GET [${plazaCode}] ${truncate(path, 120)}`);
  $httpClient.get({ url, headers: buildHeaders(state, plazaCode), timeout: timeoutSeconds }, (error, response, data) => {
    adoptTokenFromResponse(state, response);
    callback(wrapResponse(error, response, data));
  });
}

// 关键：不传 body。带 body 但签名不符会被判 100001 非法请求。
function sendPost(state, plazaCode, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ POST [${plazaCode}] ${truncate(path, 120)}（空 body）`);
  $httpClient.post({ url, headers: buildHeaders(state, plazaCode), timeout: timeoutSeconds }, (error, response, data) => {
    adoptTokenFromResponse(state, response);
    callback(wrapResponse(error, response, data));
  });
}

// cron 的 $httpClient 请求不经过 MITM，所以响应头里的轮换 token 要在这里自己接住；
// 接住后直接改内存里的 state，后续请求立刻用新 token。
function adoptTokenFromResponse(state, response) {
  const headers = (response && response.headers) || {};
  rememberSetCookie(headers);
  const fresh = findResponseToken(headers);
  if (!fresh || !state || state.token === fresh) return;
  state.token = fresh;
  state.tokenExp = readTokenExp(fresh);
  state.tokenUpdatedAt = new Date().toISOString();
  patchState({ token: fresh, tokenExp: state.tokenExp, tokenUpdatedAt: state.tokenUpdatedAt });
  log(`响应头下发新 token，已更新（过期时间 ${formatTime(state.tokenExp) || "未知"}）`);
}

function wrapResponse(error, response, data) {
  const headers = (response && response.headers) || {};
  if (error) return { error: String(error), status: 0, text: "", json: null, headers };
  const status = Number((response && (response.status || response.statusCode)) || 0);
  const text = typeof data === "string" ? data : String(data == null ? "" : data);
  return { error: "", status, text, json: safeParse(text), headers };
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

// 打印剩余有效期；不足 4 小时时明确提示需要重新抓取，免得第二天突然失败。
function logTokenLifetime(state) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) {
    log("token 过期时间未知（不是 JWT 或 payload 里没有 exp）");
    return;
  }
  const leftMs = exp - Date.now();
  const leftHours = (leftMs / 3600000).toFixed(1);
  if (leftMs <= 0) {
    log(`token 已于 ${formatTime(exp)} 过期`);
    return;
  }
  log(`token 剩余有效期 ${leftHours} 小时（过期时间 ${formatTime(exp)}）`);
  if (leftMs < 4 * 3600000) {
    log("token 快过期，请在微信中打开一次印享星小程序以更新 token");
  }
}

// JWT payload 里有 iat/exp，直接解出过期时间（毫秒）；解不出来返回 0。
function readTokenExp(token) {
  const text = String(token || "").trim();
  const parts = text.split(".");
  if (parts.length !== 3) return 0;
  const payload = safeParse(base64UrlDecode(parts[1]));
  const exp = payload && Number(payload.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

// 已过期返回过期时间（毫秒），未过期或不知道返回 0。
function tokenExpiredAt(state) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) return 0;
  return Date.now() >= exp - TOKEN_EXPIRED_KEY_MS ? exp : 0;
}

function formatTime(ms) {
  const value = Number(ms);
  if (!value) return "";
  const d = new Date(value + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

// JSCore 里没有 Buffer/atob，自己解 base64url。
function base64UrlDecode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let text = String(input || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
  while (text.length % 4) text += "=";
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === "=") break;
    const value = alphabet.indexOf(ch);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      const byte = (buffer >> bits) & 0xff;
      output += String.fromCharCode(byte);
    }
  }
  // payload 是 UTF-8
  try {
    return decodeURIComponent(
      output
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join("")
    );
  } catch (error) {
    return output;
  }
}

function parseQuery(url) {
  const query = {};
  const index = String(url).indexOf("?");
  if (index < 0) return query;
  String(url)
    .slice(index + 1)
    .split("#")[0]
    .split("&")
    .forEach((pair) => {
      if (!pair) return;
      const [rawKey, rawValue] = pair.split("=");
      const key = decodeURIComponent(rawKey || "");
      if (!key) return;
      query[key] = decodeURIComponent(rawValue || "");
    });
  return query;
}

function normalizeFlag(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === "string") {
    const text = value.trim().toUpperCase();
    if (text === "Y" || text === "TRUE" || text === "1") return true;
    if (text === "N" || text === "FALSE" || text === "0" || text === "") return false;
  }
  return null;
}

function todayInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
}

function readStateRaw() {
  const raw = $persistentStore.read(STATE_KEY);
  return safeParse(raw);
}

function readState() {
  const state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  if (typeof state.token !== "string" || !state.token) return null;
  if (!state.memberId || !state.plazaCode) return null;
  return state;
}

function writeState(state) {
  return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
}

function patchState(patch) {
  const state = readStateRaw();
  if (!state) return;
  writeState(Object.assign({}, state, patch));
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

function maskValue(value) {
  const text = String(value || "");
  if (text.length <= 6) return "***";
  return `${text.slice(0, 3)}***${text.slice(-3)}`;
}

function preview(value) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ");
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}
