; electron-builder's own check starts PowerShell again and again to see whether the app is still
; open, which can take 20 seconds. Whoever opened the app meanwhile, wondering where it went,
; made the installer give up. This asks Windows directly.
!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
  ${AndIfNot} ${isUpdated}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
    Quit
  ${EndIf}
  ; An app that is updating closes by itself. After six seconds it is closed, and also when it
  ; is opened again before the new version is in place.
  StrCpy $R1 0
  ${Do}
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}
    ${If} $R1 >= 60 ; not ours to close, such as another Windows user's, and that one is not in the way
      ${ExitDo}
    ${EndIf}
    ${If} $R1 >= 20
      ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${EndIf}
    IntOp $R1 $R1 + 1
    Sleep 300
  ${Loop}
  ${nsProcess::Unload}
!macroend
