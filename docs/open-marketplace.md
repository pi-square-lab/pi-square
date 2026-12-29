# pi-square 插件市场与自定义 GitHub 来源

Desktop 默认读取 [pi-square 官方插件市场](https://github.com/pi-square-lab/pi-square-marketplace) 的 `gh-pages` 分支。客户端从 GitHub 下载分支归档，校验根目录的 `.pi-square/marketplace.json` 和展示资源，在本地快照上搜索、筛选和分页。**当前未正式发布插件**；源码或本地候选包不代表已有可下载安装的版本。

## 官方市场的源码和分发

- `main`：`abilities/plugins/<id>/` 保存插件源码及必要资源；`.pi-square/marketplace.source.json` 固定宿主提交和构建配置。清单以 [production/common](../packages/plugins/tenants.json) 为准，目前 12 个插件，不按源码目录全量收录，也不导入第三方插件或历史制品。
- `gh-pages`：只供客户端读取 schema v3 目录和展示文件，不需要启用 GitHub Pages。官方清单的 `name` 是 `pi-square-marketplace`，`repository` 为 `https://github.com/pi-square-lab/pi-square-marketplace`，条目类型仅限 `plugin`。客户端不从 `main` 加载或回退到其他市场。
- GitHub Releases：插件按需从**同一个市场仓库**下载；标签为 `<id>-v<version>`，附件名为 `<id>-<version>.pisquarepkg`。下载路径为 `/releases/download/<id>-v<version>/<id>-<version>.pisquarepkg`。市场分发与 Desktop 应用更新彼此独立。

## 客户端来源管理

内置来源的固定 ID 为 `pi-square-official`。只有内置标记、ID、官方仓库、`gh-pages` 分支和默认归档 URL 全部匹配，才允许走官方插件安装流程。发行方可以[覆盖内置来源](desktop/build-modes.md)，但镜像、其他分支或用户手动添加的同仓来源均不获得官方安装权限。

在「能力 → 市场来源」中：

- 内置来源始终启用，可调整目录自动更新或单独刷新，不可改名、改分支、停用或删除。
- 自定义来源接受 GitHub `owner/repo` 或 HTTPS 仓库 URL，默认分支为 `main`。可以修改名称、分支、凭据和开关，也可以删除。不能重复添加同一仓库；更换仓库请另加来源。已保存的手动来源保留自己的身份，不会被提升为官方来源。
- 自定义市场可安装 Skill、MCP 等能力，但不能安装外部插件，包括 Bundle 中的插件成员。停用或删除来源并不会卸载已有能力。同名能力不合并来源身份，实际安装冲突须显式处理。
- 自动更新只刷新目录，不会静默安装插件。关闭后浏览只读缓存，手动刷新仍会拉取远程内容。同步失败只影响对应来源；已有的有效快照可继续浏览。

### 私有 GitHub 仓库

添加私有仓库时，在表单中填写 GitHub fine-grained personal access token（PAT），权限只需要目标仓库的
`Contents: Read-only`。令牌按来源单独保存到 Desktop 的系统安全存储，不会写入来源配置、市场快照、日志或发送给
pi-square 服务；界面只显示“已配置”，不会回显令牌。更新或清除来源时可以分别替换或删除令牌。

配置令牌后，客户端对 GitHub REST Contents/zipball API 使用 `Authorization: Bearer` 请求头。GitHub 返回的临时归档
重定向只携带普通下载请求头，不会把令牌转发到签名地址；未配置令牌的公开仓库仍沿用原有匿名 raw/archive 下载路径。
令牌失效、权限不足、仓库不存在和请求限流会在来源行显示对应状态，已有本地快照仍可继续浏览。

来源配置保存在 pi-square 数据目录的 `open-marketplaces/sources.json`，格式为 `{ version: 1, sources: [...] }`。内置来源的令牌和缓存按仓库、分支及归档 URL 隔离。切换发行配置时会替换过时的内置记录，不继承另一来源的授权。修改构建配置须重启开发进程或重新打包；编辑用户来源和刷新目录不需要重新构建。

## 市场 Manifest

以下是**自定义来源**的最小示例。后文的 MCP、Skill 和 Bundle 示例同样用于说明自定义来源协议，不属于官方插件清单。

```json
{
  "schemaVersion": 1,
  "name": "example-abilities",
  "displayName": "Example Abilities",
  "marketplaceVersion": "2026.08.1",
  "repository": "https://github.com/example/abilities",
  "minAppVersion": "0.1.14",
  "abilities": []
}
```

版本字段职责不同：

- `schemaVersion`：官方市场固定为 `3`。自定义来源可使用 `1`、`2` 或 `3`；带路径的 Bundle 成员需要 `2` 或更新版本，版本化插件目录需要 `3`。
- `marketplaceVersion`：仓库内容发布版本；同一版本的归档内容不得变化。
- `minAppVersion`：必填，能够读取该内容的最低 Desktop SemVer 版本。
- `abilities[].version`：单个能力的产物版本。
- `abilities[].configVersion`：仅表示单个能力本地配置的结构版本，不用于选择客户端兼容性。

### 分组多语言

`category` 是稳定的分组标识和默认显示名；可选的 `categoryI18n` 提供分组译名，各类能力共用：

```json
{
  "category": "Documents",
  "categoryI18n": { "zh": "文档", "en": "Documents" }
}
```

译名只影响展示，不能用翻译结果替换 `category`，否则切换语言会改变分组归属。Desktop 按应用当前语言
匹配译名（兼容 `zh-CN` / `en-US` 等地区键），未提供或译名为空时显示原分类名。仅修改译名无需变更 `schemaVersion` 或能力安装版本，但必须更新 `marketplaceVersion`。

多个来源使用相同 `category` 时仍归为一组，缺少的语言逐项补齐，同一语言保留列表中先出现的非空译名。
不同分类即使译名相同也不合并。内置的「连接」「pi-square 内置」「未分类」继续使用应用自带的 i18n 文案。

## 官方插件的安装与更新

1. Desktop 从官方 HTTPS 清单重新读取版本和摘要，不以本地展示缓存作为安装依据。按当前 Desktop 版本和 Plugin API 选择最高兼容版本。没有兼容版本的插件及依赖它的 Bundle 不展示。
2. 只有当前宿主随包索引中**已通过完整性校验、同 ID 且非必需**的插件才允许安装市场版本。必需插件 `pi-square-actions` 和依赖系统专用接口的 `image-gen`、`pi-square-ui-design` 只能随应用更新。首次安装可与随包版本相同，也可更高；已有市场版本只能升到更高版本。不能安装任意本地包或外部 URL 的插件。
3. 下载后校验 SHA-256、包内 `plugin.json` 的 ID、版本、`pluginApiVersion`、权限和命令，并检查资源路径、入口和文件完整性。校验失败不启用新包。市场版本独立保存，不改写随包文件。
4. 安装或升级后，市场版本**默认停用、权限和命令授权为空**。用户须重新选择权限、命令并确认启用。市场来源不赋予系统插件权限。卸载市场版本会移除相应授权和安装记录，恢复随包版本及原有随包设置。

### 插件条目与制品

schema v3 中，`source.path` 指向展示目录（`ability.json`、详情和图片），不放 `dist/`、`release/` 或插件安装包。`version` 必须等于 `releases[]` 中最高的稳定版本，每个版本只能出现一次，且 `minAppVersion` 不得低于市场要求。构建工具从制品和配置派生 API、权限、命令与摘要。以下仅展示条目格式，摘要为占位值，并非已发布的版本：

```json
{
  "type": "plugin",
  "slug": "git",
  "name": "Git",
  "version": "0.8.0",
  "source": { "path": "abilities/plugins/git" },
  "releases": [{
    "version": "0.8.0",
    "minAppVersion": "0.1.14",
    "pluginApiVersion": "^2.17.0",
    "permissions": ["ui.slot.activity-tab", "ui.slot.workspace-view", "ui.slot.header-action", "agent.session.read", "agent.command.run", "fs.read", "ai.complete", "storage.read", "storage.write", "fs.write"],
    "commands": ["git"],
    "artifact": {
      "url": "https://github.com/pi-square-lab/pi-square-marketplace/releases/download/git-v0.8.0/git-0.8.0.pisquarepkg",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }]
}
```

自定义来源的插件条目只用于目录解析和展示。v1/v2 的 `source.path` 必须包含 `plugin.json`、入口和样式文件，不能声明 `releases`；v3 必须声明 `releases`。仅在 Bundle 中出现的 v3 插件在 `config.members[]` 对应成员上声明 `source.path` 和 `releases`，其 `ability.json` 使用最高版本。多个 Bundle 对同一成员的版本记录必须一致。以上格式均不能绕过官方安装限制。

## 自定义来源的 MCP 与 Bundle

MCP 必须有独立包目录。`marketplace.json` 只通过 `source.path` 指向目录；运行配置与可选的受管运行时声明放在目录内的 `mcp.json`。同步时客户端核对包内 `slug` 和 `version`，安装时准备运行时并保存 MCP 配置。索引内联 `config.mcp` 会被拒绝。

```json
{
  "type": "mcp",
  "slug": "context7",
  "name": "Context7",
  "version": "1.0.0",
  "configVersion": 1,
  "source": { "path": "abilities/mcp/context7" }
}
```

对应的 `abilities/mcp/context7/mcp.json`：

```json
{
  "schemaVersion": 1,
  "slug": "context7",
  "version": "1.0.0",
  "server": {
    "type": "http",
    "url": "https://mcp.context7.com/mcp"
  },
  "parameters": [
    {
      "key": "CONTEXT7_API_KEY",
      "label": "Context7 API Key",
      "required": false,
      "secret": true,
      "helpUrl": "https://context7.com/dashboard"
    }
  ]
}
```

### 受管二进制 MCP

受管二进制在包内 `mcp.json` 使用 `schemaVersion: 3` 和 `runtime.kind: "managed-binary"`。客户端按平台下载 HTTPS 制品，校验 SHA-256，检查可执行文件，并通过本地 HTTP 连接服务。示例 URL 与摘要须替换为真实值：

```json
{
  "schemaVersion": 3,
  "slug": "demo-mcp",
  "version": "1.0.0",
  "runtime": {
    "kind": "managed-binary",
    "process": { "args": ["--port", "${PI_SQUARE_MCP_PORT}"] },
    "service": { "kind": "http-mcp", "path": "/mcp" },
    "platforms": {
      "win32-x64": {
        "url": "https://github.com/example/demo-mcp/releases/download/v1.0.0/demo.exe",
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "archive": "file",
        "executable": "demo.exe"
      }
    }
  },
  "server": { "type": "http", "url": "${PI_SQUARE_MCP_URL}" }
}
```

`archive` 支持 `file` 和 `zip`，`executable` 必须是安全的相对路径。`server.url` 必须精确等于 `${PI_SQUARE_MCP_URL}`；`runtime.process.args` 或 `runtime.process.env` 必须传入 `${PI_SQUARE_MCP_PORT}`。运行目录、用户数据和缓存目录分别使用 `${PI_SQUARE_MCP_RUNTIME_DIR}`、`${PI_SQUARE_MCP_DATA_DIR}`、`${PI_SQUARE_MCP_CACHE_DIR}`。

### 非受管 MCP

`server` 接受 Desktop 原生 MCP 配置格式：

- stdio：`command`、`args`、`env`、`cwd`。
- HTTP：`type: "http"`、`url`、`headers`、OAuth 公共参数。
- 固定安装参数直接放在 `args`、`env` 或 `headers`。
- 需要用户填写的值放在顶层 `parameters`。安装时客户端复用 MCP 参数弹窗收集；stdio 写入 `env[key]`，HTTP 写入 `headers[key]`。
- `required` 控制是否必填，`secret` 控制密码输入，`placeholder`、`helpUrl` 提供填写指引，`valueTemplate` 可声明 `Bearer {value}` 这类存储格式。
- 也可以在配置中使用 `${ENV_NAME}` 占位，运行时从环境变量解析。仓库不得提交真实 token、密钥或用户凭证。

例如带启动参数和私有环境变量的 stdio MCP：

```json
{
  "schemaVersion": 1,
  "slug": "demo-mcp",
  "version": "1.0.0",
  "server": {
    "command": "npx",
    "args": ["-y", "@example/demo-mcp", "--stdio"],
    "env": {
      "DEMO_API_KEY": "${DEMO_API_KEY}"
    }
  }
}
```

### Bundle 与独立上架

Bundle 没有独立安装产物，只组合同一来源中的 `skill`、`mcp` 或 `plugin`，不允许嵌套 Bundle。用户在确认弹窗选择可安装或卸载的成员；自定义来源的插件不可安装。Bundle 自身可提供 `source.path`，该目录只能承载展示文件。

各版本均可用 `(type, slug)` 引用同一市场清单顶层已注册的能力：

```json
{
  "type": "bundle",
  "slug": "starter-bundle",
  "name": "Starter Bundle",
  "version": "1.0.0",
  "config": {
    "members": [
      { "type": "skill", "slug": "hello-pi-square" },
      { "type": "mcp", "slug": "context7" }
    ]
  }
}
```

格式 `2` 和 `3` 还允许成员提供 `source.path`，指向**市场根目录下**的能力包；这样无需在顶层重复注册：

```json
{
  "type": "bundle",
  "slug": "research",
  "name": "Research",
  "version": "1.0.0",
  "config": {
    "members": [
      { "type": "skill", "slug": "research-guide", "source": { "path": "abilities/skills/research-guide" } },
      { "type": "mcp", "slug": "research-search", "source": { "path": "abilities/mcp/research-search" } }
    ]
  }
}
```

未独立注册的成员必须在包内 `ability.json` 声明目录元信息。例：

```json
{
  "schemaVersion": 1,
  "type": "skill",
  "slug": "research-guide",
  "name": "Research Guide",
  "description": "Choose queries and cite sources.",
  "version": "1.0.0",
  "configVersion": 1,
  "category": "Research",
  "categoryI18n": { "zh": "调研", "en": "Research" },
  "detail": {
    "format": "markdown",
    "path": "README.md",
    "i18n": { "zh": { "name": "检索指南", "description": "选择查询并标注来源。", "path": "README.zh.md" } }
  }
}
```

- 顶层 `abilities[]` 决定独立上架。未列出的成员不进入「发现」、搜索结果和顶部图标区，但仍出现在
  bundle 详情、安装选择弹窗及安装后的「我的」中，可更新、启停和卸载。磁盘上未被任何条目引用的包不会自动加载。
- 成员 `type` / `slug` 必须与包一致，`version` 必须与 `SKILL.md` / `mcp.json` / `plugin.json` 一致。
  名称必填；其他目录字段沿用独立条目的规则。包元信息不能含 `source` 或 `config`，安装配置仍只来自对应类型的包文件。
- 多个 bundle 可以引用同一个成员；同一 slug 不得指向不同类型或不同路径。成员也在顶层注册时，以顶层目录字段为准，
  路径必须一致，仍只保留一个目录身份；图标和详情沿用原有包展示合并规则。无路径的引用仍必须指向顶层条目。
- 上架/取消独立上架不改变 `sourceId + type + slug`，不迁移安装台账或重置禁用状态、凭据、权限；
  只有展示方式变化时不必改能力的 `version` / `configVersion`，但必须更新 `marketplaceVersion`。

市场的 `schemaVersion` 与包内的 `schemaVersion` 独立演进。

## 能力自带图标与详情

独立上架条目的轻量元信息由 `marketplace.json` 提供，bundle-only 成员由包内 `ability.json` 提供；图标、长详情和展示图片可以与能力包放在同一 `source.path` 下：

```text
abilities/mcp/context7/
├── mcp.json
├── ability.json
├── README.md
├── detail.json
└── assets/
    ├── icon.svg
    └── preview.webp
```

`ability.json` 是展示入口，身份字段必须与对应的目录能力完全一致；bundle-only 成员还需提供上节所述目录字段：

```json
{
  "schemaVersion": 1,
  "type": "mcp",
  "slug": "context7",
  "version": "1.0.0",
  "icon": "assets/icon.svg",
  "detail": {
    "format": "blocks",
    "path": "detail.json",
    "fallback": "README.md",
    "meta": [
      { "key": "docs", "value": "https://context7.com/docs" }
    ],
    "i18n": {
      "zh-CN": { "format": "markdown", "path": "README.zh-CN.md" }
    }
  }
}
```

- `icon` 支持能力目录内的相对图片、`https://` 图片和已有的 `solar:` 图标；本地图片优先，离线可用且随市场版本缓存。
- `detail.format: "markdown"` 时，`path` 直接指向 Markdown 文件。
- `detail.format: "blocks"` 时，`path` 指向结构化详情 JSON；解析失败且声明了 `fallback` 时回退到 Markdown。
- `i18n[locale]` 可以覆盖格式和文件路径；未命中语言时使用顶层详情。
- 列表名称、简介可写在 `marketplace.json` 的 `detail.i18n[locale]`，正文可单独放在 `ability.json`
  的同语言引用中。Desktop 按语言、按字段合并二者：包内显式提供的字段优先，未提供的字段保留目录值；
  数组整体替换、不拼接，空数组和空正文保留其显式覆盖含义。
- 能力卡片、搜索和详情使用应用语言系统的当前语言，随应用切换即时更新；兼容 `zh` / `zh-CN`、
  `en` / `en-US` 等语言键。切换不需要重新下载市场或安装能力，旧快照在读取时同样应用合并规则。
- 所有相对路径都必须留在当前能力目录内。客户端限制描述文件、详情文件和图片大小，并拒绝非图片资源。

结构化详情由客户端白名单组件渲染，不执行仓库提供的 HTML、JavaScript、CSS、iframe 或自定义操作。当前区块包括 `hero`、`feature-grid`、`steps`、`showcase`、`image`、`gallery`、`stats`、`comparison`、`callout`、`markdown` 和 `links`：

```json
{
  "schemaVersion": 1,
  "blocks": [
    {
      "type": "hero",
      "title": "让 Agent 在真实浏览器里工作",
      "description": "品牌头图、徽章和图片由能力包声明，布局由 Desktop 统一渲染。",
      "image": "assets/logo.svg",
      "badges": ["可见窗口", "提交前确认"]
    },
    {
      "type": "feature-grid",
      "title": "Capabilities",
      "items": [
        { "title": "Current docs", "description": "Fetch version-specific documentation." },
        { "title": "Code examples", "description": "Add relevant examples to the context." }
      ]
    },
    { "type": "image", "src": "assets/preview.webp", "alt": "Context7 preview" },
    { "type": "markdown", "path": "README.md" },
    {
      "type": "links",
      "items": [{ "label": "Documentation", "href": "https://context7.com/docs" }]
    }
  ]
}
```

`markdown` 区块可使用内联 `content`，也可用 `path` 引用能力目录内的 Markdown 文件；二者必须且只能提供一个。
这允许在 `showcase`、`feature-grid` 等结构化区块之间插入长篇 Markdown，而不必把整篇正文转义成单行 JSON 字符串。

安装、权限、MCP 参数和 Bundle 成员选择仍由客户端固定区域渲染，详情文件不能覆盖这些安全相关交互。

## 候选验证与正式发布

官方市场仓库的 `.github/workflows/marketplace.yml` 对 `main` 的 PR 和推送运行候选校验，不会自动发版。手动触发并将 `confirm` 留空也只做验证。

工作流将 `.pi-square/marketplace.source.json` 中 `hostCommit` 指定的 pi-square 提交检出到 `.build/host`，将现有 `gh-pages` 检出到 `.build/previous`。在**市场仓库根目录**，按工作流完成冻结安装和宿主依赖构建后，可执行下列本地验证。`.build/host` 必须是独立的构建副本，市场构建会将插件源码装配到该副本，不要使用日常开发工作树。

```bash
node scripts/build.mjs
node scripts/verify.mjs
node --test scripts/*.test.mjs
```

候选目录位于 `out/catalog/`，制品位于 `out/artifacts/`。从同一市场仓库根目录继续运行 Desktop 隔离测试：

```bash
PI_SQUARE_MARKETPLACE_CANDIDATE_ROOT="$PWD/out/catalog" \
PI_SQUARE_MARKETPLACE_CANDIDATE_ARTIFACTS="$PWD/out/artifacts" \
pnpm -C .build/host/apps/desktop run test src/main/abilities/open-marketplace/marketplace-candidate.local.test.ts
```

候选测试以本地文件替代市场网络响应，不启动用户的 Desktop，也不发布。未设置 `PI_SQUARE_MARKETPLACE_CANDIDATE_ROOT` 时该测试跳过。构建和校验会核对生产清单、宿主版本、插件身份、API、权限与命令、归档资源和 SHA-256。已发布版本不得原地替换；修订插件必须提高版本。展示内容变化也要生成新的 `marketplaceVersion`。

**相同源码的双仓复验**：另在主仓使用 `production/common` 构建 `pnpm -C apps/desktop run build:presets:prebuilt`。对照两份 `apps/desktop/.artifacts/system-plugins.index.json` 的 `plugins` 字段，按插件 ID 和资源路径逐项比较摘要，再比较主仓 `packages/plugins/presets/<id>/release/` 与市场 `out/artifacts/` 下同名归档的完整字节。独立市场不携带单元测试，生产 CSS 不应从测试提取工具类。两侧使用同版工具链及一致的依赖相对布局；把整棵 `node_modules` 联接到另一工作区可能改变打包注释和分块名称。此检查用于核对同源基线，不要求独立升级后的市场版本与旧随包版相同，也不代替正式签名。

**正式发布必须另行授权**。仅官方市场仓库的 `main` 分支手动触发 `workflow_dispatch` 并显式填写 `confirm=publish`，才可进入 `marketplace-production` 发布作业。必须先通过候选校验，且对应的最低 Desktop 版本已有带制品的稳定 GitHub Release。工作流核对插件 Release 附件的地址和摘要，运行宿主的[发布检查](../scripts/release/check-plugin-marketplace-publication.mjs)，最后才快进 `gh-pages`。本地构建、PR 合并或仅固定宿主提交均不能代替正式发布。

## 本地缓存身份

客户端将 `sourceId`、`repository`、`ref` 和 `archiveUrl` 共同作为市场来源身份。每一种来源配置都使用独立的指纹缓存目录；修改仓库、分支或归档地址后，不会继续读取旧配置的缓存。

同一来源身份下，`marketplaceVersion` 对应的内容仍然不可变。来源身份发生变化时，即使新来源暂时使用相同的 `marketplaceVersion`，也允许下载并建立新的缓存快照。

启用目录自动更新时，能力页优先返回本地快照，并在后台检查远端清单；没有快照或版本变化时再拉取完整归档。手动刷新始终执行完整同步。客户端版本低于 `minAppVersion` 时不会激活新快照，有可用的旧快照时仍可浏览。缓存不能用于离线授权安装官方插件。

## 内置来源配置

- `PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY`：GitHub `owner/repo` 或 HTTPS 仓库 URL；未设置、空串或纯空白时使用 `pi-square-lab/pi-square-marketplace`。
- `PI_SQUARE_OPEN_MARKETPLACE_REF`：分支名；官方仓库默认 `gh-pages`，其他仓库默认 `main`。
- `PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL`：通常省略，按仓库和分支推导。覆盖值须为不含凭据、查询参数或片段的公开 HTTPS 归档地址。
