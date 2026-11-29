Unicode True
!include "MUI2.nsh"

Name "LanDrop 局传 3.0"
OutFile "..\dist\LanDrop-Setup-3.0.0.exe"
InstallDir "$LOCALAPPDATA\LanDrop"
InstallDirRegKey HKCU "Software\LanDrop" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!define MUI_ICON "..\build\icon.ico"
!define MUI_UNICON "..\build\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\LanDrop.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 LanDrop 局传"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "LanDrop 核心程序" SecMain
  SectionIn RO

  ; Stop any running LanDrop instance before replacing files
  nsExec::ExecToLog 'taskkill /F /IM LanDrop.exe'
  Sleep 400

  SetOutPath "$INSTDIR"
  File "..\dist\native\LanDrop.exe"
  File "..\build\icon.ico"

  SetOutPath "$INSTDIR\public"
  File /r "..\public\*.*"

  WriteRegStr HKCU "Software\LanDrop" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Register in Windows Add/Remove Programs
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop" "DisplayName" "LanDrop 局传"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop" "DisplayVersion" "3.0.0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop" "Publisher" "LanDrop"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop" "DisplayIcon" "$INSTDIR\LanDrop.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop" "UninstallString" '"$INSTDIR\Uninstall.exe"'

  ; Create Desktop & Start Menu shortcuts
  CreateShortcut "$DESKTOP\LanDrop 局传.lnk" "$INSTDIR\LanDrop.exe" "" "$INSTDIR\icon.ico" 0
  CreateDirectory "$SMPROGRAMS\LanDrop 局传"
  CreateShortcut "$SMPROGRAMS\LanDrop 局传\LanDrop 局传.lnk" "$INSTDIR\LanDrop.exe" "" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\LanDrop 局传\卸载 LanDrop.lnk" "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /F /IM LanDrop.exe'
  Sleep 300

  Delete "$DESKTOP\LanDrop 局传.lnk"
  RMDir /r "$SMPROGRAMS\LanDrop 局传"
  RMDir /r "$INSTDIR\public"
  Delete "$INSTDIR\LanDrop.exe"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "Software\LanDrop"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\LanDrop"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "LanDrop"
  DeleteRegKey HKCU "Software\Classes\*\shell\LanDropSend"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\LanDropSend"
SectionEnd
