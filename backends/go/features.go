package main

import (
	"database/sql"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/lib/pq"
)

const (
	actionTTLMs          = 120_000
	idempotencyTTLMs     = 10 * 60_000
	burstWindowMs        = 3_000
	maxPendingPerDevice  = 10
)

// ─── Remote Device Config & Actions ──────────────────────────────────────────

type DeviceConfig struct {
	Version             int    `json:"version"`
	UpdatedAt           int64  `json:"updated_at"`
	TransportMode       string `json:"transport_mode"`
	ExecutionMethod     string `json:"execution_method"`
	DefaultSimSlot      int    `json:"default_sim_slot"`
	SmsForwardEnabled   bool   `json:"sms_forward_enabled"`
	RemoteDebugLogs     bool   `json:"remote_debug_logs"`
	AutoWakeAndHome     bool   `json:"auto_wake_and_home"`
	DismissAfterUssd    bool   `json:"dismiss_after_ussd"`
	KeepAwakeOnCharge   bool   `json:"keep_awake_on_charge"`
	Paused              bool   `json:"paused"`
	InterCommandDelayMs int64  `json:"inter_command_delay_ms"`
	PollActiveMs        int64  `json:"poll_active_ms"`
	PollIdleMs          int64  `json:"poll_idle_ms"`
	PollDeepMs          int64  `json:"poll_deep_ms"`
	GracePeriodMs       int64  `json:"grace_period_ms"`
	StepCooldownMs      int64  `json:"step_cooldown_ms"`
	StepInputDelayMs    int64  `json:"step_input_delay_ms"`
	Tier2TimeoutMs      int64  `json:"tier2_timeout_ms"`
	SettlingDelayMs     int64  `json:"settling_delay_ms"`
}

type DeviceConfigPatch struct {
	TransportMode       *string `json:"transport_mode"`
	ExecutionMethod     *string `json:"execution_method"`
	DefaultSimSlot      *int    `json:"default_sim_slot"`
	SmsForwardEnabled   *bool   `json:"sms_forward_enabled"`
	RemoteDebugLogs     *bool   `json:"remote_debug_logs"`
	AutoWakeAndHome     *bool   `json:"auto_wake_and_home"`
	DismissAfterUssd    *bool   `json:"dismiss_after_ussd"`
	KeepAwakeOnCharge   *bool   `json:"keep_awake_on_charge"`
	Paused              *bool   `json:"paused"`
	InterCommandDelayMs *int64  `json:"inter_command_delay_ms"`
	PollActiveMs        *int64  `json:"poll_active_ms"`
	PollIdleMs          *int64  `json:"poll_idle_ms"`
	PollDeepMs          *int64  `json:"poll_deep_ms"`
	GracePeriodMs       *int64  `json:"grace_period_ms"`
	StepCooldownMs      *int64  `json:"step_cooldown_ms"`
	StepInputDelayMs    *int64  `json:"step_input_delay_ms"`
	Tier2TimeoutMs      *int64  `json:"tier2_timeout_ms"`
	SettlingDelayMs     *int64  `json:"settling_delay_ms"`
}

type DeviceAction struct {
	ID        string `json:"id"`
	DeviceID  string `json:"device_id,omitempty"`
	Action    string `json:"action"`
	CreatedAt int64  `json:"created_at"`
	ExpiresAt int64  `json:"expires_at,omitempty"`
}

type IdempotentEntry struct {
	HTTPCode  int                    `json:"http_code"`
	Body      map[string]interface{} `json:"body"`
	ExpiresAt int64                  `json:"expires_at"`
}

type burstEntry struct {
	At     int64
	ExecID string
}

func defaultDeviceConfig() DeviceConfig {
	return DeviceConfig{
		Version:             1,
		UpdatedAt:           0,
		TransportMode:       "AUTO",
		ExecutionMethod:     "AUTO",
		DefaultSimSlot:      -1,
		SmsForwardEnabled:   true,
		RemoteDebugLogs:     false,
		AutoWakeAndHome:     true,
		DismissAfterUssd:    true,
		KeepAwakeOnCharge:   false,
		Paused:              false,
		InterCommandDelayMs: 1500,
		PollActiveMs:        4000,
		PollIdleMs:          12000,
		PollDeepMs:          25000,
		GracePeriodMs:       2000,
		StepCooldownMs:      2000,
		StepInputDelayMs:    350,
		Tier2TimeoutMs:      35000,
		SettlingDelayMs:     600,
	}
}

func clampI64(v, minV, maxV int64) int64 {
	if v < minV {
		return minV
	}
	if v > maxV {
		return maxV
	}
	return v
}

func mergeDeviceConfig(existing *DeviceConfig, patch DeviceConfigPatch, nowMs int64, bump bool) DeviceConfig {
	cfg := defaultDeviceConfig()
	if existing != nil {
		cfg = *existing
		if cfg.Version < 1 {
			cfg.Version = 1
		}
		if cfg.TransportMode == "" {
			cfg.TransportMode = "AUTO"
		}
		if cfg.ExecutionMethod == "" {
			cfg.ExecutionMethod = "AUTO"
		}
	}
	if patch.TransportMode != nil {
		t := strings.ToUpper(strings.TrimSpace(*patch.TransportMode))
		if t == "AUTO" || t == "WEBSOCKET" || t == "HTTP_POLL" {
			cfg.TransportMode = t
		}
	}
	if patch.ExecutionMethod != nil {
		m := strings.ToUpper(strings.TrimSpace(*patch.ExecutionMethod))
		if m == "AUTO" || m == "ACCESSIBILITY" || m == "TELEPHONY" {
			cfg.ExecutionMethod = m
		}
	}
	if patch.DefaultSimSlot != nil {
		s := *patch.DefaultSimSlot
		if s < -1 {
			s = -1
		} else if s > 3 {
			s = 3
		}
		cfg.DefaultSimSlot = s
	}
	if patch.SmsForwardEnabled != nil {
		cfg.SmsForwardEnabled = *patch.SmsForwardEnabled
	}
	if patch.RemoteDebugLogs != nil {
		cfg.RemoteDebugLogs = *patch.RemoteDebugLogs
	}
	if patch.AutoWakeAndHome != nil {
		cfg.AutoWakeAndHome = *patch.AutoWakeAndHome
	}
	if patch.DismissAfterUssd != nil {
		cfg.DismissAfterUssd = *patch.DismissAfterUssd
	}
	if patch.KeepAwakeOnCharge != nil {
		cfg.KeepAwakeOnCharge = *patch.KeepAwakeOnCharge
	}
	if patch.Paused != nil {
		cfg.Paused = *patch.Paused
	}
	if patch.InterCommandDelayMs != nil {
		cfg.InterCommandDelayMs = clampI64(*patch.InterCommandDelayMs, 250, 15000)
	}
	if patch.PollActiveMs != nil {
		cfg.PollActiveMs = clampI64(*patch.PollActiveMs, 2000, 15000)
	}
	if patch.PollIdleMs != nil {
		cfg.PollIdleMs = clampI64(*patch.PollIdleMs, 4000, 30000)
	}
	if patch.PollDeepMs != nil {
		cfg.PollDeepMs = clampI64(*patch.PollDeepMs, 8000, 38000)
	}
	if patch.GracePeriodMs != nil {
		cfg.GracePeriodMs = clampI64(*patch.GracePeriodMs, 300, 15000)
	}
	if patch.StepCooldownMs != nil {
		cfg.StepCooldownMs = clampI64(*patch.StepCooldownMs, 300, 15000)
	}
	if patch.StepInputDelayMs != nil {
		cfg.StepInputDelayMs = clampI64(*patch.StepInputDelayMs, 50, 5000)
	}
	if patch.Tier2TimeoutMs != nil {
		cfg.Tier2TimeoutMs = clampI64(*patch.Tier2TimeoutMs, 5000, 120000)
	}
	if patch.SettlingDelayMs != nil {
		cfg.SettlingDelayMs = clampI64(*patch.SettlingDelayMs, 0, 5000)
	}
	if cfg.PollIdleMs < cfg.PollActiveMs {
		cfg.PollIdleMs = cfg.PollActiveMs
	}
	if cfg.PollDeepMs < cfg.PollIdleMs {
		cfg.PollDeepMs = cfg.PollIdleMs
	}
	if bump {
		cfg.Version++
		cfg.UpdatedAt = nowMs
	}
	return cfg
}

// ─── Bounded Sliding-Window Rate Limiter ─────────────────────────────────────

type rateLimiter struct {
	mu      sync.Mutex
	maxKeys int
	buckets map[string][]int64
}

func newRateLimiter(maxKeys int) *rateLimiter {
	return &rateLimiter{
		maxKeys: maxKeys,
		buckets: make(map[string][]int64),
	}
}

func (rl *rateLimiter) allow(key string, limit int, windowMs int64) (bool, int, int) {
	if os.Getenv("DISABLE_RATE_LIMIT") == "1" {
		return true, limit, 0
	}
	now := time.Now().UnixMilli()
	cutoff := now - windowMs

	rl.mu.Lock()
	defer rl.mu.Unlock()

	if len(rl.buckets) >= rl.maxKeys {
		for k, v := range rl.buckets {
			if len(v) == 0 || v[len(v)-1] <= cutoff {
				delete(rl.buckets, k)
			}
		}
		if len(rl.buckets) >= rl.maxKeys {
			for k := range rl.buckets {
				delete(rl.buckets, k)
				break
			}
		}
	}

	stamps := rl.buckets[key]
	kept := stamps[:0]
	for _, ts := range stamps {
		if ts > cutoff {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= limit {
		rl.buckets[key] = kept
		waitMs := kept[0] + windowMs - now
		retrySec := int((waitMs + 999) / 1000)
		if retrySec < 1 {
			retrySec = 1
		}
		return false, 0, retrySec
	}
	kept = append(kept, now)
	rl.buckets[key] = kept
	rem := limit - len(kept)
	if rem < 0 {
		rem = 0
	}
	return true, rem, 0
}

func clientIP(r *http.Request) string {
	if fwd := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); fwd != "" {
		parts := strings.Split(fwd, ",")
		return strings.TrimSpace(parts[0])
	}
	if real := strings.TrimSpace(r.Header.Get("X-Real-IP")); real != "" {
		return real
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

func (s *Server) checkRateLimit(w http.ResponseWriter, key string, limit int, windowMs int64) bool {
	ok, rem, retry := s.limiter.allow(key, limit, windowMs)
	w.Header().Set("X-RateLimit-Limit", strconv.Itoa(limit))
	w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(rem))
	if !ok {
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		writeJSON(w, http.StatusTooManyRequests, map[string]interface{}{
			"error":       "RATE_LIMITED",
			"message":     "Too many requests. Please slow down.",
			"retry_after": retry,
		})
		return false
	}
	return true
}

func isBlockedWebhookHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "" {
		return true
	}
	if h == "169.254.169.254" || h == "metadata.google.internal" || h == "169.254.170.2" || h == "fd00:ec2::254" {
		return true
	}
	if os.Getenv("ALLOW_LOCAL_WEBHOOKS") == "1" {
		return false
	}
	if h == "localhost" || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return true
	}
	ip := net.ParseIP(h)
	if ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return true
		}
	}
	return false
}

// ─── Optional Neon Postgres Persistence (`github.com/lib/pq`) ────────────────

func resolvePostgresDSN() string {
	forced := strings.ToLower(strings.TrimSpace(os.Getenv("STORAGE_DRIVER")))
	if forced == "file" || forced == "json" {
		return ""
	}
	for _, key := range []string{"POSTGRES_URL", "NEON_DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(os.Getenv("DATABASE_URL")); strings.HasPrefix(strings.ToLower(v), "postgres") {
		return v
	}
	return ""
}

func openPostgresBackend(dsn string) (*sql.DB, []byte, error) {
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(2)
	db.SetConnMaxLifetime(5 * time.Minute)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, nil, err
	}
	ddl := `CREATE TABLE IF NOT EXISTS epa_state_snapshots (
		id TEXT PRIMARY KEY,
		payload JSONB NOT NULL,
		updated_at BIGINT NOT NULL
	);`
	if _, err := db.Exec(ddl); err != nil {
		_ = db.Close()
		return nil, nil, err
	}
	var raw []byte
	err = db.QueryRow("SELECT payload FROM epa_state_snapshots WHERE id = 'primary'").Scan(&raw)
	if err == sql.ErrNoRows {
		return db, nil, nil
	}
	if err != nil {
		_ = db.Close()
		return nil, nil, err
	}
	return db, raw, nil
}

func savePostgresSnapshot(db *sql.DB, payload []byte) {
	if db == nil {
		return
	}
	_, err := db.Exec(
		`INSERT INTO epa_state_snapshots (id, payload, updated_at)
		 VALUES ('primary', $1::jsonb, $2)
		 ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
		string(payload),
		time.Now().UnixMilli(),
	)
	if err != nil {
		log.Printf("[Postgres] Snapshot persist error: %v\n", err)
	}
}

// ─── Store Helpers (Config, Actions, Expiry) ─────────────────────────────────

func (s *FileStore) getDeviceConfigLocked(deviceID string) DeviceConfig {
	if s.data.DeviceConfigs == nil {
		s.data.DeviceConfigs = make(map[string]DeviceConfig)
	}
	if existing, ok := s.data.DeviceConfigs[deviceID]; ok {
		return mergeDeviceConfig(&existing, DeviceConfigPatch{}, existing.UpdatedAt, false)
	}
	return defaultDeviceConfig()
}

func (s *FileStore) drainActionsLocked(deviceID string, nowMs int64) []DeviceAction {
	matched := make([]DeviceAction, 0)
	kept := make([]DeviceAction, 0, len(s.data.DeviceActions))
	for _, a := range s.data.DeviceActions {
		if a.ExpiresAt <= nowMs {
			continue
		}
		if a.DeviceID == deviceID {
			matched = append(matched, DeviceAction{ID: a.ID, Action: a.Action, CreatedAt: a.CreatedAt})
		} else {
			kept = append(kept, a)
		}
	}
	if len(matched) > 0 || len(kept) != len(s.data.DeviceActions) {
		s.data.DeviceActions = kept
		s.persistLocked()
	}
	return matched
}

func (s *FileStore) expireStaleLocked(deviceID string, nowMs int64) {
	changed := false
	msg := "Command expired in queue before device claimed it."
	for i := range s.data.UssdCommands {
		c := &s.data.UssdCommands[i]
		if deviceID != "" && c.DeviceID != deviceID {
			continue
		}
		if c.Status == "queued" && c.ExpiresAt <= nowMs {
			c.Status = "timeout"
			c.UpdatedAt = nowMs
			mCopy := msg
			c.FinalResponse = &mCopy
			s.data.UssdLogs = append([]UssdLog{{
				ID:          "ul_" + randomHex(6),
				ExecutionID: c.ExecutionID,
				DeviceID:    c.DeviceID,
				Status:      "timeout",
				Response:    msg,
				Timestamp:   nowMs,
			}}, s.data.UssdLogs...)
			changed = true
		}
	}
	if changed {
		if len(s.data.UssdLogs) > maxUssdLogs {
			s.data.UssdLogs = s.data.UssdLogs[:maxUssdLogs]
		}
		s.persistLocked()
	}
}

func (s *Server) dispatchRawWs(deviceID string, v interface{}) bool {
	s.devMu.RLock()
	sc, ok := s.devices[deviceID]
	s.devMu.RUnlock()
	if !ok || sc == nil {
		return false
	}
	return sc.writeJSON(v) == nil
}

// ─── /api/devices/:id/{config,actions} & DELETE /api/devices/:id ─────────────

func (s *Server) handleDeviceSubpath(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/devices/")
	rest = strings.Trim(rest, "/")
	if rest == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	parts := strings.Split(rest, "/")
	deviceID := sanitizeDeviceID(parts[0])
	if deviceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_DEVICE_ID"})
		return
	}

	if len(parts) == 1 && r.Method == http.MethodDelete {
		if !s.requireAdmin(w, r) {
			return
		}
		s.store.mu.Lock()
		_, existed := s.store.data.Devices[deviceID]
		delete(s.store.data.Devices, deviceID)
		delete(s.store.data.DeviceConfigs, deviceID)
		kept := make([]DeviceAction, 0, len(s.store.data.DeviceActions))
		for _, a := range s.store.data.DeviceActions {
			if a.DeviceID != deviceID {
				kept = append(kept, a)
			}
		}
		s.store.data.DeviceActions = kept
		if existed {
			s.store.persistLocked()
		}
		s.store.mu.Unlock()
		if !existed {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
			return
		}
		s.broadcastUI(map[string]interface{}{
			"type":      "DEVICE_REMOVED",
			"device_id": deviceID,
			"timestamp": time.Now().UnixMilli(),
		})
		writeJSON(w, http.StatusOK, map[string]interface{}{"deleted": true, "device_id": deviceID})
		return
	}

	if len(parts) == 2 && parts[1] == "config" {
		if r.Method == http.MethodGet {
			// Admin OR matching device
			isAdmin := false
			if key := strings.TrimSpace(r.Header.Get("X-API-Key")); key != "" && s.cfg.APIKey != "" && safeEqual(key, s.cfg.APIKey) {
				isAdmin = true
			} else if tok := extractBearer(r.Header.Get("Authorization")); tok != "" && s.verifyAdminToken(tok) {
				isAdmin = true
			}
			if !isAdmin {
				devID, ok := s.resolveDeviceID(r)
				if !ok {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
					return
				}
				if devID != deviceID {
					writeJSON(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
					return
				}
			}
			s.store.mu.Lock()
			cfg := s.store.getDeviceConfigLocked(deviceID)
			s.store.mu.Unlock()
			writeJSON(w, http.StatusOK, map[string]interface{}{"device_id": deviceID, "config": cfg})
			return
		}
		if r.Method == http.MethodPut {
			if !s.requireAdmin(w, r) {
				return
			}
			var patch DeviceConfigPatch
			if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
				return
			}
			now := time.Now().UnixMilli()
			s.store.mu.Lock()
			cur := s.store.getDeviceConfigLocked(deviceID)
			next := mergeDeviceConfig(&cur, patch, now, true)
			s.store.data.DeviceConfigs[deviceID] = next
			s.store.persistLocked()
			s.store.mu.Unlock()

			pushed := s.isWsOnline(deviceID) && s.dispatchRawWs(deviceID, map[string]interface{}{
				"type":   "CONFIG_UPDATE",
				"config": next,
			})
			delivery := "next_heartbeat"
			if pushed {
				delivery = "websocket"
			}
			s.broadcastUI(map[string]interface{}{
				"type":      "DEVICE_CONFIG_UPDATED",
				"device_id": deviceID,
				"config":    next,
				"pushed":    pushed,
				"timestamp": now,
			})
			writeJSON(w, http.StatusOK, map[string]interface{}{
				"ok":        true,
				"device_id": deviceID,
				"config":    next,
				"delivery":  delivery,
			})
			return
		}
	}

	if len(parts) == 2 && parts[1] == "actions" && r.Method == http.MethodPost {
		if !s.requireAdmin(w, r) {
			return
		}
		var body struct {
			Action string `json:"action"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		act := strings.ToLower(strings.TrimSpace(body.Action))
		switch act {
		case "sync_sms", "refresh_sims", "wake_home", "reconnect", "ping":
		default:
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error":   "INVALID_ACTION",
				"message": "Allowed actions: sync_sms, refresh_sims, wake_home, reconnect, ping",
			})
			return
		}
		now := time.Now().UnixMilli()
		if s.isWsOnline(deviceID) && s.dispatchRawWs(deviceID, map[string]interface{}{
			"type":      "DEVICE_ACTION",
			"action":    act,
			"timestamp": now,
		}) {
			writeJSON(w, http.StatusOK, map[string]interface{}{
				"ok":        true,
				"device_id": deviceID,
				"action":    act,
				"delivery":  "websocket",
			})
			return
		}
		entry := DeviceAction{
			ID:        "act_" + randomHex(6),
			DeviceID:  deviceID,
			Action:    act,
			CreatedAt: now,
			ExpiresAt: now + actionTTLMs,
		}
		s.store.mu.Lock()
		s.store.data.DeviceActions = append(s.store.data.DeviceActions, entry)
		s.store.persistLocked()
		s.store.mu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]interface{}{
			"ok":        true,
			"device_id": deviceID,
			"action":    act,
			"action_id": entry.ID,
			"delivery":  "next_heartbeat",
		})
		return
	}

	writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
}
