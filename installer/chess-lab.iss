; Chess Lab for Windows: the app, Node.js and a small tray program in one installer.
; Built by scripts/build-installer.ts, which stages the files and passes the defines below:
;   ISCC /DAppVersion=1.2.3 /DVersionInfo=1.2.3.0 /DStageDir=<stage> /DOutputDir=<output> installer\chess-lab.iss
;
; It installs for the current user and needs no administrator. It asks where games and their
; analysis are kept, and downloads Stockfish (pinned, checked) if the computer has none.
; Uninstalling leaves the games and the settings where they are.
;
; Without questions:  chess-lab-setup-1.2.3.exe /SILENT /DATADIR="D:\Chess"

#ifndef AppVersion
  #define AppVersion "0.0.0-development"
#endif
#ifndef VersionInfo
  #define VersionInfo "0.0.0.0"
#endif
#ifndef StageDir
  #define StageDir "output\stage"
#endif
#ifndef OutputDir
  #define OutputDir "output"
#endif

[Setup]
AppId={{5B0B2A0E-6C39-4D0C-9B57-2E8F4C1C7A63}
AppName=Chess Lab
AppVersion={#AppVersion}
AppVerName=Chess Lab {#AppVersion}
AppPublisher=Chess Lab contributors
AppPublisherURL=https://github.com/carldavis352/chess-lab
DefaultDirName={autopf}\Chess Lab
DisableDirPage=no
DisableProgramGroupPage=yes
OutputDir={#OutputDir}
OutputBaseFilename=chess-lab-setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
WizardStyle=modern
LicenseFile={#StageDir}\app\LICENSE
SetupIconFile=chess-lab.ico
VersionInfoVersion={#VersionInfo}
UninstallDisplayName=Chess Lab
UninstallDisplayIcon={app}\ChessLab.exe
SetupLogging=yes

[Tasks]
Name: "stockfish"; Description: "Download Stockfish, the chess engine, if this computer has none (about 80 MB)"
Name: "desktop"; Description: "Put a shortcut on the desktop"; Flags: unchecked
Name: "startup"; Description: "Start Chess Lab when I sign in (it waits in the notification area)"; Flags: unchecked

[InstallDelete]
; What an older version left behind: replaced whole, so no stale file is ever loaded.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\node"

[Files]
Source: "{#StageDir}\node\*"; DestDir: "{app}\node"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#StageDir}\app\*"; DestDir: "{app}\app"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#StageDir}\ChessLab.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Chess Lab"; Filename: "{app}\ChessLab.exe"
Name: "{autodesktop}\Chess Lab"; Filename: "{app}\ChessLab.exe"; Tasks: desktop

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Chess Lab"; ValueData: """{app}\ChessLab.exe"" --background"; Tasks: startup; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "Chess Lab"; Tasks: not startup; Flags: deletevalue

[Run]
Filename: "{app}\ChessLab.exe"; Description: "Open Chess Lab"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\ChessLab.exe"; Parameters: "--quit"; Flags: runhidden waituntilterminated; RunOnceId: "QuitChessLab"

[UninstallDelete]
; The downloaded engine and the log. Not the settings (in Roaming), and never the games.
Type: filesandordirs; Name: "{localappdata}\Chess Lab"

[Code]
var
  DataPage: TInputDirWizardPage;

function ConfigPath: String;
begin
  Result := ExpandConstant('{userappdata}\Chess Lab\config.json');
end;

{ An update: a folder was chosen before, here or on the Settings page, and stays as it is. }
function HasDataFolder: Boolean;
var
  Text: AnsiString;
begin
  Result := LoadStringFromFile(ConfigPath, Text) and (Pos('"dataDir": "', String(Text)) > 0);
end;

procedure InitializeWizard;
begin
  DataPage := CreateInputDirPage(wpSelectDir, 'Where should your games be kept?',
    'Choose the folder for your games, their analysis, the coach''s answers and your puzzle history.',
    'They are ordinary files, so this can be a folder that is backed up or synced. It is kept when Chess Lab is updated or uninstalled, and can be changed later on the Settings page.' + #13#10#13#10 +
    'To choose another folder, click Browse.', False, 'Chess Lab');
  DataPage.Add('');
  DataPage.Values[0] := ExpandConstant('{param:DATADIR|{userdocs}\Chess Lab}');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = DataPage.ID) and HasDataFolder;
end;

{ Why a folder can't be used, or nothing. }
function DataFolderProblem(Folder: String): String;
var
  App: String;
begin
  Result := '';
  Folder := AddBackslash(Lowercase(Folder));
  App := AddBackslash(Lowercase(WizardDirValue));
  if (Length(Folder) < 5) or not ((Copy(Folder, 2, 2) = ':\') or (Copy(Folder, 1, 2) = '\\')) or (Pos('"', Folder) > 0) then
    Result := 'Choose a folder with a full path, like D:\Chess, and not a whole drive.'
  else if Pos(App, Folder) = 1 then
    Result := 'Choose a folder outside the program''s own folder: that one is replaced with each update.';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Problem: String;
begin
  Result := True;
  if CurPageID = DataPage.ID then
  begin
    Problem := DataFolderProblem(Trim(DataPage.Values[0]));
    if Problem <> '' then
    begin
      SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
      Result := False;
    end;
  end;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  Result := MemoDirInfo;
  if not HasDataFolder then
    Result := Result + NewLine + NewLine + 'Games and analysis:' + NewLine + Space + Trim(DataPage.Values[0]);
  if MemoTasksInfo <> '' then
    Result := Result + NewLine + NewLine + MemoTasksInfo;
end;

{ A running copy is asked to quit before its files are replaced. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  if not HasDataFolder then
    Result := DataFolderProblem(Trim(DataPage.Values[0]));
  if (Result = '') and FileExists(ExpandConstant('{app}\ChessLab.exe')) then
    if not Exec(ExpandConstant('{app}\ChessLab.exe'), '--quit', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
      Result := 'Chess Lab is still running. Quit it from its icon in the notification area, then try again.';
end;

function Setup(Parameters: String): Boolean;
var
  Code: Integer;
begin
  Log('setup.js ' + Parameters);
  Result := Exec(ExpandConstant('{app}\node\node.exe'), '"' + ExpandConstant('{app}\app\server\dist\setup.js') + '" ' + Parameters,
    ExpandConstant('{app}\app'), SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep <> ssPostInstall then exit;
  if not HasDataFolder then
  begin
    WizardForm.StatusLabel.Caption := 'Preparing your games folder...';
    if not Setup('--data-dir "' + RemoveBackslashUnlessRoot(Trim(DataPage.Values[0])) + '"') then
      SuppressibleMsgBox('The folder ' + Trim(DataPage.Values[0]) + ' could not be used. Chess Lab asks for another when it opens.', mbError, MB_OK, IDOK);
  end;
  if WizardIsTaskSelected('stockfish') then
  begin
    WizardForm.StatusLabel.Caption := 'Looking for Stockfish, and downloading it if needed...';
    if not Setup('--install-stockfish') then
      SuppressibleMsgBox('Stockfish could not be downloaded. Chess Lab needs it to play and analyse: its Settings page says how to install it.', mbError, MB_OK, IDOK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and not UninstallSilent then
    MsgBox('Your games and settings were kept. The settings are in ' + ExtractFileDir(ConfigPath) + '.', mbInformation, MB_OK);
end;
