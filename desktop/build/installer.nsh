; Pelagic custom NSIS installer hooks
; Guarantees interactive custom directory selection ALWAYS installs into a dedicated
; `${APP_FILENAME}` (Pelagic) subfolder, fixing electron-builder's default `StrContains`
; check which:
;   1. Matches substrings anywhere (e.g. `D:\PelagicTools` or `D:\my_pelagic_dir`) and
;      skips creating `\Pelagic`, scattering files directly into the chosen folder.
;   2. Is case-sensitive (e.g. `D:\pelagic` gets double-nested into `D:\pelagic\Pelagic`).
;   3. Leaves double backslashes on drive roots (e.g. `D:\` -> `D:\\Pelagic`).
;   4. Double-nests manual interactive reinstalls into an existing custom folder that
;      already contains `Pelagic.exe` (e.g. `E:\Software\PelagicApp` -> `...\Pelagic`).
;   5. Fails to trim trailing spaces or normalize mixed `/` separators.
;   6. Falls back to `$LOCALAPPDATA` even in Per-Machine (`$installMode == "all"`) mode.
;
; Silent installs (`/S /D=...`) and in-place upgrades (`isUpdated`) are untouched.

!macro customPageAfterChangeDir
  !ifndef BUILD_UNINSTALLER
    Var /GLOBAL pelagicSkipDefaultSubdir

    PageEx custom
      PageCallbacks pelagicEnsureAppSubdir
      Caption " "
    PageExEnd

    !ifdef allowToChangeInstallationDirectory
      !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
        !undef MUI_PAGE_CUSTOMFUNCTION_PRE
      !endif
      !define MUI_PAGE_CUSTOMFUNCTION_PRE pelagicInstFilesPre

      Function pelagicInstFilesPre
        ${If} $pelagicSkipDefaultSubdir == "1"
        ${OrIf} ${Silent}
        ${OrIf} ${isUpdated}
          Return
        ${EndIf}
        Call instFilesPre
      FunctionEnd
    !endif

    Function pelagicEnsureAppSubdir
      StrCpy $pelagicSkipDefaultSubdir "0"

      ${If} ${Silent}
      ${OrIf} ${isUpdated}
        Abort
      ${EndIf}

      Push $R0 ; working copy of $INSTDIR
      Push $R1 ; string length / scan index
      Push $R2 ; normalized accumulator / parent prefix / trailing char
      Push $R3 ; char probe / final path segment (basename)
      Push $R4 ; length / separator probe / index

      StrCpy $R0 $INSTDIR

      ; 1. Normalize all forward slashes `/` to backslashes `\`
      StrCpy $R1 0
      StrLen $R4 $R0
      StrCpy $R2 ""
      pelagic_norm_loop:
        ${If} $R1 >= $R4
          Goto pelagic_norm_done
        ${EndIf}
        StrCpy $R3 $R0 1 $R1
        ${If} $R3 == "/"
          StrCpy $R2 "$R2\"
        ${Else}
          StrCpy $R2 "$R2$R3"
        ${EndIf}
        IntOp $R1 $R1 + 1
        Goto pelagic_norm_loop
      pelagic_norm_done:
      StrCpy $R0 $R2

      ; 2. Strip any trailing spaces or backslashes (e.g. `D:\ ` -> `D:`, `D:\Apps\  ` -> `D:\Apps`)
      pelagic_strip_loop:
        StrLen $R1 $R0
        ${If} $R1 <= 0
          Goto pelagic_strip_done
        ${EndIf}
        StrCpy $R2 $R0 1 -1
        ${If} $R2 == "\"
        ${OrIf} $R2 == " "
          IntOp $R1 $R1 - 1
          StrCpy $R0 $R0 $R1
          Goto pelagic_strip_loop
        ${EndIf}
      pelagic_strip_done:

      ; 3. Fallback to mode-appropriate default if user completely cleared the box
      ${If} $R0 == ""
        ${If} $installMode == "all"
          ${If} ${RunningX64}
            StrCpy $R0 "$PROGRAMFILES64\${APP_FILENAME}"
          ${Else}
            StrCpy $R0 "$PROGRAMFILES\${APP_FILENAME}"
          ${EndIf}
        ${Else}
          StrCpy $R0 "$LOCALAPPDATA\Programs\${APP_FILENAME}"
        ${EndIf}
        Goto pelagic_apply
      ${EndIf}

      ; 4. If `Pelagic.exe` already exists in the chosen folder (manual interactive
      ;    reinstall into a non-`Pelagic`-named folder like `E:\Software\PelagicApp`),
      ;    preserve it as-is and skip appending `\Pelagic`.
      ${If} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
        StrCpy $pelagicSkipDefaultSubdir "1"
        Goto pelagic_apply
      ${EndIf}

      ; 5. Extract parent prefix ($R2) and final segment ($R3) after last `\`
      StrLen $R1 $R0
      StrCpy $R3 ""
      StrCpy $R2 ""
      pelagic_split_loop:
        IntOp $R1 $R1 - 1
        ${If} $R1 < 0
          ; No separator found (e.g. bare drive `D:`)
          StrCpy $R3 $R0
          StrCpy $R2 ""
          Goto pelagic_split_done
        ${EndIf}
        StrCpy $R4 $R0 1 $R1
        ${If} $R4 == "\"
          StrCpy $R2 $R0 $R1
          IntOp $R4 $R1 + 1
          StrCpy $R3 $R0 "" $R4
          Goto pelagic_split_done
        ${EndIf}
        Goto pelagic_split_loop
      pelagic_split_done:

      ; 6. Compare ONLY the final segment case-insensitively with `${APP_FILENAME}` ("Pelagic")
      StrCmp $R3 "${APP_FILENAME}" pelagic_exact_case pelagic_append

      pelagic_exact_case:
        ; Normalize final segment casing to exact `${APP_FILENAME}` so electron-builder's
        ; case-sensitive `StrContains` in `instFilesPre` never double-nests `pelagic\Pelagic`.
        ${If} $R2 != ""
          ; Strip any extra trailing backslashes on parent prefix (e.g. `D:\Apps\\pelagic`)
          pelagic_parent_strip_loop:
            StrLen $R1 $R2
            ${If} $R1 <= 0
              Goto pelagic_parent_strip_done
            ${EndIf}
            StrCpy $R4 $R2 1 -1
            ${If} $R4 == "\"
              IntOp $R1 $R1 - 1
              StrCpy $R2 $R2 $R1
              Goto pelagic_parent_strip_loop
            ${EndIf}
          pelagic_parent_strip_done:
          StrCpy $R0 "$R2\${APP_FILENAME}"
        ${Else}
          StrCpy $R0 "$R0\${APP_FILENAME}"
        ${EndIf}
        Goto pelagic_apply

      pelagic_append:
        StrCpy $R0 "$R0\${APP_FILENAME}"

      pelagic_apply:
        StrCpy $INSTDIR $R0

      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0

      ; Always skip displaying this invisible helper page and proceed cleanly to instFilesPre
      Abort
    FunctionEnd
  !endif
!macroend
