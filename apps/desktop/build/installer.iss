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

#ifndef MaxRelativePath
  #error MaxRelativePath is required
#endif
#ifndef RequiredMiB
  #error RequiredMiB is required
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
UninstallLogMode=append
UninstallDisplayIcon={app}\pi-square.exe
Compression=lzma2/max
SolidCompression=no
PrivilegesRequired=lowest
; QA must not follow installation redirects or stop a running application.
RedirectionGuard=yes
ChangesAssociations=yes
DisableDirPage=no
DisableWelcomePage=yes
DisableReadyPage=yes
UsePreviousAppDir=no
UsePreviousTasks=no
UsePreviousGroup=no
AllowNetworkDrive=no
AllowUNCPath=no
DirExistsWarning=no
SetupMutex=Local\pi-square-7DDA081C-0165-4D93-939C-67C8CD7BD17B-Setup
WizardSmallImageFile={#SourcePath}\icon.png
WizardSizePercent=112,115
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
english.Incomplete=Installation incomplete
english.IncompleteHint=Some files or the protocol registration could not be installed. Do not launch pi-square. Check the installation in Windows Settings.
english.InstallNow=&Install now
english.Location=Installation folder
english.ResetLocation=Restore &default
english.SelectParent=Select a parent folder for pi-square
english.SpaceAvailable=Required: %1 MiB     Available: %2 MiB
english.SpaceRequired=Required: %1 MiB
english.Shortcuts=Shortcuts (optional)
english.DesktopLink=Create a desktop shortcut
english.MenuLink=Create a Start menu shortcut
english.DataNote=Your data is stored separately. Uninstalling pi-square leaves it in place.
english.BadName=Enter a local path ending in \pi-square, for example D:\Apps\pi-square.
english.UnsafeTarget=Choose a local folder without redirects, reserved names or application data.
english.LongTarget=Choose a shorter folder. The installation path can have at most %1 characters.
english.NoSpace=Not enough free space. Choose another drive or free up space.
english.ExistingTarget=This folder already exists. Select a new folder. No existing files will be replaced.
english.NotWritable=Choose a folder where your account can create files and folders.
english.AlreadyInstalled=The installation records or files do not match, or another installer type is present. Check pi-square in Windows Settings.
english.RepairNow=&Reinstall
english.UpgradeNow=&Upgrade
english.ExistingLocation=Installation folder (current version: %1)
english.KeepShortcuts=Keep existing shortcuts
english.UpgradeNote=Exit pi-square, including tray and background processes. Setup keeps your data and saves a backup of the previous program next to the installation folder.
english.Downgrade=A newer version is installed. Use the same or a newer version of the installer.
english.AppBusy=Files are in use. Exit pi-square, including tray and background processes, and try again.
english.BackupLocation=Previous program backup: %1
english.RestoreFailed=The previous program could not be fully restored. Do not launch pi-square. Backup: %1
english.LinkConflict=Cannot create the selected shortcut safely. Clear its checkbox or resolve the conflict.
english.LinkFailed=pi-square was installed, but a requested shortcut could not be created. No existing shortcut was replaced.
english.LinkRetained=A shortcut has changed or cannot be verified. It was left in place.
english.CompletePath=Installed in:%n%1
english.InstallingPath=Installing to %1
chinesesimplified.ProtocolConflict=pi-square 协议已登记，或无法安全确认登记归属。安装已停止。
english.ProtocolConflict=The pi-square protocol is already registered or its ownership cannot be verified. Installation stopped.
chinesesimplified.ProtocolRetained=无法确认 pi-square 协议仍归本次安装所有，或无法安全移除。卸载程序未修改该协议。
english.ProtocolRetained=Ownership of the pi-square protocol could not be verified or it could not be removed safely. The uninstaller left it unchanged.

[Dirs]
; Remove only empty directories on uninstall.
Name: "{app}"; Flags: uninsalwaysuninstall
Name: "{app}\versions"

[Files]
; app.asar is already an archive. Keeping it uncompressed lets the outer blockmap
; reuse unchanged chunks instead of invalidating one large LZMA2 stream.
Source: "{#SourceDir}\versions\{#AppVersion}\*"; DestDir: "{app}\versions\{#AppVersion}"; Excludes: "resources\app.asar"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\versions\{#AppVersion}\resources\app.asar"; DestDir: "{app}\versions\{#AppVersion}\resources"; Flags: ignoreversion nocompression
Source: "{#SourceDir}\pi-square.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\current.json"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: StageProtocol

[Icons]
; Never let Inno overwrite or unconditionally uninstall a link in a shared shell folder.
Name: "{app}\uninstall-inno\desktop"; Filename: "{app}\pi-square.exe"; WorkingDir: "{app}"; AppUserModelID: "{#AppUserModelId}"; Check: WantDesktop
Name: "{app}\uninstall-inno\start-menu"; Filename: "{app}\pi-square.exe"; WorkingDir: "{app}"; AppUserModelID: "{#AppUserModelId}"; Check: WantStartMenu

[Run]
Filename: "{app}\pi-square.exe"; Description: "{cm:LaunchProgram,pi-square}"; Flags: nowait postinstall skipifsilent; Check: InstallationReady

[Code]
#include "installer/protocol.iss"
#include "installer/install-path.iss"
#include "installer/shortcuts.iss"
#include "installer/upgrade.iss"
#include "installer/wizard.iss"

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Available: Int64;
begin
  Result := TargetError(ExpandConstant('{app}'), Available);
  if Result <> '' then Exit;
  if not MsiFamilyAbsent then Result := CustomMessage('AlreadyInstalled')
  else if not ShortcutsAvailable then Result := CustomMessage('LinkConflict')
  else if InstalledRoot <> '' then Result := BusyProblem
  else if not ProtocolAvailable then begin
    Log('pi-square protocol conflict: existing or inaccessible registration');
    Result := CustomMessage('ProtocolConflict');
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then begin
    try
      ReserveTarget;
    except
      SuppressibleMsgBox(GetExceptionMessage, mbError, MB_OK, IDOK);
      Abort;
    end;
  end;
  if CurStep = ssPostInstall then begin
    FilesCommitted := True;
    { Inno catches ssPostInstall exceptions after its own rollback boundary. Keep the
      launch action disabled and return a nonzero result even if no exception escapes. }
    if PendingProtocol = 0 then Exit;
    if not CommitTransaction(PendingProtocol) then begin
      CloseHandle(PendingProtocol);
      PendingProtocol := 0;
      Log('pi-square protocol conflict: registration could not be committed');
      { Inno has committed the files. Never replay a fresh registration or take over a changed handler. }
      if InstalledRoot = '' then Exit;
      StageProtocol;
      if PendingProtocol = 0 then Exit;
      if not CommitTransaction(PendingProtocol) then Exit;
    end;
    ProtocolCommitted := True;
    CloseHandle(PendingProtocol);
    PendingProtocol := 0;
    PublishShortcuts;
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if not InstallationReady then Result := 10;
end;

procedure DeinitializeSetup;
begin
  if (PendingProtocol <> 0) and (PendingProtocol <> INVALID_HANDLE_VALUE) then CloseHandle(PendingProtocol);
  if (BackupRoot <> '') and not FilesCommitted and not RestorePrevious then
    SuppressibleMsgBox(FmtMessage(CustomMessage('RestoreFailed'), [BackupRoot]), mbError, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then begin
    RemoveOwnedShortcuts;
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
