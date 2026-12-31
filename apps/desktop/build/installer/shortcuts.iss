const
  CREATE_NEW = 1;
  DeleteAccess = $10000;
  FileDispositionInfo = 4;

type
  TLinkInfo = record
    Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh,
    Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow: LongWord;
  end;

var
  DesktopOption, StartMenuOption: TNewCheckBox;

function GetFileInformationByHandle(Handle: THandle; var Info: TLinkInfo): BOOL;
  external 'GetFileInformationByHandle@kernel32.dll stdcall';
function MarkForDeletion(Handle: THandle; InfoClass: LongWord; var Enabled: Byte; Size: LongWord): BOOL;
  external 'SetFileInformationByHandle@kernel32.dll stdcall';

function ShortcutsAllowed: Boolean;
begin
  Result := not WizardSilent and not WizardForm.NoIconsCheck.Checked;
end;

function WantDesktop: Boolean;
begin
  Result := ShortcutsAllowed and DesktopOption.Checked;
end;

function WantStartMenu: Boolean;
begin
  Result := ShortcutsAllowed and StartMenuOption.Checked;
end;

function LinkPath(Desktop: Boolean): String;
begin
  if Desktop then Result := ExpandConstant('{userdesktop}\pi-square.lnk')
  else Result := ExpandConstant('{userprograms}\pi-square.lnk');
end;

function LinkAvailable(Path: String): Boolean;
begin
  Result := PhysicalFolder(ExtractFileDir(Path), 2) and IsMissing(Path);
end;

function ShortcutsAvailable: Boolean;
begin
  Result := (not WantDesktop or LinkAvailable(LinkPath(True))) and
    (not WantStartMenu or LinkAvailable(LinkPath(False)));
end;

function SameInstallation: Boolean;
var
  Installed: String;
begin
  Result := RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Installed) and
    (CompareText(Installed, AddBackslash(ExpandConstant('{app}'))) = 0);
end;

{ The receipt binds the destination, file identity and exact bytes. A replacement
  with the same name is not ours. The handle disallows concurrent edits and renames. }
function ShortcutIdentity(Handle: THandle; Path: String): String;
var
  Info: TLinkInfo;
  Stream: THandleStream;
begin
  Result := '';
  if not GetFileInformationByHandle(Handle, Info) then Exit;
  if ((Info.Attributes and (FILE_ATTRIBUTE_REPARSE_POINT or $10)) <> 0) or
    (Info.Links <> 1) or (Info.SizeHigh <> 0) or (Info.SizeLow = 0) or (Info.SizeLow > 1048576) then Exit;
  Stream := THandleStream.Create(Handle);
  try
    Stream.Position := 0;
    Result := GetSHA256OfUnicodeString(Path + ':' + IntToStr(Info.Volume) + ':' +
      IntToStr(Info.IndexHigh) + ':' + IntToStr(Info.IndexLow) + ':' + IntToStr(Info.CreatedHigh) + ':' +
      IntToStr(Info.CreatedLow) + ':' + GetSHA256OfStream(Stream));
  finally
    Stream.Free;
  end;
end;

function DeleteOpenLink(Handle: THandle): Boolean;
var
  Enabled: Byte;
begin
  Enabled := 1;
  Result := MarkForDeletion(Handle, FileDispositionInfo, Enabled, 1);
end;

function ManageShortcut(Desktop, Removing: Boolean): Boolean;
var
  Name, Path, Receipt, Identity: String;
  Handle: THandle;
  Source: TFileStream;
  Dest: THandleStream;
begin
  Result := False;
  if Desktop then Name := 'desktop' else Name := 'start-menu';
  Receipt := 'pi-square shortcut ' + Name;
  if not SameInstallation then Exit;
  if Removing then begin
    if not RegQueryStringValue(HKCU64, UninstallKey, Receipt, Identity) then begin
      Result := True;
      Exit;
    end;
    Path := LinkPath(Desktop);
    if not PhysicalFolder(ExtractFileDir(Path), 0) then Exit;
    Handle := OpenPath(Path, $80000000 or DeleteAccess, 1, 0, OpenExisting, OpenReparsePoint, 0);
    if Handle = INVALID_HANDLE_VALUE then begin
      Result := IsMissing(Path);
      Exit;
    end;
    try
      if (Length(Identity) = 64) and (ShortcutIdentity(Handle, Path) = Identity) then
        Result := DeleteOpenLink(Handle);
    finally
      CloseHandle(Handle);
    end;
    Exit;
  end;

  Path := LinkPath(Desktop);
  if not LinkAvailable(Path) then Exit;
  Source := TFileStream.Create(ExpandConstant('{app}\uninstall-inno\') + Name + '.lnk', fmOpenRead or fmShareDenyWrite);
  try
    if (Source.Size = 0) or (Source.Size > 1048576) then Exit;
    Handle := OpenPath(Path, $C0000000 or DeleteAccess, 1, 0, CREATE_NEW, $80, 0);
    if Handle = INVALID_HANDLE_VALUE then Exit;
    try
      Dest := THandleStream.Create(Handle);
      try
        Dest.CopyFrom(Source, Source.Size, 65536);
      finally
        Dest.Free;
      end;
      Identity := ShortcutIdentity(Handle, Path);
      Result := (Identity <> '') and RegWriteStringValue(HKCU64, UninstallKey, Receipt, Identity);
    finally
      if not Result and not DeleteOpenLink(Handle) then Log('Could not discard incomplete shortcut');
      CloseHandle(Handle);
    end;
  finally
    Source.Free;
  end;
end;

function TryShortcut(Desktop, Removing: Boolean): Boolean;
begin
  try
    Result := ManageShortcut(Desktop, Removing);
  except
    Result := False;
    Log('Shortcut operation failed: ' + GetExceptionMessage);
  end;
end;

procedure PublishShortcuts;
var
  Failed: Boolean;
begin
  Failed := WantDesktop and not TryShortcut(True, False);
  if WantStartMenu and not TryShortcut(False, False) then Failed := True;
  if Failed then begin
    Log('One or more requested shortcuts could not be created');
    SuppressibleMsgBox(CustomMessage('LinkFailed'), mbInformation, MB_OK, IDOK);
  end;
end;

procedure RemoveOwnedShortcuts;
var
  Retained: Boolean;
begin
  Retained := not TryShortcut(True, True);
  if not TryShortcut(False, True) then Retained := True;
  if Retained then begin
    Log('Shortcut changed or unverifiable; preserving it');
    if not UninstallSilent then SuppressibleMsgBox(CustomMessage('LinkRetained'), mbInformation, MB_OK, IDOK);
  end;
end;
