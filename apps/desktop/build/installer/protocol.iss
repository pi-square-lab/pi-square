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
  InstalledRoot, InstalledVersion: String;
  PendingProtocol: THandle;
  ProtocolCommitted: Boolean;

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

{ Only an explicit missing-key result permits a new registration. Access denied is not absence. }
function RegistrationAbsent(Root, View: LongWord; Path: String): Boolean;
var
  Status: Integer;
  Key: THandle;
begin
  Status := RegOpenKeyExW(Root, Path, REG_OPTION_OPEN_LINK, KEY_QUERY_VALUE or View, Key);
  if Status = 0 then RegCloseKey(Key);
  Result := Status = ERROR_FILE_NOT_FOUND;
end;

function ProtocolAbsent(Root, View: LongWord): Boolean;
begin
  Result := RegistrationAbsent(Root, View, ProtocolPath);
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

function CheckProtocol(Transaction: THandle; Removing: Boolean; Root, Version: String): Boolean;
var
  Key: THandle;
  Owner, Launcher: String;
  Info: TFileAttributes;
begin
  Result := False;
  if not GetFileAttributesExW(Root, 0, Info) then Exit;
  if ((Info.Attributes and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) <> $10) or
    ((Info.CreatedHigh = 0) and (Info.CreatedLow = 0)) then Exit;
  Owner := '{#AppUserModelId}:' + Version + ':' + IntToStr(Info.CreatedHigh) + ':' + IntToStr(Info.CreatedLow);
  Launcher := AddBackslash(Root) + 'pi-square.exe';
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

{ A user-level handler is shared by the two WOW64 views. Never claim a machine handler. }
function OwnedProtocol(Transaction: THandle): Boolean;
begin
  Result := ProtocolAbsent(HKLM, KEY_WOW64_64KEY) and ProtocolAbsent(HKLM, KEY_WOW64_32KEY) and
    CheckProtocol(Transaction, True, InstalledRoot, InstalledVersion);
end;

function RefreshOwner(Transaction: THandle): Boolean;
var
  Key: THandle;
  Info: TFileAttributes;
begin
  Result := False;
  if not OwnedProtocol(Transaction) then Exit;
  if not GetFileAttributesExW(InstalledRoot, 0, Info) then Exit;
  if RegOpenKeyTransactedW(HKCU, ProtocolPath, REG_OPTION_OPEN_LINK, KEY_SET_VALUE or KEY_WOW64_64KEY,
    Key, Transaction, 0) <> 0 then Exit;
  try
    Result := ProtocolValue(Key, 'pi-square Owner', '{#AppUserModelId}:{#AppVersion}:' +
      IntToStr(Info.CreatedHigh) + ':' + IntToStr(Info.CreatedLow), False);
  finally
    RegCloseKey(Key);
  end;
end;

function HasPayloadFile(Path: String): Boolean;
var
  Size: Int64;
begin
  Result := ((QueryAttributes(Path) and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) = 0) and
    FileSize64(Path, Size) and (Size > 0);
end;

function RequiredFilesPresent: Boolean;
var
  Root, VersionDir, Resources, Sandbox: String;
begin
  Root := ExpandConstant('{app}\');
  VersionDir := Root + 'versions\{#AppVersion}\';
  Resources := VersionDir + 'resources\';
  Sandbox := Resources + 'sandbox\windows\';
  Result := HasPayloadFile(Root + 'pi-square.exe') and HasPayloadFile(Root + 'current.json') and
    HasPayloadFile(VersionDir + 'pi-square.exe') and HasPayloadFile(Resources + 'app.asar') and
    HasPayloadFile(Sandbox + 'pi-square-windows-sandbox-host.exe') and
    HasPayloadFile(Sandbox + 'pi-square-windows-sandbox-setup.exe') and
    HasPayloadFile(Sandbox + 'pi-square-command-runner.exe');
end;

function InstallationReady: Boolean;
begin
  Result := ProtocolCommitted;
end;

{ AfterInstall may be invoked for a skipped file. Do not register a partial payload. }
procedure StageProtocol;
begin
  if not RequiredFilesPresent then begin
    RaiseException(CustomMessage('IncompleteHint'));
  end;
  if (PendingProtocol <> 0) or ((InstalledRoot = '') and not ProtocolAvailable) then begin
    Log('pi-square protocol conflict: registration changed after preflight');
    RaiseException(CustomMessage('ProtocolConflict'));
  end;
  PendingProtocol := CreateTransaction(0, 0, 0, 0, 0, 0, 0);
  if (PendingProtocol = INVALID_HANDLE_VALUE) or
    ((InstalledRoot <> '') and not RefreshOwner(PendingProtocol)) or
    ((InstalledRoot = '') and not CheckProtocol(PendingProtocol, False, ExpandConstant('{app}'), '{#AppVersion}')) then begin
    if PendingProtocol <> INVALID_HANDLE_VALUE then CloseHandle(PendingProtocol);
    PendingProtocol := 0;
    Log('pi-square protocol conflict: exclusive registration failed');
    RaiseException(CustomMessage('ProtocolConflict'));
  end;
end;

function RemoveOwnedProtocol: Boolean;
var
  Transaction: THandle;
begin
  Result := False;
  Transaction := CreateTransaction(0, 0, 0, 0, 0, 0, 0);
  if Transaction = INVALID_HANDLE_VALUE then Exit;
  try
    if not CheckProtocol(Transaction, True, ExpandConstant('{app}'), '{#AppVersion}') then Exit;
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
