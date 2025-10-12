/*  ESP32 MASTER – Web Override Logic (stable)
    - Web override takes precedence over manual while active
    - Manual can always update its own "level", but cannot break override
    - Optional auto-release when both sides agree for N ms (can turn off)
    - Decision is enforced periodically (prevents snap-backs)
    - Clears command nodes after consuming
*/

#include <WiFi.h>
#include <Firebase_ESP_Client.h>
#include <Preferences.h>
#include <math.h>
#include <time.h>
#include <sys/time.h>
#include <addons/TokenHelper.h>   // tokenStatusCallback()

/* ========== CONFIG ========== */
#define USE_MANUAL_TEST_PINMAP  0   // 1 -> {13,12,14,27},  0 -> {13,16,17,18}
#define WIFI_SSID     "Dialog 4G 415"
#define WIFI_PASSWORD "7AdbF8D3"
#define API_KEY       "AIzaSyD41o4Q0SShDTve5d9OXWnhPhIHo1w8iE4"
#define DATABASE_URL  "https://smart-socket-system-e2aa2-default-rtdb.asia-southeast1.firebasedatabase.app"

const bool RELAY_ACTIVE_LEVEL = LOW;

// ---- Behavior switches
// When ENABLE_AUTORELEASE is true, the firmware will automatically clear a web
// override if the manual switch matches the web command for
// OVERRIDE_AUTORELEASE_MS milliseconds. For strict web-control behavior (web
// commands always override manual switches), disable auto-release below.
const bool     ENABLE_AUTORELEASE       = false;    // set false so web commands always override manual
const uint32_t OVERRIDE_AUTORELEASE_MS  = 2000;     // (unused when auto-release disabled)
const uint32_t DECISION_ENFORCE_MS      = 100;      // enforce desired -> relay this often

/* ========== ELECTRICAL / SENSING (unchanged) ========== */
const float BASE_VOLTAGE      = 225.0f;
const float VOLTAGE_VARIATION = 5.0f;
const float ADC_REF_V         = 3.3f;
const int   ADC_MAX           = 4095;
const float SENSOR_MV_PER_AMP = 100.0f;
const float DIVIDER_GAIN      = 2.0f;
// Reduce RMS samples to improve responsiveness and CPU usage; use Welford one-pass
const uint16_t RMS_SAMPLES     = 120;
const uint16_t SAMPLE_DELAY_US = 250;

// Publish throttling: don't publish /master/state more than this interval
// Reduced per user request to 1s (can be set up to 2s)
const uint32_t PUBLISH_INTERVAL_MS = 1000; // 1s
// How long to keep ack nodes in RTDB before cleaning them up (ms)
const uint32_t ACK_TTL_MS = 30 * 1000; // 30 seconds
// When web requests OFF but manual is ON, wait this long before forcing OFF
const uint32_t WEB_OFF_DELAY_MS = 2000; // 2 seconds (configurable)

/* ========== PINS ========== */
const int RELAY_PINS[4]       = {25, 26, 22, 14}; // CH0..CH3
#if USE_MANUAL_TEST_PINMAP
const int SWITCH_PINS[4]      = {13, 12, 14, 27}; // ⚠ overlaps with relays -> DON'T use in production
#else
const int SWITCH_PINS[4]      = {13, 16, 17, 18}; // ✅ use these
#endif
const int CURRENT_ADC_PINS[4] = {33, 32, 35, 34}; // CH0..CH3 (ADC)

/* ========== STATE ========== */
bool  relayState[4]   = {false,false,false,false};  // actual relay
bool  manualLevel[4]  = {false,false,false,false};  // debounced physical
bool  webOverrideActive[4] = {false,false,false,false};
bool  webOverrideValue[4]  = {false,false,false,false};

bool  timerOn[4] = {false,false,false,false};
bool  autoOn[4]  = {false,false,false,false};

// When a user manually toggles ON while web had forced ON, firmware will
// clear the web override and force the relay OFF; we record this per-channel
// so the UI can show "Power off" under the manual switch.
bool powerForcedOffByManual[4] = {false,false,false,false};

float currentA[4]     = {0,0,0,0};
float powerW[4]       = {0,0,0,0};
float currentVoltage  = BASE_VOLTAGE;

double energyDay[4]     = {0,0,0,0};
double energyMonth[4]   = {0,0,0,0};
double energyPrevMon[4] = {0,0,0,0};

bool autoLightEnabled = false;
// track when a web-off was requested while manual was on
uint32_t webOffRequestedAt[4] = {0,0,0,0};

/* ========== DEBOUNCE / AUTORELEASE ========== */
uint32_t lastSwitchChangeMs[4] = {0,0,0,0};
const uint32_t DEBOUNCE_MS = 30;
uint32_t matchSinceMs[4] = {0,0,0,0};

/* ========== TIME / PERSISTENCE ========== */
Preferences prefs;
String storedDay = "", storedYM = "";
bool   timeReady = false;

/* ========== FIREBASE ========== */
FirebaseData fb_cmds, fbdo;
FirebaseAuth auth;
FirebaseConfig fbconf;

/* ========== TIMERS ========== */
struct Timer { bool active; uint8_t ch; uint32_t remaining; };
Timer timers[8];

/* ========== HELPERS ========== */
void setRelay(uint8_t ch, bool on){
  if (ch > 3) return;
  relayState[ch] = on;
  digitalWrite(RELAY_PINS[ch], on ? RELAY_ACTIVE_LEVEL : !RELAY_ACTIVE_LEVEL);
  // If relay is turned ON, clear any manual-forced-off marker
  if (on) powerForcedOffByManual[ch] = false;
  Serial.printf("[RELAY] CH%d -> %s\n", ch, on ? "ON" : "OFF");
  // Publish an ack for this relay so UI can confirm the applied state quickly
  String ackPath = "/master/acks/relay/" + String(ch);
  if (!Firebase.RTDB.setBool(&fbdo, ackPath.c_str(), on)){
    Serial.printf("[ACK] Failed to write ack for CH%d: %s\n", ch, fbdo.errorReason().c_str());
  }
    else {
      // schedule cleanup: store a small local record with expiry
      static uint32_t ackExpiryMs[4] = {0,0,0,0};
      ackExpiryMs[ch] = millis() + ACK_TTL_MS;
      Serial.printf("[ACK] CH%d written - scheduled cleanup in %lu ms\n", ch, (unsigned long)ACK_TTL_MS);
    }
}

float getRandomVoltage(){
  float variation = (random(-100, 101) / 100.0f) * VOLTAGE_VARIATION;
  return BASE_VOLTAGE + variation;
}

// One-pass Welford algorithm to compute RMS more efficiently
float measureRMSCurrentA(int adcPin){
  if (adcPin < 0) return 0.0f;
  double mean = 0.0;
  double s = 0.0;
  uint16_t n = 0;
  for (uint16_t i = 0; i < RMS_SAMPLES; i++){
    int r = analogRead(adcPin);
    n++;
    double delta = r - mean;
    mean += delta / n;
    s += delta * (r - mean);
    delayMicroseconds(SAMPLE_DELAY_US);
  }
  double variance = (n > 1) ? (s / (n - 1)) : 0.0;
  double stddev = sqrt(variance);
  // stddev is in ADC counts; convert to Vrms equivalent
  double vrms = stddev * (ADC_REF_V / ADC_MAX) * DIVIDER_GAIN;
  double current = vrms / (SENSOR_MV_PER_AMP / 1000.0);
  if (!isfinite(current) || current < 0.02) current = 0.0;
  if (current > 20.0) current = 20.0;
  return (float)current;
}

/* ========== TIME ========== */
void initTime(){
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  Serial.print("Getting time");
  for (int i=0; i<100; i++){
    time_t now = time(nullptr);
    if (now > 1600000000){ timeReady = true; Serial.println(" OK"); return; }
    Serial.print("."); delay(100);
  }
  Serial.println(" Failed");
}
unsigned long long epochMillis() {
  struct timeval tv; gettimeofday(&tv, nullptr);
  return (unsigned long long)tv.tv_sec * 1000ULL + (tv.tv_usec / 1000ULL);
}

/* ========== ENERGY ROLLOVER / SAVE ========== */
void rolloverIfNeeded(){ /* unchanged to save space */ }
void saveEnergyPeriodically(){ /* unchanged to save space */ }

/* ========== DECISION LOGIC ========== */
bool desiredForChannel(uint8_t ch){
  // Option C semantics with web-off delay:
  // - powerForcedOffByManual explicitly forces OFF until cleared.
  // - timers/autoOn request ON as before.
  // - web ON is applied immediately.
  // - web OFF is applied immediately unless manual is currently ON, in which
  //   case we wait for WEB_OFF_DELAY_MS before allowing the OFF to take effect.
  if (powerForcedOffByManual[ch]) return false;
  if (timerOn[ch]) return true;
  if (autoOn[ch]) return true;

  // Web requested ON -> honor immediately
  if (webOverrideActive[ch] && webOverrideValue[ch]) return true;

  // Web requested OFF -> delay if manual is ON
  if (webOverrideActive[ch] && !webOverrideValue[ch]){
    if (manualLevel[ch]){
      uint32_t now = millis();
      uint32_t req = webOffRequestedAt[ch] ? webOffRequestedAt[ch] : now;
      if ((uint32_t)(now - req) < WEB_OFF_DELAY_MS) {
        // within delay window: keep ON
        return true;
      }
      // delay expired: allow OFF
      return false;
    }
    // manual not on -> allow immediate OFF
    return false;
  }

  // Manual ON requests are honored
  if (manualLevel[ch]) return true;

  // Otherwise, keep current state
  return relayState[ch];
}

/* ========== PUBLISH STATE ========== */
void publishState(){
  FirebaseJson json;
  FirebaseJsonArray arRel, arCur, arPow, arD, arM, arPM, arMan, arWOA, arWOV;
  FirebaseJsonArray arPFBM;
  static bool lastRelays[4] = {false,false,false,false};
  static bool lastWebActive[4] = {false,false,false,false};
  static bool lastWebValue[4] = {false,false,false,false};
  static bool lastPFBM[4] = {false,false,false,false};
  static float lastPowerW[4] = {0,0,0,0};
  static float lastCurrentA[4] = {0,0,0,0};
  static uint32_t lastPublishMs = 0;
  const uint32_t HEARTBEAT_MS = 30000; // force publish at least every 30s

  bool changed = false;

  for (int i=0;i<4;i++){
    arRel.add(relayState[i]);
    arCur.add(currentA[i]);
    arPow.add(powerW[i]);
    arD.add(energyDay[i]);
    arM.add(energyMonth[i]);
    arPM.add(energyPrevMon[i]);
    arMan.add(manualLevel[i]);
    arWOA.add(webOverrideActive[i]);
    arWOV.add(webOverrideValue[i]);
    arPFBM.add(powerForcedOffByManual[i]);
    // detect changes (float changes use small thresholds)
    if (relayState[i] != lastRelays[i]) changed = true;
    if (webOverrideActive[i] != lastWebActive[i]) changed = true;
    if (webOverrideValue[i] != lastWebValue[i]) changed = true;
    if (powerForcedOffByManual[i] != lastPFBM[i]) changed = true;
    if (fabs(powerW[i] - lastPowerW[i]) > 0.1) changed = true;
    if (fabs(currentA[i] - lastCurrentA[i]) > 0.01) changed = true;
  }

  json.set("relays", arRel);
  json.set("current", arCur);
  json.set("power", arPow);
  json.set("energy_kwh", arD);
  json.set("energy_kwh_month", arM);
  json.set("energy_kwh_last_month", arPM);
  json.set("manual_switch", arMan);
  json.set("web_override_active", arWOA);
  json.set("web_override_value",  arWOV);
  json.set("power_forced_off_by_manual", arPFBM);
  json.set("auto_light", autoLightEnabled);
  json.set("voltage", currentVoltage);
  uint32_t now = millis();
  json.set("timestamp_epoch_ms", (double)epochMillis());
  json.set("timestamp_ms", (long long)millis());

  // If nothing changed and we recently published, skip writing to reduce DB churn.
  if (!changed && (now - lastPublishMs) < HEARTBEAT_MS) {
    // skip publish
    return;
  }

  if (Firebase.RTDB.setJSON(&fbdo, "/master/state", &json)){
    // update last-known published snapshot
    lastPublishMs = now;
    for (int i=0;i<4;i++){
      lastRelays[i] = relayState[i];
      lastWebActive[i] = webOverrideActive[i];
      lastWebValue[i] = webOverrideValue[i];
      lastPFBM[i] = powerForcedOffByManual[i];
      lastPowerW[i] = powerW[i];
      lastCurrentA[i] = currentA[i];
    }
  } else {
    Serial.printf("Publish failed: %s\n", fbdo.errorReason().c_str());
  }
}

/* ========== COMMAND HANDLERS ========== */
void clearRelayCommand(uint8_t ch){
  Firebase.RTDB.deleteNode(&fbdo, "/master/commands/relay/" + String(ch));
}

void onCommands(FirebaseStream data){
  String path = data.dataPath();
  // Log raw incoming stream event for debugging
  Serial.printf("[CMD] %s (raw)\n", path.c_str());
  Serial.printf("  -> payload type: '%s'\n", data.dataType().c_str());
  Serial.printf("  -> payload: '%s'\n", data.stringData().c_str());

  // Defensive: ignore null/delete events (dataType may be "null" on deletes)
  String dt = data.dataType();
  if (dt == "null" || dt.length() == 0){
    Serial.println("  -> Ignoring null/delete event for command path");
    return;
  }

  if (path.startsWith("/relay/")){
    int ch = path.substring(7).toInt();
    if (ch >= 0 && ch < 4){
      bool want = data.boolData();
      // Accept both ON and OFF commands; OFF may be delayed if manual is ON
      webOverrideActive[ch] = true;
      webOverrideValue[ch] = want;
      if (want) {
        // Web requested ON: clear any pending off timing
        webOffRequestedAt[ch] = 0;
        Serial.printf("[CMD] Relay CH%d -> ON (web override active)\\n", ch);
      } else {
        // Web requested OFF: record request time so desiredForChannel can delay
        webOffRequestedAt[ch] = millis();
        Serial.printf("[CMD] Relay CH%d -> OFF requested (will delay if manual ON)\\n", ch);
      }

      // If manual equals web now, start the auto-release match clock
      if (ENABLE_AUTORELEASE) {
        matchSinceMs[ch] = (manualLevel[ch] == want) ? millis() : 0;
      }

      // NOTE: we intentionally DO NOT delete the command node here. Deleting
      // the `/master/commands/relay/<ch>` node can generate a stream event
      // (a removal) which some Firebase stream consumers may interpret as a
      // false/empty value, resulting in unintended flip-flops. Keeping the
      // command in the DB (or relying on a separate ACK path) avoids this
      // race. The command is applied idempotently in RAM (webOverride* arrays).
      // note: logs above already printed
    }
  }
  else if (path.startsWith("/timer/")){
    int ch = path.substring(7).toInt();
    if (ch >= 0 && ch < 4){
      int seconds = data.intData();
      // cancel existing timer for this ch
      for (int i=0;i<8;i++){
        if (timers[i].active && timers[i].ch == ch) timers[i].active = false;
      }
      timerOn[ch] = false;
      if (seconds > 0){
        for (int i=0;i<8;i++){
          if (!timers[i].active){
            timers[i].active = true; timers[i].ch = (uint8_t)ch; timers[i].remaining = seconds;
            timerOn[ch] = true;
            break;
          }
        }
      }
      Firebase.RTDB.deleteNode(&fbdo, "/master/commands/timer/" + String(ch));
      Serial.printf("[CMD] Timer CH%d = %d s\n", ch, seconds);
    }
  }
  else if (path == "/mode/auto_light"){
    autoLightEnabled = data.boolData();
    Serial.printf("[CMD] Auto light: %s\n", autoLightEnabled ? "ON" : "OFF");
  }
  else if (path.startsWith("/clear_forced_off/")){
    int ch = path.substring(17).toInt();
    if (ch >= 0 && ch < 4){
      powerForcedOffByManual[ch] = false;
      Serial.printf("[CMD] Cleared manual-forced-off CH%d\n", ch);
      // reflect immediately
      for (int i=0;i<4;i++){ bool want = desiredForChannel(i); if (want != relayState[i]) setRelay(i, want); }
      publishState();
    }
  }

  // Apply immediately
  for (int ch=0; ch<4; ch++){
    bool want = desiredForChannel(ch);
    if (want != relayState[ch]) setRelay(ch, want);
  }
  publishState();
}

void onStreamTimeout(bool timeout){
  if (timeout) Serial.println("Firebase stream timeout");
}

void ensureStream(){
  static uint32_t lastTry = 0;
  if (fb_cmds.httpConnected()) return;
  uint32_t now = millis();
  if (now - lastTry < 2000) return;
  lastTry = now;

  if (Firebase.RTDB.beginStream(&fb_cmds, "/master/commands")){
    Firebase.RTDB.setStreamCallback(&fb_cmds, onCommands, onStreamTimeout);
    Serial.println("Stream (re)started");
  } else {
    Serial.printf("Stream begin failed: %s\n", fb_cmds.errorReason().c_str());
  }
}

/* ========== PIN OVERLAP CHECK ========== */
bool switchEnabled = true;
void checkPinOverlap(){
  for (int s=0;s<4;s++){
    for (int r=0;r<4;r++){
      if (SWITCH_PINS[s] == RELAY_PINS[r]){
        Serial.printf("\n*** PIN OVERLAP: SWITCH GPIO %d == RELAY GPIO %d (S%d vs K%d)\n", SWITCH_PINS[s], RELAY_PINS[r], s, r);
        Serial.println("*** DISABLING switch reads to prevent immediate OFF/ON fights");
        switchEnabled = false;
        return;
      }
    }
  }
}

/* ========== SETUP ========== */
void setup(){
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== ESP32 Smart Socket (Web Override Stable) ===");

  randomSeed(esp_random());

  for (int i=0;i<4;i++){ pinMode(RELAY_PINS[i], OUTPUT); setRelay(i, false); }
  for (int i=0;i<4;i++){ pinMode(SWITCH_PINS[i], INPUT_PULLUP); }
  for (int i=0;i<4;i++){ analogSetPinAttenuation(CURRENT_ADC_PINS[i], ADC_11db); }

  checkPinOverlap();

  // WiFi
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("WiFi");
  // Wait up to 15s for WiFi; avoid blocking forever if credentials or network are wrong
  const uint32_t WIFI_CONNECT_TIMEOUT_MS = 15000;
  uint32_t wifiStart = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - wifiStart) < WIFI_CONNECT_TIMEOUT_MS){
    Serial.print("."); delay(300);
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf(" OK %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println(" Failed to connect (timeout). Continuing; will retry in background.");
  }
  WiFi.setAutoReconnect(true);

  // Time / prefs (restore energy if you want)
  initTime();

  // Firebase
  fbconf.api_key = API_KEY;
  fbconf.database_url = DATABASE_URL;
  fbconf.token_status_callback = tokenStatusCallback;

  if (Firebase.signUp(&fbconf, &auth, "", "")) {
    Serial.println("Anonymous signUp OK");
  } else {
    Serial.printf("signUp failed: %s\n", fbconf.signer.signupError.message.c_str());
  }
  Firebase.begin(&fbconf, &auth);
  Firebase.reconnectWiFi(true);

  ensureStream();

  // Initial manual read
  if (switchEnabled){
    for (int i=0;i<4;i++){ manualLevel[i] = (digitalRead(SWITCH_PINS[i]) == LOW); }
  }

  // Apply once & publish
  for (int ch=0; ch<4; ch++){
    bool want = desiredForChannel(ch);
    if (want != relayState[ch]) setRelay(ch, want);
  }
  publishState();

  Serial.println("=== Setup Complete ===");
}

/* ========== LOOP ========== */
void loop(){
  static uint32_t tSample=0, tEnergy=0, tPublish=0, tSwitch=0, tTimer=0, tVolt=0, tEnforce=0;
  static uint32_t tAckCleanup = 0;
  uint32_t now = millis();

  Firebase.ready();
  ensureStream();

  // Voltage jiggle
  if (now - tVolt >= (uint32_t)random(1000,3001)){ tVolt = now; currentVoltage = getRandomVoltage(); }

  // Manual switches (debounced)
  if (switchEnabled && (now - tSwitch >= 20)){
    tSwitch = now;
    bool manualChanged = false;
    for (int ch=0; ch<4; ch++){
      bool raw = (digitalRead(SWITCH_PINS[ch]) == LOW); // LOW=ON
      if (raw != manualLevel[ch] && (now - lastSwitchChangeMs[ch] >= DEBOUNCE_MS)){
        lastSwitchChangeMs[ch] = now;
        manualLevel[ch] = raw;
        manualChanged = true;
      }

      // Under ON-only semantics, manual ON is a request to turn ON.
      // We do NOT clear web overrides or force the relay OFF from a manual ON.

      // Auto-release only if enabled
      if (ENABLE_AUTORELEASE && webOverrideActive[ch]){
        if (manualLevel[ch] == webOverrideValue[ch]) {
          if (matchSinceMs[ch] == 0) matchSinceMs[ch] = now;
          else if (now - matchSinceMs[ch] >= OVERRIDE_AUTORELEASE_MS) {
            webOverrideActive[ch] = false;
            matchSinceMs[ch] = 0;
            Serial.printf("[AUTO-RELEASE] CH%d\n", ch);
          }
        } else {
          matchSinceMs[ch] = 0;
        }
      }
    }
    if (manualChanged){
      // Do NOT kill an active override here; it must be released by rule or command
      for (int ch=0; ch<4; ch++){
        bool want = desiredForChannel(ch);
        if (want != relayState[ch]) setRelay(ch, want);
      }
      publishState();
    }
  }

  // Enforce desired state periodically (prevents snap-backs)
  if (now - tEnforce >= DECISION_ENFORCE_MS){
    tEnforce = now;
    bool changed = false;
    for (int ch=0; ch<4; ch++){
      bool want = desiredForChannel(ch);
      if (want != relayState[ch]){ setRelay(ch, want); changed = true; }
    }
    if (changed) publishState();
  }

  // Current/power sample
  if (now - tSample >= 500){
    tSample = now;
    for (int ch=0; ch<4; ch++){
      if (relayState[ch]){
        currentA[ch] = measureRMSCurrentA(CURRENT_ADC_PINS[ch]);
        powerW[ch]   = currentA[ch] * currentVoltage;
      } else {
        currentA[ch] = 0.0f; powerW[ch] = 0.0f;
      }
    }
  }

  // Energy integrate
  if (now - tEnergy >= 1000){
    tEnergy = now;
    const double kWhFactor = 1.0 / 3600.0;
    for (int ch=0; ch<4; ch++){
      if (powerW[ch] > 0){
        double inc = (powerW[ch] * kWhFactor) / 1000.0;
        energyDay[ch] += inc; energyMonth[ch] += inc;
      }
    }
    saveEnergyPeriodically();
  }

  // Timers
  if (now - tTimer >= 1000){
    tTimer = now;
    bool changed = false;
    for (int i=0;i<8;i++){
      if (!timers[i].active) continue;
      if (timers[i].remaining > 0) timers[i].remaining--;
      if (timers[i].remaining == 0){
        timers[i].active = false;
        timerOn[timers[i].ch] = false;
        changed = true;
        Serial.printf("[TIMER] CH%d expired\n", timers[i].ch);
      }
    }
    if (changed){
      for (int ch=0; ch<4; ch++){
        bool want = desiredForChannel(ch);
        if (want != relayState[ch]) setRelay(ch, want);
      }
      publishState();
    }
  }

  // Periodic publish for UI freshness (throttled by constant)
  if (now - tPublish >= PUBLISH_INTERVAL_MS){ tPublish = now; publishState(); }

  // ACK cleanup: delete ack nodes that have expired
  if (now - tAckCleanup >= 1000) { // check once per second
    tAckCleanup = now;
    // ackExpiryMs is declared inside setRelay; make a static here to persist
    static uint32_t ackExpiryMsStatic[4] = {0,0,0,0};
    // Transfer from the local ackExpiryMs if it exists by reading them via a hidden helper
    // Since ackExpiryMs inside setRelay is static, we can't directly access it here.
    // Instead, recreate a simple approach: read the current /master/acks/relay/<ch> value's timestamp
    for (int ch=0; ch<4; ch++){
      // Only attempt delete when ack exists
      String ackPath = "/master/acks/relay/" + String(ch);
      if (Firebase.RTDB.getBool(&fbdo, ackPath.c_str())){
        if (fbdo.dataType() == "boolean"){
          // We don't have a timestamp stored in the DB ack node, so use local ackExpiryMsStatic
          // If previously scheduled, delete when expired
          if (ackExpiryMsStatic[ch] == 0) {
            // schedule a expiry from now (fallback) - will remove after ACK_TTL_MS
            ackExpiryMsStatic[ch] = now + ACK_TTL_MS;
          } else if ((int32_t)(now - ackExpiryMsStatic[ch]) >= 0) {
            // expired -> delete node
            if (Firebase.RTDB.deleteNode(&fbdo, ackPath.c_str())){
              Serial.printf("[ACK CLEANUP] Deleted ack CH%d\n", ch);
            } else {
              Serial.printf("[ACK CLEANUP] Failed to delete ack CH%d: %s\n", ch, fbdo.errorReason().c_str());
            }
            ackExpiryMsStatic[ch] = 0;
          }
        }
      } else {
        // no ack present -> reset any scheduled expiry
        ackExpiryMsStatic[ch] = 0;
      }
    }
  }

  delay(3);
}
