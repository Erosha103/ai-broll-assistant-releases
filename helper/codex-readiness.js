"use strict";

// Only controlled descriptions cross into plan/card errors. Diagnostics may
// contain raw process messages, paths or account data; never interpolate them.
const MESSAGES = Object.freeze({
  CODEX_WSL_SETUP_REQUIRED: "Для запуска Codex на этой Windows настройте WSL2 по docs/INSTALL-WSL2.md и выполните helper/setup-wsl.ps1.",
  CODEX_WSL_UNAVAILABLE: "WSL2 не запустился. Проверьте установленный дистрибутив, пользователя и helper/setup-wsl.ps1.",
  CODEX_WSL_CONFIG_INVALID: "Настройки WSL2 плагина некорректны. Повторите helper/setup-wsl.ps1; авторизацию копировать не требуется.",
  CODEX_WSL_FAILED: "Операция в WSL2 не завершилась. Проверьте установку Linux Codex и безопасный профиль плагина.",
  CODEX_WSL_STOP_FAILED: "Не удалось подтвердить остановку собственного процесса WSL2. Проверьте состояние перед повтором.",
  CODEX_EDITING_MODEL_UNAVAILABLE: "GPT-6.3 Astra недоступна в Codex плагина. Обновите Codex CLI и проверьте доступ аккаунта к модели.",
  CODEX_NOT_FOUND: "Codex CLI не найден. Проверьте установленный Codex и путь запуска Helper.",
  CODEX_WINDOWS_SANDBOX_UNSUPPORTED: "Для нативного запуска требуется Windows 10 22H2 (сборка 19045) или Windows 11.",
  CODEX_EXEC_ENVIRONMENT_UNVERIFIED: "Codex не подтвердил отсутствие среды выполнения команд. Проверьте версию CLI и настройки отдельного профиля плагина.",
  CODEX_UNSUPPORTED_LAUNCHER: "Не поддерживается способ запуска Codex. Нужен codex.exe или npm-обёртка codex.cmd.",
  CODEX_APP_SERVER_UNAVAILABLE: "Установленный Codex не подтвердил поддержку App Server. Проверьте версию CLI.",
  CODEX_AUTH_REQUIRED: "В отдельном Codex плагина не выполнен вход ChatGPT. Запустите helper/login-codex.ps1 из распакованной папки и завершите штатный вход в браузере.",
  CODEX_CHATGPT_AUTH_REQUIRED: "В Codex плагина активна другая авторизация. Для этого режима нужен вход через ChatGPT; API-ключ автоматически использоваться не будет.",
  CODEX_CONFIG_UNTRUSTED: "Конфигурация изолированного Codex изменена или не подтверждена. Запрос остановлен; проверьте настройки runtime плагина.",
  CODEX_HOME_MISMATCH: "App Server запустился, но не подтвердил отдельный каталог настроек плагина. Запрос остановлен.",
  CODEX_HOME_INVALID: "Каталог настроек runtime Codex не соответствует требованиям изоляции. Проверьте отдельную среду плагина.",
  CODEX_RUNTIME_DIR: "Рабочая папка runtime Codex недоступна или задана неверно. Проверьте локальную среду плагина.",
  CODEX_TIMEOUT: "Codex не завершил проверку подключения вовремя. Модельный запрос не отправлялся; повторите проверку подключения.",
  CODEX_PROCESS_ERROR: "Не удалось запустить процесс Codex App Server. Проверьте исполняемый файл, рабочую папку и права запуска.",
  CODEX_PROCESS_EXITED: "Codex App Server завершился во время проверки подключения. Модельный запрос не отправлялся.",
  CODEX_PROCESS_UNAVAILABLE: "Процесс Codex App Server недоступен. Повторите проверку подключения.",
  CODEX_PROTOCOL_ERROR: "Codex App Server вернул несовместимый ответ при проверке подключения. Проверьте версию CLI и интеграции.",
  CODEX_RPC_ERROR: "Codex App Server отклонил служебный запрос проверки подключения. Запрос модели не отправлялся; требуется проверка совместимости протокола.",
  CODEX_MESSAGE_TOO_LARGE: "Ответ Codex App Server при проверке подключения превысил безопасный размер сообщения. Запрос модели не отправлялся.",
  CODEX_PROCESS_ACCESS_DENIED: "Windows запретила запуск или чтение файлов runtime Codex. Проверьте права и блокировки локальной среды плагина.",
  CODEX_CONFIG_READ_UNVERIFIED: "App Server не подтвердил конфигурацию изолированного Codex. Запрос остановлен до проверки инструментов и MCP.",
  CODEX_MCP_ENABLED: "В runtime Codex обнаружены MCP-серверы. Запрос остановлен; настройки обычного Codex изменять не нужно.",
  CODEX_TOOLS_UNVERIFIED: "App Server не подтвердил отключение лишних инструментов runtime. Запрос остановлен до проверки изоляции.",
  CODEX_PERMISSION_PROFILE_UNVERIFIED: "App Server не подтвердил ограниченный профиль разрешений плагина. Запрос модели не отправлялся.",
  CODEX_PERMISSION_PROFILE_UNSUPPORTED: "Схема установленного Codex не подтверждает явный выбор и проверку профиля разрешений. Проверьте совместимость CLI с этой сборкой плагина.",
  CODEX_SANDBOX_UNVERIFIED: "Проверка песочницы Codex не подтвердила ограничения чтения, записи или сети. Запрос модели остановлен.",
  CODEX_RUNTIME_UNSAFE: "Безопасная конфигурация runtime Codex не подтверждена. Запрос модели остановлен; нужна диагностика ограничений.",
  CODEX_DIAGNOSTIC_FAILED: "Не удалось завершить диагностику Codex. Запрос модели не отправлялся; проверьте локальное подключение.",
  CODEX_NOT_READY: "Готовность Codex не подтверждена. Запрос модели не отправлялся; выполните проверку подключения."
});
const ALIASES = Object.freeze({ ETIMEDOUT: "CODEX_TIMEOUT", ENOENT: "CODEX_PROCESS_ERROR",
  EACCES: "CODEX_PROCESS_ACCESS_DENIED", EPERM: "CODEX_PROCESS_ACCESS_DENIED" });

function codexReadinessFailure(state) {
  // Preserve the exact original guard; truthy strings/numbers are not proof.
  if (state && state.available === true && state.appServerAvailable === true &&
      state.editingModelAvailable !== false && state.runtimeSafe === true && state.windowsSandboxSupported !== false &&
      (state.backend !== "native-no-environment" || state.executionEnvironmentDisabled === true) &&
      (state.authMode || state.authMethod) === "chatgpt") return null;
  const failure = code => ({ code, message: MESSAGES[code] });
  if (!state || typeof state !== "object") return failure("CODEX_DIAGNOSTIC_FAILED");
  const code = typeof state.code === "string" && (Object.hasOwn(MESSAGES, state.code) ? state.code
    : Object.hasOwn(ALIASES, state.code) ? ALIASES[state.code] : null);
  if (code) return failure(code);
  if (state.code !== undefined && state.code !== null) return failure("CODEX_DIAGNOSTIC_FAILED");
  if (state.available !== true) return failure("CODEX_NOT_FOUND");
  if (state.appServerAvailable !== true) return failure("CODEX_APP_SERVER_UNAVAILABLE");
  const auth = state.authMode || state.authMethod;
  if (auth && auth !== "chatgpt") return failure("CODEX_CHATGPT_AUTH_REQUIRED");
  // Null account after a failed startup is not evidence of a signed-out user.
  if (!auth && state.runtimeSafe === true) return failure("CODEX_AUTH_REQUIRED");
  if (state.windowsSandboxSupported === false) return failure("CODEX_WINDOWS_SANDBOX_UNSUPPORTED");
  if (state.isolatedHome !== undefined && state.isolatedHome !== true) return failure("CODEX_HOME_MISMATCH");
  if (state.mcpServerCount === null) return failure("CODEX_CONFIG_READ_UNVERIFIED");
  if (typeof state.mcpServerCount === "number" && state.mcpServerCount > 0) return failure("CODEX_MCP_ENABLED");
  if (state.disabledFeaturesVerified !== undefined && state.disabledFeaturesVerified !== true) return failure("CODEX_TOOLS_UNVERIFIED");
  if (state.profileConfigVerified !== undefined && state.profileConfigVerified !== true ||
      state.permissionProfileVerified !== undefined && state.permissionProfileVerified !== true) return failure("CODEX_PERMISSION_PROFILE_UNVERIFIED");
  if (state.backend === "native-no-environment") {
    if (state.executionEnvironmentDisabled !== true) return failure("CODEX_EXEC_ENVIRONMENT_UNVERIFIED");
  } else if (state.sandboxProbeVerified !== undefined && state.sandboxProbeVerified !== true) return failure("CODEX_SANDBOX_UNVERIFIED");
  if (state.configIntegrityVerified !== undefined && state.configIntegrityVerified !== true) return failure("CODEX_CONFIG_UNTRUSTED");
  return failure("CODEX_RUNTIME_UNSAFE");
}

module.exports = { codexReadinessFailure };
