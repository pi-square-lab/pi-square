# 快速开始

从零搭建、构建、安装、调试一个 pi-square 桌面插件。

## 0. 在仓库外开发（推荐给 Agent）

你不需要 pi-square 的源码仓库。任意空目录里：

```bash
npx @pi-square-lab/plugin-cli init --id my-plugin --name "My Plugin"
cd my-plugin && pnpm install
```

脚手架会落下一份 `AGENTS.md`，把「先读手册再写代码」这条规矩和构建安装闭环交代清楚。

**手册就在工程里**——它随 `@pi-square-lab/plugin-sdk` 一起装进 `node_modules`：

```bash
npx pi-square-plugin-cli docs      # 装完依赖后可用；未装时用 npx @pi-square-lab/plugin-cli docs + 它对应的 SDK 版本
```

**不要硬编码那个路径**：工作区可能把依赖提升到仓库根，一仓多插件时各插件还可能钉不同的
SDK 版本。这条命令按 Node 的解析规则找，拿回来的永远是当前工程实际编译所针对的那一份。

这一点很重要：手册与 SDK 同版本发布，因此它描述的合同**就是你即将编译的合同**。从网络现取
最新文档做不到这一点——那会教你写出用户宿主还不支持的东西，而 UI 槽位这类缺失不会在构建期
暴露，装上去只是静默跳过。

上述脚手架用于开发和构建，不授予 Desktop 安装权限。官方插件在[独立市场](https://github.com/pi-square-lab/pi-square-marketplace)按生产随包清单构建，不使用 CLI 自动登记或本地直装。

## 前置条件

- `@pi-square-lab/plugin-cli` 要求 Node.js 24 或更高版本。仓库开发使用 Node.js 24.24.0 LTS 与 [pnpm 12](https://pnpm.io/)，外部插件可直接使用标准 Vite。
- 一个 pi-square 桌面 App（用于安装调试）。
- 插件用 React 19 + TypeScript + Vite，经 **Module Federation** 打成 remote。

## 1. 项目结构

一个最小插件项目：

```text
my-plugin/
  plugin.json          # 清单（见 manifest.md）
  ability.json         # 可选：能力详情页（见 ability-details.md）
  presentation/        # 可选：详情页 Markdown 与图片
    README.md
  package.json
  tsconfig.json
  vite.config.ts       # Module Federation + Tailwind
  src/
    index.tsx          # 插件入口：export default definePlugin(...)
    style.css          # Tailwind 入口，也可包含插件业务 CSS
```

构建产物（`dist/`）形如：

```text
dist/
  mf-manifest.json     # MF 清单（plugin.json 的 entry 指向它）
  remoteEntry.js       # MF remote 入口
  style.css            # Tailwind 生成的 utilities（由入口 import 产出）
```

## 2. package.json

```json
{
  "name": "my-plugin",
  "private": true,
  "type": "module",
  "scripts": {
	"dev": "pi-square-plugin dev",
    "build": "vp build",
    "check": "tsc --noEmit"
  },
  "devDependencies": {
    "@tailwindcss/vite": "^4.1.12",
    "@types/react": "^19.3.3",
    "@types/react-dom": "^19.3.0",
    "@pi-square-lab/plugin-sdk": "^0.1.1",
    "@pi-square-lab/plugin-vite": "^0.1.1",
    "react": "19.3.1",
    "react-dom": "19.3.1",
    "tailwindcss": "^4.1.12",
    "typescript": "7.0.2",
    "vite": "npm:@voidzero-dev/vite-plus-core@8.4.2000",
    "vite-plus": "1.10.0"
  }
}
```

> `react` / `react-dom` 仅用于类型与本地构建——运行时由**宿主作为共享单例提供**，不会打进你的 bundle（见 [styling-and-pitfalls.md](./styling-and-pitfalls.md)）。`@pi-square-lab/plugin-sdk` 同理：构建时被 external 化，运行时由宿主提供。可选 UI primitives `@pi-square-lab/ui`（`Button` / `Dialog` / `Switch`…）需要同时设置 `hostUi: true` 并在 `devDependencies` 声明；没有使用时两者都不要添加。仓库内插件用 `workspace:*` 直链源码，构建脚本用 `vp build`；新建插件使用 pnpm 12 和 Vite+，第三方项目仍可使用标准 Vite 7/8。

## 3. vite.config.ts

用 `@pi-square-lab/plugin-vite` 的 `piSquarePluginFederation` 封装 Module Federation；**UI 插件请始终接 Tailwind**（样式只走 className，见 [styling-and-pitfalls.md](./styling-and-pitfalls.md)）：

```ts
import tailwindcss from "@tailwindcss/vite";
import { piSquarePluginFederation } from "@pi-square-lab/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    tailwindcss(),
    piSquarePluginFederation({
      name: "my_plugin",        // MF remoteName，与 plugin.json.moduleFederation.remoteName 一致
      entry: "./src/index.tsx", // 入口（默认即此）
      expose: "./plugin",       // 暴露名（默认 "./plugin"，与 plugin.json.moduleFederation.expose 一致）
      // hostUi: true,           // 仅在导入 @pi-square-lab/ui 时开启
      // package: true,         // 见 §5：构建后自动产出 release/<id>-<version>.pisquarepkg
    }),
  ],
  esbuild: { jsx: "automatic", jsxImportSource: "react" },
});
```

`piSquarePluginFederation` 默认把 `react` / `react-dom` / `@pi-square-lab/plugin-sdk` 设为 `singleton`、`import:false`（用宿主的），生产构建时 external 化 SDK。设置 `hostUi: true` 后才会以相同方式共享并 external 化 `@pi-square-lab/ui`。构建产出 `mf-manifest.json` + `remoteEntry.js`，CSS 落 `dist/style.css`。

它还会在插件 Tailwind 编译前自动接入 plugin-sdk 的宿主主题 Token 契约，因此
`text-foreground`、`text-muted-foreground/50`、`bg-card` 等语义类可以直接使用；
无需在插件中导入 Desktop CSS 或手写 `@theme` 映射。

## 4. 样式入口 src/style.css

插件 CSS 会由 `piSquarePluginFederation` 自动限定到插件根节点，并由宿主放入低优先级 layer；
不需要手写插件 id 前缀或 `@layer`。需要 Tailwind 时可以直接：

```css
@import "tailwindcss";

/* 可选：正常编写插件业务 CSS */
.panel button {
  min-width: 6rem;
}
```

## 5. 入口 src/index.tsx

```tsx
import { definePlugin } from "@pi-square-lab/plugin-sdk";
import { useState } from "react";
import "./style.css";

function MyPanel() {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  // 可以使用 Tailwind className，也可以使用插件自己的 CSS
  return (
    <div className="flex flex-col gap-2 p-3 text-sm text-foreground">
      <button
        type="button"
        className="rounded-md border border-border bg-accent px-2 py-1"
        onClick={() => setOpen(false)}
      >
        关闭
      </button>
    </div>
  );
}

export default definePlugin({
  activate(ctx) {
    // ctx 提供全部能力出口，按需注册贡献 / 调用能力
    ctx.ui.registerGlobalSlot({ id: "root", component: MyPanel });
    const subscription = createMySubscription();
    // cleanup 只属于本次 activation；热更新的新旧实例不会互相清理。
    return () => subscription.dispose();
  },
});
```

`definePlugin` 只是身份函数。`activate()` 可返回 cleanup 函数或 `Disposable`；有状态资源优先使用这种 activation-scoped cleanup。旧插件的模块级 `deactivate()` 仍兼容。也可不用它、直接 `export function activate(ctx) {}` —— 宿主两种形态都认。

> **顶层禁用共享依赖（含 JSX）**：MF 的 react / jsx-runtime 是异步填充的，bootstrap 完成前为 `undefined`。模块顶层写 `const ICON = <svg/>` 会在求值时抛 `TypeError: ... is not a function`，整个插件加载失败。把这类 JSX 放进 `activate()` 或组件函数体内。详见 [styling-and-pitfalls.md](./styling-and-pitfalls.md)。

## 6. 构建与打包

```bash
pnpm run build      # 产出 dist/（mf-manifest.json + remoteEntry.js + style.css）
```

发布需要一个 **`.pisquarepkg` 插件包**。它使用 ZIP 容器，根目录放 `plugin.json`，其下 `dist/`。两种方式：

- **自动**：`piSquarePluginFederation({ ..., package: true })`，`vite build` 后自动产出 `release/<id>-<version>.pisquarepkg`（打包 `plugin.json` + `dist/` + 清单声明的 `styles` / `agent.promptPaths` / `agent.skillPaths`；存在 `ability.json` 时也打包它和 `presentation/`）。
- **手动**：自行用 ZIP 容器打包 `plugin.json` 与 `dist/`，并使用 `.pisquarepkg` 扩展名：

  ```text
  my-plugin.pisquarepkg
    plugin.json
    ability.json                 # 可选
    presentation/               # 使用 ability.json 时可选
      README.md
    dist/
      mf-manifest.json
      remoteEntry.js
      style.css
  ```

> 归档根目录必须有 `plugin.json`，或只含**一个**顶层文件夹、`plugin.json` 在其中。
> 能力详情是可选的；需要 showcase、功能网格、图片或长篇 Markdown 时见 [ability-details.md](./ability-details.md)。

官方市场仅使用 schema v3。`source.path` 保存展示资料；`releases[]` 记录版本、最低宿主版本、API、权限、命令、同仓 Release 下载地址与 SHA-256。安装包不提交到源码仓库。

## 7. 安装

在「能力」选择可安装的官方条目。只有本版宿主已验证的同 ID 随包插件可被受管版本替代，系统专用项除外。首次允许同版，更新只允许升版。安装后手动选择权限、命令和是否启用，升级也需重新授权。卸载恢复随包版本。详见[系统插件](./system-plugins.md)。

`~/.pi-square/marketplace-plugins/<id>/current.json` 是受管收据而非授权来源。不要手改文件或复制其他产品的收据。当前 Desktop 不接受本地插件包、URL、npm 或开发链接。

## 8. 验证

仓库内执行 `pnpm -C apps/desktop run build:presets` 构建当前选择的随包插件。修改官方市场时，在市场仓库执行固定宿主提交对应的冻结安装、构建与候选验收，核对生成的索引和每份制品。测试不写入真实用户目录。

## 下一步

- 清单全字段：[manifest.md](./manifest.md)
- 权限：[permissions.md](./permissions.md)
- UI 扩展点：[ui-slots.md](./ui-slots.md)
- 消息卡片：[message-cards.md](./message-cards.md)
- 对话 / 命令 / 文件 / 图像 / i18n：[conversation-and-agent.md](./conversation-and-agent.md)
- **MCP 三源聚合**：[mcp.md](./mcp.md)
- 样式与陷阱：[styling-and-pitfalls.md](./styling-and-pitfalls.md)
