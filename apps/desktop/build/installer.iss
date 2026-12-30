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
; The runtime uses this Inno-only directory to leave protocol ownership with Setup.
UninstallFilesDir={app}\uninstall-inno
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
chinesesimplified.ProtocolConflict=pi-square 协议已登记，或无法安全确认登记归属。安装已停止。
english.ProtocolConflict=The pi-square protocol is already registered or its ownership cannot be verified. Installation stopped.
chinesesimplified.ProtocolRetained=无法确认 pi-square 协议仍归本次安装所有，或无法安全移除。卸载程序未修改该协议。
english.ProtocolRetained=Ownership of the pi-square protocol could not be verified or it could not be removed safely. The uninstaller left it unchanged.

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
Source: "{#SourceDir}\versions\{#AppVersion}\resources\app.asar"; DestDir: "{app}\versions\{#AppVersion}\resources"; Flags: ignoreversion nocompression; AfterInstall: StageProtocol

[Icons]
Name: "{group}\pi-square"; Filename: "{app}\pi-square.exe"; AppUserModelID: "{#AppUserModelId}"
Name: "{autodesktop}\pi-square"; Filename: "{app}\pi-square.exe"; AppUserModelID: "{#AppUserModelId}"; Tasks: desktopicon

[Run]
Filename: "{app}\pi-square.exe"; Description: "{cm:LaunchProgram,pi-square}"; Flags: nowait postinstall skipifsilent

[Code]
const
  ProtocolPath = 'Software\Classes\pi-square';
  KEY_WOW64_32KEY = $200;
  KEY_WOW64_64KEY = $100;
  KEY_QUERY_VALUE = 1;
  KEY_SET_VALUE = 2;
  REG_OPTION_OPEN_LINK = 8;
  REG_CREATED_NEW_KEY = 1;
  ERROR_FILE_NOT_FOUND = 2;
  INVALID_HANDLE_VALUE = $FFFFFFFF;
  REG_SZ = 1;

type
  TFileAttributes = record
    Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh, SizeHigh, SizeLow: LongWord;
  end;

var
  PendingProtocol: THandle;

function GetFileAttributesExW(Path: String; Level: Integer; var Info: TFileAttributes): BOOL;
  external 'GetFileAttributesExW@kernel32.dll stdcall';
function CreateTransaction(Security, Id, Options, Isolation, Flags, Timeout, Description: LongWord): THandle;
  external 'CreateTransaction@ktmw32.dll stdcall';
function CommitTransaction(Transaction: THandle): BOOL;
  external 'CommitTransaction@ktmw32.dll stdcall';
function CloseHandle(Handle: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';
function RegOpenKeyExW(Root: LongWord; Path: String; Options, Access: LongWord; var Key: THandle): Integer;
  external 'RegOpenKeyExW@advapi32.dll stdcall';
function RegOpenKeyTransactedW(Root: LongWord; Path: String; Options, Access: LongWord;
  var Key: THandle; Transaction: THandle; Reserved: LongWord): Integer;
  external 'RegOpenKeyTransactedW@advapi32.dll stdcall';
function RegCreateKeyTransactedW(Root: LongWord; Path: String; Reserved, ClassName, Options, Access, Security: LongWord;
  var Key: THandle; var Disposition: LongWord; Transaction: THandle; Extra: LongWord): Integer;
  external 'RegCreateKeyTransactedW@advapi32.dll stdcall';
function RegQueryInfoKeyW(Key: THandle; ClassName, ClassSize, Reserved: LongWord; var Children: LongWord;
  MaxName, MaxClass: LongWord; var Values: LongWord; MaxValue, MaxData, Security, LastWrite: LongWord): Integer;
  external 'RegQueryInfoKeyW@advapi32.dll stdcall';
function RegSetValueExW(Key: THandle; Name: String; Reserved, ValueType: LongWord; Data: String; Size: LongWord): Integer;
  external 'RegSetValueExW@advapi32.dll stdcall';
function RegQueryValueExW(Key: THandle; Name: String; Reserved: LongWord; var ValueType: LongWord;
  Data: String; var Size: LongWord): Integer;
  external 'RegQueryValueExW@advapi32.dll stdcall';
function RegDeleteKeyTransactedW(Root: LongWord; Path: String; View, Reserved: LongWord;
  Transaction: THandle; Extra: LongWord): Integer;
  external 'RegDeleteKeyTransactedW@advapi32.dll stdcall';
function RegCloseKey(Key: THandle): Integer;
  external 'RegCloseKey@advapi32.dll stdcall';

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

{ Only an explicit missing-key result permits a new registration. Access denied is not absence. }
function ProtocolAbsent(Root, View: LongWord): Boolean;
var
  Status: Integer;
  Key: THandle;
begin
  Status := RegOpenKeyExW(Root, ProtocolPath, REG_OPTION_OPEN_LINK, KEY_QUERY_VALUE or View, Key);
  if Status = 0 then RegCloseKey(Key);
  Result := Status = ERROR_FILE_NOT_FOUND;
end;

function ProtocolAvailable: Boolean;
begin
  Result := ProtocolAbsent(HKCU, KEY_WOW64_64KEY) and ProtocolAbsent(HKCU, KEY_WOW64_32KEY) and
    ProtocolAbsent(HKLM, KEY_WOW64_64KEY) and ProtocolAbsent(HKLM, KEY_WOW64_32KEY);
end;

{ Both operations use the same five-node schema. A matched count plus every required name
  excludes extra values or subkeys, including those under shell and open. }
function ProtocolKey(Transaction: THandle; Suffix: String; ExpectedChildren, ExpectedValues: LongWord;
  Removing: Boolean; var Key: THandle): Boolean;
var
  Children, Values, Disposition: LongWord;
begin
  Result := False;
  if Removing then begin
    if RegOpenKeyTransactedW(HKCU, ProtocolPath + Suffix, REG_OPTION_OPEN_LINK,
      KEY_QUERY_VALUE or KEY_WOW64_64KEY, Key, Transaction, 0) <> 0 then Exit;
    Result := (RegQueryInfoKeyW(Key, 0, 0, 0, Children, 0, 0, Values, 0, 0, 0, 0) = 0) and
      (Children = ExpectedChildren) and (Values = ExpectedValues);
  end else begin
    if RegCreateKeyTransactedW(HKCU, ProtocolPath + Suffix, 0, 0, 0, KEY_SET_VALUE or KEY_WOW64_64KEY,
      0, Key, Disposition, Transaction, 0) <> 0 then Exit;
    Result := Disposition = REG_CREATED_NEW_KEY;
  end;
  if not Result then RegCloseKey(Key);
end;

function ProtocolValue(Key: THandle; Name, Expected: String; Removing: Boolean): Boolean;
var
  Actual: String;
  ValueType, Size, ExpectedSize: LongWord;
begin
  Expected := Expected + #0;
  ExpectedSize := Length(Expected) * 2;
  if not Removing then begin
    Result := RegSetValueExW(Key, Name, 0, REG_SZ, Expected, ExpectedSize) = 0;
    Exit;
  end;
  Size := ExpectedSize;
  SetLength(Actual, Length(Expected));
  Result := (RegQueryValueExW(Key, Name, 0, ValueType, Actual, Size) = 0) and
    (ValueType = REG_SZ) and (Size = ExpectedSize) and (Actual = Expected);
end;

function CheckProtocol(Transaction: THandle; Removing: Boolean): Boolean;
var
  Key: THandle;
  Owner, Launcher: String;
  Info: TFileAttributes;
begin
  Result := False;
  { Bind the registration to the fresh installation directory, not just a version or a path. }
  if not GetFileAttributesExW(ExpandConstant('{app}'), 0, Info) then Exit;
  if ((Info.Attributes and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) <> $10) or
    ((Info.CreatedHigh = 0) and (Info.CreatedLow = 0)) then Exit;
  Owner := '{#AppUserModelId}:{#AppVersion}:' + IntToStr(Info.CreatedHigh) + ':' + IntToStr(Info.CreatedLow);
  Launcher := ExpandConstant('{app}\pi-square.exe');
  if not ProtocolKey(Transaction, '', 2, 3, Removing, Key) then Exit;
  try
    if not ProtocolValue(Key, 'pi-square Owner', Owner, Removing) or
       not ProtocolValue(Key, '', 'URL:pi-square Protocol', Removing) or
       not ProtocolValue(Key, 'URL Protocol', '', Removing) then Exit;
  finally
    RegCloseKey(Key);
  end;
  if not ProtocolKey(Transaction, '\DefaultIcon', 0, 1, Removing, Key) then Exit;
  try
    if not ProtocolValue(Key, '', Launcher + ',0', Removing) then Exit;
  finally
    RegCloseKey(Key);
  end;
  if not ProtocolKey(Transaction, '\shell', 1, 0, Removing, Key) then Exit;
  RegCloseKey(Key);
  if not ProtocolKey(Transaction, '\shell\open', 1, 0, Removing, Key) then Exit;
  RegCloseKey(Key);
  if not ProtocolKey(Transaction, '\shell\open\command', 0, 1, Removing, Key) then Exit;
  try
    Result := ProtocolValue(Key, '', '"' + Launcher + '" "%1"', Removing);
  finally
    RegCloseKey(Key);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not IsFreshTarget(ExpandConstant('{app}')) then Result := CustomMessage('UnsafeTarget')
  else if not ProtocolAvailable then begin
    Log('pi-square protocol conflict: existing or inaccessible registration');
    Result := CustomMessage('ProtocolConflict');
  end;
end;

{ Stage during [Files] so a conflicting writer stops installation. Closing an uncommitted
  handle rolls back the registry transaction; never fall back to unconditional writes. }
procedure StageProtocol;
begin
  if (PendingProtocol <> 0) or not ProtocolAvailable then begin
    Log('pi-square protocol conflict: registration changed after preflight');
    RaiseException(CustomMessage('ProtocolConflict'));
  end;
  PendingProtocol := CreateTransaction(0, 0, 0, 0, 0, 0, 0);
  if (PendingProtocol = INVALID_HANDLE_VALUE) or not CheckProtocol(PendingProtocol, False) then begin
    if PendingProtocol <> INVALID_HANDLE_VALUE then CloseHandle(PendingProtocol);
    PendingProtocol := 0;
    Log('pi-square protocol conflict: exclusive registration failed');
    RaiseException(CustomMessage('ProtocolConflict'));
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then begin
    if PendingProtocol = 0 then RaiseException(CustomMessage('ProtocolConflict'));
    if not CommitTransaction(PendingProtocol) then begin
      Log('pi-square protocol conflict: registration could not be committed');
      RaiseException(CustomMessage('ProtocolConflict'));
    end;
    CloseHandle(PendingProtocol);
    PendingProtocol := 0;
  end;
end;

procedure DeinitializeSetup;
begin
  if (PendingProtocol <> 0) and (PendingProtocol <> INVALID_HANDLE_VALUE) then CloseHandle(PendingProtocol);
end;

function RemoveOwnedProtocol: Boolean;
var
  Transaction: THandle;
begin
  Result := False;
  Transaction := CreateTransaction(0, 0, 0, 0, 0, 0, 0);
  if Transaction = INVALID_HANDLE_VALUE then Exit;
  try
    if not CheckProtocol(Transaction, True) then Exit;
    { Non-recursive leaf deletion only. The first failure rolls back the entire operation. }
    if RegDeleteKeyTransactedW(HKCU, ProtocolPath + '\shell\open\command', KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;
    if RegDeleteKeyTransactedW(HKCU, ProtocolPath + '\shell\open', KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;
    if RegDeleteKeyTransactedW(HKCU, ProtocolPath + '\shell', KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;
    if RegDeleteKeyTransactedW(HKCU, ProtocolPath + '\DefaultIcon', KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;
    if RegDeleteKeyTransactedW(HKCU, ProtocolPath, KEY_WOW64_64KEY, 0, Transaction, 0) <> 0 then Exit;
    Result := CommitTransaction(Transaction);
  finally
    CloseHandle(Transaction);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then begin
    if not RemoveOwnedProtocol then begin
      Log('pi-square protocol conflict: missing, changed or unverifiable registration; no cleanup committed');
      if not UninstallSilent then
        SuppressibleMsgBox(CustomMessage('ProtocolRetained'), mbInformation, MB_OK, IDOK);
    end;
  end;
end;

function InitializeSetup(): Boolean;
begin
  Result := (ExpandConstant('{param:PI_SQUARE_UPDATE|}') = '') and
    (ExpandConstant('{param:TENGENUPDATE|}') = '') and
    (ExpandConstant('{param:DIR|}') = '') and
    (ExpandConstant('{param:LOADINF|}') = '');
end;
