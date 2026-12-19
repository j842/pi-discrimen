import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

const execFileAsync = promisify(execFile);

const SEARCH_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESULTS = 8;
const DEFAULT_MAX_CHARS = 24_000;
const MAX_SNIPPET_CHARS = 400;
const MAX_INFOBOX_CHARS = 600;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const REGISTRY_TTL_MS = 60_000;

export type SearchBackend =
  | { kind: "clabtree-http"; apiUrl: string; token: string }
  | { kind: "searxng"; url: string }
  | { kind: "brave"; apiKey: string }
  | { kind: "z"; bin: string };

export const WebSearchParams = Type.Object({
  query: Type.String({ description: "Search query" }),
  max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Number of results (1-20, default 8)" })),
  time_range: Type.Optional(Type.Union([
    Type.Literal("day"),
    Type.Literal("week"),
    Type.Literal("month"),
    Type.Literal("year"),
  ], { description: "Restrict recency to the last day, week, month, or year" })),
  category: Type.Optional(Type.Union([
    Type.Literal("auto"),
    Type.Literal("general"),
    Type.Literal("news"),
    Type.Literal("code"),
    Type.Literal("it"),
  ], { description: "Search lane: auto (default), general, news, code, or it" })),
  quality: Type.Optional(Type.Union([
    Type.Literal("fast"),
    Type.Literal("auto"),
  ], { description: "fast (default, engine consensus + neural rerank) or auto (adds server-side LLM source check)" })),
  include_domains: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "Only return results from these hostnames" })),
  exclude_domains: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "Exclude results from these hostnames" })),
  language: Type.Optional(Type.String({ description: "Optional search language/region, e.g. en-NZ or en-US" })),
  page: Type.Optional(Type.Integer({ minimum: 1, description: "Result page number (default 1)" })),
});
export type WebSearchInput = Static<typeof WebSearchParams>;

export const WebFetchParams = Type.Object({
  url: Type.String({ description: "Public http or https URL to fetch" }),
  focus: Type.Optional(Type.String({ description: "Extract only content relevant to this query or topic" })),
  pages: Type.Optional(Type.String({ description: "PDF page range, e.g. 1-5" })),
  browser: Type.Optional(Type.Boolean({ description: "Force stealth Chromium rendering for JS-heavy or bot-gated pages" })),
  links: Type.Optional(Type.Boolean({ description: "Include page links after the content" })),
  fresh: Type.Optional(Type.Boolean({ description: "Bypass the fetch cache" })),
  max_chars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 100_000, description: "Maximum output characters (default 24000)" })),
});
export type WebFetchInput = Static<typeof WebFetchParams>;

interface SearchResultItem {
  title?: string;
  url?: string;
  snippet?: string;
  content?: string;
  published?: string;
  publishedDate?: string;
}

interface SearchEnvelope {
  query?: string;
  answers?: unknown[];
  infoboxes?: Array<{ title?: string; content?: string; attributes?: Record<string, unknown> }>;
  results?: SearchResultItem[];
  unresponsive_engines?: Array<{ engine?: string; reason?: string }>;
  search_meta?: {
    elapsed_ms?: number;
    quality?: string;
    relaxed_query?: string;
    source_check?: string;
    news?: string;
    dated_results?: number;
  };
}

interface FetchEnvelope {
  title?: string;
  url?: string;
  markdown?: string;
  text?: string;
  error?: string;
  fetcher_used?: string;
  page_type?: string;
  content_ok?: boolean;
  next_step?: string;
  links?: Array<{ text?: string; url?: string } | string>;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name: string, pathEnv?: string): string | undefined {
  if (!pathEnv) return undefined;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export function detectSearchBackend(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): SearchBackend | null {
  const toggle = env.PI_DISCRIMEN_WEB_SEARCH?.trim().toLowerCase();
  if (toggle === "off" || toggle === "0" || toggle === "false" || toggle === "none") return null;

  const clabUrl = env.CLABTREE_API_URL?.trim();
  const clabToken = env.CLABTREE_SERVICE_TOKEN?.trim();
  if (clabUrl && clabToken) {
    return { kind: "clabtree-http", apiUrl: clabUrl.replace(/\/+$/, ""), token: clabToken };
  }

  const searxUrl = env.SEARXNG_URL?.trim();
  if (searxUrl) return { kind: "searxng", url: searxUrl.replace(/\/+$/, "") };

  const braveKey = env.BRAVE_API_KEY?.trim();
  if (braveKey) return { kind: "brave", apiKey: braveKey };

  const explicitZ = env.PI_DISCRIMEN_Z_BIN?.trim();
  if (explicitZ && isExecutable(explicitZ)) return { kind: "z", bin: explicitZ };

  const zBin = findOnPath("z", env.PATH);
  const zConfigDir = env.Z_CONFIG_DIR?.trim() || join(home, ".config", "z");
  if (zBin && (existsSync(join(zConfigDir, "config.json")) || Boolean(env.Z_PROFILE?.trim()))) {
    return { kind: "z", bin: zBin };
  }
  return null;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function buildZSearchArgs(input: WebSearchInput): string[] {
  const args = [
    "search",
    "--json",
    "--quality",
    input.quality ?? "fast",
    "-n",
    String(input.max_results ?? DEFAULT_MAX_RESULTS),
  ];
  if (input.time_range) args.push("--time-range", input.time_range);
  if (input.category && input.category !== "auto") args.push("--category", input.category);
  if (input.language) args.push("--lang", input.language);
  if (input.page && input.page > 1) args.push("--page", String(input.page));
  for (const domain of input.include_domains ?? []) args.push("--site", domain);
  for (const domain of input.exclude_domains ?? []) args.push("--exclude-site", domain);
  args.push("--", input.query);
  return args;
}

export function buildZFetchArgs(input: WebFetchInput): string[] {
  const args = ["fetch", "--json"];
  if (input.focus) args.push("--focus", input.focus);
  if (input.pages) args.push("--pages", input.pages);
  if (input.browser) args.push("--browser");
  if (input.links) args.push("--links");
  if (input.fresh) args.push("--fresh");
  args.push("--", input.url);
  return args;
}

export function formatSearchOutput(query: string, data: SearchEnvelope): string {
  const lines: string[] = [`Web search: "${data.query || query}"`];

  for (const answer of (data.answers ?? []).slice(0, 3)) {
    const text = typeof answer === "string"
      ? answer.trim()
      : (answer && typeof answer === "object" && "answer" in answer ? String((answer as { answer?: unknown }).answer ?? "").trim() : "");
    if (text) lines.push(`Answer: ${text}`);
  }

  for (const box of (data.infoboxes ?? []).slice(0, 1)) {
    const content = collapseWhitespace(String(box.content ?? ""));
    if (content) {
      const title = String(box.title ?? "").trim();
      lines.push(`${title ? `${title}: ` : ""}${content.slice(0, MAX_INFOBOX_CHARS)}`);
    }
    const attrs = box.attributes ? Object.entries(box.attributes).slice(0, 8) : [];
    if (attrs.length > 0) {
      lines.push(`  ${attrs.map(([k, v]) => `${k}: ${String(v)}`).join("; ")}`);
    }
  }

  const meta = data.search_meta;
  if (meta?.relaxed_query) lines.push(`Note: relaxed query to "${meta.relaxed_query}"`);
  if (meta && (meta.news === "applied" || meta.news === "empty") && meta.dated_results === 0) {
    lines.push("Note: no dated news sources matched; verify page dates before treating results as current.");
  }

  const unresp = (data.unresponsive_engines ?? [])
    .map((entry) => entry.engine ? (entry.reason ? `${entry.engine} (${entry.reason})` : entry.engine) : "")
    .filter(Boolean);

  const results = data.results ?? [];
  if (results.length === 0) {
    lines.push("(no results)");
    if (unresp.length > 0) lines.push(`Engines unavailable: ${unresp.slice(0, 5).join("; ")}`);
    return lines.join("\n");
  }

  if (unresp.length > 0) {
    lines.push(`Coverage note: ${unresp.slice(0, 5).join(", ")} unavailable.`);
  }
  lines.push("");

  results.forEach((row, index) => {
    const title = String(row.title ?? "").trim() || String(row.url ?? "");
    const rawDate = String(row.published ?? row.publishedDate ?? "");
    const dateTag = rawDate.length >= 10 ? ` (${rawDate.slice(0, 10)})` : "";
    lines.push(`[${index + 1}] ${title}${dateTag}`);
    if (row.url) lines.push(`    ${row.url}`);
    const snippet = collapseWhitespace(String(row.snippet ?? row.content ?? ""));
    if (snippet) lines.push(`    ${snippet.slice(0, MAX_SNIPPET_CHARS)}`);
  });

  return lines.join("\n");
}

export function formatFetchOutput(url: string, data: FetchEnvelope, input: WebFetchInput): string {
  if (data.error) throw new Error(`web_fetch failed: ${data.error}`);
  const headerParts = [data.title || url];
  const metaBits = [data.fetcher_used, data.page_type].filter(Boolean);
  if (metaBits.length > 0) headerParts.push(`(${metaBits.join(", ")})`);

  const lines: string[] = [`Fetched: ${headerParts.join(" ")}`, `URL: ${data.url || url}`];
  if (data.content_ok === false) {
    lines.push(`Warning: content_ok=false (page may be a login wall, challenge, or incomplete render).${data.next_step ? ` Hint: ${data.next_step}` : ""}`);
  }
  lines.push("");

  const maxChars = input.max_chars ?? DEFAULT_MAX_CHARS;
  const rawBody = (data.markdown?.trim() || data.text?.trim() || "").trim();
  if (rawBody.length > maxChars) {
    lines.push(rawBody.slice(0, maxChars).trimEnd());
    lines.push("");
    lines.push(`[truncated to ${maxChars} of ${rawBody.length} chars; pass focus="..." or a larger max_chars to inspect more]`);
  } else if (rawBody) {
    lines.push(rawBody);
  } else {
    lines.push("(empty page content)");
  }

  if (input.links && Array.isArray(data.links) && data.links.length > 0) {
    lines.push("", "## Links");
    for (const item of data.links.slice(0, 50)) {
      if (typeof item === "string") lines.push(`- ${item}`);
      else if (item && typeof item === "object") lines.push(`- [${item.text || item.url || ""}](${item.url || ""})`);
    }
  }
  return lines.join("\n");
}

async function runJsonCli(bin: string, args: string[], signal: AbortSignal | undefined, timeoutMs: number): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      signal,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const err = error as Error & { stderr?: string; killed?: boolean; code?: string | number };
    const detail = err.stderr?.trim();
    throw new Error(detail ? `${bin} ${args[0]} failed: ${detail}` : err.message || `${bin} ${args[0]} failed`);
  }
}

async function runSearch(
  backend: SearchBackend,
  input: WebSearchInput,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<SearchEnvelope> {
  const maxResults = input.max_results ?? DEFAULT_MAX_RESULTS;
  if (backend.kind === "z") {
    return (await runJsonCli(backend.bin, buildZSearchArgs(input), signal, SEARCH_TIMEOUT_MS)) as SearchEnvelope;
  }

  if (backend.kind === "clabtree-http") {
    const payload: Record<string, unknown> = {
      query: input.query,
      max_results: maxResults,
      quality: input.quality ?? "fast",
    };
    if (input.time_range) payload.time_range = input.time_range;
    if (input.category) payload.category = input.category;
    if (input.language) payload.language = input.language;
    if (input.page && input.page > 1) payload.pageno = input.page;
    if (input.include_domains?.length) payload.include_domains = input.include_domains;
    if (input.exclude_domains?.length) payload.exclude_domains = input.exclude_domains;

    const response = await fetchFn(`${backend.apiUrl}/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${backend.token}`,
      },
      body: JSON.stringify(payload),
      signal: combineSignal(signal, SEARCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Search API returned HTTP ${response.status}`);
    return (await response.json()) as SearchEnvelope;
  }

  if (backend.kind === "searxng") {
    let q = input.query;
    if (input.include_domains?.length) q += ` (${input.include_domains.map((d) => `site:${d}`).join(" OR ")})`;
    if (input.exclude_domains?.length) q += ` ${input.exclude_domains.map((d) => `-site:${d}`).join(" ")}`;
    const params = new URLSearchParams({ q, format: "json" });
    if (input.time_range) params.set("time_range", input.time_range);
    if (input.language) params.set("language", input.language);
    if (input.page && input.page > 1) params.set("pageno", String(input.page));
    if (input.category === "news") params.set("categories", "news");
    else if (input.category === "code" || input.category === "it") params.set("categories", "it");

    const response = await fetchFn(`${backend.url}/search?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: combineSignal(signal, SEARCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`SearXNG returned HTTP ${response.status}`);
    const raw = (await response.json()) as SearchEnvelope;
    return { ...raw, query: input.query, results: (raw.results ?? []).slice(0, maxResults) };
  }

  // Brave Search API
  let q = input.query;
  if (input.include_domains?.length) q += ` (${input.include_domains.map((d) => `site:${d}`).join(" OR ")})`;
  if (input.exclude_domains?.length) q += ` ${input.exclude_domains.map((d) => `-site:${d}`).join(" ")}`;
  const params = new URLSearchParams({ q, count: String(maxResults) });
  const freshnessMap: Record<string, string> = { day: "pd", week: "pw", month: "pm", year: "py" };
  if (input.time_range && freshnessMap[input.time_range]) params.set("freshness", freshnessMap[input.time_range]);
  if (input.page && input.page > 1) params.set("offset", String(input.page - 1));

  const response = await fetchFn(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
    headers: { Accept: "application/json", "X-Subscription-Token": backend.apiKey },
    signal: combineSignal(signal, SEARCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Brave Search API returned HTTP ${response.status}`);
  const raw = (await response.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string; page_age?: string }> };
  };
  const results: SearchResultItem[] = (raw.web?.results ?? []).slice(0, maxResults).map((row) => ({
    title: row.title,
    url: row.url,
    snippet: row.description,
    published: row.page_age || row.age,
  }));
  return { query: input.query, results };
}

function createWebpageUrlResolver(apiUrl: string, token: string, fetchFn: typeof fetch = fetch) {
  let cachedUrl = "";
  let cachedAt = 0;

  return async (signal: AbortSignal | undefined, force = false): Promise<string> => {
    if (!force && cachedUrl && Date.now() - cachedAt < REGISTRY_TTL_MS) return cachedUrl;
    const response = await fetchFn(`${apiUrl}/tools`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: combineSignal(signal, 10_000),
    });
    if (!response.ok) throw new Error(`Registry lookup returned HTTP ${response.status}`);
    const body = (await response.json()) as Record<string, { url?: string }> | Array<{ name?: string; url?: string }>;
    let url = "";
    if (Array.isArray(body)) {
      url = body.find((t) => t?.name === "webpage")?.url ?? "";
    } else if (body && typeof body === "object") {
      url = body.webpage?.url ?? "";
    }
    if (!url) throw new Error("webpage fetch service is not registered");
    cachedUrl = url.replace(/\/+$/, "");
    cachedAt = Date.now();
    return cachedUrl;
  };
}

async function runFetch(
  backend: Extract<SearchBackend, { kind: "z" | "clabtree-http" }>,
  input: WebFetchInput,
  signal: AbortSignal | undefined,
  resolveWebpageUrl?: (signal: AbortSignal | undefined, force?: boolean) => Promise<string>,
  fetchFn: typeof fetch = fetch,
): Promise<FetchEnvelope> {
  if (backend.kind === "z") {
    return (await runJsonCli(backend.bin, buildZFetchArgs(input), signal, FETCH_TIMEOUT_MS)) as FetchEnvelope;
  }

  const base = await resolveWebpageUrl!(signal);
  const payload: Record<string, unknown> = { url: input.url };
  if (input.focus) payload.focus = input.focus;
  if (input.pages) payload.pages = input.pages;
  if (input.browser) payload.force_browser = true;
  if (input.links) payload.want_links = true;
  if (input.fresh) payload.ttl = 0;

  const response = await fetchFn(`${base}/fetch`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${backend.token}`,
    },
    body: JSON.stringify(payload),
    signal: combineSignal(signal, FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Fetch service returned HTTP ${response.status}`);
  return (await response.json()) as FetchEnvelope;
}

export default function webSearchExtension(pi: ExtensionAPI) {
  const backend = detectSearchBackend();
  if (!backend) return;

  const resolveWebpageUrl = backend.kind === "clabtree-http"
    ? createWebpageUrlResolver(backend.apiUrl, backend.token)
    : undefined;

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web and return ranked titles, URLs, publication dates, and snippets. Defaults to fast mode (~1s). Prefer this over shelling out to search commands.",
    parameters: WebSearchParams,
    async execute(_toolCallId, params, signal) {
      const data = await runSearch(backend, params, signal);
      return {
        content: [{ type: "text", text: formatSearchOutput(params.query, data) }],
        details: {
          backend: backend.kind,
          count: data.results?.length ?? 0,
          quality: params.quality ?? "fast",
          elapsed_ms: data.search_meta?.elapsed_ms,
          relaxed_query: data.search_meta?.relaxed_query,
          unresponsive_engines: data.unresponsive_engines,
        },
      };
    },
  });

  if (backend.kind === "z" || backend.kind === "clabtree-http") {
    pi.registerTool({
      name: "web_fetch",
      label: "Web Fetch",
      description: "Fetch a webpage or PDF as clean markdown (supports residential egress, stealth Chromium rendering for JS-heavy/bot-gated sites, topic focus extraction, and PDF page ranges).",
      parameters: WebFetchParams,
      async execute(_toolCallId, params, signal) {
        const data = await runFetch(backend, params, signal, resolveWebpageUrl);
        return {
          content: [{ type: "text", text: formatFetchOutput(params.url, data, params) }],
          details: {
            backend: backend.kind,
            url: data.url || params.url,
            title: data.title,
            fetcher_used: data.fetcher_used,
            page_type: data.page_type,
            content_ok: data.content_ok,
          },
        };
      },
    });
  }
}
