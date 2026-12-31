var
  BackupRoot: String;
  PointerMoved, LauncherMoved, PayloadMoved, FilesCommitted: Boolean;

function GetBinaryTypeW(Path: String; var Kind: LongWord): BOOL;
  external 'GetBinaryTypeW@kernel32.dll stdcall';

function ParseRelease(Value: String; var PackedVersion: Int64): Boolean;
begin
  Result := StrToVersion(Value, PackedVersion) and (VersionToStr(PackedVersion) = Value + '.0');
end;

function VersionProblem(Previous, Candidate: String): String;
var
  A, B: Int64;
begin
  Result := CustomMessage('AlreadyInstalled');
  if not ParseRelease(Previous, A) or not ParseRelease(Candidate, B) then Exit;
  if ComparePackedVersion(A, B) > 0 then Result := CustomMessage('Downgrade')
  else Result := '';
end;

{ Never treat an unreadable, foreign or stale registration as an empty target. }
procedure DetectInstallation;
var
  Location, Version: String;
begin
  if WizardSilent or ('{#Arch}' <> 'x64') or IsArm64 then Exit;
  if not RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Location) or
     not RegQueryStringValue(HKCU64, UninstallKey, 'DisplayVersion', Version) then Exit;
  Location := RemoveBackslash(Location);
  if not ValidTargetName(Location) then Exit;
  InstalledRoot := Location;
  InstalledVersion := Version;
end;

function MatchesRegistration(View: Integer): Boolean;
var
  Location, Version, Command: String;
begin
  Result := RegQueryStringValue(View, UninstallKey, 'InstallLocation', Location) and
    (Location = AddBackslash(InstalledRoot)) and
    RegQueryStringValue(View, UninstallKey, 'DisplayVersion', Version) and (Version = InstalledVersion) and
    RegQueryStringValue(View, UninstallKey, 'UninstallString', Command) and
    (Command = '"' + Location + 'uninstall-inno\unins000.exe"');
end;

function SingleFile(Path: String): Boolean;
var
  Handle: THandle;
  Info: TLinkInfo;
begin
  Result := False;
  Handle := OpenPath(Path, $80000000, 7, 0, OpenExisting, OpenReparsePoint, 0);
  if Handle = INVALID_HANDLE_VALUE then Exit;
  try
    if not GetFileInformationByHandle(Handle, Info) then Exit;
    Result := (Info.Links = 1) and
      ((Info.Attributes and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) = 0) and
      ((Info.SizeLow <> 0) or (Info.SizeHigh <> 0));
  finally
    CloseHandle(Handle);
  end;
end;

function CanReplace(Path: String): Boolean;
var
  Handle: THandle;
begin
  { OPEN_EXISTING without truncation. Windows denies write access to a running image. }
  Handle := OpenPath(Path, $40000000, 0, 0, OpenExisting, OpenReparsePoint, 0);
  Result := Handle <> INVALID_HANDLE_VALUE;
  if Result then CloseHandle(Handle);
end;

function OldProgram: String;
begin
  Result := InstalledRoot + '\versions\' + InstalledVersion;
end;

function MatchesPointer(Path, Version: String): Boolean;
var
  Raw: AnsiString;
  Size: Int64;
begin
  Result := SingleFile(Path) and FileSize64(Path, Size) and (Size < 128) and
    LoadStringFromFile(Path, Raw) and (String(Raw) = '{"product":"pi-square","version":"' + Version + '"}' + #10);
end;

function MatchesProgram(Path: String): Boolean;
var
  Version: String;
  Kind: LongWord;
begin
  Result := False;
  if not SingleFile(Path) then Exit;
  if not GetBinaryTypeW(Path, Kind) then Exit;
  Result := (Kind = 6) and
    GetVersionNumbersString(Path, Version) and (Version = InstalledVersion + '.0');
end;

function UpgradeProblem(Target: String): String;
var
  Uninstaller: String;
  Transaction: THandle;
begin
  Result := VersionProblem(InstalledVersion, '{#AppVersion}');
  if Result <> '' then Exit;
  Result := CustomMessage('AlreadyInstalled');
  if WizardSilent or (Target <> InstalledRoot) or not MatchesRegistration(HKCU64) or
    (not RegistrationAbsent(HKCU, KEY_WOW64_32KEY, UninstallKey) and not MatchesRegistration(HKCU32)) or
    not RegistrationAbsent(HKLM, KEY_WOW64_32KEY, UninstallKey) or
    not RegistrationAbsent(HKLM, KEY_WOW64_64KEY, UninstallKey) or not MsiFamilyAbsent then Exit;
  Uninstaller := Target + '\uninstall-inno\unins000';
  if not PhysicalFolder(Target, AddSubdirectory) or not PhysicalFolder(Target + '\versions', AddSubdirectory) or
    not PhysicalFolder(OldProgram, 0) or not PhysicalFolder(Target + '\uninstall-inno', 2) or
    not SingleFile(Uninstaller + '.exe') or not SingleFile(Uninstaller + '.dat') or
    (not IsMissing(Uninstaller + '.msg') and not SingleFile(Uninstaller + '.msg')) or
    not MatchesPointer(Target + '\current.json', InstalledVersion) or not MatchesProgram(Target + '\pi-square.exe') or
    not MatchesProgram(OldProgram + '\pi-square.exe') then Exit;
  if (InstalledVersion <> '{#AppVersion}') and not IsMissing(Target + '\versions\{#AppVersion}') then Exit;
  Result := CustomMessage('ProtocolConflict');
  Transaction := CreateTransaction(0, 0, 0, 0, 0, 0, 0);
  if Transaction = INVALID_HANDLE_VALUE then Exit;
  try
    if not OwnedProtocol(Transaction) then Exit;
  finally
    CloseHandle(Transaction);
  end;
  Result := '';
end;

function BusyProblem: String;
begin
  Result := CustomMessage('AppBusy');
  if CanReplace(InstalledRoot + '\pi-square.exe') and CanReplace(OldProgram + '\pi-square.exe') then Result := '';
end;

{ Rename only, on the same volume. Never merge, copy over or recursively delete a tree. }
procedure MovePrevious;
var
  I: Integer;
  Candidate: String;
begin
  for I := 1 to 9999 do begin
    Candidate := InstalledRoot + '.backup-' + IntToStr(I);
    if IsMissing(Candidate) then begin
      if not CreateDir(Candidate) or not PhysicalFolder(Candidate, AddSubdirectory) then Break;
      BackupRoot := Candidate;
      Break;
    end;
  end;
  if BackupRoot = '' then RaiseException(CustomMessage('NotWritable'));
  if BusyProblem <> '' then RaiseException(CustomMessage('AppBusy'));
  PointerMoved := RenameFile(InstalledRoot + '\current.json', BackupRoot + '\current.json');
  if not PointerMoved then RaiseException(CustomMessage('AppBusy'));
  LauncherMoved := RenameFile(InstalledRoot + '\pi-square.exe', BackupRoot + '\pi-square.exe');
  if not LauncherMoved or not CanReplace(OldProgram + '\pi-square.exe') then RaiseException(CustomMessage('AppBusy'));
  PayloadMoved := RenameFile(OldProgram, BackupRoot + '\app');
  if not PayloadMoved then RaiseException(CustomMessage('AppBusy'));
  if not IsMissing(InstalledRoot + '\versions\{#AppVersion}') or not IsMissing(InstalledRoot + '\current.json') or
    not IsMissing(InstalledRoot + '\pi-square.exe') then RaiseException(CustomMessage('ExistingTarget'));
end;

function RestorePrevious: Boolean;
begin
  Result := False;
  if not PhysicalFolder(InstalledRoot, 2) or not PhysicalFolder(BackupRoot, 0) or
    not PhysicalFolder(InstalledRoot + '\versions', 0) then Exit;
  if PayloadMoved and not RenameFile(BackupRoot + '\app', OldProgram) then Exit;
  if LauncherMoved and not RenameFile(BackupRoot + '\pi-square.exe', InstalledRoot + '\pi-square.exe') then Exit;
  if PointerMoved and not RenameFile(BackupRoot + '\current.json', InstalledRoot + '\current.json') then Exit;
  Result := True;
  if not RemoveDir(BackupRoot) then Log('Backup directory not empty or unavailable; kept');
end;
