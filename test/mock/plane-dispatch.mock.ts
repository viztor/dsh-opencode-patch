/**
 * Every characterized model, on each plane, through the real `LlmRuntime` and
 * the plugin's `PlaneAdapter`, to the mock gateway (P-R1).
 *
 * The host is tier A (`test/support/host.ts`): a real cordis `Context`, the
 * real `llm` service, pi-ai, and the plugin mounted beside them, reading the
 * host's modules through the seam. `globalThis.fetch` is a rewrite of the
 * gateway's origin to the mock's loopback address, and the plugin's own fetch
 * patch wraps it, exactly as it wraps the transport in production. So each
 * case reads what the GATEWAY received: the path its protocol's SDK built on
 * the endpoint family the plane chose, the model, the credential header its
 * protocol authenticates with, and the session the turn carried.
 *
 * The expected protocols and paths are written out here from the vendor facts
 * (`docs/redirect-planes.md`), never read from the module under test.
 *
 * @module test/mock/plane-dispatch.mock
 */

import { usesGoogleThinkingLevel } from "@earendil-works/pi-ai/api/google-shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  CHARACTERIZED_MODELS,
  characterizedProviders,
  fakeCredentials,
  type HostLlm,
  logLines,
  mountTierA,
  PLANES,
  type TierA,
  waitForPlaneOwner,
} from "../support/host.ts";
import { headerValueFor, OPENCODE_ZEN_CATALOG } from "../support/src.ts";
import { usesCatalogThinkingLevels } from "../support/thinking-levels.ts";
import { urlOf } from "../test-helpers.ts";
import { startMockGateway, type MockGateway } from "./gateway-server.ts";
import { GO_KEY, ZEN_KEY } from "./helpers.ts";

type Plane = (typeof PLANES)[number];
type Protocol =
  | "anthropic-messages"
  | "google-generative-ai"
  | "openai-completions"
  | "openai-responses";

/** The protocol each characterized id speaks, per plane, from the catalog's SDK. */
const PROTOCOL_OF: Readonly<Record<Plane, Readonly<Record<string, Protocol>>>> =
  {
    opencode: {
      "claude-haiku-5-5": "anthropic-messages",
      "deepseek-v4-pro": "openai-completions",
      "gemini-3.8-flash": "google-generative-ai",
      "gpt-5.3-codex-spark": "openai-responses",
      "gpt-5.4": "openai-responses",
      "not-in-any-catalog": "openai-completions",
    },
    "opencode-go": {
      "deepseek-v4-pro": "openai-completions",
      "gemini-4-argon": "google-generative-ai",
      "minimax-m3": "anthropic-messages",
      "minimax-m3.1-flash": "openai-completions",
      "muse-spark-1.2-contributor": "openai-responses",
      "not-in-any-catalog": "openai-completions",
    },
  };

/** The protocol written for an id; a missing row is a broken fixture. */
const protocolOf = (plane: Plane, model: string): Protocol => {
  const protocol = PROTOCOL_OF[plane][model];
  if (protocol === undefined) {
    throw new Error(`no protocol written for ${plane}/${model}`);
  }
  return protocol;
};

/** The path one protocol's request to `model` lands on, per plane, in the default (modern) family. */
const MODERN_PATH = (
  plane: Plane,
  protocol: Protocol,
  model: string
): string => {
  const go = plane === "opencode-go" ? "/go" : "";
  return {
    "anthropic-messages": `/inference${go}/anthropic/v1/messages`,
    "google-generative-ai": `/inference${go}/google/v1beta/models/${model}:streamGenerateContent`,
    "openai-completions": `/inference${go}/openai/v1/chat/completions`,
    "openai-responses": `/inference${go}/openai/v1/responses`,
  }[protocol];
};

/** The same in the legacy family; Go's Google has only the one base. */
const LEGACY_PATH = (
  plane: Plane,
  protocol: Protocol,
  model: string
): string => {
  if (plane === "opencode-go" && protocol === "google-generative-ai") {
    return MODERN_PATH(plane, protocol, model);
  }
  const root = plane === "opencode-go" ? "/zen/go/v1" : "/zen/v1";
  return {
    "anthropic-messages": `${root}/messages`,
    "google-generative-ai": `${root}/models/${model}:streamGenerateContent`,
    "openai-completions": `${root}/chat/completions`,
    "openai-responses": `${root}/responses`,
  }[protocol];
};

/** The header each protocol carries its credential in, and its value. */
const credentialOf = (
  protocol: Protocol,
  key: string
): readonly [string, string] => {
  if (protocol === "anthropic-messages") {
    return ["x-api-key", key];
  }
  if (protocol === "google-generative-ai") {
    return ["x-goog-api-key", key];
  }
  return ["authorization", `Bearer ${key}`];
};

const keyOf = (plane: Plane): string =>
  plane === "opencode" ? ZEN_KEY : GO_KEY;

/**
 * The fields each protocol's body must carry, written out from the vendor
 * formats: Responses an `input`, completions `messages`, Messages `messages`
 * and `max_tokens`, Google `contents` (and no `messages`).
 */
const BODY_FIELDS: Readonly<Record<Protocol, readonly string[]>> = {
  "anthropic-messages": ["max_tokens", "messages", "model"],
  "google-generative-ai": ["contents"],
  "openai-completions": ["messages", "model"],
  "openai-responses": ["input", "model"],
};

/** The gateway's answer for an id it does not serve: the vendor's 404. */
const UNKNOWN_ID = "not-in-any-catalog";

/** The finish chunk of one turn's chunks. */
const finishOf = (
  chunks: readonly Record<string, unknown>[]
): { reason?: { kind?: string } } | undefined =>
  chunks.find((chunk) => chunk.type === "finish") as
    | { reason?: { kind?: string } }
    | undefined;

/**
 * Whether the installed pi sends `model` a thinking budget the mock gateway
 * refuses: the level-only Gemini 4 model, on either plane, on a pi whose own
 * `usesGoogleThinkingLevel` does not name it (pi 1.1.0, the `0.2.1` rc floor,
 * which no supported cell runs any more). That is
 * a HOST_LIMITATION (D26), detected from pi's own predicate, never a version.
 */
const hostSendsBudgetTo = (model: string): boolean =>
  model === "gemini-4-argon" &&
  !usesGoogleThinkingLevel({ id: model } as never);

/**
 * Assert the gateway accepted one request (or, for the id no catalog names,
 * refused it the vendor's way) and that the turn finished accordingly. The
 * gateway records a request before it judges it, so the path alone cannot
 * tell an accepted body from a refused one.
 */
const expectAnswered = (
  label: string,
  model: string,
  request: { status: number; reject: string | null } | undefined,
  chunks: readonly Record<string, unknown>[]
): void => {
  const kind = finishOf(chunks)?.reason?.kind;
  if (hostSendsBudgetTo(model)) {
    // HOST_LIMITATION: the turn still reached its path with its model and
    // key (the caller asserts those); the gateway refused the budget pi built.
    expect({ reject: request?.reject, status: request?.status }, label).toEqual(
      { reject: "thinking_budget", status: 400 }
    );
    expect(kind, label).toBe("error");
    return;
  }
  if (model === UNKNOWN_ID) {
    expect({ reject: request?.reject, status: request?.status }, label).toEqual(
      { reject: "model_unknown", status: 404 }
    );
    expect(kind, label).toBe("error");
    return;
  }
  expect({ reject: request?.reject, status: request?.status }, label).toEqual({
    reject: null,
    status: 200,
  });
  expect(kind, label).toBeDefined();
  expect(kind, label).not.toBe("error");
};

/** The DSH session every turn here runs in, and the header it becomes. */
const SESSION = "plane-dispatch-session";

let gateway: MockGateway;
let tier: TierA | undefined;

beforeAll(async () => {
  gateway = await startMockGateway();
});

afterAll(async () => {
  await gateway.close();
});

beforeEach(() => {
  gateway.requests.length = 0;
});

afterEach(async () => {
  await tier?.dispose();
  tier = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const realFetch = globalThis.fetch;

/** Mount tier A with the plugin, the profile and both plane keys. */
const mount = async (
  providers: Record<string, unknown>,
  plugin: Record<string, unknown> = {}
): Promise<HostLlm> => {
  vi.spyOn(console, "info").mockImplementation(() => {
    // Silenced: the activation line.
  });
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.startsWith("https://opencode.ai/")) {
      return realFetch(
        url.replace("https://opencode.ai", gateway.origin),
        init
      );
    }
    if (url.startsWith(gateway.origin)) {
      return realFetch(url, init);
    }
    return Promise.reject(
      new TypeError(`plane-dispatch: refused a request to ${url}`)
    );
  }) as typeof fetch);
  tier = await mountTierA({
    credentials: fakeCredentials({
      refs: { OPENCODE_API_KEY: ZEN_KEY, OPENCODE_GO_API_KEY: GO_KEY },
    }),
    plugin,
    providers,
  });
  await waitForPlaneOwner(
    tier.llm,
    PLANES.filter((plane) => plane in providers)
  );
  return tier.llm;
};

/** One turn through the host's stream path; answers its chunks. */
const turn = async (
  llm: HostLlm,
  provider: string,
  model: string,
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>[]> => {
  const chunks: Record<string, unknown>[] = [];
  for await (const chunk of llm.stream({
    messages: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
    model,
    provider,
    sessionId: SESSION,
    signal: AbortSignal.timeout(10_000),
    ...extra,
  } as never)) {
    chunks.push(chunk as Record<string, unknown>);
  }
  return chunks;
};

describe("plane dispatch · the default (modern) family", () => {
  it.each(PLANES)(
    "%s: every characterized id reaches its protocol's path with its model, the plane's key and the turn's session",
    async (plane) => {
      const llm = await mount(characterizedProviders());
      for (const model of CHARACTERIZED_MODELS[plane]) {
        const protocol = protocolOf(plane, model);
        const before = gateway.requests.length;
        const chunks = await turn(llm, plane, model);
        const sent = gateway.requests.slice(before);
        expect(
          sent.map((request) => request.path),
          `${plane}/${model}`
        ).toEqual([MODERN_PATH(plane, protocol, model)]);
        const [request] = sent;
        expectAnswered(`${plane}/${model}`, model, request, chunks);
        const body = (request?.body ?? {}) as Record<string, unknown>;
        for (const field of BODY_FIELDS[protocol]) {
          expect(body[field], `${plane}/${model} body.${field}`).toBeDefined();
        }
        if (protocol === "google-generative-ai") {
          expect(body.messages, `${plane}/${model}`).toBeUndefined();
        } else {
          expect(body.model, `${plane}/${model}`).toBe(model);
        }
        if (protocol === "anthropic-messages") {
          expect(request?.headers["anthropic-version"]).toBeTruthy();
        }
        const [header, value] = credentialOf(protocol, keyOf(plane));
        expect(request?.headers[header], `${plane}/${model} ${header}`).toBe(
          value
        );
        expect(request?.headers["x-opencode-session"]).toBe(
          headerValueFor(SESSION)
        );
      }
    }
  );
});

describe("plane dispatch · the legacy family and a route-level base", () => {
  it.each(PLANES)(
    "%s with endpoint: legacy: the legacy paths, Go's Google on its one base",
    async (plane) => {
      const llm = await mount(characterizedProviders(), { endpoint: "legacy" });
      for (const model of CHARACTERIZED_MODELS[plane]) {
        const protocol = protocolOf(plane, model);
        const before = gateway.requests.length;
        const chunks = await turn(llm, plane, model);
        const sent = gateway.requests.slice(before);
        expect(
          sent.map((request) => request.path),
          `${plane}/${model}`
        ).toEqual([LEGACY_PATH(plane, protocol, model)]);
        expectAnswered(`${plane}/${model}`, model, sent[0], chunks);
      }
    }
  );

  it("a route-level vendor base on /zen selects the legacy family under the default endpoint", async () => {
    const providers = characterizedProviders();
    providers.opencode!.baseURL = "https://opencode.ai/zen/v1";
    const llm = await mount(providers);
    for (const model of ["deepseek-v4-pro", "gpt-5.4", "claude-haiku-5-5"]) {
      const protocol = protocolOf("opencode", model);
      const before = gateway.requests.length;
      const chunks = await turn(llm, "opencode", model);
      const sent = gateway.requests.slice(before);
      expect(sent.map((request) => request.path)).toEqual([
        LEGACY_PATH("opencode", protocol, model),
      ]);
      expectAnswered(`opencode/${model}`, model, sent[0], chunks);
    }
  });

  it("a foreign route-level base is used as written, Anthropic's without its /v1", async () => {
    const llm = await mount({
      opencode: {
        apiKeyEnv: "OPENCODE_API_KEY",
        baseURL: `${gateway.origin}/proxy/v1`,
        models: [{ id: "deepseek-v4-pro" }, { id: "claude-haiku-5-5" }],
      },
    });
    for (const [model, path] of [
      ["deepseek-v4-pro", "/proxy/v1/chat/completions"],
      ["claude-haiku-5-5", "/proxy/v1/messages"],
    ] as const) {
      const before = gateway.requests.length;
      await turn(llm, "opencode", model);
      expect(
        gateway.requests.slice(before).map((request) => request.path)
      ).toEqual([path]);
    }
  });
});

describe("plane dispatch · the toggle model's Off and On (D1)", () => {
  // One toggle model per protocol the shipped catalog has one for: Anthropic
  // on each plane. A completions bare toggle offers Off only where pi files a
  // disabling dialect, and pi 1.8.0 files none on Zen or Go — the model that
  // used to carry one (`kimi-k2.6`) is no longer in pi's opencode catalog at
  // all — so the recorded completions case is the one below this block, and
  // the explicit-disable dialect is the `none` effort list's. The catalog has
  // no toggle model on Responses or Google, so neither is exercised here. The
  // picker's Off is `off` and its On is `high` (D1); each body is asserted
  // whole, so an On that sent no reasoning, or the wrong field, is red.
  it.each([
    [
      "opencode",
      "qwen3.5-plus",
      "anthropic-messages",
      { budget_tokens: 16_384, display: "summarized", type: "enabled" },
    ],
    [
      "opencode-go",
      "minimax-m3",
      "anthropic-messages",
      { budget_tokens: 16_384, display: "summarized", type: "enabled" },
    ],
  ] as const)(
    "%s %s (%s) sends an explicit disable for Off and an enable for On",
    async (plane, model, protocol, on) => {
      const llm = await mount({
        [plane]: {
          apiKeyEnv:
            plane === "opencode" ? "OPENCODE_API_KEY" : "OPENCODE_GO_API_KEY",
          models: [{ id: model }],
        },
      });
      const info = (await llm.resolveModelInfo(plane, model)) as {
        reasoning?: { efforts?: { id: string; name: string }[] };
      };
      expect(info.reasoning?.efforts).toEqual([
        { id: "off", name: "Off" },
        { id: "high", name: "On" },
      ]);
      const sent: { path: string; thinking: unknown }[] = [];
      for (const reasoningEffort of ["off", "high"]) {
        const before = gateway.requests.length;
        await turn(llm, plane, model, { reasoningEffort });
        const [request] = gateway.requests.slice(before);
        sent.push({
          path: request?.path ?? "",
          thinking: (request?.body as { thinking?: unknown } | undefined)
            ?.thinking,
        });
      }
      const path = MODERN_PATH(plane, protocol, model);
      expect(sent).toEqual([
        { path, thinking: { type: "disabled" } },
        { path, thinking: on },
      ]);
    }
  );

  // The pi-catalog change, recorded rather than skipped: pi 1.6.0 filed Zen
  // kimi-k2.6 with a disabling completions dialect, which is what offered the
  // picker's Off; pi 1.8.0 does not file the model at all, and no Zen
  // completions model left carries a disabling dialect, so on both channels
  // the picker offers only On. Nothing can send an explicit disable on this
  // protocol without one, and the plugin does not invent one.
  it("opencode kimi-k2.6 (openai-completions) offers only On: pi 1.8.0 files no disabling dialect for it", async () => {
    const llm = await mount({
      opencode: {
        apiKeyEnv: "OPENCODE_API_KEY",
        models: [{ id: "kimi-k2.6" }],
      },
    });
    const info = (await llm.resolveModelInfo("opencode", "kimi-k2.6")) as {
      reasoning?: { efforts?: { id: string; name: string }[] };
    };
    expect(info.reasoning?.efforts).toEqual([{ id: "high", name: "On" }]);
    const before = gateway.requests.length;
    await turn(llm, "opencode", "kimi-k2.6", { reasoningEffort: "high" });
    const [request] = gateway.requests.slice(before);
    expect(request?.path).toBe(
      MODERN_PATH("opencode", "openai-completions", "kimi-k2.6")
    );
    expect(
      (request?.body as { reasoning_effort?: unknown } | undefined)
        ?.reasoning_effort
    ).toBe("high");
  });
});

describe("plane dispatch · a completions model whose effort list names none (D1)", () => {
  // pi 1.1.0 files these with `off: "none"`: Off is offered, and the disable
  // is `reasoning_effort: "none"`, sent both for Off and for a turn that
  // selects no effort (`openai-completions.js:717-721`). The mock gateway
  // has no endpoint for `@ai-sdk/mistral` (which dialect the vendor serves it
  // on is unmeasured; the plan's P7 row, docs/improvement-plan.md), so it answers Zen
  // mistral-large-4 with its protocol refusal. The mock carries no body shape
  // check for the completions kind, so that row pins the path, the credential
  // header and the `reasoning_effort` read off the parsed body, not a body the
  // gateway judged well formed; the Go row, an SDK-less completions model, is
  // the case whose body the gateway accepts.
  it.each([
    [
      "opencode",
      "mistral-large-4",
      ["off", "high"],
      { reject: "protocol", status: 400 },
    ],
    [
      "opencode-go",
      "hy3",
      ["off", "low", "high"],
      { reject: null, status: 200 },
    ],
  ] as const)(
    "%s %s offers Off and sends reasoning_effort none for Off and for no effort, and the level for High",
    async (plane, model, offered, answer) => {
      const llm = await mount({
        [plane]: {
          apiKeyEnv:
            plane === "opencode" ? "OPENCODE_API_KEY" : "OPENCODE_GO_API_KEY",
          models: [{ id: model }],
        },
      });
      const info = (await llm.resolveModelInfo(plane, model)) as {
        reasoning?: { efforts?: { id: string }[] };
      };
      expect(info.reasoning?.efforts?.map((effort) => effort.id)).toEqual(
        offered
      );
      const sent: {
        effort: unknown;
        path: string;
        reject: string | null;
        status: number;
      }[] = [];
      for (const extra of [
        { reasoningEffort: "off" },
        {},
        { reasoningEffort: "high" },
      ]) {
        const before = gateway.requests.length;
        await turn(llm, plane, model, extra);
        const [request] = gateway.requests.slice(before);
        sent.push({
          effort: (request?.body as { reasoning_effort?: unknown } | undefined)
            ?.reasoning_effort,
          path: request?.path ?? "",
          reject: request?.reject ?? null,
          status: request?.status ?? 0,
        });
      }
      const path = MODERN_PATH(plane, "openai-completions", model);
      expect(sent).toEqual([
        { effort: "none", path, ...answer },
        { effort: "none", path, ...answer },
        { effort: "high", path, ...answer },
      ]);
    }
  );
});

describe("plane dispatch · Go Gemini replay stays on one provider label", () => {
  it("a Go Gemini turn's replay state is the plane's own, and the next turn replays the signed tool call natively", async () => {
    // Driven by its own responder rather than the gateway's canned stream: the
    // first answer is a signed tool call, the second plain text.
    const wire: { url: string; body: { contents?: { parts?: object[] }[] } }[] =
      [];
    vi.spyOn(console, "info").mockImplementation(() => {
      // Silenced: the activation line.
    });
    vi.stubGlobal("fetch", (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = urlOf(input);
      if (!url.startsWith("https://opencode.ai/")) {
        throw new TypeError(`plane-dispatch: refused a request to ${url}`);
      }
      wire.push({
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        url,
      });
      const parts =
        wire.length === 1
          ? [
              {
                functionCall: { args: { item: "sample" }, name: "lookup" },
                thoughtSignature: "c2lnbmVkLXRvb2wtZml4dHVyZQ==",
              },
            ]
          : [{ text: "The result is 42." }];
      return new Response(
        `data: ${JSON.stringify({
          candidates: [
            { content: { parts, role: "model" }, finishReason: "STOP" },
          ],
          usageMetadata: {
            candidatesTokenCount: 3,
            promptTokenCount: 10,
            totalTokenCount: 13,
          },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch);
    let log: ReturnType<typeof logLines> | undefined;
    tier = await mountTierA({
      before: (root) => {
        log = logLines(root);
      },
      credentials: fakeCredentials({ refs: { OPENCODE_GO_API_KEY: GO_KEY } }),
      plugin: {},
      providers: {
        "opencode-go": {
          apiKeyEnv: "OPENCODE_GO_API_KEY",
          models: [{ id: "gemini-4-argon" }],
        },
      },
    });
    await waitForPlaneOwner(tier.llm, ["opencode-go"]);
    const model = "gemini-4-argon";
    const tools = [
      {
        description: "Read a sample value",
        name: "lookup",
        parameters: {
          properties: { item: { type: "string" } },
          required: ["item"],
          type: "object",
        },
      },
    ];
    const messages: unknown[] = [
      { content: [{ text: "Look up sample.", type: "text" }], role: "user" },
    ];
    const first = await turn(tier.llm, "opencode-go", model, {
      messages,
      tools,
    });
    const finish = first.find((chunk) => chunk.type === "finish") as {
      reason: { kind: string };
      replayState: { blocks: unknown[]; [key: string]: unknown };
    };
    expect(finish.reason.kind).toBe("tool-calls");
    expect(JSON.stringify(finish.replayState)).toContain('"opencode-go"');
    expect(JSON.stringify(finish.replayState)).not.toContain(
      "opencode-go-google"
    );
    const blocks = first
      .filter((chunk) => chunk.type === "block-end")
      .map((chunk) => chunk.block as { type: string; id: string });
    const call = blocks.find((block) => block.type === "tool-call");
    messages.push(
      {
        content: blocks,
        role: "assistant",
        source: {
          model,
          provider: "opencode-go",
          replayState: finish.replayState,
        },
      },
      {
        content: [{ text: "42", type: "text" }],
        role: "tool",
        toolCallId: call?.id,
      }
    );
    const second = await turn(tier.llm, "opencode-go", model, {
      messages,
      tools,
    });
    expect(
      (
        second.find((chunk) => chunk.type === "finish") as {
          reason: { kind: string };
        }
      ).reason.kind
    ).toBe("stop");
    expect(wire).toHaveLength(2);
    for (const request of wire) {
      expect(request.url).toBe(
        `https://opencode.ai/inference/go/google/v1beta/models/${model}:streamGenerateContent?alt=sse`
      );
    }
    const replayed = (wire[1]?.body.contents ?? []).flatMap(
      (content) =>
        (content.parts ?? []) as {
          thoughtSignature?: string;
          functionCall?: object;
        }[]
    );
    expect(
      replayed.some(
        (part) =>
          part.functionCall !== undefined &&
          part.thoughtSignature === "c2lnbmVkLXRvb2wtZml4dHVyZQ=="
      )
    ).toBe(true);
    // The replay-degrade warning goes through the host logger: read every
    // line it took, and prove the read with a line of our own.
    tier.ctx.logger.info("[plane-dispatch] the log is read");
    const lines = log?.lines() ?? [];
    expect(lines.at(-1)).toContain("[plane-dispatch] the log is read");
    expect(
      lines.filter((line) => line.includes("unusable replay state"))
    ).toEqual([]);
    log?.dispose();
  });
});

describe("plane dispatch · Google thinking by level, never by budget (D16, D26)", () => {
  // Google's discrete `thinkingLevel` and its token `thinkingBudget` are not
  // interchangeable: a model that thinks in levels refuses a budget with 400
  // INVALID_ARGUMENT ("Thinking budget is not supported for this model. Use
  // thinking level instead."), measured live on Go gemini-4-argon. Which
  // control a request carries is pi's own rule (`usesGoogleThinkingLevel`),
  // never the plugin's (D26): pi 1.3 and later name that model, pi 1.1.0 (the
  // rc channel's floor, the desktop app's pi) does not, and sends it a
  // budget. That is a HOST_LIMITATION, recorded in
  // test/host-characterization.test.ts; the cases that need pi to name the id
  // ask the installed pi's own predicate and skip, naming the limitation,
  // where it does not.

  /**
   * Whether the installed pi sends the level-only Gemini 4 model a level, by
   * its own rule (the id decides, not the plane).
   */
  const piSendsArgonLevels = usesGoogleThinkingLevel({
    id: "gemini-4-argon",
  } as never);
  const HOST_LIMITATION =
    "HOST_LIMITATION: the installed pi's own usesGoogleThinkingLevel does not name gemini-4-argon, so pi sends it a thinking budget (pi 1.1.0, the `0.2.1` rc floor; D26)";

  /** The thinking config one Google request carried. */
  const thinkingConfigOf = (body: unknown): unknown =>
    (body as { generationConfig?: { thinkingConfig?: unknown } } | undefined)
      ?.generationConfig?.thinkingConfig;

  /** One turn's request, as the gateway judged it, and how the turn ended. */
  interface ThinkingTurn {
    path: string;
    status: number;
    thinking: unknown;
    reject: string | null;
    finish: string | undefined;
  }

  /**
   * One turn per effort; answers each request's thinking config, the
   * gateway's verdict and the turn's finish. `entry` is merged into the
   * declared model (a profile's own `reasoningEfforts`).
   */
  const thinkingTurns = async (
    plane: Plane,
    model: string,
    efforts: readonly (string | undefined)[],
    entry: Record<string, unknown> = {}
  ): Promise<{ sent: ThinkingTurn; chunks: Record<string, unknown>[] }[]> => {
    const llm = await mount({
      [plane]: {
        apiKeyEnv:
          plane === "opencode" ? "OPENCODE_API_KEY" : "OPENCODE_GO_API_KEY",
        models: [{ id: model, ...entry }],
      },
    });
    const turns: { sent: ThinkingTurn; chunks: Record<string, unknown>[] }[] =
      [];
    for (const reasoningEffort of efforts) {
      const label = `${plane}/${model} ${String(reasoningEffort)}`;
      const before = gateway.requests.length;
      const chunks = await turn(
        llm,
        plane,
        model,
        reasoningEffort === undefined ? {} : { reasoningEffort }
      );
      const requests = gateway.requests.slice(before);
      expect(requests, label).toHaveLength(1);
      const [request] = requests;
      turns.push({
        chunks,
        sent: {
          finish: finishOf(chunks)?.reason?.kind,
          path: request?.path ?? "",
          reject: request?.reject ?? null,
          status: request?.status ?? 0,
          thinking: thinkingConfigOf(request?.body),
        },
      });
    }
    return turns;
  };

  /**
   * One turn per effort that the gateway must accept and the turn must
   * finish (the live failure was "completes a turn"); answers what each
   * request carried.
   */
  const thinkingSent = async (
    plane: Plane,
    model: string,
    efforts: readonly (string | undefined)[]
  ): Promise<{ path: string; status: number; thinking: unknown }[]> => {
    const turns = await thinkingTurns(plane, model, efforts);
    return turns.map(({ chunks, sent }, index) => {
      expectAnswered(
        `${plane}/${model} ${String(efforts[index])}`,
        model,
        sent,
        chunks
      );
      return { path: sent.path, status: sent.status, thinking: sent.thinking };
    });
  };

  it.for(PLANES)(
    "%s gemini-4-argon (catalog effort levels low/medium/high) sends thinkingLevel for each chosen level and for none, and never a thinkingBudget, where the installed pi names it",
    async (plane, context) => {
      context.skip(!piSendsArgonLevels, HOST_LIMITATION);
      const model = "gemini-4-argon";
      const sent = await thinkingSent(plane, model, [
        "high",
        "medium",
        "low",
        undefined,
      ]);
      const path = MODERN_PATH(plane, "google-generative-ai", model);
      expect(sent).toEqual([
        {
          path,
          status: 200,
          thinking: { includeThoughts: true, thinkingLevel: "HIGH" },
        },
        {
          path,
          status: 200,
          thinking: { includeThoughts: true, thinkingLevel: "MEDIUM" },
        },
        {
          path,
          status: 200,
          thinking: { includeThoughts: true, thinkingLevel: "LOW" },
        },
        // No effort selected: the level pi itself falls back to for a level
        // model (its lowest offered), not `thinkingBudget: 0`.
        { path, status: 200, thinking: { thinkingLevel: "LOW" } },
      ]);
      for (const { thinking } of sent) {
        expect(JSON.stringify(thinking)).not.toContain("thinkingBudget");
      }
    }
  );

  it("a Gemini 3 id every supported pi serves by level gets pi's own level request, for a chosen level and for none", async () => {
    // Picked from the shipped Zen catalog by shape: a Google model the catalog
    // describes by level whose id pi's own pattern (`usesGoogleThinkingLevel`,
    // asked of the installed pi) also serves by level, on every supported pi.
    // The case runs it over the real adapter and pi's real Google protocol,
    // and pins that the plugin hands pi's request to the wire unchanged.
    const control = OPENCODE_ZEN_CATALOG.find(
      (spec) =>
        spec.provider_npm === "@ai-sdk/google" &&
        spec.reasoning === true &&
        usesCatalogThinkingLevels(spec) &&
        usesGoogleThinkingLevel({ id: spec.id } as never)
    );
    expect(
      control,
      "the Zen catalog has a Gemini model the catalog marks level-only and pi serves by level"
    ).toBeDefined();
    const values =
      control?.reasoning_options?.find((option) => option.type === "effort")
        ?.values ?? [];
    const lowest = ["minimal", "low", "medium", "high"].find((level) =>
      values.includes(level)
    );
    expect(lowest, `${control?.id} offers a level`).toBeDefined();
    const sent = await thinkingSent("opencode", control?.id ?? "", [
      "high",
      undefined,
    ]);
    const path = MODERN_PATH(
      "opencode",
      "google-generative-ai",
      control?.id ?? ""
    );
    expect(sent).toEqual([
      {
        path,
        status: 200,
        thinking: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
      {
        path,
        status: 200,
        thinking: { thinkingLevel: lowest?.toUpperCase() },
      },
    ]);
  });

  it("a profile that declares Off for gemini-4-argon gets pi's own disable, thinkingBudget: 0, which the model refuses (a profile error), where the installed pi names it", async (context) => {
    context.skip(!piSendsArgonLevels, HOST_LIMITATION);
    // The catalog never offers Off on Google; a profile that declares one
    // makes Off supported, and pi disables a level model with a budget of 0
    // for an id its pattern misses, as it does for its own level ids. Pinned
    // so a later decision to serve a declared Off differently flips this row.
    const model = "gemini-4-argon";
    const walked = await thinkingTurns(
      "opencode-go",
      model,
      [undefined, "high"],
      { reasoningEfforts: { high: "high", low: "low", off: null } }
    );
    const turns = walked.map(({ sent }) => sent);
    const path = MODERN_PATH("opencode-go", "google-generative-ai", model);
    expect(turns).toEqual([
      {
        finish: "error",
        path,
        reject: "thinking_budget",
        status: 400,
        thinking: { thinkingBudget: 0 },
      },
      {
        finish: expect.any(String),
        path,
        reject: null,
        status: 200,
        thinking: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
    ]);
    expect(turns[1]?.finish).not.toBe("error");
  });
});
