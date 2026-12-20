import { spawnSync } from 'node:child_process';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import {
    __setContextHttpPostForTests,
    parseContextSearchResponse,
    searchContext
} from '../engines/context/index.js';
import { runCli } from '../cli/runCli.js';
import { createOpenWebSearchRuntime } from '../runtime/createRuntime.js';

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new Error(message);
    }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
    if (actual !== expected) {
        throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
    }
}

function response(data: unknown): AxiosResponse {
    return {
        data,
        status: 200,
        statusText: 'OK',
        headers: {},
        config: { headers: {} } as AxiosResponse['config']
    };
}

function hasLoneSurrogate(value: string): boolean {
    return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

const EMOJI = '\u{1F600}';

async function testSearchRequestAndMapping(): Promise<void> {
    let requestedUrl = '';
    let requestedBody: unknown;
    let requestedOptions: AxiosRequestConfig | undefined;
    __setContextHttpPostForTests(async (url, body, options) => {
        requestedUrl = url;
        requestedBody = body;
        requestedOptions = options;
        return response({
            results: [
                {
                    url: 'https://sqlite.org/wal.html',
                    title: 'Write-Ahead Logging',
                    description: 'The write-ahead log\nmode keeps readers and writers apart.',
                    published_at: '2025-06-01T00:00:00.000Z',
                    entities: []
                },
                {
                    url: 'https://example.com/page',
                    title: '',
                    description: 'Description fallback'
                }
            ]
        });
    });

    const results = await searchContext('sqlite wal 中文', 2);
    const headers = (requestedOptions?.headers ?? {}) as Record<string, string>;

    assertEqual(requestedUrl, 'https://api.context.dev/v1/search', 'fixed keyless endpoint');
    assertEqual(JSON.stringify(requestedBody), JSON.stringify({ query: 'sqlite wal 中文', limit: 2 }), 'request body');
    assert(!('Authorization' in headers) && !('X-API-Key' in headers), 'no credential header is sent');
    assertEqual(requestedOptions?.timeout, 15000, 'request timeout');
    assertEqual(requestedOptions?.maxContentLength, 2 * 1024 * 1024, 'response size limit');
    assertEqual(requestedOptions?.maxRedirects, 0, 'fixed endpoint must not follow redirects');
    assertEqual(requestedOptions?.proxy, false, 'request should use shared proxy handling');
    assertEqual(results.length, 2, 'mapped result count');
    assertEqual(results[0].title, 'Write-Ahead Logging', 'title');
    assertEqual(results[0].url, 'https://sqlite.org/wal.html', 'url');
    assertEqual(results[0].source, 'sqlite.org', 'source');
    assertEqual(results[0].engine, 'context', 'engine name');
    assertEqual(
        results[0].description,
        'The write-ahead log mode keeps readers and writers apart. | 2025-06-01',
        'description with collapsed whitespace and publish date'
    );
    assertEqual(results[1].title, 'example.com', 'hostname title fallback');
    assertEqual(results[1].description, 'Description fallback', 'description without date');

    console.log('✓ Context request and mapping');
}

function testMalformedHitsAndInvalidResponses(): void {
    const results = parseContextSearchResponse({
        results: [
            null,
            'invalid',
            { title: 'No URL' },
            { title: 'Private', url: 'http://127.0.0.1/admin' },
            { title: 'Localhost', url: 'http://localhost:8080/' },
            { title: 'Credentials', url: 'https://user:pass@example.com/' },
            { title: 'File', url: 'file:///etc/passwd' },
            { title: 'Valid', url: 'https://example.org/a' }
        ]
    }, 10);
    assertEqual(results.length, 1, 'only the public http(s) hit survives');
    assertEqual(results[0].url, 'https://example.org/a', 'valid hit');
    assertEqual(parseContextSearchResponse({ results: [] }, 10).length, 0, 'empty results are not an error');

    for (const value of [null, [], 'invalid', {}, { results: {} }]) {
        let threw = false;
        try {
            parseContextSearchResponse(value, 10);
        } catch (error) {
            threw = error instanceof Error && error.message.includes('Context Search');
        }
        assert(threw, `invalid response should throw: ${JSON.stringify(value)}`);
    }

    console.log('✓ Context malformed hits and invalid responses');
}

async function testLimitAndErrorBehavior(): Promise<void> {
    let calls = 0;
    let seenLimit = 0;
    __setContextHttpPostForTests(async (_url, body) => {
        calls += 1;
        seenLimit = Number((body as { limit: number }).limit);
        return response({ results: [] });
    });

    assertEqual((await searchContext('zero', 0)).length, 0, 'zero-limit result');
    assertEqual(calls, 0, 'zero limit should not make a request');
    await searchContext('bounded', 25);
    assertEqual(seenLimit, 10, 'direct calls clamp limit to the keyless maximum');

    let attempts = 0;
    __setContextHttpPostForTests(async () => {
        attempts += 1;
        throw new Error('Request failed with status code 429');
    });
    let threw = false;
    try {
        await searchContext('rate limited', 5);
    } catch (error) {
        threw = error instanceof Error && error.message.includes('429');
    }
    assertEqual(attempts, 1, 'a refused keyless request is not retried');
    assert(threw, 'upstream errors propagate so the search service reports a partial failure');

    console.log('✓ Context limit and error behavior');
}

async function testDescriptionBoundary(): Promise<void> {
    __setContextHttpPostForTests(async () => response({
        results: [
            { url: 'https://example.org/boundary', title: 'Boundary', description: `${'a'.repeat(499)}${EMOJI} tail` },
            { url: 'https://example.org/fits', title: 'Fits', description: `${'a'.repeat(498)}${EMOJI} tail` }
        ]
    }));

    const [dropped, kept] = await searchContext('boundary', 2);
    assertEqual(dropped.description, 'a'.repeat(499), 'a 499-character prefix is cut before the emoji, not after its high surrogate');
    assertEqual(kept.description, `${'a'.repeat(498)}${EMOJI}`, 'a surrogate pair that fits within 500 units is kept whole');
    assert(!hasLoneSurrogate(dropped.description) && !hasLoneSurrogate(kept.description), 'no lone surrogate in descriptions');
    assertEqual(dropped.description.length, 499, 'boundary cut length');

    console.log('✓ Context description boundary keeps surrogate pairs whole');
}

async function testDisplayTextSanitizing(): Promise<void> {
    __setContextHttpPostForTests(async () => response({
        results: [{
            url: 'https://example.org/display',
            title: '\u001b[1mBold\u001b[0m title\u0007\r\n',
            description: 'First line\r\nSecond\tline with **bold**, `code`, and [link](https://example.org/a)\u001b]8;;https://evil.example\u0007 osc\u009b31m end'
        }]
    }));

    const [result] = await searchContext('display', 1);
    assertEqual(result.title, 'Bold title', 'title strips ANSI and BEL and collapses CR/LF');
    assertEqual(
        result.description,
        'First line Second line with **bold**, `code`, and [link](https://example.org/a) osc end',
        'description collapses line breaks, keeps Markdown, and strips terminal controls'
    );
    assert(!/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(result.title + result.description), 'no control characters remain');

    console.log('✓ Context display text strips terminal controls');
}

async function testCliDisplayRegression(): Promise<void> {
    __setContextHttpPostForTests(async () => response({
        results: [{
            url: 'https://example.org/display',
            title: '\u001b[1mBold\u001b[0m title\u0007\r\n',
            description: 'First line\r\nSecond\tline with **bold**, `code`, and [link](https://example.org/a)\u001b]8;;https://evil.example\u0007 osc\u009b31m end'
        }]
    }));

    const runtime = createOpenWebSearchRuntime({
        dependencies: { searchExecutors: { context: searchContext } }
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['search', 'display', '--engine', 'context', '--limit', '1'], runtime, {
        stdout: (text: string) => stdout.push(text),
        stderr: (text: string) => stderr.push(text)
    });

    const output = stdout.join('\n');
    assertEqual(code, 0, 'CLI exit code');
    assert(!/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(output), 'CLI output has no control characters');
    assert(output.includes('\n1. Bold title\n'), 'CLI prints the sanitized title');
    assert(
        output.includes('\n   First line Second line with **bold**, `code`, and [link](https://example.org/a) osc end'),
        'CLI prints the description on one line with Markdown kept'
    );

    console.log('✓ Context CLI output has no terminal controls');
}

async function testQueryCharacterCap(): Promise<void> {
    let calls = 0;
    __setContextHttpPostForTests(async () => {
        calls += 1;
        return response({ results: [] });
    });

    await searchContext('a'.repeat(499) + EMOJI, 1);
    assertEqual(calls, 1, '500 code points (501 UTF-16 units) is accepted');

    await searchContext(EMOJI.repeat(300), 1);
    assertEqual(calls, 2, '300 emoji (300 code points, 600 UTF-16 units) is accepted');

    let message = '';
    try {
        await searchContext('a'.repeat(500) + EMOJI, 1);
    } catch (error) {
        message = error instanceof Error ? error.message : String(error);
    }
    assert(message.includes('at most 500 characters') && message.includes('has 501'), `clear message for 501 code points: ${message}`);
    assertEqual(calls, 2, 'an over-long query sends no request');

    console.log('✓ Context query cap counts code points and sends no request when over the limit');
}

async function testDefaultRuntimeRegistration(): Promise<void> {
    __setContextHttpPostForTests(async () => response({
        results: [{ title: 'Registered engine', url: 'https://example.net/' }]
    }));

    const runtime = createOpenWebSearchRuntime();
    const result = await runtime.services.search.execute({
        query: 'runtime registration',
        engines: ['context'],
        limit: 1
    });

    assertEqual(result.partialFailures.length, 0, 'default runtime partial failures');
    assertEqual(result.totalResults, 1, 'default runtime result count');
    assertEqual(result.results[0].engine, 'context', 'default runtime engine registration');

    console.log('✓ Context default runtime registration');
}

function startupFor(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
    const configUrl = new URL('../config.js', import.meta.url).href;
    const result = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `const { config } = await import(${JSON.stringify(configUrl)}); process.stdout.write(config.defaultSearchEngine);`
    ], {
        encoding: 'utf8',
        env: { ...process.env, OPEN_WEBSEARCH_QUIET_STARTUP: 'true', DEFAULT_SEARCH_ENGINE: '', ALLOWED_SEARCH_ENGINES: '', ...env },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
}

function testContextNeverDefaultConfiguration(): void {
    const refused = (env: Record<string, string>, expectedMessage: string, label: string): void => {
        const result = startupFor(env);
        assert(result.status !== 0, `${label}: startup should fail closed`);
        assertEqual(result.stdout, '', `${label}: no engine should be selected`);
        assert(result.stderr.includes(expectedMessage), `${label}: expected an actionable message, got: ${result.stderr.slice(0, 500)}`);
    };
    const defaultMessage = 'DEFAULT_SEARCH_ENGINE=context is not supported';
    const allowlistMessage = 'ALLOWED_SEARCH_ENGINES allows only context';

    refused({ DEFAULT_SEARCH_ENGINE: 'context' }, defaultMessage, 'explicit default context');
    refused({ DEFAULT_SEARCH_ENGINE: 'CONTEXT' }, defaultMessage, 'explicit default in upper case');
    refused({ DEFAULT_SEARCH_ENGINE: 'context.dev' }, defaultMessage, 'explicit default alias');
    refused({ DEFAULT_SEARCH_ENGINE: 'context', ALLOWED_SEARCH_ENGINES: 'context,keenable' }, defaultMessage, 'explicit default context with a mixed allowlist');
    refused({ ALLOWED_SEARCH_ENGINES: 'context' }, allowlistMessage, 'allowlist with context only');
    refused({ ALLOWED_SEARCH_ENGINES: 'context,not-an-engine' }, allowlistMessage, 'allowlist with context and an invalid engine');
    refused({ ALLOWED_SEARCH_ENGINES: 'context.dev' }, allowlistMessage, 'allowlist with a context alias only');

    assertEqual(startupFor({}).stdout, 'bing', 'no Context configuration keeps bing as the default');
    assertEqual(startupFor({ DEFAULT_SEARCH_ENGINE: 'keenable' }).stdout, 'keenable', 'an explicit non-context default is kept');
    assertEqual(startupFor({ ALLOWED_SEARCH_ENGINES: 'bing,context' }).stdout, 'bing', 'an allowlist containing bing keeps bing as the default');
    assertEqual(startupFor({ ALLOWED_SEARCH_ENGINES: 'context,keenable' }).stdout, 'keenable', 'a mixed allowlist without a context default selects the first non-context engine');
    assertEqual(
        startupFor({ ALLOWED_SEARCH_ENGINES: 'context,keenable,not-an-engine', DEFAULT_SEARCH_ENGINE: 'bing' }).stdout,
        'keenable',
        'invalid allowlist items are ignored and the default falls back to keenable'
    );

    console.log('✓ Context default and allowlist configurations fail closed; mixed allowlists pick a non-context default');
}
async function main(): Promise<void> {
    try {
        await testSearchRequestAndMapping();
        testMalformedHitsAndInvalidResponses();
        await testLimitAndErrorBehavior();
        await testDescriptionBoundary();
        await testDisplayTextSanitizing();
        await testCliDisplayRegression();
        await testQueryCharacterCap();
        await testDefaultRuntimeRegistration();
        testContextNeverDefaultConfiguration();
        console.log('\nContext tests passed.');
    } finally {
        __setContextHttpPostForTests();
    }
}

main()
    .then(() => {
        process.exit(0);
    })
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
