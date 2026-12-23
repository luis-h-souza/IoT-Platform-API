# Guia de Testes da API (Postman / Insomnia)

Este guia mostra como configurar e testar todos os endpoints HTTP da **IoT Platform API** passo a passo usando **Postman**, **Insomnia** ou cliente HTTP equivalente.

---

## 1. Pré-requisitos

1. **Subir a API localmente** (conectada ao Neon `development` configurado no `.env`):

```bash
npm run dev
# Servidor padrão: http://localhost:3000
```

2. **Garantir que o cliente SGM possui os scopes atualizados** (incluindo `sectors:create`):

```bash
npm run bootstrap:sgm -- --client-id sgm-dev --name "SGM Development" --store-id "<STORE_UUID>"
```

> Nunca versione nem compartilhe `clientSecret` ou `deviceSecret` reais em coleções exportadas. Use sempre variáveis de ambiente do Postman/Insomnia.

---

## 2. Variáveis de Ambiente no Postman / Insomnia

Crie um Environment (ex.: `IoT API - Dev`) com as variáveis abaixo:

| Variável | Exemplo / Origem |
|---|---|
| `baseUrl` | `http://localhost:3000` (local) ou `https://sua-api.vercel.app` |
| `clientId` | `sgm-dev` |
| `clientSecret` | Segredo exibido pelo `bootstrap:sgm` |
| `auditUserId` | `admin@manutencao.com` (metadado opcional) |
| `storeId` | Preenchido no passo 2 (`GET /v1/sgm/stores`) |
| `sectorId` | Preenchido no passo 3 (`POST /v1/sgm/stores/:storeId/sectors`) |
| `deviceId` | Preenchido no passo 4 (`POST /v1/sgm/stores/:storeId/devices`) |
| `enrollmentToken` | Preenchido no passo 5 (`POST /v1/sgm/devices/:deviceId/enrollments`) |
| `deviceSecret` | String aleatória com **>= 32 caracteres** (gerada pelo ESP32 / teste) |
| `credentialId` | Preenchido no passo 6 (`POST /v1/device/enroll`) |
| `commandId` | Preenchido no passo 8 (`POST /v1/sgm/devices/:deviceId/commands`) |

### Gerar um `deviceSecret` válido para teste

Em produção, o próprio ESP32 gera 32 bytes com TRNG. Para testes no Postman/Insomnia, gere uma string aleatória com Node.js:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Copie o valor gerado para a variável `deviceSecret`.

---

## 3. Como Autenticar

### Rotas do SGM (`/v1/sgm/...`)

Escolha **uma** das duas formas:

- **Headers customizados:**
  - `X-Client-Id: {{clientId}}`
  - `X-Client-Secret: {{clientSecret}}`
- **Basic Auth:**
  - Aba **Auth -> Basic Auth** com Username `{{clientId}}` e Password `{{clientSecret}}` (envia `Authorization: Basic ...`).

Headers opcionais recomendados nas chamadas SGM:
- `X-Audit-User-Id: {{auditUserId}}` (registra quem solicitou a ação no SGM)
- `X-Request-ID: req-teste-001` (rastreabilidade ponta a ponta)

### Rotas do ESP32 (`/v1/device/me/...`)

- **Bearer Token:**
  - `Authorization: Bearer {{deviceSecret}}`

*(Exceção: `POST /v1/device/enroll` não usa `Authorization`, pois consome o `enrollmentToken` enviado no body.)*

---

## 4. Roteiro Completo de Teste (Ponta a Ponta)

Execute na ordem abaixo para validar o ciclo completo **SGM ↔ API ↔ ESP32**:

### Passo 1 — Health Check (público)

- **Método / URL:** `GET {{baseUrl}}/health`
- **Resposta esperada (`200 OK`):**

```json
{
  "status": "ok",
  "service": "iot-platform-api",
  "timestamp": "2026-12-23T21:30:00.000Z",
  "uptime": 12.34
}
```

---

### Passo 2 — Listar Lojas Autorizadas (SGM)

- **Método / URL:** `GET {{baseUrl}}/v1/sgm/stores`
- **Auth:** SGM (`X-Client-Id` + `X-Client-Secret` ou Basic)
- **Resposta esperada (`200 OK`):** lista apenas as lojas com grant ativo para o `clientId`.
- Copie o `id` da loja (ex.: `Limeira 246`) para `{{storeId}}`.

**Consultar detalhe da loja:**
- `GET {{baseUrl}}/v1/sgm/stores/{{storeId}}` → `200 OK`

---

### Passo 3 — Criar Setor na Loja (SGM)

- **Método / URL:** `POST {{baseUrl}}/v1/sgm/stores/{{storeId}}/sectors`
- **Headers:** SGM Auth + `Content-Type: application/json`
- **Body:**

```json
{
  "name": "Salão de Vendas",
  "description": "Circuito principal de iluminação",
  "externalId": "salao-principal"
}
```

- **Resposta esperada (`201 Created`):** retorna `{ "sector": { "id": "...", ... } }`.
- Copie `sector.id` para `{{sectorId}}`.

*(Para criar um **subsetor**, basta enviar `"parentId": "{{sectorId}}"` no body.)*

**Listar setores da loja:**
- `GET {{baseUrl}}/v1/sgm/stores/{{storeId}}/sectors` → `200 OK`

---

### Passo 4 — Cadastrar Dispositivo ESP32 no Setor (SGM)

- **Método / URL:** `POST {{baseUrl}}/v1/sgm/stores/{{storeId}}/devices`
- **Headers:** SGM Auth + `Content-Type: application/json`
- **Body:**

```json
{
  "deviceUid": "esp32-limeira-001",
  "name": "Relé Iluminação Salão",
  "function": "LIGHTING",
  "firmwareVersion": "1.0.0",
  "sectorId": "{{sectorId}}"
}
```

- **Resposta esperada (`201 Created`):** retorna `{ "device": { "id": "...", "status": "PROVISIONING", ... } }`.
- Copie `device.id` para `{{deviceId}}`.

**Consultar dispositivos:**
- `GET {{baseUrl}}/v1/sgm/stores/{{storeId}}/sectors/{{sectorId}}/devices` → `200 OK`
- `GET {{baseUrl}}/v1/sgm/devices/{{deviceId}}` → `200 OK`

---

### Passo 5 — Emitir Token de Enrollment (SGM)

- **Método / URL:** `POST {{baseUrl}}/v1/sgm/devices/{{deviceId}}/enrollments`
- **Auth:** SGM
- **Body:** vazio
- **Resposta esperada (`201 Created`):**

```json
{
  "enrollment": {
    "enrollmentId": "...",
    "deviceId": "...",
    "expiresAt": "2026-12-24T21:30:00.000Z",
    "enrollmentToken": "..."
  }
}
```

- Copie `enrollment.enrollmentToken` para `{{enrollmentToken}}` (exibido uma única vez).

---

### Passo 6 — Consumir Enrollment (simulando o ESP32)

- **Método / URL:** `POST {{baseUrl}}/v1/device/enroll`
- **Auth:** **Nenhuma** (rate limit por IP)
- **Headers:** `Content-Type: application/json`
- **Body:**

```json
{
  "enrollmentToken": "{{enrollmentToken}}",
  "deviceSecret": "{{deviceSecret}}"
}
```

- **Resposta esperada (`201 Created` na primeira vez):**

```json
{
  "enrollmentId": "...",
  "deviceId": "...",
  "credentialId": "...",
  "idempotent": false
}
```

- Copie `credentialId` para `{{credentialId}}`.
- **Teste de idempotência:** envie exatamente o mesmo request novamente → deve retornar **`200 OK`** com `"idempotent": true` e o mesmo `credentialId`.
- **Teste de conflito:** envie o mesmo `enrollmentToken` com um `deviceSecret` diferente → deve retornar **`409 Conflict`** (`DEVICE_ENROLLMENT_CONFLICT`).

---

### Passo 7 — Verificar Bloqueio em `PROVISIONING` e Ativar Dispositivo

1. **Antes de ativar (como ESP32):**
   - `POST {{baseUrl}}/v1/device/me/commands/poll` com `Authorization: Bearer {{deviceSecret}}`
   - **Esperado:** **`403 Forbidden`** (`DEVICE_NOT_ACTIVE`), porque o dispositivo ainda está em `PROVISIONING`.

2. **Ativar dispositivo (como SGM):**
   - **Método / URL:** `POST {{baseUrl}}/v1/sgm/devices/{{deviceId}}/activate`
   - **Auth:** SGM
   - **Body (opcional):**

```json
{
  "reasonCode": "BENCH_INSTALLATION_VERIFIED"
}
```

   - **Esperado:** **`200 OK`** com `device.status = "ACTIVE"`.

---

### Passo 8 — Enfileirar Comando Remoto (SGM)

- **Método / URL:** `POST {{baseUrl}}/v1/sgm/devices/{{deviceId}}/commands`
- **Headers:** SGM Auth + `X-Audit-User-Id: {{auditUserId}}` + `Content-Type: application/json`
- **Body** (`expiresAt` deve estar no futuro em formato ISO-8601 com offset):

```json
{
  "commandType": "LIGHTING_SET",
  "payload": {
    "state": "ON"
  },
  "idempotencyKey": "sgm-cmd-0001",
  "expiresAt": "2026-12-31T23:59:59Z"
}
```

- **Resposta esperada (`201 Created`):** `command.status = "QUEUED"`.
- Copie `command.id` para `{{commandId}}`.
- **Teste de idempotência:** reenviar exatamente o mesmo body retorna o mesmo `command.id`; alterar `payload.state` para `"OFF"` com a mesma `idempotencyKey` retorna **`409 Conflict`** (`DEVICE_COMMAND_IDEMPOTENCY_CONFLICT`).

---

### Passo 9 — Polling de Comandos (ESP32)

- **Método / URL:** `POST {{baseUrl}}/v1/device/me/commands/poll`
- **Headers:** `Authorization: Bearer {{deviceSecret}}` + `Content-Type: application/json`
- **Body (opcional):**

```json
{
  "limit": 10
}
```

- **Resposta esperada (`200 OK`):** retorna `{ "commands": [ ... ] }` com o comando marcado como `DELIVERED` e `attempts: 1`.
- Se fizer novo poll imediatamente dentro de 30s, retorna `{ "commands": [] }`.

---

### Passo 10 — Confirmar Recebimento (ACK) e Reportar Resultado (ESP32)

Você pode confirmar o comando pelo endpoint direto de ACK/Result **ou** via ingestão de eventos:

#### Opção A — Endpoints diretos de comando

1. **ACK:**
   - `POST {{baseUrl}}/v1/device/me/commands/{{commandId}}/ack`
   - **Auth:** `Bearer {{deviceSecret}}`
   - **Esperado (`200 OK`):** `command.status = "ACKNOWLEDGED"`.

2. **Resultado (`SUCCEEDED` ou `FAILED`):**
   - `POST {{baseUrl}}/v1/device/me/commands/{{commandId}}/result`
   - **Auth:** `Bearer {{deviceSecret}}`
   - **Body (sucesso):**

```json
{
  "status": "SUCCEEDED",
  "result": {
    "actualState": "ON"
  }
}
```

   - **Body (falha — `errorCode` obrigatório):**

```json
{
  "status": "FAILED",
  "errorCode": "RELAY_TIMEOUT"
}
```

#### Opção B — Via Ingestão de Eventos (`POST /v1/device/me/events`)

Todos os eventos exigem `Authorization: Bearer {{deviceSecret}}` e `occurredAt` ISO-8601 com offset (tolerância máxima de 5 minutos no futuro).

1. **Heartbeat:**

```json
{
  "eventId": "evt-hb-0001",
  "eventType": "HEARTBEAT",
  "occurredAt": "2026-12-23T21:35:00Z",
  "payload": {
    "firmwareVersion": "1.0.0"
  }
}
```

2. **Confirmação de comando (`COMMAND_ACKNOWLEDGED`):**

```json
{
  "eventId": "evt-ack-0001",
  "eventType": "COMMAND_ACKNOWLEDGED",
  "occurredAt": "2026-12-23T21:35:05Z",
  "payload": {
    "commandId": "{{commandId}}"
  }
}
```

3. **Resultado de comando (`COMMAND_RESULT`):**

```json
{
  "eventId": "evt-res-0001",
  "eventType": "COMMAND_RESULT",
  "occurredAt": "2026-12-23T21:35:06Z",
  "payload": {
    "commandId": "{{commandId}}",
    "status": "SUCCEEDED",
    "actualState": "ON"
  }
}
```

4. **Estado reportado (`STATE_REPORTED`):**

```json
{
  "eventId": "evt-state-0001",
  "eventType": "STATE_REPORTED",
  "occurredAt": "2026-12-23T21:35:10Z",
  "payload": {
    "state": "ON",
    "commandId": "{{commandId}}"
  }
}
```

---

### Passo 11 — Consultar Comando e Eventos no SGM

- **Status do comando:**
  - `GET {{baseUrl}}/v1/sgm/devices/{{deviceId}}/commands/{{commandId}}` → `200 OK`
- **Histórico de eventos (ordenado por recebimento na API):**
  - `GET {{baseUrl}}/v1/sgm/devices/{{deviceId}}/events?limit=20` → `200 OK`

---

### Passo 12 — Desativar e Revogar Credencial (SGM)

1. **Desativar dispositivo (bloqueia ESP32 sem revogar credencial):**
   - `POST {{baseUrl}}/v1/sgm/devices/{{deviceId}}/disable`
   - Body opcional: `{ "reasonCode": "MAINTENANCE" }`
   - Chamar `POST /v1/device/me/events` agora retorna **`403 Forbidden`** (`DEVICE_NOT_ACTIVE`).
   - Se reativar com `POST /v1/sgm/devices/{{deviceId}}/activate`, a mesma `deviceSecret` volta a funcionar.

2. **Revogar credencial do dispositivo (irreversível):**
   - `POST {{baseUrl}}/v1/sgm/devices/{{deviceId}}/credentials/{{credentialId}}/revoke`
   - Body opcional: `{ "reasonCode": "HARDWARE_REPLACED" }`
   - Chamar `POST /v1/device/me/commands/poll` agora retorna **`401 Unauthorized`** (`DEVICE_AUTH_INVALID`), e o dispositivo retorna para `PROVISIONING` caso não possua outra credencial ativa.

---

## 5. Códigos de Erro Comuns

| HTTP | Código | Significado típico |
|---|---|---|
| `400` | `INVALID_JSON` / `VALIDATION_ERROR` | JSON malformado ou campo inválido no Zod |
| `401` | `SERVICE_AUTH_REQUIRED` / `SERVICE_AUTH_INVALID` | Credencial SGM ausente, incorreta, expirada ou revogada |
| `401` | `DEVICE_AUTH_REQUIRED` / `DEVICE_AUTH_INVALID` | Credencial ESP32 ausente, incorreta ou revogada |
| `403` | `SERVICE_SCOPE_DENIED` | Cliente SGM sem grant para a loja ou sem scope exigido |
| `403` | `DEVICE_NOT_ACTIVE` | Dispositivo em `PROVISIONING` ou `DISABLED` tentando operar |
| `404` | `*_NOT_FOUND` | Loja, setor, dispositivo ou comando inexistente (ou de outro escopo) |
| `409` | `*_CONFLICT` / `DEVICE_COMMAND_INVALID_TRANSITION` | Conflito de idempotência, enrollment ou ordem de transição |
| `410` | `DEVICE_ENROLLMENT_EXPIRED` | Token de enrollment expirado antes do primeiro consumo |
| `422` | `DEVICE_EVENT_TIMESTAMP_IN_FUTURE` / `DEVICE_COMMAND_EXPIRATION_INVALID` | Data fora da janela permitida |
| `429` | `RATE_LIMIT_EXCEEDED` | Limite de requisições excedido (ver header `Retry-After`) |
