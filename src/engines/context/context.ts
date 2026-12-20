import { stripVTControlCharacters } from 'node:util';
import axios from 'axios';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { SearchResult } from '../../types.js';
import { buildAxiosRequestOptions } from '../../utils/httpRequest.js';
import { isPrivateOrLocalHostname } from '../../utils/urlSafety.js';

// Context.dev's keyless search endpoint: no account or API key, up to 10 results per request, rate-limited.
const CONTEXT_SEARCH_URL = 'https://api.context.dev/v1/search';
const CONTEXT_MAX_RESULTS = 10;
const CONTEXT_MAX_QUERY_CHARACTERS = 500;
const CONTEXT_DESCRIPTION_CHARACTERS = 500;
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]+/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

type ContextHttpPost = (url: string, body: unknown, options: AxiosRequestConfig) => Promise<AxiosResponse>;

type ContextHit = {
    title?: unknown;
    url?: unknown;
    description?: unknown;
    published_at?: unknown;
};

let contextHttpPost: ContextHttpPost = (url, body, options) => axios.post(url, body, options);

export function __setContextHttpPostForTests(impl?: ContextHttpPost): void {
    contextHttpPost = impl ?? ((url, body, options) => axios.post(url, body, options));
}

function readText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function toDisplayText(value: string): string {
    return stripVTControlCharacters(value)
        .replace(CONTROL_CHARACTERS, ' ')
        .replace(LONE_SURROGATE, '\uFFFD')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncateDescription(text: string): string {
    if (text.length <= CONTEXT_DESCRIPTION_CHARACTERS) {
        return text;
    }

    let end = CONTEXT_DESCRIPTION_CHARACTERS;
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return text.slice(0, end);
}

function parseHttpResultUrl(value: unknown): URL | undefined {
    const rawUrl = readText(value);
    if (!rawUrl) {
        return undefined;
    }

    try {
        const parsed = new URL(rawUrl);
        if (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            && !parsed.username
            && !parsed.password
            && !isPrivateOrLocalHostname(parsed.hostname)
        ) {
            return parsed;
        }
    } catch {
        // Malformed upstream URLs are skipped.
    }

    return undefined;
}

function buildDescription(hit: ContextHit): string {
    const text = truncateDescription(toDisplayText(readText(hit.description)));
    const publishedAt = readText(hit.published_at);
    const timestamp = publishedAt ? Date.parse(publishedAt) : NaN;
    const date = Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : '';
    return [text, date].filter(Boolean).join(' | ');
}

function mapContextHit(hit: unknown): SearchResult | undefined {
    if (!hit || typeof hit !== 'object' || Array.isArray(hit)) {
        return undefined;
    }

    const candidate = hit as ContextHit;
    const url = parseHttpResultUrl(candidate.url);
    if (!url) {
        return undefined;
    }

    return {
        title: toDisplayText(readText(candidate.title)) || url.hostname,
        url: url.toString(),
        description: buildDescription(candidate),
        source: url.hostname,
        engine: 'context'
    };
}

export function parseContextSearchResponse(data: unknown, limit: number): SearchResult[] {
    if (limit <= 0) {
        return [];
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Context Search returned an invalid response');
    }

    const hits = (data as { results?: unknown }).results;
    if (!Array.isArray(hits)) {
        throw new Error('Context Search response is missing a results array');
    }

    const results: SearchResult[] = [];
    for (const hit of hits) {
        const result = mapContextHit(hit);
        if (!result) {
            continue;
        }
        results.push(result);
        if (results.length >= limit) {
            break;
        }
    }

    return results;
}

export async function searchContext(query: string, limit: number): Promise<SearchResult[]> {
    const queryCharacters = Array.from(query).length;
    if (queryCharacters > CONTEXT_MAX_QUERY_CHARACTERS) {
        throw new Error(`Context Search queries can be at most ${CONTEXT_MAX_QUERY_CHARACTERS} characters; this query has ${queryCharacters}. The query was not sent.`);
    }

    const normalizedLimit = Math.floor(limit);
    if (!Number.isFinite(normalizedLimit) || normalizedLimit <= 0) {
        return [];
    }

    const maxResults = Math.min(normalizedLimit, CONTEXT_MAX_RESULTS);
    const response = await contextHttpPost(CONTEXT_SEARCH_URL, { query, limit: maxResults }, buildAxiosRequestOptions({
        trustedStaticHost: true,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'open-websearch'
        },
        timeout: 15000,
        maxContentLength: 2 * 1024 * 1024
    }));

    return parseContextSearchResponse(response.data, maxResults);
}
