import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { BudgetLedger } from "./budget.js";
import { createRunDirectory } from "./run-directory.js";
import { PROJECT_MAX_INPUT_BYTES, requestDeepSeek, sendBoundedDeepSeek, sendBoundedModel, type RequestEnvelope } from "./deepseek-request.js";
import { ResponsesStream } from "./responses-stream.js";
import { DESKTOP_MODEL } from "./deepseek-model.js";
import { OPENAI_DESKTOP_CONTEXT, providerProfile, type ProviderId } from "../src/shared/providers.js";

const fakeKey = `sk-${"synthetic".repeat(2)}`;
const frame = (type: string, sequence_number: number, response?: unknown) =>
  `event: ${type}\r\ndata: ${JSON.stringify({ type, sequence_number, response })}\r\n\r\n`;
const terminal = { status: "completed", usage: { input_tokens: 100, output_tokens: 20 }, output: [] };

function envelopeRequest(provider: ProviderId, serializedBytes = 1024, reasoningItems = 0, maxOutputTokens = 128): Record<string, unknown> {
  const profile = providerProfile(provider);
  const message = { role: "user", content: '中文🙂"\\\n' };
  const request = { model: profile.id, stream: true, store: false, max_output_tokens: maxOutputTokens,
    reasoning: { effort: profile.effort }, input: [message, ...Array.from({ length: reasoningItems }, () =>
      ({ type: "reasoning", summary: [], encrypted_content: "synthetic" }))], tools: [{ type: "function", name: "read", description: "合成工具" }],
    instructions: "synthetic instruction", ...(provider === "openai" ? { service_tier: "default", prompt_cache_options: { mode: "explicit" } } : {}) };
  message.content += "x".repeat(serializedBytes - Buffer.byteLength(JSON.stringify(request), "utf8"));
  assert.equal(Buffer.byteLength(JSON.stringify(request), "utf8"), serializedBytes);
  return request;
}

function astraLedger(label: string) {
  const run = createRunDirectory(label), file = path.join(run.root, "ledger.jsonl");
  BudgetLedger.initialize(file, { totalMicros: 100_000_000, trialMicros: 100_000_000, requestsPerTrial: 8 }, "personal", "USD");
  return { run, ledger: new BudgetLedger(file, "personal", "USD") };
}

for (const serializedBytes of [262_143, 262_144, 262_145]) {
  test(`Astra expanded policy checks the complete mixed UTF-8 body at ${serializedBytes} bytes`, async () => {
    const { run, ledger } = astraLedger(`astra bytes ${serializedBytes}`);
    const request = envelopeRequest("openai", serializedBytes, 0, 8192), expectedBody = JSON.stringify(request);
    const observations: { envelope: RequestEnvelope; requests: number; pending: number }[] = [];
    let calls = 0, sentBody: unknown, reservation = 0;
    try {
      const pending = sendBoundedModel(ledger, "bytes", fakeKey, request, async (_, options) => {
        calls++; sentBody = options?.body; reservation = ledger.pendingRequests()[0]!.maxMicros;
        return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
      }, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, "openai", envelope => {
        assert.ok(Object.isFrozen(envelope));
        observations.push({ envelope, requests: ledger.summary().requests, pending: ledger.summary().pending });
      });
      const blocked = serializedBytes > 262_144;
      if (blocked) await assert.rejects(pending, { message: "API_INPUT_SIZE_LIMIT" }); else await pending;
      assert.deepEqual(observations, [{ envelope: { serializedBytes, maxBytes: 262_144, blocked,
        estimatedInputTokenUpperBound: serializedBytes + 1024, maxInputTokens: 922_000,
        ...(blocked ? { blockedReason: "bytes" } : {}) }, requests: 0, pending: 0 }]);
      assert.equal(calls, blocked ? 0 : 1); assert.equal(ledger.summary().requests, blocked ? 0 : 1);
      assert.equal(ledger.summary().pending, 0);
      if (blocked) assert.equal(ledger.summary().committedMicros, 0);
      else {
        assert.equal(sentBody, expectedBody);
        assert.equal(Buffer.byteLength(String(sentBody), "utf8"), serializedBytes);
        assert.notEqual(expectedBody.length, serializedBytes);
        assert.equal(reservation, (serializedBytes + 1024) * 8 + 8192 * 40);
        assert.equal(ledger.summary().estimatedMicros, 100 * 8 + 20 * 40);
      }
    } finally { ledger.close(); run.cleanup(); }
  });
}

for (const inputBound of [921_999, 922_000, 922_001]) {
  test(`Astra expanded policy checks conservative input bound ${inputBound} before reservation`, async () => {
    const { run, ledger } = astraLedger(`astra tokens ${inputBound}`);
    // 100 retained reasoning items reserve 819,200 hidden tokens; the remaining bound is exact body bytes plus 1,024.
    const serializedBytes = inputBound - 819_200 - 1024;
    const request = envelopeRequest("openai", serializedBytes, 100), expectedBody = JSON.stringify(request);
    const observations: RequestEnvelope[] = [];
    let calls = 0, sentBody: unknown, reservation = 0;
    try {
      const pending = sendBoundedModel(ledger, "tokens", fakeKey, request, async (_, options) => {
        calls++; sentBody = options?.body; reservation = ledger.pendingRequests()[0]!.maxMicros;
        return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
      }, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, "openai", envelope => {
        assert.equal(ledger.summary().requests, 0); observations.push(envelope);
      });
      const blocked = inputBound > 922_000;
      if (blocked) await assert.rejects(pending, { message: "API_INPUT_SIZE_LIMIT" }); else await pending;
      assert.deepEqual(observations, [{ serializedBytes, maxBytes: 262_144, blocked,
        estimatedInputTokenUpperBound: inputBound, maxInputTokens: 922_000, ...(blocked ? { blockedReason: "tokens" } : {}) }]);
      assert.equal(calls, blocked ? 0 : 1); assert.equal(ledger.summary().requests, blocked ? 0 : 1);
      assert.equal(ledger.summary().pending, 0);
      if (blocked) assert.equal(ledger.summary().committedMicros, 0);
      else {
        assert.equal(sentBody, expectedBody, "All reasoning items and mixed Unicode survive unchanged");
        assert.equal(reservation, inputBound * 16 + 128 * 60, "The conservative long-context bound selects full high-price reservation");
        assert.equal(ledger.summary().estimatedMicros, 100 * 8 + 20 * 40, "Low actual usage settles at base prices");
      }
    } finally { ledger.close(); run.cleanup(); }
  });
}

for (const inputTokens of [271_999, 272_000, 272_001]) {
  test(`Astra long-context full input/output price boundary is exact at ${inputTokens} tokens`, async () => {
    const { run, ledger } = astraLedger(`astra price ${inputTokens}`);
    const request = envelopeRequest("openai", inputTokens - 1024 - 16_384, 2);
    let calls = 0, reservation = 0;
    try {
      const result = await sendBoundedModel(ledger, "price", fakeKey, request, async () => {
        calls++; reservation = ledger.pendingRequests()[0]!.maxMicros;
        return new Response(frame("response.completed", 0, { ...terminal, usage: { input_tokens: inputTokens, output_tokens: 20 } }),
          { headers: { "content-type": "text/event-stream" } });
      }, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, "openai");
      const inputPrice = inputTokens > 272_000 ? 16 : 8, outputPrice = inputTokens > 272_000 ? 60 : 40;
      assert.equal(reservation, inputTokens * inputPrice + 128 * outputPrice);
      assert.equal(result.usage.estimatedMicros, inputTokens * inputPrice + 20 * outputPrice);
      assert.equal(ledger.summary().estimatedMicros, result.usage.estimatedMicros);
      assert.equal(ledger.summary().pending, 0); assert.equal(calls, 1);
    } finally { ledger.close(); run.cleanup(); }
  });
}

test("Astra expansion is explicit: old caps retain their token bound and other providers cannot opt in", async () => {
  for (const provider of ["deepseek", "openai"] as const) {
    const run = createRunDirectory(`astra isolation ${provider}`), file = path.join(run.root, "ledger.jsonl");
    BudgetLedger.initialize(file, undefined, "personal", providerProfile(provider).currency);
    const ledger = new BudgetLedger(file, "personal", providerProfile(provider).currency);
    let calls = 0, reports = 0;
    const fakeFetch: typeof fetch = async () => { calls++; throw new Error("unexpected HTTP"); };
    try {
      if (provider === "deepseek") await assert.rejects(sendBoundedModel(ledger, "wrong-provider", fakeKey,
        envelopeRequest(provider), fakeFetch, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, provider, () => { reports++; }),
      { message: "API_INPUT_SIZE_LIMIT" });
      else {
        const request = envelopeRequest(provider, 16_000, 34);
        for (const cap of [16_384, 49_152, PROJECT_MAX_INPUT_BYTES] as const) {
          await assert.rejects(sendBoundedModel(ledger, "old-token-bound", fakeKey, request, fakeFetch, undefined, cap, provider,
            () => { reports++; }), { message: "API_INPUT_SIZE_LIMIT" });
        }
        for (const cap of [262_143, 262_145]) await assert.rejects(sendBoundedModel(ledger, "invalid-cap", fakeKey,
          envelopeRequest(provider), fakeFetch, undefined, cap as typeof OPENAI_DESKTOP_CONTEXT.requestBytes, provider,
          () => { reports++; }), { message: "API_INPUT_SIZE_LIMIT" });
      }
      assert.equal(calls, 0); assert.equal(reports, 0); assert.equal(ledger.summary().requests, 0);
    } finally { ledger.close(); run.cleanup(); }
  }
});

test("Astra expanded telemetry cannot bypass token refusal, cancel protection or the frozen request", async () => {
  const { run, ledger } = astraLedger("astra expanded telemetry");
  const request = envelopeRequest("openai", 101_776, 100), expectedBody = JSON.stringify(request), observations: RequestEnvelope[] = [];
  let calls = 0, reservation = 0;
  const fakeFetch: typeof fetch = async (_, options) => {
    calls++; assert.equal(options?.body, expectedBody); reservation = ledger.pendingRequests()[0]!.maxMicros;
    return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
  };
  try {
    ledger.disableAmountCap();
    for (const asynchronous of [false, true]) await assert.rejects(sendBoundedModel(ledger, "tokens", fakeKey,
      envelopeRequest("openai", 16_000, 113), fakeFetch, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, "openai", envelope => {
        observations.push(envelope);
        if (asynchronous) return Promise.reject(new Error("synthetic telemetry failure"));
        throw new Error("synthetic telemetry failure");
      }), { message: "API_INPUT_SIZE_LIMIT" });
    const controller = new AbortController();
    await assert.rejects(sendBoundedModel(ledger, "cancel", fakeKey, request, fakeFetch, controller.signal,
      OPENAI_DESKTOP_CONTEXT.requestBytes, "openai", () => { controller.abort(); }), { message: "API_ABORTED_BEFORE_REQUEST" });
    assert.equal(calls, 0); assert.equal(ledger.summary().requests, 0);
    await sendBoundedModel(ledger, "frozen", fakeKey, request, fakeFetch, undefined, OPENAI_DESKTOP_CONTEXT.requestBytes, "openai", () => {
      request.input = []; request.max_output_tokens = 8192; throw new Error("synthetic telemetry failure");
    });
    assert.equal(calls, 1); assert.equal(ledger.summary().requests, 1); assert.equal(ledger.summary().pending, 0);
    assert.equal(reservation, 922_000 * 16 + 128 * 60);
    assert.equal(observations.length, 2);
    assert.ok(observations.every(envelope => envelope.blockedReason === "tokens" && envelope.serializedBytes === 16_000));
  } finally { ledger.close(); run.cleanup(); }
});

test("Astra expanded admission still requires affordable reservation and retains unknown usage", async () => {
  const { run, ledger } = astraLedger("astra expanded budget");
  const request = envelopeRequest("openai", 101_776, 100);
  let calls = 0;
  const fakeFetch: typeof fetch = async () => { calls++; throw new Error("synthetic disconnect"); };
  try {
    ledger.configure({ totalMicros: 1_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 });
    await assert.rejects(sendBoundedModel(ledger, "budget", fakeKey, request, fakeFetch, undefined,
      OPENAI_DESKTOP_CONTEXT.requestBytes, "openai"), { message: "BUDGET_TOTAL_LIMIT" });
    assert.equal(calls, 0); assert.equal(ledger.summary().requests, 0);
    ledger.disableAmountCap();
    await assert.rejects(sendBoundedModel(ledger, "budget", fakeKey, request, fakeFetch, undefined,
      OPENAI_DESKTOP_CONTEXT.requestBytes, "openai"), { message: "API_REQUEST_FAILED_USAGE_UNKNOWN" });
    assert.equal(calls, 1); assert.equal(ledger.summary().pending, 1);
    assert.equal(ledger.summary().committedMicros, 922_000 * 16 + 128 * 60);
    await assert.rejects(sendBoundedModel(ledger, "budget", fakeKey, request, fakeFetch, undefined,
      OPENAI_DESKTOP_CONTEXT.requestBytes, "openai"), { message: "BUDGET_PENDING_RECONCILIATION" });
    assert.equal(calls, 1);
  } finally { ledger.close(); run.cleanup(); }
});

for (const expanded of [false, true]) {
  test(`Astra ${expanded ? "expanded" : "legacy"} response outside bounds records correct tiered cost and blocks after overrun`, async () => {
    const { run, ledger } = astraLedger(`astra overrun ${expanded}`);
    const cap = expanded ? OPENAI_DESKTOP_CONTEXT.requestBytes : PROJECT_MAX_INPUT_BYTES;
    const request = expanded ? envelopeRequest("openai", 101_776, 100, 8192) : envelopeRequest("openai");
    const inputTokens = expanded ? 922_000 : 272_001, outputTokens = expanded ? 8193 : 20;
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls++;
      return new Response(frame("response.completed", 0, { ...terminal, usage: { input_tokens: inputTokens, output_tokens: outputTokens } }),
        { headers: { "content-type": "text/event-stream" } });
    };
    try {
      await assert.rejects(sendBoundedModel(ledger, "overrun", fakeKey, request, fakeFetch, undefined, cap, "openai"),
        { message: "API_BOUNDS_VIOLATED" });
      assert.equal(calls, 1); assert.equal(ledger.summary().pending, 0); assert.equal(ledger.summary().overrun, true);
      assert.equal(ledger.summary().estimatedMicros, inputTokens * 16 + outputTokens * 60);
      ledger.disableAmountCap();
      await assert.rejects(sendBoundedModel(ledger, "overrun", fakeKey, request, fakeFetch, undefined, cap, "openai"),
        { message: "BUDGET_ESTIMATE_OVERRUN" });
      assert.equal(calls, 1);
    } finally { ledger.close(); run.cleanup(); }
  });
}

for (const provider of ["deepseek", "openai"] as const) {
  for (const serializedBytes of [98_303, 98_304, 98_305]) {
    test(`${provider} reports exact ${serializedBytes} UTF-8 bytes before reservation at the unchanged 96 KiB cap`, async () => {
      const run = createRunDirectory(`envelope ${provider} ${serializedBytes}`), file = path.join(run.root, "ledger.jsonl");
      const profile = providerProfile(provider);
      BudgetLedger.initialize(file, undefined, "personal", profile.currency);
      const ledger = new BudgetLedger(file, "personal", profile.currency);
      const request = envelopeRequest(provider, serializedBytes), expectedBody = JSON.stringify(request);
      const observations: { envelope: RequestEnvelope; requests: number; pending: number }[] = [];
      let calls = 0, sentBody: unknown, reservation = 0;
      const fakeFetch: typeof fetch = async (_, options) => {
        calls++; sentBody = options?.body; reservation = ledger.pendingRequests()[0]!.maxMicros;
        return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
      };
      try {
        const pending = sendBoundedModel(ledger, "boundary", fakeKey, request, fakeFetch, undefined, PROJECT_MAX_INPUT_BYTES, provider,
          envelope => { const state = ledger.summary(); observations.push({ envelope, requests: state.requests, pending: state.pending }); });
        const blocked = serializedBytes > PROJECT_MAX_INPUT_BYTES;
        if (blocked) await assert.rejects(pending, { message: "API_INPUT_SIZE_LIMIT" }); else await pending;
        assert.deepEqual(observations, [{ envelope: { serializedBytes, maxBytes: 98_304, blocked }, requests: 0, pending: 0 }]);
        assert.equal(calls, blocked ? 0 : 1);
        assert.equal(ledger.summary().requests, blocked ? 0 : 1);
        assert.equal(ledger.summary().pending, 0);
        if (blocked) assert.equal(ledger.summary().committedMicros, 0);
        else {
          assert.equal(sentBody, expectedBody);
          assert.equal(Buffer.byteLength(String(sentBody), "utf8"), serializedBytes);
          assert.notEqual(expectedBody.length, serializedBytes, "UTF-16 string length is not the outbound UTF-8 size");
          assert.equal(reservation, (serializedBytes + 1024) * profile.inputMicrosPerToken + 128 * profile.outputMicrosPerToken);
          assert.equal(ledger.summary().estimatedMicros, 100 * profile.inputMicrosPerToken + 20 * profile.outputMicrosPerToken);
        }
      } finally { ledger.close(); run.cleanup(); }
    });
  }

  test(`${provider} telemetry failures cannot allow an oversized request or stop an otherwise valid one`, async () => {
    for (const asynchronous of [false, true]) {
      const run = createRunDirectory(`envelope failure ${provider}`), file = path.join(run.root, "ledger.jsonl");
      const profile = providerProfile(provider);
      BudgetLedger.initialize(file, undefined, "personal", profile.currency);
      const ledger = new BudgetLedger(file, "personal", profile.currency);
      const observations: RequestEnvelope[] = [];
      let calls = 0;
      const fakeFetch: typeof fetch = async () => {
        calls++; return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
      };
      const callback = (envelope: RequestEnvelope) => {
        observations.push(envelope);
        if (asynchronous) return Promise.reject(new Error("synthetic telemetry failure"));
        throw new Error("synthetic telemetry failure");
      };
      try {
        await assert.rejects(sendBoundedModel(ledger, "too-large", fakeKey, envelopeRequest(provider, 98_305), fakeFetch,
          undefined, PROJECT_MAX_INPUT_BYTES, provider, callback), { message: "API_INPUT_SIZE_LIMIT" });
        assert.equal(calls, 0); assert.equal(ledger.summary().requests, 0);
        await sendBoundedModel(ledger, "valid", fakeKey, envelopeRequest(provider), fakeFetch, undefined, PROJECT_MAX_INPUT_BYTES, provider, callback);
        assert.equal(calls, 1); assert.equal(ledger.summary().requests, 1); assert.equal(ledger.summary().pending, 0);
        assert.deepEqual(observations, [
          { serializedBytes: 98_305, maxBytes: 98_304, blocked: true },
          { serializedBytes: 1024, maxBytes: 98_304, blocked: false },
        ]);
      } finally { ledger.close(); run.cleanup(); }
    }
  });

  test(`${provider} cancellation from telemetry leaves zero reservation and HTTP calls`, async () => {
    const run = createRunDirectory(`envelope abort ${provider}`), file = path.join(run.root, "ledger.jsonl");
    const profile = providerProfile(provider);
    BudgetLedger.initialize(file, undefined, "personal", profile.currency);
    const ledger = new BudgetLedger(file, "personal", profile.currency), controller = new AbortController();
    let calls = 0, reports = 0;
    try {
      await assert.rejects(sendBoundedModel(ledger, "cancel", fakeKey, envelopeRequest(provider), async () => {
        calls++; throw new Error("unexpected HTTP");
      }, controller.signal, PROJECT_MAX_INPUT_BYTES, provider, () => {
        reports++; controller.abort(); throw new Error("synthetic telemetry failure after cancellation");
      }), { message: "API_ABORTED_BEFORE_REQUEST" });
      assert.equal(reports, 1); assert.equal(calls, 0);
      assert.equal(ledger.summary().requests, 0); assert.equal(ledger.summary().committedMicros, 0);
    } finally { ledger.close(); run.cleanup(); }
  });

  test(`${provider} telemetry cannot mutate the serialized body, reservation or output limit`, async () => {
    const run = createRunDirectory(`envelope snapshot ${provider}`), file = path.join(run.root, "ledger.jsonl");
    const profile = providerProfile(provider);
    BudgetLedger.initialize(file, undefined, "personal", profile.currency);
    const ledger = new BudgetLedger(file, "personal", profile.currency), request = envelopeRequest(provider);
    const expectedBody = JSON.stringify(request);
    let sentBody: unknown, reservation = 0, reports = 0;
    try {
      await assert.rejects(sendBoundedModel(ledger, "snapshot", fakeKey, request, async (_, options) => {
        sentBody = options?.body; reservation = ledger.pendingRequests()[0]!.maxMicros;
        return new Response(frame("response.completed", 0, { ...terminal, usage: { input_tokens: 0, output_tokens: 129 } }),
          { headers: { "content-type": "text/event-stream" } });
      }, undefined, PROJECT_MAX_INPUT_BYTES, provider, () => {
        reports++; request.max_output_tokens = 8192; request.input = []; request.model = "untrusted";
      }), { message: "API_BOUNDS_VIOLATED" });
      assert.equal(reports, 1); assert.equal(sentBody, expectedBody);
      assert.equal(reservation, (1024 + 1024) * profile.inputMicrosPerToken + 128 * profile.outputMicrosPerToken);
      assert.equal(ledger.summary().pending, 0);
      assert.equal(ledger.summary().estimatedMicros, 129 * profile.outputMicrosPerToken);
    } finally { ledger.close(); run.cleanup(); }
  });

  test(`${provider} rejected request shapes and credentials do not publish a valid envelope`, async () => {
    const run = createRunDirectory(`envelope guards ${provider}`), file = path.join(run.root, "ledger.jsonl");
    const profile = providerProfile(provider);
    BudgetLedger.initialize(file, undefined, "personal", profile.currency);
    const ledger = new BudgetLedger(file, "personal", profile.currency);
    let calls = 0, reports = 0;
    const fakeFetch: typeof fetch = async () => { calls++; throw new Error("unexpected HTTP"); };
    const callback = () => { reports++; };
    try {
      for (const changed of [
        { tools: [{ type: "web_search" }] }, { input: [{ type: "image" }] },
        { input: [{ role: "user", content: [{ type: "input_image", image_url: "synthetic" }] }] },
        { input: [{ role: "user", content: fakeKey }] },
        { input: [{ type: "function_call_output", call_id: "synthetic", output: ["synthetic"] }] },
      ]) await assert.rejects(sendBoundedModel(ledger, "guard", fakeKey, { ...envelopeRequest(provider), ...changed }, fakeFetch,
        undefined, PROJECT_MAX_INPUT_BYTES, provider, callback), /API_/);
      await assert.rejects(sendBoundedModel(ledger, "key", "invalid", envelopeRequest(provider), fakeFetch,
        undefined, PROJECT_MAX_INPUT_BYTES, provider, callback), { message: "API_INVALID_KEY_FORMAT" });
      await assert.rejects(sendBoundedModel(ledger, "cap", fakeKey, envelopeRequest(provider), fakeFetch,
        undefined, 98_305 as typeof PROJECT_MAX_INPUT_BYTES, provider, callback), { message: "API_INPUT_SIZE_LIMIT" });
      if (provider === "openai") {
        await assert.rejects(sendBoundedModel(ledger, "cache", fakeKey,
          { ...envelopeRequest(provider), input: [{ role: "user", content: "synthetic", prompt_cache_breakpoint: {} }] }, fakeFetch,
          undefined, PROJECT_MAX_INPUT_BYTES, provider, callback), { message: "API_CACHE_WRITE_REFUSED" });
        const request = { ...envelopeRequest(provider), input: Array.from({ length: 34 }, () => ({ type: "reasoning", summary: [], encrypted_content: "synthetic" })) };
        assert.ok(Buffer.byteLength(JSON.stringify(request), "utf8") < PROJECT_MAX_INPUT_BYTES);
        await assert.rejects(sendBoundedModel(ledger, "conservative", fakeKey, request, fakeFetch,
          undefined, PROJECT_MAX_INPUT_BYTES, provider, callback), { message: "API_INPUT_SIZE_LIMIT" });
      }
      assert.equal(reports, 0); assert.equal(calls, 0); assert.equal(ledger.summary().requests, 0);
    } finally { ledger.close(); run.cleanup(); }
  });
}

test("Flash high thinking reserves its output budget and charges reasoning tokens exactly once", async () => {
  const run = createRunDirectory("pro thinking budget"), file = path.join(run.root, "ledger.jsonl");
  BudgetLedger.initialize(file); const ledger = new BudgetLedger(file);
  const body = { model: DESKTOP_MODEL.id, stream: true, store: false, tools: [],
    input: [{ role: "user", content: "合成测试" }], reasoning: { effort: "high" }, max_output_tokens: 8192 };
  let calls = 0;
  const fakeFetch: typeof fetch = async (_, options) => {
    calls++;
    assert.deepEqual(JSON.parse(String(options?.body)), body);
    assert.equal(ledger.pendingRequests()[0]!.maxMicros, (Buffer.byteLength(JSON.stringify(body)) + 1024) * 2 + 8192 * 8);
    return new Response(frame("response.completed", 0, { ...terminal,
      usage: { input_tokens: 100, output_tokens: 2000, output_tokens_details: { reasoning_tokens: 1800 } } }),
    { headers: { "content-type": "text/event-stream" } });
  };
  try {
    for (const change of [{ model: "deepseek-v4-pro" }, { reasoning: { effort: "invalid" } }, { reasoning: undefined }, { max_output_tokens: 8193 }]) {
      await assert.rejects(sendBoundedModel(ledger, "flash-code", fakeKey, { ...body, ...change }, fakeFetch), /REQUEST_BOUNDS_REQUIRED/);
    }
    assert.equal(calls, 0); assert.equal(ledger.summary().requests, 0);
    const result = await sendBoundedModel(ledger, "flash-code", fakeKey, body, fakeFetch);
    assert.equal(result.requestedModel, DESKTOP_MODEL.id);
    assert.equal(result.usage.reasoningTokens, 1800);
    assert.equal(result.usage.estimatedMicros, 16_200);
    assert.equal(ledger.summary().estimatedMicros, 16_200);
    assert.equal(ledger.summary().pending, 0);
    const prior=ledger.reserve("flash-code",800_000); ledger.settle(prior,800_000);
    await assert.rejects(sendBoundedModel(ledger, "flash-code", fakeKey,
      { ...body, input: [{ role: "user", content: "x".repeat(90_000) }] }, fakeFetch, undefined, PROJECT_MAX_INPUT_BYTES), /BUDGET_TRIAL_LIMIT/);
    assert.equal(calls, 1, "An unaffordable reservation cannot start HTTP or silently reduce thinking");
  } finally { ledger.close(); run.cleanup(); }
});

test("Flash failed requests retain the model-specific reservation for reconciliation", async () => {
  const run = createRunDirectory("pro unknown"), file = path.join(run.root, "ledger.jsonl");
  BudgetLedger.initialize(file); const ledger = new BudgetLedger(file);
  const body = { model: DESKTOP_MODEL.id, stream: true, store: false, tools: [],
    input: [{ role: "user", content: "synthetic" }], reasoning: { effort: "high" }, max_output_tokens: 8192 };
  try {
    await assert.rejects(sendBoundedModel(ledger, "flash-code", fakeKey, body, async () => { throw new Error("synthetic disconnect"); }), /USAGE_UNKNOWN/);
    assert.equal(ledger.summary().pending, 1);
    assert.equal(ledger.summary().committedMicros, (Buffer.byteLength(JSON.stringify(body)) + 1024) * 2 + 8192 * 8);
    assert.throws(() => ledger.reserve("later", 1), /PENDING_RECONCILIATION/);
  } finally { ledger.close(); run.cleanup(); }
});

test("larger workflow context is explicit and still refuses oversized input before budget reservation", async () => {
  const run = createRunDirectory("workflow context"), file = path.join(run.root, "ledger.jsonl"); BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file); let calls = 0;
  const fakeFetch: typeof fetch = async () => { calls++; return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } }); };
  const body = { model: "deepseek-flash", stream: true, store: false, max_output_tokens: 1024, tools: [], input: [{ role: "user", content: "x".repeat(20_000) }] };
  try {
    await assert.rejects(sendBoundedDeepSeek(ledger, "context", fakeKey, body, fakeFetch), /INPUT_SIZE_LIMIT/);
    assert.equal(ledger.summary().requests, 0);
    await sendBoundedDeepSeek(ledger, "context", fakeKey, body, fakeFetch, undefined, 49_152);
    await assert.rejects(sendBoundedDeepSeek(ledger, "context", fakeKey, { ...body, input: [{ role: "user", content: "x".repeat(50_000) }] }, fakeFetch, undefined, 49_152), /INPUT_SIZE_LIMIT/);
    assert.equal(calls, 1); assert.equal(ledger.summary().requests, 1);
  } finally { ledger.close(); run.cleanup(); }
});

test("desktop context stays within the same reservation and rejects excess before HTTP", async () => {
  const run = createRunDirectory("desktop context"), file = path.join(run.root, "ledger.jsonl"); BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file); let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls++; assert.equal(ledger.pendingRequests()[0]!.maxMicros, 250_000);
    return new Response(frame("response.completed", 0, { ...terminal, usage: { input_tokens: 100_000, output_tokens: 1024 } }), { headers: { "content-type": "text/event-stream" } });
  };
  const body = { model: "deepseek-flash", stream: true, store: false, max_output_tokens: 1024, tools: [], input: [{ role: "user", content: "x".repeat(70_000) }] };
  try {
    await assert.rejects(sendBoundedDeepSeek(ledger, "context", fakeKey, body, fakeFetch, undefined, 49_152), /INPUT_SIZE_LIMIT/);
    await sendBoundedDeepSeek(ledger, "context", fakeKey, body, fakeFetch, undefined, PROJECT_MAX_INPUT_BYTES);
    assert.equal(ledger.summary().estimatedMicros, 208_192); assert.equal(ledger.summary().pending, 0);
    await assert.rejects(sendBoundedDeepSeek(ledger, "context", fakeKey, { ...body, input: [{ role: "user", content: "x".repeat(PROJECT_MAX_INPUT_BYTES) }] }, fakeFetch, undefined, PROJECT_MAX_INPUT_BYTES), /INPUT_SIZE_LIMIT/);
    assert.equal(calls, 1); assert.equal(ledger.summary().requests, 1);
  } finally { ledger.close(); run.cleanup(); }
});

test("SSE handles fragments and keeps failed/incomplete terminal distinct", () => {
  for (const status of ["completed", "failed", "incomplete"]) {
    const parser = new ResponsesStream();
    const data = frame("response.created", 0) + frame(`response.${status}`, 1, { ...terminal, status });
    for (const char of data) parser.push(char);
    assert.equal(parser.finish().response.status, status);
  }
});

test("missing terminal, duplicate sequence and mismatched status fail closed", () => {
  const missing = new ResponsesStream();
  missing.push(frame("response.created", 0));
  assert.throws(() => missing.finish(), /MISSING_TERMINAL/);
  assert.throws(() => missing.push(frame("response.created", 0)), /INVALID_SEQUENCE/);
  const mismatch = new ResponsesStream();
  assert.throws(() => mismatch.push(frame("response.completed", 0, { status: "failed" })), /STATUS_MISMATCH/);
});

test("actual request wrapper reserves before HTTP and settles returned usage", async () => {
  const run = createRunDirectory("request-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  let calls = 0;
  const fakeFetch: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(ledger.summary().pending, 1);
    assert.equal(url, "https://api.deepseek.com/responses");
    assert.equal(options?.redirect, "error");
    assert.equal(JSON.parse(String(options?.body)).max_output_tokens, 1024);
    assert.deepEqual(JSON.parse(String(options?.body)).reasoning, { effort: "none" });
    return new Response(frame("response.created", 0) + frame("response.completed", 1, terminal), { headers: { "content-type": "text/event-stream" } });
  };
  try {
    const result = await requestDeepSeek(ledger, "test", fakeKey, [{ role: "user", content: "synthetic" }], [], "none", fakeFetch);
    assert.equal(calls, 1);
    assert.equal(result.usage.estimatedMicros, 360);
    assert.equal(ledger.summary().pending, 0);
  } finally { ledger.close(); run.cleanup(); }
});

test("HTTP errors leave unknown usage reserved, block retries and do not expose body", async () => {
  const run = createRunDirectory("request-fail-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  let calls = 0;
  const fakeFetch: typeof fetch = async () => { calls++; return new Response("private response", { status: 401 }); };
  try {
    await assert.rejects(requestDeepSeek(ledger, "test", fakeKey, [], [], "none", fakeFetch), /API_HTTP_401/);
    assert.equal(ledger.summary().committedMicros, 250_000);
    await assert.rejects(requestDeepSeek(ledger, "test", fakeKey, [], [], "none", fakeFetch), /PENDING_RECONCILIATION/);
    assert.equal(calls, 1);
  } finally { ledger.close(); run.cleanup(); }
});

test("oversized input and server-side tools are refused before HTTP", async () => {
  const run = createRunDirectory("request-bounds-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  const fakeFetch: typeof fetch = async () => { throw new Error("should not be called"); };
  try {
    await assert.rejects(requestDeepSeek(ledger, "test", fakeKey, [{ content: "x".repeat(20_000) }], [], "none", fakeFetch), /INPUT_SIZE_LIMIT/);
    await assert.rejects(requestDeepSeek(ledger, "test", fakeKey, [], [{ type: "web_search" }], "auto", fakeFetch), /SERVER_TOOLS_REFUSED/);
    await assert.rejects(requestDeepSeek(ledger, "test", fakeKey, [], [{ type: "custom", name: "arbitrary" }], "auto", fakeFetch), /SERVER_TOOLS_REFUSED/);
    assert.equal(ledger.summary().requests, 0);
  } finally { ledger.close(); run.cleanup(); }
});

test("cancellation blocks unsent requests and retains the reservation of an in-flight request", async () => {
  const run = createRunDirectory("request-cancel-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  const body = { model: "deepseek-flash", stream: true, store: false, input: [{ role: "user", content: "42" }], tools: [], max_output_tokens: 1024 };
  let calls = 0;
  const fakeFetch: typeof fetch = async (_, options) => {
    calls++;
    return new Promise<Response>((_, reject) => {
      assert.ok(options?.signal);
      options.signal.addEventListener("abort", () => reject(new Error("synthetic cancellation")), { once: true });
    });
  };
  try {
    const before = new AbortController(); before.abort();
    await assert.rejects(sendBoundedDeepSeek(ledger, "cancel", fakeKey, body, fakeFetch, before.signal), /ABORTED_BEFORE_REQUEST/);
    assert.equal(ledger.summary().requests, 0);
    assert.equal(calls, 0);
    const during = new AbortController();
    const pending = sendBoundedDeepSeek(ledger, "cancel", fakeKey, body, fakeFetch, during.signal);
    during.abort();
    await assert.rejects(pending, /USAGE_UNKNOWN/);
    assert.equal(calls, 1);
    assert.equal(ledger.summary().pending, 1);
    assert.equal(ledger.summary().committedMicros, 250_000);
  } finally { ledger.close(); run.cleanup(); }
});

test("engine entry requires bounded stateless requests and preserves supplied instructions", async () => {
  const run = createRunDirectory("engine-gate-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  const body = { model: "deepseek-flash", stream: true, store: false, input: [{ role: "user", content: "42" }], tools: [],
    max_output_tokens: 1024, instructions: "synthetic instruction", reasoning: { effort: "none" } };
  let calls = 0;
  const fakeFetch: typeof fetch = async (_, options) => {
    calls++;
    assert.equal(JSON.parse(String(options?.body)).instructions, "synthetic instruction");
    return new Response(frame("response.completed", 0, terminal), { headers: { "content-type": "text/event-stream" } });
  };
  try {
    for (const changed of [{ max_output_tokens: undefined }, { max_output_tokens: 0 }, { max_output_tokens: 1025 }, { max_output_tokens: 1.5 }, { previous_response_id: "previous" }, { background: true }, { model: "unknown" }]) {
      await assert.rejects(sendBoundedDeepSeek(ledger, "engine-test", fakeKey, { ...body, ...changed }, fakeFetch), /REQUEST_BOUNDS_REQUIRED/);
    }
    assert.equal(ledger.summary().requests, 0);
    const result = await sendBoundedDeepSeek(ledger, "engine-test", fakeKey, body, fakeFetch);
    assert.equal(calls, 1);
    assert.ok(result.wire.includes("response.completed"));
  } finally { ledger.close(); run.cleanup(); }
});

test("known credentials in messages or tool results are refused before reservation and HTTP", async () => {
  const run = createRunDirectory("outbound-secret-test");
  const file = path.join(run.root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  let calls = 0;
  const fakeFetch: typeof fetch = async () => { calls++; throw new Error("should not be called"); };
  try {
    for (const input of [
      [{ role: "user", content: `copied credential: ${fakeKey}` }],
      [{ type: "function_call_output", call_id: "read", output: `command output: ${fakeKey}` }],
      [{ type: "custom_tool_call_output", call_id: "patch", output: fakeKey }],
      [{ role: "user", content: Buffer.from(fakeKey).toString("base64") }],
    ]) {
      await assert.rejects(requestDeepSeek(ledger, "secret", fakeKey, input, [], "none", fakeFetch), { message: "API_SENSITIVE_INPUT_REFUSED" });
    }
    await assert.rejects(requestDeepSeek(ledger, "secret", fakeKey, [], [{ type: "function", name: "read", description: fakeKey }], "none", fakeFetch), { message: "API_SENSITIVE_INPUT_REFUSED" });
    assert.equal(calls, 0);
    assert.equal(ledger.summary().requests, 0);
  } finally { ledger.close(); run.cleanup(); }
});

test("live preview includes only complete public lines, not reasoning, tools, or key fragments",async()=>{
  const run=createRunDirectory("stream proof"), file=path.join(run.root,"budget.jsonl");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file), output:string[]=[];
  try {
    const items=[
      {type:"response.output_item.added",item:{type:"reasoning",id:"r"}},
      {type:"response.output_text.delta",item_id:"r",delta:"private\n"},
      {type:"response.function_call_arguments.delta",item_id:"fn",delta:"command\n"},
      {type:"response.output_item.added",item:{type:"message",role:"assistant",id:"m"}},
      {type:"response.output_text.delta",item_id:"m",delta:"public\n"+fakeKey.slice(0,5)},
      {type:"response.output_text.delta",item_id:"m",delta:fakeKey.slice(5)+"\n"},
      {type:"response.completed",response:terminal}
    ];
    const wire=items.map((item,sequence_number)=>"data: "+JSON.stringify({...item,sequence_number})+"\n\n").join("");
    await sendBoundedModel(ledger,"preview",fakeKey,envelopeRequest("deepseek"),async()=>new Response(wire,
      {headers:{"content-type":"text/event-stream"}}),undefined,PROJECT_MAX_INPUT_BYTES,"deepseek",undefined,false,t=>output.push(t));
    assert.deepEqual(output,["public"]);
    assert.equal(ledger.summary().pending,0);
  } finally {ledger.close();run.cleanup();}
});
