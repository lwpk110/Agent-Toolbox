import type { DownstreamCircuitState, DownstreamHealth } from '../types/toolbox';
import { RpcError } from './rpcError';

export interface ResilienceOptions {
  /** First restart delay; doubles per consecutive failure. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Extra random delay as a fraction of the exponential delay (0 = deterministic). */
  jitter: number;
  /** Consecutive failures that open the circuit. */
  failureThreshold: number;
  /** Time the circuit stays open before a half-open probe. */
  cooldownMs: number;
  /** Periodic ping interval for live stdio sessions (0 disables). */
  healthIntervalMs: number;
  healthTimeoutMs: number;
  random?: () => number;
}

function envNumber(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

/** Read on every use so tests and operators can tune behaviour through env without a restart. */
export function resilienceOptionsFromEnv(overrides: Partial<ResilienceOptions> = {}): ResilienceOptions {
  return {
    backoffBaseMs: envNumber('TOOLBOX_DOWNSTREAM_BACKOFF_BASE_MS', 1000),
    backoffMaxMs: envNumber('TOOLBOX_DOWNSTREAM_BACKOFF_MAX_MS', 30000),
    jitter: Math.min(1, envNumber('TOOLBOX_DOWNSTREAM_BACKOFF_JITTER', 0.2)),
    failureThreshold: envNumber('TOOLBOX_DOWNSTREAM_CIRCUIT_THRESHOLD', 5, 1),
    cooldownMs: envNumber('TOOLBOX_DOWNSTREAM_CIRCUIT_COOLDOWN_MS', 30000),
    healthIntervalMs: envNumber('TOOLBOX_DOWNSTREAM_HEALTH_INTERVAL_MS', 30000),
    healthTimeoutMs: envNumber('TOOLBOX_DOWNSTREAM_HEALTH_TIMEOUT_MS', 5000, 1),
    ...overrides,
  };
}

export function backoffDelay(attempt: number, opts: ResilienceOptions): number {
  const exponential = Math.min(opts.backoffMaxMs, opts.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = opts.jitter > 0 ? exponential * opts.jitter * (opts.random ?? Math.random)() : 0;
  return Math.min(opts.backoffMaxMs, Math.round(exponential + jitter));
}

export type HealthEventType =
  | 'failure'
  | 'restart_attempt'
  | 'recovered'
  | 'circuit_open'
  | 'circuit_half_open'
  | 'circuit_closed';

export interface HealthEvent {
  type: HealthEventType;
  serverId: string;
  error?: string;
  attempt?: number;
  delayMs?: number;
  health: DownstreamHealth;
}

const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined);

/**
 * Per-downstream failure accounting: consecutive failures, exponential backoff for
 * restarts, and a closed -> open -> half_open -> closed circuit.
 */
export class CircuitBreaker {
  state: DownstreamCircuitState = 'closed';
  failures = 0;
  restarts = 0;
  /** When the circuit may move to half_open. */
  openUntil = 0;
  /** When the next scheduled restart fires (closed circuit only). */
  restartAt = 0;
  probing = false;
  pid?: number;
  lastError?: string;
  lastFailureAt?: number;
  lastRecoveredAt?: number;
  lastCheckedAt?: number;

  constructor(
    readonly serverId: string,
    private readonly options: () => ResilienceOptions,
    private readonly emit: (event: HealthEvent) => void = () => {},
  ) {}

  get opts() { return this.options(); }

  snapshot(): DownstreamHealth {
    const nextRetry = this.state === 'open' ? this.openUntil : this.restartAt;
    return {
      circuit: this.state,
      consecutiveFailures: this.failures,
      restartCount: this.restarts,
      restarting: this.restartAt > 0 || (this.probing && this.state === 'half_open'),
      ...(nextRetry ? { nextRetryAt: iso(nextRetry) } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastFailureAt ? { lastFailureAt: iso(this.lastFailureAt) } : {}),
      ...(this.lastRecoveredAt ? { lastRecoveredAt: iso(this.lastRecoveredAt) } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: iso(this.lastCheckedAt) } : {}),
      ...(this.pid ? { pid: this.pid } : {}),
    };
  }

  private fire(type: HealthEventType, extra: Partial<HealthEvent> = {}) {
    try { this.emit({ type, serverId: this.serverId, ...extra, health: this.snapshot() }); } catch { /* observers must not break routing */ }
  }

  /**
   * Gate a request. Returns 'pass' for a closed circuit and 'probe' when the caller owns
   * the single half-open probe. Throws a fail-fast -32006 while open or while a probe runs.
   */
  admit(now = Date.now()): 'pass' | 'probe' {
    if (this.state === 'closed') return 'pass';
    if (this.state === 'open' && now < this.openUntil) throw this.openError();
    if (this.probing) throw this.openError('half-open probe in progress');
    if (this.state === 'open') {
      this.state = 'half_open';
      this.fire('circuit_half_open');
    }
    this.probing = true;
    return 'probe';
  }

  /**
   * Records a failure. Returns the restart delay, or undefined when the circuit opened.
   * `restart: false` (HTTP downstreams) counts the failure without scheduling a restart.
   */
  recordFailure(reason: string, restart = true, now = Date.now()): number | undefined {
    this.failures += 1;
    this.lastError = reason.slice(0, 500);
    this.lastFailureAt = now;
    this.pid = undefined;
    const opts = this.opts;
    if (this.state === 'half_open' || this.failures >= opts.failureThreshold) {
      this.state = 'open';
      this.openUntil = now + opts.cooldownMs;
      this.restartAt = 0;
      this.probing = false;
      this.fire('failure', { error: this.lastError });
      this.fire('circuit_open', { error: this.lastError, delayMs: opts.cooldownMs });
      return undefined;
    }
    if (!restart) {
      this.fire('failure', { error: this.lastError, attempt: this.failures });
      return 0;
    }
    const delayMs = backoffDelay(this.failures, opts);
    this.restartAt = now + delayMs;
    this.fire('failure', { error: this.lastError, attempt: this.failures, delayMs });
    return delayMs;
  }

  /** A restart timer fired and a new process is being started. */
  beginRestart() {
    this.restartAt = 0;
    this.restarts += 1;
    this.fire('restart_attempt', { attempt: this.restarts });
  }

  /** A restarted (or half-open probed) downstream passed handshake and health probe. */
  recovered(pid?: number, now = Date.now()) {
    this.pid = pid;
    this.lastRecoveredAt = now;
    this.lastCheckedAt = now;
    this.lastError = undefined;
    if (this.state !== 'closed') {
      this.state = 'closed';
      this.failures = 0;
      this.openUntil = 0;
      this.probing = false;
      this.fire('circuit_closed');
    }
    this.fire('recovered');
  }

  /** A real request succeeded: the failure streak ends. */
  recordSuccess(now = Date.now()) {
    this.lastCheckedAt = now;
    if (this.state === 'closed') this.failures = 0;
  }

  openError(detail?: string): RpcError {
    const retryAt = iso(this.openUntil);
    return new RpcError(-32006,
      `Downstream ${this.serverId} circuit open after ${this.failures} consecutive failures${detail ? ` (${detail})` : ''}; failing fast until ${retryAt}`,
      { serverId: this.serverId, circuit: this.state, consecutiveFailures: this.failures, retryAt, lastError: this.lastError });
  }

  restartingError(): RpcError {
    const retryAt = iso(this.restartAt);
    return new RpcError(-32006,
      `Downstream ${this.serverId} unavailable: restarting after ${this.failures} consecutive failure(s), ${retryAt ? `next retry at ${retryAt}` : 'restart in progress'}`,
      { serverId: this.serverId, circuit: this.state, consecutiveFailures: this.failures, retryAt, lastError: this.lastError });
  }
}
