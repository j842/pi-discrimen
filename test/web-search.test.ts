import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import webSearchExtension, {
  buildZFetchArgs,
  buildZSearchArgs,
  detectSearchBackend,
  formatFetchOutput,
  formatSearchOutput,
} from "../src/web-search.ts";

test("detectSearchBackend respects opt-out, env priority, and z config guard", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-web-search-detect-"));
  try {
    const binDir = join(work, "bin");
    const homeDir = join(work, "home");
    await mkdir(binDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    const fakeZ = join(binDir, "z");
    await writeFile(fakeZ, "#!/bin/sh\necho '{}'\n");
    await chmod(fakeZ, 0o755);

    // Without ~/.config/z/config.json or Z_PROFILE, an unrelated z binary on PATH is ignored.
    assert.equal(detectSearchBackend({ PATH: binDir }, homeDir), null);

    // With ~/.config/z/config.json present, z CLI activates automatically.
    await mkdir(join(homeDir, ".config", "z"), { recursive: true });
    await writeFile(join(homeDir, ".config", "z", "config.json"), "{}");
    assert.deepEqual(detectSearchBackend({ PATH: binDir }, homeDir), { kind: "z", bin: fakeZ });

    // Explicit opt-out disables all backends.
    assert.equal(
      detectSearchBackend({ PATH: binDir, SEARXNG_URL: "http://searx.test", PI_DISCRIMEN_WEB_SEARCH: "off" }, homeDir),
      null,
    );

    // Direct env backends take precedence over z CLI in documented order.
    assert.deepEqual(
      detectSearchBackend({ PATH: binDir, BRAVE_API_KEY: "bk" }, homeDir),
      { kind: "brave", apiKey: "bk" },
    );
    assert.deepEqual(
      detectSearchBackend({ PATH: binDir, SEARXNG_URL: "http://searx.test/", BRAVE_API_KEY: "bk" }, homeDir),
      { kind: "searxng", url: "http://searx.test" },
    );
    assert.deepEqual(
      detectSearchBackend({
        PATH: binDir,
        CLABTREE_API_URL: "http://api.test/",
        CLABTREE_SERVICE_TOKEN: "tok",
        SEARXNG_URL: "http://searx.test",
      }, homeDir),
      { kind: "clabtree-http", apiUrl: "http://api.test", token: "tok" },
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("buildZSearchArgs and buildZFetchArgs map typed parameters safely", () => {
  assert.deepEqual(
    buildZSearchArgs({
      query: "-leading-dash query",
      max_results: 5,
      time_range: "week",
      category: "code",
      quality: "auto",
      include_domains: ["docs.python.org", "github.com"],
      exclude_domains: ["runebook.dev"],
      language: "en-NZ",
      page: 2,
    }),
    [
      "search", "--json", "--quality", "auto", "-n", "5",
      "--time-range", "week",
      "--category", "code",
      "--lang", "en-NZ",
      "--page", "2",
      "--site", "docs.python.org", "--site", "github.com",
      "--exclude-site", "runebook.dev",
      "--", "-leading-dash query",
    ],
  );

  // Defaults omit optional flags and use fast quality.
  assert.deepEqual(
    buildZSearchArgs({ query: "hello" }),
    ["search", "--json", "--quality", "fast", "-n", "8", "--", "hello"],
  );

  assert.deepEqual(
    buildZFetchArgs({
      url: "https://example.org/doc.pdf",
      focus: "timeouts",
      pages: "1-3",
      browser: true,
      links: true,
      fresh: true,
    }),
    ["fetch", "--json", "--focus", "timeouts", "--pages", "1-3", "--browser", "--links", "--fresh", "--", "https://example.org/doc.pdf"],
  );
});

test("formatSearchOutput renders answers, dates, notes, and warnings compactly", () => {
  const text = formatSearchOutput("python taskgroup", {
    query: "python taskgroup",
    answers: ["Use asyncio.TaskGroup (Python 3.11+)"],
    search_meta: { relaxed_query: "python asyncio taskgroup", news: "applied", dated_results: 0 },
    unresponsive_engines: [{ engine: "arxiv", reason: "timeout" }],
    results: [
      {
        title: "Coroutines and Tasks",
        url: "https://docs.python.org/3/library/asyncio-task.html",
        snippet: "TaskGroup provides\nstructured concurrency.",
        published: "2026-12-18T10:00:00Z",
      },
    ],
  });
  assert.match(text, /Answer: Use asyncio\.TaskGroup/);
  assert.match(text, /Note: relaxed query to "python asyncio taskgroup"/);
  assert.match(text, /Coverage note: arxiv \(timeout\) unavailable\./);
  assert.match(text, /\[1\] Coroutines and Tasks \(2026-12-18\)/);
  assert.match(text, /TaskGroup provides structured concurrency\./);
});

test("formatFetchOutput warns on content_ok=false and truncates cleanly", () => {
  const text = formatFetchOutput(
    "https://example.org/long",
    {
      title: "Long Page",
      url: "https://example.org/long",
      fetcher_used: "browser",
      page_type: "article",
      content_ok: false,
      next_step: "Try passing --browser",
      markdown: "a".repeat(2000),
      links: [{ text: "Docs", url: "https://example.org/docs" }],
    },
    { url: "https://example.org/long", max_chars: 1000, links: true },
  );
  assert.match(text, /Fetched: Long Page \(browser, article\)/);
  assert.match(text, /Warning: content_ok=false/);
  assert.match(text, /\[truncated to 1000 of 2000 chars/);
  assert.match(text, /- \[Docs\]\(https:\/\/example\.org\/docs\)/);
});

test("webSearchExtension registers and executes web_search and web_fetch via z CLI", async () => {
  const work = await mkdtemp(join(tmpdir(), "pi-web-search-exec-"));
  const saved = {
    PI_DISCRIMEN_WEB_SEARCH: process.env.PI_DISCRIMEN_WEB_SEARCH,
    PI_DISCRIMEN_Z_BIN: process.env.PI_DISCRIMEN_Z_BIN,
    CLABTREE_API_URL: process.env.CLABTREE_API_URL,
    CLABTREE_SERVICE_TOKEN: process.env.CLABTREE_SERVICE_TOKEN,
    SEARXNG_URL: process.env.SEARXNG_URL,
    BRAVE_API_KEY: process.env.BRAVE_API_KEY,
  };
  try {
    const fakeZ = join(work, "fake-z");
    await writeFile(fakeZ, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "search") {
  console.log(JSON.stringify({
    query: args[args.length - 1],
    search_meta: { elapsed_ms: 42, quality: "fast" },
    results: [{ title: "Fake Result", url: "https://example.org/1", snippet: "Matched " + args.join(" "), published: "2026-12-19" }],
  }));
} else if (args[0] === "fetch") {
  console.log(JSON.stringify({
    title: "Fetched Title",
    url: args[args.length - 1],
    fetcher_used: "http",
    page_type: "article",
    content_ok: true,
    markdown: "# Hello from fetch\\nArgs: " + args.join(" "),
  }));
}
`);
    await chmod(fakeZ, 0o755);

    delete process.env.CLABTREE_API_URL;
    delete process.env.CLABTREE_SERVICE_TOKEN;
    delete process.env.SEARXNG_URL;
    delete process.env.BRAVE_API_KEY;
    delete process.env.PI_DISCRIMEN_WEB_SEARCH;
    process.env.PI_DISCRIMEN_Z_BIN = fakeZ;

    const tools = new Map<string, any>();
    const fakePi = { registerTool: (def: any) => tools.set(def.name, def) } as any;
    webSearchExtension(fakePi);

    assert.deepEqual([...tools.keys()].sort(), ["web_fetch", "web_search"]);

    const searchRes = await tools.get("web_search").execute("tc-1", {
      query: "test query",
      category: "code",
      max_results: 4,
    });
    assert.match(searchRes.content[0].text, /\[1\] Fake Result \(2026-12-19\)/);
    assert.match(searchRes.content[0].text, /--category code/);
    assert.equal(searchRes.details.backend, "z");

    const fetchRes = await tools.get("web_fetch").execute("tc-2", {
      url: "https://example.org/1",
      focus: "hello",
    });
    assert.match(fetchRes.content[0].text, /# Hello from fetch/);
    assert.match(fetchRes.content[0].text, /--focus hello/);
    assert.equal(fetchRes.details.content_ok, true);

    // When disabled, registers zero tools.
    process.env.PI_DISCRIMEN_WEB_SEARCH = "off";
    const disabledTools = new Map<string, any>();
    webSearchExtension({ registerTool: (def: any) => disabledTools.set(def.name, def) } as any);
    assert.equal(disabledTools.size, 0);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(work, { recursive: true, force: true });
  }
});
