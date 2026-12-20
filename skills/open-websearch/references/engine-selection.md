# Engine Selection

Engine choice is heuristic, not mandatory. If a preferred engine is unavailable, restricted, or clearly low quality for the current query, switch to a better available engine.

## Broad public web search

- Prefer `startpage` for general English-language discovery.
- Use `bing` when Startpage is insufficient or when a second broad engine is useful.

## Chinese-language or China-hosted sources

- Use `baidu` for broad Chinese web discovery.
- Use `csdn` for developer blog content and tutorial-style posts.
- Use `juejin` for Chinese developer posts and frontend/backend engineering topics.

## Community discussions

- Use `hackernews` for Hacker News stories and technology-community discussions. Results link to the submitted page when available and otherwise to the Hacker News discussion.
- Use `keenable` for general web search through Keenable's keyless public API. It calls an API instead of scraping a results page, so it is not affected by anti-bot pages; the public tier is rate limited per IP.
- Use `context` only for trials and your own interactive session. Context.dev's keyless tier is not for production traffic, so it is never the default. It returns up to 10 results per query, calls an API instead of scraping, and is rate-limited. Select it per request with `--engine context` (CLI) or `engines: ["context"]` (MCP). Unsupported settings: `DEFAULT_SEARCH_ENGINE=context`, and an `ALLOWED_SEARCH_ENGINES` list that contains only context. The server refuses to start with a configuration error. A mixed list such as `context,keenable` is supported: the default becomes the first allowed engine that is not context.

## Context example

For a trial from a built checkout of this repository, with network access and no API key. Keyless Context.dev requests are for trials and an agent's own session, not production traffic:

```bash
node build/index.js search "sqlite wal mode" --engine context --limit 3
```

## Source-specific retrieval

- Use `fetchGithubReadme` for GitHub repositories.
- Use `fetchWebContent` for a specific article, doc page, or Markdown URL.

## Failure handling

- If `bing` returns verification or anti-bot pages, prefer `SEARCH_MODE=auto` or switch engines.
- If a page fetch fails due to network restrictions, check proxy configuration.
- If the request leg of `fetchWebContent` fails on a broken certificate chain, only then consider `FETCH_WEB_INSECURE_TLS=true`; it does not affect Playwright browser navigation.
