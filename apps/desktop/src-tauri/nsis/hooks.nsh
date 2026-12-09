; PrismReview NSIS installer/uninstaller lifecycle hooks.
; Ensures the bundled Node.js sidecar (`$INSTDIR\engine\bin\node.exe`) is
; terminated cleanly before NSIS overwrites or deletes files, preventing
; Windows "Can't write: ...\engine\bin\node.exe" errors during upgrades
; (including upgrades from older versions without Windows Job Objects).

Var PrismEngineRmSession

!define /ifndef PRISM_RM_ERROR_MORE_DATA 234

!macro PRISM_STOP_BUNDLED_ENGINE
  !define PrismHookUid ${__LINE__}

  IfFileExists "$INSTDIR\engine\bin\node.exe" 0 _prism_stop_done_${PrismHookUid}

  Push $0
  Push $1
  Push $2
  Push $3

  ; 1. Fast, native, kernel-scoped shutdown via Windows Restart Manager
  ;    (only touches processes holding a handle to `$INSTDIR\engine\bin\node.exe`).
  StrCpy $PrismEngineRmSession ""
  !insertmacro RestartManager_StartSession $PrismEngineRmSession
  ${If} $PrismEngineRmSession != ""
    !insertmacro RestartManager_RegisterFile $PrismEngineRmSession "$INSTDIR\engine\bin\node.exe"
    ${If} $0 = 0
      System::Call 'RSTRTMGR::RmGetList(p $PrismEngineRmSession, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${If} $0 = ${PRISM_RM_ERROR_MORE_DATA}
        DetailPrint "Stopping PrismReview bundled Node.js engine..."
        System::Call 'RSTRTMGR::RmShutdown(p $PrismEngineRmSession, i ${RmForceShutdown}, p 0) i .r0'
        Sleep 400
      ${EndIf}
    ${EndIf}
    !insertmacro RestartManager_EndSession $PrismEngineRmSession
  ${EndIf}

  ; 2. Probe whether `engine\bin\node.exe` is still write-locked.
  ;    If unlocked, skip the PowerShell fallback completely (0ms overhead).
  ClearErrors
  FileOpen $1 "$INSTDIR\engine\bin\node.exe" a
  ${IfNot} ${Errors}
    FileClose $1
    Goto _prism_stop_pop_${PrismHookUid}
  ${EndIf}

  ; 3. Scoped fallback: terminate ONLY processes whose ExecutablePath is inside
  ;    `$INSTDIR\engine\` (never touches unrelated developer `node.exe` processes).
  DetailPrint "Waiting for PrismReview engine processes to release files..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "PRISM_NSIS_ENGINE_DIR", t "$INSTDIR\engine\")'
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d = $$env:PRISM_NSIS_ENGINE_DIR; Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"'
  Pop $0

  ; 4. Wait up to ~2.4s for Windows to release the file lock on `node.exe`.
  StrCpy $2 0
  _prism_wait_unlock_${PrismHookUid}:
    Sleep 400
    ClearErrors
    FileOpen $1 "$INSTDIR\engine\bin\node.exe" a
    ${IfNot} ${Errors}
      FileClose $1
      Goto _prism_stop_pop_${PrismHookUid}
    ${EndIf}
    IntOp $2 $2 + 1
    IntCmp $2 6 _prism_stop_pop_${PrismHookUid} _prism_wait_unlock_${PrismHookUid} _prism_stop_pop_${PrismHookUid}

  _prism_stop_pop_${PrismHookUid}:
  ClearErrors
  Pop $3
  Pop $2
  Pop $1
  Pop $0

  _prism_stop_done_${PrismHookUid}:
  !undef PrismHookUid
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PRISM_STOP_BUNDLED_ENGINE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro PRISM_STOP_BUNDLED_ENGINE
!macroend
