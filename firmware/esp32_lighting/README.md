# Firmware ESP32 — Controle de Iluminação (`esp32_lighting`)

Sketch Arduino IDE para controlar um circuito único de iluminação utilizando ESP32 e módulo relé optoacoplado de 2 canais (como `2-Relay Module 2phs2109a`), integrado à **IoT Platform API**.

## Requisitos na Arduino IDE

1. **Pacote de placas:** `esp32` by Espressif Systems **>= 3.0.0** (compatível também com **4.0.0+** via `useBuiltinCACertBundle()`).
2. **Biblioteca:** `ArduinoJson` by Benoit Blanchon **>= 7.0.0** (instalar via *Library Manager*).
3. Abra `firmware/esp32_lighting/esp32_lighting.ino` na Arduino IDE.

---

## Ligação Elétrica (ESP32 + Módulo 2 Relés `2phs2109a`)

| Módulo Relé | ESP32 | Observação |
| :--- | :--- | :--- |
| `GND` (`DC-`) | `GND` | Referência comum |
| `VCC` (`DC+`) | `5V` / `VIN` | Alimentação do módulo (se alimentado via USB) |
| `IN1` | `GPIO 25` | Canal 1 — controla o circuito de iluminação |
| `IN2` | `GPIO 26` | Canal 2 — mantido em `OFF` no boot (reserva futura) |

### Atenção à lógica `Active LOW` e nível 3.3V do ESP32
- Módulos optoacoplados de 2 canais geralmente são **Active LOW** (`LOW` liga o relé, `HIGH` desliga). O firmware já inicia com `RELAY_ACTIVE_LOW = true` e escreve `RELAY_OFF_LEVEL` **antes** de `pinMode(..., OUTPUT)` para evitar acionamento momentâneo no boot.
- Caso o relé fique sempre ligado ou não desligue com `3.3V` do ESP32 quando `VCC` está em `5V`:
  1. Remova o jumper entre `VCC` e `JD-VCC` na placa do relé.
  2. Ligue o pino `VCC` (lógica) no **`3.3V`** do ESP32.
  3. Ligue o pino `JD-VCC` (bobinas) em **`5V`** externo/VIN, mantendo o `GND` em comum.
- **Carga AC da loja:** para circuitos com muitas luminárias LED ou reatores, utilize o relé da placa para acionar a **bobina de uma contatora** no quadro elétrico (não ligue a corrente total das luminárias direto nos contatos da plaquinha).

---

## Passo a passo de gravação e provisionamento na bancada

1. Compile e envie `esp32_lighting.ino` para o ESP32 pela Arduino IDE.
2. Abra o **Monitor Serial** em **`115200 baud`** com fim de linha **`Nova linha (NL)`**.
3. Configure Wi-Fi, URL da API e token de enrollment emitido no painel IoT do SGM:

```text
SET WIFI NomeDaRede|SenhaDoWifi
SET URL http://192.168.X.X:3002
SET TOKEN <COLE_O_ENROLLMENT_TOKEN_DO_SGM>
```

> **Importante:** em teste local na mesma rede, use o **IP da máquina** onde a `IoT-Platform-API` está rodando (ex.: `http://192.168.0.15:3002`), nunca `localhost` (pois para o ESP32 `localhost` seria ele mesmo). Em produção, use a URL **HTTPS** publicada (ex.: `https://sua-api.vercel.app`).

4. O ESP32 vai:
   - Gerar e salvar um `deviceSecret` aleatório de 64 caracteres na memória NVS antes de registrar;
   - Consumir `POST /v1/device/enroll` e remover o `enrollmentToken` da NVS;
   - Aguardar você clicar em **Ativar** no SGM (enquanto estiver em `PROVISIONING`, o log mostrará `HTTP 403 DEVICE_NOT_ACTIVE`);
   - Assim que ativo (`ACTIVE`), iniciar polling a cada `5s`, `HEARTBEAT` a cada `30s` e confirmação (`ack` → aciona relé → `result` → `STATE_REPORTED`).

---

## Comandos úteis no Monitor Serial

- `STATUS` — mostra Wi-Fi, IP, relógio UTC (NTP), URL, estado do relé e se há credencial salva (sem exibir senhas/segredos).
- `RELAY ON` / `RELAY OFF` — testa o acionamento do relé na bancada antes mesmo de ligar à rede.
- `REENROLL <novoToken>` — gera um novo `deviceSecret` e refaz o enrollment (útil após revogar credencial no SGM).
- `FACTORY_RESET` — apaga toda a configuração da NVS (`iot-light`) e reinicia o ESP32 (também disponível segurando o botão físico **`BOOT` / `GPIO 0`** por 5 segundos após o boot).
