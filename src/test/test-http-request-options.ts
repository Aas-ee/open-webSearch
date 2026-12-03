import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { config } from '../config.js';
import { buildAxiosRequestOptions, requestWithSafeRedirects } from '../utils/httpRequest.js';
import { __setDnsLookupForTests } from '../utils/urlSafety.js';

function assert(condition: unknown, message: string): void {
    if (!condition) {
        throw new Error(message);
    }
}

async function main(): Promise<void> {
    const originalUseProxy = config.useProxy;
    const originalProxyUrl = config.proxyUrl;
    const originalFakeIpCidrs = [...config.fakeIpCidrs];
    const originalFetchWebAllowInsecureTls = config.fetchWebAllowInsecureTls;

    try {
        config.useProxy = false;
        config.proxyUrl = 'http://127.0.0.1:7890';
        config.fakeIpCidrs = ['198.18.0.0/15'];
        config.fetchWebAllowInsecureTls = false;

        const defaultOptions = buildAxiosRequestOptions();
        assert(defaultOptions.proxy === false, 'proxy should always be disabled in axios config');
        assert(defaultOptions.httpsAgent instanceof https.Agent, 'direct https requests should use an https.Agent');
        assert((defaultOptions.httpsAgent as any).options.rejectUnauthorized === true, 'direct https agent should enforce TLS verification by default');
        assert(((defaultOptions.httpAgent as any).requestFilterOptions?.allowIPAddressList ?? []).includes('198.18.0.0/15'), 'direct http agent should allow configured fake-ip CIDRs');
        assert(((defaultOptions.httpsAgent as any).requestFilterOptions?.allowIPAddressList ?? []).includes('198.18.0.0/15'), 'direct https agent should allow configured fake-ip CIDRs');
        console.log('✅ default request options disable axios env proxy resolution');

        const trustedStaticHostOptions = buildAxiosRequestOptions({ trustedStaticHost: true });
        assert(trustedStaticHostOptions.proxy === false, 'trusted static host requests should still disable axios env proxy resolution');
        assert(!trustedStaticHostOptions.httpAgent, 'trusted static host direct requests should not use the filtering http agent');
        assert(!trustedStaticHostOptions.httpsAgent, 'trusted static host direct requests should not use the filtering https agent');
        assert(trustedStaticHostOptions.maxRedirects === 0, 'trusted static host requests should force redirects off');
        console.log('✅ trusted static host request options bypass DNS private-network filtering and force redirects off');

        const tlsBoundTrustedStaticHostOptions = buildAxiosRequestOptions({
            trustedStaticHost: true,
            tlsMaxVersion: 'TLSv1.2'
        });
        assert(tlsBoundTrustedStaticHostOptions.httpsAgent instanceof https.Agent, 'TLS-bound trusted static host requests should use a direct https agent');
        assert((tlsBoundTrustedStaticHostOptions.httpsAgent as any).options.maxVersion === 'TLSv1.2', 'TLS-bound trusted static host agent should enforce the requested maximum TLS version');
        assert((tlsBoundTrustedStaticHostOptions.httpsAgent as any).options.rejectUnauthorized === true, 'TLS-bound trusted static host agent should keep certificate verification enabled');
        console.log('✅ trusted static host TLS version bounds are explicit and secure by default');

        const trustedStaticHostWithRedirects = buildAxiosRequestOptions({ trustedStaticHost: true, maxRedirects: 5 });
        assert(trustedStaticHostWithRedirects.maxRedirects === 0, 'trusted static host requests should force redirects off even when maxRedirects is provided');
        console.log('✅ trusted static host request options force redirects off');

        const insecureTrustedStaticHostOptions = buildAxiosRequestOptions({ trustedStaticHost: true, allowInsecureTls: true });
        assert(!insecureTrustedStaticHostOptions.httpAgent, 'trusted static host insecure requests should not use the filtering http agent');
        assert(insecureTrustedStaticHostOptions.httpsAgent instanceof https.Agent, 'trusted static host insecure requests should use a direct https agent');
        assert((insecureTrustedStaticHostOptions.httpsAgent as any).options.rejectUnauthorized === false, 'trusted static host insecure requests should disable TLS verification when requested');
        assert(insecureTrustedStaticHostOptions.maxRedirects === 0, 'trusted static host insecure requests should still force redirects off');
        console.log('✅ trusted static host insecure TLS option is honored without re-enabling filtering or redirects');

        const insecureOptions = buildAxiosRequestOptions({ allowInsecureTls: true });
        assert((insecureOptions.httpsAgent as any).options.rejectUnauthorized === false, 'insecure TLS option should disable certificate verification only when requested');
        console.log('✅ insecure TLS option is opt-in');

        config.useProxy = true;
        const proxiedOptions = buildAxiosRequestOptions();
        assert(proxiedOptions.proxy === false, 'proxied requests should still disable axios env proxy resolution');
        assert(proxiedOptions.httpAgent, 'proxied requests should include an http agent');
        assert(proxiedOptions.httpsAgent, 'proxied requests should include an https agent');
        assert((proxiedOptions.httpsAgent as any).connectOpts.rejectUnauthorized === true, 'proxied agent should enforce TLS verification by default');
        console.log('✅ proxied request options use the explicit proxy agent path');

        const proxiedInsecureOptions = buildAxiosRequestOptions({ allowInsecureTls: true });
        assert((proxiedInsecureOptions.httpsAgent as any).connectOpts.rejectUnauthorized === false, 'proxied insecure TLS should be opt-in');
        console.log('✅ proxied insecure TLS remains opt-in');

        await runProxySsrfPinningTests();

        console.log('\nHTTP request options tests passed.');
    } finally {
        __setDnsLookupForTests();
        config.useProxy = originalUseProxy;
        config.proxyUrl = originalProxyUrl;
        config.fakeIpCidrs = originalFakeIpCidrs;
        config.fetchWebAllowInsecureTls = originalFetchWebAllowInsecureTls;
    }
}

async function runProxySsrfPinningTests(): Promise<void> {
    const connectTargets: string[] = [];
    const innerHostHeaders: Array<string | undefined> = [];

    const markerServer = http.createServer((req, res) => {
        innerHostHeaders.push(req.headers.host);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('PINNED_TARGET_OK');
    });
    await new Promise<void>((resolve) => markerServer.listen(0, '127.0.0.1', () => resolve()));
    const markerPort = (markerServer.address() as AddressInfo).port;

    const proxyServer = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
        connectTargets.push(req.url ?? '');
        const upstream = net.connect(markerPort, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length > 0) {
                upstream.write(head);
            }
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
        config.useProxy = true;
        config.proxyUrl = `http://127.0.0.1:${proxyPort}`;
        config.fakeIpCidrs = [];

        // 1. Proxy mode must send CONNECT <resolved-public-ip>:<port> while preserving Host header.
        __setDnsLookupForTests(async () => [{ address: '93.184.216.34' }]);
        const pinnedOpts = buildAxiosRequestOptions();
        const pinnedRes = await requestWithSafeRedirects('GET', 'http://pin-target.example/test', pinnedOpts);
        assert(pinnedRes.status === 200 && pinnedRes.data === 'PINNED_TARGET_OK', 'proxied pinned request should succeed');
        assert(connectTargets[0] === '93.184.216.34:80', `expected CONNECT to pinned IP 93.184.216.34:80, got ${connectTargets[0]}`);
        assert(innerHostHeaders[0] === 'pin-target.example', `expected Host header pin-target.example, got ${innerHostHeaders[0]}`);
        console.log('✅ proxy CONNECT pins resolved public IP while preserving Host header');

        // 2. TOCTOU / DNS rebinding between pre-flight check and socket connect must be blocked
        //    before any CONNECT request reaches the proxy.
        const countBeforeRebind = connectTargets.length;
        let lookupCall = 0;
        __setDnsLookupForTests(async () => {
            lookupCall++;
            // Call 1: pre-flight assertPublicHttpUrlResolved -> public IP
            // Call 2: connection-time resolvePinnedPublicAddress inside proxy agent -> private IP
            return lookupCall === 1
                ? [{ address: '93.184.216.34' }]
                : [{ address: '127.0.0.1' }];
        });
        let rebindBlocked = false;
        let rebindMessage = '';
        try {
            await requestWithSafeRedirects('GET', 'http://rebind.example/secret', buildAxiosRequestOptions());
        } catch (err: any) {
            rebindBlocked = true;
            rebindMessage = err?.message ?? String(err);
        }
        assert(rebindBlocked, 'DNS rebinding to private IP at proxy connect time must be blocked');
        assert(/resolves to private IP/.test(rebindMessage), `unexpected rebind error message: ${rebindMessage}`);
        assert(connectTargets.length === countBeforeRebind, 'blocked DNS rebinding must not open proxy CONNECT tunnel');
        console.log('✅ DNS rebinding between pre-flight check and proxy connect is blocked without tunneling');

        // 3. Trusted static hosts preserve normal proxy agent for engine APIs.
        const trustedOpts = buildAxiosRequestOptions({ trustedStaticHost: true });
        assert(trustedOpts.httpAgent?.constructor?.name === 'HttpsProxyAgent', 'trustedStaticHost should use base HttpsProxyAgent');
        assert(pinnedOpts.httpAgent?.constructor?.name === 'SsrfSafeHttpsProxyAgent', 'default proxied request should use SsrfSafeHttpsProxyAgent');
        console.log('✅ untrusted proxy requests enforce SsrfSafeHttpsProxyAgent while trusted static hosts keep base HttpsProxyAgent');
    } finally {
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
        await new Promise<void>((resolve) => markerServer.close(() => resolve()));
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
