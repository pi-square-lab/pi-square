var
  LocationTitle, SpaceHint, ProblemHint, OptionsTitle, DataHint, ProgressPath: TNewStaticText;
  ResetButton: TNewButton;

function SettingsLabel: TNewStaticText;
begin
  Result := TNewStaticText.Create(WizardForm);
  Result.Parent := WizardForm.SelectDirPage;
  Result.AutoSize := False;
  Result.ShowAccelChar := False;
  Result.WordWrap := True;
  Result.Anchors := [akLeft, akTop, akRight];
end;

procedure RefreshSettings(Sender: TObject); forward;

function ShortcutOption(Caption: String): TNewCheckBox;
begin
  Result := TNewCheckBox.Create(WizardForm);
  Result.Parent := WizardForm.SelectDirPage;
  Result.Caption := Caption;
  Result.Checked := False;
  Result.Enabled := ShortcutsAllowed;
  Result.Anchors := [akLeft, akTop, akRight];
  Result.OnClick := @RefreshSettings;
end;

procedure RefreshSettings(Sender: TObject);
var
  Available: Int64;
  Problem: String;
begin
  if WizardForm.CurPageID <> wpSelectDir then Exit;
  WizardForm.NextButton.Enabled := False;
  Problem := TargetError(WizardForm.DirEdit.Text, Available);
  if (Problem = '') and not ShortcutsAvailable then Problem := CustomMessage('LinkConflict');
  if Available < 0 then
    SpaceHint.Caption := FmtMessage(CustomMessage('SpaceRequired'), ['{#RequiredMiB}'])
  else
    SpaceHint.Caption := FmtMessage(CustomMessage('SpaceAvailable'), ['{#RequiredMiB}', IntToStr(Available div MiB)]);
  ProblemHint.Caption := Problem;
  WizardForm.NextButton.Enabled := Problem = '';
end;

procedure RestoreLocation(Sender: TObject);
begin
  WizardForm.DirEdit.Text := DefaultTarget;
  RefreshSettings(Sender);
  WizardForm.ActiveControl := WizardForm.DirEdit;
end;

procedure ChooseLocation(Sender: TObject);
var
  Selected: String;
begin
  { Do not pass unchecked edit text to the shell namespace. }
  Selected := '';
  if BrowseForFolder(CustomMessage('SelectParent'), Selected, False) then begin
    Selected := RemoveBackslashUnlessRoot(Selected);
    if CompareText(ExtractFileName(Selected), 'pi-square') <> 0 then
      Selected := AddBackslash(Selected) + 'pi-square';
    WizardForm.DirEdit.Text := Selected;
    RefreshSettings(Sender);
  end;
end;

procedure InitializeWizard;
var
  W, Row, Gap, Y: Integer;
begin
  DetectInstallation;
  W := WizardForm.SelectDirPage.Width;
  Row := WizardForm.DirBrowseButton.Height;
  Gap := ScaleY(5);
  WizardForm.SelectDirLabel.Visible := False;
  WizardForm.SelectDirBitmapImage.Visible := False;
  WizardForm.SelectDirBrowseLabel.Visible := False;
  WizardForm.DiskSpaceLabel.Visible := False;

  ResetButton := TNewButton.Create(WizardForm);
  ResetButton.Parent := WizardForm.SelectDirPage;
  ResetButton.Caption := CustomMessage('ResetLocation');
  ResetButton.Anchors := [akTop, akRight];
  ResetButton.SetBounds(W - ScaleX(116), 0, ScaleX(116), Row);
  ResetButton.OnClick := @RestoreLocation;
  LocationTitle := SettingsLabel;
  LocationTitle.Caption := CustomMessage('Location');
  LocationTitle.Font.Style := [fsBold];
  LocationTitle.SetBounds(0, Gap, ResetButton.Left - Gap, Row);
  LocationTitle.FocusControl := WizardForm.DirEdit;

  Y := Row + Gap;
  WizardForm.DirBrowseButton.Top := Y;
  WizardForm.DirBrowseButton.OnClick := @ChooseLocation;
  WizardForm.DirEdit.Top := Y + (Row - WizardForm.DirEdit.Height) div 2;
  SpaceHint := SettingsLabel;
  Y := Y + Row + Gap;
  SpaceHint.SetBounds(0, Y, W, Row);
  ProblemHint := SettingsLabel;
  ProblemHint.Font.Color := $2020AC;
  ProblemHint.SetBounds(0, Y + Row, W, 2 * Row);

  Y := Y + 3 * Row;
  OptionsTitle := SettingsLabel;
  OptionsTitle.Caption := CustomMessage('Shortcuts');
  OptionsTitle.Font.Style := [fsBold];
  OptionsTitle.SetBounds(0, Y, W, Row);
  DesktopOption := ShortcutOption(CustomMessage('DesktopLink'));
  DesktopOption.SetBounds(0, Y + Row, W, Row);
  StartMenuOption := ShortcutOption(CustomMessage('MenuLink'));
  StartMenuOption.SetBounds(0, Y + 2 * Row, W, Row);
  DataHint := SettingsLabel;
  DataHint.SetBounds(0, Y + 3 * Row + Gap, W, 2 * Row);
  DataHint.Caption := CustomMessage('DataNote');
  if InstalledRoot <> '' then begin
    WizardForm.DirEdit.Text := InstalledRoot;
    WizardForm.DirEdit.ReadOnly := True;
    WizardForm.DirBrowseButton.Enabled := False;
    ResetButton.Enabled := False;
    OptionsTitle.Caption := CustomMessage('KeepShortcuts');
    DesktopOption.Visible := False;
    StartMenuOption.Visible := False;
    DataHint.Top := Y + Row + Gap;
    DataHint.Height := 4 * Row;
    DataHint.Caption := CustomMessage('UpgradeNote');
    if VersionProblem(InstalledVersion, '{#AppVersion}') = '' then
      LocationTitle.Caption := FmtMessage(CustomMessage('ExistingLocation'), [InstalledVersion]);
  end;
  WizardForm.DirEdit.OnChange := @RefreshSettings;

  ProgressPath := SettingsLabel;
  ProgressPath.Parent := WizardForm.InstallingPage;
  Y := WizardForm.ProgressGauge.Top + WizardForm.ProgressGauge.Height + ScaleY(16);
  ProgressPath.SetBounds(0, Y, W, 3 * Row);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  if CurPageID = wpSelectDir then RefreshSettings(nil);
  Result := (CurPageID <> wpSelectDir) or WizardForm.NextButton.Enabled;
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Y: Integer;
begin
  if CurPageID = wpSelectDir then begin
    if InstalledRoot = '' then WizardForm.NextButton.Caption := CustomMessage('InstallNow')
    else if InstalledVersion = '{#AppVersion}' then WizardForm.NextButton.Caption := CustomMessage('RepairNow')
    else WizardForm.NextButton.Caption := CustomMessage('UpgradeNow');
    RefreshSettings(nil);
  end else if CurPageID = wpInstalling then begin
    ProgressPath.Caption := FmtMessage(CustomMessage('InstallingPath'), [WizardDirValue]);
  end else if (CurPageID = wpFinished) and not InstallationReady then begin
    WizardForm.FinishedHeadingLabel.Caption := CustomMessage('Incomplete');
    WizardForm.FinishedLabel.Caption := CustomMessage('IncompleteHint');
    WizardForm.FinishedLabel.AdjustHeight;
    WizardForm.RunList.Visible := False;
  end else if (CurPageID = wpFinished) and WizardForm.RunList.Visible then begin
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('CompletePath'), [WizardDirValue]);
    if BackupRoot <> '' then WizardForm.FinishedLabel.Caption := WizardForm.FinishedLabel.Caption + #13#10 +
      FmtMessage(CustomMessage('BackupLocation'), [BackupRoot]);
    WizardForm.FinishedLabel.AdjustHeight;
    Y := WizardForm.FinishedLabel.Top + WizardForm.FinishedLabel.Height + ScaleY(16);
    WizardForm.RunList.Top := Y;
  end;
end;
