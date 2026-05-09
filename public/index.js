/**
 * WebVPN URL 重写脚本 (index.js)
 *
 * 注入到每个代理页面中，负责:
 * 1. 拦截所有 <a> 点击
 * 2. 拦截 <form> 提交
 * 3. 拦截 XMLHttpRequest / fetch
 * 4. 拦截 window.open / history.pushState
 * 5. 重写 <img>/<script>/<link>/<iframe> 等资源的 src/href
 * 6. 监听 DOM 变化，自动重写新添加的元素
 * 7. 重写 CSS url() 引用
 * 8. 拦截 WebSocket / EventSource
 */
(function() {
    'use strict';

    // ── 从注入变量读取配置 ──────────────────────────
    var ENCODED1 = window._RUMP_ENCODED1 || '';
    var ENCODED2 = window._RUMP_ENCODED2 || '';
    var WEBVPN_BASE = window._RUMP_BASE || ('/webvpn/' + ENCODED1 + '/' + ENCODED2);
    var WEB_HOST = window._RUMP_WEB_HOST || '';
    var WEB_SCHEME = window._RUMP_WEB_SCHEME || 'http';
    var ORIGIN_URL = WEB_SCHEME + '://' + WEB_HOST;

    if (!ENCODED1 || !WEB_HOST) {
        console.warn('[WebVPN] 缺少配置，脚本退出');
        return;
    }

    // ── URL 判断工具 ─────────────────────────────────

    function isWebVpnUrl(url) {
        if (!url) return false;
        return url.indexOf(WEBVPN_BASE) !== -1 ||
               url.indexOf('/webvpn/' + ENCODED1) !== -1;
    }

    function isTargetHost(url) {
        if (!url) return false;
        try {
            var u = new URL(url, ORIGIN_URL);
            return u.hostname === WEB_HOST ||
                   u.hostname.endsWith('.' + WEB_HOST);
        } catch(e) { return false; }
    }

    /** localhost / 127.0.0.1 / [::1] 视为等价环回（Vite HMR 常用 localhost，解码目标常为 127.0.0.1） */
    function normalizeLoopbackHost(hostname) {
        var h = String(hostname || '').toLowerCase();
        if (h === 'localhost') return '127.0.0.1';
        return hostname;
    }

    function splitHostPort(hostPortStr) {
        var hp = String(hostPortStr || '');
        if (!hp) return { host: '', port: '' };
        if (hp.indexOf('[') === 0) return { host: hp, port: '' };
        var idx = hp.lastIndexOf(':');
        if (idx > 0 && /^\d+$/.test(hp.slice(idx + 1))) {
            return { host: hp.slice(0, idx), port: hp.slice(idx + 1) };
        }
        return { host: hp, port: '' };
    }

    /** ws(s):// 指向当前解密目标（含端口）或门户根 → 改为经 WebVPN 的同源 wss/ws */
    function rewriteWebSocketUrl(url) {
        if (!url || typeof url !== 'string') return url;
        if (!/^wss?:\/\//i.test(url)) return url;
        try {
            var u = new URL(url);
            var outProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            var pathPart = u.pathname || '/';
            if (pathPart.charAt(0) !== '/') pathPart = '/' + pathPart;

            // 已在当前隧道下
            if (pathPart.indexOf(WEBVPN_BASE + '/') === 0 || pathPart === WEBVPN_BASE) return url;

            // wss://门户域名/ 且路径尚未带 webvpn（Vite HMR 误连到站点根）
            if (u.hostname === location.hostname) {
                return outProto + '//' + location.host + WEBVPN_BASE + pathPart + u.search + u.hash;
            }

            var uh = { host: u.hostname, port: u.port || '' };
            var th = splitHostPort(WEB_HOST);
            var nh = normalizeLoopbackHost(uh.host);
            var tah = normalizeLoopbackHost(th.host);
            var portMatch = String(uh.port || '') === String(th.port || '') ||
                (!uh.port && !th.port);
            if (nh === tah && portMatch) {
                return outProto + '//' + location.host + WEBVPN_BASE + pathPart + u.search + u.hash;
            }
        } catch (e) {}
        return url;
    }

    function isSkipProtocol(url) {
        return /^(javascript|data|mailto|tel|file|blob):/i.test(url);
    }

    /** PWA manifest 经 WebVPN 重写后可能 302 到 CAS，跨域拉取会触发 CORS，故不 rewrite */
    function isManifestLink(el) {
        try {
            if (!el || el.nodeType !== 1) return false;
            if (String(el.tagName || '').toLowerCase() !== 'link') return false;
            var rel = String(el.getAttribute('rel') || '').toLowerCase();
            return rel.indexOf('manifest') !== -1;
        } catch (e) { return false; }
    }

    // ── URL 转换 ─────────────────────────────────────

    function toWebVpnUrl(url) {
        if (!url || url === '#') return url;
        if (isWebVpnUrl(url)) return url;
        if (isSkipProtocol(url)) return url;

        url = url.trim();

        // 非URL值（referrer policy、CSP指令等）→ 跳过
        if (!/^(https?:\/\/|\/\/|\/|\.\.?\/)/i.test(url)) return url;

        // 绝对URL → 全部通过代理编码（包括CDN等外部域名）
        if (/^https?:\/\//i.test(url)) {
            try {
                var au = new URL(url);
                // 代理域名自身 → 当做根路径拼到当前 webvpn base 后面
                if (au.hostname === location.hostname) {
                    if (au.pathname.indexOf('/webvpn/') !== -1) return url;
                    return WEBVPN_BASE + au.pathname + au.search + au.hash;
                }
                // 外部域名, 正常编码（即使路径含 /webvpn/ 也要编码, 防止绕过）
                var ahostEnc = '.' + au.hostname.split('').map(function(c) { return c.charCodeAt(0); }).join('.');
                var ahostB64 = btoa(ahostEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                var aschemeEnc = '.' + au.protocol.replace(':', '').split('').map(function(c) { return c.charCodeAt(0); }).join('.');
                var aschemeB64 = btoa(aschemeEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                return '/webvpn/' + ahostB64 + '/' + aschemeB64 + au.pathname + au.search + au.hash;
            } catch(e) { return url; }
        }

        // 协议相对 URL → 全部通过代理编码
        if (/^\/\//.test(url)) {
            try {
                var pu = new URL(WEB_SCHEME + ':' + url);
                // 路径中已包含 /webvpn/ → 不再嵌套编码
                if (pu.pathname.indexOf('/webvpn/') !== -1) return url;
                var phostEnc = '.' + pu.hostname.split('').map(function(c) { return c.charCodeAt(0); }).join('.');
                var phostB64 = btoa(phostEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                var pschemeEnc = '.' + WEB_SCHEME.split('').map(function(c) { return c.charCodeAt(0); }).join('.');
                var pschemeB64 = btoa(pschemeEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                return '/webvpn/' + phostB64 + '/' + pschemeB64 + pu.pathname + pu.search + pu.hash;
            } catch(e) { return url; }
        }

        // 根相对路径 (/path) — 包括CDN资源的webvpn编码
        if (url.charAt(0) === '/') {
            // 已是任意webvpn格式（含CDN域名编码）→ 防止嵌套
            if (url.indexOf('/webvpn/') !== -1) return url;
            if (url.indexOf(WEBVPN_BASE) === 0) return url;
            return WEBVPN_BASE + url;
        }

        // 相对路径 — 全部通过代理
        var basePath = location.pathname;
        if (basePath.indexOf(WEBVPN_BASE) === 0) {
            basePath = basePath.substring(WEBVPN_BASE.length) || '/';
        }
        var resolved = new URL(url, ORIGIN_URL + basePath);
        if (isTargetHost(resolved.href)) {
            return WEBVPN_BASE + resolved.pathname + resolved.search + resolved.hash;
        }
        // 解析到外部域名（如base标签的情况）→ 单独编码
        var rhostEnc = '.' + resolved.hostname.split('').map(function(c) { return c.charCodeAt(0); }).join('.');
        var rhostB64 = btoa(rhostEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        var rschemeEnc = '.' + resolved.protocol.replace(':', '').split('').map(function(c) { return c.charCodeAt(0); }).join('.');
        var rschemeB64 = btoa(rschemeEnc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return '/webvpn/' + rhostB64 + '/' + rschemeB64 + resolved.pathname + resolved.search + resolved.hash;
    }

    // ── HTML 属性重写 ────────────────────────────────

    var URL_ATTRS = {
        'a':          ['href'],
        'area':       ['href'],
        'img':        ['src', 'data-src', 'data-original', 'data-lazy-src'],
        'script':     ['src'],
        'link':       ['href'],
        'iframe':     ['src'],
        'embed':      ['src'],
        'source':     ['src', 'srcset'],
        'video':      ['src', 'poster'],
        'audio':      ['src'],
        'object':     ['data'],
        'form':       ['action'],
        'base':       ['href'],
        'input':       ['src', 'formaction'],
        'button':     ['formaction'],
        'frame':      ['src'],
        'applet':     ['codebase'],
        'html':       ['manifest']
    };

    function rewriteAttrs(el) {
        if (!el || el.nodeType !== 1) return;
        var tag = el.tagName.toLowerCase();
        var attrs = URL_ATTRS[tag];
        if (!attrs) return;

        for (var i = 0; i < attrs.length; i++) {
            var attr = attrs[i];
            if (!el.hasAttribute(attr)) continue;
            if (tag === 'link' && attr === 'href' && isManifestLink(el)) continue;
            var val = el.getAttribute(attr);
            if (!val || isWebVpnUrl(val) || isSkipProtocol(val)) continue;
            var newVal = toWebVpnUrl(val);
            if (newVal !== val) el.setAttribute(attr, newVal);
        }

        // 处理 srcset
        var srcset = el.getAttribute('srcset');
        if (srcset) {
            var parts = srcset.split(',');
            var changed = false;
            for (var j = 0; j < parts.length; j++) {
                var p = parts[j].trim();
                var si = Math.max(p.lastIndexOf(' '), p.lastIndexOf('\t'));
                var urlPart = si > 0 ? p.substring(0, si) : p;
                var desc = si > 0 ? p.substring(si) : '';
                var nu = toWebVpnUrl(urlPart.trim());
                if (nu !== urlPart.trim()) {
                    parts[j] = nu + desc;
                    changed = true;
                }
            }
            if (changed) el.setAttribute('srcset', parts.join(', '));
        }

        // 处理 style 属性中的 url()
        var style = el.getAttribute('style');
        if (style && style.indexOf('url(') !== -1) {
            var ns = rewriteCssUrls(style);
            if (ns !== style) el.setAttribute('style', ns);
        }
    }

    function rewriteCssUrls(css) {
        return css.replace(/url\s*\(\s*['"]?\s*([^'")\s]+)\s*['"]?\s*\)/gi,
            function(m, url) {
                if (isWebVpnUrl(url) || isSkipProtocol(url)) return m;
                var start = m.indexOf('(') + 1;
                return m.substring(0, start) + toWebVpnUrl(url) + m.substring(m.lastIndexOf(url) + url.length);
            });
    }

    // ── HTML字符串预重写 (innerHTML / document.write) ─

    function rewriteHtmlString(html) {
        if (typeof html !== 'string') return html;
        if (!/https?:\/\/|\/\/|src\s*=|href\s*=|url\s*\(/i.test(html)) return html;

        html = html.replace(
            /\b(src|href|action|data-src|poster|data|content|data-original|data-lazy-src|srcset|formaction|codebase|manifest)\s*=\s*["'](https?:\/\/[^"'\s<>]+?)["']/gi,
            function(m, attr, url) { return attr + '="' + toWebVpnUrl(url) + '"'; }
        );
        html = html.replace(
            /\b(src|href|action|data-src|poster|data|content|data-original|data-lazy-src|srcset|formaction|codebase|manifest)\s*=\s*["'](\/\/[^"'\s<>]+?)["']/gi,
            function(m, attr, url) { return attr + '="' + toWebVpnUrl(url) + '"'; }
        );
        html = html.replace(
            /url\s*\(\s*['"]?\s*(https?:\/\/|\/\/[^'")\s]+)\s*['"]?\s*\)/gi,
            function(m, url) { return m.replace(url, toWebVpnUrl(url)); }
        );
        html = html.replace(
            /<meta[^>]+http-equiv\s*=\s*["']refresh["'][^>]*content\s*=\s*["']([^"']+)["']/gi,
            function(m, content) { return m.replace(content, rewriteRefresh(content)); }
        );
        return html;
    }

    // ── 批量重写 ────────────────────────────────────

    function rewriteAll() {
        for (var tag in URL_ATTRS) {
            if (!URL_ATTRS.hasOwnProperty(tag)) continue;
            var els = document.querySelectorAll(tag);
            for (var i = 0; i < els.length; i++) rewriteAttrs(els[i]);
        }

        // 内联样式 (所有带 style 属性的元素)
        var styled = document.querySelectorAll('[style]');
        for (var i = 0; i < styled.length; i++) {
            var s = styled[i].getAttribute('style');
            if (s && s.indexOf('url(') !== -1) {
                var ns = rewriteCssUrls(s);
                if (ns !== s) styled[i].setAttribute('style', ns);
            }
        }

        // <style> 标签
        var styles = document.querySelectorAll('style');
        for (var i = 0; i < styles.length; i++) {
            var t = styles[i].textContent;
            if (t && t.indexOf('url(') !== -1) {
                styles[i].textContent = rewriteCssUrls(t);
            }
        }

        // Meta refresh 跳转
        var metas = document.querySelectorAll('meta[http-equiv="refresh"]');
        for (var i = 0; i < metas.length; i++) {
            var c = metas[i].getAttribute('content');
            if (c && /url\s*=/i.test(c)) {
                metas[i].setAttribute('content', rewriteRefresh(c));
            }
        }
    }

    function rewriteRefresh(content) {
        return content.replace(/url\s*=\s*(['"]?)([^'")\s]+)\1/gi,
            function(m, q, u) { return m.replace(u, toWebVpnUrl(u)); });
    }

    // ── 网络请求拦截 ────────────────────────────────

    // --- XMLHttpRequest ---
    var OrigXHR = window.XMLHttpRequest;
    var OrigXHROpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function(method, url) {
        arguments[1] = toWebVpnUrl(url);
        return OrigXHROpen.apply(this, arguments);
    };

    // --- fetch ---
    var origFetch = window.fetch;
    window.fetch = function(input, init) {
        if (typeof input === 'string') {
            input = toWebVpnUrl(input);
        } else if (input && input instanceof Request) {
            var nu = toWebVpnUrl(input.url);
            if (nu !== input.url) {
                input = new Request(nu, input);
            }
        }
        return origFetch.call(this, input, init);
    };

    // --- window.open ---
    var origOpen = window.open;
    window.open = function(url, name, features) {
        if (url && typeof url === 'string') {
            arguments[0] = toWebVpnUrl(url);
        }
        return origOpen.apply(this, arguments);
    };

    // --- history.pushState / replaceState ---
    var origPush = history.pushState;
    history.pushState = function(state, title, url) {
        if (url && typeof url === 'string') {
            arguments[2] = toWebVpnUrl(url);
        }
        return origPush.apply(this, arguments);
    };
    var origReplace = history.replaceState;
    history.replaceState = function(state, title, url) {
        if (url && typeof url === 'string') {
            arguments[2] = toWebVpnUrl(url);
        }
        return origReplace.apply(this, arguments);
    };

    // --- WebSocket（Vite HMR：localhost / 门户根 wss 需改写到 WEBVPN_BASE）---
    if (window.WebSocket) {
        var OrigWS = window.WebSocket;
        window.WebSocket = function(url, protocols) {
            if (url && typeof url === 'string') {
                url = rewriteWebSocketUrl(url);
            }
            return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
        };
        window.WebSocket.prototype = OrigWS.prototype;
    }

    // --- EventSource ---
    if (window.EventSource) {
        var OrigES = window.EventSource;
        window.EventSource = function(url, config) {
            if (url && typeof url === 'string') {
                arguments[0] = toWebVpnUrl(url);
            }
            return new OrigES(arguments[0], config);
        };
        window.EventSource.prototype = OrigES.prototype;
    }

    // --- sendBeacon ---
    if (navigator.sendBeacon) {
        var origBeacon = navigator.sendBeacon;
        navigator.sendBeacon = function(url, data) {
            return origBeacon.call(navigator, toWebVpnUrl(url), data);
        };
    }

    // ── Navigation 劫持 (location.href / replace / assign) ──

    try {
        var locAssign = Location.prototype.assign;
        Location.prototype.assign = function(url) {
            return locAssign.call(this, toWebVpnUrl(url));
        };
    } catch(e) {}

    try {
        var locReplace = Location.prototype.replace;
        Location.prototype.replace = function(url) {
            return locReplace.call(this, toWebVpnUrl(url));
        };
    } catch(e) {}

    try {
        var hrefDesc = Object.getOwnPropertyDescriptor(Location.prototype, 'href');
        if (hrefDesc && hrefDesc.set) {
            Object.defineProperty(Location.prototype, 'href', {
                get: hrefDesc.get,
                set: function(url) { hrefDesc.set.call(this, toWebVpnUrl(url + '')); },
                configurable: true
            });
        }
    } catch(e) {}

    // 劫持 Location.pathname / search / hash（SPA）。pathname 在部分浏览器不可配置，逐项尝试，失败静默跳过。
    (function() {
        function buildNewPath(newPathname) {
            if (newPathname.indexOf('/webvpn/') !== -1) return newPathname;
            if (newPathname.charAt(0) === '/') return WEBVPN_BASE + newPathname;
            var curRealPath = location.pathname;
            if (curRealPath.indexOf(WEBVPN_BASE) === 0) {
                curRealPath = curRealPath.substring(WEBVPN_BASE.length) || '/';
            }
            try {
                var resolved = new URL(newPathname, location.origin + curRealPath);
                return WEBVPN_BASE + resolved.pathname;
            } catch(e) { return newPathname; }
        }

        var pathDesc = Object.getOwnPropertyDescriptor(Location.prototype, 'pathname');
        var nativePathnameGet = pathDesc && pathDesc.get;
        if (!hrefDesc || !hrefDesc.set || !nativePathnameGet) return;

        ['pathname', 'search', 'hash'].forEach(function(prop) {
            try {
                var desc = Object.getOwnPropertyDescriptor(Location.prototype, prop);
                if (!desc || !desc.set) return;
                Object.defineProperty(Location.prototype, prop, {
                    get: prop === 'pathname' ? function() {
                        var raw = desc.get.call(this);
                        if (raw.indexOf(WEBVPN_BASE) === 0) return raw.substring(WEBVPN_BASE.length) || '/';
                        return raw;
                    } : desc.get,
                    set: function(value) {
                        var newUrl;
                        if (prop === 'pathname') {
                            newUrl = buildNewPath(value) + location.search + location.hash;
                        } else if (prop === 'search') {
                            newUrl = nativePathnameGet.call(this) + value + location.hash;
                        } else {
                            newUrl = nativePathnameGet.call(this) + location.search + value;
                        }
                        hrefDesc.set.call(this, newUrl);
                    },
                    configurable: true
                });
            } catch (e) {}
        });
    })();

    // 劫持 Location.hostname / host / port / protocol 单独赋值
    // 例如: location.hostname = 'other.com' 会导航到新域名
    ['hostname', 'host'].forEach(function(prop) {
        try {
            var desc = Object.getOwnPropertyDescriptor(Location.prototype, prop);
            if (!desc || !desc.set || !hrefDesc) return;
            Object.defineProperty(Location.prototype, prop, {
                get: desc.get,
                set: function(value) {
                    // 任何 host 变更都编码为目标域名
                    var newHost = (prop === 'host' && value.indexOf(':') !== -1)
                        ? value.split(':')[0] : value;
                    // 构建完整URL并走 webvpn
                    var fakeUrl = location.protocol + '//' + value + location.pathname + location.search + location.hash;
                    var wu = toWebVpnUrl(fakeUrl);
                    hrefDesc.set.call(this, wu);
                },
                configurable: true
            });
        } catch(e) {}
    });

    // 劫持 Navigation API (Chrome 102+ 实验性API)
    try {
        if (window.navigation && window.navigation.navigate) {
            var origNavigate = window.navigation.navigate;
            window.navigation.navigate = function(url, options) {
                if (url && typeof url === 'string') {
                    arguments[0] = toWebVpnUrl(url);
                }
                return origNavigate.apply(this, arguments);
            };
        }
    } catch(e) {}

    // ── 兜底: popstate 安全网 ────────────────────
    // history.back/forward/go 不可劫持, 检查落地 URL 是否正确
    window.addEventListener('popstate', function() {
        // 延迟到下一个 tick, 等浏览器更新完 URL
        setTimeout(function() {
            if (!isWebVpnUrl) return;
            var cur = location.pathname + location.search + location.hash;
            if (cur.indexOf(WEBVPN_BASE) !== 0 && cur !== '/go.html') {
                // URL 丢失了 webvpn 前缀 → 立即修正
                if (cur.charAt(0) === '/') {
                    location.replace(WEBVPN_BASE + cur.substring(1));
                }
            }
        }, 0);
    });
    window.addEventListener('hashchange', function() {
        setTimeout(function() {
            if (!isWebVpnUrl) return;
            var cur = location.pathname + location.search + location.hash;
            if (cur.indexOf(WEBVPN_BASE) !== 0 && cur !== '/go.html') {
                if (cur.charAt(0) === '/') {
                    location.replace(WEBVPN_BASE + cur.substring(1));
                }
            }
        }, 0);
    });

    // 劫持 form.submit() — 程序化提交不触发 submit 事件
    // 注意: form.action 返回解析后的完整URL, form.getAttribute('action') 返回原始值
    try {
        var origFormSubmit = HTMLFormElement.prototype.submit;
        HTMLFormElement.prototype.submit = function() {
            var raw = this.getAttribute('action');
            if (raw) {
                var nu = toWebVpnUrl(raw);
                if (nu !== raw) {
                    try { this.setAttribute('action', nu); } catch(e) {}
                }
            }
            return origFormSubmit.call(this);
        };
    } catch(e) {}

    // ── DOM 写入劫持 ──────────────────────────────

    // innerHTML — 先重写再插入，防止浏览器提前加载原始URL
    try {
        var innerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        if (innerDesc && innerDesc.set) {
            var origInnerSet = innerDesc.set;
            Object.defineProperty(Element.prototype, 'innerHTML', {
                set: function(html) { return origInnerSet.call(this, rewriteHtmlString(html)); },
                get: innerDesc.get,
                configurable: true
            });
        }
    } catch(e) {}

    // outerHTML
    try {
        var outerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'outerHTML');
        if (outerDesc && outerDesc.set) {
            var origOuterSet = outerDesc.set;
            Object.defineProperty(Element.prototype, 'outerHTML', {
                set: function(html) { return origOuterSet.call(this, rewriteHtmlString(html)); },
                get: outerDesc.get,
                configurable: true
            });
        }
    } catch(e) {}

    // insertAdjacentHTML
    try {
        var origInsertAdj = Element.prototype.insertAdjacentHTML;
        Element.prototype.insertAdjacentHTML = function(pos, html) {
            return origInsertAdj.call(this, pos, rewriteHtmlString(html));
        };
    } catch(e) {}

    // document.write / writeln
    try {
        var origWrite = document.write;
        document.write = function() {
            for (var i = 0; i < arguments.length; i++) {
                if (typeof arguments[i] === 'string') arguments[i] = rewriteHtmlString(arguments[i]);
            }
            return origWrite.apply(this, arguments);
        };
        var origWriteLn = document.writeln;
        document.writeln = function() {
            for (var i = 0; i < arguments.length; i++) {
                if (typeof arguments[i] === 'string') arguments[i] = rewriteHtmlString(arguments[i]);
            }
            return origWriteLn.apply(this, arguments);
        };
    } catch(e) {}

    // setAttribute
    try {
        var origSetAttr = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function(name, value) {
            if (typeof value === 'string' && value && !isSkipProtocol(value)) {
                var tag = this.tagName ? this.tagName.toLowerCase() : '';
                var attrs = URL_ATTRS[tag];
                if (attrs && attrs.indexOf(name) !== -1) {
                    if (tag === 'link' && String(name).toLowerCase() === 'href' && isManifestLink(this)) {
                        return origSetAttr.apply(this, arguments);
                    }
                    arguments[1] = toWebVpnUrl(value);
                }
            }
            return origSetAttr.apply(this, arguments);
        };
    } catch(e) {}

    // ── 属性直接赋值劫持 (img.src = / script.src = / link.href = ...) ──

    (function() {
        function hookElProp(proto, prop) {
            try {
                var desc = Object.getOwnPropertyDescriptor(proto, prop);
                if (!desc || !desc.set) return;
                var origSet = desc.set;
                Object.defineProperty(proto, prop, {
                    get: desc.get,
                    set: function(value) {
                        if (value && typeof value === 'string' && !isSkipProtocol(value)) {
                            desc.set.call(this, toWebVpnUrl(value));
                        } else {
                            desc.set.call(this, value);
                        }
                    },
                    configurable: true
                });
            } catch(e) {}
        }

        hookElProp(HTMLImageElement.prototype, 'src');
        hookElProp(HTMLImageElement.prototype, 'srcset');
        hookElProp(HTMLScriptElement.prototype, 'src');
        try {
            var linkHrefDesc = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'href');
            if (linkHrefDesc && linkHrefDesc.set) {
                Object.defineProperty(HTMLLinkElement.prototype, 'href', {
                    get: linkHrefDesc.get,
                    set: function(value) {
                        if (value && typeof value === 'string' && !isSkipProtocol(value) && !isManifestLink(this)) {
                            linkHrefDesc.set.call(this, toWebVpnUrl(value));
                        } else {
                            linkHrefDesc.set.call(this, value);
                        }
                    },
                    configurable: true
                });
            }
        } catch (e) {}
        hookElProp(HTMLIFrameElement.prototype, 'src');
        hookElProp(HTMLSourceElement.prototype, 'src');
        hookElProp(HTMLSourceElement.prototype, 'srcset');
        hookElProp(HTMLEmbedElement.prototype, 'src');
        hookElProp(HTMLVideoElement.prototype, 'poster');
        hookElProp(HTMLVideoElement.prototype, 'src');
        hookElProp(HTMLAudioElement.prototype, 'src');
        hookElProp(HTMLInputElement.prototype, 'src');
        hookElProp(HTMLInputElement.prototype, 'formAction');
        hookElProp(HTMLObjectElement.prototype, 'data');
        var aDesc = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href');
        if (!aDesc && window.HTMLAnchorElement) {
            // some browsers have href on prototype chain
            hookElProp(HTMLAnchorElement.prototype, 'href');
        }
    })();

    // ── 事件拦截 ────────────────────────────────────

    // 拦截所有 click → 确保 <a> 的 href 已被重写
    document.addEventListener('click', function(e) {
        var el = e.target;
        while (el && el.tagName !== 'A') {
            el = el.parentElement;
            if (!el || el === document.documentElement) break;
        }
        if (el && el.tagName === 'A') {
            var href = el.getAttribute('href');
            if (href && !isWebVpnUrl(href) && !isSkipProtocol(href)) {
                var nu = toWebVpnUrl(href);
                if (nu !== href) el.setAttribute('href', nu);
            }
        }
    }, true);

    // 拦截 form submit
    // 注意: 用 getAttribute('action') 取原始值, form.action 返回解析后的完整URL
    document.addEventListener('submit', function(e) {
        var form = e.target;
        if (form) {
            var raw = form.getAttribute('action');
            // 无 action 属性 → 默认提交到当前页 (已是 webvpn URL)
            if (raw) {
                var nu = toWebVpnUrl(raw);
                if (nu !== raw) {
                    form.action = nu;
                }
            }
        }
    }, true);

    // ── DOM 监听 ────────────────────────────────────

    var observer = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
            var m = mutations[i];

            // 新增节点
            if (m.addedNodes) {
                for (var j = 0; j < m.addedNodes.length; j++) {
                    var node = m.addedNodes[j];
                    if (node.nodeType === 1) {
                        rewriteAttrs(node);
                        // 递归处理子元素
                        for (var tag in URL_ATTRS) {
                            if (!URL_ATTRS.hasOwnProperty(tag)) continue;
                            var children = node.querySelectorAll ? node.querySelectorAll(tag) : [];
                            for (var k = 0; k < children.length; k++) rewriteAttrs(children[k]);
                        }
                        // 处理 style 属性
                        if (node.querySelectorAll) {
                            var styled = node.querySelectorAll('[style]');
                            for (var k = 0; k < styled.length; k++) {
                                var s = styled[k].getAttribute('style');
                                if (s && s.indexOf('url(') !== -1) {
                                    styled[k].setAttribute('style', rewriteCssUrls(s));
                                }
                            }
                            // 处理 meta refresh
                            var metas = node.querySelectorAll('meta[http-equiv="refresh"]');
                            for (var k = 0; k < metas.length; k++) {
                                var mc = metas[k].getAttribute('content');
                                if (mc && /url\s*=/i.test(mc)) {
                                    metas[k].setAttribute('content', rewriteRefresh(mc));
                                }
                            }
                        }
                    }
                }
            }

            // 属性变化
            if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
                rewriteAttrs(m.target);
                // meta refresh content 变化
                if (m.attributeName === 'content' && m.target.tagName === 'META' &&
                    m.target.getAttribute('http-equiv') === 'refresh') {
                    var mc = m.target.getAttribute('content');
                    if (mc && /url\s*=/i.test(mc)) {
                        m.target.setAttribute('content', rewriteRefresh(mc));
                    }
                }
            }
        }
    });

    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'href', 'action', 'data-src', 'data-href',
                           'poster', 'data', 'data-original', 'data-lazy-src',
                           'srcset', 'style', 'formaction', 'codebase', 'manifest',
                           'content']
    });

    // ── 初始化 ──────────────────────────────────────

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', rewriteAll);
    } else {
        rewriteAll();
    }

    console.log('[WebVPN] URL 重写脚本已注入 | 目标: ' + WEB_HOST);
})();
