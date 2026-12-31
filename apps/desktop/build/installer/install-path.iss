const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{7DDA081C-0165-4D93-939C-67C8CD7BD17B}_is1';
  OpenExisting = 3;
  OpenReparsePoint = $00200000;
  DirectoryHandle = $02000000;
  AddSubdirectory = 4;
  MiB = 1048576;

function MsiEnumRelatedProductsW(UpgradeCode: String; Reserved, Index: LongWord; ProductCode: String): LongWord;
  external 'MsiEnumRelatedProductsW@msi.dll stdcall';
function GetDriveTypeW(Root: String): Integer;
  external 'GetDriveTypeW@kernel32.dll stdcall';
function OpenPath(Path: String; Access, Sharing, Security, Creation, Flags, Template: LongWord): THandle;
  external 'CreateFileW@kernel32.dll stdcall';
function GetFinalPathNameByHandleW(Handle: THandle; Buffer: String; Size, Flags: LongWord): LongWord;
  external 'GetFinalPathNameByHandleW@kernel32.dll stdcall';

function DefaultTarget: String;
begin
  Result := ExpandConstant('{localappdata}\Programs\pi-square');
end;

function Overlaps(Left, Right: String): Boolean;
begin
  Result := False;
  Right := Trim(Right);
  if Right = '' then Exit;
  StringChangeEx(Right, '/', '\', True);
  if Copy(Right, 1, 2) = '~\' then Right := GetEnv('USERPROFILE') + Copy(Right, 2, Length(Right));
  if Copy(Right, 2, 2) <> ':\' then begin
    Result := True;
    Exit;
  end;
  Left := Lowercase(AddBackslash(Left));
  Right := Lowercase(AddBackslash(ExpandFileName(Right)));
  Result := (Pos(Left, Right) = 1) or (Pos(Right, Left) = 1);
end;

function ReservedPart(Part: String): Boolean;
var
  Base: String;
  I: Integer;
begin
  Result := True;
  if (Part = '') or (Trim(Part) <> Part) or (Copy(Part, Length(Part), 1) = '.') then Exit;
  for I := 1 to Length(Part) do
    if (Ord(Part[I]) < 32) or (Pos(Part[I], '<>:"/|?*~') > 0) then Exit;
  Part := Lowercase(Part);
  Base := Trim(Copy(Part, 1, Pos('.', Part + '.') - 1));
  if (Base = 'con') or (Base = 'prn') or (Base = 'aux') or (Base = 'nul') or
    (Base = 'conin$') or (Base = 'conout$') or
    ((Length(Base) = 4) and ((Copy(Base, 1, 3) = 'com') or (Copy(Base, 1, 3) = 'lpt')) and
     (Pos(Base[4], '0123456789¹²³') > 0)) then Exit;
  { Reject retired and data roots by name before opening any component of the chosen path. }
  Result := (Pos('tengen', Part) = 1) or (Pos('.tengen', Part) = 1) or
    (Part = '.pi-square') or (Part = 'pi-square-data') or (Part = 'sandbox-state') or
    (Part = 'pi-square-sandbox-state') or (Part = 'pi-square-updater');
end;

function ValidTargetName(Target: String): Boolean;
var
  I, Start: Integer;
  Part: String;
begin
  Result := False;
  if (Length(Target) < 12) or (Pos(Uppercase(Target[1]), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') = 0) or
    (Copy(Target, 2, 2) <> ':\') then Exit;
  Start := 4;
  for I := 4 to Length(Target) do begin
    if Target[I] = '\' then begin
      Part := Copy(Target, Start, I - Start);
      if ReservedPart(Part) or (CompareText(Part, 'pi-square') = 0) then Exit;
      Start := I + 1;
    end;
  end;
  Result := CompareText(Copy(Target, Start, Length(Target)), 'pi-square') = 0;
end;

function IsMissing(Path: String): Boolean;
var
  Code: LongWord;
begin
  Result := QueryAttributes(Path) = $FFFFFFFF;
  if Result then begin
    Code := DLLGetLastError;
    Result := (Code = ERROR_FILE_NOT_FOUND) or (Code = 3);
  end;
end;

{ A drive letter alone cannot distinguish a fixed volume from a substituted path. }
function PhysicalFolder(Path: String; Access: LongWord): Boolean;
var
  Handle: THandle;
  Buffer: String;
  Count: LongWord;
begin
  Result := False;
  if (QueryAttributes(Path) and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) <> $10 then Exit;
  Handle := OpenPath(Path, Access, 7, 0, OpenExisting, OpenReparsePoint or DirectoryHandle, 0);
  if Handle = INVALID_HANDLE_VALUE then Exit;
  try
    SetLength(Buffer, 512);
    Count := GetFinalPathNameByHandleW(Handle, Buffer, Length(Buffer), 0);
    if (Count = 0) or (Count >= 512) then Exit;
    SetLength(Buffer, Count);
    Result := CompareText(RemoveBackslash(Buffer), RemoveBackslash('\\?\' + Path)) = 0;
  finally
    CloseHandle(Handle);
  end;
end;

{ Check all existing ancestors without following junctions. Missing parents are created
  only during the final reservation, never while the user is editing the field. }
function CheckParents(Target: String; CreateMissing: Boolean): String;
var
  I: Integer;
  Parent, Current: String;
begin
  Result := CustomMessage('UnsafeTarget');
  Parent := Copy(Target, 1, 3);
  if (GetDriveTypeW(Parent) <> 3) or not PhysicalFolder(Parent, 0) then Exit;
  for I := 4 to Length(Target) do begin
    if Target[I] <> '\' then Continue;
    Current := Copy(Target, 1, I - 1);
    if IsMissing(Current) then begin
      if not CreateMissing then Break;
      if not CreateDir(Current) then begin
        Result := CustomMessage('NotWritable');
        Exit;
      end;
    end;
    if not PhysicalFolder(Current, 0) then Exit;
    if not IsMissing(AddBackslash(Current) + '.pi-square-owner.json') then Exit;
    Parent := Current;
  end;
  Result := CustomMessage('NotWritable');
  if not PhysicalFolder(Parent, AddSubdirectory) then Exit;
  Result := '';
end;

function MsiFamilyAbsent: Boolean;
var
  ProductCode: String;
begin
  SetLength(ProductCode, 39);
  { Only ERROR_NO_MORE_ITEMS proves absence. Do not query other product families. }
  Result := MsiEnumRelatedProductsW('{7F2AB559-086C-4C5B-9C41-2456ED39BCC8}', 0, 0, ProductCode) = 259;
end;

function InstallationAbsent: Boolean;
begin
  Result := RegistrationAbsent(HKCU, KEY_WOW64_64KEY, UninstallKey) and
    RegistrationAbsent(HKCU, KEY_WOW64_32KEY, UninstallKey) and
    RegistrationAbsent(HKLM, KEY_WOW64_64KEY, UninstallKey) and
    RegistrationAbsent(HKLM, KEY_WOW64_32KEY, UninstallKey);
end;

function UpgradeProblem(Target: String): String; forward;
function BusyProblem: String; forward;
procedure MovePrevious; forward;

function TargetError(Target: String; var Available: Int64): String;
var
  Total: Int64;
begin
  Available := -1;
  Result := CustomMessage('BadName');
  if not ValidTargetName(Target) then Exit;
  if WizardSilent and (CompareText(Target, DefaultTarget) <> 0) then Exit;
  if Length(Target) + 1 + {#MaxRelativePath} >= 260 then begin
    Result := FmtMessage(CustomMessage('LongTarget'), [IntToStr(258 - {#MaxRelativePath})]);
    Exit;
  end;
  Result := CustomMessage('UnsafeTarget');
  if Overlaps(Target, ExpandConstant('{win}')) or
    Overlaps(Target, ExpandConstant('{userappdata}\pi-square')) or
    Overlaps(Target, ExpandConstant('{localappdata}\pi-square')) or
    Overlaps(Target, GetEnv('PI_SQUARE_HOME')) or
    Overlaps(Target, GetEnv('PI_SQUARE_BOOTSTRAP_CONFIG_DIR')) or
    ((GetEnv('PI_SQUARE_CONFIG_DIR') <> '') and
      Overlaps(Target, AddBackslash(GetEnv('USERPROFILE')) + GetEnv('PI_SQUARE_CONFIG_DIR'))) then Exit;
  Result := CheckParents(Target, False);
  if Result <> '' then Exit;
  if InstalledRoot <> '' then Result := UpgradeProblem(Target)
  else if not InstallationAbsent then Result := CustomMessage('AlreadyInstalled')
  else if not IsMissing(Target) then Result := CustomMessage('ExistingTarget');
  if Result <> '' then Exit;
  if not GetSpaceOnDisk64(Copy(Target, 1, 3), Available, Total) then Result := CustomMessage('UnsafeTarget')
  else if Available div MiB < {#RequiredMiB} then Result := CustomMessage('NoSpace');
end;

procedure ReserveTarget;
var
  Target, Problem: String;
  Available: Int64;
begin
  Target := ExpandConstant('{app}');
  Problem := TargetError(Target, Available);
  if (Problem = '') and not MsiFamilyAbsent then Problem := CustomMessage('AlreadyInstalled');
  if (Problem = '') and (InstalledRoot <> '') then begin
    Problem := BusyProblem;
    if Problem = '' then begin
      MovePrevious;
      Exit;
    end;
  end;
  if Problem = '' then Problem := CheckParents(Target, True);
  if Problem <> '' then RaiseException(Problem);
  if not CreateDir(Target) then RaiseException(CustomMessage('NotWritable'));
  if not PhysicalFolder(Target, AddSubdirectory or 2) then begin
    { Verification failed: never remove an unverified path, even if it appears empty. }
    Log('Could not verify the reserved installation folder');
    RaiseException(CustomMessage('NotWritable'));
  end;
end;
