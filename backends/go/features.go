package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/lib/pq"
)

const (
	actionTTLMs         = 120_000
	dispatchedTimeoutMs = 180_000
	idempotencyTTLMs    = 10 * 60_000
	burstWindowMs       = 3_000
	maxPendingPerDevice = 10
	maxTestTextLen      = 4000
)

var (
	sensitiveVarRe = regexp.MustCompile(`(?i)(?:^|_|-)(pin|mpin|tpin|epin|pass|password|passwd|passcode|secret|otp|cvv|cvc|token)(?:$|_|-)`)
	cgnatNet       = mustParseCIDR("100.64.0.0/10")
	ipv6UlaNet     = mustParseCIDR("fc00::/7")
)

func mustParseCIDR(cidr string) *net.IPNet {
	_, n, err := net.ParseCIDR(cidr)
	if err != nil {
		panic(err)
	}
	return n
}

// ─── Remote Device Config & Actions ──────────────────────────────────────────

type DeviceConfig struct {
	Version             int      `json:"version"`
	UpdatedAt           int64    `json:"updated_at"`
	TransportMode       string   `json:"transport_mode"`
	ExecutionMethod     string   `json:"execution_method"`
	DefaultSimSlot      int      `json:"default_sim_slot"`
	SmsForwardEnabled   bool     `json:"sms_forward_enabled"`
	SmsSenderAllowlist  []string `json:"sms_sender_allowlist"`
	RemoteDebugLogs     bool     `json:"remote_debug_logs"`
	AutoWakeAndHome     bool     `json:"auto_wake_and_home"`
	DismissAfterUssd    bool     `json:"dismiss_after_ussd"`
	KeepAwakeOnCharge   bool     `json:"keep_awake_on_charge"`
	Paused              bool     `json:"paused"`
	InterCommandDelayMs int64    `json:"inter_command_delay_ms"`
	PollActiveMs        int64    `json:"poll_active_ms"`
	PollIdleMs          int64    `json:"poll_idle_ms"`
	PollDeepMs          int64    `json:"poll_deep_ms"`
	GracePeriodMs       int64    `json:"grace_period_ms"`
	StepCooldownMs      int64    `json:"step_cooldown_ms"`
	StepInputDelayMs    int64    `json:"step_input_delay_ms"`
	Tier2TimeoutMs      int64    `json:"tier2_timeout_ms"`
	SettlingDelayMs     int64    `json:"settling_delay_ms"`
}

type DeviceConfigPatch struct {
	TransportMode       *string   `json:"transport_mode"`
	ExecutionMethod     *string   `json:"execution_method"`
	DefaultSimSlot      *int      `json:"default_sim_slot"`
	SmsForwardEnabled   *bool     `json:"sms_forward_enabled"`
	SmsSenderAllowlist  *[]string `json:"sms_sender_allowlist"`
	RemoteDebugLogs     *bool     `json:"remote_debug_logs"`
	AutoWakeAndHome     *bool     `json:"auto_wake_and_home"`
	DismissAfterUssd    *bool     `json:"dismiss_after_ussd"`
	KeepAwakeOnCharge   *bool     `json:"keep_awake_on_charge"`
	Paused              *bool     `json:"paused"`
	InterCommandDelayMs *int64    `json:"inter_command_delay_ms"`
	PollActiveMs        *int64    `json:"poll_active_ms"`
	PollIdleMs          *int64    `json:"poll_idle_ms"`
	PollDeepMs          *int64    `json:"poll_deep_ms"`
	GracePeriodMs       *int64    `json:"grace_period_ms"`
	StepCooldownMs      *int64    `json:"step_cooldown_ms"`
	StepInputDelayMs    *int64    `json:"step_input_delay_ms"`
	Tier2TimeoutMs      *int64    `json:"tier2_timeout_ms"`
	SettlingDelayMs     *int64    `json:"settling_delay_ms"`
}

type DeviceAction struct {
	ID        string `json:"id"`
	DeviceID  string `json:"device_id,omitempty"`
	Action    string `json:"action"`
	CreatedAt int64  `json:"created_at"`
	ExpiresAt int64  `json:"expires_at,omitempty"`
}

type IdempotentEntry struct {
	RequestHash string                 `json:"request_hash,omitempty"`
	InProgress  bool                   `json:"in_progress,omitempty"`
	HTTPCode    int                    `json:"http_code"`
	Body        map[string]interface{} `json:"body"`
	ExpiresAt   int64                  `json:"expires_at"`
}

type burstEntry struct {
	At     int64
	ExecID string
}

func normalizeSenderList(raw []string) []string {
	out := make([]string, 0, len(raw))
	seen := make(map[string]bool)
	for _, s := range raw {
		t := strings.TrimSpace(s)
		if t == "" {
			continue
		}
		if len(t) > 48 {
			t = t[:48]
		}
		key := strings.ToLower(t)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, t)
		if len(out) >= 32 {
			break
		}
	}
	return out
}

func matchesAllowedSender(smsSender string, allowed []string) bool {
	clean := normalizeSenderList(allowed)
	if len(clean) == 0 {
		return true
	}
	actual := strings.ToLower(strings.TrimSpace(smsSender))
	if actual == "" {
		return false
	}
	for _, entry := range clean {
		target := strings.ToLower(entry)
		if target == "*" || actual == target {
			return true
		}
	}
	return false
}

func isSensitiveVarName(name string) bool {
	return sensitiveVarRe.MatchString(strings.TrimSpace(name))
}

func redactSteps(steps []string, indices []int) []string {
	out := make([]string, len(steps))
	copy(out, steps)
	for _, idx := range indices {
		if idx >= 0 && idx < len(out) {
			out[idx] = "••••"
		}
	}
	return out
}

func csvEscapeCell(val string) string {
	s := val
	if s != "" {
		switch s[0] {
		case '=', '+', '-', '@', '\t', '\r':
			s = "'" + s
		}
	}
	if strings.ContainsAny(s, "\",\n\r") {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

func defaultDeviceConfig() DeviceConfig {
	return DeviceConfig{
		Version:             1,
		UpdatedAt:           0,
		TransportMode:       "AUTO",
		ExecutionMethod:     "AUTO",
		DefaultSimSlot:      -1,
		SmsForwardEnabled:   true,
		SmsSenderAllowlist:  []string{},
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
		if cfg.SmsSenderAllowlist == nil {
			cfg.SmsSenderAllowlist = []string{}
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
	if patch.SmsSenderAllowlist != nil {
		cfg.SmsSenderAllowlist = normalizeSenderList(*patch.SmsSenderAllowlist)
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
	// Only trust reverse-proxy headers when explicitly configured via TRUST_PROXY=1 or VERCEL=1
	if os.Getenv("TRUST_PROXY") == "1" || os.Getenv("VERCEL") == "1" {
		if fwd := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); fwd != "" {
			parts := strings.Split(fwd, ",")
			if ip := strings.TrimSpace(parts[0]); ip != "" {
				return ip
			}
		}
		if real := strings.TrimSpace(r.Header.Get("X-Real-IP")); real != "" {
			return real
		}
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

func isBlockedIP(ip net.IP, allowLocal bool) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		// Cloud metadata IPs always blocked even with ALLOW_LOCAL_WEBHOOKS=1
		if v4[0] == 169 && v4[1] == 254 && (v4[2] == 169 && v4[3] == 254 || v4[2] == 170 && v4[3] == 2) {
			return true
		}
		if allowLocal {
			return false
		}
		return v4.IsLoopback() ||
			v4.IsPrivate() ||
			v4.IsLinkLocalUnicast() ||
			v4.IsLinkLocalMulticast() ||
			v4.IsMulticast() ||
			v4.IsUnspecified() ||
			v4[0] == 0 ||
			cgnatNet.Contains(v4)
	}
	low := strings.ToLower(ip.String())
	if low == "fd00:ec2::254" {
		return true
	}
	if allowLocal {
		return false
	}
	return ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() ||
		ipv6UlaNet.Contains(ip)
}

func isBlockedWebhookHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "" {
		return true
	}
	if i := strings.IndexByte(h, '%'); i >= 0 {
		h = h[:i]
	}
	if h == "169.254.169.254" || h == "metadata.google.internal" || h == "metadata" || h == "169.254.170.2" || h == "fd00:ec2::254" {
		return true
	}
	allowLocal := os.Getenv("ALLOW_LOCAL_WEBHOOKS") == "1"
	if ip := net.ParseIP(h); ip != nil {
		return isBlockedIP(ip, allowLocal)
	}
	if allowLocal {
		return false
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return true
	}
	return false
}

func isSafeResolvedWebhookHost(host string) bool {
	if isBlockedWebhookHost(host) {
		return false
	}
	h := strings.Trim(strings.TrimSpace(host), "[]")
	if net.ParseIP(h) != nil {
		return true
	}
	ips, err := net.LookupIP(h)
	if err != nil || len(ips) == 0 {
		return false
	}
	allowLocal := os.Getenv("ALLOW_LOCAL_WEBHOOKS") == "1"
	for _, ip := range ips {
		if isBlockedIP(ip, allowLocal) {
			return false
		}
	}
	return true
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

// ─── Async Debounced Snapshot Writer (keeps global mutex off network/disk I/O) ─

func (s *FileStore) startPersistWorker() {
	s.persistCh = make(chan struct{}, 1)
	go func() {
		for range s.persistCh {
			time.Sleep(150 * time.Millisecond)
			s.writeLatestSnapshot()
		}
	}()
}

func (s *FileStore) writeLatestSnapshot() {
	s.pendingMu.Lock()
	payload := s.pendingBytes
	s.pendingBytes = nil
	s.pendingMu.Unlock()
	if len(payload) == 0 {
		return
	}
	if s.pgDB != nil {
		savePostgresSnapshot(s.pgDB, payload)
		return
	}
	tmp := fmt.Sprintf("%s.%d.tmp", s.filePath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		log.Printf("[Store] Write error: %v\n", err)
		return
	}
	if err := os.Rename(tmp, s.filePath); err != nil {
		if wErr := os.WriteFile(s.filePath, payload, 0o600); wErr != nil {
			log.Printf("[Store] Rename & fallback write error: %v / %v\n", err, wErr)
		}
		_ = os.Remove(tmp)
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
	queueMsg := "Command expired in queue before device claimed it."
	dispMsg := "Execution timed out with no final response from device."
	for i := range s.data.UssdCommands {
		c := &s.data.UssdCommands[i]
		if deviceID != "" && c.DeviceID != deviceID {
			continue
		}
		if c.Status == "queued" && c.ExpiresAt <= nowMs {
			c.Status = "timeout"
			c.UpdatedAt = nowMs
			c.Payload.Steps = redactSteps(c.Payload.Steps, c.SensitiveIndices)
			mCopy := queueMsg
			c.FinalResponse = &mCopy
			s.data.UssdLogs = append([]UssdLog{{
				ID:          "ul_" + randomHex(6),
				ExecutionID: c.ExecutionID,
				DeviceID:    c.DeviceID,
				Status:      "timeout",
				Response:    queueMsg,
				Timestamp:   nowMs,
			}}, s.data.UssdLogs...)
			changed = true
		} else if (c.Status == "dispatched" || c.Status == "running") && c.UpdatedAt+dispatchedTimeoutMs <= nowMs {
			c.Status = "timeout"
			c.UpdatedAt = nowMs
			c.Payload.Steps = redactSteps(c.Payload.Steps, c.SensitiveIndices)
			mCopy := dispMsg
			c.FinalResponse = &mCopy
			s.data.UssdLogs = append([]UssdLog{{
				ID:          "ul_" + randomHex(6),
				ExecutionID: c.ExecutionID,
				DeviceID:    c.DeviceID,
				Status:      "timeout",
				Response:    dispMsg,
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

func (s *Server) disconnectWs(deviceID string) {
	s.devMu.Lock()
	sc, ok := s.devices[deviceID]
	if ok {
		delete(s.devices, deviceID)
	}
	s.devMu.Unlock()
	if ok && sc != nil {
		_ = sc.conn.Close()
	}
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
		s.disconnectWs(deviceID)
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
			isAdmin := false
			if tok := extractBearer(r.Header.Get("Authorization")); tok != "" && s.verifyAdminJWT(tok) {
				isAdmin = true
			}
			if !isAdmin {
				devID, code, errCode := s.resolveDeviceID(r)
				if code != 0 {
					writeJSON(w, code, map[string]string{"error": errCode})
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

// ─── /api/payments/export.csv & /api/payments/:id ────────────────────────────

func (s *Server) handlePaymentsExportCSV(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if !s.requireAdmin(w, r) {
		return
	}
	rows := s.filterPayments(
		r.URL.Query().Get("status"),
		r.URL.Query().Get("method"),
		r.URL.Query().Get("q"),
		5000,
		0,
	)
	var sb strings.Builder
	sb.WriteString("timestamp,method,category,status,amount,trx_id,sender,sms_sender,sim_slot,device_id,order_id,webhook_status\n")
	for _, p := range rows {
		tsStr := ""
		if p.Timestamp > 0 {
			tsStr = time.UnixMilli(p.Timestamp).UTC().Format(time.RFC3339)
		}
		trx := ""
		if p.TrxID != nil {
			trx = *p.TrxID
		}
		smsS := ""
		if p.SmsSender != nil {
			smsS = *p.SmsSender
		}
		simStr := ""
		if p.SimSlot != nil {
			simStr = fmt.Sprintf("SIM %d", *p.SimSlot+1)
		}
		ord := ""
		if p.ClaimedReference != nil {
			ord = *p.ClaimedReference
		}
		wh := ""
		if p.WebhookStatus != nil {
			wh = *p.WebhookStatus
		}
		cells := []string{tsStr, p.Method, p.Category, p.Status, p.Amount, trx, p.Sender, smsS, simStr, p.DeviceID, ord, wh}
		for i, c := range cells {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(csvEscapeCell(c))
		}
		sb.WriteByte('\n')
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="epa-payments-%s.csv"`, time.Now().UTC().Format("2006-01-02")))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(sb.String()))
}

func (s *Server) handlePaymentSubpath(w http.ResponseWriter, r *http.Request) {
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/payments/"), "/")
	if rest == "export.csv" {
		s.handlePaymentsExportCSV(w, r)
		return
	}
	if !s.requireAdmin(w, r) {
		return
	}
	parts := strings.Split(rest, "/")
	id := parts[0]
	if id == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}

	if len(parts) == 1 && r.Method == http.MethodPatch {
		var body struct {
			Status string  `json:"status"`
			Note   *string `json:"note"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		next := strings.ToUpper(strings.TrimSpace(body.Status))
		switch next {
		case "UNUSED", "CLAIMED", "VOID", "REFUNDED":
		default:
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error":   "INVALID_STATUS",
				"message": "Allowed statuses: UNUSED, CLAIMED, VOID, REFUNDED.",
			})
			return
		}
		now := time.Now().UnixMilli()
		var updated *Payment
		s.store.mu.Lock()
		for i := range s.store.data.Payments {
			p := &s.store.data.Payments[i]
			if p.InternalID == id || p.ID == id {
				p.Status = next
				if next == "CLAIMED" {
					if p.ClaimedAt == nil {
						p.ClaimedAt = &now
					}
				} else if next == "UNUSED" {
					p.ClaimedAt = nil
					p.ClaimedReference = nil
				}
				if body.Note != nil {
					n := strings.TrimSpace(*body.Note)
					if len(n) > 256 {
						n = n[:256]
					}
					if n == "" {
						p.Note = nil
					} else {
						p.Note = &n
					}
				}
				vp := viewPayment(*p, now)
				updated = &vp
				s.store.persistLocked()
				break
			}
		}
		s.store.mu.Unlock()
		if updated == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
			return
		}
		s.broadcastUI(map[string]interface{}{
			"type":      "PAYMENT_DETECTED",
			"payment":   *updated,
			"timestamp": now,
		})
		writeJSON(w, http.StatusOK, map[string]interface{}{"ok": true, "payment": *updated})
		return
	}

	if len(parts) == 2 && parts[1] == "retry-webhook" && r.Method == http.MethodPost {
		var target *Payment
		var hookURL string
		now := time.Now().UnixMilli()
		s.store.mu.Lock()
		for i := range s.store.data.Payments {
			p := &s.store.data.Payments[i]
			if p.InternalID == id || p.ID == id {
				vp := viewPayment(*p, now)
				target = &vp
				break
			}
		}
		if target != nil {
			for _, m := range s.store.data.Methods {
				if m.Identifier == target.Method {
					hookURL = m.WebhookURL
					break
				}
			}
		}
		s.store.mu.Unlock()
		if target == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
			return
		}
		if hookURL == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "NO_WEBHOOK", "message": "No webhook URL configured for this method."})
			return
		}
		delivered := s.deliverWebhookSync(hookURL, *target)
		statusCode := http.StatusOK
		if !delivered {
			statusCode = http.StatusBadGateway
		}
		s.store.mu.Lock()
		for i := range s.store.data.Payments {
			if s.store.data.Payments[i].InternalID == target.InternalID {
				vp := viewPayment(s.store.data.Payments[i], time.Now().UnixMilli())
				target = &vp
				break
			}
		}
		s.store.mu.Unlock()
		writeJSON(w, statusCode, map[string]interface{}{"ok": delivered, "delivered": delivered, "payment": *target})
		return
	}

	writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
}
