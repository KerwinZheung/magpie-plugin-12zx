import { randomUUID, createHash } from "node:crypto";
import { DEFAULT_OUTPUT, resolveContext } from "./contexts.mjs";

export const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
export const dayOf = (ms = Date.now()) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

export function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export function normalizeDate(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return dayOf(ms);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return dayOf(value < 1e12 ? value * 1000 : value);
  }
  return "";
}
export function sameDay(value, today = dayOf()) {
  return normalizeDate(value) === today;
}

export function parseAuthUser(result) {
  if (!result?.ok || !object(result.data)) return null;
  const d = result.data;
  const user = d.user || d.data?.user || d.data || d;
  return object(user) && (user.id || user.userId || user.email || user.username) ? user : null;
}

export function profileOf(data) {
  if (!object(data)) return {};
  return data.user || data.data?.user || data.data || data;
}

export function extractTokenList(data) {
  if (!object(data)) return [];
  const d = data.data ?? data;
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.items)) return d.items;
  if (Array.isArray(d?.data)) return d.data;
  if (Array.isArray(data.items)) return data.items;
  return [];
}

export function pickToken(tokens) {
  const list = Array.isArray(tokens) ? tokens.filter(object) : [];
  const enabled = list.filter((token) => {
    const status = token.status;
    if (status !== undefined && Number(status) !== 1) return false;
    const expires = Number(token.expired_time ?? -1);
    if (expires > 0 && expires * 1000 <= Date.now()) return false;
    return true;
  });
  return enabled.find((token) => token.name === "magpie-plugin-12zx") || enabled[0] || null;
}

function matchesOrder(order, request) {
  return object(order) && order.requestId === request.requestId && order.id === request.id &&
    Number(order.points) === Number(request.points) && Number(order.units) === Number(request.units);
}

export function chooseExchangeOffer(offers, account, options = {}) {
  const id = typeof options.exchangeOfferId === "string" && options.exchangeOfferId ? options.exchangeOfferId : "public-ai";
  const offer = (Array.isArray(offers) ? offers : []).find((item) => object(item) && item.id === id);
  if (!offer) return { skip: "兑换页未提供公益 AI 兑换项。" };
  if (offer.linked === false) {
    return { action: "请先在 12ZX 兑换页关联公益站账号：打开 https://www.12zx.net/products/exchange 完成关联后重试。" };
  }
  if (offer.pending) return { skip: "上一笔兑换仍在处理中。" };
  if (offer.online === false || offer.enabled === false) return { skip: "公益 AI 兑换暂不可用。" };
  const level = Number(account?.level ?? 0);
  const minLevel = Number(offer.minLevel ?? 0);
  if (level < minLevel) return { skip: `当前等级 Lv.${level} 未达到兑换要求 Lv.${minLevel}。` };
  if (Number(offer.remainingToday) === 0) return { skip: "今日兑换次数已达上限。" };
  const stock = offer.remainingStock;
  if (stock !== null && stock !== undefined && Number(stock) < 1) return { skip: "兑换库存不足。" };
  const maxPoints = Math.floor(Number(offer.maxPoints ?? 0));
  if (!Number.isFinite(maxPoints) || maxPoints < 1) return { skip: "没有可用算力可兑换。" };
  const rate = Number(offer.rate);
  if (!(rate > 0)) return { skip: "兑换报价无效。" };
  const requested = Math.floor(Number(options.exchangePoints ?? 0));
  const points = requested > 0 ? Math.min(requested, maxPoints) : maxPoints;
  if (points < 1) return { skip: "没有可用算力可兑换。" };
  return { request: { expectedUserId: account.userId, id: offer.id, points, units: points * rate, requestId: randomUUID() } };
}

export async function exchangeFlow(io, state, options = {}, today = dayOf()) {
  const exchange = await io.getExchange();
  if (!exchange?.ok || !object(exchange.data) || !object(exchange.data.account)) {
    return { outcome: "failed", message: `读取 12ZX 兑换信息失败：${exchange?.data?.error || exchange?.data?.message || `HTTP ${exchange?.status ?? 0}`}` };
  }
  const { account } = exchange.data;
  const orders = Array.isArray(exchange.data.orders) ? exchange.data.orders : [];
  let pending = object(state.value?.pending) ? state.value.pending : null;
  if (pending) {
    const existing = orders.find((order) => matchesOrder(order, pending.request));
    if (existing) {
      if (existing.status === "applied") {
        state.save({ ...state.value, pending: null, doneDate: today });
        return { outcome: "done", message: `上次兑换已到账：${pending.request.points} 算力 → ${pending.request.units} $（公益站）。` };
      }
      if (existing.status === "pending") {
        state.save({ ...state.value, pending: null });
        return { outcome: "pending", message: "上次兑换仍在处理中，稍后会继续确认。" };
      }
      state.save({ ...state.value, pending: null });
      pending = null;
    } else {
      const retry = await io.postExchange(pending.request);
      return settleExchange(retry, pending.request, state, today);
    }
  }
  const choice = chooseExchangeOffer(exchange.data.offers, account, options);
  if (choice.skip) return { outcome: "skipped", message: choice.skip };
  if (choice.action) return { outcome: "action_required", message: choice.action };
  const request = choice.request;
  state.save({ ...state.value, pending: { request, date: today } });
  const result = await io.postExchange(request);
  return settleExchange(result, request, state, today);
}

function settleExchange(result, request, state, today) {
  if (!result?.ok) {
    const status = Number(result?.status ?? 0);
    if ([400, 409, 422].includes(status)) {
      state.save({ ...state.value, pending: null });
      return { outcome: "failed", message: `兑换被拒绝：${result?.data?.error || result?.data?.message || `HTTP ${status}`}` };
    }
    if ([401, 403].includes(status)) {
      state.save({ ...state.value, pending: null });
      return { outcome: "action_required", message: "12ZX 登录已失效，请重新登录插件后再兑换。" };
    }
    return { outcome: "unconfirmed", message: "兑换结果暂未确认，下次执行会用同一请求重试，不会重复扣减算力。" };
  }
  const order = object(result.data?.data) ? result.data.data : result.data;
  if (!matchesOrder(order, request) || !["applied", "pending"].includes(order.status)) {
    return { outcome: "unconfirmed", message: "兑换返回与请求不一致，结果暂未确认；下次执行会用同一请求重试。" };
  }
  state.save({ ...state.value, pending: null, doneDate: today });
  if (order.status === "pending") return { outcome: "pending", message: `兑换已提交，处理中：${request.points} 算力 → ${request.units} $（公益站）。` };
  return { outcome: "applied", message: `已兑换 ${request.points} 算力 → ${request.units} $（公益站）。` };
}

export async function runDaily(io, options = {}, today = dayOf()) {
  const profile = profileOf(await io.profile());
  const pointsBefore = numberOrNull(profile.points);
  const checkedToday = sameDay(profile.last_checkin_date, today);
  let claimed = false;
  let awarded = null;
  if (!checkedToday) {
    const result = await io.checkin();
    claimed = true;
    awarded = numberOrNull(result?.awarded_points ?? result?.reward_points ?? result?.reward ?? result?.added_points ?? result?.points_awarded);
  }
  const after = profileOf(await io.refreshProfile().catch(() => profile));
  const pointsAfter = numberOrNull(after.points) ?? pointsBefore;
  let exchange = null;
  if (options.autoExchange !== false) {
    exchange = await io.exchange({ profile: after, claimed }).catch((error) => ({
      outcome: "failed", message: error?.message ? String(error.message) : "兑换失败",
    }));
  }
  const parts = [];
  if (claimed) parts.push(`签到成功${awarded !== null ? `，获得 ${awarded} 算力` : ""}`);
  else parts.push("今天已经签到过");
  if (pointsAfter !== null) parts.push(`当前 ${pointsAfter} 算力`);
  if (exchange?.message) parts.push(exchange.message);
  const outcome = claimed ? "claimed" : exchange?.outcome === "action_required" ? "action_required" : "done";
  return { outcome, message: `12ZX：${parts.join("；")}。`, exchange };
}

export function extractModels(data, url, provider, limits) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return Object.fromEntries(list.filter((m) => typeof m?.id === "string" && m.id).map((m) => [m.id, {
    id: m.id,
    name: m.name || m.id,
    api: { id: m.id, url, npm: "@ai-sdk/openai-compatible" },
    limit: {
      context: resolveContext(provider, m.id, m.id, limits),
      output: Number(m.output) > 0 ? Number(m.output) : (limits.outputWindow || DEFAULT_OUTPUT),
    },
    reasoning: Boolean(m.reasoning),
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  }]));
}
