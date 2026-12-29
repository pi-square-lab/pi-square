# 构建模式与环境变量

*[English](./build-modes.en.md)*

pi-square Desktop 不依赖业务服务端。会话、编码 Agent、插件、主题、IM 旁路和知识库在本地运行；模型使用用户配置的 API Key，能力市场直接读取 GitHub 仓库。

默认内置来源 `pi-square-official` 指向 [pi-square 官方插件市场](https://github.com/pi-square-lab/pi-square-marketplace) 的 `gh-pages` 分支。**无需配置环境变量**。内置来源可刷新、可切换目录自动更新，不能在界面停用、改名、改分支或删除。目录刷新不自动升级插件。

在「能力 → 市场来源」可添加、编辑、启停和删除自定义 GitHub 来源，无须重新构建。来源之间独立同步，关闭或删除来源不会卸载已安装的能力。自定义来源可安装 Skill、MCP 等能力，不能安装外部插件。

只有官方来源能为本机已验证的同 ID 随包插件安装市场版本，`pi-square-actions`、`image-gen`、`pi-square-ui-design` 三个依赖系统专用接口的插件除外。首次允许与随包版本相同，之后只能升级；每次安装或升级后默认停用，须重新确认权限、命令和启用状态。卸载市场版本会恢复随包版本。详见 [GitHub 能力市场](../open-marketplace.md)。

---

## 打包构建

Windows、macOS、Linux 共用下列入口。使用仓库固定的 Node.js 和 pnpm，在根目录安装依赖后执行：

```bash
cd apps/desktop
pnpm run dist:opensource --target dir  # 仅生成解包目录，供本地验证
pnpm run dist:opensource               # 生成当前平台的未签名 QA 包
```

`dist:opensource` 读取 `.env.opensource`，并清空不再支持的 `PI_SQUARE_SERVER_URL` / `PI_SQUARE_SITE_URL`。直接打包时，这两个变量若非空会触发前置检查失败。

## 环境变量文件

[.env.example](../../apps/desktop/.env.example) 是变量索引；将本地覆盖写入 `apps/desktop/.env.<mode>`，不要提交。更改后须重启开发进程或重新打包；市场仓库内容更新只需刷新。

打包时用 `PI_SQUARE_BUILD_ENV=<mode>` 指定加载哪个 `.env.<mode>`：

```bash
PI_SQUARE_BUILD_ENV=production pnpm run pack  # 读 .env.production
pnpm run pack:test                          # 等价于 PI_SQUARE_BUILD_ENV=test pnpm run pack
```

优先级：**命令行内联 > 进程环境变量 > `.env.<mode>` > `.env` > 代码默认值**。

### 覆盖内置来源

仅当发行方希望用自己的仓库**替换**内置来源时，才需设置以下变量。替换仓库、分支或归档地址不会授予官方插件安装权限。清除覆盖后恢复默认坐标，不会把用户来源改为官方来源。

```bash
PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY=your-org/your-marketplace
PI_SQUARE_OPEN_MARKETPLACE_REF=main
```

---

## 变量参考

### 能力市场来源

| 变量 | 说明 |
| --- | --- |
| `PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY` | GitHub `owner/repo` 或 HTTPS 仓库 URL。未设置、空串或纯空白时使用 `pi-square-lab/pi-square-marketplace` |
| `PI_SQUARE_OPEN_MARKETPLACE_REF` | 分支名。官方仓库默认 `gh-pages`，其他仓库默认 `main` |
| `PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL` | 通常省略，由仓库和分支推导。覆盖值须为不含凭据、查询参数或片段的公开 HTTPS 归档地址 |

### 构建期裁剪

| 变量 | 说明 |
| --- | --- |
| `PI_SQUARE_SPEECH_INPUT_ENABLED` | 整个构建范围的语音能力开关，只接受 `true` / `false`，缺省开启。开启时仅 Windows x64 包编入 Sherpa 原生引擎、识别宿主与麦克风入口；`false` 时三者都不进入产物。任何取值都不打包语音模型 |
| `PI_SQUARE_TENANT` | 系统插件租户，决定打包哪些 preset 插件。取值见 `packages/plugins/tenants.json` |
| `PI_SQUARE_BUILD_ENV` | 指定加载哪个 `.env.<mode>` |

### 默认包不含的内容

默认包不含语音模型数据或 Node.js / Python 解释器。构建与打包不访问模型或解释器下载源：

- 语音模型由用户在应用内确认后下载；`pnpm run prepare:speech-models` 和 `pnpm run prepare:speech-models:dev` 仅用于开发与实模型验证。
- Node.js / Python 优先使用本机已安装的兼容版本，缺失时用户可在「设置 → 环境」为 pi-square 安装私有版本。
- `PI_SQUARE_VENDOR_PLATFORM` 仍是目标平台标签，供 CLI、IM gateway、原生依赖与语音目标解析使用，不再下载解释器；`PI_SQUARE_SKIP_VENDOR` 已无作用。
- 打包时 `prepare-pack.js` 拒绝登记 `speech-models` / `vendor` 资源，electron-builder `afterPack` 再检查真实产物：不得出现这两个目录，Sherpa 只能出现在开启语音的 Windows x64 包中。

### 开发期开关

| 变量 | 说明 |
| --- | --- |
| `PI_SQUARE_SHOW_UI_THEME` | `true` 时在外观设置里显示「界面主题」区段 |

### 应用更新与插件更新

当前 Desktop 仅支持未签名 QA 构建。打包器使用 `publish: null` 和 `--publish=never`，不推断应用更新源；非空的 `PI_SQUARE_UPDATE_*`、`PI_SQUARE_E2E_UPDATE_*`、`PI_SQUARE_PUBLISH_*` 会被拒绝。应用内检查、下载、安装更新均未开放。

插件市场独立分发 `.pisquarepkg`。更改市场来源不会配置 Desktop 自动更新；打包 Desktop 也不会发布插件。

### 可观测性

| 变量 | 说明 |
| --- | --- |
| `PI_SQUARE_MAIN_SOURCEMAP` | 仅本地调试 Main 堆栈时单独生成 Source Map |
| `PI_SQUARE_TRACING` | 设为 `langfuse` 开启 Agent / LLM / 工具调用全链路 trace |
| `PI_SQUARE_TRACING_TRACE_NAME` · `LANGFUSE_PUBLIC_KEY` · `LANGFUSE_BASE_URL` | Langfuse 配置 |
| `LANGFUSE_TRACING_ENVIRONMENT` · `LANGFUSE_RELEASE` · `OTEL_SERVICE_NAME` | 可选元数据 |

---

## 机密变量

不要把 PAT、上传凭据、签名证书或 `LANGFUSE_SECRET_KEY` 写入 `.env` 或仓库。私有 GitHub 来源请在客户端单独配置只读令牌。当前 QA 打包拒绝签名和公证凭据，也不接受 `PI_SQUARE_MAC_SIGNING_MODE=adhoc`；请勿复用其他产品的凭据、签名或授权。

---

## CI

[Desktop 工作流](../../.github/workflows/desktop-release.yml) 的 `prepare` 作业解析市场坐标。手动输入 `marketplace_repository`、`marketplace_ref` 优先于对应的环境或仓库变量 `PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY`、`PI_SQUARE_OPEN_MARKETPLACE_REF`；未提供时由 Desktop 使用上述默认值。工作流表单并不代表已授权签名或发布。

**插件发布使用独立市场仓库的工作流**。`main` 保存[生产清单](../../packages/plugins/tenants.json)中 `production/common` 的 12 个插件源码，`gh-pages` 提供 `.pi-square/marketplace.json` 和展示资源。

- PR、推送及未确认的手动运行只校验候选内容。
- 只有在官方市场仓库的 `main` 分支手动触发 `workflow_dispatch` 并填写 `confirm=publish`，且校验及正式宿主版本检查通过，才可发布。
- 插件制品使用同仓库 `/releases/download/<id>-v<version>/<id>-<version>.pisquarepkg`。当前未正式发布；源码和本地候选包不等于线上可安装版本。
