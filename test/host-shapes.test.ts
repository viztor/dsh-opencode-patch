/**
 * The host shapes and exports the plane provider (P-R1) is built from, pinned
 * on the installed packages.
 *
 * The design reaches into pi-ai's private profile shape, its exported `Config`,
 * the loader's exported `interpolate` and pi's public per-protocol exports
 * (docs/improvement-plan.md, "Target architecture"). None
 * of that is a promise the host made, so each piece is pinned here against the
 * real package, with the host file and line it reads. A host bump that moves
 * one turns this file red before any routing code depends on it.
 *
 * It runs on whichever host cell is installed (`HOST_CELL`: either channel's
 * newest pi, or a channel's floor). What differs between the cells (pi's
 * catalog bases and counts, which ids it can place) carries one expectation
 * per cell (`forHost`), measured on each; every supported pi's Go provider
 * carries Google, so F10 holds one. What the `@deepseek-ai` cluster decides carries one expectation per
 * channel (`forChannel`): pi-ai's own Config defaults agree on both bridges,
 * so one expectation holds them, while the protocols a route-level `api` may
 * name do not (rc's bridge serves `google-generative-ai`, alpha's refuses it,
 * a `[HOST_LIMITATION]` row).
 *
 * `test/mount-protocols.test.ts` already pins the four `api/*.lazy` factories
 * against the catalog's SDKs; this file does not repeat it.
 *
 * @module test/host-shapes.test
 */
import { readFileSync } from "node:fs";

import { Context } from "@deepseek-ai/cordis";
import { interpolate } from "@deepseek-ai/cordis-plugin-loader";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import * as LlmPiAi from "@deepseek-ai/dsh-llm-pi-ai";
import z from "@deepseek-ai/schemastery";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HOST_VERSIONS } from "./support/host-versions.ts";
import {
  adaptersOf,
  drainStream,
  fakeCredentials,
  hostModulesForTests,
  forChannel,
  forHost,
  HOST_CELL,
  mountTierA,
  PI_AI_DEFAULTS,
  PI_GAPS,
  PI_OF_CELL,
  PLANES,
  recordingFetch,
  S0_PROFILE,
  s0Providers,
  type TierA,
} from "./support/host.ts";
import {
  buildPlaneProvider,
  OPENCODE_FAMILY_API,
  OPENCODE_ZEN_CATALOG,
  piAiRecordKeyFor,
  planeProfileFor,
} from "./support/src.ts";

/** The pi the install under test runs, for the titles. */
const PI = PI_OF_CELL[HOST_CELL];

/** Per protocol: the bases pi's catalog files a plane's models under, and how many. */
type ByProtocol = Record<string, { count: number; bases: string[] }>;

const ZEN_BASE = "https://opencode.ai";

/**
 * F1/F2 on rc's floor, pi 1.3.0: a model-less plane resolves pi's whole
 * catalog under the root `/inference(/go)/v1` family. Go gained a Google
 * model on 1.3.0 (F10). alpha's floor moved to 1.8.0 with its bridge
 * (`dsh-llm-pi-ai@0.2.3-alpha.4`), so it runs the `newest` table below.
 */
const FLOOR_CATALOG: { zen: ByProtocol; go: ByProtocol } = {
  go: {
    "anthropic-messages": { bases: [`${ZEN_BASE}/inference/go`], count: 5 },
    "google-generative-ai": {
      bases: [`${ZEN_BASE}/inference/go/v1`],
      count: 1,
    },
    "openai-completions": {
      bases: [`${ZEN_BASE}/inference/go/v1`],
      count: 18,
    },
    "openai-responses": { bases: [`${ZEN_BASE}/inference/go/v1`], count: 5 },
  },
  zen: {
    "anthropic-messages": { bases: [`${ZEN_BASE}/inference`], count: 18 },
    "google-generative-ai": {
      bases: [`${ZEN_BASE}/inference/v1`],
      count: 8,
    },
    "openai-completions": { bases: [`${ZEN_BASE}/inference/v1`], count: 28 },
    "openai-responses": { bases: [`${ZEN_BASE}/inference/v1`], count: 30 },
  },
};

/**
 * F1/F2 on the newest pi, 1.8.0: a model-less plane resolves pi's whole
 * catalog. The bases moved under the plugin from the root
 * `/inference(/go)/v1` on pi 1.3.0 to per-protocol roots on 1.5, the
 * per-protocol counts moved again on 1.6 (which dropped Zen's
 * `gemini-3-flash`), and 1.8.0 dropped three completions models on each
 * plane (Zen 24 → 21, Go 21 → 18). A pi bump whose catalog moved re-measures
 * this table in its own pull request, as a reviewed change (CONTRIBUTING,
 * release step 3).
 */
const NEWEST_CATALOG: { zen: ByProtocol; go: ByProtocol } = {
  go: {
    "anthropic-messages": {
      bases: [`${ZEN_BASE}/inference/go/anthropic`],
      count: 6,
    },
    "google-generative-ai": {
      bases: [`${ZEN_BASE}/inference/go/google/v1beta`],
      count: 1,
    },
    "openai-completions": {
      bases: [`${ZEN_BASE}/inference/go/openai/v1`],
      count: 18,
    },
    "openai-responses": {
      bases: [`${ZEN_BASE}/inference/go/openai/v1`],
      count: 5,
    },
  },
  zen: {
    "anthropic-messages": {
      bases: [`${ZEN_BASE}/inference/anthropic`],
      count: 18,
    },
    "google-generative-ai": {
      bases: [`${ZEN_BASE}/inference/google/v1beta`],
      count: 9,
    },
    "openai-completions": {
      bases: [`${ZEN_BASE}/inference/openai/v1`],
      count: 21,
    },
    "openai-responses": {
      bases: [`${ZEN_BASE}/inference/openai/v1`],
      count: 33,
    },
  },
};

/**
 * The three cells' expectations. alpha's floor pi is its newest today (the
 * bridge's `^1.8.0` floor is the only 1.8.x there is), so that cell takes the
 * same table; rc's floor still runs pi 1.3.0.
 */
const WHOLE_CATALOG: Readonly<
  Record<
    "alpha-floor" | "newest" | "rc-floor",
    { zen: ByProtocol; go: ByProtocol }
  >
> = {
  "alpha-floor": NEWEST_CATALOG,
  newest: NEWEST_CATALOG,
  "rc-floor": FLOOR_CATALOG,
};

/** Collapse one cell's whole catalog onto a single protocol, as F5's route-level `api` does. */
const collapsed = (catalog: ByProtocol, api: string): ByProtocol => {
  const bases = [
    ...new Set(Object.values(catalog).flatMap((row) => row.bases)),
  ].toSorted();
  const count = Object.values(catalog).reduce((sum, row) => sum + row.count, 0);
  return { [api]: { bases, count } };
};

/** Move every protocol of one cell's catalog onto a single base, as F5's route-level `baseURL` does. */
const rebased = (catalog: ByProtocol, base: string): ByProtocol =>
  Object.fromEntries(
    Object.entries(catalog).map(([api, row]) => [
      api,
      { bases: [base], count: row.count },
    ])
  );

/** A schemastery node, as far as the role walk reads it. */
interface SchemaNode {
  readonly type?: string;
  readonly meta?: { readonly role?: string };
  readonly dict?: Readonly<Record<string, SchemaNode>>;
  readonly inner?: SchemaNode;
  readonly list?: readonly SchemaNode[];
}

/**
 * The node types the role walk knows. A host bump that introduces another
 * (a wrapper carrying `inner`, say) fails the pin by name instead of being
 * walked blind.
 */
const KNOWN_NODE_TYPES = new Set([
  "any",
  "array",
  "boolean",
  "const",
  "dict",
  "intersect",
  "number",
  "object",
  "string",
  "transform",
  "union",
]);

/** The path segment an `inner` node is walked under: none for a wrapper. */
const INNER_SEGMENT: Readonly<Record<string, readonly string[]>> = {
  array: ["[]"],
  dict: ["*"],
};

/**
 * Every node under `node` that declares a role, as `[...path, role]`, and
 * every node type visited. A dict's value is walked under `*`, an array's item
 * under `[]`, and any other node's `inner` (a transform, or a wrapper a later
 * schemastery adds) at its parent's path; union and intersect members share
 * their parent's path too.
 */
const rolesUnder = (
  node: SchemaNode,
  path: string[],
  types = new Set<string>()
): string[][] => {
  const found: string[][] = [];
  types.add(String(node.type));
  if (node.meta?.role !== undefined) {
    found.push([...path, node.meta.role]);
  }
  if (node.type === "object") {
    for (const [key, child] of Object.entries(node.dict ?? {})) {
      found.push(...rolesUnder(child, [...path, key], types));
    }
  }
  if (node.inner !== undefined) {
    found.push(
      ...rolesUnder(
        node.inner,
        [...path, ...(INNER_SEGMENT[String(node.type)] ?? [])],
        types
      )
    );
  }
  for (const member of node.list ?? []) {
    found.push(...rolesUnder(member, path, types));
  }
  return found;
};

/** A resolved provider profile as pi-ai's adapter holds it (private). */
const profileOf = (tier: TierA, route: string): Record<string, unknown> => {
  const adapter = adaptersOf(tier.llm).get(route)?.adapter as unknown as {
    config: { profiles: () => ReadonlyMap<string, Record<string, unknown>> };
  };
  const profile = adapter.config.profiles().get(route);
  if (profile === undefined) {
    throw new Error(`no resolved profile for ${route}`);
  }
  return profile;
};

/** A pi model, as far as these pins read one. */
interface PiModel {
  readonly api: string;
  readonly baseUrl: string;
}

/** Per protocol, how many models a pi provider carries and on which bases. */
const byProtocol = (
  provider: unknown
): Record<string, { count: number; bases: string[] }> => {
  const models = (
    provider as { getModels: () => readonly PiModel[] }
  ).getModels();
  const out: Record<string, { count: number; bases: string[] }> = {};
  for (const model of models) {
    const row = out[model.api] ?? { bases: [], count: 0 };
    out[model.api] = row;
    row.count += 1;
    if (!row.bases.includes(model.baseUrl)) {
      row.bases.push(model.baseUrl);
    }
  }
  return out;
};

let tier: TierA | undefined;

afterEach(async () => {
  await tier?.dispose();
  tier = undefined;
  vi.unstubAllGlobals();
});

describe("host · pi-ai's Config (llm-pi-ai/src/config.ts)", () => {
  it("resolves an empty profile to these defaults, and providers is volatile (config.ts:47-80,326-354)", () => {
    const resolved = (
      LlmPiAi.Config({ providers: { x: {} } } as never) as unknown as {
        providers: { get: () => Record<string, unknown> };
      }
    ).providers.get().x;
    // pi-ai's own defaults are the cluster's, not pi's (llm-pi-ai
    // config.ts): both supported bridges resolve the same ones today, so one
    // expectation holds both channels; a bridge that moves one fails here.
    expect(resolved).toEqual({
      compat: { chatTemplateArgs: {}, chatTemplateKwargs: {} },
      defaultContextWindow: forChannel(PI_AI_DEFAULTS).contextWindow,
      defaultInput: ["text"],
      defaultMaxTokens: forChannel(PI_AI_DEFAULTS).maxTokens,
      headers: {},
      maxRequestImageBytes: 20_971_520,
      maxRequestImages: 50,
      modelOverrides: {},
      models: [],
      // The per-image cap's home moved between bridge generations: 0.2.2
      // resolves `requestImageMaxBytes`; 0.2.3 resolves a count budget and
      // keeps a set cap as the internal `maxImageBytes`.
      ...forChannel({
        alpha: { requestImageBudgetCount: 20 },
        rc: { requestImageMaxBytes: 1_048_576 },
      }),
      requestImagePixelBudget: 4_194_304,
      streamIdleTimeoutMs: 300_000,
      thinkingBudgets: {},
    });
    const schema = LlmPiAi.Config as unknown as SchemaNode & {
      dict: { providers: { meta: { volatile?: boolean } } };
    };
    expect(schema.dict.providers.meta.volatile).toBe(true);
  });

  it("resolves an absent retry policy to normal mode with five retries (dsh-llm retry-policy.ts:149)", () => {
    expect(resolveRetryPolicy(undefined, "t")).toEqual({
      initialDelayMs: 500,
      jitterRatio: 0.1,
      maxDelayMs: 10_000,
      maxRetries: 5,
      mode: "normal",
      retryableCodes: [
        "EMPTY_RESPONSE",
        // The alpha line's bridge (0.2.3) made this retryable; rc's 0.2.2
        // bridge predates it.
        ...forChannel({ alpha: ["INVALID_TOOL_ARGUMENTS"], rc: [] }),
        "RATE_LIMIT",
        "SERVER",
        "TIMEOUT",
        "TRANSPORT",
      ],
    });
  });

  it("carries no role('secret') under providers; apiKeyEnv is the only role, credential-ref (config.ts:327)", () => {
    const schema = LlmPiAi.Config as unknown as SchemaNode;
    const types = new Set<string>();
    expect(rolesUnder(schema, [], types)).toEqual([
      ["providers", "*", "apiKeyEnv", "credential-ref"],
    ]);
    expect(
      [...types].filter((type) => !KNOWN_NODE_TYPES.has(type)),
      "a node type the walk does not know"
    ).toEqual([]);
    // The walk reads roles at every depth: a planted secret is reported.
    const planted = z.object({
      providers: z.dict(
        z.object({
          models: z.array(z.object({ token: z.string().role("secret") })),
        })
      ),
    }) as unknown as SchemaNode;
    expect(rolesUnder(planted, [])).toEqual([
      ["providers", "*", "models", "[]", "token", "secret"],
    ]);
    // ...including one under a transform, whose `inner` is walked too.
    const wrapped = z.object({
      providers: z.dict(
        z.transform(
          z.object({ token: z.string().role("secret") }),
          (value: unknown) => value
        )
      ),
    }) as unknown as SchemaNode;
    expect(rolesUnder(wrapped, [])).toEqual([
      ["providers", "*", "token", "secret"],
    ]);
  });
});

describe("host · ResolvedPiAiProviderProfile (llm-pi-ai/src/config.ts:186-219,490-507)", () => {
  it("declares exactly these fields in the published types", () => {
    const text = readFileSync(
      new URL(
        "../node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/types/config.d.ts",
        import.meta.url
      ),
      "utf8"
    );
    const start = text.indexOf("export interface ResolvedPiAiProviderProfile");
    expect(start).toBeGreaterThan(-1);
    const block = text.slice(start, text.indexOf("\n}", start));
    // The heritage clause names what is inherited; the body what is resolved.
    // 0.2.3 omits the input-only per-image cap and resolves a count budget.
    const expected = forChannel({
      alpha: {
        fields: [
          "provider",
          "displayName",
          "apiKeyEnv?",
          "streamIdleTimeoutMs",
          "maxRequestImageBytes",
          "maxRequestImages",
          "imageOffloadCountQuantum",
          "requestImageBudgetCount",
          "requestImagePixelBudget",
          "maxImageBytes?",
          "retryPolicy",
          "piProvider?",
          "catalogError?",
          "modelErrors",
          "configuredMaxTokens",
        ],
        heritage:
          "extends Omit<PiAiProviderProfile, 'apiKeyEnv' | 'retryPolicy' | 'models' | 'displayName' | 'requestImageMaxBytes'>",
      },
      rc: {
        fields: [
          "provider",
          "displayName",
          "apiKeyEnv?",
          "streamIdleTimeoutMs",
          "maxRequestImageBytes",
          "maxRequestImages",
          "imageOffloadCountQuantum",
          "requestImagePixelBudget",
          "requestImageMaxBytes",
          "retryPolicy",
          "piProvider?",
          "catalogError?",
          "modelErrors",
          "configuredMaxTokens",
        ],
        heritage:
          "extends Omit<PiAiProviderProfile, 'apiKeyEnv' | 'retryPolicy' | 'models' | 'displayName'>",
      },
    } as const);
    expect(block).toContain(expected.heritage);
    const fields = [...block.matchAll(/^ {4}(\w+\??):/gmu)].map(
      (match) => match[1]
    );
    expect(fields).toEqual(expected.fields);
  });

  it("resolves a profile with these keys at runtime, models destructured out; F4 — a stored id pi cannot place is deferred to modelErrors and catalogError (config.ts:487)", async () => {
    tier = await mountTierA({ providers: s0Providers() });
    const profile = profileOf(tier, "opencode");
    expect(Object.keys(profile).toSorted()).toEqual(
      forChannel({
        alpha: [
          "apiKeyEnv",
          "catalogError",
          "compat",
          "configuredMaxTokens",
          "defaultContextWindow",
          "defaultInput",
          "defaultMaxTokens",
          "displayName",
          "headers",
          "imageOffloadCountQuantum",
          "maxRequestImageBytes",
          "maxRequestImages",
          "modelErrors",
          "modelOverrides",
          "piProvider",
          "provider",
          "requestImageBudgetCount",
          "requestImagePixelBudget",
          "retryPolicy",
          "streamIdleTimeoutMs",
          "thinkingBudgets",
        ].toSorted(),
        rc: [
          "apiKeyEnv",
          "catalogError",
          "compat",
          "configuredMaxTokens",
          "defaultContextWindow",
          "defaultInput",
          "defaultMaxTokens",
          "displayName",
          "headers",
          "imageOffloadCountQuantum",
          "maxRequestImageBytes",
          "maxRequestImages",
          "modelErrors",
          "modelOverrides",
          "piProvider",
          "provider",
          "requestImageMaxBytes",
          "requestImagePixelBudget",
          "retryPolicy",
          "streamIdleTimeoutMs",
          "thinkingBudgets",
        ].toSorted(),
      } as const)
    );
    expect(profile.modelErrors).toBeInstanceOf(Map);
    expect(profile.configuredMaxTokens).toBeInstanceOf(Map);
    // A stored gap id is a deferred diagnostic, not a refusal (config.ts:487).
    expect([...(profile.modelErrors as Map<string, string>).keys()]).toEqual([
      "gpt-5.3-codex-spark",
    ]);
    expect(profile.catalogError).toMatch(
      /model "gpt-5\.3-codex-spark" needs an api/u
    );
    // The Go gap ids are gaps on the floors only: pi 1.5 places both.
    expect([
      ...(
        profileOf(tier, "opencode-go").modelErrors as Map<string, string>
      ).keys(),
    ]).toEqual(PI_GAPS["opencode-go"]);
  });

  it("F4 — a stored id pi cannot place is not listed, and a turn on it is INVALID_CONFIG with no request (index.ts:171; adapter.ts:271-311)", async () => {
    // Plugin-less, so this half of F4 outlives the characterization rows that
    // also show it with the plugin mounted (P-R1 flips those). A key is stored
    // for each plane: with none, F18's empty listing would mask the check.
    const wire = recordingFetch();
    vi.stubGlobal("fetch", wire.fetch);
    const mounted = await mountTierA({
      credentials: fakeCredentials({
        refs: { OPENCODE_API_KEY: "zen-k", OPENCODE_GO_API_KEY: "go-k" },
      }),
      providers: s0Providers(),
    });
    tier = mounted;
    const listed = async (route: string): Promise<string[]> => {
      const models = await mounted.llm.listModels(route);
      return models.map((model) => model.id);
    };
    // Every declared id the installed pi places is listed, in declaration
    // order; none of its gap ids is.
    for (const plane of PLANES) {
      expect(await listed(plane), plane).toEqual(
        S0_PROFILE[plane].models
          .map((model) => model.id)
          .filter((id) => !PI_GAPS[plane].includes(id))
      );
    }
    expect(PI_GAPS.opencode).toEqual(["gpt-5.3-codex-spark"]);
    for (const [route, model] of PLANES.flatMap((plane) =>
      PI_GAPS[plane].map((id) => [plane, id] as const)
    )) {
      const drained = await drainStream(mounted.llm, route, model);
      expect(drained.finish, `${route}/${model}`).toEqual({
        code: "INVALID_CONFIG",
        kind: "error",
      });
    }
    expect(wire.requests).toEqual([]);
  });

  it(`F1/F2 — a model-less plane resolves pi ${PI}'s whole catalog, per protocol, on pi's own bases for this cell`, async () => {
    tier = await mountTierA({
      providers: { opencode: {}, "opencode-go": {} },
    });
    const zen = profileOf(tier, "opencode");
    expect(zen.catalogError).toBeUndefined();
    expect(byProtocol(zen.piProvider)).toEqual(forHost(WHOLE_CATALOG).zen);
    expect(byProtocol(profileOf(tier, "opencode-go").piProvider)).toEqual(
      forHost(WHOLE_CATALOG).go
    );
  });

  it("F5 — a route-level api and baseURL override every model, collapsing pi's four protocols onto one (llm-pi-ai/src/catalog.ts:917,922)", async () => {
    tier = await mountTierA({
      providers: {
        opencode: { api: "openai-responses" },
        "opencode-go": { baseURL: "https://gateway.test/go" },
      },
    });
    const zen = profileOf(tier, "opencode");
    expect(zen.catalogError).toBeUndefined();
    // Every one of F2's Zen models now speaks Responses; each keeps its own
    // base, which only the route's baseURL would override.
    const whole = forHost(WHOLE_CATALOG);
    expect(byProtocol(zen.piProvider)).toEqual(
      collapsed(whole.zen, "openai-responses")
    );
    // Go's models keep their protocols and all move to the route's base.
    expect(byProtocol(profileOf(tier, "opencode-go").piProvider)).toEqual(
      rebased(whole.go, "https://gateway.test/go")
    );
    // A known answer for the derivation: pi 1.3.0's 84 Zen models (the
    // floors'), on two bases.
    expect(collapsed(FLOOR_CATALOG.zen, "openai-responses")).toEqual({
      "openai-responses": {
        bases: [
          "https://opencode.ai/inference",
          "https://opencode.ai/inference/v1",
        ],
        count: 84,
      },
    });
  });
});

/**
 * The protocols a route-level `api` may name are the bridge's, not pi's —
 * P-R1's protocol order reads the route's `api` (D16). Every supported bridge
 * now serves `google-generative-ai` on a route (alpha's `0.2.3` bridge added
 * it; rc's `0.2.2` line already had it), so this is a baseline row, not a
 * host limitation.
 */
describe("host · the route-level api set is the bridge's (llm-pi-ai lib/index.js PROTOCOLS and profile api)", () => {
  it(`[BASELINE] ${HOST_VERSIONS.channel} ${HOST_VERSIONS.dsh} (${HOST_CELL} cell): its bridge serves a route-level api of google-generative-ai`, async () => {
    const providers = { opencode: { api: "google-generative-ai" } };
    expect(() => LlmPiAi.Config({ providers } as never)).not.toThrow();
    tier = await mountTierA({ providers });
    const zen = profileOf(tier, "opencode");
    expect(zen.catalogError).toBeUndefined();
    // F5 with Google: every Zen model now speaks Google, on its own base.
    expect(byProtocol(zen.piProvider)).toEqual(
      collapsed(forHost(WHOLE_CATALOG).zen, "google-generative-ai")
    );
  });
});

describe("host · pi-ai's credential key (llm-pi-ai/src/auth.ts:29-39; credentials/src/index.ts:69-78)", () => {
  it("addresses a route's record as llm-pi-ai/<route>, and refuses a key outside the grammar", () => {
    // 0.2.3 made recordKeyFor internal; the plugin owns the same address.
    expect(piAiRecordKeyFor("opencode")).toBe("llm-pi-ai/opencode");
    expect(piAiRecordKeyFor("opencode-go")).toBe("llm-pi-ai/opencode-go");
    expect(() => piAiRecordKeyFor("Not Valid")).toThrow(TypeError);
  });
});

describe("host · the loader's interpolate (vendor/loader/src/config/utils.ts:12-22; index.ts:19)", () => {
  it("replaces {__jsExpr} nodes at any depth and leaves the rest alone", () => {
    expect(
      interpolate(new Context(), {
        a: { __jsExpr: "1 + 1" },
        b: [{ __jsExpr: '"x"' }],
        c: "c",
      })
    ).toEqual({ a: 2, b: ["x"], c: "c" });
  });
});

describe(`host · pi ${PI}'s public exports (package.json exports ./providers/*, ./api/*, ./models)`, () => {
  it("opencodeProvider/opencodeGoProvider resolve keys through pi's ambient auth (providers/opencode.js:10-24; opencode-go.js:8-20)", async () => {
    const { opencodeProvider } =
      await import("@earendil-works/pi-ai/providers/opencode");
    const { opencodeGoProvider } =
      await import("@earendil-works/pi-ai/providers/opencode-go");
    for (const provider of [opencodeProvider(), opencodeGoProvider()]) {
      const auth = provider.auth as {
        apiKey?: {
          resolve: (input: {
            ctx: { env: (name: string) => Promise<string | undefined> };
            credential?: { key?: string };
            signal: AbortSignal;
          }) => Promise<
            { auth: { apiKey: string }; source: string } | undefined
          >;
        };
      };
      expect(typeof auth.apiKey?.resolve).toBe("function");
      const asked: string[] = [];
      const resolved = await auth.apiKey?.resolve({
        ctx: {
          env: async (name) => {
            asked.push(name);
            return name === "OPENCODE_API_KEY" ? "ambient" : undefined;
          },
        },
        signal: new AbortController().signal,
      });
      // Both planes read the one Zen variable: Go has no variable of its own.
      expect(asked).toEqual(["OPENCODE_API_KEY"]);
      expect(resolved).toMatchObject({
        auth: { apiKey: "ambient" },
        source: "OPENCODE_API_KEY",
      });
    }
  });

  /**
   * F10 on every cell: pi 1.3.0 added the Google API to its Go provider, and
   * both channels' floor is 1.3.0 now, so the pi 1.1.0 row (no Google API on
   * Go, the rc floor while the rc record was `0.2.1-rc.5`) has no supported
   * cell left and is gone. The gateway's Go plane serves Google models
   * whichever pi runs, and the plugin's plane adapter routes them itself, so
   * the row was never a `HOST_LIMITATION`.
   */
  it(`[BASELINE] F10 — pi ${PI}'s Go provider carries the Google API (pi 1.3.0 added it)`, async () => {
    const { opencodeGoProvider } =
      await import("@earendil-works/pi-ai/providers/opencode-go");
    const models = opencodeGoProvider().getModels() as readonly PiModel[];
    expect([...new Set(models.map((model) => model.api))].toSorted()).toEqual([
      "anthropic-messages",
      "google-generative-ai",
      "openai-completions",
      "openai-responses",
    ]);
  });

  it("exports createProvider and withOpenCodeSessionHeader (models.js:527; providers/opencode-headers.js:15)", async () => {
    const { createProvider } = await import("@earendil-works/pi-ai/models");
    expect(typeof createProvider).toBe("function");
    const { withOpenCodeSessionHeader } =
      await import("@earendil-works/pi-ai/providers/opencode-headers");
    const wrapped = withOpenCodeSessionHeader({
      stream: (_model: unknown, _context: unknown, options: unknown) => options,
      streamSimple: (_model: unknown, _context: unknown, options: unknown) =>
        options,
    } as never) as {
      streamSimple: (
        model: unknown,
        context: unknown,
        options: unknown
      ) => unknown;
    };
    expect(wrapped.streamSimple({}, {}, { sessionId: "ses_x" })).toEqual({
      headers: { "x-opencode-session": "ses_x" },
      sessionId: "ses_x",
    });
    // A caller-set header is kept, whatever its case.
    expect(
      wrapped.streamSimple(
        {},
        {},
        { headers: { "X-OpenCode-Session": "mine" }, sessionId: "ses_x" }
      )
    ).toEqual({
      headers: { "X-OpenCode-Session": "mine" },
      sessionId: "ses_x",
    });
  });
});

describe("host · parity of the plane profile with pi-ai's own resolution", () => {
  it("planeProfileFor resolves a catalog-known plane entry's scalar fields exactly as pi-ai resolves them", async () => {
    const entry = {
      apiKeyEnv: "OPENCODE_API_KEY",
      displayName: "Zen",
      headers: { "x-a": "1" },
      maxRequestImageBytes: 1024,
      models: [{ id: "deepseek-v4-pro", maxTokens: 9 }],
      reasoning: "high",
      retryPolicy: { maxRetries: 2, mode: "normal" },
      streamIdleTimeoutMs: 1000,
      thinkingBudgets: { high: 7 },
    };
    tier = await mountTierA({
      providers: { opencode: structuredClone(entry) },
    });
    const piAi = profileOf(tier, "opencode");
    const libraries = await hostModulesForTests().libraries();
    if (libraries === undefined) {
      throw new Error("no libraries");
    }
    const { profile } = planeProfileFor({
      buildProvider: buildPlaneProvider(libraries),
      catalog: OPENCODE_ZEN_CATALOG,
      endpoint: "auto",
      entry,
      familyApi: OPENCODE_FAMILY_API.zen,
      normalize: (raw) =>
        (
          LlmPiAi.Config({
            providers: { opencode: raw },
          } as never) as unknown as {
            providers: { get: () => Record<string, unknown> };
          }
        ).providers.get().opencode,
      piModels: libraries.builtinModels("opencode"),
      resolveRetryPolicy: libraries.resolveRetryPolicy,
      route: "opencode",
    });
    const scalar = (resolved: Record<string, unknown>) => {
      const {
        configuredMaxTokens,
        modelErrors,
        piProvider: _provider,
        ...rest
      } = resolved;
      return {
        ...rest,
        configuredMaxTokens: [...(configuredMaxTokens as Map<string, number>)],
        modelErrors: [...(modelErrors as Map<string, string>)],
      };
    };
    expect(scalar(profile)).toEqual(scalar(piAi));
  });
});
