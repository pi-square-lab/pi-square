#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef SourceDir
  #error SourceDir is required
#endif
#ifndef OutputDir
  #error OutputDir is required
#endif
#ifndef Arch
  #error Arch is required
#endif

; Must match appId in scripts/prepare-pack.js and WINDOWS_APP_USER_MODEL_ID in
; src/main/windows-taskbar-identity.ts, otherwise a pinned shortcut and the running
; application show up as two taskbar buttons.
#define AppUserModelId "dev.pi-square.desktop"

[Setup]
; pi-square-exclusive Inno Setup AppId (kept in sync with
; native/windows-installer/version.go and build-inno-installer.mjs).
AppId={{7DDA081C-0165-4D93-939C-67C8CD7BD17B}
AppName=pi-square
AppVerName=pi-square {#AppVersion}
AppVersion={#AppVersion}
AppPublisher=pi-square
DefaultDirName={localappdata}\Programs\pi-square
DefaultGroupName=pi-square
OutputDir={#OutputDir}
OutputBaseFilename=pi-square-{#AppVersion}-win-{#Arch}
SetupIconFile={#SourceDir}\versions\{#AppVersion}\resources\build\icon.ico
UninstallDisplayIcon={app}\pi-square.exe
Compression=lzma2/max
SolidCompression=no
PrivilegesRequired=lowest
; QA must not follow installation redirects or stop a running application.
RedirectionGuard=yes
; QA installs use a dedicated location, never a previous product directory.
DisableDirPage=yes
UsePreviousAppDir=no
DisableProgramGroupPage=yes
AllowNoIcons=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
MinVersion=10.0
VersionInfoVersion={#AppVersion}

#if Arch == "x64"
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#elif Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
  #error Unsupported architecture
#endif

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl,{#SourcePath}\installer.zh-cn.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
chinesesimplified.UnsafeTarget=仅允许全新安装到默认目录。目标已存在、不可验证或包含重定向。
english.UnsafeTarget=QA requires a fresh default installation path. The target exists, cannot be verified or is redirected.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Dirs]
Name: "{app}\versions"

[Files]
Source: "{#SourceDir}\pi-square.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\current.json"; DestDir: "{app}"; Flags: ignoreversion
; app.asar is already an archive. Keeping it uncompressed lets the outer blockmap
; reuse unchanged chunks instead of invalidating one large LZMA2 stream.
Source: "{#SourceDir}\versions\{#AppVersion}\*"; DestDir: "{app}\versions\{#AppVersion}"; Excludes: "resources\app.asar"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\versions\{#AppVersion}\resources\app.asar"; DestDir: "{app}\versions\{#AppVersion}\resources"; Flags: ignoreversion nocompression

[Icons]
Name: "{group}\pi-square"; Filename: "{app}\pi-square.exe"; AppUserModelID: "{#AppUserModelId}"
Name: "{autodesktop}\pi-square"; Filename: "{app}\pi-square.exe"; AppUserModelID: "{#AppUserModelId}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Classes\pi-square"; ValueType: string; ValueName: ""; ValueData: "URL:pi-square Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\pi-square"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\pi-square\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\pi-square.exe,0"
Root: HKCU; Subkey: "Software\Classes\pi-square\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\pi-square.exe"" ""%1"""

[Run]
Filename: "{app}\pi-square.exe"; Description: "{cm:LaunchProgram,pi-square}"; Flags: nowait postinstall skipifsilent

[Code]
const
  FILE_ATTRIBUTE_REPARSE_POINT = $400;

function QueryAttributes(Name: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function IsFreshTarget(Target: String): Boolean;
var
  Current, Parent: String;
  Attributes, ErrorCode: LongWord;
begin
  Result := False;
  if CompareText(Target, ExpandConstant('{localappdata}\Programs\pi-square')) <> 0 then Exit;
  if (Length(Target) < 4) or (Copy(Target, 2, 2) <> ':\') then Exit;
  { Check each parent before naming any child. An existing target is never an upgrade grant. }
  Current := Copy(Target, 1, 3);
  while Length(Current) < Length(Target) do begin
    Parent := Current;
    repeat
      Current := Copy(Target, 1, Length(Current) + 1);
    until (Length(Current) = Length(Target)) or (Target[Length(Current) + 1] = '\');
    Attributes := QueryAttributes(Current);
    if Attributes = $FFFFFFFF then begin
      ErrorCode := DLLGetLastError;
      Result := (ErrorCode = 2) or (ErrorCode = 3);
      Exit;
    end;
    if (Current = Target) or ((Attributes and FILE_ATTRIBUTE_REPARSE_POINT) <> 0) or
       ((Attributes and $10) = 0) or (Current = Parent) then Exit;
    Current := AddBackslash(Current);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not IsFreshTarget(ExpandConstant('{app}')) then Result := CustomMessage('UnsafeTarget');
end;

function InitializeSetup(): Boolean;
begin
  Result := (ExpandConstant('{param:PI_SQUARE_UPDATE|}') = '') and
    (ExpandConstant('{param:TENGENUPDATE|}') = '') and
    (ExpandConstant('{param:DIR|}') = '') and
    (ExpandConstant('{param:LOADINF|}') = '');
end;
