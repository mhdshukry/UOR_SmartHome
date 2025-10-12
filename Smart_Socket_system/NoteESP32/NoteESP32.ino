#include <WiFi.h>
#include <Firebase_ESP_Client.h>
#include "addons/TokenHelper.h"   // for token info

// Wi-Fi credentials
#define WIFI_SSID "Dialog 4G 415"
#define WIFI_PASSWORD "7AdbF8D3"

// Firebase credentials
#define API_KEY "AIzaSyD41o4Q0SShDTve5d9OXWnhPhIHo1w8iE4"
#define DATABASE_URL "https://smart-socket-system-e2aa2-default-rtdb.asia-southeast1.firebasedatabase.app"

FirebaseData fbdo;
FirebaseAuth auth;
FirebaseConfig config;

// ===== Pins =====
const int LDR_PIN = 13;      // LDR input
const int PIR_PIN = 14;      // Motion sensor input
const int LED_PIN = 12;      // Optional: LED output

// ===== Timing =====
unsigned long lastSend = 0;
const unsigned long SEND_INTERVAL = 2000;  // 2 seconds

void setup() {
  Serial.begin(115200);
  delay(500);

  pinMode(LDR_PIN, INPUT);
  pinMode(PIR_PIN, INPUT);
  pinMode(LED_PIN, OUTPUT);

  // ===== Connect Wi-Fi =====
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to Wi-Fi");
  while (WiFi.status() != WL_CONNECTED) {
    Serial.print(".");
    delay(500);
  }
  Serial.println("\n Wi-Fi connected");
  Serial.print("IP Address: ");
  Serial.println(WiFi.localIP());

  // ===== Firebase Setup =====
  config.api_key = API_KEY;
  config.database_url = DATABASE_URL;
  config.token_status_callback = tokenStatusCallback;  // prints token info

  // Anonymous sign-up
  if (Firebase.signUp(&config, &auth, "", "")) {
    Serial.println(" Anonymous sign-up successful");
  } else {
    Serial.print(" Sign-up failed: ");
    Serial.println(config.signer.signupError.message.c_str());
  }

  Firebase.begin(&config, &auth);
  Firebase.reconnectWiFi(true);
  Serial.println("Firebase initialized");
}

void loop() {
  unsigned long now = millis();
  if (now - lastSend >= SEND_INTERVAL) {
    lastSend = now;

    int ldrValue = digitalRead(LDR_PIN);    // 0=LOW, 1=HIGH
    int motionValue = digitalRead(PIR_PIN); // 0=LOW, 1=HIGH

    // Optional: control LED locally
    if (ldrValue == HIGH && motionValue == HIGH)
      digitalWrite(LED_PIN, HIGH);
    else
      digitalWrite(LED_PIN, LOW);

    // ===== Push to Firebase =====
    String ldrPath = "/sensors/ldr";
    String motionPath = "/sensors/motion";

    if (Firebase.RTDB.setInt(&fbdo, ldrPath.c_str(), ldrValue)) {
      Serial.print(" LDR sent: ");
      Serial.println(ldrValue);
    } else {
      Serial.print(" LDR failed: ");
      Serial.println(fbdo.errorReason());
    }

    if (Firebase.RTDB.setInt(&fbdo, motionPath.c_str(), motionValue)) {
      Serial.print(" Motion sent: ");
      Serial.println(motionValue);
    } else {
      Serial.print(" Motion failed: ");
      Serial.println(fbdo.errorReason());
    }
  }
}