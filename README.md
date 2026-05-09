# 叽咪 WEBVPN 资源访问控制平台

叽咪 WEBVPN 是一套面向团队内网资源访问场景的 **Web 应用层 VPN** 门户：用户经 **CAS 统一认证** 后，在浏览器中通过 **`/webvpn/...` 隧道** 安全访问内网站点，并配套 **应用导航、分类管理、管理员面板** 与 **SQLite** 持久化。

---

## 核心能力

| 能力 | 说明 |
|------|------|
| **CAS SSO** | 与 CAS 票据校验、登录回调、登出联动；可关闭以做本地开发 |
| **应用门户** | `/dashboard`：分类 + 应用卡片、快捷打开经 WebVPN 编码后的目标地址 |
| **反向代理** | `/webvpn/:encoded1/:encoded2/*`：HTTP/HTTPS  upstream，HTML/CSS 侧 URL 重写，并注入客户端重写脚本 |
| **客户端兼容** | `public/index.js` 注入后拦截 XHR/fetch、DOM 属性、表单、WebSocket（含 Vite HMR 路径修正）、History 等 |
| **管理后台** | `/admin`：分类与应用的增删改（需管理员账号） |
| **数据存储** | SQLite（`data/webvpn.db`），首次可从历史 `data/apps.json` 迁移 |

---

## 技术栈

- **运行时**：Node.js  
- **框架**：Express、`express-session`  
- **数据库**：`better-sqlite3`  
- **前端静态页**：`public/dashboard.html`、`public/admin.html`、`public/go.html` 等  

包管理建议使用 **pnpm**（与本仓库习惯一致）。

---

## 快速开始

```bash
pnpm install
pnpm rebuild better-sqlite3
pnpm start
```

默认监听 **`PORT` 环境变量**，未设置时为 **`3001`**。浏览器访问根路径会重定向到 **`/dashboard`**。

### 本地开发（跳过 CAS）

设置环境变量 **`CAS_ENABLED=false`** 后，服务端会自动注入开发用户并跳过 CAS 跳转，便于调试代理与页面。

---

## 环境变量

| 变量 | 默认值 / 说明 |
|------|----------------|
| `PORT` | `3001`，HTTP 服务端口 |
| `CAS_ENABLED` | 为 `false` / `0` / `no` / `off`（不区分大小写）时关闭 CAS、本地免登录；未设置或其它值为启用 CAS |
| `CAS_SERVER` | CAS 根地址，如 `https://cas.example.com/cas` |
| `SERVICE_URL` | 对外服务基准 URL，用于登出回跳等（需与反向代理/域名一致） |
| `ADMIN_USERS` | 管理员 CAS 用户名列表，逗号分隔，默认 `admin` |
| `SESSION_SECRET` | Session 签名密钥，生产环境务必固定配置 |

---

## 主要路由

| 路径 | 说明 |
|------|------|
| `/` | 重定向至 `/dashboard` |
| `/dashboard` | 应用导航（需登录，除非 `CAS_ENABLED=false`） |
| `/admin` | 管理后台（需管理员） |
| `/login` | 跳转 CAS 登录 |
| `/logout` | 销毁会话并跳转 CAS/门户 |
| `/cas/callback` | CAS 票据回调（公开） |
| `/webvpn/:encoded1/:encoded2` 及 `/*` | WebVPN 反向代理（需登录） |
| `/api/*` | JSON API：应用数据、编码辅助、健康检查等（按路由鉴权） |
| `/index.js` | 浏览器端 URL 重写脚本（由代理 HTML 注入引用） |
| `/manifest.webmanifest` | 门户 PWA 清单（静态） |

---

## WebVPN 访问地址格式

对内网目标 `scheme://host/path` 会进行编码，浏览器侧统一访问：

```text
https://<门户域名>/webvpn/<encoded1>/<encoded2><原路径与查询串>
```

其中 `encoded1`、`encoded2` 分别由目标 **主机（可含端口）** 与 **协议** 推导而来。门户 **「应用」** 里填写的原始 URL 会由服务端或 `/api/encode` 转为上述形式。

---

## 代理与重写说明（`proxy-handler.js`）

- 将上游 **HTML / CSS** 中的链接、静态资源等改写为 **`/webvpn/...`** 形式（PWA `manifest` 链接受保护，避免误入登录页导致 CORS）。
- 对部分 **JS 资源 GET** 在服务端 **跟随重定向**，避免浏览器对 **ES Module** 加载重定向的限制。
- **`Set-Cookie`**：可改写 `Path` 并去除不适用的 `Domain`，减轻 LuCI 等设备在子路径代理下 **Cookie 不生效、接口返回 HTML** 等问题。
- **`/res_stat/track.gif`、`click.gif`**：对常见埋点路径可旁路返回 **1×1 透明 GIF**，减少无效上游 404。
- 剥离部分安全响应头（如 **CSP / HSTS** 等），以降低与内联注入脚本的冲突（生产可结合网关策略再收紧）。

---

## 数据与文件

- **`data/webvpn.db`**：分类、应用配置（WAL 模式）  
- **`data/apps.json`**：若库为空且文件存在，首次启动会尝试导入  
- **`public/index.js`**：注入到代理页面，逻辑与 `proxy-handler` 中 **版本查询参数** 联动，更新后注意浏览器缓存  

---

## 部署注意

1. **置于 HTTPS 反向代理之后** 时，建议配置 `trust proxy`（代码中已 `app.set('trust proxy', 1)`），并正确传入 `X-Forwarded-Proto` / `X-Forwarded-Host`，以便 CAS `service` URL 与跳转一致。  
2. **`SERVICE_URL`** 应与用户浏览器访问的一致（含协议与域名）。  
3. **`better-sqlite3`** 为原生模块，换 Node 版本或平台后需执行 **`pnpm rebuild better-sqlite3`**。  

---

## 已知局限与成熟度

当前实现 **能覆盖大量传统网页与常见前后端分离应用**，但整体仍属于 **「可用、可落地」的工具级方案**，并非对所有技术栈与场景都「开箱完美」。也欢迎大家进行二次开发完善其功能。

### 对部分 JS 框架 / 现代前端支持不完整

- 代理依赖 **服务端 HTML/CSS 改写** + **浏览器端注入脚本（`index.js`）** 对 XHR、fetch、DOM、WebSocket、History 等做「补课」。遇到 **未覆盖的加载方式**（例如部分 **Worker**、**BroadcastChannel**、定制 **传输层**、强依赖 **绝对根路径** 的路由与 HMR、或运行时拼出来的 URL）时，仍可能出现 **资源 404、白屏、热更新失败、路由与真实路径不一致** 等问题。  
- **Vue / Vite、React、各类微前端** 等往往需要目标应用侧配合（如正确的 **`base` / `publicPath`**、开发服 **HMR 配置**），单靠门户无法保证「零配置全兼容」。  
- 结论：**无法承诺**「任意 npm 脚手架项目经 WebVPN 都表现与直连一致」；复杂应用需要 **个案排查与双方配置**。

### 性能与架构上的取舍

- 对 HTML / CSS / 部分 JS 存在 **整包缓冲、解压、字符串处理**，大页面或高并发时 **延迟与 CPU 占用** 会明显高于 **纯透传反向代理**（如 Nginx `proxy_pass`）。  
- 当前 **未做** 连接池复用、边缘缓存、流式改写等 **偏工程化的大型优化**；适合 **内网、中小并发、以可达性为主** 的场景，而非 **公网大流量网关** 的默认选型。  

### 阶段性定位

综合以上，本系统更适合描述为：**在 CAS 与导航能力完备的前提下，为内网站点提供一条统一的、经认证的访问通道——多数场景够用，但与专业零信任网关 / 商用 SSL VPN 相比，在兼容性覆盖面与性能上限上仍有明显差距**。后续改进方向包括但不限于：更可维护的改写管线、按需透传/binary 最小化改写、以及与常见框架的官方推荐代理配置对齐。

---

## 许可与归属

本项目用于 **叽咪资源访问控制 / WEBVPN** 相关部署；内部使用请遵循公司安全与运维规范。

如需二次开发，建议从 **`server.js`**（路由与鉴权）、**`proxy-handler.js`**（协议与重写）、**`public/index.js`**（浏览器侧行为）三块阅读起。
