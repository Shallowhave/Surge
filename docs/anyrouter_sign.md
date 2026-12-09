# AnyRouter 签到

## 站点改版说明（重要）

AnyRouter 已升级到 **v1.0.0-rc.52**，认证与签到接口全部变了，v1 的「session + `New-API-User` + `/api/user/sign_in`」方案已失效。当前实现按新版接口编写，脚本版本 `2.0.0`。

| 项目 | 旧（v1，已失效） | 新（v2，当前） |
| --- | --- | --- |
| 认证 | `Cookie: session=…` + `New-API-User: <id>` | `Authorization: Bearer <access_token>` |
| 长期凭证 | `session` cookie | `new_api_refresh` cookie（形如 `<sid>.<hash>`） |
| 凭证来源 | `GET /api/user/self` | `POST /api/user/auth/refresh`（响应含 `user.id`） |
| 签到接口 | `POST /api/user/sign_in` | `POST /api/user/checkin` |
| 签到状态 | 无 | `GET /api/user/checkin?month=YYYY-MM` |
| 有效期 | 未知 | `access_token` 15 分钟；`new_api_refresh` 约 30 天 |

## 认证流程

```text
POST /api/user/auth/refresh
Cookie: new_api_refresh=<sid>.<hash>
Content-Length: 0
    ↓
{ "success": true,
  "data": { "access_token": "<JWT>", "access_expires_at": 1796006279,
            "token_type": "Bearer",
            "session": { "sid": "...", "current": true },
            "user": { "id": 34818, "display_name": "...", ... } } }
Set-Cookie: new_api_refresh=<新值>   ← 每次刷新都轮换
```

所以真正要长期保存的是 **`new_api_refresh`**，`access_token` 只是 15 分钟缓存。脚本在 `access_expires_at` 前 60 秒自动续期，并把响应里轮换的新 `new_api_refresh` 立刻写回存储 —— 不同步写回，下一次请求必然 401。

## 签到流程

```text
1. 续期（token 快过期时才调用）
2. GET  /api/user/checkin?month=YYYY-MM   → data.stats.checked_in_today
3. 已签到 → 结束；未签到 → POST /api/user/checkin（空 body）
4. GET  /api/user/self                    → quota / used_quota
5. GET  /api/status                       → quota_per_unit（多账号只请求一次）
```

第 2 步是必需的：`POST /api/user/checkin` 是幂等的，今天已签过再提交仍返回 `success: true`，只看它无法区分「首签」和「早就签过」。所以先查状态，已签到就不再发 POST。

响应示例：

```json
GET  {"data":{"enabled":true,"stats":{"checked_in_today":false,"checkin_count":0,"records":[]}},"success":true}
POST {"data":{"checkin_date":"2026-11-30","quota_awarded":25000000},
      "message":"Check-in successful","success":true}
```

## 动态验证

站点前置阿里云 WAF，异常流量返回混淆 JS，要求算出 `acw_sc__v2` cookie 后重试：

```text
arg1      = 页面里的 40 位十六进制串
shuffled  = arg1 按固定置换表（40 项）重排
cookie    = 每 2 位十六进制与固定掩码 XOR 后拼回，共 40 位
```

脚本只复现这套「置换 + XOR」变换，**不执行服务端下发的 JS**；置换表或掩码一变，`solveChallenge` 直接报「动态验证格式已变化，请更新脚本」，不盲发请求。每个接口最多重试 3 次。

## 使用步骤

1. 安装 `Module/anyrouter_sign.sgmodule`，确认 Surge 已启用 MITM 并在设备上信任了证书。
2. 用浏览器登录 `anyrouter.top`，打开「个人设置」（`/profile`）或刷新控制台。
3. 脚本拦截 `POST /api/user/auth/refresh`（或 `GET /api/user/self`）的响应，校验通过后通知「凭证获取成功」，账号写入 BoxJS。
4. 之后每天 9:30 自动签到；多账号换号重复第 2 步（最多 10 个）。

## 凭证校验规则

| 条件 | 说明 |
| --- | --- |
| URL 命中 `^https://anyrouter.top/api/user/(?:auth/refresh\|self)(\?.*)?$` | 与模块 `pattern` 一致 |
| HTTP 200 且响应是 JSON 且 `success === true` | 非 JSON（风控 HTML）直接放行 |
| `user.id`（refresh）或 `data.id`（self）为正安全整数 | 用户 ID |
| 请求头 `User-Agent` 唯一且非空 | 站点会校验，必须原样回放 |
| 能拿到 `new_api_refresh` cookie | 拿不到就不存半条记录 |

响应 `Set-Cookie` 里轮换的新值优先于请求里的旧值。

## 与上游实现的差异

上游 [zxc-1/Scripts](https://github.com/zxc-1/Scripts/blob/main/Surge/anyrouter.surge.js) 针对旧接口（`sign_in` + `session`），当前已不可用。本实现在其结构基础上：

- 适配新接口（`checkin` + Bearer），并区分 `access_token`（短期）与 `new_api_refresh`（长期）。
- 先查状态再签到，避免把「今日已签到」报成新签成功。
- 补上用户 ID 与昵称（上游返回值漏了 `id`，多账号通知会显示 `账号 undefined`）。
- 额度单位失败后允许下一个账号重试（上游 `||=` 会缓存 rejected promise，一个账号失败拖累全部）。
- 凭证遮蔽每次通知前重算，轮换后的新值同样隐藏（含 `Bearer` 前缀）。
- 内部 240 秒预算，超出后剩余账号标记「跳过」并提示手动重跑。
- 旧版 v1 存储会明确提示「旧版凭证已失效，请重新登录抓取」，不会静默失败。

## 额度展示

`quota`（剩余）与 `used_quota`（已用）来自 `/api/user/self`，单位取 `/api/status` 的 `quota_per_unit`：

```text
剩余额度: $x.xx｜已用: $y.yy｜总额度: $z.zz
```

签到成功时额外显示「本次奖励: $n.nn」（`quota_awarded / quota_per_unit`）。多账号追加合计行。额度查询失败只影响额度文案，不会把签到判成失败。

## 配置项

BoxJS「AnyRouter 签到」：

- **账号凭证**（`shallowhave_anyrouter_accounts`）：自动维护的 JSON，`{version:2, accounts:[{id, refresh, session, userAgent, displayName, accessToken, accessExpiresAt}]}`。含凭证，勿分享；清空为 `{}` 可移除全部账号。
- **最近一次签到结果**（`shallowhave_anyrouter_last_result`）：每次签到后自动写入 `{at, state, summary, accounts:[{id, name, kind, message, awarded, quota}]}`，北京时间。`console.log` 只进 Surge 内存日志，通知划掉就没了，这里可以随时回看；清空不影响签到。

模块参数：

- **定时签到**：默认 `30 9 * * *`。
- **禁用抓取**：填 `#` 可停用 http-response 抓取（不影响定时签到）。
- **禁用MITM**：填 `#` 可停用 `anyrouter.top` 的 MITM。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 「没有已保存账号」 | 还没抓取，或清空了凭证；重新登录打开「个人设置」 |
| 「旧版凭证已失效」 | 存储里是 v1 格式，清空为 `{}` 后重新抓取 |
| 「刷新登录态失败…请重新登录抓取」 | `new_api_refresh` 过期（约 30 天），重新登录抓取 |
| 「账号存储格式无效」 | BoxJS 里的 JSON 被改坏，清空为 `{}` 后重新抓取 |
| 「最多支持 10 个账号」 | 先删掉停用账号再抓新的 |
| 「站点当前未开启签到活动」 | 服务端 `enabled: false`，等站点恢复 |
| 「动态验证格式异常」 | WAF 换了算法，需要更新脚本 |
| 「网络请求失败…结果未确认」 | 网络层错误，签到结果未知，稍后手动重跑 |

## 测试

```bash
node --test tests/anyrouter_sign.test.cjs
```

21 个用例覆盖：refresh/self 两种抓取来源、凭证校验（缺 refresh / 非 200 / 非 JSON / ID 异常 / 缺 UA）、会话轮换与写回、10 账号上限、token 过期自动续期、有效 token 不续期、先查状态再签到、站点关闭签到、动态验证解算与重试上限、额度换算与合计、失败分类、凭证遮蔽、v1 旧存储提示。
