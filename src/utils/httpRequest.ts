import axios, { AxiosError } from 'axios';
import type { AxiosRequestConfig, AxiosResponse, RawAxiosRequestHeaders, ResponseType } from 'axios';
import type * as http from 'node:http';
import https from 'node:https';
import * as net from 'node:net';
import type { AgentConnectOpts } from 'agent-base';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
    RequestFilteringHttpAgent,
    RequestFilteringHttpsAgent
} from 'request-filtering-agent';
import { config, getProxyUrl } from '../config.js';
import {
    assertPublicHttpUrlResolved,
    isPrivateOrLocalHostname,
    resolvePinnedPublicAddress
} from './urlSafety.js';

type BuildAxiosRequestOptions = {
    allowInsecureTls?: boolean;
    decompress?: boolean;
    headers?: RawAxiosRequestHeaders;
    maxBodyLength?: number;
    maxContentLength?: number;
    maxRedirects?: number;
    params?: unknown;
    responseType?: ResponseType;
    timeout?: number;
    tlsMaxVersion?: https.AgentOptions['maxVersion'];
    trustedStaticHost?: boolean;
    validateStatus?: AxiosRequestConfig['validateStatus'];
};

const filteringHttpAgents = new Map<string, RequestFilteringHttpAgent>();
const secureFilteringHttpsAgents = new Map<string, RequestFilteringHttpsAgent>();
const insecureFilteringHttpsAgents = new Map<string, RequestFilteringHttpsAgent>();
let insecureTrustedStaticHttpsAgent: https.Agent | null = null;
const versionBoundTrustedStaticHttpsAgents = new Map<string, https.Agent>();
const proxyAgents = new Map<string, HttpsProxyAgent<string>>();

function buildFakeIpAgentCacheKey(): string {
    return config.fakeIpCidrs.join(',');
}

// Allow configured synthetic fake-ip CIDRs through request-filtering-agent
// so TUN/no-proxy paths do not re-block addresses already declared as fake DNS results.
function buildFakeIpAllowlistOptions() {
    return config.fakeIpCidrs.length > 0 ? { allowIPAddressList: config.fakeIpCidrs } : {};
}

function getFilteringHttpAgent(): RequestFilteringHttpAgent {
    const cacheKey = buildFakeIpAgentCacheKey();
    const cached = filteringHttpAgents.get(cacheKey);
    if (cached) {
        return cached;
    }
    const agent = new RequestFilteringHttpAgent(buildFakeIpAllowlistOptions());
    filteringHttpAgents.set(cacheKey, agent);
    return agent;
}

function getFilteringHttpsAgent(allowInsecureTls: boolean): RequestFilteringHttpsAgent {
    const cacheKey = `${allowInsecureTls ? 'insecure' : 'secure'}::${buildFakeIpAgentCacheKey()}`;
    const cache = allowInsecureTls ? insecureFilteringHttpsAgents : secureFilteringHttpsAgents;
    const cached = cache.get(cacheKey);
    if (cached) {
        return cached;
    }
    const agent = new RequestFilteringHttpsAgent({
        ...buildFakeIpAllowlistOptions(),
        rejectUnauthorized: !allowInsecureTls
    });
    cache.set(cacheKey, agent);
    return agent;
}

class SsrfSafeHttpsProxyAgent extends HttpsProxyAgent<string> {
    override async connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<net.Socket> {
        if (!opts.host) {
            return super.connect(req, opts);
        }

        const originalHost = opts.host;
        const pinnedIp = await resolvePinnedPublicAddress(originalHost, 'Proxy target');
        if (!pinnedIp || pinnedIp === originalHost) {
            return super.connect(req, opts);
        }

        const nextOpts: AgentConnectOpts = opts.secureEndpoint
            ? {
                ...opts,
                host: pinnedIp,
                // Preserve original hostname for TLS SNI and certificate verification
                // when CONNECT is pinned to the validated public IP.
                servername: opts.servername ?? (net.isIP(originalHost) === 0 ? originalHost : undefined),
            }
            : {
                ...opts,
                host: pinnedIp,
            };
        return super.connect(req, nextOpts);
    }
}

function getProxyAgent(
    proxyUrl: string,
    allowInsecureTls: boolean,
    trustedStaticHost: boolean
): HttpsProxyAgent<string> {
    const cacheKey = `${proxyUrl}::${allowInsecureTls ? 'insecure' : 'secure'}::${trustedStaticHost ? 'trusted' : 'filtered'}`;
    const cachedAgent = proxyAgents.get(cacheKey);
    if (cachedAgent) {
        return cachedAgent;
    }

    const AgentCtor = trustedStaticHost ? HttpsProxyAgent : SsrfSafeHttpsProxyAgent;
    const agent = new AgentCtor(proxyUrl, {
        rejectUnauthorized: !allowInsecureTls
    });
    proxyAgents.set(cacheKey, agent);
    return agent;
}

function getInsecureTrustedStaticHttpsAgent(): https.Agent {
    if (!insecureTrustedStaticHttpsAgent) {
        insecureTrustedStaticHttpsAgent = new https.Agent({ rejectUnauthorized: false });
    }
    return insecureTrustedStaticHttpsAgent;
}

function getVersionBoundTrustedStaticHttpsAgent(
    maxVersion: NonNullable<https.AgentOptions['maxVersion']>,
    allowInsecureTls: boolean
): https.Agent {
    const cacheKey = `${maxVersion}::${allowInsecureTls ? 'insecure' : 'secure'}`;
    const cachedAgent = versionBoundTrustedStaticHttpsAgents.get(cacheKey);
    if (cachedAgent) {
        return cachedAgent;
    }

    const agent = new https.Agent({
        maxVersion,
        rejectUnauthorized: !allowInsecureTls
    });
    versionBoundTrustedStaticHttpsAgents.set(cacheKey, agent);
    return agent;
}

export function buildAxiosRequestOptions(options: BuildAxiosRequestOptions = {}): AxiosRequestConfig {
    const {
        allowInsecureTls = false,
        decompress,
        headers,
        maxBodyLength,
        maxContentLength,
        maxRedirects,
        params,
        responseType,
        timeout,
        tlsMaxVersion,
        trustedStaticHost = false,
        validateStatus
    } = options;

    const requestOptions: AxiosRequestConfig = {
        proxy: false
    };

    if (headers) {
        requestOptions.headers = headers;
    }
    if (timeout !== undefined) {
        requestOptions.timeout = timeout;
    }
    const effectiveMaxRedirects = trustedStaticHost ? 0 : maxRedirects;
    if (effectiveMaxRedirects !== undefined) {
        requestOptions.maxRedirects = effectiveMaxRedirects;
    }
    if (responseType !== undefined) {
        requestOptions.responseType = responseType;
    }
    if (maxContentLength !== undefined) {
        requestOptions.maxContentLength = maxContentLength;
    }
    if (maxBodyLength !== undefined) {
        requestOptions.maxBodyLength = maxBodyLength;
    }
    if (decompress !== undefined) {
        requestOptions.decompress = decompress;
    }
    if (validateStatus !== undefined) {
        requestOptions.validateStatus = validateStatus;
    }
    if (params !== undefined) {
        requestOptions.params = params;
    }

    // Sync-only hook (follow-redirects constraint) — catches literal-IP
    // private targets. Hostname-on-redirect in proxy mode still relies on
    // the initial-URL DNS check.
    requestOptions.beforeRedirect = (opts) => {
        const target = (opts.hostname ?? opts.host) as string | undefined;
        if (target && isPrivateOrLocalHostname(target)) {
            throw new Error('Redirect target points to a private or local network address');
        }
    };

    const effectiveProxyUrl = getProxyUrl();
    if (effectiveProxyUrl) {
        const proxyAgent = getProxyAgent(effectiveProxyUrl, allowInsecureTls, trustedStaticHost);
        requestOptions.httpAgent = proxyAgent;
        requestOptions.httpsAgent = proxyAgent;
    } else if (trustedStaticHost) {
        // 修复固定域名 axios 请求在部分网络中失败的问题：搜索/API 域名可能解析到
        // 100.64.0.0/10 这类运营商/代理地址而被 request-filtering-agent 拦截。
        // 该开关只允许用于调用方生成的固定可信 host，并强制禁用重定向，避免扩大 SSRF 面。
        if (tlsMaxVersion) {
            requestOptions.httpsAgent = getVersionBoundTrustedStaticHttpsAgent(tlsMaxVersion, allowInsecureTls);
        } else if (allowInsecureTls) {
            requestOptions.httpsAgent = getInsecureTrustedStaticHttpsAgent();
        }
    } else {
        requestOptions.httpAgent = getFilteringHttpAgent();
        requestOptions.httpsAgent = getFilteringHttpsAgent(allowInsecureTls);
    }

    return requestOptions;
}

type AxiosRequestFn = (config: AxiosRequestConfig) => Promise<AxiosResponse>;

let axiosRequestImpl: AxiosRequestFn = (config) => axios.request(config);

export function __setAxiosRequestForTests(impl?: AxiosRequestFn): void {
    axiosRequestImpl = impl ?? ((config) => axios.request(config));
}

// Manually chase redirects so we can async-DNS-resolve each hop. follow-redirects'
// beforeRedirect hook is sync, so in proxy mode (no request-filtering-agent) a
// redirect to a hostname resolving to 127.0.0.1 would otherwise slip through.
export async function requestWithSafeRedirects(
    method: 'GET' | 'HEAD',
    initialUrl: string,
    options: AxiosRequestConfig = {},
    urlLabel: string = 'Request URL'
): Promise<AxiosResponse> {
    const maxRedirects = options.maxRedirects ?? 5;
    const validateStatus = options.validateStatus ?? ((s: number) => s >= 200 && s < 300);
    let currentUrl = initialUrl;

    for (let hops = 0; hops <= maxRedirects; hops++) {
        await assertPublicHttpUrlResolved(currentUrl, hops === 0 ? urlLabel : 'Redirect target');

        const response = await axiosRequestImpl({
            ...options,
            method,
            url: currentUrl,
            maxRedirects: 0,
            // Accept 3xx here so we can inspect Location; caller's validateStatus
            // is re-applied to the final non-3xx response below.
            validateStatus: (s) => s >= 200 && s < 400,
        });

        const location = response.status >= 300 && response.status < 400
            ? response.headers?.location
            : undefined;

        if (location) {
            currentUrl = new URL(String(location), currentUrl).toString();
            continue;
        }

        if (response.request?.res && !response.request.res.responseUrl) {
            response.request.res.responseUrl = currentUrl;
        }
        if (!validateStatus(response.status)) {
            throw new AxiosError(
                `Request failed with status code ${response.status}`,
                AxiosError.ERR_BAD_RESPONSE,
                response.config,
                response.request,
                response
            );
        }
        return response;
    }

    throw new Error(`Too many redirects (max ${maxRedirects})`);
}
