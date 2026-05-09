/**
 * WebVPN Server - CAS 统一认证 + 应用导航 + 反向代理
 *
 * 路由结构:
 *   /cas/callback — CAS 登录回调（公开）
 *   /logout       — 退出登录
 *   /dashboard    — 应用导航首页（需登录）
 *   /admin        — 管理员面板（需管理员）
 *   /webvpn/*     — 反向代理（需登录）
 *   /api/*        — 数据接口（根据类型控制权限）
 */

const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const https = require('https');
const Database = require('better-sqlite3');
const { proxyRequest } = require('./proxy-handler');

// ── 配置 ────────────────────────────────────────────
const PORT        = process.env.PORT || 3001;
const CAS_SERVER  = process.env.CAS_SERVER  || 'https://cas.xxxx.edu.cn/cas'; // 请将 xxxx 替换为实际的 CAS 服务器地址
const SERVICE_URL = process.env.SERVICE_URL || 'http://127.0.0.1:3001'; // 请将 127.0.0.1:3001 替换为实际的门户地址
const CALLBACK    = '/cas/callback';
const ADMIN_LIST  = (process.env.ADMIN_USERS || 'admin').split(',');
const DATA_DIR    = path.join(__dirname, 'data');
const APPS_FILE   = path.join(DATA_DIR, 'apps.json');
const DB_FILE     = path.join(DATA_DIR, 'webvpn.db');
/** 本地开发免 CAS：将 CAS_ENABLED 设为 false / 0 / no / off（大小写不敏感）；未设置或其它值视为启用 CAS */
const _casEnv = String(process.env.CAS_ENABLED ?? 'no').trim().toLowerCase();
const CAS_ENABLED = !['false', '0', 'no', 'off'].includes(_casEnv);

const app = express();
app.set('trust proxy', 1);

// ── Session ─────────────────────────────────────────
app.use(session({
    secret: 'webvpn-cas-' + (process.env.SESSION_SECRET || Math.random().toString(36)),
    resave: false,
    saveUninitialized: false,
    cookie: { secure: 'auto', sameSite: 'lax', httpOnly: true, maxAge: 8 * 60 * 60 * 1000 }
}));

app.use(express.json());

// ── SQLite 数据层 ───────────────────────────────────
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDb() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            icon TEXT DEFAULT '',
            sort INTEGER DEFAULT 99
        );
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS apps (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            url TEXT NOT NULL,
            icon TEXT DEFAULT '',
            category_id TEXT,
            sort INTEGER DEFAULT 99,
            desc TEXT DEFAULT '',
            FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
        );
    `);
}
function uid() { return 'id_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }
function isAdmin(req) { if (!CAS_ENABLED) return true; return req.session.casUser && ADMIN_LIST.includes(req.session.casUser); }
function hasEmoji(text) {
    if (!text) return false;
    return /[\p{Extended_Pictographic}\uFE0F]/u.test(String(text));
}
function sanitizeIcon(icon) {
    const v = String(icon || '').trim();
    if (!v || hasEmoji(v)) return '';
    return v;
}
function normalizeAppsData(data) {
    const out = { categories: [], apps: [] };
    out.categories = (data.categories || []).map((c) => ({
        id: c.id,
        name: c.name,
        icon: sanitizeIcon(c.icon),
        sort: Number(c.sort || 99)
    }));
    out.apps = (data.apps || []).map((a) => ({
        id: a.id,
        name: a.name,
        url: a.url,
        icon: sanitizeIcon(a.icon),
        categoryId: a.categoryId,
        sort: Number(a.sort || 99),
        desc: a.desc || ''
    }));
    return out;
}
function allDataFromDb() {
    const categories = db.prepare('SELECT id, name, icon, sort FROM categories ORDER BY sort ASC, rowid ASC').all();
    const apps = db.prepare(`
        SELECT id, name, url, icon, category_id AS categoryId, sort, desc
        FROM apps
        ORDER BY sort ASC, rowid ASC
    `).all();
    return normalizeAppsData({ categories, apps });
}
function replaceAllDataInDb(payload) {
    const data = normalizeAppsData(payload);
    const tx = db.transaction((d) => {
        db.prepare('DELETE FROM apps').run();
        db.prepare('DELETE FROM categories').run();
        const insertCategory = db.prepare('INSERT INTO categories (id, name, icon, sort) VALUES (?, ?, ?, ?)');
        const insertApp = db.prepare('INSERT INTO apps (id, name, url, icon, category_id, sort, desc) VALUES (?, ?, ?, ?, ?, ?, ?)');
        d.categories.forEach((c) => insertCategory.run(c.id || uid(), c.name || '', c.icon || '', Number(c.sort || 99)));
        d.apps.forEach((a) => insertApp.run(
            a.id || uid(),
            a.name || '',
            a.url || '',
            a.icon || '',
            a.categoryId || null,
            Number(a.sort || 99),
            a.desc || ''
        ));
    });
    tx(data);
}
function migrateJsonIfNeeded() {
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n +
        db.prepare('SELECT COUNT(*) AS n FROM apps').get().n;
    if (cnt > 0 || !fs.existsSync(APPS_FILE)) return;
    try {
        const old = JSON.parse(fs.readFileSync(APPS_FILE, 'utf-8'));
        replaceAllDataInDb(old);
        console.log('[DB] 已从 data/apps.json 迁移到 SQLite');
    } catch (e) {
        console.error('[DB] 迁移 apps.json 失败:', e.message);
    }
}
function getRequestBaseUrl(req) {
    const forwardedProto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim();
    const forwardedHost = (req.headers['x-forwarded-host'] || '').toString().split(',')[0].trim();
    const proto = forwardedProto || req.protocol || 'https';
    const host = forwardedHost || req.get('host');
    if (!host) return SERVICE_URL;
    return `${proto}://${host}`;
}
function getCasService(req) {
    const base = getRequestBaseUrl(req);
    return base + CALLBACK;
}
initDb();
migrateJsonIfNeeded();

// ── CAS 票据验证 ────────────────────────────────────
function validateCasTicket(service, ticket) {
    const endpoints = ['/serviceValidate', '/p3/serviceValidate', '/proxyValidate'];
    const parseCasResponse = (body) => {
        const userMatch =
            body.match(/<cas:user>\s*([^<\r\n]+?)\s*<\/cas:user>/i) ||
            body.match(/<user>\s*([^<\r\n]+?)\s*<\/user>/i) ||
            body.match(/<([a-z0-9_]+):user>\s*([^<\r\n]+?)\s*<\/\1:user>/i) ||
            body.match(/<[^>]*\buser\b[^>]*>\s*([^<\r\n]+?)\s*<\/[^>]*\buser\b[^>]*>/i);
        if (userMatch) {
            const userValue = (userMatch[2] || userMatch[1] || '').trim();
            if (userValue) return { ok: true, user: userValue, raw: body };
        }
        const usernameMatch =
            body.match(/<cas:username>\s*([^<\r\n]+?)\s*<\/cas:username>/i) ||
            body.match(/<([a-z0-9_]+):username>\s*([^<\r\n]+?)\s*<\/\1:username>/i);
        if (usernameMatch) {
            const usernameValue = (usernameMatch[2] || usernameMatch[1] || '').trim();
            if (usernameValue) return { ok: true, user: usernameValue, raw: body };
        }
        const failMatch =
            body.match(/<cas:authenticationFailure[^>]*>([\s\S]*?)<\/cas:authenticationFailure>/i) ||
            body.match(/<authenticationFailure[^>]*>([\s\S]*?)<\/authenticationFailure>/i);
        return { ok: false, user: null, error: failMatch ? failMatch[1].trim() : 'CAS 返回中未找到 user', raw: body };
    };

    const requestValidate = (endpoint) => new Promise((resolve) => {
        const base = CAS_SERVER.replace(/\/+$/, '');
        const u = `${base}${endpoint}?service=${encodeURIComponent(service)}&ticket=${encodeURIComponent(ticket)}`;
        const p = new URL(u);
        const c = p.protocol === 'https:' ? https : require('http');
        c.get({
            hostname: p.hostname,
            path: p.pathname + p.search,
            port: p.port || (p.protocol === 'https:' ? 443 : 80),
            rejectUnauthorized: false,
            timeout: 10000
        }, (r) => {
            let d = '';
            r.on('data', (b) => d += b);
            r.on('end', () => resolve({
                status: r.statusCode || 0,
                endpoint,
                body: String(d || '')
            }));
        }).on('error', (e) => resolve({ status: 0, endpoint, body: '', error: e.message }));
    });

    return (async () => {
        let lastResult = null;
        for (const ep of endpoints) {
            const ret = await requestValidate(ep);
            if (ret.status === 404 || !ret.body) {
                lastResult = { ok: false, user: null, error: `CAS 校验端点不可用: ${ep}`, raw: ret.body || '' };
                continue;
            }
            const parsed = parseCasResponse(ret.body);
            if (parsed.ok) return parsed;
            lastResult = parsed;
            if (ret.status >= 200 && ret.status < 300) break;
        }
        return lastResult || { ok: false, user: null, error: 'CAS 校验请求失败', raw: '' };
    })();
}

// ── 认证中间件 ──────────────────────────────────────
function requireAuth(req, res, next) {
    if (req.session && req.session.casUser) return next();

    if (!CAS_ENABLED) {
        // 本地开发模式：自动登录
        req.session.casUser = 'dev-user';
        req.session.isAdmin = true;
        req.session.loginTime = Date.now();
        return next();
    }

    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
}

function requireAdmin(req, res, next) {
    if (isAdmin(req)) return next();
    return res.status(403).json({ error: '需要管理员权限' });
}

// ── 自定义响应头 ────────────────────────────────────
function sendPage(res, html, status) {
    res.writeHead(status || 200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
}

// ══════════════════════════════════════════════════════
//  公开路由（无需登录）
// ══════════════════════════════════════════════════════

// CAS 登录回调
app.get(CALLBACK, async (req, res) => {
    const ticket = req.query.ticket;
    const service = getCasService(req);
    if (!ticket) {
        return res.redirect(CAS_SERVER + '/login?service=' + encodeURIComponent(service));
    }

    const result = await validateCasTicket(service, ticket);
    if (result && result.ok && result.user) {
        req.session.casUser   = result.user;
        req.session.isAdmin   = ADMIN_LIST.includes(result.user);
        req.session.loginTime = Date.now();

        const dest = req.session.returnTo || '/dashboard';
        delete req.session.returnTo;
        return res.redirect(dest);
    }
    const failMsg = (result && result.error) ? result.error : '身份验证未通过，请确认账号密码正确后重试。';
    if (result && result.raw) {
        console.error('[CAS] 原始返回片段:', result.raw.slice(0, 800));
    }
    console.error('[CAS] 登录失败 | service=', service, '| ticket=', ticket, '| error=', failMsg);

    sendPage(res, `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>登录失败</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f0f2f5}.card{background:#fff;padding:48px 40px;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.08);text-align:center;max-width:420px}h2{color:#e74c3c;margin-bottom:12px;font-size:22px}p{color:#888;margin:16px 0 24px;line-height:1.6}a{display:inline-block;padding:12px 32px;background:#3498db;color:#fff;border-radius:8px;text-decoration:none;font-weight:600}a:hover{background:#2980b9}</style></head>
<body><div class="card"><h2>&#10060; CAS 登录失败</h2>
<p>${String(failMsg).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
<p><a href="/dashboard">重新登录</a></p></div></body></html>`);
});

// 显式登录入口
app.get('/login', (req, res) => {
    if (req.session && req.session.casUser) return res.redirect('/dashboard');
    if (!CAS_ENABLED) return res.redirect('/dashboard');
    const loginUrl = CAS_SERVER + '/login?service=' + encodeURIComponent(getCasService(req));
    return res.redirect(loginUrl);
});

// 退出登录
app.get('/logout', (req, res) => {
    req.session.destroy(() => {
        if (CAS_ENABLED) {
            return res.redirect(CAS_SERVER + '/logout?service=' +
                encodeURIComponent(SERVICE_URL + '/dashboard'));
        }
        res.redirect('/dashboard');
    });
});

// 健康检查
app.get('/api/health', (req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
});

// ══════════════════════════════════════════════════════
//  受保护路由（需要登录）
// ══════════════════════════════════════════════════════

// 用户身份状态
app.get('/api/auth/status', requireAuth, (req, res) => {
    res.json({
        authenticated: true,
        username: req.session.casUser,
        isAdmin: isAdmin(req),
        loginTime: req.session.loginTime
    });
});

// URL编码API
app.get('/api/encode', requireAuth, (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.json({ success: false, error: '请提供 ?url=' });

    try {
        const u = new URL(targetUrl);
        const hostEnc  = '.' + u.host.split('').map(c => c.charCodeAt(0)).join('.');
        const hostB64  = Buffer.from(hostEnc).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
        const scheEnc  = '.' + u.protocol.replace(':','').split('').map(c => c.charCodeAt(0)).join('.');
        const scheB64  = Buffer.from(scheEnc).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
        res.json({
            success: true,
            webvpnUrl: `/webvpn/${hostB64}/${scheB64}${u.pathname}${u.search}${u.hash}`,
            original: targetUrl, host: u.host, scheme: u.protocol.replace(':','')
        });
    } catch (e) { res.json({ success: false, error: e.message }); }
});

// ── 应用导航 API ────────────────────────────────────
app.get('/api/apps', requireAuth, (req, res) => {
    const d = allDataFromDb();
    res.json(d);
});

app.post('/api/apps',    requireAuth, requireAdmin, (req, res) => {
    replaceAllDataInDb(req.body || {});
    res.json({ success: true });
});
app.post('/api/category', requireAuth, requireAdmin, (req, res) => {
    const c = {
        id: uid(),
        name: String(req.body.name || '').trim(),
        icon: sanitizeIcon(req.body.icon),
        sort: Number(req.body.sort || 99)
    };
    if (!c.name) return res.status(400).json({ success: false, error: '分类名称不能为空' });
    db.prepare('INSERT INTO categories (id, name, icon, sort) VALUES (?, ?, ?, ?)').run(c.id, c.name, c.icon, c.sort);
    res.json({ success: true, category: c });
});
app.put('/api/category/:id', requireAuth, requireAdmin, (req, res) => {
    const old = db.prepare('SELECT id, name, icon, sort FROM categories WHERE id = ?').get(req.params.id);
    if (!old) return res.status(404).json({ success: false, error: '未找到分类' });
    const next = {
        id: old.id,
        name: String(req.body.name == null ? old.name : req.body.name).trim(),
        icon: req.body.icon == null ? old.icon : sanitizeIcon(req.body.icon),
        sort: Number(req.body.sort == null ? old.sort : req.body.sort)
    };
    if (!next.name) return res.status(400).json({ success: false, error: '分类名称不能为空' });
    db.prepare('UPDATE categories SET name = ?, icon = ?, sort = ? WHERE id = ?').run(next.name, next.icon, next.sort, next.id);
    res.json({ success: true, category: next });
});
app.delete('/api/category/:id', requireAuth, requireAdmin, (req, res) => {
    const tx = db.transaction((id) => {
        db.prepare('UPDATE apps SET category_id = NULL WHERE category_id = ?').run(id);
        db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    });
    tx(req.params.id);
    res.json({ success: true });
});
app.post('/api/app', requireAuth, requireAdmin, (req, res) => {
    const a = {
        id: uid(),
        name: String(req.body.name || '').trim(),
        url: String(req.body.url || '').trim(),
        icon: sanitizeIcon(req.body.icon),
        categoryId: req.body.categoryId || null,
        sort: Number(req.body.sort || 99),
        desc: String(req.body.desc || '').trim()
    };
    if (!a.name || !a.url) return res.status(400).json({ success: false, error: '应用名称和地址不能为空' });
    db.prepare(`
        INSERT INTO apps (id, name, url, icon, category_id, sort, desc)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(a.id, a.name, a.url, a.icon, a.categoryId, a.sort, a.desc);
    res.json({ success: true, app: a });
});
app.put('/api/app/:id', requireAuth, requireAdmin, (req, res) => {
    const old = db.prepare(`
        SELECT id, name, url, icon, category_id AS categoryId, sort, desc
        FROM apps
        WHERE id = ?
    `).get(req.params.id);
    if (!old) return res.status(404).json({ success: false, error: '未找到应用' });
    const next = {
        id: old.id,
        name: String(req.body.name == null ? old.name : req.body.name).trim(),
        url: String(req.body.url == null ? old.url : req.body.url).trim(),
        icon: req.body.icon == null ? old.icon : sanitizeIcon(req.body.icon),
        categoryId: req.body.categoryId == null ? old.categoryId : (req.body.categoryId || null),
        sort: Number(req.body.sort == null ? old.sort : req.body.sort),
        desc: String(req.body.desc == null ? old.desc : req.body.desc).trim()
    };
    if (!next.name || !next.url) return res.status(400).json({ success: false, error: '应用名称和地址不能为空' });
    db.prepare(`
        UPDATE apps
        SET name = ?, url = ?, icon = ?, category_id = ?, sort = ?, desc = ?
        WHERE id = ?
    `).run(next.name, next.url, next.icon, next.categoryId, next.sort, next.desc, next.id);
    res.json({ success: true, app: next });
});
app.delete('/api/app/:id', requireAuth, requireAdmin, (req, res) => {
    db.prepare('DELETE FROM apps WHERE id = ?').run(req.params.id);
    res.json({ success: true });
});

// ── 页面路由 ────────────────────────────────────────
app.get('/dashboard', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});
app.get('/admin', requireAuth, requireAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ══════════════════════════════════════════════════════
//  WebVPN 代理（需登录）
// ══════════════════════════════════════════════════════
app.all('/webvpn/:encoded1/:encoded2',   requireAuth, proxyRequest);
app.all('/webvpn/:encoded1/:encoded2/*', requireAuth, proxyRequest);

// ══════════════════════════════════════════════════════
//  静态文件 & 注入脚本
// ══════════════════════════════════════════════════════
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, fp) => {
        if (fp.endsWith('.js')) res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        if (/\.webmanifest$/i.test(fp)) res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
}));
app.get('/index.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.js'), {
        headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
    });
});

// 根路径 → 仪表盘
app.get('/', (req, res) => res.redirect('/dashboard'));

// 逃逸请求兜底
app.use((req, res, next) => {
    if (req.path.startsWith('/webvpn/') || req.path.startsWith('/api/') ||
        req.path.startsWith('/cas/') || req.path === '/index.js' ||
        req.path === '/manifest.webmanifest' || req.path === '/site.webmanifest') return next();
    const ref = req.headers['referer'] || '';
    const m = ref.match(/\/webvpn\/([^\/?#]+)\/([^\/?#]+)/);
    if (m) return res.redirect(307, `/webvpn/${m[1]}/${m[2]}${req.originalUrl}`);
    next();
});

// 错误处理
app.use((err, req, res, next) => {
    console.error('[Error]', err.message);
    res.status(500).json({ error: '服务器错误', message: err.message });
});

// ══════════════════════════════════════════════════════
app.listen(PORT, () => {
    console.log('');
    console.log('  WebVPN Pro — CAS + 应用导航');
    console.log('  ' + '─'.repeat(38));
    console.log('  端口   : ' + PORT);
    console.log('  CAS    : ' + CAS_ENABLED + ' (' + CAS_SERVER + ')');
    console.log('  服务URL: ' + SERVICE_URL);
    console.log('  数据库 : ' + DB_FILE);
    console.log('  访问   : http://localhost:' + PORT);
    console.log('');
});
