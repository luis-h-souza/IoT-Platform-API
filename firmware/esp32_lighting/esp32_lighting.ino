/**
 * IoT Platform API — Firmware ESP32 (Controle de Iluminacao / Circuito Unico)
 *
 * Alvo:
 *   - Arduino IDE + pacote "esp32" by Espressif (>= 3.0.0)
 *   - Biblioteca: ArduinoJson (>= 7.0.0)
 *   - Shield: Modulo 2 Reles optoacoplado (ex.: 2phs2109a)
 *
 * Provisionamento via Monitor Serial (115200 baud, fim de linha: Newline/NL)
 * persistido em NVS (Preferences) — nenhuma credencial fica fixa no codigo.
 */

#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#if !defined(ESP_ARDUINO_VERSION_MAJOR) || ESP_ARDUINO_VERSION_MAJOR < 4
#include <esp_crt_bundle.h>
#endif
#include <esp_system.h>
#include <time.h>

// ============================================================================
// Configuracao de Hardware e Parametros Operacionais
// ============================================================================

static const char* FIRMWARE_VERSION = "1.0.0";

// GPIOs seguros no boot (evite GPIO 0, 2, 12, 15 para acionar reles).
static const int RELAY_PIN = 25;      // IN1 da shield (circuito de iluminacao)
static const int RELAY_AUX_PIN = 26;  // IN2 mantido em OFF por seguranca

// Modulos de rele optoacoplados (como 2-relay 2phs2109a) normalmente sao Active LOW.
// Se a sua placa acionar com nivel ALTO, altere para false.
static const bool RELAY_ACTIVE_LOW = true;
static const int RELAY_ON_LEVEL = RELAY_ACTIVE_LOW ? LOW : HIGH;
static const int RELAY_OFF_LEVEL = RELAY_ACTIVE_LOW ? HIGH : LOW;

// Botao fisico BOOT (GPIO 0) usado apenas em runtime: segurar por 5s executa reset de fabrica.
static const int FACTORY_RESET_PIN = 0;
static const unsigned long FACTORY_RESET_HOLD_MS = 5000UL;

// Intervalos e timeouts
static const unsigned long WIFI_RETRY_INTERVAL_MS = 15000UL;
static const unsigned long POLL_INTERVAL_ACTIVE_MS = 5000UL;
static const unsigned long POLL_INTERVAL_PAUSED_MS = 15000UL;
static const unsigned long POLL_INTERVAL_AUTH_ERR_MS = 30000UL;
static const unsigned long HEARTBEAT_INTERVAL_MS = 30000UL;
static const unsigned long ENROLL_RETRY_INTERVAL_MS = 15000UL;
static const unsigned long HTTP_TIMEOUT_MS = 10000UL;

// NVS namespace
static const char* NVS_NAMESPACE = "iot-light";

// NTP: epoch minimo (2025-01-01T00:00:00Z) para validar se o relogio ja sincronizou
static const time_t MIN_VALID_EPOCH = 1735689600;

// ============================================================================
// Estado Global
// ============================================================================

Preferences prefs;

String cfgWifiSsid;
String cfgWifiPass;
String cfgApiBaseUrl;
String cfgEnrollToken;
String cfgDeviceSecret;
bool cfgEnrolled = false;

bool relayIsOn = false;
bool wifiStarted = false;
bool ntpConfigured = false;
bool authBlocked = false;
bool deviceInactive = false;
bool enrollTerminalError = false;

unsigned long lastWifiAttemptMs = 0;
unsigned long lastEnrollAttemptMs = 0;
unsigned long lastPollMs = 0;
unsigned long lastHeartbeatMs = 0;
unsigned long resetBtnPressedAtMs = 0;

String serialBuffer;

// ============================================================================
// Utilitarios de Hardware, Tempo e Criptografia
// ============================================================================

void applyRelayState(bool turnOn) {
  relayIsOn = turnOn;
  digitalWrite(RELAY_PIN, turnOn ? RELAY_ON_LEVEL : RELAY_OFF_LEVEL);
  Serial.printf("[RELAY] Estado aplicado: %s\n", turnOn ? "ON" : "OFF");
}

String generateRandomHexSecret(size_t byteCount) {
  uint8_t buffer[64];
  if (byteCount > sizeof(buffer)) {
    byteCount = sizeof(buffer);
  }
  esp_fill_random(buffer, byteCount);

  static const char hexDigits[] = "0123456789abcdef";
  String out;
  out.reserve(byteCount * 2);
  for (size_t i = 0; i < byteCount; i++) {
    out += hexDigits[(buffer[i] >> 4) & 0x0F];
    out += hexDigits[buffer[i] & 0x0F];
  }
  return out;
}

String generateUuidV4() {
  uint8_t bytes[16];
  esp_fill_random(bytes, sizeof(bytes));
  bytes[6] = (bytes[6] & 0x0F) | 0x40;
  bytes[8] = (bytes[8] & 0x3F) | 0x80;

  char uuid[37];
  snprintf(
    uuid,
    sizeof(uuid),
    "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
    bytes[0], bytes[1], bytes[2], bytes[3],
    bytes[4], bytes[5],
    bytes[6], bytes[7],
    bytes[8], bytes[9],
    bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
  );
  return String(uuid);
}

bool getIsoUtcNow(char* out, size_t outSize) {
  time_t now = time(nullptr);
  if (now < MIN_VALID_EPOCH) {
    return false;
  }

  struct tm utcTm;
  gmtime_r(&now, &utcTm);
  strftime(out, outSize, "%Y-%m-%dT%H:%M:%SZ", &utcTm);
  return true;
}

String normalizeBaseUrl(String raw) {
  raw.trim();
  while (raw.endsWith("/")) {
    raw.remove(raw.length() - 1);
  }
  return raw;
}

// ============================================================================
// Persistencia NVS
// ============================================================================

void loadConfigFromNvs() {
  prefs.begin(NVS_NAMESPACE, true);
  cfgWifiSsid = prefs.getString("wifi_ssid", "");
  cfgWifiPass = prefs.getString("wifi_pass", "");
  cfgApiBaseUrl = prefs.getString("api_url", "");
  cfgEnrollToken = prefs.getString("enroll_tok", "");
  cfgDeviceSecret = prefs.getString("dev_secret", "");
  cfgEnrolled = prefs.getBool("enrolled", false);
  prefs.end();
}

void saveStringToNvs(const char* key, const String& value) {
  prefs.begin(NVS_NAMESPACE, false);
  prefs.putString(key, value);
  prefs.end();
}

void removeKeyFromNvs(const char* key) {
  prefs.begin(NVS_NAMESPACE, false);
  prefs.remove(key);
  prefs.end();
}

void saveBoolToNvs(const char* key, bool value) {
  prefs.begin(NVS_NAMESPACE, false);
  prefs.putBool(key, value);
  prefs.end();
}

void performFactoryReset() {
  Serial.println("[NVS] Executando FACTORY_RESET (apagando configuracoes e segredo)...");
  applyRelayState(false);
  prefs.begin(NVS_NAMESPACE, false);
  prefs.clear();
  prefs.end();
  delay(200);
  ESP.restart();
}

// ============================================================================
// Cliente HTTP / HTTPS (compartilhado para evitar duplicacao)
// ============================================================================

bool executeHttpPost(
  NetworkClient& networkClient,
  const String& fullUrl,
  const String& path,
  const String& requestBody,
  bool useDeviceAuth,
  int& outStatusCode,
  String& outResponseBody
) {
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(false);

  if (!http.begin(networkClient, fullUrl)) {
    Serial.println("[HTTP] Falha ao inicializar conexao HTTP.");
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  if (useDeviceAuth) {
    http.addHeader("Authorization", "Bearer " + cfgDeviceSecret);
  }

  outStatusCode = http.POST(requestBody);
  if (outStatusCode > 0) {
    outResponseBody = http.getString();
  } else {
    Serial.printf("[HTTP] Erro na requisicao %s: %s\n", path.c_str(), http.errorToString(outStatusCode).c_str());
  }

  http.end();
  return outStatusCode > 0;
}

bool postJson(
  const String& path,
  const String& requestBody,
  bool useDeviceAuth,
  int& outStatusCode,
  String& outResponseBody
) {
  outStatusCode = -1;
  outResponseBody = "";

  if (cfgApiBaseUrl.isEmpty()) {
    Serial.println("[HTTP] URL da API nao configurada. Use: SET URL <http://... ou https://...>");
    return false;
  }

  String fullUrl = cfgApiBaseUrl + path;

  if (fullUrl.startsWith("https://")) {
    WiFiClientSecure secureClient;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 4
    secureClient.useBuiltinCACertBundle();
#else
    secureClient.setCACertBundle(esp_crt_bundle_attach);
#endif
    return executeHttpPost(secureClient, fullUrl, path, requestBody, useDeviceAuth, outStatusCode, outResponseBody);
  }

  if (fullUrl.startsWith("http://")) {
    WiFiClient plainClient;
    return executeHttpPost(plainClient, fullUrl, path, requestBody, useDeviceAuth, outStatusCode, outResponseBody);
  }

  Serial.println("[HTTP] URL invalida: deve iniciar com http:// ou https://");
  return false;
}

void logApiErrorCode(const char* prefix, int statusCode, const String& responseBody) {
  JsonDocument errDoc;
  if (!deserializeJson(errDoc, responseBody)) {
    const char* code = errDoc["error"]["code"] | "UNKNOWN";
    const char* msg = errDoc["error"]["message"] | "";
    Serial.printf("[%s] HTTP %d (%s): %s\n", prefix, statusCode, code, msg);
    return;
  }
  Serial.printf("[%s] HTTP %d\n", prefix, statusCode);
}

// ============================================================================
// Fluxo IoT Platform API
// ============================================================================

void ensureDeviceSecretExists() {
  if (cfgDeviceSecret.length() >= 32) {
    return;
  }
  // Persiste o segredo antes de chamar /enroll para manter idempotencia em queda de rede.
  cfgDeviceSecret = generateRandomHexSecret(32);  // 64 chars hex (>= 32 exigidos)
  saveStringToNvs("dev_secret", cfgDeviceSecret);
  Serial.println("[AUTH] Novo deviceSecret criptografico gerado e salvo na NVS.");
}

void performEnrollment() {
  if (cfgEnrolled || cfgEnrollToken.isEmpty() || enrollTerminalError) {
    return;
  }

  ensureDeviceSecretExists();

  JsonDocument reqDoc;
  reqDoc["enrollmentToken"] = cfgEnrollToken;
  reqDoc["deviceSecret"] = cfgDeviceSecret;

  String reqBody;
  serializeJson(reqDoc, reqBody);

  int statusCode = -1;
  String resBody;
  if (!postJson("/v1/device/enroll", reqBody, false, statusCode, resBody)) {
    return;
  }

  if (statusCode == 200 || statusCode == 201) {
    cfgEnrolled = true;
    cfgEnrollToken = "";
    authBlocked = false;
    deviceInactive = false;
    saveBoolToNvs("enrolled", true);
    removeKeyFromNvs("enroll_tok");

    JsonDocument resDoc;
    if (!deserializeJson(resDoc, resBody)) {
      const char* credId = resDoc["credential"]["id"] | "n/a";
      Serial.printf("[ENROLL] Concluido com sucesso (HTTP %d, credentialId=%s).\n", statusCode, credId);
    } else {
      Serial.printf("[ENROLL] Concluido com sucesso (HTTP %d).\n", statusCode);
    }
    Serial.println("[ENROLL] Lembre-se de clicar em ATIVAR no SGM se o dispositivo ainda estiver em PROVISIONING.");
    return;
  }

  logApiErrorCode("ENROLL", statusCode, resBody);

  // Erros definitivos do token nao devem ficar tentando em loop infinito.
  if (statusCode == 400 || statusCode == 401 || statusCode == 404 || statusCode == 409 || statusCode == 410) {
    enrollTerminalError = true;
    Serial.println("[ENROLL] Token invalido/expirado/em conflito. Emita um novo no SGM e use: SET TOKEN <token>");
  }
}

bool sendDeviceEvent(const char* eventType, JsonDocument& payloadDoc) {
  char occurredAt[25];
  if (!getIsoUtcNow(occurredAt, sizeof(occurredAt))) {
    Serial.println("[EVENT] Relogio NTP ainda nao sincronizado; evento adiado.");
    return false;
  }

  JsonDocument reqDoc;
  reqDoc["eventId"] = generateUuidV4();
  reqDoc["eventType"] = eventType;
  reqDoc["occurredAt"] = occurredAt;
  reqDoc["payload"] = payloadDoc.as<JsonVariantConst>();

  String reqBody;
  serializeJson(reqDoc, reqBody);

  int statusCode = -1;
  String resBody;
  if (!postJson("/v1/device/me/events", reqBody, true, statusCode, resBody)) {
    return false;
  }

  if (statusCode == 200 || statusCode == 201) {
    return true;
  }

  logApiErrorCode("EVENT", statusCode, resBody);
  if (statusCode == 401) {
    authBlocked = true;
  } else if (statusCode == 403) {
    deviceInactive = true;
  }
  return false;
}

void sendHeartbeat() {
  JsonDocument payload;
  payload["firmwareVersion"] = FIRMWARE_VERSION;
  if (sendDeviceEvent("HEARTBEAT", payload)) {
    Serial.println("[HEARTBEAT] Enviado.");
  }
}

void sendStateReported(const char* state, const char* commandId) {
  JsonDocument payload;
  payload["state"] = state;
  if (commandId && strlen(commandId) > 0) {
    payload["commandId"] = commandId;
  }
  if (sendDeviceEvent("STATE_REPORTED", payload)) {
    Serial.printf("[EVENT] STATE_REPORTED (%s) enviado.\n", state);
  }
}

bool acknowledgeCommand(const char* commandId) {
  String path = String("/v1/device/me/commands/") + commandId + "/ack";
  int statusCode = -1;
  String resBody;

  if (!postJson(path, "{}", true, statusCode, resBody)) {
    return false;
  }

  if (statusCode != 200) {
    logApiErrorCode("ACK", statusCode, resBody);
    return false;
  }

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resBody)) {
    return false;
  }

  // Garante que comandos expirados sob demanda durante /ack nao sejam executados no rele.
  const char* status = resDoc["command"]["status"] | "";
  if (strcmp(status, "ACKNOWLEDGED") != 0) {
    Serial.printf("[ACK] Comando %s nao esta ACKNOWLEDGED (status=%s); ignorando execucao.\n", commandId, status);
    return false;
  }

  return true;
}

bool completeCommand(const char* commandId, bool succeeded, const char* actualState, const char* errorCode) {
  String path = String("/v1/device/me/commands/") + commandId + "/result";

  JsonDocument reqDoc;
  reqDoc["status"] = succeeded ? "SUCCEEDED" : "FAILED";
  if (succeeded && actualState != nullptr) {
    reqDoc["result"]["actualState"] = actualState;
  }
  if (!succeeded && errorCode != nullptr) {
    reqDoc["errorCode"] = errorCode;
  }

  String reqBody;
  serializeJson(reqDoc, reqBody);

  int statusCode = -1;
  String resBody;
  if (!postJson(path, reqBody, true, statusCode, resBody)) {
    return false;
  }

  if (statusCode == 200) {
    return true;
  }

  logApiErrorCode("RESULT", statusCode, resBody);
  return false;
}

void executeCommandItem(JsonObject cmd) {
  const char* cmdId = cmd["id"] | "";
  const char* cmdType = cmd["commandType"] | "";
  const char* targetState = cmd["payload"]["state"] | "";

  if (strlen(cmdId) == 0) {
    return;
  }

  Serial.printf("[CMD] Recebido %s (%s -> %s)\n", cmdId, cmdType, targetState);

  if (!acknowledgeCommand(cmdId)) {
    return;
  }

  if (strcmp(cmdType, "LIGHTING_SET") != 0 ||
      (strcmp(targetState, "ON") != 0 && strcmp(targetState, "OFF") != 0)) {
    completeCommand(cmdId, false, nullptr, "UNSUPPORTED_COMMAND");
    return;
  }

  bool turnOn = (strcmp(targetState, "ON") == 0);
  applyRelayState(turnOn);

  const char* actualState = relayIsOn ? "ON" : "OFF";
  if (completeCommand(cmdId, true, actualState, nullptr)) {
    Serial.printf("[CMD] Comando %s concluido (%s).\n", cmdId, actualState);
    sendStateReported(actualState, cmdId);
  }
}

void pollAndExecuteCommands() {
  int statusCode = -1;
  String resBody;
  if (!postJson("/v1/device/me/commands/poll", "{\"limit\":5}", true, statusCode, resBody)) {
    return;
  }

  if (statusCode == 200) {
    authBlocked = false;
    deviceInactive = false;

    JsonDocument resDoc;
    DeserializationError err = deserializeJson(resDoc, resBody);
    if (err) {
      Serial.printf("[POLL] Falha ao ler JSON: %s\n", err.c_str());
      return;
    }

    JsonArray commands = resDoc["commands"].as<JsonArray>();
    for (JsonObject cmd : commands) {
      executeCommandItem(cmd);
    }
    return;
  }

  logApiErrorCode("POLL", statusCode, resBody);
  if (statusCode == 401) {
    authBlocked = true;
    Serial.println("[AUTH] Credencial rejeitada/revogada. Use REENROLL <novoToken> para reconfigurar.");
  } else if (statusCode == 403) {
    deviceInactive = true;
    Serial.println("[STATUS] Dispositivo nao esta ACTIVE no SGM (PROVISIONING ou DISABLED).");
  }
}

// ============================================================================
// Rede Wi-Fi e NTP
// ============================================================================

void maintainWifiAndNtp() {
  if (cfgWifiSsid.isEmpty()) {
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    unsigned long nowMs = millis();
    if (!wifiStarted || (nowMs - lastWifiAttemptMs) >= WIFI_RETRY_INTERVAL_MS) {
      wifiStarted = true;
      lastWifiAttemptMs = nowMs;
      Serial.printf("[WIFI] Conectando em '%s'...\n", cfgWifiSsid.c_str());
      WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPass.c_str());
    }
    return;
  }

  if (!ntpConfigured) {
    configTime(0, 0, "pool.ntp.org", "a.st1.ntp.br", "time.nist.gov");
    ntpConfigured = true;
    Serial.println("[NTP] Sincronizacao UTC iniciada.");
  }
}

// ============================================================================
// CLI Serial USB (sem expor segredos no console)
// ============================================================================

void printHelp() {
  Serial.println("\n=== Comandos Serial (fim de linha: NL) ===");
  Serial.println("  HELP                         - Lista os comandos");
  Serial.println("  STATUS                       - Mostra estado (sem segredos)");
  Serial.println("  SET WIFI <ssid>|<senha>      - Configura rede Wi-Fi");
  Serial.println("  SET URL <url_base_api>       - Configura URL (ex.: https://api.seudominio.com)");
  Serial.println("  SET TOKEN <enrollmentToken>  - Grava token de enrollment e inicia registro");
  Serial.println("  REENROLL <enrollmentToken>   - Gera novo deviceSecret e refaz enrollment");
  Serial.println("  RELAY ON | RELAY OFF         - Teste manual de bancada no rele");
  Serial.println("  POLL                         - Forca verificacao imediata de comandos");
  Serial.println("  FACTORY_RESET                - Apaga toda a NVS e reinicia\n");
}

void printStatus() {
  char utcNow[25];
  bool ntpOk = getIsoUtcNow(utcNow, sizeof(utcNow));

  Serial.println("\n=== STATUS ===");
  Serial.printf("  Firmware:        %s\n", FIRMWARE_VERSION);
  Serial.printf("  GPIO Rele:       %d (%s)\n", RELAY_PIN, RELAY_ACTIVE_LOW ? "Active LOW" : "Active HIGH");
  Serial.printf("  Rele Atual:      %s\n", relayIsOn ? "ON" : "OFF");
  Serial.printf("  Wi-Fi SSID:      %s\n", cfgWifiSsid.isEmpty() ? "(nao configurado)" : cfgWifiSsid.c_str());
  Serial.printf("  Wi-Fi Conectado: %s", WiFi.status() == WL_CONNECTED ? "SIM" : "NAO");
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf(" (%s)", WiFi.localIP().toString().c_str());
  }
  Serial.println();
  Serial.printf("  NTP UTC:         %s\n", ntpOk ? utcNow : "(aguardando sincronizacao)");
  Serial.printf("  API Base URL:    %s\n", cfgApiBaseUrl.isEmpty() ? "(nao configurada)" : cfgApiBaseUrl.c_str());
  Serial.printf("  Device Secret:   %s\n", cfgDeviceSecret.length() >= 32 ? "(presente na NVS)" : "(ausente)");
  Serial.printf("  Enroll Token:    %s\n", cfgEnrollToken.isEmpty() ? "(vazio)" : "(pendente)");
  Serial.printf("  Enrolled:        %s\n", cfgEnrolled ? "SIM" : "NAO");
  Serial.printf("  Auth Bloqueada:  %s\n", authBlocked ? "SIM (401)" : "NAO");
  Serial.printf("  Inativo no SGM:  %s\n\n", deviceInactive ? "SIM (403)" : "NAO");
}

void handleSerialLine(String line) {
  line.trim();
  if (line.isEmpty()) {
    return;
  }

  if (line.equalsIgnoreCase("HELP")) {
    printHelp();
    return;
  }

  if (line.equalsIgnoreCase("STATUS")) {
    printStatus();
    return;
  }

  if (line.equalsIgnoreCase("FACTORY_RESET")) {
    performFactoryReset();
    return;
  }

  if (line.equalsIgnoreCase("RELAY ON")) {
    applyRelayState(true);
    return;
  }

  if (line.equalsIgnoreCase("RELAY OFF")) {
    applyRelayState(false);
    return;
  }

  if (line.equalsIgnoreCase("POLL")) {
    lastPollMs = 0;
    Serial.println("[CMD] Poll imediato agendado.");
    return;
  }

  if (line.startsWith("SET WIFI ")) {
    String args = line.substring(9);
    int sep = args.indexOf('|');
    if (sep <= 0) {
      Serial.println("[ERRO] Formato: SET WIFI <ssid>|<senha>");
      return;
    }
    cfgWifiSsid = args.substring(0, sep);
    cfgWifiPass = args.substring(sep + 1);
    cfgWifiSsid.trim();
    saveStringToNvs("wifi_ssid", cfgWifiSsid);
    saveStringToNvs("wifi_pass", cfgWifiPass);
    // Evita WiFi.disconnect(true), pois STA.end() derruba a interface enquanto ppTask ainda drena filas TX.
    WiFi.disconnect(false);
    delay(150);
    wifiStarted = false;
    lastWifiAttemptMs = millis();
    Serial.printf("[NVS] Wi-Fi salvo (%s). Reconectando...\n", cfgWifiSsid.c_str());
    return;
  }

  if (line.startsWith("SET URL ")) {
    String url = normalizeBaseUrl(line.substring(8));
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      Serial.println("[ERRO] URL deve iniciar com http:// ou https://");
      return;
    }
    cfgApiBaseUrl = url;
    saveStringToNvs("api_url", cfgApiBaseUrl);
    Serial.printf("[NVS] API Base URL salva: %s\n", cfgApiBaseUrl.c_str());
    return;
  }

  if (line.startsWith("SET TOKEN ")) {
    String token = line.substring(10);
    token.trim();
    if (token.length() < 32) {
      Serial.println("[ERRO] Token invalido (esperado >= 32 caracteres).");
      return;
    }
    cfgEnrollToken = token;
    cfgEnrolled = false;
    enrollTerminalError = false;
    authBlocked = false;
    saveStringToNvs("enroll_tok", cfgEnrollToken);
    saveBoolToNvs("enrolled", false);
    lastEnrollAttemptMs = 0;
    Serial.println("[NVS] Token de enrollment salvo. Iniciando registro...");
    return;
  }

  if (line.startsWith("REENROLL ")) {
    String token = line.substring(9);
    token.trim();
    if (token.length() < 32) {
      Serial.println("[ERRO] Token invalido (esperado >= 32 caracteres).");
      return;
    }
    cfgDeviceSecret = generateRandomHexSecret(32);
    cfgEnrollToken = token;
    cfgEnrolled = false;
    enrollTerminalError = false;
    authBlocked = false;
    deviceInactive = false;
    saveStringToNvs("dev_secret", cfgDeviceSecret);
    saveStringToNvs("enroll_tok", cfgEnrollToken);
    saveBoolToNvs("enrolled", false);
    lastEnrollAttemptMs = 0;
    Serial.println("[NVS] Novo deviceSecret + token salvos. Iniciando re-enrollment...");
    return;
  }

  Serial.println("[ERRO] Comando desconhecido. Digite HELP para ver a lista.");
}

void processSerialInput() {
  while (Serial.available() > 0) {
    char ch = static_cast<char>(Serial.read());
    if (ch == '\r') {
      continue;
    }
    if (ch == '\n') {
      String line = serialBuffer;
      serialBuffer = "";
      handleSerialLine(line);
    } else if (serialBuffer.length() < 768) {
      serialBuffer += ch;
    }
  }
}

void checkFactoryResetButton() {
  if (FACTORY_RESET_PIN < 0) {
    return;
  }

  if (digitalRead(FACTORY_RESET_PIN) == LOW) {
    if (resetBtnPressedAtMs == 0) {
      resetBtnPressedAtMs = millis();
    } else if ((millis() - resetBtnPressedAtMs) >= FACTORY_RESET_HOLD_MS) {
      performFactoryReset();
    }
  } else {
    resetBtnPressedAtMs = 0;
  }
}

// ============================================================================
// Setup e Loop
// ============================================================================

void setup() {
  // Inicializa o nivel seguro OFF antes de configurar OUTPUT para evitar clique no boot.
  digitalWrite(RELAY_PIN, RELAY_OFF_LEVEL);
  digitalWrite(RELAY_AUX_PIN, RELAY_OFF_LEVEL);
  pinMode(RELAY_PIN, OUTPUT);
  pinMode(RELAY_AUX_PIN, OUTPUT);

  if (FACTORY_RESET_PIN >= 0) {
    pinMode(FACTORY_RESET_PIN, INPUT_PULLUP);
  }

  Serial.begin(115200);
  delay(500);
  Serial.println("\n=== IoT Platform — Controlador ESP32 Iluminacao ===");

  // Inicializa STA uma unica vez e desativa modem sleep para estabilizar ppTask/Wi-Fi.
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);

  loadConfigFromNvs();
  printStatus();
  printHelp();
}

void loop() {
  processSerialInput();
  checkFactoryResetButton();
  maintainWifiAndNtp();

  if (WiFi.status() != WL_CONNECTED || cfgApiBaseUrl.isEmpty()) {
    return;
  }

  unsigned long nowMs = millis();

  if (!cfgEnrolled) {
    if (!cfgEnrollToken.isEmpty() && !enrollTerminalError &&
        (lastEnrollAttemptMs == 0 || (nowMs - lastEnrollAttemptMs) >= ENROLL_RETRY_INTERVAL_MS)) {
      lastEnrollAttemptMs = nowMs;
      performEnrollment();
    }
    return;
  }

  unsigned long pollInterval = POLL_INTERVAL_ACTIVE_MS;
  if (authBlocked) {
    pollInterval = POLL_INTERVAL_AUTH_ERR_MS;
  } else if (deviceInactive) {
    pollInterval = POLL_INTERVAL_PAUSED_MS;
  }

  if (lastPollMs == 0 || (nowMs - lastPollMs) >= pollInterval) {
    lastPollMs = nowMs;
    pollAndExecuteCommands();
  }

  if (!authBlocked && !deviceInactive &&
      (lastHeartbeatMs == 0 || (nowMs - lastHeartbeatMs) >= HEARTBEAT_INTERVAL_MS)) {
    lastHeartbeatMs = nowMs;
    sendHeartbeat();
  }
}
