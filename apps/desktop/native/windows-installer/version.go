package main

// 仅接受独立 QA 安装族；构建脚本通过 -X 注入的值必须与此常量相同。
const qaAppID = "{7DDA081C-0165-4D93-939C-67C8CD7BD17B}"

var (
	appVersion = "0.0.0"
	appArch    = "x64"
	appID      = qaAppID
)
