#include <WiFi.h>
#include <Firebase_ESP_Client.h>
#include "addons/TokenHelper.h"   // tokenStatusCallback()

/* ===== Wi-Fi ===== */
#define WIFI_SSID     "Dialog 4G 415"
#define WIFI_PASSWORD "7AdbF8D3"

/* ===== Firebase ===== */
#define API_KEY      "AIzaSyD41o4Q0SShDTve5d9OXWnhPhIHo1w8iE4"
#define DATABASE_URL "https://smart-socket-system-e2aa2-default-rtdb.asia-southeast1.firebasedatabase.app"

FirebaseData fbdo;
FirebaseAuth auth;
FirebaseConfig config;

/* ===== Pins ===== */
const int LDR_PIN = 13;      // LDR input (digital: 0/1)
const int PIR_PIN = 14;      // Motion sensor input (digital: 0/1)
const int LED_PIN = 12;      // Optional status LED

/* ===== Timing ===== */
unsigned long lastSend = 0;
const unsigned long SEND_INTERVAL = 2000;  // 2 seconds

void safeWriteInt(const char* path, int value) {
  if (Firebase.RTDB.setInt(&fbdo, path, value)) {
    Serial.printf(" OK: %s = %d\n", path, value);
  } else {
    Serial.printf(" ERR: %s -> %s\n", path, fbdo.errorReason().c_str());
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);

  pinMode(LDR_PIN, INPUT);
  pinMode(PIR_PIN, INPUT);
  pinMode(LED_PIN, OUTPUT);

  /* ----- Wi-Fi ----- */
  Serial.printf("Connecting to Wi-Fi: %s", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int dots = 0;
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
    if (++dots % 30 == 0) Serial.println();
  }
  Serial.println("\nWi-Fi connected");
  Serial.print("IP: "); Serial.println(WiFi.localIP());

  /* ----- Firebase ----- */
  config.api_key = API_KEY;
  config.database_url = DATABASE_URL;
  config.token_status_callback = tokenStatusCallback; // optional logging

  // Anonymous sign-up (safe for RTDB)
  if (Firebase.signUp(&config, &auth, "", "")) {
    Serial.println("Firebase anonymous sign-up OK");
  } else {
    Serial.printf("Sign-up failed: %s\n", config.signer.signupError.message.c_str());
  }

  Firebase.begin(&config, &auth);
  Firebase.reconnectWiFi(true);
  Serial.println("Firebase initialized");
}

void loop() {
  const unsigned long now = millis();
  if (now - lastSend < SEND_INTERVAL) return;
  lastSend = now;

  const int ldrValue    = digitalRead(LDR_PIN);    // 0/1
  const int motionValue = digitalRead(PIR_PIN);    // 0/1

  // Local LED indication (optional)
  digitalWrite(LED_PIN, (ldrValue == HIGH && motionValue == HIGH) ? HIGH : LOW);

  // Push sensor values
  Serial.println("Pushing /sensors updates...");
  safeWriteInt("/sensors/ldr", ldrValue);
  safeWriteInt("/sensors/motion", motionValue);

  // Server-side timestamp (ms since epoch) for robust freshness in UI
  if (Firebase.RTDB.setTimestamp(&fbdo, "/sensors/ts")) {
    Serial.printf(" OK: /sensors/ts = %lld\n", fbdo.to<int64_t>());
  } else {
    Serial.printf(" ERR: /sensors/ts -> %s\n", fbdo.errorReason().c_str());
  }
}
