import test from "node:test";
import assert from "node:assert/strict";
import { Plugin12zx } from "./index.mjs";
import {
  runDaily,
  exchangeFlow,
  chooseExchangeOffer,
  parseAuthUser,
  profileOf,
  extractTokenList,
  pickToken,
  sameDay,
} from "./logic.mjs";

const TODAY = "2026-12-15";
const profile = (points, date) => ({ points, level: 3, last_checkin_date: date });

function checkinIo(overrides = {}) {
  const calls = [];
  const io = {
    profile: async () => profile(120, "2026-12-14"),
    checkin: async () => { calls.push("checkin"); return { success: true, awarded_points: 30 }; },
    refreshProfile: async () => profile(150, TODAY),
    exchange: async () => { calls.push("exchange"); return { outcome: "applied", message: "已兑换 150 算力 → 15 $（公益站）。" }; },
    ...overrides,
  };
  return { io, calls };
}

test("daily check-in runs once, refreshes points, then exchanges", async () => {
  const { io, calls } = checkinIo();
  const result = await runDaily(io, {}, TODAY);
  assert.equal(result.outcome, "claimed");
  assert.deepEqual(calls, ["checkin", "exchange"]);
  assert.match(result.message, /签到成功，获得 30 算力/);
  assert.match(result.message, /当前 150 算力/);
  assert.match(result.message, /已兑换 150 算力/);
});

test("already checked in today skips the POST but still exchanges", async () => {
  const { io, calls } = checkinIo({ profile: async () => profile(150, TODAY) });
  const result = await runDaily(io, {}, TODAY);
  assert.equal(result.outcome, "done");
  assert.deepEqual(calls, ["exchange"]);
  assert.match(result.message, /今天已经签到过/);
});

test("autoExchange=false skips exchange; exchange action_required surfaces without blocking claim", async () => {
  const first = checkinIo();
  const result = await runDaily(first.io, { autoExchange: false }, TODAY);
  assert.equal(result.outcome, "claimed");
  assert.deepEqual(first.calls, ["checkin"]);

  const second = checkinIo({ profile: async () => profile(150, TODAY), exchange: async () => ({ outcome: "action_required", message: "请先关联公益站账号" }) });
  const action = await runDaily(second.io, {}, TODAY);
  assert.equal(action.outcome, "action_required");
  assert.match(action.message, /请先关联公益站账号/);
});

const offers = (overrides = {}) => [{
  id: "public-ai", name: "公益 AI", rate: 0.1, maxPoints: 150, remainingStock: null,
  remainingToday: 5, minLevel: 1, pending: false, online: true, enabled: true, linked: true, ...overrides,
}];
const account = { userId: 42, available: 150, level: 3 };
const exchangeData = (overrides = {}) => ({ ok: true, status: 200, data: { account, offers: offers(), orders: [], ...overrides } });

function exchangeIo(data = exchangeData(), post = async () => ({ ok: true, status: 200, data: { data: { status: "applied" } } })) {
  const calls = [];
  return {
    calls,
    io: {
      getExchange: async () => { calls.push("get"); return data; },
      postExchange: async (request) => {
        calls.push("post");
        const response = await post(request);
        if (response?.ok && response.data?.data) {
          response.data.data = { requestId: request.requestId, id: request.id, points: request.points, units: request.units, ...response.data.data };
        }
        return response;
      },
    },
  };
}
function memoryState(value = {}) {
  return { value, save(next) { this.value = next; } };
}

test("exchange uses all available points by default and respects a fixed cap", async () => {
  const all = exchangeIo();
  const state = memoryState();
  const result = await exchangeFlow(all.io, state, {}, TODAY);
  assert.equal(result.outcome, "applied");
  assert.deepEqual(all.calls, ["get", "post"]);
  assert.equal(state.value.pending, null);
  assert.equal(state.value.doneDate, TODAY);

  const fixed = exchangeIo();
  let sent;
  fixed.io.postExchange = async (request) => {
    sent = request;
    return { ok: true, status: 200, data: { data: { requestId: request.requestId, id: request.id, points: request.points, units: request.units, status: "applied" } } };
  };
  const fixedResult = await exchangeFlow(fixed.io, memoryState(), { exchangePoints: 60 }, TODAY);
  assert.equal(fixedResult.outcome, "applied");
  assert.equal(sent.points, 60);
  assert.equal(sent.units, 6);
  assert.equal(sent.expectedUserId, 42);
  assert.equal(sent.id, "public-ai");
  assert.equal(typeof sent.requestId, "string");
});

test("unlinked account, disabled offer, level and stock gates skip without POST", async () => {
  for (const [offer, pattern] of [
    [{ linked: false }, /关联公益站账号/],
    [{ pending: true }, /处理中/],
    [{ online: false }, /暂不可用/],
    [{ minLevel: 9 }, /Lv\.9/],
    [{ remainingToday: 0 }, /上限/],
    [{ remainingStock: 0 }, /库存不足/],
    [{ maxPoints: 0 }, /没有可用算力/],
  ]) {
    const { io, calls } = exchangeIo(exchangeData({ offers: offers(offer) }));
    const state = memoryState();
    const result = await exchangeFlow(io, state, {}, TODAY);
    assert.notEqual(result.outcome, "applied");
    assert.match(result.message, pattern);
    assert.deepEqual(calls, ["get"]);
    assert.equal(state.value.pending, undefined);
  }
  assert.equal(chooseExchangeOffer([], account, {}).skip, "兑换页未提供公益 AI 兑换项。");
});

test("unconfirmed exchange keeps the exact request and retries it once found or absent", async () => {
  const state = memoryState({ pending: { request: { expectedUserId: 42, id: "public-ai", points: 100, units: 10, requestId: "req-1" }, date: TODAY } });
  let sent;
  const pending = exchangeIo(exchangeData(), async (request) => {
    sent = request;
    return { ok: true, status: 200, data: { data: { status: "pending" } } };
  });
  const retried = await exchangeFlow(pending.io, state, {}, TODAY);
  assert.equal(retried.outcome, "pending");
  assert.equal(sent.requestId, "req-1");
  assert.equal(state.value.pending, null);

  const appliedState = memoryState({ pending: { request: { expectedUserId: 42, id: "public-ai", points: 100, units: 10, requestId: "req-1" }, date: TODAY } });
  const already = exchangeIo(exchangeData({ orders: [{ requestId: "req-1", id: "public-ai", points: 100, units: 10, status: "applied" }] }));
  const done = await exchangeFlow(already.io, appliedState, {}, TODAY);
  assert.equal(done.outcome, "done");
  assert.deepEqual(already.calls, ["get"]);
  assert.equal(appliedState.value.pending, null);
});

test("rejected exchange clears pending, server failure keeps pending for safe retry", async () => {
  const rejectedState = memoryState();
  const rejected = exchangeIo(exchangeData(), async () => ({ ok: false, status: 422, data: { error: "报价已变化" } }));
  const rejectedResult = await exchangeFlow(rejected.io, rejectedState, {}, TODAY);
  assert.equal(rejectedResult.outcome, "failed");
  assert.match(rejectedResult.message, /报价已变化/);
  assert.equal(rejectedState.value.pending, null);

  const keptState = memoryState();
  const failed = exchangeIo(exchangeData(), async () => ({ ok: false, status: 502, data: null }));
  const failedResult = await exchangeFlow(failed.io, keptState, {}, TODAY);
  assert.equal(failedResult.outcome, "unconfirmed");
  assert.ok(keptState.value.pending?.request?.requestId);

  const mismatchState = memoryState();
  const mismatch = exchangeIo(exchangeData(), async (request) => ({ ok: true, status: 200, data: { data: { requestId: "other", id: request.id, points: request.points, units: request.units, status: "applied" } } }));
  const mismatchResult = await exchangeFlow(mismatch.io, mismatchState, {}, TODAY);
  assert.equal(mismatchResult.outcome, "unconfirmed");
  assert.ok(mismatchState.value.pending?.request?.requestId);
});

test("response parsers accept common New API and main-site shapes", () => {
  assert.equal(parseAuthUser({ ok: true, data: { user: { id: 7, username: "u" } } }).id, 7);
  assert.equal(parseAuthUser({ ok: false, status: 401, data: { message: "未登录" } }), null);
  assert.equal(profileOf({ data: { user: { points: 9 } } }).points, 9);
  assert.deepEqual(extractTokenList({ data: [{ id: 1 }] }), [{ id: 1 }]);
  assert.deepEqual(extractTokenList({ data: { items: [{ id: 2 }] } }), [{ id: 2 }]);
  assert.equal(pickToken([{ id: 1, status: 2 }, { id: 2, status: 1, name: "other" }, { id: 3, status: 1, name: "magpie-plugin-12zx" }]).id, 3);
  assert.equal(pickToken([{ id: 1, status: 2 }]), null);
  assert.ok(sameDay("2026-12-15T01:00:00Z", TODAY));
  assert.ok(!sameDay("2026-12-14", TODAY));
});

test("plugin config preserves existing provider key, models and context windows", async () => {
  const plugin = await Plugin12zx({}, {});
  const config = { provider: { "12zx": { key: "sk-existing", contexts: { "*": 300000, "gpt-6.1-sol": 1000000 }, models: { "gpt-6.1-sol": { id: "gpt-6.1-sol" } } } } };
  await plugin.config(config);
  assert.equal(config.provider["12zx"].key, "sk-existing");
  assert.deepEqual(config.provider["12zx"].contexts, { "*": 300000, "gpt-6.1-sol": 1000000 });
  assert.equal(config.provider["12zx"].api, "https://api.12zx.net/v1");
  assert.equal(config.provider["12zx"].npm, "@ai-sdk/openai");
  assert.equal(config.provider["12zx"].models["gpt-6.3-astra"].api.npm, "@ai-sdk/openai");
  assert.equal(config.provider["12zx"].models["gpt-6.1-sol"].id, "gpt-6.1-sol");
  assert.equal(config.provider["12zx"].models["gpt-6.3-astra"].limit.context, 300000);
  assert.deepEqual(plugin.auth.methods.map((m) => m.type), ["oauth", "api"]);
  assert.equal(typeof plugin.auth.loader, "function");
  assert.equal(typeof plugin.auth.checkin, "function");
  assert.equal(typeof plugin.auth.usage, "function");
  assert.equal(typeof plugin.auth.action, "function");
});

test("dynamic models honor individual model window before provider-wide window", async () => {
  const plugin = await Plugin12zx({}, {});
  const previous = globalThis.fetch;
  let seenAuth = "";
  globalThis.fetch = async (url, init) => {
    seenAuth = init?.headers?.authorization;
    assert.match(String(url), /\/v1\/models$/);
    return new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.3-astra" }] }), { status: 200 });
  };
  try {
    const result = await plugin.provider.models({ models: {}, contexts: { "*": 300000, "gpt-6.1-sol": 1000000 } }, { auth: { key: "sk-test" } });
    assert.equal(seenAuth, "Bearer sk-test");
    assert.equal(result["gpt-6.1-sol"].limit.context, 1000000);
    assert.equal(result["gpt-6.3-astra"].limit.context, 300000);
  } finally {
    globalThis.fetch = previous;
  }
});

test("missing 12ZX web login fails closed without opening a browser", async () => {
  const plugin = await Plugin12zx({}, {});
  const out = await plugin.auth.checkin(async () => ({ metadata: {} }));
  assert.equal(out.outcome, "action_required");
  assert.match(out.message, /登录 12ZX/);
});
