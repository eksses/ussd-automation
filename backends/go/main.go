package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed public/*
var embeddedPublic embed.FS

const (
	engineVersion   = "2.2.0"
	onlineTTLMs     = 45_000
	commandTTLMs    = 120_000
	paymentWindowMs = 48 * 60 * 60 * 1000
	maxUssdLogs     = 500
	maxSmsLogs      = 500
	maxDeviceLogs   = 500
	maxRegexLen     = 500
)

var (
	ussdCodeRe   = regexp.MustCompile(`^[*#0-9+]{2,48}$`)
	identifierRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
	templateRe   = regexp.MustCompile(`\{\{([^}]+)\}\}`)
	amountStrRe  = regexp.MustCompile(`^\d+(?:\.\d{1,2})?$`)
	sanitizeIDRe = regexp.MustCompile(`[^a-zA-Z0-9._:@-]`)
	trxReportRe  = regexp.MustCompile(`(?i)(?:TrxID|TxnID|TXN\s*ID)[:\s]+([A-Z0-9]{4,32})`)
	feeReportRe  = regexp.MustCompile(`(?i)Fee[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)`)
	balReportRe  = regexp.MustCompile(`(?i)Balance[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)`)
	creditHintRe = regexp.MustCompile(`(?i)\b(received|cash in|credited|deposit|payment received)\b`)
	debitHintRe  = regexp.MustCompile(`(?i)\b(sent|cash out|debited|paid|send money|withdraw)\b`)
)

// ─── Config & Auth ───────────────────────────────────────────────────────────

type deviceTokenEntry struct {
	BoundDeviceID string
	Token         string
}

type Config struct {
	Port                 string
	Host                 string
	DataFile             string
	AdminUsername        string
	AdminPassword        string
	JWTSecret            string
	APIKey               string
	DeviceTokens         []deviceTokenEntry
	DeviceAuthConfigured bool
	AllowOpenDevices     bool
	IsProd               bool
	WebhookSecret        string
	CORSOrigins          []string
	UsingDevDefaults     bool
	AuthConfigured       bool
	MissingEnv           []string
}

func parseDeviceTokens(raw string) []deviceTokenEntry {
	out := make([]deviceTokenEntry, 0)
	for _, entry := range splitCSV(raw) {
		idx := strings.IndexByte(entry, ':')
		if idx > 0 && idx < len(entry)-1 {
			dev := sanitizeDeviceID(entry[:idx])
			tok := strings.TrimSpace(entry[idx+1:])
			if dev != "" && tok != "" {
				out = append(out, deviceTokenEntry{BoundDeviceID: dev, Token: tok})
				continue
			}
		}
		out = append(out, deviceTokenEntry{Token: entry})
	}
	return out
}

func loadConfig() Config {
	prod := strings.EqualFold(os.Getenv("NODE_ENV"), "production") || os.Getenv("EPA_ENV") == "production" || os.Getenv("VERCEL") == "1"
	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = "3000"
	}
	host := strings.TrimSpace(os.Getenv("HOST"))
	if host == "" {
		host = "0.0.0.0"
	}
	dataFile := strings.TrimSpace(os.Getenv("DATA_FILE"))
	if dataFile == "" {
		dataFile = filepath.Join("data", "epa-go-store.json")
	}

	adminUser := strings.TrimSpace(os.Getenv("ADMIN_USERNAME"))
	if adminUser == "" {
		adminUser = "admin"
	}
	adminPass := os.Getenv("ADMIN_PASSWORD")
	jwtSecret := strings.TrimSpace(os.Getenv("JWT_SECRET"))

	missing := make([]string, 0)
	usingDefaults := false
	if prod {
		if adminPass == "" {
			missing = append(missing, "ADMIN_PASSWORD")
		}
		if len(jwtSecret) < 16 {
			missing = append(missing, "JWT_SECRET")
		}
	} else {
		if adminPass == "" {
			adminPass = "admin123"
			usingDefaults = true
		}
		if jwtSecret == "" {
			jwtSecret = randomHex(32)
			usingDefaults = true
		}
	}

	devTokRaw := os.Getenv("DEVICE_TOKENS")
	if devTokRaw == "" {
		devTokRaw = os.Getenv("DEVICE_TOKEN")
	}
	devTokens := parseDeviceTokens(devTokRaw)
	allowOpenDevices := os.Getenv("ALLOW_OPEN_DEVICES") == "1"
	corsOrigins := splitCSV(os.Getenv("CORS_ORIGINS"))

	if usingDefaults {
		log.Println("[WARN] Running with local dev defaults (ADMIN_PASSWORD/JWT_SECRET not set). Set explicit env vars in production.")
	}
	if prod && len(devTokens) == 0 && !allowOpenDevices {
		log.Println("[WARN] DEVICE_TOKEN/DEVICE_TOKENS not set in production — device endpoints will fail closed with 503.")
	}

	return Config{
		Port:                 port,
		Host:                 host,
		DataFile:             dataFile,
		AdminUsername:        adminUser,
		AdminPassword:        adminPass,
		JWTSecret:            jwtSecret,
		APIKey:               strings.TrimSpace(os.Getenv("API_KEY")),
		DeviceTokens:         devTokens,
		DeviceAuthConfigured: len(devTokens) > 0,
		AllowOpenDevices:     allowOpenDevices,
		IsProd:               prod,
		WebhookSecret:        strings.TrimSpace(os.Getenv("WEBHOOK_SECRET")),
		CORSOrigins:          corsOrigins,
		UsingDevDefaults:     usingDefaults,
		AuthConfigured:       len(missing) == 0,
		MissingEnv:           missing,
	}
}

func splitCSV(raw string) []string {
	out := make([]string, 0)
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func safeEqual(a, b string) bool {
	ha := sha256.Sum256([]byte(a))
	hb := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ha[:], hb[:]) == 1
}

type jwtClaims struct {
	Sub string `json:"sub"`
	Jti string `json:"jti,omitempty"`
	Iat int64  `json:"iat"`
	Exp int64  `json:"exp"`
}

func signJWT(sub, secret string, ttlSec int64) (string, error) {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	now := time.Now().Unix()
	cb, err := json.Marshal(jwtClaims{Sub: sub, Jti: randomHex(8), Iat: now, Exp: now + ttlSec})
	if err != nil {
		return "", err
	}
	body := base64.RawURLEncoding.EncodeToString(cb)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(hdr + "." + body))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return hdr + "." + body + "." + sig, nil
}

func verifyJWT(token, secret string) (string, bool) {
	if token == "" || secret == "" {
		return "", false
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(parts[0] + "." + parts[1]))
	expected := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !safeEqual(parts[2], expected) {
		return "", false
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", false
	}
	var hdr struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil || hdr.Alg != "HS256" {
		return "", false
	}
	bodyBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", false
	}
	var claims jwtClaims
	if err := json.Unmarshal(bodyBytes, &claims); err != nil {
		return "", false
	}
	if claims.Sub == "" || claims.Exp <= time.Now().Unix() {
		return "", false
	}
	return claims.Sub, true
}

func extractBearer(header string) string {
	trimmed := strings.TrimSpace(header)
	if len(trimmed) >= 7 && strings.EqualFold(trimmed[:7], "Bearer ") {
		return strings.TrimSpace(trimmed[7:])
	}
	return trimmed
}

func sanitizeDeviceID(raw string) string {
	cleaned := sanitizeIDRe.ReplaceAllString(strings.TrimSpace(raw), "_")
	if len(cleaned) > 64 {
		cleaned = cleaned[:64]
	}
	return cleaned
}

// ─── Domain Models ───────────────────────────────────────────────────────────

type SimInfo struct {
	Slot    int    `json:"slot"`
	Carrier string `json:"carrier"`
	Number  string `json:"number"`
}

type DeviceRecord struct {
	DeviceID       string        `json:"device_id"`
	Status         string        `json:"status"`
	Transport      string        `json:"transport"`
	LastSeen       int64         `json:"last_seen"`
	BatteryLevel   *int          `json:"battery_level"`
	IsCharging     *bool         `json:"is_charging"`
	BatteryTempC   *float64      `json:"battery_temp_c"`
	SignalLevel    *int          `json:"signal_level"`
	IsScreenOn     *bool         `json:"is_screen_on"`
	IsLocked       *bool         `json:"is_locked"`
	IsDeviceSecure *bool         `json:"is_device_secure"`
	QueueSize      *int          `json:"queue_size"`
	ConfigVersion  *int          `json:"config_version"`
	Model          *string       `json:"model"`
	AppVersion     *string       `json:"app_version"`
	Sims           []SimInfo     `json:"sims"`
	Config         *DeviceConfig `json:"config,omitempty"`
}

type DevicePatch struct {
	Sims           []SimInfo `json:"sims"`
	BatteryLevel   *int      `json:"battery_level"`
	IsCharging     *bool     `json:"is_charging"`
	BatteryTempC   *float64  `json:"battery_temp_c"`
	SignalLevel    *int      `json:"signal_level"`
	IsScreenOn     *bool     `json:"is_screen_on"`
	IsLocked       *bool     `json:"is_locked"`
	IsDeviceSecure *bool     `json:"is_device_secure"`
	QueueSize      *int      `json:"queue_size"`
	ConfigVersion  *int      `json:"config_version"`
	Model          *string   `json:"model"`
	AppVersion     *string   `json:"app_version"`
	Transport      string    `json:"transport"`
}

type Extractor struct {
	FieldName  string `json:"field_name"`
	Regex      string `json:"regex"`
	GroupIndex int    `json:"group_index"`
}

type PaymentMethod struct {
	ID             string      `json:"id"`
	Name           string      `json:"name"`
	Identifier     string      `json:"identifier"`
	AllowedSenders []string    `json:"allowed_senders"`
	Extractors     []Extractor `json:"extractors"`
	WebhookURL     string      `json:"webhook_url"`
	Active         bool        `json:"active"`
	UpdatedAt      int64       `json:"updated_at"`
}

type UssdScript struct {
	ID             string   `json:"id"`
	MongoID        string   `json:"_id"`
	Name           string   `json:"name"`
	UssdCode       string   `json:"ussd_code"`
	Steps          []string `json:"steps"`
	SuccessPattern string   `json:"success_pattern"`
	UpdatedAt      int64    `json:"updated_at"`
}

type Payment struct {
	ID               string  `json:"id"`
	InternalID       string  `json:"internal_id"`
	DedupKey         string  `json:"dedup_key,omitempty"`
	TrxID            *string `json:"trx_id"`
	Amount           string  `json:"amount"`
	AmountMinor      int64   `json:"amount_minor"`
	Sender           string  `json:"sender"`
	SmsSender        *string `json:"sms_sender,omitempty"`
	SimSlot          *int    `json:"sim_slot,omitempty"`
	Category         string  `json:"category"`
	Method           string  `json:"method"`
	Status           string  `json:"status"`
	RawLog           string  `json:"raw_log"`
	DeviceID         string  `json:"device_id"`
	Timestamp        int64   `json:"timestamp"`
	ClaimedAt        *int64  `json:"claimed_at"`
	ClaimedReference *string `json:"claimed_reference,omitempty"`
	Note             *string `json:"note,omitempty"`
	WebhookStatus    *string `json:"webhook_status,omitempty"`
	Fee              *string `json:"fee"`
	Balance          *string `json:"balance"`
}

type SmsEntry struct {
	ID        string  `json:"id"`
	DedupKey  string  `json:"dedup_key,omitempty"`
	DeviceID  string  `json:"device_id"`
	Sender    string  `json:"sender"`
	Body      string  `json:"body"`
	SimSlot   *int    `json:"sim_slot,omitempty"`
	Timestamp int64   `json:"timestamp"`
	IsPayment bool    `json:"is_payment"`
	PaymentID *string `json:"payment_id"`
}

type UssdLog struct {
	ID          string `json:"id"`
	ExecutionID string `json:"execution_id"`
	DeviceID    string `json:"device_id"`
	Status      string `json:"status"`
	Response    string `json:"response"`
	Timestamp   int64  `json:"timestamp"`
}

type DeviceLogEntry struct {
	ID        string `json:"id"`
	DeviceID  string `json:"device_id"`
	Message   string `json:"message"`
	Timestamp int64  `json:"timestamp"`
}

type DevicePayload struct {
	ExecutionID      string   `json:"execution_id"`
	UssdCode         string   `json:"ussd_code"`
	Steps            []string `json:"steps"`
	Timeout          int      `json:"timeout"`
	SimSlot          *int     `json:"sim_slot,omitempty"`
	GracePeriodMs    *int64   `json:"grace_period_ms,omitempty"`
	StepCooldownMs   *int64   `json:"step_cooldown_ms,omitempty"`
	StepInputDelayMs *int64   `json:"step_input_delay_ms,omitempty"`
	Tier2TimeoutMs   *int64   `json:"tier2_timeout_ms,omitempty"`
	SettlingDelayMs  *int64   `json:"settling_delay_ms,omitempty"`
	ExecutionMethod  string   `json:"execution_method,omitempty"`
	ExpiresAt        int64    `json:"expires_at,omitempty"`
}

type UssdCommand struct {
	ExecutionID      string        `json:"execution_id"`
	DeviceID         string        `json:"device_id"`
	Payload          DevicePayload `json:"payload"`
	SensitiveIndices []int         `json:"sensitive_indices,omitempty"`
	SuccessPattern   string        `json:"success_pattern,omitempty"`
	Delivery         string        `json:"delivery"`
	Status           string        `json:"status"`
	CreatedAt        int64         `json:"created_at"`
	UpdatedAt        int64         `json:"updated_at"`
	ExpiresAt        int64         `json:"expires_at"`
	FinalResponse    *string       `json:"final_response"`
}

// ─── Amount & Extraction Helpers ─────────────────────────────────────────────

func normalizeTimestampMs(ts int64) int64 {
	if ts <= 0 {
		return time.Now().UnixMilli()
	}
	if ts < 1_000_000_000_000 {
		return ts * 1000
	}
	return ts
}

func parseAmountToMinor(raw string) (int64, bool) {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, ",", ""))
	if !amountStrRe.MatchString(cleaned) {
		return 0, false
	}
	parts := strings.SplitN(cleaned, ".", 2)
	whole, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || whole < 0 {
		return 0, false
	}
	fracStr := "00"
	if len(parts) == 2 {
		f := parts[1] + "00"
		fracStr = f[:2]
	}
	frac, err := strconv.ParseInt(fracStr, 10, 64)
	if err != nil {
		return 0, false
	}
	minor := whole*100 + frac
	if minor <= 0 {
		return 0, false
	}
	return minor, true
}

func formatMinor(minor int64) string {
	return fmt.Sprintf("%d.%02d", minor/100, minor%100)
}

func isValidWebhookURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	if u.User != nil {
		return false
	}
	return !isBlockedWebhookHost(u.Hostname())
}

func extractReport(rawText string) (*string, *string, *string) {
	var trx, fee, bal *string
	if m := trxReportRe.FindStringSubmatch(rawText); len(m) > 1 {
		v := strings.ToUpper(m[1])
		trx = &v
	}
	if m := feeReportRe.FindStringSubmatch(rawText); len(m) > 1 {
		v := strings.ReplaceAll(m[1], ",", "")
		fee = &v
	}
	if m := balReportRe.FindStringSubmatch(rawText); len(m) > 1 {
		v := strings.ReplaceAll(m[1], ",", "")
		bal = &v
	}
	return trx, fee, bal
}

func extractPayment(rawText, deviceID string, method PaymentMethod, source, smsSender string, simSlot *int) *Payment {
	if !method.Active || len(method.Extractors) == 0 {
		return nil
	}
	// Enforce SMS sender allowlist strictly on SMS ingest (bypass for USSD dialer responses)
	if source == "sms" && !matchesAllowedSender(smsSender, method.AllowedSenders) {
		return nil
	}
	fields := make(map[string]string)
	matched := 0
	for _, ext := range method.Extractors {
		if len(ext.Regex) == 0 || len(ext.Regex) > maxRegexLen {
			continue
		}
		re, err := regexp.Compile(ext.Regex)
		if err != nil {
			continue
		}
		caps := re.FindStringSubmatch(rawText)
		if ext.GroupIndex >= 0 && ext.GroupIndex < len(caps) {
			val := strings.TrimSpace(caps[ext.GroupIndex])
			if val != "" {
				fields[ext.FieldName] = val
				matched++
			}
		}
	}
	if matched == 0 {
		return nil
	}
	minor, ok := parseAmountToMinor(fields["amount"])
	if !ok {
		return nil
	}
	if len(method.Extractors) > 1 && matched < 2 {
		return nil
	}

	repTrx, repFee, repBal := extractReport(rawText)
	var trxID *string
	if v := strings.TrimSpace(fields["trx_id"]); v != "" {
		u := strings.ToUpper(v)
		trxID = &u
	} else if repTrx != nil {
		trxID = repTrx
	}

	sender := strings.TrimSpace(fields["sender"])
	if sender == "" {
		sender = "UNKNOWN"
	}

	cat := strings.ToUpper(strings.TrimSpace(fields["category"]))
	if cat == "" {
		switch {
		case creditHintRe.MatchString(rawText):
			cat = "CREDIT"
		case debitHintRe.MatchString(rawText):
			cat = "DEBIT"
		default:
			cat = "UNKNOWN"
		}
	}

	initialStatus := "UNUSED"
	if cat == "DEBIT" {
		initialStatus = "RECORDED"
	}

	var smsSenderPtr *string
	if source == "sms" && strings.TrimSpace(smsSender) != "" {
		s := strings.TrimSpace(smsSender)
		smsSenderPtr = &s
	}

	fee := repFee
	if v := strings.TrimSpace(fields["fee"]); v != "" {
		c := strings.ReplaceAll(v, ",", "")
		fee = &c
	}
	bal := repBal
	if v := strings.TrimSpace(fields["balance"]); v != "" {
		c := strings.ReplaceAll(v, ",", "")
		bal = &c
	}

	dedupKey := "raw:" + deviceID + ":" + sha256Hex(rawText)
	if trxID != nil && *trxID != "" {
		dedupKey = "trx:" + strings.ToLower(method.Identifier) + ":" + *trxID
	}

	return &Payment{
		ID:          randomHex(12),
		InternalID:  "pay_" + randomHex(8),
		DedupKey:    dedupKey,
		TrxID:       trxID,
		Amount:      formatMinor(minor),
		AmountMinor: minor,
		Sender:      sender,
		SmsSender:   smsSenderPtr,
		SimSlot:     simSlot,
		Category:    cat,
		Method:      strings.ToLower(method.Identifier),
		Status:      initialStatus,
		RawLog:      rawText,
		DeviceID:    deviceID,
		Timestamp:   time.Now().UnixMilli(),
		Fee:         fee,
		Balance:     bal,
	}
}

// ─── Persistent Thread-Safe Store ────────────────────────────────────────────

type storeSnapshot struct {
	Seeded        bool                       `json:"seeded"`
	Devices       map[string]DeviceRecord    `json:"devices"`
	DeviceConfigs map[string]DeviceConfig    `json:"device_configs"`
	DeviceActions []DeviceAction             `json:"device_actions"`
	Idempotency   map[string]IdempotentEntry `json:"idempotency"`
	Payments      []Payment                  `json:"payments"`
	Methods       []PaymentMethod            `json:"methods"`
	Scripts       []UssdScript               `json:"scripts"`
	UssdLogs      []UssdLog                  `json:"ussd_logs"`
	SmsLogs       []SmsEntry                 `json:"sms_logs"`
	DeviceLogs    []DeviceLogEntry           `json:"device_logs"`
	UssdCommands  []UssdCommand              `json:"ussd_commands"`
}

type FileStore struct {
	mu           sync.Mutex
	filePath     string
	storageKind  string
	pgDB         *sql.DB
	data         storeSnapshot
	smsKeys      map[string]bool
	paymentKeys  map[string]bool
	pendingMu    sync.Mutex
	pendingBytes []byte
	persistCh    chan struct{}
}

func newFileStore(filePath string) (*FileStore, error) {
	fs := &FileStore{
		filePath:    filePath,
		storageKind: "file",
		data: storeSnapshot{
			Devices:       make(map[string]DeviceRecord),
			DeviceConfigs: make(map[string]DeviceConfig),
			DeviceActions: make([]DeviceAction, 0),
			Idempotency:   make(map[string]IdempotentEntry),
			Payments:      make([]Payment, 0),
			Methods:       make([]PaymentMethod, 0),
			Scripts:       make([]UssdScript, 0),
			UssdLogs:      make([]UssdLog, 0),
			SmsLogs:       make([]SmsEntry, 0),
			DeviceLogs:    make([]DeviceLogEntry, 0),
			UssdCommands:  make([]UssdCommand, 0),
		},
		smsKeys:     make(map[string]bool),
		paymentKeys: make(map[string]bool),
	}

	if dsn := resolvePostgresDSN(); dsn != "" {
		db, raw, err := openPostgresBackend(dsn)
		if err != nil {
			return nil, fmt.Errorf("postgres init failed: %w", err)
		}
		fs.pgDB = db
		fs.storageKind = "postgres"
		if len(raw) > 0 {
			if jErr := json.Unmarshal(raw, &fs.data); jErr != nil {
				log.Printf("[Postgres] Warning: corrupt snapshot (%v), starting fresh\n", jErr)
			}
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(filePath), 0o755); err != nil {
			return nil, err
		}
		if raw, err := os.ReadFile(filePath); err == nil {
			if jErr := json.Unmarshal(raw, &fs.data); jErr != nil {
				log.Printf("[Store] Warning: corrupt data file (%v), starting fresh\n", jErr)
			}
		}
	}
	if fs.data.Devices == nil {
		fs.data.Devices = make(map[string]DeviceRecord)
	}
	if fs.data.DeviceConfigs == nil {
		fs.data.DeviceConfigs = make(map[string]DeviceConfig)
	}
	if fs.data.DeviceActions == nil {
		fs.data.DeviceActions = make([]DeviceAction, 0)
	}
	if fs.data.Idempotency == nil {
		fs.data.Idempotency = make(map[string]IdempotentEntry)
	}
	if fs.data.Payments == nil {
		fs.data.Payments = make([]Payment, 0)
	}
	if fs.data.Methods == nil {
		fs.data.Methods = make([]PaymentMethod, 0)
	}
	if fs.data.Scripts == nil {
		fs.data.Scripts = make([]UssdScript, 0)
	}
	if fs.data.UssdLogs == nil {
		fs.data.UssdLogs = make([]UssdLog, 0)
	}
	if fs.data.SmsLogs == nil {
		fs.data.SmsLogs = make([]SmsEntry, 0)
	}
	if fs.data.DeviceLogs == nil {
		fs.data.DeviceLogs = make([]DeviceLogEntry, 0)
	}
	if fs.data.UssdCommands == nil {
		fs.data.UssdCommands = make([]UssdCommand, 0)
	}

	if !fs.data.Seeded {
		now := time.Now().UnixMilli()
		if len(fs.data.Scripts) == 0 {
			id1 := randomHex(12)
			id2 := randomHex(12)
			fs.data.Scripts = []UssdScript{
				{
					ID:             id1,
					MongoID:        id1,
					Name:           "bKash Send Money",
					UssdCode:       "*247#",
					Steps:          []string{"1", "{{RECIPIENT}}", "{{AMOUNT}}", "{{REFERENCE}}", "{{PIN}}"},
					SuccessPattern: "successful",
					UpdatedAt:      now,
				},
				{
					ID:        id2,
					MongoID:   id2,
					Name:      "Balance Check",
					UssdCode:  "*121#",
					Steps:     []string{},
					UpdatedAt: now,
				},
			}
		}
		if len(fs.data.Methods) == 0 {
			fs.data.Methods = []PaymentMethod{
				{
					ID:             "bkash",
					Name:           "bKash",
					Identifier:     "bkash",
					AllowedSenders: []string{"bKash"},
					Extractors: []Extractor{
						{FieldName: "amount", Regex: `(?i)(?:received|cash in|payment received)\s+Tk\s+([\d,]+(?:\.\d{1,2})?)`, GroupIndex: 1},
						{FieldName: "trx_id", Regex: `(?i)TrxID\s+([A-Z0-9]+)`, GroupIndex: 1},
						{FieldName: "sender", Regex: `(?i)from\s+(0?1[0-9]{9}|\+?[0-9]{7,15})`, GroupIndex: 1},
					},
					Active:    true,
					UpdatedAt: now,
				},
				{
					ID:             "nagad",
					Name:           "Nagad",
					Identifier:     "nagad",
					AllowedSenders: []string{"NAGAD", "Nagad"},
					Extractors: []Extractor{
						{FieldName: "amount", Regex: `(?i)Amount:\s*Tk\s*([\d,]+(?:\.\d{1,2})?)`, GroupIndex: 1},
						{FieldName: "trx_id", Regex: `(?i)TxnID:\s*([A-Z0-9]+)`, GroupIndex: 1},
						{FieldName: "sender", Regex: `(?i)Sender:\s*(\+?[0-9]{7,15})`, GroupIndex: 1},
					},
					Active:    true,
					UpdatedAt: now,
				},
			}
		}
		fs.data.Seeded = true
		fs.startPersistWorker()
		fs.persistLocked()
	} else {
		fs.startPersistWorker()
	}

	for _, s := range fs.data.SmsLogs {
		k := s.DedupKey
		if k == "" {
			k = sha256Hex(fmt.Sprintf("%s|%s|%s|%d", s.DeviceID, s.Sender, s.Body, normalizeTimestampMs(s.Timestamp)))
		}
		fs.smsKeys[k] = true
	}
	for _, p := range fs.data.Payments {
		k := p.DedupKey
		if k == "" {
			if p.TrxID != nil && *p.TrxID != "" {
				k = "trx:" + strings.ToLower(p.Method) + ":" + strings.ToUpper(*p.TrxID)
			} else {
				k = "raw:" + p.DeviceID + ":" + sha256Hex(p.RawLog)
			}
		}
		fs.paymentKeys[k] = true
	}

	return fs, nil
}

func (s *FileStore) persistLocked() {
	b, err := json.Marshal(s.data)
	if err != nil {
		log.Printf("[Store] Marshal error: %v\n", err)
		return
	}
	// Hand off snapshot to async debounced writer so global mutex never stalls on Postgres/disk I/O
	s.pendingMu.Lock()
	s.pendingBytes = b
	s.pendingMu.Unlock()
	if s.persistCh != nil {
		select {
		case s.persistCh <- struct{}{}:
		default:
		}
		return
	}
	s.writeLatestSnapshot()
}

func viewPayment(p Payment, nowMs int64) Payment {
	out := p
	out.DedupKey = ""
	out.Timestamp = normalizeTimestampMs(p.Timestamp)
	st := strings.ToUpper(out.Status)
	if st == "SUCCESS" {
		st = "CLAIMED"
	}
	if st == "UNUSED" && nowMs-out.Timestamp > paymentWindowMs {
		st = "EXPIRED"
	}
	out.Status = st
	return out
}

func viewDevice(d DeviceRecord, wsOnline bool, nowMs int64) DeviceRecord {
	out := d
	if out.Sims == nil {
		out.Sims = make([]SimInfo, 0)
	}
	httpOnline := out.Transport == "http" && (nowMs-out.LastSeen) <= onlineTTLMs
	if wsOnline || httpOnline {
		out.Status = "online"
	} else {
		out.Status = "offline"
	}
	if wsOnline {
		out.Transport = "websocket"
	} else if out.Transport == "" {
		out.Transport = "http"
	}
	return out
}

// ─── Thread-Safe WebSocket Wrapper ───────────────────────────────────────────

type safeConn struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
}

func (sc *safeConn) writeJSON(v interface{}) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	sc.writeMu.Lock()
	defer sc.writeMu.Unlock()
	_ = sc.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return sc.conn.WriteMessage(websocket.TextMessage, b)
}

func (sc *safeConn) writePing() error {
	sc.writeMu.Lock()
	defer sc.writeMu.Unlock()
	_ = sc.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return sc.conn.WriteMessage(websocket.PingMessage, nil)
}

// ─── Server ──────────────────────────────────────────────────────────────────

type Server struct {
	cfg        Config
	store      *FileStore
	upgrader   websocket.Upgrader
	devMu      sync.RWMutex
	devices    map[string]*safeConn
	uiMu       sync.RWMutex
	dashboards map[*safeConn]bool
	httpClient *http.Client
	limiter    *rateLimiter
	burstMu    sync.Mutex
	bursts     map[string]burstEntry
}

func newServer(cfg Config, store *FileStore) *Server {
	s := &Server{
		cfg:        cfg,
		store:      store,
		devices:    make(map[string]*safeConn),
		dashboards: make(map[*safeConn]bool),
		httpClient: &http.Client{
			Timeout: 8 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		limiter:    newRateLimiter(5000),
		bursts:     make(map[string]burstEntry),
	}
	s.upgrader = websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 4096,
		CheckOrigin:     s.checkOrigin,
	}
	return s
}

func (s *Server) checkOrigin(r *http.Request) bool {
	if len(s.cfg.CORSOrigins) == 0 {
		return true
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	for _, allowed := range s.cfg.CORSOrigins {
		if allowed == "*" || allowed == origin {
			return true
		}
	}
	return false
}

func (s *Server) isWsOnline(deviceID string) bool {
	s.devMu.RLock()
	_, ok := s.devices[deviceID]
	s.devMu.RUnlock()
	return ok
}

func (s *Server) dispatchWs(deviceID string, payload DevicePayload) bool {
	s.devMu.RLock()
	sc, ok := s.devices[deviceID]
	s.devMu.RUnlock()
	if !ok {
		return false
	}
	return sc.writeJSON(payload) == nil
}

func (s *Server) broadcastUI(event map[string]interface{}) {
	s.uiMu.RLock()
	clients := make([]*safeConn, 0, len(s.dashboards))
	for sc := range s.dashboards {
		clients = append(clients, sc)
	}
	s.uiMu.RUnlock()

	for _, sc := range clients {
		_ = sc.writeJSON(event)
	}
}

func (s *Server) recordWebhookStatus(internalID, status string) {
	s.store.mu.Lock()
	for i := range s.store.data.Payments {
		if s.store.data.Payments[i].InternalID == internalID {
			st := status
			s.store.data.Payments[i].WebhookStatus = &st
			s.store.persistLocked()
			break
		}
	}
	s.store.mu.Unlock()
}

func (s *Server) deliverWebhookSync(webhookURL string, p Payment) bool {
	trimmed := strings.TrimSpace(webhookURL)
	if !isValidWebhookURL(trimmed) {
		s.recordWebhookStatus(p.InternalID, "blocked")
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil || !isSafeResolvedWebhookHost(u.Hostname()) {
		s.recordWebhookStatus(p.InternalID, "blocked_dns")
		return false
	}
	payload := map[string]interface{}{
		"event":       "payment.captured",
		"internal_id": p.InternalID,
		"trx_id":      p.TrxID,
		"amount":      p.Amount,
		"sender":      p.Sender,
		"sms_sender":  p.SmsSender,
		"sim_slot":    p.SimSlot,
		"category":    p.Category,
		"method":      p.Method,
		"status":      p.Status,
		"fee":         p.Fee,
		"balance":     p.Balance,
		"device_id":   p.DeviceID,
		"timestamp":   p.Timestamp,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	deliveryID := "wh_" + randomHex(8)
	var lastStatus string
	for attempt := 0; attempt < 2; attempt++ {
		if attempt > 0 {
			time.Sleep(1500 * time.Millisecond)
		}
		req, err := http.NewRequest(http.MethodPost, trimmed, bytes.NewReader(body))
		if err != nil {
			lastStatus = "failed"
			break
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Gateway-Event", "payment.captured")
		req.Header.Set("X-Gateway-Delivery-Id", deliveryID)
		if s.cfg.WebhookSecret != "" {
			mac := hmac.New(sha256.New, []byte(s.cfg.WebhookSecret))
			mac.Write(body)
			req.Header.Set("X-Gateway-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
		}
		resp, err := s.httpClient.Do(req)
		if err != nil {
			lastStatus = "failed"
			continue
		}
		_ = resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			s.recordWebhookStatus(p.InternalID, "delivered")
			return true
		}
		lastStatus = fmt.Sprintf("http_%d", resp.StatusCode)
		if resp.StatusCode < 500 {
			break
		}
	}
	s.recordWebhookStatus(p.InternalID, lastStatus)
	return false
}

func (s *Server) fireWebhook(webhookURL string, p Payment) {
	go s.deliverWebhookSync(webhookURL, p)
}

// ─── Auth Helpers ────────────────────────────────────────────────────────────

func (s *Server) verifyAdminJWT(token string) bool {
	if !s.cfg.AuthConfigured || token == "" {
		return false
	}
	_, ok := verifyJWT(token, s.cfg.JWTSecret)
	return ok
}

func (s *Server) requireAdmin(w http.ResponseWriter, r *http.Request) bool {
	if !s.cfg.AuthConfigured {
		writeJSON(w, http.StatusServiceUnavailable, map[string]interface{}{
			"error":   "AUTH_NOT_CONFIGURED",
			"message": "Server authentication environment variables are not configured.",
		})
		return false
	}
	if apiKey := strings.TrimSpace(r.Header.Get("X-API-Key")); apiKey != "" {
		if s.cfg.APIKey != "" && safeEqual(apiKey, s.cfg.APIKey) {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error":   "ADMIN_ONLY",
				"message": "This endpoint requires an admin JWT session; scoped merchant API keys are not permitted.",
			})
			return false
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error":   "INVALID_API_KEY",
			"message": "Invalid X-API-Key header.",
		})
		return false
	}
	authHdr := r.Header.Get("Authorization")
	if len(authHdr) >= 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
		tok := strings.TrimSpace(authHdr[7:])
		if s.verifyAdminJWT(tok) {
			return true
		}
		if s.cfg.APIKey != "" && safeEqual(tok, s.cfg.APIKey) {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error":   "ADMIN_ONLY",
				"message": "This endpoint requires an admin JWT session; scoped merchant API keys are not permitted.",
			})
			return false
		}
	}
	writeJSON(w, http.StatusUnauthorized, map[string]string{
		"error":   "UNAUTHORIZED",
		"message": "Valid admin Bearer JWT is required.",
	})
	return false
}

func (s *Server) requireMerchantOrAdmin(w http.ResponseWriter, r *http.Request) (string, bool) {
	if !s.cfg.AuthConfigured {
		writeJSON(w, http.StatusServiceUnavailable, map[string]interface{}{
			"error":   "AUTH_NOT_CONFIGURED",
			"message": "Server authentication environment variables are not configured.",
		})
		return "", false
	}
	if apiKey := strings.TrimSpace(r.Header.Get("X-API-Key")); apiKey != "" {
		if s.cfg.APIKey != "" && safeEqual(apiKey, s.cfg.APIKey) {
			return "api", true
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error":   "INVALID_API_KEY",
			"message": "Invalid X-API-Key header.",
		})
		return "", false
	}
	authHdr := r.Header.Get("Authorization")
	if len(authHdr) >= 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
		tok := strings.TrimSpace(authHdr[7:])
		if s.verifyAdminJWT(tok) {
			return "admin", true
		}
		if s.cfg.APIKey != "" && safeEqual(tok, s.cfg.APIKey) {
			return "api", true
		}
	}
	writeJSON(w, http.StatusUnauthorized, map[string]string{
		"error":   "UNAUTHORIZED",
		"message": "Valid Bearer JWT or X-API-Key is required.",
	})
	return "", false
}

func (s *Server) resolveDeviceID(r *http.Request) (string, int, string) {
	token := strings.TrimSpace(r.Header.Get("X-Device-Token"))
	if token == "" {
		token = extractBearer(r.Header.Get("Authorization"))
	}
	if token == "" {
		token = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	explicitID := sanitizeDeviceID(r.Header.Get("X-Device-Id"))
	if explicitID == "" {
		explicitID = sanitizeDeviceID(r.URL.Query().Get("device_id"))
	}

	if len(s.cfg.DeviceTokens) > 0 {
		if token == "" {
			return "", http.StatusUnauthorized, "INVALID_DEVICE_TOKEN"
		}
		var matched *deviceTokenEntry
		for i := range s.cfg.DeviceTokens {
			if safeEqual(token, s.cfg.DeviceTokens[i].Token) {
				matched = &s.cfg.DeviceTokens[i]
				break
			}
		}
		if matched == nil {
			return "", http.StatusUnauthorized, "INVALID_DEVICE_TOKEN"
		}
		if matched.BoundDeviceID != "" {
			if explicitID != "" && explicitID != matched.BoundDeviceID {
				return "", http.StatusForbidden, "DEVICE_ID_MISMATCH"
			}
			return matched.BoundDeviceID, 0, ""
		}
		if explicitID != "" {
			return explicitID, 0, ""
		}
		return "device_" + sha256Hex(token)[:8], 0, ""
	}

	// Fail closed in production when DEVICE_TOKEN(S) is unset unless ALLOW_OPEN_DEVICES=1
	if s.cfg.IsProd && !s.cfg.AllowOpenDevices {
		return "", http.StatusServiceUnavailable, "DEVICE_AUTH_NOT_CONFIGURED"
	}

	if explicitID != "" {
		return explicitID, 0, ""
	}
	if cleanTok := sanitizeDeviceID(token); cleanTok != "" {
		return cleanTok, 0, ""
	}
	return "device_" + randomHex(3), 0, ""
}

// ─── Shared Ingestion Helpers ────────────────────────────────────────────────

func (s *Server) upsertDevice(deviceID string, patch DevicePatch) DeviceRecord {
	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	rec, exists := s.store.data.Devices[deviceID]
	if !exists {
		rec = DeviceRecord{DeviceID: deviceID, Sims: make([]SimInfo, 0)}
	}
	if patch.Sims != nil {
		cleanSims := make([]SimInfo, 0, len(patch.Sims))
		for _, sim := range patch.Sims {
			carrier := sim.Carrier
			if carrier == "" {
				carrier = "Unknown"
			}
			cleanSims = append(cleanSims, SimInfo{Slot: sim.Slot, Carrier: carrier, Number: sim.Number})
		}
		rec.Sims = cleanSims
	}
	if patch.BatteryLevel != nil {
		v := *patch.BatteryLevel
		if v < 0 {
			v = 0
		} else if v > 100 {
			v = 100
		}
		rec.BatteryLevel = &v
	}
	if patch.IsCharging != nil {
		v := *patch.IsCharging
		rec.IsCharging = &v
	}
	if patch.BatteryTempC != nil {
		v := *patch.BatteryTempC
		if v < -20 {
			v = -20
		} else if v > 100 {
			v = 100
		}
		rec.BatteryTempC = &v
	}
	if patch.SignalLevel != nil {
		v := *patch.SignalLevel
		if v < 0 {
			v = 0
		} else if v > 4 {
			v = 4
		}
		rec.SignalLevel = &v
	}
	if patch.IsScreenOn != nil {
		v := *patch.IsScreenOn
		rec.IsScreenOn = &v
	}
	if patch.IsLocked != nil {
		v := *patch.IsLocked
		rec.IsLocked = &v
	}
	if patch.IsDeviceSecure != nil {
		v := *patch.IsDeviceSecure
		rec.IsDeviceSecure = &v
	}
	if patch.QueueSize != nil {
		v := *patch.QueueSize
		if v < 0 {
			v = 0
		}
		rec.QueueSize = &v
	}
	if patch.ConfigVersion != nil {
		v := *patch.ConfigVersion
		if v < 0 {
			v = 0
		}
		rec.ConfigVersion = &v
	}
	if patch.Model != nil && strings.TrimSpace(*patch.Model) != "" {
		v := strings.TrimSpace(*patch.Model)
		rec.Model = &v
	}
	if patch.AppVersion != nil && strings.TrimSpace(*patch.AppVersion) != "" {
		v := strings.TrimSpace(*patch.AppVersion)
		rec.AppVersion = &v
	}
	if patch.Transport == "websocket" || patch.Transport == "http" {
		rec.Transport = patch.Transport
	}
	rec.LastSeen = now
	s.store.data.Devices[deviceID] = rec
	s.store.persistLocked()
	s.store.mu.Unlock()

	return viewDevice(rec, s.isWsOnline(deviceID), now)
}

type incomingSms struct {
	Sender    string `json:"sender"`
	Body      string `json:"body"`
	SimSlot   *int   `json:"sim_slot"`
	Timestamp int64  `json:"timestamp"`
}

func cleanSimSlot(slot *int) *int {
	if slot == nil || *slot < 0 || *slot > 3 {
		return nil
	}
	v := *slot
	return &v
}

func (s *Server) ingestSMS(deviceID string, list []incomingSms) (int, int, int) {
	inserted := 0
	dups := 0
	payCount := 0
	type webhookJob struct {
		url string
		pay Payment
	}
	webhooks := make([]webhookJob, 0)
	events := make([]map[string]interface{}, 0)

	s.store.mu.Lock()
	methods := make([]PaymentMethod, len(s.store.data.Methods))
	copy(methods, s.store.data.Methods)

	dirty := false
	for _, raw := range list {
		body := strings.TrimSpace(raw.Body)
		if body == "" {
			continue
		}
		sender := strings.TrimSpace(raw.Sender)
		if sender == "" {
			sender = "Unknown"
		}
		simSlot := cleanSimSlot(raw.SimSlot)
		ts := normalizeTimestampMs(raw.Timestamp)
		smsKey := sha256Hex(fmt.Sprintf("%s|%s|%s|%d", deviceID, sender, body, ts))
		if s.store.smsKeys[smsKey] {
			dups++
			continue
		}

		var matchedPay *Payment
		var matchedHook string
		for _, m := range methods {
			if p := extractPayment(body, deviceID, m, "sms", sender, simSlot); p != nil {
				now := time.Now().UnixMilli()
				if ts > 0 && ts < now {
					p.Timestamp = ts
				}
				matchedPay = p
				matchedHook = m.WebhookURL
				break
			}
		}

		var payID *string
		if matchedPay != nil {
			id := matchedPay.InternalID
			payID = &id
		}

		entry := SmsEntry{
			ID:        randomHex(12),
			DedupKey:  smsKey,
			DeviceID:  deviceID,
			Sender:    sender,
			Body:      body,
			SimSlot:   simSlot,
			Timestamp: ts,
			IsPayment: matchedPay != nil,
			PaymentID: payID,
		}
		s.store.smsKeys[smsKey] = true
		s.store.data.SmsLogs = append([]SmsEntry{entry}, s.store.data.SmsLogs...)
		if len(s.store.data.SmsLogs) > maxSmsLogs {
			s.store.data.SmsLogs = s.store.data.SmsLogs[:maxSmsLogs]
		}
		inserted++
		dirty = true

		events = append(events, map[string]interface{}{
			"type":       "DEVICE_SMS",
			"device_id":  deviceID,
			"sender":     sender,
			"body":       body,
			"sim_slot":   simSlot,
			"timestamp":  ts,
			"is_payment": matchedPay != nil,
		})

		if matchedPay != nil && !s.store.paymentKeys[matchedPay.DedupKey] {
			s.store.paymentKeys[matchedPay.DedupKey] = true
			s.store.data.Payments = append([]Payment{*matchedPay}, s.store.data.Payments...)
			payCount++
			cleanPay := viewPayment(*matchedPay, time.Now().UnixMilli())
			events = append(events, map[string]interface{}{
				"type":      "PAYMENT_DETECTED",
				"payment":   cleanPay,
				"timestamp": time.Now().UnixMilli(),
			})
			// Never dispatch payment.captured webhook for outgoing DEBIT records
			if matchedHook != "" && cleanPay.Status == "UNUSED" && cleanPay.Category != "DEBIT" {
				webhooks = append(webhooks, webhookJob{url: matchedHook, pay: cleanPay})
			}
		}
	}
	if dirty {
		s.store.persistLocked()
	}
	s.store.mu.Unlock()

	for _, ev := range events {
		s.broadcastUI(ev)
	}
	for _, job := range webhooks {
		s.fireWebhook(job.url, job.pay)
	}
	return inserted, dups, payCount
}

func isTerminalUssdStatus(st string) bool {
	switch st {
	case "success", "success_forced", "failed", "error", "timeout", "cancelled":
		return true
	}
	return false
}

func (s *Server) ingestUssdResponse(deviceID, execID, status, response string, ts int64) (*Payment, string) {
	execID = strings.TrimSpace(execID)
	status = strings.ToLower(strings.TrimSpace(status))
	if execID == "" || status == "" {
		return nil, "INVALID_PAYLOAD"
	}
	now := normalizeTimestampMs(ts)
	if status == "heartbeat" {
		s.upsertDevice(deviceID, DevicePatch{})
		return nil, ""
	}

	var savedPay *Payment
	var hookURL string

	s.store.mu.Lock()
	cmdIdx := -1
	for i := range s.store.data.UssdCommands {
		if s.store.data.UssdCommands[i].ExecutionID == execID {
			cmdIdx = i
			break
		}
	}
	if cmdIdx < 0 {
		s.store.mu.Unlock()
		return nil, "NOT_FOUND"
	}
	cmd := &s.store.data.UssdCommands[cmdIdx]
	if cmd.DeviceID != deviceID {
		s.store.mu.Unlock()
		return nil, "DEVICE_MISMATCH"
	}
	if isTerminalUssdStatus(cmd.Status) {
		s.store.mu.Unlock()
		return nil, "ALREADY_TERMINAL"
	}

	if (status == "success" || status == "success_forced") && cmd.SuccessPattern != "" && response != "" {
		matched := false
		if re, err := regexp.Compile("(?i)" + cmd.SuccessPattern); err == nil {
			matched = re.MatchString(response)
		} else {
			matched = strings.Contains(strings.ToLower(response), strings.ToLower(cmd.SuccessPattern))
		}
		if !matched {
			status = "failed"
		}
	}

	cmd.Status = status
	cmd.UpdatedAt = now
	if isTerminalUssdStatus(status) {
		cmd.Payload.Steps = redactSteps(cmd.Payload.Steps, cmd.SensitiveIndices)
		rCopy := response
		cmd.FinalResponse = &rCopy
	}

	logEntry := UssdLog{
		ID:          randomHex(12),
		ExecutionID: execID,
		DeviceID:    deviceID,
		Status:      status,
		Response:    response,
		Timestamp:   now,
	}
	s.store.data.UssdLogs = append([]UssdLog{logEntry}, s.store.data.UssdLogs...)
	if len(s.store.data.UssdLogs) > maxUssdLogs {
		s.store.data.UssdLogs = s.store.data.UssdLogs[:maxUssdLogs]
	}

	if status == "success" || status == "success_forced" {
		for _, m := range s.store.data.Methods {
			if p := extractPayment(response, deviceID, m, "ussd", "", nil); p != nil {
				if !s.store.paymentKeys[p.DedupKey] {
					s.store.paymentKeys[p.DedupKey] = true
					s.store.data.Payments = append([]Payment{*p}, s.store.data.Payments...)
					cp := viewPayment(*p, time.Now().UnixMilli())
					savedPay = &cp
					if cp.Status == "UNUSED" && cp.Category != "DEBIT" {
						hookURL = m.WebhookURL
					}
				}
				break
			}
		}
	}
	s.store.persistLocked()
	s.store.mu.Unlock()

	s.broadcastUI(map[string]interface{}{
		"type":         "USSD_RESULT",
		"device_id":    deviceID,
		"execution_id": execID,
		"status":       status,
		"response":     response,
		"timestamp":    now,
	})
	if savedPay != nil {
		s.broadcastUI(map[string]interface{}{
			"type":      "PAYMENT_DETECTED",
			"payment":   *savedPay,
			"timestamp": time.Now().UnixMilli(),
		})
		if hookURL != "" {
			s.fireWebhook(hookURL, *savedPay)
		}
	}
	return savedPay, ""
}

func (s *Server) requeuePending(execID string, origSteps []string) {
	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	for i := range s.store.data.UssdCommands {
		c := &s.store.data.UssdCommands[i]
		if c.ExecutionID == execID && c.Status == "dispatched" {
			c.Status = "queued"
			c.Delivery = "http_poll"
			c.UpdatedAt = now
			if origSteps != nil {
				cp := make([]string, len(origSteps))
				copy(cp, origSteps)
				c.Payload.Steps = cp
			}
			s.store.persistLocked()
			break
		}
	}
	s.store.mu.Unlock()
}

func (s *Server) claimPending(deviceID string, limit int) []DevicePayload {
	now := time.Now().UnixMilli()
	claimed := make([]DevicePayload, 0)

	s.store.mu.Lock()
	s.store.expireStaleLocked(deviceID, now)
	dirty := false
	type idxTime struct {
		idx int
		ts  int64
	}
	eligible := make([]idxTime, 0)

	for i := range s.store.data.UssdCommands {
		cmd := &s.store.data.UssdCommands[i]
		if cmd.DeviceID == deviceID && cmd.Status == "queued" {
			eligible = append(eligible, idxTime{idx: i, ts: cmd.CreatedAt})
		}
	}

	sort.Slice(eligible, func(i, j int) bool { return eligible[i].ts < eligible[j].ts })
	for i := 0; i < len(eligible) && i < limit; i++ {
		cmd := &s.store.data.UssdCommands[eligible[i].idx]
		wire := cmd.Payload
		wireSteps := make([]string, len(cmd.Payload.Steps))
		copy(wireSteps, cmd.Payload.Steps)
		wire.Steps = wireSteps
		cmd.Status = "dispatched"
		cmd.UpdatedAt = now
		// Scrub PIN/secret steps from stored snapshot immediately after device claims command
		cmd.Payload.Steps = redactSteps(cmd.Payload.Steps, cmd.SensitiveIndices)
		claimed = append(claimed, wire)
		dirty = true
	}

	if dirty {
		s.store.persistLocked()
	}
	s.store.mu.Unlock()
	return claimed
}

func (s *Server) listDevicesSnapshot() []DeviceRecord {
	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	out := make([]DeviceRecord, 0, len(s.store.data.Devices))
	for _, d := range s.store.data.Devices {
		vd := viewDevice(d, s.isWsOnline(d.DeviceID), now)
		cfg := s.store.getDeviceConfigLocked(d.DeviceID)
		vd.Config = &cfg
		out = append(out, vd)
	}
	s.store.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if out[i].Status != out[j].Status {
			return out[i].Status == "online"
		}
		return out[i].LastSeen > out[j].LastSeen
	})
	return out
}

// ─── WebSocket Handlers ──────────────────────────────────────────────────────

func (s *Server) handleDeviceWS(w http.ResponseWriter, r *http.Request) {
	deviceID, errStatus, errCode := s.resolveDeviceID(r)
	if errStatus != 0 {
		http.Error(w, errCode, errStatus)
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println("[WS] Device upgrade error:", err)
		return
	}
	conn.SetReadLimit(1024 * 1024)
	sc := &safeConn{conn: conn}

	s.devMu.Lock()
	prev := s.devices[deviceID]
	s.devices[deviceID] = sc
	s.devMu.Unlock()
	if prev != nil && prev != sc {
		_ = prev.conn.Close()
	}

	dev := s.upsertDevice(deviceID, DevicePatch{Transport: "websocket"})
	log.Printf("[+] Device connected: %s\n", deviceID)
	s.broadcastUI(map[string]interface{}{
		"type":      "DEVICE_STATUS",
		"device_id": deviceID,
		"status":    "online",
		"device":    dev,
		"timestamp": time.Now().UnixMilli(),
	})

	s.store.mu.Lock()
	initCfg := s.store.getDeviceConfigLocked(deviceID)
	initActions := s.store.drainActionsLocked(deviceID, time.Now().UnixMilli())
	s.store.mu.Unlock()
	_ = sc.writeJSON(map[string]interface{}{"type": "CONFIG_UPDATE", "config": initCfg})
	for _, act := range initActions {
		_ = sc.writeJSON(map[string]interface{}{"type": "DEVICE_ACTION", "action": act.Action, "timestamp": act.CreatedAt})
	}
	if !initCfg.Paused {
		for i := 0; i < 5; i++ {
			batch := s.claimPending(deviceID, 1)
			if len(batch) == 0 {
				break
			}
			cmd := batch[0]
			if err := sc.writeJSON(cmd); err != nil {
				s.requeuePending(cmd.ExecutionID, cmd.Steps)
				break
			}
		}
	}

	defer func() {
		s.devMu.Lock()
		isCurrent := s.devices[deviceID] == sc
		if isCurrent {
			delete(s.devices, deviceID)
		}
		s.devMu.Unlock()
		_ = conn.Close()
		if isCurrent {
			log.Printf("[-] Device disconnected: %s\n", deviceID)
			s.store.mu.Lock()
			_, stillExists := s.store.data.Devices[deviceID]
			s.store.mu.Unlock()
			if !stillExists {
				return
			}
			d := s.upsertDevice(deviceID, DevicePatch{})
			s.broadcastUI(map[string]interface{}{
				"type":      "DEVICE_STATUS",
				"device_id": deviceID,
				"status":    "offline",
				"device":    d,
				"timestamp": time.Now().UnixMilli(),
			})
		}
	}()

	for {
		_, msg, err := conn.ReadMessage()
		if err != nil {
			break
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(msg, &raw); err != nil {
			continue
		}
		var msgType string
		if tRaw, ok := raw["type"]; ok {
			_ = json.Unmarshal(tRaw, &msgType)
		}
		msgType = strings.ToUpper(strings.TrimSpace(msgType))
		_, hasExec := raw["execution_id"]
		_, hasStat := raw["status"]
		isResp := msgType == "USSD_RESPONSE" || (hasExec && hasStat)
		if isResp {
			if ok, _, _ := s.limiter.allow("ws_resp:"+deviceID, 120, 10_000); !ok {
				continue
			}
		} else {
			if ok, _, _ := s.limiter.allow("ws:"+deviceID, 80, 10_000); !ok {
				continue
			}
		}

		switch msgType {
		case "DEVICE_INFO", "HEARTBEAT":
			var patch DevicePatch
			if err := json.Unmarshal(msg, &patch); err == nil {
				patch.Transport = "websocket"
				updated := s.upsertDevice(deviceID, patch)
				if patch.Sims != nil {
					s.broadcastUI(map[string]interface{}{
						"type":      "DEVICE_SIMS",
						"device_id": deviceID,
						"sims":      updated.Sims,
						"timestamp": time.Now().UnixMilli(),
					})
				}
				s.broadcastUI(map[string]interface{}{
					"type":      "DEVICE_STATUS",
					"device_id": deviceID,
					"status":    "online",
					"device":    updated,
					"timestamp": time.Now().UnixMilli(),
				})
			}
		case "DEVICE_SMS":
			var sms incomingSms
			if err := json.Unmarshal(msg, &sms); err == nil {
				s.ingestSMS(deviceID, []incomingSms{sms})
			}
		case "DEVICE_SMS_BATCH":
			var batch struct {
				Messages []incomingSms `json:"messages"`
			}
			if err := json.Unmarshal(msg, &batch); err == nil {
				if len(batch.Messages) > 100 {
					batch.Messages = batch.Messages[:100]
				}
				s.ingestSMS(deviceID, batch.Messages)
			}
		case "DEVICE_LOG":
			var dl struct {
				Message   string `json:"message"`
				Timestamp int64  `json:"timestamp"`
			}
			if err := json.Unmarshal(msg, &dl); err == nil && dl.Message != "" {
				s.appendDeviceLogs(deviceID, []string{dl.Message}, dl.Timestamp)
			}
		default:
			var ur struct {
				ExecutionID string `json:"execution_id"`
				Status      string `json:"status"`
				Response    string `json:"response"`
				Timestamp   int64  `json:"timestamp"`
			}
			if err := json.Unmarshal(msg, &ur); err == nil && ur.ExecutionID != "" && ur.Status != "" {
				s.ingestUssdResponse(deviceID, ur.ExecutionID, ur.Status, ur.Response, ur.Timestamp)
			}
		}
	}
}

func (s *Server) handleDashboardWS(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if token == "" {
		token = extractBearer(r.Header.Get("Authorization"))
	}
	if !s.verifyAdminJWT(token) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	s.uiMu.RLock()
	uiCount := len(s.dashboards)
	s.uiMu.RUnlock()
	if uiCount >= 100 {
		http.Error(w, "Too many dashboard sockets", http.StatusServiceUnavailable)
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	sc := &safeConn{conn: conn}
	s.uiMu.Lock()
	s.dashboards[sc] = true
	s.uiMu.Unlock()

	defer func() {
		s.uiMu.Lock()
		delete(s.dashboards, sc)
		s.uiMu.Unlock()
		_ = conn.Close()
	}()

	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			break
		}
	}
}

func (s *Server) appendDeviceLogs(deviceID string, lines []string, ts int64) {
	now := normalizeTimestampMs(ts)
	events := make([]map[string]interface{}, 0, len(lines))
	s.store.mu.Lock()
	for _, line := range lines {
		if line == "" {
			continue
		}
		if len(line) > 2000 {
			line = line[:2000]
		}
		s.store.data.DeviceLogs = append([]DeviceLogEntry{{
			ID:        randomHex(12),
			DeviceID:  deviceID,
			Message:   line,
			Timestamp: now,
		}}, s.store.data.DeviceLogs...)
		events = append(events, map[string]interface{}{
			"type":      "DEVICE_LOG",
			"device_id": deviceID,
			"message":   line,
			"timestamp": now,
		})
	}
	if len(s.store.data.DeviceLogs) > maxDeviceLogs {
		s.store.data.DeviceLogs = s.store.data.DeviceLogs[:maxDeviceLogs]
	}
	s.store.persistLocked()
	s.store.mu.Unlock()
	for _, ev := range events {
		s.broadcastUI(ev)
	}
}

// ─── HTTP Helpers & Middleware ───────────────────────────────────────────────

func writeJSON(w http.ResponseWriter, status int, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func (s *Server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if len(s.cfg.CORSOrigins) == 0 {
			if origin != "" {
				w.Header().Set("Access-Control-Allow-Origin", origin)
			} else {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			}
		} else {
			for _, allowed := range s.cfg.CORSOrigins {
				if allowed == "*" || allowed == origin {
					w.Header().Set("Access-Control-Allow-Origin", origin)
					break
				}
			}
		}
		w.Header().Set("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-API-Key, X-Device-Token, X-Device-Id, Idempotency-Key")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ─── REST Handlers ───────────────────────────────────────────────────────────

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":                     s.cfg.AuthConfigured,
		"engine":                 "go",
		"version":                engineVersion,
		"realtime":               "websocket",
		"storage":                s.store.storageKind,
		"auth_configured":        s.cfg.AuthConfigured,
		"device_auth_configured": s.cfg.DeviceAuthConfigured,
		"timestamp":              time.Now().UnixMilli(),
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if !s.checkRateLimit(w, "login:"+clientIP(r), 15, 60_000) {
		return
	}
	if !s.cfg.AuthConfigured {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error":   "AUTH_NOT_CONFIGURED",
			"message": "Server authentication environment variables are not configured.",
		})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
		return
	}
	u := strings.ToLower(strings.TrimSpace(body.Username))
	if u != "" && body.Password != "" && safeEqual(u, strings.ToLower(s.cfg.AdminUsername)) && safeEqual(body.Password, s.cfg.AdminPassword) {
		const ttl = 7 * 24 * 60 * 60
		tok, err := signJWT(s.cfg.AdminUsername, s.cfg.JWTSecret, ttl)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "TOKEN_ERROR"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"token":      tok,
			"username":   s.cfg.AdminUsername,
			"expires_in": ttl,
		})
		return
	}
	writeJSON(w, http.StatusUnauthorized, map[string]string{
		"error":   "INVALID_CREDENTIALS",
		"message": "Invalid username or password.",
	})
}

func (s *Server) credentialsPayload() map[string]interface{} {
	var apiKeyVal interface{}
	if s.cfg.APIKey != "" {
		apiKeyVal = s.cfg.APIKey
	}
	return map[string]interface{}{
		"apiKey":                   apiKeyVal,
		"apiKeyConfigured":         s.cfg.APIKey != "",
		"webhookSigningConfigured": s.cfg.WebhookSecret != "",
		"deviceAuthConfigured":     len(s.cfg.DeviceTokens) > 0,
	}
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	now := time.Now().UnixMilli()
	devices := s.listDevicesSnapshot()

	s.store.mu.Lock()
	s.store.expireStaleLocked("", now)
	payments := make([]Payment, 0, len(s.store.data.Payments))
	for i, p := range s.store.data.Payments {
		if i >= 200 {
			break
		}
		payments = append(payments, viewPayment(p, now))
	}
	scripts := append(make([]UssdScript, 0, len(s.store.data.Scripts)), s.store.data.Scripts...)
	methods := append(make([]PaymentMethod, 0, len(s.store.data.Methods)), s.store.data.Methods...)
	ussdLimit := minInt(200, len(s.store.data.UssdLogs))
	ussdLogs := append(make([]UssdLog, 0, ussdLimit), s.store.data.UssdLogs[:ussdLimit]...)
	smsLimit := minInt(100, len(s.store.data.SmsLogs))
	smsLogs := make([]SmsEntry, 0, smsLimit)
	for i := 0; i < smsLimit; i++ {
		e := s.store.data.SmsLogs[i]
		e.DedupKey = ""
		smsLogs = append(smsLogs, e)
	}
	logLimit := minInt(200, len(s.store.data.DeviceLogs))
	devLogs := append(make([]DeviceLogEntry, 0, logLimit), s.store.data.DeviceLogs[:logLimit]...)
	s.store.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"server_time": now,
		"engine":      "go",
		"version":     engineVersion,
		"realtime":    "websocket",
		"storage":     s.store.storageKind,
		"devices":     devices,
		"payments":    payments,
		"scripts":     scripts,
		"methods":     methods,
		"ussd_logs":   ussdLogs,
		"sms_logs":    smsLogs,
		"device_logs": devLogs,
		"credentials": s.credentialsPayload(),
	})
}

func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if _, ok := s.requireMerchantOrAdmin(w, r); !ok {
		return
	}
	devs := s.listDevicesSnapshot()
	sims := make(map[string][]SimInfo, len(devs))
	for _, d := range devs {
		sims[d.DeviceID] = d.Sims
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"devices": devs,
		"sims":    sims,
	})
}

func (s *Server) handleDeviceHeartbeat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	devID, errStatus, errCode := s.resolveDeviceID(r)
	if errStatus != 0 {
		writeJSON(w, errStatus, map[string]string{"error": errCode})
		return
	}
	var patch DevicePatch
	_ = json.NewDecoder(r.Body).Decode(&patch)
	if s.isWsOnline(devID) {
		patch.Transport = "websocket"
	} else {
		patch.Transport = "http"
	}
	dev := s.upsertDevice(devID, patch)
	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	cfg := s.store.getDeviceConfigLocked(devID)
	actions := s.store.drainActionsLocked(devID, now)
	s.store.mu.Unlock()
	dev.Config = &cfg

	s.broadcastUI(map[string]interface{}{
		"type":      "DEVICE_STATUS",
		"device_id": devID,
		"status":    dev.Status,
		"device":    dev,
		"timestamp": now,
	})
	resp := map[string]interface{}{
		"ok":             true,
		"device_id":      devID,
		"server_time":    now,
		"config_version": cfg.Version,
		"actions":        actions,
	}
	clientVer := 0
	if patch.ConfigVersion != nil {
		clientVer = *patch.ConfigVersion
	} else if qv := strings.TrimSpace(r.URL.Query().Get("config_version")); qv != "" {
		if n, err := strconv.Atoi(qv); err == nil {
			clientVer = n
		}
	}
	if clientVer < cfg.Version {
		resp["config"] = cfg
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePending(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	devID, errStatus, errCode := s.resolveDeviceID(r)
	if errStatus != 0 {
		writeJSON(w, errStatus, map[string]string{"error": errCode})
		return
	}
	if !s.checkRateLimit(w, "dev:"+devID, 180, 60_000) {
		return
	}
	transport := "http"
	if s.isWsOnline(devID) {
		transport = "websocket"
	}
	s.upsertDevice(devID, DevicePatch{Transport: transport})
	s.store.mu.Lock()
	paused := s.store.getDeviceConfigLocked(devID).Paused
	s.store.mu.Unlock()
	if paused {
		writeJSON(w, http.StatusOK, make([]DevicePayload, 0))
		return
	}
	writeJSON(w, http.StatusOK, s.claimPending(devID, 5))
}

func (s *Server) handleUssdResponse(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	devID, errStatus, errCode := s.resolveDeviceID(r)
	if errStatus != 0 {
		writeJSON(w, errStatus, map[string]string{"error": errCode})
		return
	}
	var body struct {
		ExecutionID string `json:"execution_id"`
		Status      string `json:"status"`
		Response    string `json:"response"`
		Timestamp   int64  `json:"timestamp"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
		return
	}
	s.upsertDevice(devID, DevicePatch{})
	pay, reason := s.ingestUssdResponse(devID, body.ExecutionID, body.Status, body.Response, body.Timestamp)
	switch reason {
	case "INVALID_PAYLOAD":
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_PAYLOAD", "message": "execution_id and status are required."})
		return
	case "DEVICE_MISMATCH":
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN", "message": "Execution belongs to a different device."})
		return
	case "NOT_FOUND":
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND", "message": "Unknown execution_id."})
		return
	case "ALREADY_TERMINAL":
		writeJSON(w, http.StatusOK, map[string]interface{}{"success": true, "ignored": true, "payment_extracted": false, "payment_id": nil})
		return
	}
	var payID interface{}
	if pay != nil {
		payID = pay.InternalID
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"success":           true,
		"payment_extracted": pay != nil,
		"payment_id":        payID,
	})
}

func (s *Server) handleDeviceSms(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	devID, errStatus, errCode := s.resolveDeviceID(r)
	if errStatus != 0 {
		writeJSON(w, errStatus, map[string]string{"error": errCode})
		return
	}
	var body struct {
		Messages  []incomingSms `json:"messages"`
		Sender    string        `json:"sender"`
		Body      string        `json:"body"`
		SimSlot   *int          `json:"sim_slot"`
		Timestamp int64         `json:"timestamp"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
		return
	}
	list := body.Messages
	if list == nil {
		list = []incomingSms{{Sender: body.Sender, Body: body.Body, SimSlot: body.SimSlot, Timestamp: body.Timestamp}}
	}
	if len(list) > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "BATCH_TOO_LARGE", "message": "Max 100 SMS per request."})
		return
	}
	s.upsertDevice(devID, DevicePatch{})
	ins, dups, pays := s.ingestSMS(devID, list)
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"success":            true,
		"inserted":           ins,
		"duplicates":         dups,
		"payments_extracted": pays,
	})
}

func (s *Server) handleDeviceLogs(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		if !s.requireAdmin(w, r) {
			return
		}
		s.store.mu.Lock()
		n := minInt(200, len(s.store.data.DeviceLogs))
		out := append(make([]DeviceLogEntry, 0, n), s.store.data.DeviceLogs[:n]...)
		s.store.mu.Unlock()
		writeJSON(w, http.StatusOK, out)
	case http.MethodPost:
		devID, errStatus, errCode := s.resolveDeviceID(r)
		if errStatus != 0 {
			writeJSON(w, errStatus, map[string]string{"error": errCode})
			return
		}
		var body struct {
			Message   string            `json:"message"`
			Messages  []json.RawMessage `json:"messages"`
			Timestamp int64             `json:"timestamp"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		lines := make([]string, 0, len(body.Messages)+1)
		for _, rawItem := range body.Messages {
			var asStr string
			if err := json.Unmarshal(rawItem, &asStr); err == nil && asStr != "" {
				lines = append(lines, asStr)
				continue
			}
			var asObj struct {
				Message string `json:"message"`
			}
			if err := json.Unmarshal(rawItem, &asObj); err == nil && asObj.Message != "" {
				lines = append(lines, asObj.Message)
			}
		}
		if body.Message != "" {
			lines = append(lines, body.Message)
		}
		if len(lines) > 100 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "BATCH_TOO_LARGE"})
			return
		}
		s.appendDeviceLogs(devID, lines, body.Timestamp)
		writeJSON(w, http.StatusOK, map[string]interface{}{"success": true, "count": len(lines)})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
	}
}

func (s *Server) handleListSms(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	s.store.mu.Lock()
	n := minInt(100, len(s.store.data.SmsLogs))
	out := make([]SmsEntry, 0, n)
	for i := 0; i < n; i++ {
		e := s.store.data.SmsLogs[i]
		e.DedupKey = ""
		out = append(out, e)
	}
	s.store.mu.Unlock()
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleTrigger(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if _, ok := s.requireMerchantOrAdmin(w, r); !ok {
		return
	}
	if !s.checkRateLimit(w, "trigger:"+clientIP(r), 40, 60_000) {
		return
	}
	var body struct {
		DeviceID         string            `json:"device_id"`
		Device           string            `json:"device"`
		ScriptID         string            `json:"script_id"`
		UssdCode         string            `json:"ussd_code"`
		Steps            []string          `json:"steps"`
		SensitiveIndices []int             `json:"sensitive_indices"`
		SuccessPattern   string            `json:"success_pattern"`
		Variables        map[string]string `json:"variables"`
		Timeout          int               `json:"timeout"`
		SimSlot          *int              `json:"sim_slot"`
		GracePeriodMs    *int64            `json:"grace_period_ms"`
		StepCooldownMs   *int64            `json:"step_cooldown_ms"`
		StepInputDelayMs *int64            `json:"step_input_delay_ms"`
		Tier2TimeoutMs   *int64            `json:"tier2_timeout_ms"`
		SettlingDelayMs  *int64            `json:"settling_delay_ms"`
		ExecutionMethod  string            `json:"execution_method"`
		IdempotencyKey   string            `json:"idempotency_key"`
		AllowDuplicate   bool              `json:"allow_duplicate"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON", "message": err.Error()})
		return
	}

	idempKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if idempKey == "" {
		idempKey = strings.TrimSpace(body.IdempotencyKey)
	}
	if len(idempKey) > 128 {
		idempKey = idempKey[:128]
	}

	deviceID := sanitizeDeviceID(body.DeviceID)
	if deviceID == "" {
		deviceID = sanitizeDeviceID(body.Device)
	}
	if deviceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "error": "MISSING_DEVICE_ID", "message": "device_id is required."})
		return
	}

	finalUssd := strings.TrimSpace(body.UssdCode)
	rawSteps := make([]string, 0)
	for _, st := range body.Steps {
		if t := strings.TrimSpace(st); t != "" {
			rawSteps = append(rawSteps, t)
		}
	}
	successPattern := strings.TrimSpace(body.SuccessPattern)

	if body.ScriptID != "" {
		s.store.mu.Lock()
		var found *UssdScript
		for i := range s.store.data.Scripts {
			if s.store.data.Scripts[i].ID == body.ScriptID || s.store.data.Scripts[i].MongoID == body.ScriptID {
				cp := s.store.data.Scripts[i]
				found = &cp
				break
			}
		}
		s.store.mu.Unlock()
		if found == nil {
			writeJSON(w, http.StatusNotFound, map[string]interface{}{"success": false, "error": "SCRIPT_NOT_FOUND", "message": "Script not found."})
			return
		}
		finalUssd = strings.TrimSpace(found.UssdCode)
		rawSteps = make([]string, 0, len(found.Steps))
		for _, st := range found.Steps {
			if t := strings.TrimSpace(st); t != "" {
				rawSteps = append(rawSteps, t)
			}
		}
		if successPattern == "" {
			successPattern = strings.TrimSpace(found.SuccessPattern)
		}
	}

	if len(rawSteps) > 15 {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"success": false,
			"error":   "TOO_MANY_STEPS",
			"message": "Maximum 15 interactive steps allowed.",
		})
		return
	}

	// Track sensitive steps ({{PIN}}, {{PASS}}, {{OTP}}, {{SECRET}}, etc.) before interpolation
	sensMap := make(map[int]bool)
	for _, idx := range body.SensitiveIndices {
		if idx >= 0 && idx < len(rawSteps) {
			sensMap[idx] = true
		}
	}
	for idx, st := range rawSteps {
		for _, m := range templateRe.FindAllStringSubmatch(st, -1) {
			if isSensitiveVarName(m[1]) {
				sensMap[idx] = true
			}
		}
	}

	finalSteps := make([]string, len(rawSteps))
	copy(finalSteps, rawSteps)
	for k, v := range body.Variables {
		ph := "{{" + k + "}}"
		finalUssd = strings.ReplaceAll(finalUssd, ph, v)
		for i := range finalSteps {
			if strings.Contains(finalSteps[i], ph) && isSensitiveVarName(k) {
				sensMap[i] = true
			}
			finalSteps[i] = strings.ReplaceAll(finalSteps[i], ph, v)
		}
	}
	sensIndices := make([]int, 0, len(sensMap))
	for idx := range sensMap {
		sensIndices = append(sensIndices, idx)
	}
	sort.Ints(sensIndices)
	maskedSteps := redactSteps(finalSteps, sensIndices)

	combined := finalUssd + " " + strings.Join(finalSteps, " ")
	if matches := templateRe.FindAllStringSubmatch(combined, -1); len(matches) > 0 {
		seen := make(map[string]bool)
		missing := make([]string, 0)
		for _, m := range matches {
			name := strings.TrimSpace(m[1])
			if !seen[name] {
				seen[name] = true
				missing = append(missing, name)
			}
		}
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"success":           false,
			"error":             "MISSING_VARIABLES",
			"message":           "Missing values for template variables: " + strings.Join(missing, ", "),
			"missing_variables": missing,
		})
		return
	}

	if !ussdCodeRe.MatchString(finalUssd) {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"success": false,
			"error":   "INVALID_USSD_CODE",
			"message": "ussd_code must be a valid dialer code (digits, *, #, +).",
		})
		return
	}

	slotKey := ""
	if body.SimSlot != nil {
		slotKey = strconv.Itoa(*body.SimSlot)
	}
	burstFP := sha256Hex(deviceID + "|" + finalUssd + "|" + strings.Join(finalSteps, "|") + "|" + slotKey)
	now := time.Now().UnixMilli()

	// Atomic Idempotency-Key reservation BEFORE dispatch prevents concurrent TOCTOU double-dial
	reservedIdemp := false
	releaseIdemp := func() {
		if !reservedIdemp || idempKey == "" {
			return
		}
		s.store.mu.Lock()
		if cur, ok := s.store.data.Idempotency[idempKey]; ok && cur.InProgress {
			delete(s.store.data.Idempotency, idempKey)
		}
		s.store.mu.Unlock()
		reservedIdemp = false
	}
	if idempKey != "" {
		s.store.mu.Lock()
		rec, exists := s.store.data.Idempotency[idempKey]
		if exists && rec.ExpiresAt > now {
			s.store.mu.Unlock()
			if rec.RequestHash != "" && rec.RequestHash != burstFP {
				writeJSON(w, http.StatusConflict, map[string]interface{}{
					"success": false,
					"error":   "IDEMPOTENCY_KEY_MISMATCH",
					"message": "Idempotency-Key was already used with a different command payload.",
				})
				return
			}
			if rec.InProgress {
				writeJSON(w, http.StatusConflict, map[string]interface{}{
					"success": false,
					"error":   "IDEMPOTENCY_IN_PROGRESS",
					"message": "A request with this Idempotency-Key is currently being processed.",
				})
				return
			}
			w.Header().Set("X-Idempotent-Replay", "true")
			replay := make(map[string]interface{}, len(rec.Body)+1)
			for k, v := range rec.Body {
				replay[k] = v
			}
			replay["replayed"] = true
			code := rec.HTTPCode
			if code == 0 {
				code = http.StatusOK
			}
			writeJSON(w, code, replay)
			return
		}
		for k, v := range s.store.data.Idempotency {
			if v.ExpiresAt <= now {
				delete(s.store.data.Idempotency, k)
			}
		}
		s.store.data.Idempotency[idempKey] = IdempotentEntry{
			RequestHash: burstFP,
			InProgress:  true,
			ExpiresAt:   now + 60_000,
		}
		reservedIdemp = true
		s.store.mu.Unlock()
	}

	wsOnline := s.isWsOnline(deviceID)
	httpOnline := false
	s.store.mu.Lock()
	if rec, ok := s.store.data.Devices[deviceID]; ok && rec.Transport == "http" && now-rec.LastSeen <= onlineTTLMs {
		httpOnline = true
	}
	devPaused := s.store.getDeviceConfigLocked(deviceID).Paused
	s.store.expireStaleLocked(deviceID, now)
	queuedCount := 0
	for _, c := range s.store.data.UssdCommands {
		if c.DeviceID == deviceID && c.Status == "queued" {
			queuedCount++
		}
	}
	s.store.mu.Unlock()

	if devPaused {
		releaseIdemp()
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"success": false,
			"error":   "DEVICE_PAUSED",
			"message": fmt.Sprintf("Device %q is currently paused via remote configuration.", deviceID),
		})
		return
	}
	if !wsOnline && !httpOnline {
		releaseIdemp()
		writeJSON(w, http.StatusNotFound, map[string]interface{}{
			"success": false,
			"status":  "ERROR",
			"error":   "DEVICE_OFFLINE",
			"message": fmt.Sprintf("Device %q is not online.", deviceID),
		})
		return
	}
	if !wsOnline && queuedCount >= maxPendingPerDevice {
		releaseIdemp()
		writeJSON(w, http.StatusTooManyRequests, map[string]interface{}{
			"success": false,
			"error":   "DEVICE_QUEUE_FULL",
			"message": fmt.Sprintf("Device already has %d queued commands (max %d).", queuedCount, maxPendingPerDevice),
		})
		return
	}

	if idempKey == "" && !body.AllowDuplicate {
		s.burstMu.Lock()
		prev, seen := s.bursts[burstFP]
		if seen && now-prev.At < burstWindowMs {
			s.burstMu.Unlock()
			writeJSON(w, http.StatusConflict, map[string]interface{}{
				"success":      false,
				"error":        "DUPLICATE_BURST",
				"message":      "Identical command sent moments ago. Use Idempotency-Key for safe retries.",
				"execution_id": prev.ExecID,
			})
			return
		}
		if len(s.bursts) > 2000 {
			s.bursts = make(map[string]burstEntry)
		}
		s.burstMu.Unlock()
	}

	timeout := body.Timeout
	if timeout < 3000 || timeout > 120000 {
		timeout = 30000
	}
	execMethod := strings.ToUpper(strings.TrimSpace(body.ExecutionMethod))
	if execMethod != "AUTO" && execMethod != "ACCESSIBILITY" && execMethod != "TELEPHONY" {
		execMethod = ""
	}

	execID := fmt.Sprintf("exec_%d_%s", now, randomHex(3))
	expiresAt := now + commandTTLMs
	wirePayload := DevicePayload{
		ExecutionID:      execID,
		UssdCode:         finalUssd,
		Steps:            finalSteps,
		Timeout:          timeout,
		SimSlot:          body.SimSlot,
		GracePeriodMs:    body.GracePeriodMs,
		StepCooldownMs:   body.StepCooldownMs,
		StepInputDelayMs: body.StepInputDelayMs,
		Tier2TimeoutMs:   body.Tier2TimeoutMs,
		SettlingDelayMs:  body.SettlingDelayMs,
		ExecutionMethod:  execMethod,
		ExpiresAt:        expiresAt,
	}

	storedPayload := wirePayload
	initialDelivery := "http_poll"
	initialStatus := "queued"
	if wsOnline {
		initialDelivery = "websocket"
		initialStatus = "dispatched"
		storedPayload.Steps = maskedSteps
	}

	// Persist BEFORE sending over WebSocket so fast device responses never race DB insert
	s.store.mu.Lock()
	s.store.data.UssdCommands = append([]UssdCommand{{
		ExecutionID:      execID,
		DeviceID:         deviceID,
		Payload:          storedPayload,
		SensitiveIndices: sensIndices,
		SuccessPattern:   successPattern,
		Delivery:         initialDelivery,
		Status:           initialStatus,
		CreatedAt:        now,
		UpdatedAt:        now,
		ExpiresAt:        expiresAt,
	}}, s.store.data.UssdCommands...)
	if len(s.store.data.UssdCommands) > maxUssdLogs {
		s.store.data.UssdCommands = s.store.data.UssdCommands[:maxUssdLogs]
	}
	s.store.persistLocked()
	s.store.mu.Unlock()

	delivery := "http_poll"
	cmdStatus := "queued"
	respStatus := "QUEUED"
	httpCode := http.StatusAccepted
	logMsg := fmt.Sprintf("Queued %s for device HTTP poll", finalUssd)

	if wsOnline {
		if s.dispatchWs(deviceID, wirePayload) {
			delivery = "websocket"
			cmdStatus = "dispatched"
			respStatus = "DISPATCHED"
			httpCode = http.StatusOK
			logMsg = fmt.Sprintf("Dispatched %s via WebSocket", finalUssd)
		} else {
			s.requeuePending(execID, finalSteps)
		}
	}

	s.store.mu.Lock()
	s.store.data.UssdLogs = append([]UssdLog{{
		ID:          randomHex(12),
		ExecutionID: execID,
		DeviceID:    deviceID,
		Status:      cmdStatus,
		Response:    logMsg,
		Timestamp:   now,
	}}, s.store.data.UssdLogs...)
	if len(s.store.data.UssdLogs) > maxUssdLogs {
		s.store.data.UssdLogs = s.store.data.UssdLogs[:maxUssdLogs]
	}
	s.store.persistLocked()
	s.store.mu.Unlock()

	safePayload := wirePayload
	safePayload.Steps = maskedSteps

	s.broadcastUI(map[string]interface{}{
		"type":         "COMMAND_DISPATCHED",
		"device_id":    deviceID,
		"execution_id": execID,
		"ussd_code":    finalUssd,
		"steps":        maskedSteps,
		"delivery":     delivery,
		"timestamp":    now,
	})

	respBody := map[string]interface{}{
		"success":      true,
		"status":       respStatus,
		"delivery":     delivery,
		"execution_id": execID,
		"expires_at":   expiresAt,
		"payload":      safePayload,
	}
	if idempKey != "" {
		s.store.mu.Lock()
		s.store.data.Idempotency[idempKey] = IdempotentEntry{
			RequestHash: burstFP,
			InProgress:  false,
			HTTPCode:    httpCode,
			Body:        respBody,
			ExpiresAt:   now + idempotencyTTLMs,
		}
		reservedIdemp = false
		s.store.persistLocked()
		s.store.mu.Unlock()
	} else if !body.AllowDuplicate {
		s.burstMu.Lock()
		s.bursts[burstFP] = burstEntry{At: now, ExecID: execID}
		s.burstMu.Unlock()
	}

	writeJSON(w, httpCode, respBody)
}

func (s *Server) handleExecutionByID(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireMerchantOrAdmin(w, r); !ok {
		return
	}
	rawPath := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/executions/"), "/")
	isCancel := r.Method == http.MethodDelete || (r.Method == http.MethodPost && strings.HasSuffix(rawPath, "/cancel"))
	execID := strings.TrimSuffix(rawPath, "/cancel")

	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	s.store.expireStaleLocked("", now)

	if isCancel {
		for i := range s.store.data.UssdCommands {
			if s.store.data.UssdCommands[i].ExecutionID == execID {
				if s.store.data.UssdCommands[i].Status != "queued" {
					cur := s.store.data.UssdCommands[i].Status
					s.store.mu.Unlock()
					writeJSON(w, http.StatusConflict, map[string]string{
						"error":   "NOT_CANCELLABLE",
						"message": fmt.Sprintf("Cannot cancel execution in status %q.", cur),
					})
					return
				}
				msg := "Cancelled by operator before device claimed command."
				s.store.data.UssdCommands[i].Status = "cancelled"
				s.store.data.UssdCommands[i].UpdatedAt = now
				s.store.data.UssdCommands[i].FinalResponse = &msg
				s.store.data.UssdLogs = append([]UssdLog{{
					ID:          "ul_" + randomHex(6),
					ExecutionID: execID,
					DeviceID:    s.store.data.UssdCommands[i].DeviceID,
					Status:      "cancelled",
					Response:    msg,
					Timestamp:   now,
				}}, s.store.data.UssdLogs...)
				s.store.persistLocked()
				s.store.mu.Unlock()
				s.broadcastUI(map[string]interface{}{
					"type":         "USSD_RESULT",
					"execution_id": execID,
					"status":       "cancelled",
					"response":     msg,
					"timestamp":    now,
				})
				writeJSON(w, http.StatusOK, map[string]interface{}{"ok": true, "execution_id": execID, "status": "cancelled"})
				return
			}
		}
		s.store.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}

	var cmd *UssdCommand
	for i := range s.store.data.UssdCommands {
		if s.store.data.UssdCommands[i].ExecutionID == execID {
			cp := s.store.data.UssdCommands[i]
			cmd = &cp
			break
		}
	}
	logs := make([]UssdLog, 0)
	for _, l := range s.store.data.UssdLogs {
		if l.ExecutionID == execID {
			logs = append(logs, l)
		}
	}
	s.store.mu.Unlock()
	if cmd == nil && len(logs) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	sort.Slice(logs, func(i, j int) bool { return logs[i].Timestamp < logs[j].Timestamp })
	res := map[string]interface{}{
		"execution_id": execID,
		"logs":         logs,
	}
	if cmd != nil {
		res["device_id"] = cmd.DeviceID
		res["status"] = cmd.Status
		res["delivery"] = cmd.Delivery
		res["ussd_code"] = cmd.Payload.UssdCode
		res["steps"] = redactSteps(cmd.Payload.Steps, cmd.SensitiveIndices)
		res["created_at"] = cmd.CreatedAt
		res["updated_at"] = cmd.UpdatedAt
		res["final_response"] = cmd.FinalResponse
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	s.store.mu.Lock()
	n := minInt(200, len(s.store.data.UssdLogs))
	out := append(make([]UssdLog, 0, n), s.store.data.UssdLogs[:n]...)
	s.store.mu.Unlock()
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) filterPayments(statusQ, methodQ, searchQ string, limit, offset int) []Payment {
	filterStatus := strings.ToUpper(strings.TrimSpace(statusQ))
	filterMethod := strings.ToLower(strings.TrimSpace(methodQ))
	q := strings.ToLower(strings.TrimSpace(searchQ))
	now := time.Now().UnixMilli()
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	out := make([]Payment, 0)
	skipped := 0
	for _, p := range s.store.data.Payments {
		vp := viewPayment(p, now)
		if filterStatus != "" && filterStatus != "ALL" && vp.Status != filterStatus {
			continue
		}
		if filterMethod != "" && filterMethod != "all" && strings.ToLower(vp.Method) != filterMethod {
			continue
		}
		if q != "" {
			trx := ""
			if vp.TrxID != nil {
				trx = *vp.TrxID
			}
			ref := ""
			if vp.ClaimedReference != nil {
				ref = *vp.ClaimedReference
			}
			hay := strings.ToLower(trx + " " + vp.Sender + " " + vp.Amount + " " + vp.Method + " " + vp.DeviceID + " " + ref)
			if !strings.Contains(hay, q) {
				continue
			}
		}
		if skipped < offset {
			skipped++
			continue
		}
		out = append(out, vp)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func (s *Server) handlePayments(w http.ResponseWriter, r *http.Request) {
	role, ok := s.requireMerchantOrAdmin(w, r)
	if !ok {
		return
	}
	limit := 200
	if lv, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit"))); err == nil && lv > 0 {
		if lv > 500 {
			lv = 500
		}
		limit = lv
	}
	offset := 0
	if ov, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset"))); err == nil && ov > 0 {
		offset = ov
	}
	out := s.filterPayments(
		r.URL.Query().Get("status"),
		r.URL.Query().Get("method"),
		r.URL.Query().Get("q"),
		limit,
		offset,
	)
	if role == "api" {
		for i := range out {
			out[i].RawLog = ""
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleVerify(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	role, ok := s.requireMerchantOrAdmin(w, r)
	if !ok {
		return
	}
	if !s.checkRateLimit(w, "verify:"+clientIP(r), 60, 60_000) {
		return
	}
	var body struct {
		TrxID        string          `json:"trx_id"`
		SenderSuffix string          `json:"sender_suffix"`
		Method       string          `json:"method"`
		OrderID      string          `json:"order_id"`
		Reference    string          `json:"reference"`
		ExactAmount  bool            `json:"exact_amount"`
		Amount       json.RawMessage `json:"amount"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
		return
	}
	var amountStr string
	if err := json.Unmarshal(body.Amount, &amountStr); err != nil {
		amountStr = strings.TrimSpace(string(body.Amount))
	}
	trx := strings.ToUpper(strings.TrimSpace(body.TrxID))
	suffix := strings.TrimSpace(body.SenderSuffix)
	method := strings.ToLower(strings.TrimSpace(body.Method))
	orderID := strings.TrimSpace(body.OrderID)
	if orderID == "" {
		orderID = strings.TrimSpace(body.Reference)
	}
	if len(orderID) > 128 {
		orderID = orderID[:128]
	}

	if trx == "" && suffix == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"status":  "FAILED",
			"error":   "REJECT_AMBIGUOUS",
			"message": "Provide trx_id or sender_suffix to verify a payment.",
		})
		return
	}
	if trx == "" && len(suffix) < 4 {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"status":  "FAILED",
			"error":   "INVALID_SENDER_SUFFIX",
			"message": "sender_suffix must be at least 4 characters when trx_id is omitted.",
		})
		return
	}
	reqMinor, ok := parseAmountToMinor(amountStr)
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"status":  "FAILED",
			"error":   "INVALID_AMOUNT",
			"message": "Amount must be a positive number with up to 2 decimal places (e.g. \"500.00\").",
		})
		return
	}

	var suffixRe *regexp.Regexp
	if suffix != "" {
		suffixRe = regexp.MustCompile("(?i)" + regexp.QuoteMeta(suffix) + "$")
	}
	now := time.Now().UnixMilli()
	cutoff := now - paymentWindowMs

	s.store.mu.Lock()
	if orderID != "" {
		for _, p := range s.store.data.Payments {
			if p.ClaimedReference != nil && *p.ClaimedReference == orderID && (strings.ToUpper(p.Status) == "CLAIMED" || strings.ToUpper(p.Status) == "SUCCESS") {
				vp := viewPayment(p, now)
				actual := vp.AmountMinor
				if actual <= 0 {
					if parsed, ok := parseAmountToMinor(vp.Amount); ok {
						actual = parsed
					}
				}
				s.store.mu.Unlock()
				if role == "api" {
					vp.RawLog = ""
				}
				w.Header().Set("X-Idempotent-Replay", "true")
				over := actual - reqMinor
				if over < 0 {
					over = 0
				}
				writeJSON(w, http.StatusOK, map[string]interface{}{
					"status":         "SUCCESS",
					"replayed":       true,
					"overpaid_minor": over,
					"payment":        vp,
				})
				return
			}
		}
	}

	if trx != "" {
		foundTrx := false
		matchedSuffix := false
		hasFreshUnused := false
		hasClaimed := false
		hasDebit := false
		hasVoided := false
		for _, p := range s.store.data.Payments {
			if method != "" && strings.ToLower(p.Method) != method {
				continue
			}
			if p.TrxID != nil && strings.ToUpper(*p.TrxID) == trx {
				foundTrx = true
				if suffixRe == nil || suffixRe.MatchString(p.Sender) {
					matchedSuffix = true
				}
				st := strings.ToUpper(p.Status)
				if strings.ToUpper(p.Category) == "DEBIT" || st == "RECORDED" {
					hasDebit = true
					continue
				}
				if st == "VOID" || st == "REFUNDED" {
					hasVoided = true
					continue
				}
				if st == "UNUSED" && normalizeTimestampMs(p.Timestamp) >= cutoff {
					hasFreshUnused = true
				}
				if st == "CLAIMED" || st == "SUCCESS" {
					hasClaimed = true
				}
			}
		}
		if foundTrx && !matchedSuffix {
			s.store.mu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{
				"status":  "FAILED",
				"error":   "REJECT_NOT_FOUND",
				"message": "No matching payment found for TrxID and sender suffix.",
			})
			return
		}
		if foundTrx && !hasFreshUnused {
			s.store.mu.Unlock()
			if hasDebit {
				writeJSON(w, http.StatusBadRequest, map[string]string{
					"status":  "FAILED",
					"error":   "REJECT_DEBIT",
					"message": "Outgoing/debit transactions cannot be claimed as incoming payments.",
				})
				return
			}
			if hasVoided {
				writeJSON(w, http.StatusConflict, map[string]string{
					"status":  "FAILED",
					"error":   "REJECT_VOIDED",
					"message": "This payment was voided or refunded.",
				})
				return
			}
			if hasClaimed {
				writeJSON(w, http.StatusConflict, map[string]string{
					"status":  "FAILED",
					"error":   "REJECT_ALREADY_CLAIMED",
					"message": "This payment was already claimed.",
				})
				return
			}
			writeJSON(w, http.StatusGone, map[string]string{
				"status":  "FAILED",
				"error":   "REJECT_EXPIRED",
				"message": "This payment is older than the 48-hour claim window.",
			})
			return
		}
	}

	matchIdx := make([]int, 0)
	for i, p := range s.store.data.Payments {
		if strings.ToUpper(p.Status) != "UNUSED" || strings.ToUpper(p.Category) == "DEBIT" {
			continue
		}
		if method != "" && strings.ToLower(p.Method) != method {
			continue
		}
		if normalizeTimestampMs(p.Timestamp) < cutoff {
			continue
		}
		if trx != "" && (p.TrxID == nil || strings.ToUpper(*p.TrxID) != trx) {
			continue
		}
		if suffixRe != nil && !suffixRe.MatchString(p.Sender) {
			continue
		}
		matchIdx = append(matchIdx, i)
	}

	if len(matchIdx) == 0 {
		s.store.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{
			"status":  "FAILED",
			"error":   "REJECT_NOT_FOUND",
			"message": "No unused matching payment found within the last 48 hours.",
		})
		return
	}
	if len(matchIdx) > 1 {
		s.store.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{
			"status":  "FAILED",
			"error":   "REJECT_AMBIGUOUS",
			"message": fmt.Sprintf("%d unused payments match. Provide trx_id to uniquely verify.", len(matchIdx)),
		})
		return
	}

	target := &s.store.data.Payments[matchIdx[0]]
	actualMinor := target.AmountMinor
	if actualMinor <= 0 {
		if parsed, ok := parseAmountToMinor(target.Amount); ok {
			actualMinor = parsed
		}
	}
	if actualMinor < reqMinor {
		s.store.mu.Unlock()
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"status":  "FAILED",
			"error":   "REJECT_UNDERPAID",
			"message": fmt.Sprintf("Received %s but required %s.", formatMinor(actualMinor), formatMinor(reqMinor)),
		})
		return
	}
	if body.ExactAmount && actualMinor != reqMinor {
		s.store.mu.Unlock()
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"status":  "FAILED",
			"error":   "REJECT_OVERPAID",
			"message": fmt.Sprintf("Received %s; exact amount %s required.", formatMinor(actualMinor), formatMinor(reqMinor)),
		})
		return
	}

	target.Status = "CLAIMED"
	target.ClaimedAt = &now
	if orderID != "" {
		refCopy := orderID
		target.ClaimedReference = &refCopy
	}
	claimedView := viewPayment(*target, now)
	s.store.persistLocked()
	s.store.mu.Unlock()

	// Broadcast live CLAIMED transition to connected dashboard clients
	s.broadcastUI(map[string]interface{}{
		"type":      "PAYMENT_DETECTED",
		"payment":   claimedView,
		"timestamp": now,
	})

	respPay := claimedView
	if role == "api" {
		respPay.RawLog = ""
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"status":         "SUCCESS",
		"replayed":       false,
		"overpaid_minor": actualMinor - reqMinor,
		"payment":        respPay,
	})
}

func (s *Server) handleMethods(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.store.mu.Lock()
		out := append(make([]PaymentMethod, 0, len(s.store.data.Methods)), s.store.data.Methods...)
		s.store.mu.Unlock()
		writeJSON(w, http.StatusOK, out)
	case http.MethodPost:
		var body struct {
			Name           string      `json:"name"`
			Identifier     string      `json:"identifier"`
			AllowedSenders []string    `json:"allowed_senders"`
			Extractors     []Extractor `json:"extractors"`
			WebhookURL     string      `json:"webhook_url"`
			Active         *bool       `json:"active"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		name := strings.TrimSpace(body.Name)
		ident := strings.ToLower(strings.TrimSpace(body.Identifier))
		hook := strings.TrimSpace(body.WebhookURL)
		if name == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_NAME", "message": "Method name is required."})
			return
		}
		if !identifierRe.MatchString(ident) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_IDENTIFIER", "message": "identifier must be lowercase alphanumeric with _ or -."})
			return
		}
		if hook != "" && !isValidWebhookURL(hook) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_WEBHOOK_URL", "message": "webhook_url must start with http:// or https://."})
			return
		}
		cleanExt := make([]Extractor, 0, len(body.Extractors))
		for _, ext := range body.Extractors {
			fn := strings.TrimSpace(ext.FieldName)
			rx := strings.TrimSpace(ext.Regex)
			if fn == "" || rx == "" || len(rx) > maxRegexLen {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_EXTRACTORS", "message": "Each extractor needs a valid field_name and regex."})
				return
			}
			if _, err := regexp.Compile(rx); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_EXTRACTORS", "message": fmt.Sprintf("Invalid regex for %q: %v", fn, err)})
				return
			}
			if ext.GroupIndex < 0 || ext.GroupIndex > 20 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_EXTRACTORS", "message": "group_index must be 0..20."})
				return
			}
			cleanExt = append(cleanExt, Extractor{FieldName: fn, Regex: rx, GroupIndex: ext.GroupIndex})
		}
		active := true
		if body.Active != nil {
			active = *body.Active
		}
		doc := PaymentMethod{
			ID:             ident,
			Name:           name,
			Identifier:     ident,
			AllowedSenders: normalizeSenderList(body.AllowedSenders),
			Extractors:     cleanExt,
			WebhookURL:     hook,
			Active:         active,
			UpdatedAt:      time.Now().UnixMilli(),
		}
		s.store.mu.Lock()
		updated := false
		for i := range s.store.data.Methods {
			if s.store.data.Methods[i].Identifier == ident {
				s.store.data.Methods[i] = doc
				updated = true
				break
			}
		}
		if !updated {
			s.store.data.Methods = append(s.store.data.Methods, doc)
		}
		s.store.persistLocked()
		s.store.mu.Unlock()
		writeJSON(w, http.StatusOK, doc)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
	}
}

func (s *Server) handleMethodSubpath(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	sub := strings.TrimPrefix(r.URL.Path, "/api/methods/")
	if sub == "test" && r.Method == http.MethodPost {
		var body struct {
			RawText        string      `json:"raw_text"`
			SmsSender      string      `json:"sms_sender"`
			AllowedSenders []string    `json:"allowed_senders"`
			Extractors     []Extractor `json:"extractors"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		rawText := body.RawText
		if len(rawText) > maxTestTextLen {
			rawText = rawText[:maxTestTextLen]
		}
		allowed := normalizeSenderList(body.AllowedSenders)
		senderAllowed := true
		if strings.TrimSpace(body.SmsSender) != "" {
			senderAllowed = matchesAllowedSender(body.SmsSender, allowed)
		}
		fields := make(map[string]interface{})
		errorsMap := make(map[string]string)
		matched := 0
		for _, ext := range body.Extractors {
			key := strings.TrimSpace(ext.FieldName)
			if key == "" {
				key = "unnamed"
			}
			re, err := regexp.Compile(ext.Regex)
			if err != nil {
				fields[key] = nil
				errorsMap[key] = err.Error()
				continue
			}
			caps := re.FindStringSubmatch(rawText)
			if ext.GroupIndex >= 0 && ext.GroupIndex < len(caps) && strings.TrimSpace(caps[ext.GroupIndex]) != "" {
				fields[key] = strings.TrimSpace(caps[ext.GroupIndex])
				matched++
			} else {
				fields[key] = nil
			}
		}
		src := "ussd"
		if strings.TrimSpace(body.SmsSender) != "" {
			src = "sms"
		}
		preview := extractPayment(rawText, "sandbox", PaymentMethod{
			Identifier:     "sandbox",
			AllowedSenders: allowed,
			Active:         true,
			Extractors:     body.Extractors,
		}, src, body.SmsSender, nil)
		var prevObj interface{}
		if preview != nil {
			prevObj = map[string]interface{}{
				"amount":   preview.Amount,
				"trx_id":   preview.TrxID,
				"sender":   preview.Sender,
				"category": preview.Category,
				"status":   preview.Status,
				"fee":      preview.Fee,
				"balance":  preview.Balance,
			}
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"fields":                fields,
			"errors":                errorsMap,
			"matched_count":         matched,
			"sender_allowed":        senderAllowed,
			"would_capture_payment": preview != nil,
			"preview":               prevObj,
		})
		return
	}

	if r.Method == http.MethodDelete && sub != "" {
		ident := strings.ToLower(strings.TrimSpace(sub))
		s.store.mu.Lock()
		next := make([]PaymentMethod, 0, len(s.store.data.Methods))
		found := false
		for _, m := range s.store.data.Methods {
			if m.Identifier == ident {
				found = true
				continue
			}
			next = append(next, m)
		}
		if found {
			s.store.data.Methods = next
			s.store.persistLocked()
		}
		s.store.mu.Unlock()
		if !found {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{"deleted": true, "identifier": ident})
		return
	}

	writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
}

func (s *Server) handleScripts(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		if _, ok := s.requireMerchantOrAdmin(w, r); !ok {
			return
		}
		s.store.mu.Lock()
		out := append(make([]UssdScript, 0, len(s.store.data.Scripts)), s.store.data.Scripts...)
		s.store.mu.Unlock()
		writeJSON(w, http.StatusOK, out)
	case http.MethodPost:
		if !s.requireAdmin(w, r) {
			return
		}
		var body struct {
			ID             string   `json:"id"`
			MongoID        string   `json:"_id"`
			Name           string   `json:"name"`
			UssdCode       string   `json:"ussd_code"`
			Steps          []string `json:"steps"`
			SuccessPattern string   `json:"success_pattern"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_JSON"})
			return
		}
		name := strings.TrimSpace(body.Name)
		code := strings.TrimSpace(body.UssdCode)
		if name == "" || code == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_SCRIPT", "message": "name and ussd_code are required."})
			return
		}
		steps := make([]string, 0, len(body.Steps))
		for _, st := range body.Steps {
			steps = append(steps, strings.TrimSpace(st))
		}
		id := strings.TrimSpace(body.ID)
		if id == "" {
			id = strings.TrimSpace(body.MongoID)
		}
		created := false
		if id == "" {
			id = randomHex(12)
			created = true
		}
		doc := UssdScript{
			ID:             id,
			MongoID:        id,
			Name:           name,
			UssdCode:       code,
			Steps:          steps,
			SuccessPattern: strings.TrimSpace(body.SuccessPattern),
			UpdatedAt:      time.Now().UnixMilli(),
		}
		s.store.mu.Lock()
		replaced := false
		for i := range s.store.data.Scripts {
			if s.store.data.Scripts[i].ID == id || s.store.data.Scripts[i].MongoID == id {
				s.store.data.Scripts[i] = doc
				replaced = true
				break
			}
		}
		if !replaced {
			s.store.data.Scripts = append(s.store.data.Scripts, doc)
			created = true
		}
		s.store.persistLocked()
		s.store.mu.Unlock()
		if created {
			writeJSON(w, http.StatusCreated, doc)
		} else {
			writeJSON(w, http.StatusOK, doc)
		}
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
	}
}

func (s *Server) handleScriptByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if !s.requireAdmin(w, r) {
		return
	}
	id := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/api/scripts/"))
	s.store.mu.Lock()
	next := make([]UssdScript, 0, len(s.store.data.Scripts))
	found := false
	for _, sc := range s.store.data.Scripts {
		if sc.ID == id || sc.MongoID == id {
			found = true
			continue
		}
		next = append(next, sc)
	}
	if found {
		s.store.data.Scripts = next
		s.store.persistLocked()
	}
	s.store.mu.Unlock()
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"deleted": true, "id": id})
}

func (s *Server) handleCredentials(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	writeJSON(w, http.StatusOK, s.credentialsPayload())
}

func (s *Server) startPingLoop() {
	ticker := time.NewTicker(60 * time.Second)
	go func() {
		for range ticker.C {
			s.devMu.RLock()
			devs := make([]*safeConn, 0, len(s.devices))
			for _, sc := range s.devices {
				devs = append(devs, sc)
			}
			s.devMu.RUnlock()
			for _, sc := range devs {
				if err := sc.writePing(); err != nil {
					_ = sc.conn.Close()
				}
			}

			s.uiMu.RLock()
			uis := make([]*safeConn, 0, len(s.dashboards))
			for sc := range s.dashboards {
				uis = append(uis, sc)
			}
			s.uiMu.RUnlock()
			for _, sc := range uis {
				if err := sc.writePing(); err != nil {
					_ = sc.conn.Close()
				}
			}
		}
	}()
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func printLocalIPs(port string) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return
	}
	for _, i := range ifaces {
		addrs, err := i.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip != nil && ip.To4() != nil && !ip.IsLoopback() {
				log.Printf("  LAN Dashboard: http://%s:%s\n", ip.String(), port)
				log.Printf("  Android WS:    ws://%s:%s/ws\n", ip.String(), port)
			}
		}
	}
}

func main() {
	cfg := loadConfig()
	store, err := newFileStore(cfg.DataFile)
	if err != nil {
		log.Fatalf("Failed to initialize storage (%s): %v", cfg.DataFile, err)
	}
	srv := newServer(cfg, store)
	srv.startPingLoop()

	mux := http.NewServeMux()
	publicFS, err := fs.Sub(embeddedPublic, "public")
	if err != nil {
		log.Fatal(err)
	}
	mux.Handle("/", http.FileServer(http.FS(publicFS)))

	// WebSockets
	mux.HandleFunc("/ws", srv.handleDeviceWS)
	mux.HandleFunc("/ui", srv.handleDashboardWS)

	// Unified EPA v2 REST API
	mux.HandleFunc("/api/health", srv.handleHealth)
	mux.HandleFunc("/api/login", srv.handleLogin)
	mux.HandleFunc("/api/sync", srv.handleSync)
	mux.HandleFunc("/api/devices", srv.handleDevices)
	mux.HandleFunc("/api/devices/", srv.handleDeviceSubpath)
	mux.HandleFunc("/api/device/heartbeat", srv.handleDeviceHeartbeat)
	mux.HandleFunc("/api/device/sms", srv.handleDeviceSms)
	mux.HandleFunc("/api/device/logs", srv.handleDeviceLogs)
	mux.HandleFunc("/api/sms", srv.handleListSms)
	mux.HandleFunc("/api/ussd/pending", srv.handlePending)
	mux.HandleFunc("/api/ussd/response", srv.handleUssdResponse)
	mux.HandleFunc("/api/ussd/history", srv.handleHistory)
	mux.HandleFunc("/api/trigger", srv.handleTrigger)
	mux.HandleFunc("/api/executions/", srv.handleExecutionByID)
	mux.HandleFunc("/api/payments", srv.handlePayments)
	mux.HandleFunc("/api/payments/export.csv", srv.handlePaymentsExportCSV)
	mux.HandleFunc("/api/payments/", srv.handlePaymentSubpath)
	mux.HandleFunc("/api/verify", srv.handleVerify)
	mux.HandleFunc("/api/methods", srv.handleMethods)
	mux.HandleFunc("/api/methods/", srv.handleMethodSubpath)
	mux.HandleFunc("/api/scripts", srv.handleScripts)
	mux.HandleFunc("/api/scripts/", srv.handleScriptByID)
	mux.HandleFunc("/api/credentials", srv.handleCredentials)

	addr := cfg.Host + ":" + cfg.Port
	log.Printf("EPA Gateway (Go v%s) listening on http://%s\n", engineVersion, addr)
	log.Printf("Storage: %s | Realtime: WebSocket + HTTP fallback\n", store.storageKind)
	printLocalIPs(cfg.Port)

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.withCORS(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Fatal(httpServer.ListenAndServe())
}
