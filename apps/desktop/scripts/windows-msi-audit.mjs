import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { msiVersionNumber, testUpgradeCode } from "./windows-coexist.mjs";
import { WINDOWS_SANDBOX_BINARY_NAMES } from "./windows-sandbox-packaging.mjs";

const family = `{${testUpgradeCode}}`;
const guid = /^\{[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}\}$/;

// 只读 MSI 数据库和本升级族。禁止使用 Win32_Product（可能触发其他产品的修复）。
const inspect = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$engine = New-Object -ComObject WindowsInstaller.Installer
function Get-Field($target, $name, $params) {
  return ,$target.GetType().InvokeMember($name, 'GetProperty', $null, $target, $params)
}
function Invoke-Msi($target, $name, $params) {
  return ,$target.GetType().InvokeMember($name, 'InvokeMethod', $null, $target, $params)
}
function Rows($table, $columns) {
  $sql = 'SELECT ' + (($columns | ForEach-Object { [char]96 + $_ + [char]96 }) -join ',') + ' FROM ' + [char]96 + $table + [char]96
  $view = Invoke-Msi $db OpenView @($sql)
  try {
    $null = Invoke-Msi $view Execute $null
    while ($record = Invoke-Msi $view Fetch $null) {
      $row = @{}
      for ($i = 0; $i -lt $columns.Count; $i++) {
        $row[$columns[$i]] = Get-Field $record StringData @([int]($i+1))
      }
      $row
    }
  } finally { $null = Invoke-Msi $view Close $null }
}
if ($env:PI_SQUARE_AUDIT_MSI) {
  $db = Invoke-Msi $engine OpenDatabase @($env:PI_SQUARE_AUDIT_MSI, 0)
  $summary = Get-Field $db SummaryInformation @(0)
  $properties = @{}
  foreach ($row in (Rows Property @('Property','Value'))) {
    if ($row.Property -cin @('ProductName','ProductVersion','ProductCode','UpgradeCode','MSIINSTALLPERUSER','ALLUSERS','DISABLEROLLBACK')) {
      $properties[$row.Property] = $row.Value
    }
  }
  $sequence = @{}
  foreach ($row in (Rows InstallExecuteSequence @('Action','Sequence'))) { $sequence[$row.Action] = [int]$row.Sequence }
  $result = @{
    template = Get-Field $summary Property @(7)
    packageCode = Get-Field $summary Property @(9)
    properties = $properties
    sequence = $sequence
    tables = @(Rows _Tables @('Name') | ForEach-Object { $_.Name })
    upgrades = @(Rows Upgrade @('UpgradeCode','VersionMin','VersionMax','Attributes','ActionProperty'))
    conditions = @(Rows LaunchCondition @('Condition') | ForEach-Object { $_.Condition })
    cabinets = @(Rows Media @('Cabinet') | ForEach-Object { $_.Cabinet })
    files = @(Rows File @('FileName') | ForEach-Object { $_.FileName.Split('|')[-1] } |
      Where-Object { $_ -match '^(pi-square.*[.]exe|current[.]json|app[.]asar|app-update[.]yml)$' })
  }
} else {
  $list = Get-Field $engine RelatedProducts @('${family}')
  $items = @(for ($i = 0; $i -lt (Get-Field $list Count $null); $i++) {
    $code = Get-Field $list Item @($i)
    @{
      code = $code
      state = Get-Field $engine ProductState @($code)
      version = Get-Field $engine ProductInfo @($code,'VersionString')
      name = Get-Field $engine ProductInfo @($code,'ProductName')
    }
  })
  $result = @{ engine = Get-Field $engine Version $null; products = $items }
}
$result | ConvertTo-Json -Depth 5 -Compress
`;

function queryWindowsInstaller(path) {
	if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected Windows x64");
	const { SystemRoot } = process.env;
	const shell = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const output = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", inspect], {
		env: { SystemRoot, PI_SQUARE_AUDIT_MSI: path },
		encoding: "utf8", windowsHide: true, timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
	});
	return JSON.parse(output);
}

// electron-builder 可附带第四段构建号，Windows Installer 不用它判断升级。
function versionOf(value) {
	const version = value.replace(/^(\d+\.\d+\.\d+)\.\d+$/, "$1");
	msiVersionNumber(version);
	return version;
}

export function inspectMsiMetadata({ template, packageCode, properties, sequence, tables, upgrades, conditions, cabinets, files }) {
	const { ProductName, ProductCode, ProductVersion, UpgradeCode, MSIINSTALLPERUSER, ALLUSERS } = properties;
	if (ProductName !== "pi-square" || UpgradeCode !== family || !guid.test(ProductCode) || !guid.test(packageCode) ||
		!/^x64;/.test(template) || MSIINSTALLPERUSER !== "1" || ALLUSERS !== "2" || "DISABLEROLLBACK" in properties)
		throw new Error("Unexpected pi-square QA MSI identity, scope or rollback policy");
	const version = versionOf(ProductVersion);
	for (const table of ["Shortcut", "Registry", "RemoveRegistry", "ServiceInstall", "ServiceControl", "Environment",
		"CustomAction", "Class", "Extension", "ProgId", "MIME", "TypeLib", "SelfReg", "RemoveFile", "MoveFiles"]) {
		if (tables.includes(table)) throw new Error(`Unexpected QA MSI integration table: ${table}`);
	}
	// 文件表只用于拒绝缺件，不证明安装后的相对位置、文件内容或沙盒能力。
	if (!cabinets.length || cabinets.some((cabinet) => !/^#.+/.test(cabinet)) || files.includes("app-update.yml") ||
		files.filter((file) => file === "pi-square.exe").length !== 2 ||
		!["current.json", "app.asar", ...WINDOWS_SANDBOX_BINARY_NAMES].every((file) => files.includes(file)))
		throw new Error("Unexpected QA MSI payload");
	const replace = upgrades.find((row) => row.ActionProperty === "WIX_UPGRADE_DETECTED");
	const reject = upgrades.find((row) => row.ActionProperty === "WIX_DOWNGRADE_DETECTED");
	if (upgrades.length !== 2 || upgrades.some((row) => row.UpgradeCode !== family) || !replace || !reject ||
		replace.VersionMin || reject.VersionMax || versionOf(replace.VersionMax) !== version || versionOf(reject.VersionMin) !== version ||
		!["1", "513"].includes(replace.Attributes) || reject.Attributes !== "2" ||
		!conditions.some((value) => /^NOT WIX_DOWNGRADE_DETECTED$/i.test(value)))
		throw new Error("Unexpected QA MSI upgrade rules");
	// 如果先移除 A 再开启 B 的事务，B 写入失败时 Windows Installer 无法自动恢复 A。
	const { FindRelatedProducts, LaunchConditions, InstallInitialize, RemoveExistingProducts, InstallFinalize } = sequence;
	if (!(FindRelatedProducts > 0 && FindRelatedProducts < LaunchConditions && LaunchConditions < InstallInitialize &&
		InstallInitialize < RemoveExistingProducts && RemoveExistingProducts < InstallFinalize))
		throw new Error("MSI removal outside rollback transaction or missing downgrade check");
	return { version, productCode: ProductCode, packageCode };
}

export function checkMsiRegistration(stage, baseline, candidate, products) {
	if (msiVersionNumber(baseline.version) >= msiVersionNumber(candidate.version) ||
		baseline.productCode === candidate.productCode || baseline.packageCode === candidate.packageCode)
		throw new Error("Expected two distinct, increasing MSI generations");
	if (!["before", "baseline", "candidate", "removed"].includes(stage)) throw new Error("Unexpected registration stage");
	const expected = stage === "baseline" ? baseline : stage === "candidate" ? candidate : null;
	const [item] = products;
	if (expected ? products.length !== 1 || item.name !== "pi-square" || item.state !== 5 ||
		item.code !== expected.productCode || versionOf(item.version) !== expected.version : products.length !== 0)
		throw new Error(`Unexpected pi-square registration at ${stage}`);
}

async function sha256(file) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

async function inspectPackage(file, expectedHash) {
	const path = resolve(file);
	if (!/^[a-f0-9]{64}$/.test(expectedHash) || !/^[A-Za-z]:\\/.test(path) || !path.endsWith(".msi") ||
		(await realpath(path)) !== path) throw new Error("Expected a local QA MSI and independent SHA-256");
	const info = await lstat(path);
	if (!info.isFile() || info.nlink !== 1 || !info.size || (await sha256(path)) !== expectedHash)
		throw new Error("Unexpected QA MSI file or digest");
	const metadata = inspectMsiMetadata(queryWindowsInstaller(path));
	if (basename(path) !== `pi-square-${metadata.version}-win-x64.msi` || (await sha256(path)) !== expectedHash)
		throw new Error("Mismatched or changed MSI artifact");
	return { ...metadata, sha256: expectedHash };
}

if (import.meta.main) {
	const [stage, first, firstHash, second, secondHash] = process.argv.slice(2);
	if (stage === "inventory" && process.argv.length === 3) {
		console.log(JSON.stringify({ family, ...queryWindowsInstaller() }));
	} else {
		if (process.argv.length !== 7) throw new Error("Expected inventory or <stage> <A.msi> <sha256> <B.msi> <sha256>");
		const baseline = await inspectPackage(first, firstHash);
		const candidate = await inspectPackage(second, secondHash);
		const { engine, products } = queryWindowsInstaller();
		checkMsiRegistration(stage, baseline, candidate, products);
		console.log(JSON.stringify({ stage, engine, family, baseline, candidate, products }));
	}
}
