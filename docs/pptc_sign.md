# PP停车签到

## 模块说明

PP停车小程序（`app_id=wxa204074068ad40ef`，后端 4pyun 泊云，宿主域 `user-api.4pyun.com`）的积分签到接口：

```text
GET https://user-api.4pyun.com/rest/2.0/bonus/reward/task/status?app_id=wxa204074068ad40ef&purpose=app%3Auser%3Acheckin
GET https://user-api.4pyun.com/rest/2.0/bonus/reward/acquire?app_id=wxa204074068ad40ef&purpose=app%3Auser%3Acheckin&subscribe=0
```

鉴权只靠请求头 `Authorization: Bearer <token>`，请求体为空，不需要签名或加密：

| Header | 值 |
| --- | --- |
| `Authorization` | `Bearer <token>` |
| `content-type` | `application/x-www-form-urlencoded` |
| `X-ENCRYPTION` | `0` |
| `User-Agent` | 微信内置浏览器 UA |
| `Referer` | `https://servicewechat.com/<app_id>/1093/page-frame.html` |

## token 从哪来（为什么必须打开小程序一次）

token 由微信登录通道（`mmtls`，HAR 里是 `http://157.148.36.22/mmtls/...` 的加密二进制）签发，**不经过任何可解密的 HTTPS 请求**，也没有独立的账号密码登录接口。所以脚本无法自行登录：

- 模块带一条 `http-request` 规则，拦截 `user-api.4pyun.com` 的请求，把 `Authorization` 里的 Bearer token 存进 BoxJS。
- 之后由 cron 用这个 token 直接签到。
- token 失效时（HTTP 401/403 或响应报未授权）通知「凭证已失效」，在微信里重新打开一次小程序即可自动续上。

### 能不能自动续期

**不能。** 依据（2026-12-05 抓包）：

- 9 个 `user-api.4pyun.com` 响应的头部只有 `Date`、`Content-Type`、`X-RateLimit-*`，**没有 `set-cookie`，也没有任何下发新 token 的头**，与印享星那种「响应头轮换 token」的机制不同。
- token 由微信登录通道（`mmtls`）签发，HAR 里对应的是一批加密二进制请求，解不出来；HAR 中也没有任何 HTTPS 的登录/刷新接口。
- token 不是 JWT，看不到 `exp`，有效期未知。

所以只能做到「打开小程序即续上」：失效通知 → 在微信打开一次 PP停车 → 脚本自动接住新 token。
为了反推有效期，state 里会记录 `tokenChangedAt`、`tokenChangedCount` 与 `lastTokenLifeHours`（上一代 token 活了多久）；跑几天看这三个字段就知道多久需要打开一次小程序。

## 签到判定

`task/status` 返回当周期的签到列表，`cycle[]` 每项形如：

```json
{"name":"12-05","combo":1,"value":1,"cajole_text":"+1积分","progress":2}
```

- `name` 是 **MM-DD（北京时间）**，`combo` 是连续签到天数，`value` 是当天奖励积分。
- `progress` 是当日签到进度。抓包里**签到后**实测为 `2`（顶层 `progress` 与 `cycle[0].progress` 一致）；**2026-12-06 实机确认**：当天已签时 `progress > 0`，脚本据此判「今日已签到」并跳过 `acquire`，与小程序内状态一致。未签时的 `progress` 仍未见真实样本，脚本按「非 0 即已签」处理。

`acquire` 成功时：

```json
{"code":"1001","payload":{"value":1,"message":"签到获得1积分\r\n还差2天，签到更多积分","link":"","grant_serial":"70202612051536080755048994","combo":1}}
```

所有接口的成功码都是字符串 `"1001"`，其余按失败处理并通知响应里的 `payload.message`。

## 执行流程

| 步骤 | 请求 | 判定 | 结果 |
| --- | --- | --- | --- |
| 1. 查状态 | `GET task/status` | `code === "1001"` 且当日 `progress > 0` | 通知「今日已签到」，**不提交** |
| 2. 签到 | `GET reward/acquire` | `code === "1001"` | 通知「签到成功 ✅」，附服务端文案与连续天数 |
| 2'. 兜底 | 同上 | 响应文案含「已签到 / 重复签到」 | 通知「今日已签到」 |
| 3. 失败 | 同上 | 其他 | 通知「签到失败」+ 服务端 `payload.message` |

失败与「已签到」通知按天去重：同一天同一结果只推一次，cron 跑两次不会刷屏。当天确认签过后，后续 cron 直接退出，不再发请求。

## 安装与首次抓取

```text
https://raw.githubusercontent.com/Shallowhave/Surge/main/Module/pptc_sign.sgmodule
```

1. 在 Surge 中开启 MITM 并安装、信任证书，确认 `user-api.4pyun.com` 被解密。
2. 在微信中打开「PP停车」小程序任意页面（首页即可，会拉 `task/status`、`balance` 等接口）。
3. 收到「已获取凭证」通知即完成，之后可关闭小程序，由定时任务签到。
4. 默认每日 9:10 与 21:10 各跑一次（设备时区）。晚上那次是给「早上 token 已失效、白天重新抓到」留的补签机会，当天已签会自动跳过。Cron 默认值写成 `10 9-21/12 * * *`，不用 `10 9,21 * * *`：模块参数用**英文逗号**分隔，cron 里带逗号会被切成两个参数导致任务跑不起来。
5. 需要换账号时，用目标账号重新打开小程序，脚本会接住新 token（10 分钟内只通知一次）。

模块安装后也可以在 BoxJS 里手动运行「手动执行 PP停车签到」。

## BoxJS

| Key | 说明 |
| --- | --- |
| `shallowhave_pptc_state` | 自动维护的 JSON：`token`、`appId`、`lastSignDate`、`lastCheck`、`lastResult`、`lastRunAt`、`capturedAt`，以及观察用的 `tokenChangedAt`、`tokenChangedCount`、`lastTokenLifeHours`。含 token，请勿分享；清空为 `{}` 后重新打开小程序即可再抓。 |

## 验证边界

- **抓包确认**：两个接口的路径、方法、query 参数、必需 header、成功码 `"1001"`、`acquire` 成功响应的 `payload.message`/`combo`/`value` 字段、`status` 的 `cycle[]` 结构与签到后 `progress=2`。
- **实机确认**（2026-12-06）：token 抓取正常；当天已签时 `task/status` 的 `progress > 0`，脚本判「今日已签到」并跳过，与小程序内状态一致。
- **推断未验证**：签到前 `progress` 是否为 0（尚无样本）；token 的实际有效期（不是 JWT，看不到 `exp`，也看不到刷新接口）；已签到时 `acquire` 的返回文案（当前不会调用，仅作兜底识别）；`acquire` 成功后「连续签到天数」是否与 status 的 `combo` 一致。
- 如果哪天通知说「今日已签到」但小程序里其实没签，说明 `progress` 语义变了，把那次 `task/status` 响应发出来即可修正。
