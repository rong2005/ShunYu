Unicode True
!include "MUI2.nsh"

Name "瞬羽 3.0.1"
OutFile "..\dist\ShunYu-Setup-3.0.1.exe"
InstallDir "$LOCALAPPDATA\ShunYu"
InstallDirRegKey HKCU "Software\ShunYu" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!define MUI_ICON "..\build\icon.ico"
!define MUI_UNICON "..\build\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\LanDrop.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 瞬羽"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "瞬羽 核心程序" SecMain
  SectionIn RO

  ; Stop any running instance before replacing files
  nsExec::ExecToLog 'taskkill /F /IM LanDrop.exe'
  Sleep 400

  SetOutPath "$INSTDIR"
  File "..\dist\native\LanDrop.exe"
  File "..\build\icon.ico"

  SetOutPath "$INSTDIR\public"
  File /r "..\public\*.*"

  WriteRegStr HKCU "Software\ShunYu" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Register in Windows Add/Remove Programs
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu" "DisplayName" "瞬羽"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu" "DisplayVersion" "3.0.1"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu" "Publisher" "ShunYu"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu" "DisplayIcon" "$INSTDIR\LanDrop.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu" "UninstallString" '"$INSTDIR\Uninstall.exe"'

  ; Create Desktop & Start Menu shortcuts
  CreateShortcut "$DESKTOP\瞬羽.lnk" "$INSTDIR\LanDrop.exe" "" "$INSTDIR\icon.ico" 0
  CreateDirectory "$SMPROGRAMS\瞬羽"
  CreateShortcut "$SMPROGRAMS\瞬羽\瞬羽.lnk" "$INSTDIR\LanDrop.exe" "" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\瞬羽\卸载 瞬羽.lnk" "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /F /IM LanDrop.exe'
  Sleep 300

  Delete "$DESKTOP\瞬羽.lnk"
  RMDir /r "$SMPROGRAMS\瞬羽"
  RMDir /r "$INSTDIR\public"
  Delete "$INSTDIR\LanDrop.exe"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "Software\ShunYu"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShunYu"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "LanDrop"
  DeleteRegKey HKCU "Software\Classes\*\shell\LanDropSend"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\LanDropSend"
SectionEnd
