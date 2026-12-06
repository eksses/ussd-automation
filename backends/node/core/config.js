'use strict';

const ALLOWED_TRANSPORT_MODES = new Set(['AUTO', 'WEBSOCKET', 'HTTP_POLL']);
const ALLOWED_EXECUTION_METHODS = new Set(['AUTO', 'ACCESSIBILITY', 'TELEPHONY']);
const ALLOWED_DEVICE_ACTIONS = new Set([
  'sync_sms',
  'sync_all_sms',
  'refresh_sims',
  'wake_home',
  'reconnect',
  'ping',
  'cancel_ussd',
  'clear_queue',
]);

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeSenderAllowlist(raw) {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const trimmed = String(item || '').trim().slice(0, 48);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 32) break;
  }
  return out;
}

function defaultDeviceConfig(nowMs = 0) {
  return {
    version: 1,
    updated_at: nowMs || 0,
    transport_mode: 'AUTO',
    execution_method: 'AUTO',
    default_sim_slot: -1,
    sms_forward_enabled: true,
    sms_sender_allowlist: [],
    remote_debug_logs: false,
    auto_wake_and_home: true,
    dismiss_after_ussd: true,
    keep_awake_on_charge: false,
    paused: false,
    inter_command_delay_ms: 1500,
    poll_active_ms: 4000,
    poll_idle_ms: 12000,
    poll_deep_ms: 25000,
    grace_period_ms: 2000,
    step_cooldown_ms: 2000,
    step_input_delay_ms: 350,
    tier2_timeout_ms: 35000,
    settling_delay_ms: 600,
  };
}

function mergeDeviceConfig(existing, patch, nowMs = Date.now(), bumpVersion = true) {
  const base = { ...defaultDeviceConfig(nowMs), ...(existing || {}) };
  const input = patch && typeof patch === 'object' ? patch : {};

  const transport =
    typeof input.transport_mode === 'string' &&
    ALLOWED_TRANSPORT_MODES.has(input.transport_mode.trim().toUpperCase())
      ? input.transport_mode.trim().toUpperCase()
      : base.transport_mode;

  const execMethod =
    typeof input.execution_method === 'string' &&
    ALLOWED_EXECUTION_METHODS.has(input.execution_method.trim().toUpperCase())
      ? input.execution_method.trim().toUpperCase()
      : base.execution_method;

  const allowlist = sanitizeSenderAllowlist(input.sms_sender_allowlist);

  const next = {
    version: bumpVersion ? Math.max(1, Number(base.version || 0) + 1) : Math.max(1, Number(base.version || 1)),
    updated_at: nowMs,
    transport_mode: transport,
    execution_method: execMethod,
    default_sim_slot: clampInt(input.default_sim_slot, base.default_sim_slot, -1, 3),
    sms_forward_enabled:
      typeof input.sms_forward_enabled === 'boolean'
        ? input.sms_forward_enabled
        : Boolean(base.sms_forward_enabled),
    sms_sender_allowlist:
      allowlist !== null ? allowlist : (sanitizeSenderAllowlist(base.sms_sender_allowlist) || []),
    remote_debug_logs:
      typeof input.remote_debug_logs === 'boolean'
        ? input.remote_debug_logs
        : Boolean(base.remote_debug_logs),
    auto_wake_and_home:
      typeof input.auto_wake_and_home === 'boolean'
        ? input.auto_wake_and_home
        : Boolean(base.auto_wake_and_home),
    dismiss_after_ussd:
      typeof input.dismiss_after_ussd === 'boolean'
        ? input.dismiss_after_ussd
        : Boolean(base.dismiss_after_ussd),
    keep_awake_on_charge:
      typeof input.keep_awake_on_charge === 'boolean'
        ? input.keep_awake_on_charge
        : Boolean(base.keep_awake_on_charge),
    paused:
      typeof input.paused === 'boolean' ? input.paused : Boolean(base.paused),
    inter_command_delay_ms: clampInt(input.inter_command_delay_ms, base.inter_command_delay_ms, 250, 15000),
    poll_active_ms: clampInt(input.poll_active_ms, base.poll_active_ms, 2000, 15000),
    poll_idle_ms: clampInt(input.poll_idle_ms, base.poll_idle_ms, 4000, 30000),
    poll_deep_ms: clampInt(input.poll_deep_ms, base.poll_deep_ms, 8000, 38000),
    grace_period_ms: clampInt(input.grace_period_ms, base.grace_period_ms, 300, 15000),
    step_cooldown_ms: clampInt(input.step_cooldown_ms, base.step_cooldown_ms, 300, 15000),
    step_input_delay_ms: clampInt(input.step_input_delay_ms, base.step_input_delay_ms, 50, 5000),
    tier2_timeout_ms: clampInt(input.tier2_timeout_ms, base.tier2_timeout_ms, 5000, 120000),
    settling_delay_ms: clampInt(input.settling_delay_ms, base.settling_delay_ms, 0, 5000),
  };

  // Ensure monotonic polling intervals (active <= idle <= deep)
  if (next.poll_idle_ms < next.poll_active_ms) next.poll_idle_ms = next.poll_active_ms;
  if (next.poll_deep_ms < next.poll_idle_ms) next.poll_deep_ms = next.poll_idle_ms;

  return next;
}

module.exports = {
  ALLOWED_TRANSPORT_MODES,
  ALLOWED_EXECUTION_METHODS,
  ALLOWED_DEVICE_ACTIONS,
  clampInt,
  sanitizeSenderAllowlist,
  defaultDeviceConfig,
  mergeDeviceConfig,
};
