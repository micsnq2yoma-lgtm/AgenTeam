; AgenTeam NSIS Installer Hooks
; - PREINSTALL: Kill all AgenTeam processes before file replacement
;   Prevents file-lock failures when updating node.exe / claude.exe / etc.
;   Replace the complete app-owned Node distribution, not just its current files.

; NSIS File instructions only overwrite the new package's inventory. Dependencies
; removed by a newer npm otherwise survive and can shadow its correct modules
; (#636). This immutable component belongs to the installer, never to user data.
; Do not defer deletion until reboot: that would expose a mixed runtime now and
; could delete files from the freshly installed runtime on the next reboot.
!macro _AGENTEAM_REMOVE_NODE_RUNTIME
  IfFileExists "$INSTDIR\nodejs" 0 agenteam_node_runtime_removed
  DetailPrint "Removing the previous bundled Node.js runtime..."
  ClearErrors
  RMDir /r "$INSTDIR\nodejs"
  IfErrors 0 agenteam_node_runtime_removed
    SetErrorLevel 2
    Abort "Unable to remove the bundled Node.js runtime. Close processes using this installation and run the installer again."
  agenteam_node_runtime_removed:
!macroend

; Replace app-owned immutable resource trees wholesale on overlay upgrades so
; retired bundled skills, helper files, or workspace templates never survive
; inside $INSTDIR and get re-seeded after upgrade. These directories belong
; strictly to the installer, never to user data.
!macro _AGENTEAM_REMOVE_BUNDLED_RESOURCE_DIR DIRNAME LABEL
  IfFileExists "$INSTDIR\${DIRNAME}" 0 agenteam_removed_${LABEL}
  DetailPrint "Removing previous bundled ${DIRNAME}..."
  ClearErrors
  RMDir /r "$INSTDIR\${DIRNAME}"
  IfErrors 0 agenteam_removed_${LABEL}
    SetErrorLevel 2
    Abort "Unable to remove bundled ${DIRNAME}. Close processes using this installation and run the installer again."
  agenteam_removed_${LABEL}:
!macroend

!macro _AGENTEAM_REMOVE_BUNDLED_RESOURCES
  !insertmacro _AGENTEAM_REMOVE_BUNDLED_RESOURCE_DIR "bundled-skills" "skills"
  !insertmacro _AGENTEAM_REMOVE_BUNDLED_RESOURCE_DIR "bundled-agents" "agents"
  !insertmacro _AGENTEAM_REMOVE_BUNDLED_RESOURCE_DIR "bundled-workspaces" "workspaces"
!macroend

; Stop processes backed by binaries inside this installation.
!macro _AGENTEAM_KILL_PROCESSES
  DetailPrint "Cleaning up ${PRODUCTNAME} background processes..."

  ; 1. Kill ALL processes whose executable lives under our install directory.
  ;    Covers node.exe (sidecar / MCP via bundled npx), claude.exe (SDK), and any future binaries.
  ;    Uses ExecutablePath — the actual on-disk binary — so we won't false-positive
  ;    on processes that merely mention our path in their arguments.
  System::Call 'kernel32::SetEnvironmentVariableW(w "AGENTEAM_INSTALL_ROOT", w "$INSTDIR")'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$env:AGENTEAM_INSTALL_ROOT + [char]92, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"'
  Pop $R9

  ; Brief wait for processes to fully terminate and release file locks
  Sleep 1500
!macroend


; Capture the include directory now, before macro expansion in the generated script.
!define AGENTEAM_TREE_SCRIPT "${__FILEDIR__}\upgrade-trees.ps1"
!macro AgenTeamTrees ACTION
  InitPluginsDir
  !if "${ACTION}" == "Validate"
    File "/oname=$PLUGINSDIR\upgrade-trees.ps1" "${AGENTEAM_TREE_SCRIPT}"
  !endif
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\upgrade-trees.ps1" ${ACTION} "$INSTDIR" "$PLUGINSDIR\trees.journal"'
  Pop $R9
  StrCmp $R9 0 +3
    SetErrorLevel 2
    Abort "AgenTeam ${ACTION} failed. Check the installation directory and file locks."
  ClearErrors
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro _AGENTEAM_KILL_PROCESSES
  ; Prepare stages nodejs and bundled resources together with the other owned trees.

  ; Legacy cleanup: remove orphaned bun.exe from pre-0.2.0 installs (Bun→Node migration,
  ; v0.2.0). Recent builds bundle Node, not Bun; this just sweeps any ancient leftover.
  Delete "$INSTDIR\bun.exe"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Kill all AgenTeam processes before uninstall (same file-lock issue as update)
  !insertmacro _AGENTEAM_KILL_PROCESSES
  !insertmacro _AGENTEAM_REMOVE_NODE_RUNTIME
  !insertmacro _AGENTEAM_REMOVE_BUNDLED_RESOURCES

  ; Legacy cleanup: remove orphaned bun.exe from pre-0.2.0 installs so it doesn't
  ; survive uninstall (the NSIS uninstaller only tracks files it installed).
  Delete "$INSTDIR\bun.exe"
!macroend
