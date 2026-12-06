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
  nsExec::ExecToLog 'powershell -NoProfile -Command "$ErrorActionPreference=\"SilentlyContinue\"; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like \"$INSTDIR\*\" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"'

  ; Brief wait for processes to fully terminate and release file locks
  Sleep 1500
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro _AGENTEAM_KILL_PROCESSES
  !insertmacro _AGENTEAM_REMOVE_NODE_RUNTIME
  !insertmacro _AGENTEAM_REMOVE_BUNDLED_RESOURCES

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
