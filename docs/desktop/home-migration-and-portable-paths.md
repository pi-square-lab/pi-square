# pi-square 用户根、引导指针与便携路径

pi-square 不迁移其他产品的数据。首次使用只能登记空白目录；不要复制旧配置、密钥、会话、权限、插件、更新仓或标记。产品分离约束见[后续方向与验收顺序](../agent/durable-runtime/12-pi-square.md)。

## 引导顺序

[主进程入口](../../apps/desktop/src/main/entry.ts) 在业务模块和单实例锁之前确定应用名与用户根，把 GUI 的 `userData`、`sessionData` 指向根下的 `electron-user-data`。无头 CLI 使用独立 profile。旧产品环境覆盖不参与解析；启动不检查旧 profile 或待迁移清单，也不注册迁移、旧数据清理和跨根重启接口。

[引导库](../../packages/action-rpc/README.md) 依次选择 `PI_SQUARE_HOME`、用户目录下的 `PI_SQUARE_CONFIG_DIR`、本产品已验证指针的 `piSquareHome`、默认 `~/.pi-square`。前两个是显式隔离，不读取通用指针。普通启动不能把指针解析结果伪造成用户指定的环境覆盖。指针位置：

- Windows：`%APPDATA%\pi-square\home-pointer.json`
- macOS：`~/Library/Application Support/pi-square/home-pointer.json`
- Linux：`${XDG_CONFIG_HOME:-~/.config}/pi-square/home-pointer.json`

目录逐级查验，拒绝旧产品名称和链接；目录身份、用途及标记不匹配就停止。并发初始化只接受同一个独占创建的标记。已有指针不是新建许可，失去目标或发现残缺标记时不切换其他根、不自动修补。

## 缓存与路径

[存储设置](../../apps/desktop/src/main/storage/home-migration-service.ts) 显示当前根和缓存位置。显式隔离时缓存和 Windows 版本仓跟随当前根，不修改通用配置。普通启动允许选择跟随根或指定独立缓存位置，校验用途并写回指针，不搬移或清理原目录。设置缓存不代表开启更新或信任任何发行者。

`toPortablePiSquarePath` 与 `fromPortablePiSquarePath` 只处理本产品根下的 `$PI_SQUARE_HOME/<相对路径>`；其他绝对路径、旧令牌及远端 URI 不换根。路径转换不是授权。项目会话仅使用当前分片，打开前还要核验专属目录、族、会话、主体和有效租约。恢复和回退保留同一产品的物理归属与未决收据，不能靠复制标记认领目录。
