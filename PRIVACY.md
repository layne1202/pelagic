# Pelagic Privacy Policy · 隐私说明

> **Effective Date / 生效日期**: 2026-12-30

---

## English Version

Pelagic is designed as a **local-first, offline scientific desktop application**.

### 1. Local Data Processing (Zero Dataset Upload)
- All NetCDF4, HDF5, MATLAB `.mat`, Zarr, and `.bzproj` workspace files opened in Pelagic are read, analyzed, and rendered strictly on your local computer via a loopback-only (`127.0.0.1`) backend process secured with a per-session random token.
- Pelagic **never uploads, inspects, or shares your scientific datasets**, file paths, figures, or videos with any remote server.

### 2. No Telemetry or Analytics
- Pelagic contains **no telemetry, no usage analytics, no crash-reporting beacons, and no advertising or tracking SDKs**.
- User preferences (theme, language, central meridian, colormap defaults) are stored strictly locally in your OS user-data directory (`preferences.json`).

### 3. Optional Network Requests
Pelagic only makes outbound network requests in three explicit situations:
1. **Startup Update Check**: Checks the public GitHub Releases API (`https://api.github.com/repos/layne1202/pelagic/releases`) once on launch to check whether a newer platform-matching release exists. No personal identifiers or local file information are transmitted.
2. **Voluntary User Feedback**: Only when you explicitly open **Help → Feedback** and click **Submit**, the text you enter (name/alias, message, optional reply email) together with basic app metadata (`appVersion`, `platform`, `arch`) is sent over HTTPS to `pelagic-feedback-api` (Cloudflare Worker + D1) solely to review bug reports and feature requests. Feedback is aggregated weekly for maintainer review and is never sold or shared with third parties.
3. **Remote Zarr URLs (User-Initiated)**: Only when you explicitly enter a remote HTTP/HTTPS Zarr dataset URL, Pelagic fetches data directly from the URL you specify.

### 4. Data Deletion Requests
- To request deletion of a voluntary feedback submission, open an issue or contact the maintainer via [GitHub (`layne1202/pelagic`)](https://github.com/layne1202/pelagic/issues) with the submission date and alias/email used.

### 5. Website (`https://c6si.com/pelagic`)
- The official Pelagic download page is a static site hosted on Cloudflare Pages. It uses `localStorage` solely to remember your UI language preference (`EN` / `中文`) and `sessionStorage` to cache the latest GitHub Release metadata for 15 minutes. No cookies or third-party trackers are set by Pelagic.

---

## 中文版（隐私说明）

Pelagic 以**本地优先、离线运行**为核心设计原则。

### 一、本地数据处理（科研数据零上传）
- 您在 Pelagic 中打开的全部 NetCDF4、HDF5、MATLAB `.mat`、Zarr 及 `.bzproj` 工程文件，均仅在您的本机通过 `127.0.0.1` 环回接口与随机单次会话 Token 处理渲染。
- Pelagic **绝不会上传、采集或共享**您的科研数据文件、路径、图表或视频。

### 二、零遥测与零追踪
- 本软件**不包含任何遥测统计、埋点分析、静默崩溃上报或广告追踪代码**。
- 您的界面偏好（主题、语言、中心经线、默认色标等）仅保存在本机用户配置目录（`preferences.json`）。

### 三、仅有的可选网络请求
Pelagic 仅在以下三种明确场景发起网络请求：
1. **启动版本检查**：软件启动时查询一次 GitHub Releases 公开接口以检查是否有适配当前系统的新版本，不发送任何个人身份或本地文件信息。
2. **用户主动提交反馈**：仅当您主动打开「帮助 → 意见反馈」并点击提交时，才会通过 HTTPS 将您主动填写的称呼、反馈内容、可选联系邮箱及基础版本号/系统架构（`appVersion`/`platform`/`arch`）发送至 `pelagic-feedback-api`（Cloudflare Worker + D1），仅用于产品改进与周报汇总，绝不向第三方出售或共享。
3. **用户主动打开远程 Zarr 链接**：仅当您手动输入远程 HTTP/HTTPS Zarr 地址时，软件直接向您指定的地址请求数据。

### 四、反馈数据删除
- 如需删除您曾主动提交的反馈记录，可通过 [GitHub Issues](https://github.com/layne1202/pelagic/issues) 联系维护者并提供提交日期与称呼/邮箱。

### 五、官网说明（`https://c6si.com/pelagic`）
- 官网为托管于 Cloudflare Pages 的静态页面，仅使用浏览器 `localStorage` 保存您的界面语言选择及 `sessionStorage` 缓存 15 分钟 GitHub Release 信息，不设置追踪 Cookie。
