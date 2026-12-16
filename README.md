# magpie-plugin-12zx

Magpie 的 12ZX 公益站插件（provider id：`12zx`）：

- **模型供应商**：模型网关 `https://api.12zx.net/v1`，使用站点开放的 OpenAI **Responses** 接口；站点目前关闭 Chat Completions 和 Anthropic Messages 接口。上下文窗口默认 200K，支持 Magpie 的单模型 / 整站上下文设置覆盖。
- **自动登录**：在专用浏览器（Edge / Chrome 独立配置目录）打开 `https://www.12zx.net/auth`，登录一次后长期复用。登录支持账号密码 + 滑块验证，或 Google / GitHub / Telegram 第三方登录。
- **自动获取 API 令牌**：主站登录后，通过 12ZX 单点登录进入 `https://api.12zx.net` 控制台，复用已有可用令牌，或自动创建一个名为 `magpie-plugin-12zx` 的无限额度令牌，作为模型 API Key。
- **自动签到**：调用主站 `POST /api/users/me/checkin`，按北京时间判断当天是否已签到，已签到不会重复提交。
- **自动兑换**：签到后调用 `POST /api/user/exchange`，把可用算力兑换为公益站 `$`（`public-ai`）。默认兑换全部可用算力，可在选项里限制数量或关闭自动兑换。
- **防重复兑换**：兑换请求带 `requestId`，提交前先落盘；结果未确认时下次使用同一请求重试，不会重复扣减算力。

## 安装

```powershell
magpie plugin add "C:\path\to\magpie-plugin-12zx"
magpie plugin login 12zx
```

首次登录会弹出专用浏览器窗口，完成 12ZX 登录后自动继续，不需要在 Magpie 里填写账号密码或验证码。之后签到、兑换和余额查询都在后台无窗口运行。

如果控制台自动登录或自动创建令牌失败，可以使用第二种登录方式 `12ZX API Key（仅模型调用）`，手动填入在 `https://api.12zx.net` 创建的 `sk-...` 令牌；但签到和兑换仍需要先完成浏览器登录。

## 配置项

在 Magpie 插件 Options 中可调：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://api.12zx.net/v1` | 模型网关 |
| `siteBase` | `https://www.12zx.net` | 主站（登录 / 签到 / 兑换） |
| `consoleBase` | `https://api.12zx.net` | 公益站控制台（获取 API 令牌） |
| `contextWindow` | `200000` | 默认上下文窗口 |
| `outputWindow` | `32000` | 默认输出窗口 |
| `autoExchange` | `true` | 签到后自动把算力兑换为公益站 `$` |
| `exchangePoints` | `0` | `0` 表示全部可用算力；正数表示每次最多兑换的算力 |
| `exchangeOfferId` | `public-ai` | 兑换商品 ID |

## 安全说明

- 浏览器登录态只保存在 `%LOCALAPPDATA%\magpie\12zx-web\browser`（或 `$XDG_DATA_HOME/magpie/12zx-web/browser`），插件不读取、不导出 Cookie。
- 兑换待确认记录保存在 `%LOCALAPPDATA%\magpie\12zx-web\state`，只包含请求参数（不含 Cookie）。
- 自动创建令牌只在控制台没有可用令牌时发生，名称为 `magpie-plugin-12zx`。
- 首次兑换公益站额度前，需要在 `https://www.12zx.net/products/exchange` 完成公益站账号关联；未关联时插件会提示，不会提交兑换。

## 开发

```powershell
npm install
npm test
```
