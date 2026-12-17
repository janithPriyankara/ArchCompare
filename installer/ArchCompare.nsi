; ArchCompare installer (NSIS 3). Per-user install: no administrator rights needed.
; Build:  makensis -DVERSION=1.0.0 -DSRC=<path to dist\ArchCompare> -DOUT=<output exe> ArchCompare.nsi

Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 64
RequestExecutionLevel user

!ifndef VERSION
  !define VERSION "1.0.0"
!endif
!ifndef SRC
  !define SRC "..\dist\ArchCompare"
!endif
!ifndef OUT
  !define OUT "ArchCompare-Setup-${VERSION}.exe"
!endif

!define APPNAME "ArchCompare"
!define PUBLISHER "Janith Priyankara"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ArchCompare"
!define APPKEY "Software\ArchCompare"
!define GPUKEY "Software\Microsoft\DirectX\UserGpuPreferences"

Name "${APPNAME}"
Caption "${APPNAME} ${VERSION} Setup"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APPNAME}"
InstallDirRegKey HKCU "${APPKEY}" "InstallDir"
BrandingText "${APPNAME} ${VERSION}"
ShowInstDetails nevershow
ShowUninstDetails nevershow

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "FileDescription" "${APPNAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "${PUBLISHER}"

!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "FileFunc.nsh"

!define MUI_ICON "..\launcher\icon.ico"
!define MUI_UNICON "..\launcher\icon.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Welcome to ${APPNAME}"
!define MUI_WELCOMEPAGE_TEXT "This will install ${APPNAME} ${VERSION}, the offline tool for comparing architecture design options side by side.$\r$\n$\r$\nNo internet connection and no administrator rights are needed.$\r$\n$\r$\nClick Next to continue."
!define MUI_COMPONENTSPAGE_SMALLDESC
!define MUI_FINISHPAGE_TITLE "${APPNAME} is ready"
!define MUI_FINISHPAGE_TEXT "${APPNAME} has been installed.$\r$\n$\r$\nYour projects will be saved in:$\r$\nDocuments\ArchCompare Projects$\r$\n$\r$\nTip: click 'Open the sample project' on the first screen to try it straight away."
!define MUI_FINISHPAGE_RUN "$INSTDIR\ArchCompare.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start ${APPNAME} now"
!define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\READ ME FIRST.txt"
!define MUI_FINISHPAGE_SHOWREADME_TEXT "Show the quick-start guide"
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ------------------------------------------------------------------ helpers
!macro StopRunningApp
  ; Close a running ArchCompare (only the copy installed here, never other programs).
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process node,FBX2glTF -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$INSTDIR\*' } | Stop-Process -Force"`
  Pop $0
  Sleep 800
!macroend

; Set Windows' "High performance" graphics preference for one Edge path, remembering the old value.
!macro SetGpuPref EXE IDX
  ${If} ${FileExists} "${EXE}"
    ReadRegStr $1 HKCU "${GPUKEY}" "${EXE}"
    ReadRegStr $2 HKCU "${APPKEY}" "GpuSet${IDX}"
    ${If} $2 == ""
      WriteRegStr HKCU "${APPKEY}" "GpuOld${IDX}" "$1"
      WriteRegStr HKCU "${APPKEY}" "GpuSet${IDX}" "${EXE}"
    ${EndIf}
    WriteRegStr HKCU "${GPUKEY}" "${EXE}" "GpuPreference=2;"
  ${EndIf}
!macroend

!macro RestoreGpuPref IDX
  ReadRegStr $1 HKCU "${APPKEY}" "GpuSet${IDX}"
  ${If} $1 != ""
    ReadRegStr $2 HKCU "${APPKEY}" "GpuOld${IDX}"
    ${If} $2 == ""
      DeleteRegValue HKCU "${GPUKEY}" "$1"
    ${Else}
      WriteRegStr HKCU "${GPUKEY}" "$1" "$2"
    ${EndIf}
  ${EndIf}
!macroend

Var EdgePath

Function .onInit
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "ArchCompareSetupMutex") p .r1 ?e'
  Pop $R0
  ${If} $R0 == 183
    MessageBox MB_OK|MB_ICONINFORMATION "The ${APPNAME} installer is already running."
    Abort
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "${APPNAME} needs 64-bit Windows 10 or 11."
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "${APPNAME} needs Windows 10 or Windows 11."
    Abort
  ${EndIf}
  ; Microsoft Edge is the display engine (built into Windows 10/11).
  StrCpy $EdgePath ""
  ${If} ${FileExists} "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe"
    StrCpy $EdgePath "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe"
  ${ElseIf} ${FileExists} "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe"
    StrCpy $EdgePath "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe"
  ${ElseIf} ${FileExists} "$LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
    StrCpy $EdgePath "$LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
  ${EndIf}
  ${If} $EdgePath == ""
  ${AndIfNot} ${FileExists} "$PROGRAMFILES32\Google\Chrome\Application\chrome.exe"
  ${AndIfNot} ${FileExists} "$PROGRAMFILES64\Google\Chrome\Application\chrome.exe"
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "Microsoft Edge was not found on this PC. ${APPNAME} uses Edge (or Google Chrome) to display its window.$\r$\n$\r$\nInstall anyway?" IDYES +2
    Abort
  ${EndIf}
FunctionEnd

; ------------------------------------------------------------------ sections
Section "!${APPNAME} (required)" SecMain
  SectionIn RO
  SetShellVarContext current
  !insertmacro StopRunningApp

  ; Clean out the previous program files (projects live in Documents and are never touched).
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\Samples"

  SetOutPath "$INSTDIR"
  SetOverwrite on
  File "${SRC}\ArchCompare.exe"
  File "${SRC}\READ ME FIRST.txt"
  File /r "${SRC}\app"
  File /r "${SRC}\runtime"
  File /r "${SRC}\Samples"
  File /r "${SRC}\LICENSES"
  File /r "${SRC}\Troubleshooting"

  ; Tell the app where to keep projects and its internal state.
  ${WordReplace} "$DOCUMENTS\ArchCompare Projects" "\" "\\" "+" $R1
  ${WordReplace} "$LOCALAPPDATA\ArchCompare\State" "\" "\\" "+" $R2
  CreateDirectory "$DOCUMENTS\ArchCompare Projects"
  CreateDirectory "$LOCALAPPDATA\ArchCompare\State"
  FileOpen $0 "$INSTDIR\app\config.json" w
  FileWrite $0 '{ "dataDir": "$R1", "stateDir": "$R2", "installed": true }'
  FileClose $0

  ; Start menu shortcut
  CreateShortCut "$SMPROGRAMS\${APPNAME}.lnk" "$INSTDIR\ArchCompare.exe" "" "$INSTDIR\ArchCompare.exe" 0 SW_SHOWNORMAL "" "Compare architecture design options side by side"

  ; Uninstaller + "Apps & features" entry
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${APPKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${APPKEY}" "Version" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\ArchCompare.exe"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" "$0"
SectionEnd

Section "Desktop shortcut" SecDesktop
  SetShellVarContext current
  CreateShortCut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\ArchCompare.exe" "" "$INSTDIR\ArchCompare.exe" 0 SW_SHOWNORMAL "" "Compare architecture design options side by side"
SectionEnd

Section "Use the high-performance graphics card" SecGpu
  ; On laptops with two graphics chips, ask Windows to run Edge (ArchCompare's display engine)
  ; on the faster one. Reverted on uninstall.
  !insertmacro SetGpuPref "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe" 1
  !insertmacro SetGpuPref "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe" 2
  WriteRegStr HKCU "${APPKEY}" "GpuPref" "1"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecMain} "The ${APPNAME} program, the 3D viewer, the model converters and the sample project."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "Put an ${APPNAME} icon on the desktop."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecGpu} "On laptops with two graphics chips (e.g. Intel + NVIDIA), use the faster one for smooth 3D. Recommended."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; ------------------------------------------------------------------ uninstall
Section "Uninstall"
  SetShellVarContext current
  !insertmacro StopRunningApp
  Delete "$DESKTOP\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}.lnk"
  ReadRegStr $0 HKCU "${APPKEY}" "GpuPref"
  ${If} $0 == "1"
    !insertmacro RestoreGpuPref 1
    !insertmacro RestoreGpuPref 2
  ${EndIf}
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\Samples"
  RMDir /r "$INSTDIR\LICENSES"
  RMDir /r "$INSTDIR\Troubleshooting"
  Delete "$INSTDIR\ArchCompare.exe"
  Delete "$INSTDIR\READ ME FIRST.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  RMDir /r "$LOCALAPPDATA\ArchCompare\State"
  RMDir "$LOCALAPPDATA\ArchCompare"
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "${APPKEY}"
  IfSilent done
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your ArchCompare projects (converted models, saved views, screenshots) in Documents\ArchCompare Projects?$\r$\n$\r$\nYour original model files are never deleted." IDNO done
  RMDir /r "$DOCUMENTS\ArchCompare Projects"
  done:
SectionEnd
