# @pi-square/action-rpc

pi-square 桌面端本机 HTTP JSON RPC、端点发现和用户根引导。`actions.*` 和仅开发态的 `debug.*` 共用一个受认证的回环端点。包内不定义桌面业务能力。

## 数据根和更新目录

在写入业务配置、初始化 Electron profile 或打开会话之前调用 `getPiSquareHomePath()`。优先级为 `PI_SQUARE_HOME`（绝对路径或 `~/`）→ `PI_SQUARE_CONFIG_DIR`（用户目录下的单个目录名）→ 已验证的引导指针 → `~/.pi-square`。两个环境覆盖都会绕过普通引导指针，更新缓存和版本仓随隔离根走。便携路径令牌为 `$PI_SQUARE_HOME`。

- 首次初始化只允许缺失或空白的受信目录。`.pi-square-owner.json` 保存 `schemaVersion: 1`、`product: "pi-square"`、`kind`、规范绝对路径 `root`、目录 `dev` 和 `ino` 的十进制字符串及 UUID `id`。用户根、引导目录、更新缓存和版本仓分别使用 `home`、`bootstrap`、`update-cache`、`update-store`。不能直接复制标记去认领已有数据。
- 默认引导目录为平台用户配置目录下的 `pi-square`，用 `PI_SQUARE_BOOTSTRAP_CONFIG_DIR` 指定隔离目录。`home-pointer.json` 使用 `schemaVersion: 2`、`product: "pi-square"`、`bootstrapId`。指针的 `piSquareHome`、`updateCacheDir`、`updateStoreRoot` 分别绑定 `homeId`、`cacheId`、`storeId`。缺失指针允许使用默认根；无效指针、错误身份、已指向但丢失的目录均报错，不回落。
- 只用 `readPiSquareBootstrapPointer()` 取得已验证记录。不提供迁移计划和旧目录清理接口；带有旧清理授权的指针拒绝使用。`readPiSquareHomeAuth()` 只在核实已有归属后读取用户根的 `auth.json`，不能将子目录的模型授权作为登录凭据。
- `openCredentialDirectory(directory, initialize)` 对凭据子目录单独登记 `credentials`，未登记的非空目录拒绝接管。仅处理产品专属记录文件；调用方须核验目录 ID、引用和加密后端。只读模式不创建目录。
- 目录逐级拒绝链接；引导、标记与端点文件拒绝多重硬链接。后续业务文件和会话族仍须由其所有者自行校验，根标记不替代授权或系统权限。

## 端点发布与发现

宿主用 `writeActionRpcEndpoint(endpoint, options?)` 发布 `startLocalRpcServer()` 返回的端点，退出时调用 `removeActionRpcEndpointIfOwned(endpoint, options?)`。读取方使用 `await readActionRpcEndpoint(options?)`。`options` 与用户根解析共用 `BootstrapResolveOptions`，显式的 `PI_SQUARE_ACTION_RPC_ENDPOINT_FILE` 必须等于当前根的 `action-server.json`。

端点文件按 `schemaVersion: 1`、`product: "pi-square"` 和 `homeId` 校验，只接受 `http://127.0.0.1:<port>`。调用方不应自行读写裸端点 JSON。端点不存在时客户端返回 `ENOENT`，不创建用户根；归属错误时明确拒绝。
