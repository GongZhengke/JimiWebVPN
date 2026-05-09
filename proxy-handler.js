/**
 * proxy-handler.js - WebVPN 核心代理模块
 *
 * 功能:
 * 1. 解码 WebVPN URL，还原目标站点
 * 2. 向目标站点发起请求
 * 3. 对 HTML 注入 URL 重写脚本
 * 4. 改写 HTML/CSS/JS 中的 URL
 * 5. 处理压缩、编码、二进制内容直传
 */

const https = require('https');
const http = require('http');
const zlib = require('zlib');

// ── 工具函数 ──────────────────────────────────────────

/** 解码 WebVPN URL 的 encoded1/encoded2 参数 */
function decodeTarget(encoded1, encoded2) {
    try {
        const fixBase64 = (s) => s.replace(/-/g, '+').replace(/_/g, '/');

        const hostRaw = Buffer.from(fixBase64(encoded1), 'base64').toString('utf-8');
        const host = hostRaw.replace(/^\./, '').split('.')
            .map(n => String.fromCharCode(parseInt(n))).join('');

        const schemeRaw = Buffer.from(fixBase64(encoded2), 'base64').toString('utf-8');
        const scheme = schemeRaw.replace(/^\./, '').split('.')
            .map(n => String.fromCharCode(parseInt(n))).join('');

        return { host, scheme: scheme || 'http' };
    } catch (e) {
        return null;
    }
}

function isHtml(ct)   { return ct && /text\/html/i.test(ct); }
function isCss(ct)    { return ct && /text\/css/i.test(ct); }
function isJs(ct)     { return ct && /(javascript|ecmascript)/i.test(ct); }
function needsBuffer(ct) { return isHtml(ct) || isCss(ct) || isJs(ct); }

const HOP_HEADERS = new Set([
    'host', 'connection', 'transfer-encoding', 'keep-alive',
    'proxy-authenticate', 'proxy-authorization', 'te', 'trailers',
    'upgrade', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'
]);

const STRIP_RES_HEADERS = new Set([
    'content-security-policy', 'x-frame-options',
    'x-content-type-options', 'strict-transport-security',
    'content-security-policy-report-only'
]);

/** MiWiFi 等脚本请求云端 res_stat 下的 GIF 埋点；经 WebVPN 常编码到无效主机 → 404。旁路返回 1×1 透明 GIF。 */
const BEACON_GIF_1X1 = Buffer.from(
    'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    'base64'
);

function isResStatBeaconPath(pathPart) {
    const p = String(pathPart || '').split('?')[0];
    return /^\/res_stat\/(track|click)\.gif$/i.test(p);
}

function respondResStatBeacon(req, res) {
    const method = req.method.toUpperCase();
    const headers = {
        'Content-Type': 'image/gif',
        'Content-Length': String(BEACON_GIF_1X1.length),
        'Cache-Control': 'no-store'
    };
    if (method === 'HEAD') {
        res.writeHead(200, headers);
        return res.end();
    }
    if (method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
        return res.end('Method Not Allowed');
    }
    res.writeHead(200, headers);
    return res.end(BEACON_GIF_1X1);
}

// ── URL 重写 ──────────────────────────────────────────

function rewriteHtml(html, host, scheme, encoded1, encoded2) {
    const BASE = `/webvpn/${encoded1}/${encoded2}`;
    const preservedManifest = [];
    html = html.replace(/<link\b[^>]*\brel\s*=\s*["'][^"']*manifest[^"']*["'][^>]*>/gi, (tag) => {
        const idx = preservedManifest.length;
        preservedManifest.push(tag);
        return `__WEBVPN_MANIFEST_PH_${idx}__`;
    });

    // 将任意URL编码为 WebVPN 格式
    function encodeUrl(urlStr) {
        try {
            const u = new URL(urlStr);
            // 路径中已包含 /webvpn/（如跨站webvpn链接）→ 不再嵌套编码
            if (u.pathname.indexOf('/webvpn/') !== -1) return null;
            const hostEnc = '.' + u.hostname.split('').map(c => c.charCodeAt(0)).join('.');
            const hostB64 = Buffer.from(hostEnc).toString('base64')
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            const schemeEnc = '.' + u.protocol.replace(':', '').split('').map(c => c.charCodeAt(0)).join('.');
            const schemeB64 = Buffer.from(schemeEnc).toString('base64')
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            return `/webvpn/${hostB64}/${schemeB64}${u.pathname}${u.search}${u.hash}`;
        } catch (e) { return null; }
    }

    // 1. 替换所有绝对URL (https?://) — 包括CDN等外部域名
    html = html.replace(
        /(href|src|action|data-src|poster|data|content|data-original|data-lazy-src|srcset)\s*=\s*["'](https?:\/\/[^"'\s<>]+?)["']/gi,
        (match, attr, url) => {
            const encoded = encodeUrl(url);
            return encoded ? `${attr}="${encoded}"` : match;
        }
    );

    // 2. 替换协议相对URL (//host/path) — 全部走代理
    html = html.replace(
        /(href|src|action|data-src|poster|data|content|data-original|data-lazy-src)\s*=\s*["'](\/\/[^"'\s<>]+?)["']/gi,
        (match, attr, url) => {
            const encoded = encodeUrl(scheme + ':' + url);
            return encoded ? `${attr}="${encoded}"` : match;
        }
    );

    // 3. 替换根相对路径 (/path — 跳过已是 /webvpn/ 或 // 的)
    html = html.replace(
        /(href|src|action|data-src|poster|data|content|data-original|data-lazy-src)\s*=\s*["'](\/[^"'\s<>]*?)["']/gi,
        (match, attr, path) => {
            if (path.startsWith('/webvpn/') || path.startsWith('//')) return match;
            return `${attr}="${BASE}${path}"`;
        }
    );

    // 4. 替换CSS url()中的引用
    html = html.replace(
        /url\s*\(\s*["']?\s*([^"'\s)]+)\s*["']?\s*\)/gi,
        (m, url) => {
            if (url.startsWith('/webvpn/') || /^(data|blob):/i.test(url)) return m;
            if (/^https?:\/\//i.test(url) || /^\/\//.test(url)) {
                const full = /^\/\//.test(url) ? scheme + ':' + url : url;
                const encoded = encodeUrl(full);
                if (encoded) {
                    const start = m.indexOf('(') + 1;
                    return m.substring(0, start) + encoded + m.substring(m.lastIndexOf(url) + url.length);
                }
                return m;
            }
            if (url.charAt(0) === '/') {
                const start = m.indexOf('(') + 1;
                return m.substring(0, start) + BASE + url + m.substring(m.lastIndexOf(url) + url.length);
            }
            return m;
        }
    );

    preservedManifest.forEach((tag, idx) => {
        html = html.split(`__WEBVPN_MANIFEST_PH_${idx}__`).join(tag);
    });

    return html;
}

function injectScript(html, host, scheme, encoded1, encoded2) {
    const BASE = `/webvpn/${encoded1}/${encoded2}`;

    // <base> 标签：让所有相对URL解析为 webvpn 路径
    // Vue Router 也会自动读取 <base> 来剥离 location.pathname 的前缀
    const baseTag = `<base href="${BASE}/">`;

    const script = `
<script type="text/javascript">
 var _RUMP_SCHEME = "${scheme || 'http'}";
 var _RUMP_HOST = window.location.host;
 var _RUMP_WEB_SCHEME = "${scheme || 'http'}";
 var _RUMP_WEB_HOST = "${host}";
 var _RUMP_MODE = 2;
 var _RUMP_ENCODED1 = "${encoded1}";
 var _RUMP_ENCODED2 = "${encoded2}";
 var _RUMP_BASE = "${BASE}";
</script>
<script type="text/javascript" src="/index.js?version=250511"></script>`;

    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, '$&' + baseTag + script);
    }
    if (/<html[^>]*>/i.test(html)) {
        return html.replace(/<html[^>]*>/i, '$&<head>' + baseTag + script + '</head>');
    }
    return '<html><head>' + baseTag + script + '</head><body>' + html + '</body></html>';
}

function rewriteCss(css, encoded1, encoded2) {
    const BASE = `/webvpn/${encoded1}/${encoded2}`;

    function encodeUrl(urlStr) {
        try {
            const u = new URL(urlStr);
            if (u.pathname.indexOf('/webvpn/') !== -1) return null;
            const hostEnc = '.' + u.hostname.split('').map(c => c.charCodeAt(0)).join('.');
            const hostB64 = Buffer.from(hostEnc).toString('base64')
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            const schemeEnc = '.' + u.protocol.replace(':', '').split('').map(c => c.charCodeAt(0)).join('.');
            const schemeB64 = Buffer.from(schemeEnc).toString('base64')
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            return `/webvpn/${hostB64}/${schemeB64}${u.pathname}${u.search}${u.hash}`;
        } catch (e) { return null; }
    }

    return css.replace(/url\s*\(\s*["']?\s*([^"'\s)]+)\s*["']?\s*\)/gi,
        (m, url) => {
            if (url.startsWith('/webvpn/') || /^(data|blob):/i.test(url)) return m;
            if (/^https?:\/\//i.test(url)) {
                const encoded = encodeUrl(url);
                return encoded ? `url(${encoded})` : m;
            }
            if (/^\/\//.test(url)) {
                const encoded = encodeUrl('http:' + url);
                return encoded ? `url(${encoded})` : m;
            }
            if (url.charAt(0) === '/') return `url(${BASE}${url})`;
            return m;
        });
}

// ── 请求体收集 ────────────────────────────────────────

function collectBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

/** Chrome 等浏览器禁止 ES module / import() 在加载过程中跟随 HTTP 重定向，需在服务端跟随后再 200 返回 */
function shouldServerFollowRedirects(req, pathnameWithQuery) {
    const pathname = String(pathnameWithQuery || '').split('?')[0];
    if (/\.(js|mjs|cjs|css|json|wasm|map)$/i.test(pathname)) return true;
    // Vite 开发服务器：无扩展名的 /@vite/client、/@fs/ 等
    if (/^\/@(?:vite|fs|id)\b/.test(pathname)) return true;
    const dest = (req.headers['sec-fetch-dest'] || '').toLowerCase();
    if (dest === 'script' || dest === 'style') return true;
    return false;
}

function resolveRedirectLocation(loc, baseUrl) {
    try {
        return new URL(loc, baseUrl).href;
    } catch (e) {
        return null;
    }
}

function rewriteLocationHeaderForWebvpn(loc, encoded1, encoded2) {
    try {
        const lu = new URL(loc);
        const lhEnc = '.' + lu.hostname.split('').map(c => c.charCodeAt(0)).join('.');
        const lhB64 = Buffer.from(lhEnc).toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const lsEnc = '.' + lu.protocol.replace(':', '').split('').map(c => c.charCodeAt(0)).join('.');
        const lsB64 = Buffer.from(lsEnc).toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return `/webvpn/${lhB64}/${lsB64}${lu.pathname}${lu.search}${lu.hash}`;
    } catch (e) {
        return loc.startsWith('/') ? `/webvpn/${encoded1}/${encoded2}${loc}` : loc;
    }
}

function sendRedirectToClient(res, proxyRes, loc, encoded1, encoded2) {
    const rh = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (STRIP_RES_HEADERS.has(k.toLowerCase())) continue;
        if (k.toLowerCase() === 'location') {
            rh[k] = rewriteLocationHeaderForWebvpn(loc, encoded1, encoded2);
        } else {
            rh[k] = v;
        }
    }
    applySetCookieWebvpnPrefix(rh, encoded1, encoded2);
    res.writeHead(proxyRes.statusCode, rh);
    res.end();
}

function buildForwardHeaders(req, parsedUrl) {
    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
        if (HOP_HEADERS.has(k.toLowerCase())) continue;
        fwdHeaders[k] = v;
    }
    fwdHeaders['host'] = parsedUrl.host;
    fwdHeaders['accept-encoding'] = 'gzip, deflate';
    if (fwdHeaders['referer'] && fwdHeaders['referer'].indexOf('/webvpn/') !== -1) {
        delete fwdHeaders['referer'];
    }
    return fwdHeaders;
}

/**
 * LuCI 等设备返回 Path=/cgi-bin/... 或 Domain=内网主机名；在 WebVPN 下浏览器真实路径为
 * /webvpn/e1/e2/...，会导致 Cookie 不发，AJAX 拿到 HTML 登录页而非 JSON。
 */
function rewriteSetCookieForWebvpn(cookieVal, vpnBasePrefix) {
    if (!cookieVal || typeof cookieVal !== 'string') return cookieVal;
    let s = cookieVal.replace(/\s*;\s*Domain\s*=\s*[^;]*/gi, '');
    const prefix = vpnBasePrefix.endsWith('/') ? vpnBasePrefix.slice(0, -1) : vpnBasePrefix;
    if (/\bPath\s*=/i.test(s)) {
        s = s.replace(/\bPath\s*=\s*([^;]*)/gi, (_, raw) => {
            let p = String(raw || '').trim();
            if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith('\'') && p.endsWith('\''))) {
                p = p.slice(1, -1);
            }
            if (!p || p === '/') return 'Path=' + prefix + '/';
            if (!p.startsWith('/')) p = '/' + p;
            return 'Path=' + prefix + p;
        });
    } else {
        s = s + '; Path=' + prefix + '/';
    }
    return s;
}

function applySetCookieWebvpnPrefix(headers, encoded1, encoded2) {
    const vpnBase = `/webvpn/${encoded1}/${encoded2}`;
    const raw = headers['set-cookie'];
    if (!raw) return;
    if (Array.isArray(raw)) {
        headers['set-cookie'] = raw.map((c) => rewriteSetCookieForWebvpn(c, vpnBase));
    } else {
        headers['set-cookie'] = rewriteSetCookieForWebvpn(raw, vpnBase);
    }
}

function finalizeBufferedOrPipe(proxyRes, res, host, scheme, encoded1, encoded2) {
    const ct = proxyRes.headers['content-type'] || '';
    const ce = proxyRes.headers['content-encoding'] || '';

    const resHeaders = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (STRIP_RES_HEADERS.has(lk)) continue;
        if (needsBuffer(ct) && (lk === 'content-length' || lk === 'content-encoding')) continue;
        resHeaders[k] = v;
    }
    applySetCookieWebvpnPrefix(resHeaders, encoded1, encoded2);

    if (needsBuffer(ct)) {
        const chunks = [];
        proxyRes.on('data', c => chunks.push(c));
        proxyRes.on('end', () => {
            let body = Buffer.concat(chunks);

            try {
                if (ce.includes('gzip')) body = zlib.gunzipSync(body);
                else if (ce.includes('deflate')) body = zlib.inflateSync(body);
            } catch (e) { /* 保持原样 */ }

            let content = body.toString('utf-8');

            if (isHtml(ct)) {
                content = rewriteHtml(content, host, scheme, encoded1, encoded2);
                content = injectScript(content, host, scheme, encoded1, encoded2);
            } else if (isCss(ct)) {
                content = rewriteCss(content, encoded1, encoded2);
            }

            resHeaders['content-length'] = String(Buffer.byteLength(content, 'utf-8'));
            res.writeHead(proxyRes.statusCode, resHeaders);
            res.end(content);
        });
        proxyRes.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<h2>读取上游响应失败</h2>');
            }
        });
    } else {
        res.writeHead(proxyRes.statusCode, resHeaders);
        proxyRes.pipe(res);
    }
}

// ── 主代理函数 ────────────────────────────────────────

async function proxyRequest(req, res) {
    const { encoded1, encoded2 } = req.params;
    let subPath = req.params[0] || '';

    // 保留查询参数
    const qIdx = req.url.indexOf('?');
    if (qIdx !== -1 && subPath.indexOf('?') === -1) {
        subPath += req.url.substring(qIdx);
    }

    const target = decodeTarget(encoded1, encoded2);
    if (!target) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<h2>无效的 WebVPN URL</h2><p><a href="/go.html">返回</a></p>');
    }

    const { host, scheme } = target;
    const pathPart = subPath.startsWith('/') ? subPath : '/' + subPath;

    if (isResStatBeaconPath(pathPart)) {
        return respondResStatBeacon(req, res);
    }

    const targetUrl = `${scheme}://${host}${pathPart}`;

    console.log(`[Proxy] ${req.method} ${targetUrl}`);

    let parsed;
    try { parsed = new URL(targetUrl); }
    catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<h2>URL 解析失败</h2><p>${targetUrl}</p><p>${e.message}</p>`);
    }

    let reqBody = null;
    if (['POST', 'PUT', 'PATCH'].includes(req.method.toUpperCase())) {
        reqBody = await collectBody(req);
    }

    const methodUpper = req.method.toUpperCase();
    if (shouldServerFollowRedirects(req, pathPart) && (methodUpper === 'GET' || methodUpper === 'HEAD')) {
        const maxHops = 10;
        let currentUrl = targetUrl;

        const upstreamOnce = (fullUrl) => new Promise((resolve, reject) => {
            let p;
            try {
                p = new URL(fullUrl);
            } catch (err) {
                return reject(err);
            }
            const mod = p.protocol === 'https:' ? https : http;
            const fwd = buildForwardHeaders(req, p);
            const opts = {
                hostname: p.hostname,
                port: p.port || (p.protocol === 'https:' ? 443 : 80),
                path: p.pathname + p.search,
                method: req.method,
                headers: fwd,
                rejectUnauthorized: false,
                timeout: 30000
            };
            const pr = mod.request(opts, resolve);
            pr.on('error', reject);
            pr.on('timeout', () => {
                pr.destroy();
                reject(new Error('timeout'));
            });
            pr.end();
        });

        try {
            for (let hop = 0; hop < maxHops; hop++) {
                const proxyRes = await upstreamOnce(currentUrl);

                if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode)) {
                    const loc = proxyRes.headers['location'];
                    if (!loc) {
                        proxyRes.resume();
                        res.writeHead(proxyRes.statusCode);
                        return res.end();
                    }

                    const nextUrl = resolveRedirectLocation(loc, currentUrl);
                    if (!nextUrl) {
                        proxyRes.resume();
                        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
                        return res.end('<h2>无效的重定向 Location</h2>');
                    }

                    let nextPath;
                    try {
                        nextPath = new URL(nextUrl).pathname;
                    } catch (err) {
                        proxyRes.resume();
                        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
                        return res.end('<h2>URL 解析失败</h2>');
                    }

                    const followNext = shouldServerFollowRedirects(req, nextPath);

                    if (followNext && hop < maxHops - 1) {
                        proxyRes.resume();
                        currentUrl = nextUrl;
                        continue;
                    }

                    sendRedirectToClient(res, proxyRes, loc, encoded1, encoded2);
                    proxyRes.resume();
                    return;
                }

                finalizeBufferedOrPipe(proxyRes, res, host, scheme, encoded1, encoded2);
                return;
            }

            res.writeHead(508, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end('<h2>重定向次数过多</h2>');
        } catch (err) {
            console.error(`[Proxy Error] ${targetUrl} → ${err.message}`);
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>代理请求失败</h2><p>目标: ${targetUrl}</p><p>错误: ${err.message}</p><p><a href="/go.html">返回</a></p>`);
            }
        }
        return;
    }

    const client = scheme === 'https' ? https : http;
    const fwdHeaders = buildForwardHeaders(req, parsed);
    const options = {
        hostname: parsed.hostname,
        port: parsed.port || (scheme === 'https' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers: fwdHeaders,
        rejectUnauthorized: false,
        timeout: 30000
    };
    if (reqBody) options.headers['content-length'] = String(reqBody.length);

    const proxyReq = client.request(options, (proxyRes) => {
        if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode)) {
            const loc = proxyRes.headers['location'];
            if (loc) {
                sendRedirectToClient(res, proxyRes, loc, encoded1, encoded2);
                proxyRes.resume();
                return;
            }
        }

        finalizeBufferedOrPipe(proxyRes, res, host, scheme, encoded1, encoded2);
    });

    proxyReq.on('error', (err) => {
        console.error(`[Proxy Error] ${targetUrl} → ${err.message}`);
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<h2>代理请求失败</h2><p>目标: ${targetUrl}</p><p>错误: ${err.message}</p><p><a href="/go.html">返回</a></p>`);
        }
    });

    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent) {
            res.writeHead(504, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<h2>请求超时</h2><p>目标: ${targetUrl}</p><p><a href="/go.html">返回</a></p>`);
        }
    });

    if (reqBody) proxyReq.write(reqBody);
    proxyReq.end();
}

module.exports = { proxyRequest, decodeTarget };
