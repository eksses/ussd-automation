# IoT SIM Manager
A robust, production-grade Android application for persistent background USSD execution.

## System Architecture

This project strictly adheres to Clean Architecture utilizing Kotlin, Coroutines, and Dependency Injection (Hilt).
- **Background Execution**: Utilizes a persistent `ForegroundService` paired with an aggressive `WakeLock`. A `WorkManager` watchdog (`UssdWatchdogWorker`) ensures the service restarts if terminated.
- **WebSocket Communcation**: Driven by OkHttp WebSockets with automatic retry queues managed locally via `Room`.
- **Execution Engines**: Dual execution support:
  - `TelephonyUssdExecutor` utilizes the Android 8.0 `TelephonyManager.sendUssdRequest()` for silent, UI-less execution.
  - `UssdAccessibilityService` provides a fallback to scrape dialog trees for multi-step SIM menus or unsupported operators.

## Modifying UI Settings
The application features a Jetpack Compose UI allowing deep customization directly on the device.
Open the app to configure:
1. **Backend WebSocket URL** (e.g. `wss://yourserver.com/ws`)
2. **Authentication Token**
3. **Toggle Background Service On/Off**

## Compilation (GitHub Actions)
You do not need an Android environment on your PC to compile this codebase!
1. Push this entire repository up to GitHub.
2. The GitHub Actions workflow (`.github/workflows/android.yml`) will immediately trigger.
3. Once completed, download the `app-debug.apk` directly from the GitHub Actions artifact tab.

## Sample Backend API Contract

### 1. WebSocket Event (Server -> Client)
```json
{
  "execution_id": "19b8823-38fa-11ed",
  "ussd_code": "*121#",
  "steps": ["1", "2"],
  "timeout": 15000
}
```

### 2. Payload Response Webhook (Client -> Server) (`POST /api/ussd/response`)
```json
{
  "execution_id": "19b8823-38fa-11ed",
  "status": "success",
  "response": "Your balance is 23.50 BDT"
}
```

*Note: If WebSocket connection drops, the app caches the resulting execution in Room DB and retries delivery once connection resumes.*

## Permission Setup on Device
When deploying to Kiosk/IoT Android modules:
1. Navigate to Settings -> **Battery** -> "Unrestricted" / Do Not Optimize for this app.
2. Navigate to Settings -> **Accessibility** -> Turn on "IoT USSD Scraper".
3. Navigate to Settings -> Apps -> IoT SIM Manager -> Grants **Phone/Call** permissions.
