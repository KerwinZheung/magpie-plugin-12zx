import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_OUTPUT, resolveContext, withSavedWindows } from "./contexts.mjs";
import {
  hash, dayOf, object, parseAuthUser, profileOf, extractTokenList, pickToken,
  exchangeFlow, runDaily, extractModels, sameDay,
} from "./logic.mjs";

const PROVIDER = "12zx";
const DEFAULT_SITE = "https://www.12zx.net";
const DEFAULT_CONSOLE = "https://api.12zx.net";
const DEFAULT_GATEWAY = "https://api.12zx.net/v1";
const TOKEN_NAME = "magpie-plugin-12zx";
const DAILY_ACTION = {
  id: "daily-checkin",
  label: "签到并兑换算力",
  confirm: "将执行 12ZX 每日签到，并按设置把可用算力兑换为公益站 $。",
};

const storeRoot = () =>
  join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "magpie", "12zx-web");
const profileDir = () => join(storeRoot(), "browser");
const stateDir = () => join(storeRoot(), "state");

class Notice extends Error {}
const detail = (error) => (error instanceof Notice ? error.message : "12ZX 请求失败，请检查网络后重试，或重新登录插件。");
const check = (ok, message) => { if (!ok) throw new Notice(message); };

// Reuse only the model key of the existing 12ZX provider on its official gateway.
function savedProviderKey(gateway) {
  if (!/^https:\/\/(?:ai|api)\.12zx\.net\/v1$/.test(gateway)) return "";
  try {
    const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "providers.json");
    const provider = JSON.parse(readFileSync(config, "utf8")).providers?.find((item) => item.id === PROVIDER);
    const url = String(provider?.responses || provider?.api || "").replace(/\/+$/, "");
    return url === gateway && typeof provider?.key === "string" ? provider.key.trim() : "";
  } catch {
    return "";
  }
}

async function openWindow(interactive) {
  mkdirSync(storeRoot(), { recursive: true, mode: 0o700 });
  const { chromium } = await import("playwright-core");
  for (const channel of ["msedge", "chrome"]) {
    try {
      return await chromium.launchPersistentContext(profileDir(), {
        channel,
        headless: !interactive,
        locale: "zh-CN",
        viewport: { width: 1280, height: 850 },
        chromiumSandbox: true,
        timeout: 15000,
      });
    } catch (error) {
      if (!/not found|doesn.t exist|not installed|executable|ENOENT/i.test(String(error?.message || error))) throw error;
    }
  }
  throw new Notice("无法打开 12ZX 专用浏览器：请确认已安装 Edge 或 Chrome，且没有其他 12ZX 登录或签到正在运行。");
}

async function until(page, end, poll, message, signal) {
  while (Date.now() < end) {
    check(!page.isClosed() && !signal?.aborted, "已取消 12ZX 浏览器操作。");
    const value = await poll();
    if (value) return value;
    await delay(700, undefined, { signal }).catch(() => {});
  }
  throw new Notice(message);
}

async function pageApi(page, url, { method = "GET", body } = {}) {
  const result = await page.evaluate(async ({ url, method, body }) => {
    try {
      const response = await fetch(url, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
      return { status: response.status, ok: response.ok, data };
    } catch (error) {
      return { status: 0, ok: false, data: null, error: String(error?.message || error) };
    }
  }, { url, method, body });
  if (result.status === 0) throw new Notice("12ZX 页面请求失败，请检查网络后重试。");
  return result;
}

async function siteUser(page) {
  const result = await pageApi(page, `${page.siteBase}/api/auth/user`);
  return parseAuthUser(result);
}

async function siteLogin(page, end, signal) {
  const user = await siteUser(page);
  if (user) return user;
  await page.goto(`${page.siteBase}/auth?next=%2Faccount%2Fgrowth%3Ftab%3Dcheckin`, { waitUntil: "domcontentloaded", timeout: 30000 });
  return until(page, end, async () => {
    const current = new URL(page.url());
    if (current.origin !== new URL(page.siteBase).origin) return null;
    return await siteUser(page);
  }, "请在浏览器完成 12ZX 登录（账号密码 + 滑块验证或第三方登录），登录后会自动继续。", signal);
}

async function consoleSelf(page) {
  const result = await pageApi(page, `${page.consoleBase}/api/user/self`);
  if (!result.ok || result.data?.success === false) return null;
  const data = result.data?.data || result.data;
  return object(data) && (data.id || data.userId) ? data : null;
}

async function consoleKey(ctx, page, end, signal) {
  const consolePage = await ctx.newPage();
  consolePage.siteBase = page.siteBase;
  consolePage.consoleBase = page.consoleBase;
  try {
    await consolePage.goto(`${page.consoleBase}/login`, { waitUntil: "domcontentloaded", timeout: 30000 });
    const self = await consoleSelf(consolePage);
    if (!self) {
      // Replicate the console's own OIDC button: state + authorization endpoint.
      const state = await pageApi(consolePage, `${page.consoleBase}/api/oauth/state`);
      const status = await pageApi(consolePage, `${page.consoleBase}/api/status`);
      const info = status.data?.data || {};
      check(state.data?.data && info.oidc && info.oidc_authorization_endpoint && info.oidc_client_id,
        "公益站控制台未启用 12ZX 单点登录，无法自动获取 API 令牌。");
      const server = String(info.server_address || page.consoleBase).replace(/\/+$/, "");
      const target = new URL(info.oidc_authorization_endpoint);
      target.searchParams.set("client_id", info.oidc_client_id);
      target.searchParams.set("redirect_uri", `${server}/oauth/oidc`);
      target.searchParams.set("response_type", "code");
      target.searchParams.set("scope", "openid profile email");
      target.searchParams.set("state", String(state.data.data));
      await consolePage.goto(target.href, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await until(consolePage, end, async () => {
        const current = new URL(consolePage.url());
        if (current.origin === new URL(page.consoleBase).origin) return await consoleSelf(consolePage);
        if (current.origin === new URL(page.siteBase).origin) {
          const approve = consolePage.getByRole("button", { name: /授权|同意|允许|Authorize|Approve/i }).first();
          if (await approve.isVisible().catch(() => false)) await approve.click({ timeout: 4000 }).catch(() => {});
        }
        return null;
      }, "已登录 12ZX，但未能自动完成公益站控制台单点登录；请在打开的窗口确认授权后重试。", signal);
    }
    const list = async () => extractTokenList((await pageApi(consolePage, `${page.consoleBase}/api/token`)).data);
    let token = pickToken(await list());
    if (!token || token.name !== TOKEN_NAME) {
      try {
        await pageApi(consolePage, `${page.consoleBase}/api/token/`, {
          method: "POST",
          body: {
            name: TOKEN_NAME, remain_quota: 0, unlimited_quota: true, expired_time: -1,
            concurrent_limit: 0, models: "", bound_pool_id: 0, subnet: "",
          },
        });
        const named = (await list()).find((item) => item.name === TOKEN_NAME && Number(item.status ?? 1) === 1);
        if (named) token = named;
      } catch { /* fall back to an existing enabled token */ }
    }
    check(token?.id !== undefined && token?.id !== null, "未能在 12ZX 控制台创建或找到可用的 API 令牌。");
    const keyResult = await pageApi(consolePage, `${page.consoleBase}/api/token/${encodeURIComponent(token.id)}/key`, { method: "POST" });
    const raw = keyResult.data?.data?.key ?? keyResult.data?.key;
    check(typeof raw === "string" && raw, "无法读取 12ZX API 令牌内容，请在 api.12zx.net 手动复制令牌后使用 API Key 登录方式。");
    return raw.startsWith("sk-") ? raw : `sk-${raw}`;
  } catch (error) {
    if (error instanceof Notice) throw error;
    throw new Notice("自动获取 12ZX API 令牌失败，请稍后重试或手动使用 API Key 登录方式。");
  } finally {
    await consolePage.close().catch(() => {});
  }
}

async function siteContext(page, auth) {
  await page.goto(`${page.siteBase}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  const user = await siteUser(page);
  check(user, "12ZX 登录已失效，请重新运行插件登录。");
  const id = String(user.id ?? user.userId ?? user.email ?? user.username);
  check(hash(id) === auth?.metadata?.webAccount, "12ZX 登录账号已切换，请重新登录插件。");
  return user;
}

function stateFile(auth, name) {
  return join(stateDir(), `${name}-${String(auth?.metadata?.webAccount || "account").slice(0, 20)}.json`);
}
function readState(file) {
  try { return JSON.parse(readFileSync(file, "utf8")) || {}; } catch { return {}; }
}
function writeState(file, value) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
function clearState(file) {
  try { unlinkSync(file); } catch { /* already gone */ }
}

async function doCheckin(auth, runtime) {
  const meta = auth?.metadata || {};
  if (!meta.webMode || !meta.webAccount) {
    return { outcome: "action_required", message: "请先运行 magpie plugin login 12zx，在浏览器登录 12ZX。" };
  }
  let ctx;
  try {
    ctx = await openWindow(false);
    const page = ctx.pages()[0] || await ctx.newPage();
    page.siteBase = runtime.siteBase;
    page.consoleBase = runtime.consoleBase;
    const user = await siteContext(page, auth);
    const userId = String(user.id ?? user.userId ?? user.email ?? user.username);
    const file = stateFile(auth, "exchange");
    const state = {
      value: readState(file),
      save(next) { this.value = next; writeState(file, next); },
    };
    const readProfile = async () => {
      const result = await pageApi(page, `${runtime.siteBase}/api/users/${encodeURIComponent(userId)}`);
      check(result.ok, `读取 12ZX 用户信息失败：${result.data?.message || `HTTP ${result.status}`}`);
      return profileOf(result.data);
    };
    const io = {
      profile: readProfile,
      refreshProfile: readProfile,
      checkin: async () => {
        const result = await pageApi(page, `${runtime.siteBase}/api/users/me/checkin`, { method: "POST" });
        check(result.ok && result.data?.success !== false,
          `12ZX 签到失败：${result.data?.message || result.data?.error || `HTTP ${result.status}`}`);
        return result.data?.data || result.data || {};
      },
      exchange: async () => exchangeFlow({
        getExchange: () => pageApi(page, `${runtime.siteBase}/api/user/exchange?page=1`),
        postExchange: (request) => pageApi(page, `${runtime.siteBase}/api/user/exchange`, { method: "POST", body: request }),
      }, state, runtime.options, dayOf()),
    };
    return await runDaily(io, runtime.options, dayOf());
  } catch (error) {
    const message = detail(error);
    return { outcome: /登录|账号已切换/.test(message) ? "action_required" : "failed", message };
  } finally {
    await ctx?.close().catch(() => {});
  }
}

async function usage(getAuth, runtime) {
  const auth = await getAuth();
  if (!auth?.metadata?.webMode || !auth.metadata.webAccount) {
    return { error: "未登录 12ZX 浏览器会话", windows: [] };
  }
  let ctx;
  try {
    ctx = await openWindow(false);
    const page = ctx.pages()[0] || await ctx.newPage();
    page.siteBase = runtime.siteBase;
    page.consoleBase = runtime.consoleBase;
    const user = await siteContext(page, auth);
    const userId = String(user.id ?? user.userId ?? user.email ?? user.username);
    const profileResult = await pageApi(page, `${runtime.siteBase}/api/users/${encodeURIComponent(userId)}`);
    const profile = profileOf(profileResult.data);
    const points = Number(profile.points);
    const level = Number(profile.level);
    const wallet = await pageApi(page, `${runtime.siteBase}/api/user/wallet/transactions`).catch(() => null);
    const balance = Number(wallet?.data?.current_balance);
    const checked = sameDay(profile.last_checkin_date);
    return {
      plan: "12ZX",
      windows: [
        ...(Number.isFinite(points) ? [{ name: "算力", display: `${points}`, aside: true }] : []),
        ...(Number.isFinite(level) ? [{ name: "等级", display: `Lv.${level}`, aside: true }] : []),
        ...(Number.isFinite(balance) ? [{ name: "钱包余额", display: `¥${balance.toFixed(2)}` }] : []),
        { name: "每日签到", display: checked ? "今日已签到" : "今日未签到", aside: true },
      ],
      actions: [DAILY_ACTION],
    };
  } catch (error) {
    return { error: detail(error), windows: [] };
  } finally {
    await ctx?.close().catch(() => {});
  }
}

function browserMethod(runtime) {
  return {
    type: "oauth",
    label: "浏览器登录 12ZX（自动签到与兑换）",
    async authorize(_values, { signal } = {}) {
      const instructions = "已打开 12ZX 登录页。登录后会自动关联公益站并获取模型 API 令牌；关联时不会签到或兑换。";
      let ctx;
      let page;
      let error;
      try {
        signal?.throwIfAborted();
        ctx = await openWindow(true);
        page = ctx.pages()[0] || await ctx.newPage();
        page.siteBase = runtime.siteBase;
        page.consoleBase = runtime.consoleBase;
        await page.goto(`${runtime.siteBase}/auth?next=%2Faccount%2Fgrowth%3Ftab%3Dcheckin`, { waitUntil: "domcontentloaded", timeout: 30000 });
      } catch (e) {
        error = detail(e);
        await ctx?.close().catch(() => {});
      }
      const close = () => ctx?.close().catch(() => {});
      const end = Date.now() + 300000;
      const timer = setTimeout(close, 305000);
      timer.unref?.();
      signal?.addEventListener("abort", close, { once: true });
      return {
        url: "", opened: !error, method: "auto", instructions: error || instructions,
        async callback(_code, { signal: next } = {}) {
          next?.addEventListener("abort", close, { once: true });
          try {
            if (error) return { type: "failed", error };
            const user = await siteLogin(page, end, next || signal);
            const id = String(user.id ?? user.userId ?? user.email ?? user.username);
            let key = savedProviderKey(runtime.gateway);
            let source = key ? "config" : "";
            if (!key) {
              key = await consoleKey(ctx, page, end, next || signal);
              source = key ? "console" : "";
            }
            check(key, "已登录 12ZX，但未能自动获取 API 令牌。请确认 api.12zx.net 控制台可访问后重试，或使用 API Key 登录方式。");
            return {
              type: "success",
              key,
              refresh: "",
              expires: 0,
              accountId: `12zx-web-${hash(id).slice(0, 12)}`,
              metadata: {
                webMode: true,
                webAccount: hash(id),
                webUserId: id,
                webUser: String(user.username || user.name || "12ZX 用户").slice(0, 80),
                apiKeySource: source,
              },
            };
          } catch (e) {
            return { type: "failed", error: detail(e) };
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", close);
            next?.removeEventListener("abort", close);
            await close();
          }
        },
      };
    },
  };
}

function apiKeyMethod(runtime) {
  return {
    type: "api",
    label: "12ZX API Key（仅模型调用）",
    prompts: [
      { type: "password", key: "apiKey", message: "12ZX API Key（sk-...，仅模型调用；签到和兑换需要浏览器登录方式）" },
    ],
    async authorize(values = {}) {
      const key = String(values.apiKey || "").trim();
      if (!key) return { type: "failed", error: "请填写 12ZX API Key" };
      try {
        const response = await fetch(`${runtime.gateway}/models`, {
          headers: { accept: "application/json", authorization: `Bearer ${key}` },
        });
        if (!response.ok) return { type: "failed", error: `12ZX API Key 校验失败：HTTP ${response.status}` };
        return { type: "success", key, metadata: { apiKeyOnly: true } };
      } catch {
        return { type: "failed", error: "12ZX API Key 校验请求失败，请检查网络。" };
      }
    },
  };
}

export const Plugin12zx = async (_input = {}, options = {}) => {
  const gateway = new URL(options.baseUrl || DEFAULT_GATEWAY).href.replace(/\/+$/, "");
  const siteBase = new URL(options.siteBase || DEFAULT_SITE).href.replace(/\/+$/, "");
  const consoleBase = new URL(options.consoleBase || DEFAULT_CONSOLE).href.replace(/\/+$/, "");
  const limits = { contextWindow: options.contextWindow, outputWindow: options.outputWindow, contexts: options.contexts };
  const runtime = { gateway, siteBase, consoleBase, options, limits };
  return {
    async config(config) {
      config.provider ??= {};
      const provider = withSavedWindows(config.provider[PROVIDER] || {}, PROVIDER);
      const id = "gpt-6.3-astra";
      const fallback = {
        [id]: {
          id,
          name: "GPT-6.3 Astra",
          api: { id, url: gateway, npm: "@ai-sdk/openai" },
          limit: { context: resolveContext(provider, id, id, limits), output: DEFAULT_OUTPUT },
          reasoning: true,
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
        },
      };
      config.provider[PROVIDER] = {
        ...provider,
        name: "12ZX",
        npm: "@ai-sdk/openai",
        api: gateway,
        models: { ...fallback, ...(provider.models || {}) },
      };
    },
    auth: {
      provider: PROVIDER,
      icon: "🎁",
      methods: [browserMethod(runtime), apiKeyMethod(runtime)],
      async loader(getAuth) {
        const auth = await getAuth();
        const key = auth?.key || auth?.apiKey || auth?.access || savedProviderKey(gateway);
        if (!key) return {};
        return {
          baseURL: gateway,
          apiKey: key,
          async fetch(input, init = {}) {
            const headers = new Headers(init.headers ?? input?.headers);
            headers.set("authorization", `Bearer ${key}`);
            return fetch(input, { ...init, headers });
          },
        };
      },
      async checkin(getAuth) { return doCheckin(await getAuth(), runtime); },
      async usage(getAuth) { return usage(getAuth, runtime); },
      async action(getAuth, _provider, { id } = {}) {
        if (id !== DAILY_ACTION.id) throw new Error("未知 12ZX 操作");
        const auth = await getAuth();
        if (!auth?.metadata?.webMode) throw new Error("请先通过浏览器登录方式登录 12ZX。");
        const result = await doCheckin(auth, runtime);
        if (!["claimed", "done"].includes(result.outcome)) throw new Error(result.message);
        return { message: result.message };
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        provider = withSavedWindows(provider, PROVIDER);
        const key = auth?.key || auth?.apiKey || auth?.access || savedProviderKey(gateway);
        if (!key) return provider.models;
        try {
          const response = await fetch(`${gateway}/models`, {
            headers: { accept: "application/json", authorization: `Bearer ${key}` },
            signal,
          });
          if (!response.ok) return provider.models;
          const models = extractModels(await response.json(), gateway, provider, limits);
          return Object.keys(models).length ? models : provider.models;
        } catch {
          return provider.models;
        }
      },
    },
  };
};
