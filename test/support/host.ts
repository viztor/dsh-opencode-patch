/**
 * The real host, in-process: the harness the routing work is judged against.
 *
 * Two tiers, both built from the host packages this repository installs: the
 * harness channel `host-versions.ts` selects (`rc` or `alpha`, each with its
 * `@deepseek-ai` cluster at the published host's tag), with pi UNPATCHED at
 * the newest version the bridge's range admits, or at the range's floor after
 * `scripts/use-channel.ts <channel> --floor`. Where the hosts differ, the rows
 * below carry one expectation per host cell ({@link HostCell}, {@link forHost}):
 *
 * - **Tier A** ({@link mountTierA}): a bare cordis `Context`, `LlmRuntime`, and
 *   `dsh-llm-pi-ai` mounted as a plugin with a `{ providers }` config, so its
 *   config is the schemastery instance and its fiber has `update()` and
 *   `restart()`. No loader, no profile, no files. It is the tier for the
 *   `internal/config` waterfall and pi-ai's credential paths: anything that
 *   needs a fiber and the registry, and nothing that reads a profile. Mirrors
 *   the harness's own `llm/llm-pi-ai/tests/egress.spec.ts:33-47`.
 * - **Tier B** ({@link bootTierB}): dsh-app-boot's `boot()` with a temporary
 *   HOME, a test bundle and a profile patch, exactly as the harness's
 *   `experimental/speech-to-text/tests/configuration.spec.ts:12-33` boots one
 *   (`initProfile`, `readProfilePatches`, `root.provide("profileContext")`).
 *   It is the tier for the config editor, `settings.describe`, the loader's
 *   volatile commit, and the characterization of the plugin as it ships:
 *   everything that reads the loader's entries or writes the profile YAML.
 *
 * **Tier B's rows carry PACKAGE names, not `cordis:` builtins.** The five host
 * rows (`llm`, `llm-pi-ai`, `config-editor`, `settings`, and this plugin) are
 * named `@deepseek-ai/dsh-llm` … `dsh-opencode-patch`, and a stub module loader
 * on `root.loader.internal` resolves those names to the statically imported
 * namespaces — the harness's own pattern for a composition test
 * (`llm/llm-pi-ai/tests/loader-composition.spec.ts:62-79`). A builtin row is
 * named `cordis:<key>` (the loader's `vendor/loader/src/config/tree.ts:112-115`),
 * and the plugin's default host-module source finds pi-ai's entry by
 * `options.name === "@deepseek-ai/dsh-llm-pi-ai"` (`piAiEntry` in
 * `src/host/host-modules.ts`), so a builtin-named row would silently leave the
 * route claim without pi-ai's module and hand the planes back from everything
 * this harness characterizes.
 *
 * **Tier B fixes the apply order.** The loader starts rows in parallel, and the
 * stub loader resolves every import at once, so which of pi-ai and the plugin
 * applies first would otherwise be an accident of row order. It matters: the
 * route claim restarts pi-ai once when pi-ai applied first, and not at all
 * when the plugin did.
 * The default is `plugin-first`, the order measured on the published binary
 * ({@link ApplyOrder}); `pi-ai-first` is the other one. The held row is
 * released when the first row's `apply` returns OR its fiber settles in any
 * state, so a first row whose config fails to resolve leaves the boot to
 * finish with that fiber FAILED instead of hanging it.
 *
 * **Nothing here reads the process environment.** Both tiers provide a fake
 * `credentials` service ({@link fakeCredentials}) and a launch-environment
 * snapshot ({@link fakeLaunchEnvironment}) on the root, which is where pi-ai
 * looks first (`launchEnvironmentOf` reads `ctx.get("launchEnvironment")`
 * before it falls back to `process.env`). The plugin itself still reads
 * `process.env.OPENCODE_API_KEY`/`OPENCODE_GO_API_KEY` in its fill and its
 * quota discovery (both in `src/credentials.ts`), so tier B blanks either one
 * that is set for the life of the boot and restores it on dispose: the suite
 * measures the keyless deployment whatever the shell holds. Under the unit
 * and mock configs `test/support/offline.ts` has already unset both, so this
 * is the second line, for a runner without that setup file.
 *
 * **Offline.** {@link recordingFetch} answers every `opencode.ai` request with a
 * 401 and refuses every other host. Install it with `vi.stubGlobal("fetch", …)`
 * BEFORE mounting the plugin — its fetch patch captures `globalThis.fetch` at
 * effect time (`installFetchPatch` in `src/lifecycle.ts`) — and restore it with
 * `vi.unstubAllGlobals()` AFTER disposal, or the patch's own restore check
 * leaves the stub in place.
 *
 * Every builder returns a `dispose` that the caller runs in a `finally` or an
 * `afterEach`.
 *
 * @module test/support/host
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, type Fiber } from "@deepseek-ai/cordis";
import {
  type Entry,
  interpolate,
  type ModuleLoaderV2,
} from "@deepseek-ai/cordis-plugin-loader";
import {
  boot,
  initProfile,
  type ProfileContext,
  readProfilePatches,
} from "@deepseek-ai/dsh-app-boot";
import { ConfigEditor } from "@deepseek-ai/dsh-config-editor";
import { LlmError, LlmRuntime, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import * as LlmPiAi from "@deepseek-ai/dsh-llm-pi-ai";
import Settings from "@deepseek-ai/dsh-settings";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";

import { urlOf } from "../test-helpers.ts";
import {
  configCall,
  type ConfigShape,
  rawConfigOf,
  sameFiber,
} from "./config-shape.ts";
import { FIBER_STATE } from "./cordis-wait.ts";
import { type Channel, CHANNELS, HOST_VERSIONS } from "./host-versions.ts";
import {
  apply,
  Config,
  type HostLibraries,
  type HostModuleSource,
  inject,
  name,
  type PiAiModule,
  replaceHostModuleSource,
} from "./src.ts";

export { FIBER_STATE, logLines, until } from "./cordis-wait.ts";

/** The package name the plugin looks pi-ai up by (`PI_AI_PACKAGE` in `src/host/host-modules.ts`). */
export const PI_AI_PACKAGE = "@deepseek-ai/dsh-llm-pi-ai";

/** The `llm` service as the tests read it, private registry included. */
export type HostLlm = Context["llm"];

/** The route ids an `llm` service lists, sorted. */
export const routeIds = (llm: HostLlm): string[] =>
  llm
    .listProviders()
    .map((provider) => provider.id)
    .toSorted();

/** One registry row, as `LlmRuntime`'s private `adapters` map holds it. */
export interface RegistryRow {
  readonly adapter: {
    readonly constructor: { readonly name: string };
    readonly [key: string]: unknown;
  };
  readonly provider: { readonly id: string; readonly name: string };
  readonly retryPolicy: unknown;
}

/**
 * The registry map. Private in the type, readable at runtime, and the only way
 * to see a route `listProviders()` hides.
 */
export const adaptersOf = (llm: HostLlm): Map<string, RegistryRow> =>
  (llm as unknown as { adapters: Map<string, RegistryRow> }).adapters;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** One call the fake credentials service answered, values never included. */
export type CredentialCall = readonly [method: string, key: string];

/** What {@link fakeCredentials} is seeded with. */
export interface CredentialSeed {
  /**
   * A log shared with {@link fakeLaunchEnvironment}: each call appends
   * `<method>:<key>` here too, so a test can order a credentials call against
   * an environment read on one clock.
   */
  readonly sharedLog?: string[];
  /** Reference values by name, e.g. `{ OPENCODE_API_KEY: "k" }`. */
  readonly refs?: Readonly<Record<string, string>>;
  /** Records by joined key, e.g. `{ "llm-pi-ai/opencode": { kind: "api-key", key: "k" } }`. */
  readonly records?: Readonly<Record<string, unknown>>;
}

/** The fake, with the log a test reads. */
export interface FakeCredentials {
  readonly calls: CredentialCall[];
  readonly service: Record<string, (...args: never[]) => unknown>;
}

/**
 * A `credentials` service over two in-memory maps: references (the
 * `OPENCODE_API_KEY` form) and records (the `llm-pi-ai/opencode` form). It
 * implements the surface pi-ai and the settings forms read, and logs every
 * method with its key, so a test can assert which key the host asked for.
 *
 * @param seed - the references and records it starts with.
 * @returns the service and its call log.
 */
export const fakeCredentials = (seed: CredentialSeed = {}): FakeCredentials => {
  const refs = new Map(Object.entries(seed.refs ?? {}));
  const records = new Map(Object.entries(seed.records ?? {}));
  const calls: CredentialCall[] = [];
  const log = (method: string, key: string): void => {
    calls.push([method, key]);
    seed.sharedLog?.push(`${method}:${key}`);
  };
  const service = {
    resolve: async (ref: string) => {
      log("resolve", ref);
      const value = refs.get(ref);
      return value === undefined || value.length === 0
        ? undefined
        : { source: "fake", value };
    },
    describe: async (ref: string) => {
      log("describe", ref);
      const configured = (refs.get(ref) ?? "").length > 0;
      return configured
        ? { configured, source: "fake", writable: true }
        : { configured, writable: true };
    },
    set: async (ref: string, value: string) => {
      log("set", ref);
      refs.set(ref, value);
    },
    unset: async (ref: string) => {
      log("unset", ref);
      refs.delete(ref);
    },
    readRecord: async (key: string) => {
      log("readRecord", key);
      return records.get(key);
    },
    describeRecord: async (key: string) => {
      log("describeRecord", key);
      const record = records.get(key) as { kind?: string } | undefined;
      return record === undefined
        ? { configured: false, writable: true }
        : { configured: true, kind: record.kind, writable: true };
    },
    listRecords: async () => {
      log("listRecords", "*");
      return [...records.entries()].map(([key, record]) => ({
        key,
        kind: (record as { kind?: string }).kind,
      }));
    },
    modifyRecord: async (
      key: string,
      mutate: (current: unknown) => Promise<unknown>
    ) => {
      log("modifyRecord", key);
      const next = await mutate(records.get(key));
      if (next !== undefined) {
        records.set(key, next);
      }
      return records.get(key);
    },
    deleteRecord: async (key: string) => {
      log("deleteRecord", key);
      records.delete(key);
    },
  };
  return {
    calls,
    service: service as unknown as FakeCredentials["service"],
  };
};

/** The fake launch environment, with the names it was asked for. */
export interface FakeLaunchEnvironment {
  readonly reads: string[];
  readonly snapshot: {
    readonly get: (
      name: string
    ) => { value: string; source: "process" } | undefined;
    readonly getFrom: (
      name: string,
      sources: readonly string[]
    ) => { value: string; source: "process" } | undefined;
  };
}

/**
 * A launch-environment snapshot over a plain record, in the shape
 * `launchEnvironmentOf` hands back (`get`, `getFrom`). It stands in for the
 * launcher's snapshot so the host never falls back to `process.env`.
 *
 * @param values - the variables the "process" layer holds.
 * @param sharedLog - a log shared with {@link fakeCredentials}; each read
 *   appends `env:<name>`.
 * @returns the snapshot and the log of names read.
 */
export const fakeLaunchEnvironment = (
  values: Readonly<Record<string, string>> = {},
  sharedLog?: string[]
): FakeLaunchEnvironment => {
  const reads: string[] = [];
  const lookup = (key: string) => {
    reads.push(key);
    sharedLog?.push(`env:${key}`);
    const value = values[key];
    return value === undefined
      ? undefined
      : { source: "process" as const, value };
  };
  return {
    reads,
    snapshot: {
      get: lookup,
      getFrom: (key, sources) =>
        sources.includes("process") ? lookup(key) : undefined,
    },
  };
};

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

/** One request the recording fetch saw. Credential header VALUES are never kept. */
export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly model: string | undefined;
  /** Lower-cased names; a credential header's value is replaced by its length. */
  readonly headers: Readonly<Record<string, string | number>>;
  /** A Google body's `generationConfig.thinkingConfig`, when it carries one. */
  readonly thinkingConfig?: unknown;
}

/** The hosts the recording fetch answers; everything else is refused. */
const GATEWAY_HOSTS = new Set(["opencode.ai", "models.opencode.ai"]);

/** Headers whose value is a secret: recorded by length only. */
const SECRET_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
]);

/** The 401 every gateway request gets unless the caller supplies a responder. */
export const offlineAuthResponse = (): Response =>
  Response.json(
    { error: { message: "probe: offline", type: "AuthError" } },
    { status: 401 }
  );

/** A fetch replacement and what it recorded. */
export interface RecordingFetch {
  readonly fetch: typeof fetch;
  readonly requests: RecordedRequest[];
}

const recordHeaders = (
  input: RequestInfo | URL,
  init: RequestInit | undefined
): Record<string, string | number> => {
  const merged = new Headers(input instanceof Request ? input.headers : {});
  for (const [key, value] of new Headers(init?.headers ?? {})) {
    merged.set(key, value);
  }
  const out: Record<string, string | number> = {};
  for (const [key, value] of merged) {
    out[key] = SECRET_HEADERS.has(key) ? value.length : value;
  }
  return out;
};

const bodyTextOf = async (
  input: RequestInfo | URL,
  init: RequestInit | undefined
): Promise<string | undefined> => {
  if (typeof init?.body === "string") {
    return init.body;
  }
  if (init?.body instanceof Uint8Array) {
    return new TextDecoder().decode(init.body);
  }
  if (input instanceof Request) {
    try {
      return await input.clone().text();
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * A fetch that records every gateway request and answers it offline.
 *
 * @param options.respond - the answer for a gateway request (default: a 401).
 * @returns the fetch and its log.
 */
export const recordingFetch = (
  options: {
    readonly respond?: (request: RecordedRequest) => Response;
  } = {}
): RecordingFetch => {
  const requests: RecordedRequest[] = [];
  const respond = options.respond ?? offlineAuthResponse;
  const replacement = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = urlOf(input);
    let host = "";
    try {
      ({ hostname: host } = new URL(url));
    } catch {
      host = "";
    }
    if (!GATEWAY_HOSTS.has(host)) {
      throw new TypeError(
        `host harness: refused a request to ${host || "a non-URL input"}`
      );
    }
    const text = await bodyTextOf(input, init);
    let model: string | undefined;
    let thinkingConfig: unknown;
    try {
      const parsed = JSON.parse(text ?? "") as {
        model?: unknown;
        generationConfig?: { thinkingConfig?: unknown };
      } | null;
      const candidate = parsed?.model;
      model = typeof candidate === "string" ? candidate : undefined;
      thinkingConfig = parsed?.generationConfig?.thinkingConfig;
    } catch {
      model = undefined;
    }
    const request: RecordedRequest = {
      headers: recordHeaders(input, init),
      method: (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase(),
      model,
      url,
      ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
    };
    requests.push(request);
    return respond(request);
  };
  return { fetch: replacement as typeof fetch, requests };
};

// ---------------------------------------------------------------------------
// The S0 fixture
// ---------------------------------------------------------------------------

/**
 * The profile run S0 measured: on each plane one known model per protocol plus
 * the models the floors' pi 1.3.0 lacks (pi 1.5 and 1.6 describe the Go ones,
 * see {@link PI_GAPS}), and a sibling pi-ai route that is not a plane.
 * `deepseek`'s base is loopback port 9 (discard), so nothing reaches it.
 */
export const S0_PROFILE = {
  deepseek: {
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseURL: "http://127.0.0.1:9/v1",
  },
  opencode: {
    apiKeyEnv: "OPENCODE_API_KEY",
    models: [
      { id: "deepseek-v4-pro" },
      { id: "gpt-5.4" },
      { id: "claude-haiku-5-5" },
      { id: "gemini-3.8-flash" },
      { contextWindow: 400_000, id: "gpt-5.3-codex-spark", name: "My Spark" },
    ],
  },
  "opencode-go": {
    apiKeyEnv: "OPENCODE_GO_API_KEY",
    models: [
      { id: "deepseek-v4-pro" },
      { id: "muse-spark-1.2-contributor" },
      { id: "minimax-m3" },
      { id: "gemini-4-argon" },
      { id: "minimax-m3.1-flash" },
    ],
  },
} as const;

/**
 * A DECLARED id that no supported pi nor the plugin's catalog describes (G1's
 * second class, beside the gap ids the plugin's catalog still describes).
 */
export const UNKNOWN_ID = "not-in-any-catalog";

/**
 * The characterization profile: {@link S0_PROFILE} with {@link UNKNOWN_ID}
 * declared LAST on each plane, so the strict check still names each plane's
 * stored gap id first. The contract tests keep plain S0, whose rows the
 * declared unknown id would only blur.
 */
export const CHARACTERIZED_PROFILE = {
  ...S0_PROFILE,
  opencode: {
    ...S0_PROFILE.opencode,
    models: [...S0_PROFILE.opencode.models, { id: UNKNOWN_ID }],
  },
  "opencode-go": {
    ...S0_PROFILE["opencode-go"],
    models: [...S0_PROFILE["opencode-go"].models, { id: UNKNOWN_ID }],
  },
} as const;

/** The plane routes pi-ai serves today. */
export const PLANES = ["opencode", "opencode-go"] as const;
export type Plane = (typeof PLANES)[number];

/** A fresh, mutable copy of {@link S0_PROFILE}. */
export const s0Providers = (): Record<string, Record<string, unknown>> =>
  structuredClone(S0_PROFILE) as unknown as Record<
    string,
    Record<string, unknown>
  >;

/** A fresh, mutable copy of {@link CHARACTERIZED_PROFILE}. */
export const characterizedProviders = (): Record<
  string,
  Record<string, unknown>
> =>
  structuredClone(CHARACTERIZED_PROFILE) as unknown as Record<
    string,
    Record<string, unknown>
  >;

/** The characterized model ids per plane, in declaration order. */
export const CHARACTERIZED_MODELS: Readonly<Record<Plane, readonly string[]>> =
  {
    opencode: CHARACTERIZED_PROFILE.opencode.models.map((model) => model.id),
    "opencode-go": CHARACTERIZED_PROFILE["opencode-go"].models.map(
      (model) => model.id
    ),
  };

/**
 * How a characterization row is tagged, so a later phase flips named rows.
 * This is the one definition; CONTRIBUTING, the plan and the test files point
 * here:
 *
 * - `KNOWN_DEFECT` is wrong today, and a phase fixes it;
 * - `INTENDED_CHANGE` is right today, and a phase changes it on purpose;
 * - `BASELINE` must survive every phase;
 * - `HOST_LIMITATION` is something one channel's host, as one install runs
 *   it, lacks or breaks, its pi or its own code, that no phase of this plugin
 *   fixes (D26: a host gap is the host's job). The install is a host cell
 *   (`HostCell`) for an in-process row, or an `e2e-host` cell (`npm` or
 *   `floor`) for the binary e2e; the title names the channel, the host and
 *   that install, and it is reported upstream.
 */
export type RowTag =
  | "BASELINE"
  | "HOST_LIMITATION"
  | "INTENDED_CHANGE"
  | "KNOWN_DEFECT";

// ---------------------------------------------------------------------------
// The host cells
// ---------------------------------------------------------------------------

/**
 * The installs a row is measured on (D14''). `newest` is either channel's
 * default install: pi UNPATCHED at the newest version the bridge's range
 * admits, what an npm user of the channel runs. Both channels resolve the same
 * pi today, so they share the column; a fixture case fails the day the two
 * records' `pi` differ, and the column is split then rather than silently
 * shared. `rc-floor` and `alpha-floor` are each channel's range floor, the pi
 * the harness's own workspace pins and the desktop app ships (patched there,
 * not here: the patch touches nothing the plugin reads).
 */
export type HostCell = "alpha-floor" | "newest" | "rc-floor";

/**
 * Every {@link HostCell}, built from a `Record` keyed by the union so a cell
 * added to the type and missing here fails to compile.
 */
export const HOST_CELLS = Object.keys({
  "alpha-floor": true,
  newest: true,
  "rc-floor": true,
} satisfies Record<HostCell, true>) as readonly HostCell[];

/**
 * The cell an install is, from its record's channel and floor flag.
 *
 * @param host - the selected host (`HOST_VERSIONS`, or a probe's record).
 * @returns the cell.
 */
export const hostCellOf = (host: {
  readonly channel: Channel;
  readonly floor: boolean;
}): HostCell => (host.floor ? `${host.channel}-floor` : "newest");

/** The cell the install under test is: `HOST_VERSIONS`, which `DSH_CHANNEL`/`DSH_PI` select. */
export const HOST_CELL: HostCell = hostCellOf(HOST_VERSIONS);

/** The pi each cell runs, read from the channel records rather than restated. */
export const PI_OF_CELL: Readonly<Record<HostCell, string>> = {
  "alpha-floor": CHANNELS.alpha.piFloor,
  newest: CHANNELS.alpha.pi,
  "rc-floor": CHANNELS.rc.piFloor,
};

/**
 * One expectation per host cell, picked for the install under test. Keyed by
 * the cell's ROLE, never by a pi version, so a bump that moves `newest` keeps
 * its rows and fails only where the new pi behaves differently.
 *
 * @param values - the expectation for each cell.
 * @param cell - the cell to read, the install under test's by default.
 * @returns that cell's expectation.
 */
export const forHost = <T>(
  values: Readonly<Record<HostCell, T>>,
  cell: HostCell = HOST_CELL
): T => values[cell];

/**
 * One expectation per channel, for what the `@deepseek-ai` cluster decides
 * rather than pi: the protocols a route-level `api` may name (rc's bridge
 * serves `google-generative-ai`, alpha's refuses it), and pi-ai's own
 * defaults ({@link PI_AI_DEFAULTS}), which both bridges agree on today.
 *
 * @param values - the expectation for each channel.
 * @returns the selected channel's.
 */
export const forChannel = <T>(values: Readonly<Record<Channel, T>>): T =>
  values[HOST_VERSIONS.channel];

/** Which declared S0 ids each plane's pi cannot place, per cell. */
type PlaneIds = Readonly<Record<Plane, readonly string[]>>;

/**
 * The declared S0 ids each cell's pi cannot place (its catalog does not
 * describe them, while the plugin's catalog still does), in declaration
 * order. pi 1.5, 1.6 and 1.8 describe the two Go ones; no supported pi
 * describes Zen's. alpha's floor pi is its newest (1.8.0), so that cell
 * takes the `newest` expectation; rc's floor still runs pi 1.3.0.
 */
export const PI_GAPS_BY_CELL: Readonly<Record<HostCell, PlaneIds>> = {
  "alpha-floor": { opencode: ["gpt-5.3-codex-spark"], "opencode-go": [] },
  newest: { opencode: ["gpt-5.3-codex-spark"], "opencode-go": [] },
  "rc-floor": {
    opencode: ["gpt-5.3-codex-spark"],
    "opencode-go": ["gemini-4-argon", "minimax-m3.1-flash"],
  },
};

/** {@link PI_GAPS_BY_CELL} for the install under test. */
export const PI_GAPS: PlaneIds = forHost(PI_GAPS_BY_CELL);

/**
 * The three facets a row records, each tagged on its own: one model can be
 * right on the wire and wrong in validation (Zen gpt-5.3-codex-spark is).
 * `info` is `context` + `efforts`, `callConfig` the verdict, `wire` is
 * `sent` + `finish`.
 */
export type RowFacet = "callConfig" | "info" | "wire";

/** What TODAY's plugin does with one characterized model on one host cell, as measured. */
export interface TodayRow {
  readonly tags: Readonly<Record<RowFacet, RowTag>>;
  /**
   * `resolveModelInfo`: its context window and effort ids in order, or the
   * error code it rejects with.
   */
  readonly info:
    | { readonly context: number; readonly efforts: readonly string[] }
    | { readonly error: string };
  /** `resolveCallConfig`: `"ok"`, or the error code it rejects with. */
  readonly callConfig: "ok" | "INVALID_CONFIG";
  /** The gateway URLs one turn sent, in order (the catalog read excluded). */
  readonly sent: readonly string[];
  /** The code on the turn's final `finish` chunk. */
  readonly finish: string;
}

const ZEN = "https://opencode.ai";

/** Shorthand for a row's facet tags. */
const tags = (
  info: RowTag,
  callConfig: RowTag,
  wire: RowTag
): Readonly<Record<RowFacet, RowTag>> => ({ callConfig, info, wire });

const B = "BASELINE";

/**
 * pi-ai's own defaults for a model no source describes, per channel: the
 * `@deepseek-ai` cluster decides them, not pi (`DEFAULT_CONTEXT_WINDOW` and
 * `DEFAULT_MAX_TOKENS` in `llm-pi-ai/src/config.ts`, applied by its `Config`
 * schema). Both channels' bridges resolve the same pair today (the `0.2.1` rc
 * builds kept the older 262_144 / 32_768). The plugin restates neither (D17): it hands the entry to pi-ai's `Config` and
 * reads back what pi-ai filled in, so these are pi-ai's facts, pinned against
 * the installed pi-ai in `test/host-shapes.test.ts`.
 */
export const PI_AI_DEFAULTS: Readonly<
  Record<
    Channel,
    { readonly contextWindow: number; readonly maxTokens: number }
  >
> = {
  alpha: { contextWindow: 1_000_000, maxTokens: 128_000 },
  rc: { contextWindow: 1_000_000, maxTokens: 128_000 },
};

/**
 * How a Google-protocol turn that the gateway answers 401 finishes, by
 * channel: the BRIDGE decides it, not pi. `dsh-llm-pi-ai@0.2.3-alpha.4` maps
 * that 401 to the host's `AUTH`; rc's `0.2.2-rc.5` bridge still maps it to
 * pi's own `PI_AI_ERROR` (measured on both channels' newest cells, same pi
 * 1.8.0). Pinned by the F10 case in `test/host-characterization.test.ts`.
 */
const googleUnauthorizedFinish = (channel: Channel): string =>
  channel === "alpha" ? "AUTH" : "PI_AI_ERROR";

/**
 * What the plugin does with each characterized model, measured in tier B
 * with {@link CHARACTERIZED_PROFILE} and a key stored for each plane on every
 * host cell ({@link HostCell}), and shared with the binary e2e so the two
 * cannot drift. Each facet carries its own tag, and the characterization
 * generates one test per row and facet titled with it. P-T1b recorded these
 * against the hidden-route workaround; P-R1 (the plugin owns the plane
 * routes) flipped the fourteen `KNOWN_DEFECT`/`INTENDED_CHANGE` facets its PR
 * body names to `BASELINE`, so every facet here is one no later phase may
 * move — except that the `fix:` that flips `AUTO_ENDPOINT_FAMILY` on P-R2's
 * measured evidence (`docs/redirect-planes.md` §13) may move the
 * endpoint-family part of a wire facet, re-tagging each one it moves and
 * naming it in its PR body. The plugin builds every model itself,
 * so one table serves every cell; a cell's table differs only where the
 * channel's `@deepseek-ai` cluster decides ({@link S0_TODAY_BY_CELL}).
 *
 * `context` and `efforts` follow D17 and D1: the user's row first (Zen
 * gpt-5.3-codex-spark's 400000), then the bundled catalog
 * (`src/catalog-data.ts`), which the nightly refresh rewrites. A fixture-sanity
 * case in `test/host-characterization.test.ts` derives each row's context and
 * effort ids the same way, so a refresh that moves a fixture model fails there
 * by name — update the row here. The binary e2e reads the same table, and its
 * job runs on a PR only when this file is in its path scope
 * (`.github/workflows/ci.yml`, `e2e-host`), which it is.
 */
const s0PluginFor = (channel: Channel) =>
  ({
    /**
     * `listModels` before any turn, with the keys stored: every declared id
     * (D21). The keyless boot is `test/host-planes-credentials.test.ts`'s declared-listing
     * case.
     */
    listingBeforeTurn: CHARACTERIZED_MODELS,
    /** `listModels` once a turn ran: the same declared ids. */
    listingAfterTurn: CHARACTERIZED_MODELS,
    rows: {
      "opencode/deepseek-v4-pro": {
        callConfig: "ok",
        info: { context: 1_000_000, efforts: ["high", "max"] },
        finish: "AUTH",
        sent: [`${ZEN}/inference/openai/v1/chat/completions`],
        tags: tags(B, B, B),
      },
      "opencode/gpt-5.4": {
        callConfig: "ok",
        info: {
          context: 1_050_000,
          efforts: ["low", "medium", "high", "xhigh"],
        },
        finish: "AUTH",
        sent: [`${ZEN}/inference/openai/v1/responses`],
        tags: tags(B, B, B),
      },
      "opencode/claude-haiku-5-5": {
        callConfig: "ok",
        info: {
          context: 1_000_000,
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        finish: "AUTH",
        sent: [`${ZEN}/inference/anthropic/v1/messages?beta=true`],
        tags: tags(B, B, B),
      },
      "opencode/gemini-3.8-flash": {
        callConfig: "ok",
        info: {
          context: 1_048_576,
          efforts: ["low", "medium", "high"],
        },
        finish: googleUnauthorizedFinish(channel),
        sent: [
          `${ZEN}/inference/google/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`,
        ],
        tags: tags(B, B, B),
      },
      // The user's row (name "My Spark", contextWindow 400000) wins (D17).
      "opencode/gpt-5.3-codex-spark": {
        callConfig: "ok",
        info: { context: 400_000, efforts: ["low", "medium", "high", "xhigh"] },
        finish: "AUTH",
        sent: [`${ZEN}/inference/openai/v1/responses`],
        tags: tags(B, B, B),
      },
      // Neither catalog describes it: served as completions on pi-ai's own
      // defaults, which the channel's cluster decides (D15, D16, D17).
      "opencode/not-in-any-catalog": {
        callConfig: "ok",
        finish: "AUTH",
        info: { context: PI_AI_DEFAULTS[channel].contextWindow, efforts: [] },
        sent: [`${ZEN}/inference/openai/v1/chat/completions`],
        tags: tags(B, B, B),
      },
      "opencode-go/deepseek-v4-pro": {
        callConfig: "ok",
        info: { context: 1_000_000, efforts: ["high", "max"] },
        finish: "AUTH",
        sent: [`${ZEN}/inference/go/openai/v1/chat/completions`],
        tags: tags(B, B, B),
      },
      "opencode-go/muse-spark-1.2-contributor": {
        callConfig: "ok",
        info: {
          context: 1_048_576,
          efforts: ["minimal", "low", "medium", "high", "xhigh"],
        },
        finish: "AUTH",
        sent: [`${ZEN}/inference/go/openai/v1/responses`],
        tags: tags(B, B, B),
      },
      // A toggle-only model on Messages: Off / On (D1).
      "opencode-go/minimax-m3": {
        callConfig: "ok",
        info: { context: 1_000_000, efforts: ["off", "high"] },
        finish: "AUTH",
        sent: [`${ZEN}/inference/go/anthropic/v1/messages?beta=true`],
        tags: tags(B, B, B),
      },
      "opencode-go/gemini-4-argon": {
        callConfig: "ok",
        info: { context: 1_048_576, efforts: ["low", "medium", "high"] },
        finish: googleUnauthorizedFinish(channel),
        sent: [
          `${ZEN}/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse`,
        ],
        tags: tags(B, B, B),
      },
      "opencode-go/minimax-m3.1-flash": {
        callConfig: "ok",
        info: {
          context: 1_000_000,
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        finish: "AUTH",
        sent: [`${ZEN}/inference/go/openai/v1/chat/completions`],
        tags: tags(B, B, B),
      },
      "opencode-go/not-in-any-catalog": {
        callConfig: "ok",
        finish: "AUTH",
        info: { context: PI_AI_DEFAULTS[channel].contextWindow, efforts: [] },
        sent: [`${ZEN}/inference/go/openai/v1/chat/completions`],
        tags: tags(B, B, B),
      },
    } satisfies Record<string, TodayRow>,
    /**
     * What appending a new id to `opencode` answers on pi-ai ALONE (the plugin
     * disposed) while the plane stores a gap id: pi-ai's strict check names the
     * STORED gap id, whatever is being saved. With the plugin, any id saves (D15).
     */
    saveBlockedByStoredGap:
      /provider "opencode" model "gpt-5\.3-codex-spark" needs an api/u,
  }) as const;

/** A characterized row's key, `<route>/<model>`. */
export type S0RowKey = keyof ReturnType<typeof s0PluginFor>["rows"];

/** One cell's characterization table. */
export interface S0Table {
  readonly listingBeforeTurn: PlaneIds;
  readonly listingAfterTurn: PlaneIds;
  readonly rows: Readonly<Record<S0RowKey, TodayRow>>;
  readonly saveBlockedByStoredGap: RegExp;
}

/**
 * Every cell's table, for a case that checks them all. Since P-R1 the plugin
 * places, describes and routes every declared id itself, from its own catalog
 * and endpoint table, so only two facets follow the `@deepseek-ai` cluster: a
 * Google turn's 401 finish ({@link googleUnauthorizedFinish}, moved in the
 * alpha line's bridge) and pi-ai's defaults for the catalog-unknown id
 * ({@link PI_AI_DEFAULTS}). `newest` is either channel's default install, so
 * it is the selected channel's table; a fixture case in
 * `test/host-characterization.test.ts` holds the cells to one key set.
 */
export const S0_TODAY_BY_CELL: Readonly<Record<HostCell, S0Table>> = {
  "alpha-floor": s0PluginFor("alpha"),
  newest: s0PluginFor(HOST_VERSIONS.channel),
  "rc-floor": s0PluginFor("rc"),
};

/** The install under test's table ({@link HOST_CELL}). */
export const S0_TODAY: S0Table = forHost(S0_TODAY_BY_CELL);

/** The id the save rows try to add: unknown to every catalog, and not declared. */
export const SAVE_CANDIDATE = "not-a-real-model";

/**
 * The ids on `opencode` that no supported pi can place: the stored gap id and the
 * declared unknown id. The save sequence (in-process, and the probe's
 * `PROBE_SAVE_DROP`) removes them before saving {@link SAVE_CANDIDATE}.
 */
export const ZEN_UNDESCRIBED = ["gpt-5.3-codex-spark", UNKNOWN_ID] as const;

/**
 * The rows for an apply order on a host cell. With the plugin owning the
 * planes, the apply order no longer moves any facet, so both orders answer the
 * cell's `rows`. The in-process characterization calls it once per order it
 * boots; the binary e2e reads the cell's `rows` directly. An order this
 * function does not know is refused rather than read as one it does.
 *
 * @param order - the apply order.
 * @param cell - the host cell, the install under test's by default.
 * @returns the rows, keyed `<route>/<model>`.
 */
export const todayRowsFor = (
  order: ApplyOrder,
  cell: HostCell = HOST_CELL
): Readonly<Record<S0RowKey, TodayRow>> => {
  // Exhaustive on purpose: a probe JSON with a missing or renamed field reads
  // `undefined` here.
  if (order !== "plugin-first" && order !== "pi-ai-first") {
    throw new Error(`todayRowsFor: unknown apply order ${String(order)}`);
  }
  return S0_TODAY_BY_CELL[cell].rows;
};

/**
 * Every {@link ApplyOrder}, for iterating {@link todayRowsFor}'s tables. Built
 * from a `Record` keyed by the union, so a member added to `ApplyOrder` and
 * missing here fails to compile rather than going unchecked.
 */
export const APPLY_ORDERS = Object.keys({
  "pi-ai-first": true,
  "plugin-first": true,
} satisfies Record<ApplyOrder, true>) as readonly ApplyOrder[];

const PI_DATA = new URL(
  "../../node_modules/@earendil-works/pi-ai/dist/providers/data/",
  import.meta.url
);

const piData = (plane: Plane): Record<string, Record<string, unknown>> =>
  JSON.parse(
    readFileSync(
      new URL(
        plane === "opencode" ? "opencode.json" : "opencode-go.json",
        PI_DATA
      ),
      "utf8"
    )
  ) as Record<string, Record<string, unknown>>;

/**
 * The protocol the installed pi's catalog files a model under on a plane, or
 * `undefined` when pi does not know it. The data is keyed by protocol, then
 * `chat:<id>`, so a fixture can check which of its ids are gaps on the
 * installed pi ({@link PI_GAPS}).
 *
 * @param plane - the plane route.
 * @param id - the model id.
 * @returns the protocol, or `undefined` for a gap.
 */
export const piKnows = (plane: Plane, id: string): string | undefined =>
  Object.entries(piData(plane)).find(([, models]) =>
    Object.hasOwn(models, `chat:${id}`)
  )?.[0];

// ---------------------------------------------------------------------------
// Waterfall helpers
// ---------------------------------------------------------------------------

/**
 * A fresh deep copy of a raw pi-ai config without the two plane entries. Pure:
 * it never touches its input, so it is safe on a frozen one.
 *
 * @param raw - the raw config, `{ providers }`.
 * @returns the copy.
 */
export const withoutPlanes = <T>(raw: T): T => {
  const copy = structuredClone(raw) as { providers?: Record<string, unknown> };
  if (copy.providers !== undefined && copy.providers !== null) {
    delete copy.providers.opencode;
    delete copy.providers["opencode-go"];
  }
  return copy as T;
};

/** Deep-freeze a value and everything under it. */
export const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
};

/** Whether a fiber is pi-ai's, by its runtime's name. */
const isPiAiFiber = (fiber: Fiber): boolean =>
  fiber.runtime?.name === "llm-pi-ai";

/**
 * The strip a route claim performs, as one listener that reads either call
 * shape (`configCall`): for pi-ai's fiber the inner chain runs once and the
 * run answers a fresh copy without the planes; for any other fiber it passes
 * the inner chain's value through.
 *
 * Register it WITHOUT `prepend`. On the NEW core a prepended listener sits
 * outer to the built-in schema listener, so its `next()` is already the
 * resolved, volatile-wrapped value rather than a plain object; appended, it
 * is inner to the schema and the loader's interpolate on both cores.
 *
 * @returns the inner chain's value, or its plane-less copy for pi-ai.
 */
function stripPlanes(this: unknown, ...args: unknown[]): unknown {
  const call = configCall<Fiber>(this, args);
  const raw = call.next();
  return isPiAiFiber(call.fiber) ? withoutPlanes(raw) : raw;
}
export const stripPlanesListener = stripPlanes;

/** One `internal/config` run the spy saw. */
export interface WaterfallRecord {
  readonly shape: ConfigShape;
  /** The listener's `this`: the fiber on the OLD core, null on the NEW one. */
  readonly self: unknown;
  readonly fiber: Fiber;
  /** What `next()` answered: the innermost value, the run's raw candidate. */
  readonly raw: unknown;
  /** The fiber's state while the run was in progress. */
  readonly state: number;
  /**
   * A commit, by identity (F14): the raw is the fiber's stored raw config, or
   * the loader's stored row config (which the loader assigns before it calls
   * `update()`, where the NEW core resolves before it assigns).
   */
  readonly isCommit: boolean;
  readonly order: number;
}

/**
 * Record every `internal/config` run for one fiber, from a listener APPENDED
 * on `ctx`: it is inner to every listener registered before it, which on the
 * NEW core includes the built-in schema listener and the loader's
 * interpolate, so `next()` is the run's raw candidate on either core.
 *
 * @param ctx - the context to register on (the root, or another plugin's).
 * @param fiber - the fiber whose runs are kept; omit to keep every run.
 * @returns the records, and the disposer.
 */
export const waterfallSpy = (
  ctx: Context,
  fiber?: () => Fiber | undefined
): { records: WaterfallRecord[]; dispose: ReturnType<Context["on"]> } => {
  const records: WaterfallRecord[] = [];
  const dispose = ctx.on(
    "internal/config",
    function recordRun(this: unknown, ...args: unknown[]) {
      const call = configCall<Fiber>(this, args);
      const raw = call.next();
      const target = fiber?.();
      if (target === undefined || sameFiber(call.fiber, target)) {
        const entryConfig = (
          call.fiber as unknown as {
            entry?: { options?: { config?: unknown } };
          }
        ).entry?.options?.config;
        records.push({
          fiber: call.fiber,
          isCommit:
            raw === rawConfigOf(call.fiber) ||
            (entryConfig !== undefined && raw === entryConfig),
          order: records.length,
          raw,
          self: this,
          shape: call.shape,
          state: call.fiber.state,
        });
      }
      return raw;
    }
  );
  return { dispose, records };
};

/**
 * Poll the registry until every route is present: a route registers after
 * its owner's config resolves, which is asynchronous. For the two planes,
 * {@link waitForPlaneOwner} also waits for the plugin to be their owner.
 *
 * @param llm - the `llm` service.
 * @param ids - the routes to wait for.
 * @param deadlineMs - how long to wait before failing. The default sits well
 *   inside the 30 s a tier-B hook gets for the boot AND this wait, so a route
 *   that never registers fails by name rather than as a hook timeout.
 */
export const waitForRoutes = async (
  llm: HostLlm,
  ids: readonly string[],
  deadlineMs = 10_000
): Promise<void> => {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const present = adaptersOf(llm);
    const missing = ids.filter((id) => !present.has(id));
    if (missing.length === 0) {
      return;
    }
    if (Date.now() > until) {
      throw new Error(
        `host harness: routes never registered: ${missing.join(", ")}`
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
};

/**
 * Poll the registry until each plane is served by an adapter of class
 * `owner`: the plugin registers its plane adapter once its mount settles.
 *
 * @param llm - the `llm` service.
 * @param planes - the routes to wait for.
 * @param owner - the adapter's class name.
 * @param deadlineMs - how long to wait before failing by name.
 */
export const waitForPlaneOwner = async (
  llm: HostLlm,
  planes: readonly string[] = PLANES,
  owner = "PlaneAdapter",
  deadlineMs = 10_000
): Promise<void> => {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const registry = adaptersOf(llm);
    const wrong = planes.filter(
      (plane) => registry.get(plane)?.adapter.constructor.name !== owner
    );
    if (wrong.length === 0) {
      return;
    }
    if (Date.now() > until) {
      throw new Error(
        `host harness: ${wrong.join(", ")} never came to ${owner} (${wrong
          .map(
            (plane) =>
              registry.get(plane)?.adapter.constructor.name ?? "unregistered"
          )
          .join(", ")})`
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
};

/** The ids of a listing, in order. */
export const modelIds = (models: readonly { id: string }[]): string[] =>
  models.map((model) => model.id);

/** The adapter class serving a route, or `undefined`. */
export const ownerOf = (llm: HostLlm, route: string): string | undefined =>
  adaptersOf(llm).get(route)?.adapter.constructor.name;

/** cordis `FiberState.UNLOADING`. */
const UNLOADING_STATES: ReadonlySet<number> = new Set([5]);

/**
 * Count pi-ai's restarts from now on: every UNLOADING transition of a pi-ai
 * fiber that is not being disposed (a dispose clears `uid` first).
 *
 * @param root - the root context.
 * @returns the live count, and the disposer.
 */
export const piAiRestarts = (
  root: Context
): { readonly count: () => number; readonly dispose: () => void } => {
  let count = 0;
  const off = root.on("internal/status", (fiber: Fiber) => {
    if (
      fiber.runtime?.name === "llm-pi-ai" &&
      UNLOADING_STATES.has(fiber.state) &&
      fiber.uid !== null
    ) {
      count += 1;
    }
  });
  return {
    count: () => count,
    dispose: () => {
      off();
    },
  };
};

/**
 * Test stand-in for `dsh-llm`'s removed `assertUsableApiKey`.
 *
 * 0.2.3 stopped exporting it; the plugin treats the library as optional and
 * trims locally when it is absent. This fixture keeps the same trim + printable
 * ASCII contract so the wiring tests exercise a real check on older engines.
 */
const assertUsableApiKey = (raw: string, pkg: string, ref: string): string => {
  const value = raw.trim();
  if (value.length === 0) {
    throw new Error(`${pkg}: the API key resolved from ${ref} is blank`);
  }
  if (!/^[\u0021-\u007E]+$/u.test(value)) {
    throw new Error(
      `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry`
    );
  }
  return value;
};

/**
 * The host modules from this repository's own install, statically imported:
 * what the plugin reads through its loader on a real host, handed in through
 * the seam where there is no loader (tier A).
 *
 * @returns the source.
 */
export const hostModulesForTests = (): HostModuleSource => {
  const libraries: HostLibraries = {
    apis: {
      "anthropic-messages": anthropicMessagesApi,
      "google-generative-ai": googleGenerativeAIApi,
      "openai-completions": openAICompletionsApi,
      "openai-responses": openAIResponsesApi,
    },
    assertUsableApiKey,
    builtinModels: (route) =>
      getBuiltinModels(route as never) as unknown as ReturnType<
        HostLibraries["builtinModels"]
      >,
    createProvider:
      createProvider as unknown as HostLibraries["createProvider"],
    interpolate: interpolate as HostLibraries["interpolate"],
    LlmError: LlmError as unknown as HostLibraries["LlmError"],
    opencodeAuth: opencodeProvider().auth,
    opencodeGoAuth: opencodeGoProvider().auth,
    resolveRetryPolicy:
      resolveRetryPolicy as unknown as HostLibraries["resolveRetryPolicy"],
    version: "1.1.0",
    withOpenCodeSessionHeader:
      withOpenCodeSessionHeader as unknown as HostLibraries["withOpenCodeSessionHeader"],
  };
  return {
    libraries: () => Promise.resolve(libraries),
    piAi: () => Promise.resolve(LlmPiAi as unknown as PiAiModule),
  };
};

/** One drained `llm.stream` call: the chunk types and the final finish. */
export interface DrainedStream {
  readonly types: string[];
  readonly finish:
    | { readonly kind: string | undefined; readonly code: string | undefined }
    | undefined;
  readonly error: string | undefined;
  /** The finish's failure message, when it carried one. */
  readonly failureMessage: string | undefined;
}

/**
 * Drive one turn through the host's own stream path and keep what it said.
 *
 * @param llm - the `llm` service.
 * @param provider - the route.
 * @param model - the model id.
 * @returns the drained stream.
 */
export const drainStream = async (
  llm: HostLlm,
  provider: string,
  model: string,
  extra: Readonly<Record<string, unknown>> = {}
): Promise<DrainedStream> => {
  const types: string[] = [];
  let finish: DrainedStream["finish"];
  let failed: string | undefined;
  let failureMessage: string | undefined;
  try {
    for await (const chunk of llm.stream({
      messages: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
      model,
      provider,
      signal: AbortSignal.timeout(10_000),
      ...extra,
    } as never)) {
      const typed = chunk as {
        type: string;
        reason?: {
          kind?: string;
          failure?: { code?: string; message?: string };
        };
      };
      types.push(typed.type);
      if (typed.type === "finish") {
        finish = {
          code: typed.reason?.failure?.code,
          kind: typed.reason?.kind,
        };
        failureMessage = typed.reason?.failure?.message;
      }
    }
  } catch (error) {
    const failure = error as { code?: unknown; message?: unknown };
    failed = `${typeof failure.code === "string" ? `${failure.code} ` : ""}${String(failure.message ?? error)}`;
  }
  return { error: failed, failureMessage, finish, types };
};

// ---------------------------------------------------------------------------
// Tier A
// ---------------------------------------------------------------------------

/** What {@link mountTierA} takes. */
export interface TierAOptions {
  /** pi-ai's `providers` dict. */
  readonly providers: Record<string, unknown>;
  /** pi-ai's whole raw config, used as given instead of `{ providers }` (a frozen input). */
  readonly piConfig?: object;
  /**
   * Mount this plugin too, with this row config. Stub `fetch` first (its fetch
   * patch captures `globalThis.fetch` at effect time). Tier A has no loader,
   * so the plugin's default source cannot find pi-ai's module: the harness
   * swaps in {@link hostModulesForTests} (the `hostModules` option, `null` to
   * keep the default), which answers the statically imported modules, so the
   * route claim serves the planes here as it does on the real host.
   * Characterize the plugin as it ships in tier B.
   */
  readonly plugin?: Record<string, unknown>;
  readonly credentials?: FakeCredentials;
  readonly launchEnvironment?: FakeLaunchEnvironment;
  /** Runs on the root before pi-ai mounts (a listener to register first). */
  readonly before?: (ctx: Context) => void;
  /**
   * Where the plugin finds the host's modules. Tier A has no loader, so a
   * plugin mounted here reads them from {@link hostModulesForTests} by
   * default; `null` leaves the plugin's own default source in place.
   */
  readonly hostModules?: HostModuleSource | null;
}

/** A mounted tier A. */
export interface TierA {
  readonly ctx: Context;
  readonly llm: HostLlm;
  readonly piFiber: Fiber;
  readonly pluginFiber: Fiber | undefined;
  readonly credentials: FakeCredentials;
  readonly launchEnvironment: FakeLaunchEnvironment;
  readonly dispose: () => Promise<void>;
}

/**
 * A bare `Context` with `LlmRuntime` and pi-ai mounted as plugins.
 *
 * @param options - the providers, and the optional plugin config and fakes.
 * @returns the mount; the caller disposes it.
 */
export const mountTierA = async (options: TierAOptions): Promise<TierA> => {
  const ctx = new Context();
  const credentials = options.credentials ?? fakeCredentials();
  const launchEnvironment =
    options.launchEnvironment ?? fakeLaunchEnvironment();
  const restoreSource =
    options.plugin === undefined || options.hostModules === null
      ? (): void => {
          // The default source stands: nothing was replaced.
        }
      : replaceHostModuleSource(options.hostModules ?? hostModulesForTests());
  try {
    ctx.provide("credentials", credentials.service);
    ctx.provide("launchEnvironment", launchEnvironment.snapshot);
    await ctx.plugin(LlmRuntime);
    options.before?.(ctx);
    const piFiber: Fiber = await ctx.plugin(
      LlmPiAi as never,
      (options.piConfig ?? { providers: options.providers }) as never
    );
    let pluginFiber: Fiber | undefined;
    if (options.plugin !== undefined) {
      pluginFiber = await ctx.plugin(
        { apply, Config, inject, name } as never,
        options.plugin as never
      );
    }
    return {
      credentials,
      ctx,
      dispose: async () => {
        try {
          await ctx.fiber.dispose();
        } finally {
          restoreSource();
        }
      },
      launchEnvironment,
      llm: ctx.llm,
      piFiber,
      pluginFiber,
    };
  } catch (error) {
    try {
      await ctx.fiber.dispose();
    } finally {
      restoreSource();
    }
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Tier B
// ---------------------------------------------------------------------------

/** The modules the stub loader resolves, by package name. */
const HOST_MODULES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["@deepseek-ai/dsh-llm", LlmRuntime],
  [PI_AI_PACKAGE, LlmPiAi],
  ["@deepseek-ai/dsh-config-editor", ConfigEditor],
  ["@deepseek-ai/dsh-settings", Settings],
  [name, { apply, Config, inject, name }],
]);

/**
 * The loader's module seam, answering only the five host rows. Any other
 * import is a composition this harness did not intend, so it throws. A value
 * may be a promise, which is how {@link orderedModules} holds one row back.
 *
 * @param modules - the namespaces (or promises of them) by specifier.
 * @returns the `ModuleLoaderV2` to put on `root.loader.internal`.
 */
export const stubModuleLoader = (
  modules: ReadonlyMap<string, unknown> = HOST_MODULES
): ModuleLoaderV2 => ({
  getOrCreateModuleJob(): never {
    throw new Error("unexpected module job creation");
  },
  import: async (specifier: string) => {
    if (!modules.has(specifier)) {
      throw new Error(`unexpected Loader import: ${specifier}`);
    }
    return await modules.get(specifier);
  },
  load(): never {
    throw new Error("unexpected module load");
  },
  loadCache: new Map() as never,
  register(): never {
    throw new Error("unexpected module hook registration");
  },
  resolveSync(): never {
    throw new Error("unexpected synchronous module resolution");
  },
  version: "v2",
});

/**
 * Which of pi-ai and this plugin APPLIES first. The loader starts rows in
 * parallel (F17), so on a real host the order is whatever module loading makes
 * it. Measured on the published binary: the plugin applies first, about 70 ms
 * before pi-ai registers its routes, because pi-ai's module is the heavier
 * import. The stub loader resolves every import at once, so the harness makes
 * the order explicit instead of inheriting row order.
 */
export type ApplyOrder = "pi-ai-first" | "plugin-first";

/** The fiber states a row settles in: ACTIVE, FAILED, DISPOSED (cordis `FiberState`). */
const SETTLED_STATES: ReadonlySet<number> = new Set(Object.values(FIBER_STATE));

/** {@link orderedModules}' answer: the modules, and the hook that arms the fallback release. */
interface OrderedModules {
  readonly modules: ReadonlyMap<string, unknown>;
  /** Register, on the root, the release for a first row that never applies. */
  readonly watch: (root: Context) => void;
}

/**
 * The host modules with one of the two rows held back until the other's
 * `apply` has returned.
 *
 * A first row can also settle WITHOUT applying: cordis resolves a fiber's
 * config before it runs `apply` (`fiber.ts` `_reload`), so a config the
 * schema rejects leaves the fiber FAILED and `apply` never called. The held
 * import would then never resolve, the loader would wait on it for ever, and
 * `boot()` with it. So `watch` also releases the held row as soon as the first
 * row's fiber reports a settled state (`internal/status`), and the boot
 * finishes with that fiber FAILED — its error readable through
 * `fiber.await()`. A row that never leaves PENDING (a required service that
 * never appears) still holds the second one; no row here injects one.
 *
 * @param order - which applies first.
 * @returns the modules for {@link stubModuleLoader}, and the fallback hook.
 */
const orderedModules = (
  order: ApplyOrder,
  modules: ReadonlyMap<string, unknown>,
  pluginPackage: string
): OrderedModules => {
  const { promise: released, resolve: release } =
    Promise.withResolvers<boolean>();
  const [first, second] =
    order === "plugin-first"
      ? [pluginPackage, PI_AI_PACKAGE]
      : [PI_AI_PACKAGE, pluginPackage];
  const firstModule = modules.get(first) as {
    apply: (ctx: unknown, config: unknown) => unknown;
  };
  const held = async (): Promise<unknown> => {
    await released;
    return modules.get(second);
  };
  const firstApply = (ctx: unknown, config: unknown): unknown => {
    try {
      return firstModule.apply(ctx, config);
    } finally {
      release(true);
    }
  };
  return {
    modules: new Map<string, unknown>([
      ...modules,
      [first, { ...firstModule, apply: firstApply }],
      [second, held()],
    ]),
    watch: (root) => {
      root.on("internal/status", (fiber: Fiber) => {
        // The registry keys a runtime by its plugin's `apply`, so this is the
        // first row's fiber and no other.
        if (
          fiber.runtime?.callback === firstApply &&
          SETTLED_STATES.has(fiber.state)
        ) {
          release(true);
        }
      });
    },
  };
};

/** The host's bundle rows, in the ids the real host's `dsh-base` patch names them. */
const HOST_ROWS = [
  { id: "llm", name: "@deepseek-ai/dsh-llm" },
  { id: "llm-pi-ai", name: PI_AI_PACKAGE },
  { id: "config-editor", name: "@deepseek-ai/dsh-config-editor" },
  { id: "settings", name: "@deepseek-ai/dsh-settings" },
];

/**
 * This plugin's row as a profile files it: under its own id and package by
 * default, or under another (the pre-rename ones a profile may still carry).
 */
export interface PluginRow {
  /** The row id (default: the plugin's `name`). */
  readonly id?: string;
  /** The package the loader imports (default: the plugin's `name`). */
  readonly name?: string;
  /** A profile row config for the plugin; omitted, the shipped defaults apply. */
  readonly config?: Record<string, unknown>;
}

/** What {@link bootTierB} takes. */
export interface TierBOptions {
  /** pi-ai's `providers` dict, written to the profile patch. */
  readonly providers?: Record<string, unknown>;
  /** Mount this plugin's row (default `true`); host-only contracts leave it out. */
  readonly plugin?: boolean;
  /** How the profile files this plugin's row, and its config. */
  readonly pluginRow?: PluginRow;
  /** The profile patch as raw YAML text, replacing the generated one (for `!!js`). */
  readonly profilePatchYaml?: string;
  readonly credentials?: FakeCredentials;
  readonly launchEnvironment?: FakeLaunchEnvironment;
  /** Runs on the root after the fakes are provided and before any row mounts. */
  readonly prepare?: (root: Context) => void;
  /**
   * Which of pi-ai and the plugin applies first (default `"plugin-first"`, the
   * order measured on the published binary). Ignored without the plugin row.
   */
  readonly order?: ApplyOrder;
  /**
   * Put pi-ai's row in a credentials realm of its own, the shape a vendor's
   * setup writes (an override of pi-ai's row with `isolate: { credentials:
   * <label> }`, whose `config` replaces pi-ai's), beside a row of
   * {@link realmCredentialsPlugin} in the same realm that provides the
   * `credentials` service there. The plugin's own row stays outside it.
   */
  readonly realm?: {
    readonly label: string;
    readonly credentials: FakeCredentials;
  };
}

/** A booted tier B. */
export interface TierB {
  readonly ctx: Context;
  readonly home: string;
  readonly profile: ProfileContext;
  readonly llm: HostLlm;
  readonly piEntry: Entry;
  readonly piFiber: Fiber;
  /** The plugin's entry; `undefined` when the boot left the row out. */
  readonly pluginEntry: Entry | undefined;
  readonly credentials: FakeCredentials;
  readonly dispose: () => Promise<void>;
}

/** The keys the plugin reads from the environment directly. */
export const AMBIENT_KEYS = [
  "OPENCODE_API_KEY",
  "OPENCODE_GO_API_KEY",
] as const;

/**
 * Blank the keys the plugin reads directly (the fill and the quota discovery,
 * both in `src/credentials.ts`) for the life of one boot, so a contributor's
 * exported key cannot turn the keyless rows into keyed ones. An empty value
 * is what the plugin reads as "no key". Only a key that IS set is touched,
 * and the returned restore puts back exactly what was there.
 *
 * @returns the restore, which the boot's dispose (and its failure path) runs.
 */
const blankAmbientKeys = (): (() => void) => {
  const saved = AMBIENT_KEYS.filter(
    (key) => (process.env[key] ?? "").length > 0
  ).map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) {
    process.env[key] = "";
  }
  return () => {
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  };
};

/** The package {@link realmCredentialsPlugin} is loaded under. */
export const REALM_PLUGIN_PACKAGE = "realm-credentials-fixture";

/**
 * A plugin of the test's own that provides `credentials` in whatever realm its
 * row isolates it into, the way a vendor plugin that owns a realm does. It
 * answers only what its fake was seeded with.
 *
 * @param credentials - the realm's fake.
 * @returns the module namespace the stub loader hands the loader.
 */
export const realmCredentialsPlugin = (
  credentials: FakeCredentials
): Readonly<Record<string, unknown>> => ({
  apply: (ctx: Context) => {
    ctx.provide("credentials", credentials.service);
  },
  name: REALM_PLUGIN_PACKAGE,
});

/** The profile patch the S0-style boots write, as JSON text (valid YAML). */
const profilePatchText = (
  providers: Record<string, unknown> | undefined,
  pluginConfig: Record<string, unknown> | undefined,
  pluginId: string,
  realm: string | undefined
): string =>
  `${JSON.stringify(
    [
      ...(realm === undefined
        ? []
        : [
            {
              insert: [
                {
                  id: "realm-credentials",
                  isolate: { credentials: realm },
                  name: REALM_PLUGIN_PACKAGE,
                },
              ],
            },
          ]),
      ...(providers === undefined
        ? []
        : [
            {
              config: { providers },
              id: "llm-pi-ai",
              ...(realm === undefined
                ? {}
                : { isolate: { credentials: realm } }),
            },
          ]),
      ...(pluginConfig === undefined
        ? []
        : [{ config: pluginConfig, id: pluginId }]),
    ],
    null,
    2
  )}\n`;

/**
 * Boot the host the way the harness's own composition tests do, with this
 * plugin's row mounted as the real host mounts it.
 *
 * @param options - the providers, the plugin row and the fakes.
 * @returns the booted host; the caller disposes it.
 */
export const bootTierB = async (options: TierBOptions = {}): Promise<TierB> => {
  const credentials = options.credentials ?? fakeCredentials();
  const launchEnvironment =
    options.launchEnvironment ?? fakeLaunchEnvironment();
  const pluginId = options.pluginRow?.id ?? name;
  const pluginPackage = options.pluginRow?.name ?? name;
  // A row filed under another package resolves to this plugin all the same.
  const modules: ReadonlyMap<string, unknown> =
    pluginPackage === name
      ? HOST_MODULES
      : new Map([...HOST_MODULES, [pluginPackage, HOST_MODULES.get(name)]]);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dsh-opencode-host-")));
  const restoreKeys = blankAmbientKeys();
  let ctx: Context | undefined;
  try {
    const dir = join(home, "profiles", "test");
    initProfile(dir, ["test-bundle"]);
    const bundle = join(dir, "node_modules", "test-bundle");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(home, "package.json"), '{"name":"test-installation"}\n');
    writeFileSync(
      join(bundle, "package.json"),
      JSON.stringify({
        dsh: { bundle: { patch: "cordis.patch.yml" } },
        name: "test-bundle",
        version: "1.0.0",
      })
    );
    writeFileSync(
      join(bundle, "cordis.patch.yml"),
      `${JSON.stringify(
        [
          {
            insert:
              options.plugin === false
                ? HOST_ROWS
                : [...HOST_ROWS, { id: pluginId, name: pluginPackage }],
          },
        ],
        null,
        2
      )}\n`
    );
    writeFileSync(join(dir, "cordis.yml"), "[]\n");
    const patchPath = join(dir, "cordis.patch.yml");
    writeFileSync(
      patchPath,
      options.profilePatchYaml ??
        profilePatchText(
          options.providers,
          options.pluginRow?.config,
          pluginId,
          options.realm?.label
        )
    );
    // `overlays` is required by 0.2.2's ProfileContext and gone in 0.2.3,
    // which added `overlayPaths` in its place (`readProfilePatches` flattens
    // it). Each extra property is inert on the other generation, and the
    // assertion serves both supported type trees.
    const profile = {
      cwd: home,
      dir,
      home,
      installAnchor: join(home, "package.json"),
      name: "test",
      overlays: [],
      overlayPaths: [],
      patchPath,
      startedBundles: ["test-bundle"],
      telemetryDisabledEnv: undefined,
    } as unknown as ProfileContext;
    ctx = await boot(
      "dsh",
      join(dir, "cordis.yml"),
      readProfilePatches("dsh", profile),
      (root) => {
        root.provide("profileContext", profile);
        root.provide("credentials", credentials.service);
        root.provide("launchEnvironment", launchEnvironment.snapshot);
        const realmModules: readonly (readonly [string, unknown])[] =
          options.realm === undefined
            ? []
            : [
                [
                  REALM_PLUGIN_PACKAGE,
                  realmCredentialsPlugin(options.realm.credentials),
                ],
              ];
        if (options.plugin === false) {
          root.loader.internal = stubModuleLoader(
            new Map([...HOST_MODULES, ...realmModules])
          );
        } else {
          const ordered = orderedModules(
            options.order ?? "plugin-first",
            modules,
            pluginPackage
          );
          ordered.watch(root);
          root.loader.internal = stubModuleLoader(
            new Map([...ordered.modules, ...realmModules])
          );
        }
        options.prepare?.(root);
      }
    );
    const booted = ctx;
    const entries = booted.configEditor.entries();
    const entryFor = (id: string): Entry => {
      const found = entries.find((entry) => entry.options.id === id);
      if (found?.fiber === undefined) {
        throw new Error(`host harness: no mounted entry ${id}`);
      }
      return found;
    };
    const piEntry = entryFor("llm-pi-ai");
    const pluginEntry =
      options.plugin === false ? undefined : entryFor(pluginId);
    return {
      credentials,
      ctx: booted,
      dispose: async () => {
        try {
          await booted.fiber.dispose();
        } finally {
          rmSync(home, { force: true, recursive: true });
          restoreKeys();
        }
      },
      home,
      llm: booted.llm,
      piEntry,
      get piFiber() {
        return piEntry.fiber!;
      },
      pluginEntry,
      profile,
    };
  } catch (error) {
    try {
      await ctx?.fiber.dispose();
    } finally {
      rmSync(home, { force: true, recursive: true });
      restoreKeys();
    }
    throw error;
  }
};

/** Only the two plane keys stored: what a user who pasted them into Settings has. */
export const planeKeysOnly = (): FakeCredentials =>
  fakeCredentials({
    refs: { OPENCODE_API_KEY: "zen-test", OPENCODE_GO_API_KEY: "go-test" },
  });

/**
 * `credentialRef`'s grammar (`credentials/credentials/src/index.ts:19,29-34`):
 * a POSIX shell identifier. Restated because `@deepseek-ai/dsh-credentials` is
 * only a transitive dependency here.
 */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * session-controller's `hasProviderApiKey` (`api/session-controller/src/catalog.ts:97-116`),
 * restated from the real parts because no installed copy reaches it: the
 * published `@deepseek-ai/dsh-api-session-controller` entry exports
 * `SessionController`, `buildModelCatalog` and a few classes but not this
 * function, its tarball ships `lib/` and no `src/` (so the `./src/*` export
 * resolves nothing), and the package is not a dependency here in any case.
 * `initializeDefaultModel` (`index.ts:320-331`) calls it after a Sign-in and,
 * when it answers false, replaces the user's default model with the account's
 * first one. It answers the FIRST configurable provider whose profile, read
 * from `settings.describe`'s VALUE at the provider's `settingsPath`, names an
 * `apiKeyEnv` the credentials service reports as configured — so it is the
 * reader F20 changes.
 *
 * It keeps upstream's `credentialRef(ref)` brand as a grammar check that
 * throws the same `TypeError`, so a profile whose `apiKeyEnv` is outside the
 * grammar fails here as it fails upstream rather than reading "not
 * configured". The deliberate differences: it answers the provider id instead
 * of `true`, and it omits upstream's `RemoteError` for a missing `settings` or
 * `credentials` service, which tier B always provides.
 *
 * @param tier - the booted host (only `ctx.settings`, `llm` and
 *   `credentials.service` are read).
 * @returns that provider's id (`true` upstream), or `undefined` (`false`).
 * @throws {TypeError} for an `apiKeyEnv` outside `credentialRef`'s grammar.
 */
export const providerWithApiKey = async (
  tier: Pick<TierB, "credentials" | "ctx" | "llm">
): Promise<string | undefined> => {
  const describeRef = tier.credentials.service.describe as unknown as (
    ref: string
  ) => Promise<{ configured: boolean }>;
  const namespaces = tier.ctx.settings.describe({ redactSecrets: true });
  for (const provider of tier.llm.listConfigurableProviders()) {
    if (provider.provider === "deepseek-account") {
      continue;
    }
    let profile: unknown = namespaces.find(
      (namespace) => namespace.ns === provider.settingsNs
    )?.value;
    for (const key of provider.settingsPath) {
      profile =
        typeof profile === "object" && profile !== null
          ? Reflect.get(profile, key)
          : undefined;
    }
    if (typeof profile !== "object" || profile === null) {
      continue;
    }
    const ref: unknown = Reflect.get(profile, "apiKeyEnv");
    if (typeof ref === "string" && ref.length > 0) {
      if (!CREDENTIAL_REF_PATTERN.test(ref)) {
        throw new TypeError(
          `credential ref "${ref}" must match ${String(CREDENTIAL_REF_PATTERN)}`
        );
      }
      const described = await describeRef(ref);
      if (described.configured) {
        return provider.provider;
      }
    }
  }
  return undefined;
};

/** What the Models page shows for one plane: whether it is configured, under which key. */
export interface ModelsPageRow {
  readonly configured: boolean;
  readonly apiKeyEnv: string | undefined;
}

/**
 * The Models page's join, restated (`client/ui-settings-models/src/client/store.ts`
 * `joinProviderDirectory` and `read`, `:45-77`, `:174-182`, `:250-269`): each
 * plane's directory entry, looked up in `settings.describe({ redactSecrets:
 * true })` at its `settingsPath`. The client package is not installed here,
 * so the join is rebuilt from the real parts tier B holds.
 *
 * @param tier - the booted host.
 * @returns per plane, whether the page reads it configured and its `apiKeyEnv`.
 */
export const modelsPageRows = (tier: TierB): Record<string, ModelsPageRow> => {
  const views = tier.ctx.settings.describe({ redactSecrets: true });
  const rows: Record<string, ModelsPageRow> = {};
  for (const entry of tier.llm.listConfigurableProviders()) {
    if (!(PLANES as readonly string[]).includes(entry.provider)) {
      continue;
    }
    const view = views.find((namespace) => namespace.ns === entry.settingsNs);
    let profile: unknown = view?.value;
    for (const key of entry.settingsPath) {
      profile =
        typeof profile === "object" && profile !== null
          ? Reflect.get(profile, key)
          : undefined;
    }
    const ref: unknown =
      typeof profile === "object" && profile !== null
        ? Reflect.get(profile, "apiKeyEnv")
        : undefined;
    rows[entry.provider] = {
      apiKeyEnv: typeof ref === "string" && ref.length > 0 ? ref : undefined,
      configured:
        view !== undefined &&
        (entry.settingsPath.length === 0 || profile !== undefined),
    };
  }
  return rows;
};
