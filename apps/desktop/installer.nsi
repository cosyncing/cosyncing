!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"

Name "${PRODUCT_NAME}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\cosyncing"
!define Registration "Software\Microsoft\Windows\CurrentVersion\Uninstall\cosyncing-desktop"
InstallDirRegKey HKCU "${Registration}" "InstallLocation"
!define AppExe "app\cosyncing.exe"
AutoCloseWindow true
BrandingText " "
Page custom options rememberServer
!insertmacro MUI_PAGE_INSTFILES
UninstPage custom un.options un.rememberChoice
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro addLangs

LangString WithServer ${LANG_ENGLISH} "Also set up the cosyncing server on this computer"
LangString WithServer ${LANG_SIMPCHINESE} "同时在此电脑上设置 cosyncing 服务器"
LangString WithServer ${LANG_JAPANESE} "このコンピュータに cosyncing サーバーも設定する"
LangString WithServer ${LANG_KOREAN} "이 컴퓨터에 cosyncing 서버도 설정"
LangString WithServer ${LANG_SPANISHINTERNATIONAL} "Configurar también el servidor de cosyncing en este equipo"
LangString ServerTerms ${LANG_ENGLISH} "The app downloads it from cosyncing.com after this installation. The server runs in the background from then on. It may start and restart the shared agent programs, and stop those it started. Other running programs stay untouched.$\r$\n$\r$\nLeave this off to use the app with servers on other computers only."
LangString ServerTerms ${LANG_SIMPCHINESE} "安装完成后，应用会从 cosyncing.com 下载服务器。此后服务器将在后台运行。它可以启动和重启共享的智能体程序，并停止由它启动的程序。其他正在运行的程序不受影响。$\r$\n$\r$\n如果只连接其他电脑上的服务器，请取消勾选。"
LangString ServerTerms ${LANG_JAPANESE} "インストール後、アプリが cosyncing.com からダウンロードします。以後、サーバーはバックグラウンドで動作します。共有のエージェントプログラムを起動・再起動し、自ら起動したものを停止することがあります。ほかの実行中のプログラムには影響しません。$\r$\n$\r$\nほかのコンピュータのサーバーだけを使う場合はオフにしてください。"
LangString ServerTerms ${LANG_KOREAN} "설치가 끝나면 앱이 cosyncing.com에서 다운로드합니다. 이후 서버가 백그라운드에서 실행됩니다. 공유 에이전트 프로그램을 시작하고 다시 시작하며, 직접 시작한 프로그램을 중지할 수 있습니다. 실행 중인 다른 프로그램에는 영향을 주지 않습니다.$\r$\n$\r$\n다른 컴퓨터의 서버만 사용하려면 선택을 해제하세요."
LangString ServerTerms ${LANG_SPANISHINTERNATIONAL} "La aplicación lo descarga de cosyncing.com tras esta instalación. A partir de entonces, el servidor funciona en segundo plano. Puede iniciar y reiniciar los programas compartidos de los agentes y detener los que haya iniciado. Los demás programas no se ven afectados.$\r$\n$\r$\nDéjalo sin marcar para usar solo servidores de otros equipos."
LangString KeepServer ${LANG_ENGLISH} "Remove the desktop app? The server and its data will stay on this computer."
LangString KeepServer ${LANG_SIMPCHINESE} "卸载桌面应用？服务器及其数据将保留在此电脑上。"
LangString KeepServer ${LANG_JAPANESE} "デスクトップアプリを削除しますか？ サーバーとそのデータはこのコンピュータに残ります。"
LangString KeepServer ${LANG_KOREAN} "데스크톱 앱을 제거할까요? 서버와 서버 데이터는 이 컴퓨터에 남습니다."
LangString KeepServer ${LANG_SPANISHINTERNATIONAL} "¿Desinstalar la aplicación de escritorio? El servidor y sus datos seguirán en este equipo."
LangString RemoveProfile ${LANG_ENGLISH} "Also delete the app’s saved connections, settings and drafts"
LangString RemoveProfile ${LANG_SIMPCHINESE} "同时删除应用保存的连接、设置和草稿"
LangString RemoveProfile ${LANG_JAPANESE} "アプリに保存した接続、設定、下書きも削除する"
LangString RemoveProfile ${LANG_KOREAN} "앱에 저장된 연결, 설정 및 초안도 삭제"
LangString RemoveProfile ${LANG_SPANISHINTERNATIONAL} "Eliminar también las conexiones, los ajustes y los borradores de la aplicación"

LangString Installed ${LANG_ENGLISH} "The app is already installed with the server. Run cosy update to update both."
LangString Installed ${LANG_SIMPCHINESE} "应用已随服务器一起安装。请运行 cosy update 更新两者。"
LangString Installed ${LANG_JAPANESE} "アプリはサーバーと一緒にインストール済みです。cosy update を実行すると両方を更新できます。"
LangString Installed ${LANG_KOREAN} "앱이 서버와 함께 이미 설치되어 있습니다. cosy update를 실행하여 둘 다 업데이트하세요."
LangString Installed ${LANG_SPANISHINTERNATIONAL} "La aplicación ya está instalada junto con el servidor. Ejecuta cosy update para actualizar ambos."

Function .onInit
  ${If} ${FileExists} "$PROFILE\.cosyncing\client-receipt"
    MessageBox MB_OK|MB_ICONINFORMATION "$(Installed)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
FunctionEnd

Var checkbox
Var purge
Var server
; Setup manages programs shared with other tools, so its reader decides here.
; The app runs it and shows each step.
Function options
  ReadRegStr $0 HKCU "${Registration}" "InstallLocation"
  ${If} $0 != ""
  ${OrIf} ${FileExists} "$PROFILE\.cosyncing\install-state.json"
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "${PRODUCT_NAME}" "${VERSION}"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateCheckbox} 0 8u 100% 12u "$(WithServer)"
  Pop $checkbox
  ; Whoever used the previous app has servers already.
  ${IfNot} ${FileExists} "$DOCUMENTS\cosyncing_client.sqlite"
    ${NSD_Check} $checkbox
  ${EndIf}
  ${NSD_CreateLabel} 12u 26u -12u 90u "$(ServerTerms)"
  Pop $0
  nsDialogs::Show
FunctionEnd
Function rememberServer
  ${NSD_GetState} $checkbox $server
FunctionEnd
Function un.options
  !insertmacro MUI_HEADER_TEXT "${PRODUCT_NAME}" "$(KeepServer)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateCheckbox} 0 10u 100% 36u "$(RemoveProfile)"
  Pop $checkbox
  nsDialogs::Show
FunctionEnd

Function un.rememberChoice
  ${NSD_GetState} $checkbox $purge
FunctionEnd

; An image name alone could match a second installation.
!macro CloseApp
  System::Call 'Kernel32::SetEnvironmentVariable(t "COSYNCING_EXE", t "$INSTDIR\${AppExe}")'
  nsExec::ExecToLog /TIMEOUT=20000 '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-Process | Where-Object { $$_.Path -eq $$env:COSYNCING_EXE } | Stop-Process -Force -PassThru | Wait-Process -Timeout 15"'
  Pop $0
!macroend

Section
  IfFileExists "$INSTDIR\${AppExe}" 0 fresh
  !insertmacro CloseApp
  ; Parts of the app are named by their content. Leave none of the old ones.
  RMDir /r "$INSTDIR\app"
  fresh:
  SetOutPath "$INSTDIR\app"
  InitPluginsDir
  SetCompress off
  File /oname=$PLUGINSDIR\app.zip "${APP_64}"
  nsisunz::Unzip "$PLUGINSDIR\app.zip" "$INSTDIR\app"
  Pop $0
  ${If} $0 != "success"
    SetErrorLevel 1
    Abort "$(decompressionFailed) $0"
  ${EndIf}
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${Registration}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${Registration}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${Registration}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${Registration}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${Registration}" "DisplayIcon" "$INSTDIR\${AppExe}"
  CreateShortcut "$SMPROGRAMS\cosyncing.lnk" "$INSTDIR\${AppExe}"
  WinShell::SetLnkAUMI "$SMPROGRAMS\cosyncing.lnk" "com.cosyncing.client.desktop"
  CreateShortcut "$DESKTOP\cosyncing.lnk" "$INSTDIR\${AppExe}"
  WinShell::SetLnkAUMI "$DESKTOP\cosyncing.lnk" "com.cosyncing.client.desktop"
  ${IfNot} ${Silent}
    ${If} $server == ${BST_CHECKED}
      Exec '"$INSTDIR\${AppExe}" --set-up-server'
    ${Else}
      Exec '"$INSTDIR\${AppExe}"'
    ${EndIf}
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetOutPath "$TEMP"
  !insertmacro CloseApp
  Delete "$SMPROGRAMS\cosyncing.lnk"
  Delete "$DESKTOP\cosyncing.lnk"
  DeleteRegKey HKCU "${Registration}"
  IfFileExists "$INSTDIR\${AppExe}" 0 +2
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ${If} $purge == ${BST_CHECKED}
    RMDir /r "$APPDATA\cosyncing-desktop"
  ${EndIf}
SectionEnd
