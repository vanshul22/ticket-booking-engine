export const STRATEGIES = ['naive', 'pessimistic', 'optimistic', 'redlock'] as const;
export type StrategyName = (typeof STRATEGIES)[number];

const LOCAL_WEBHOOK_SECRET = 'whsec_local_simulator_only';

export interface Config {
  production: boolean;
  host: string;
  port: number;
  workers: number;
  logLevel: string;
  databaseUrl: string;
  poolSize: number;
  /** Longest a request may wait for a database connection before it is shed. */
  dbConnectTimeoutMs: number;
  redisUrls: string[];
  /** Put in front of every Redis key, so several apps can share one database. */
  redisKeyPrefix: string;
  /** Longest a single Redis command may take before it counts as failed. */
  redisTimeoutMs: number;
  strategy: StrategyName;
  /** How long a user keeps seats while paying. */
  holdTtlMs: number;
  /** How long a Redlock mutex lives. Covers one check-then-write, NOT the hold. */
  lockTtlMs: number;
  /** When false, the redlock strategy trusts the lock alone (unsafe, for demos). */
  redlockDbGuard: boolean;
  /** Artificial gap between read and write that makes the naive race obvious. */
  naiveRaceMs: number;
  sweepIntervalMs: number;
  webhookSecret: string;
  rateLimitBurst: number;
  rateLimitPerSecond: number;
  /** Requests waiting for a DB connection before new holds are shed with 503. */
  maxDbQueue: number;
  /** Server-wide cap on writes, protecting free hosting quotas. 0 turns it off. */
  maxWritesPerSecond: number;
  /** Exposes the simulated payment provider used by the web page. */
  demoMode: boolean;
  /** Bookings older than this go back on sale, so a public demo never sells out. 0 is off. */
  demoRecycleMs: number;
  /** Create tables at startup if they do not exist. Never drops anything. */
  autoInitDb: boolean;
  /** Shown as the source code link on the web page. */
  repoUrl: string;
  /** The address people use, with no trailing slash. Needed for canonical and sharing tags. */
  publicUrl: string;
  /** Sites allowed to show this page in a frame, as origins. Empty means nobody. */
  embedOrigins: string[];
}

/** Keeps only well-formed web origins, so a typo can never loosen the frame policy. */
function parseOrigins(raw: string): string[] {
  const origins: string[] = [];
  for (const item of raw.split(',')) {
    const text = item.trim();
    if (!text) continue;
    try {
      const url = new URL(text);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.push(url.origin);
    } catch {
      // not a web address: ignore it
    }
  }
  return origins;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

function flag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw === 'true';
}

function strategyFromEnv(): StrategyName {
  const raw = process.env.STRATEGY ?? 'pessimistic';
  if (!(STRATEGIES as readonly string[]).includes(raw)) {
    throw new Error(`STRATEGY must be one of ${STRATEGIES.join(', ')}, got "${raw}"`);
  }
  return raw as StrategyName;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const production = overrides.production ?? process.env.NODE_ENV === 'production';
  const config: Config = {
    production,
    host: process.env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    port: num('PORT', 4100),
    workers: num('WORKERS', 1),
    logLevel: process.env.LOG_LEVEL ?? 'warn',
    databaseUrl: process.env.DATABASE_URL ?? 'postgres://tickets:tickets@127.0.0.1:55432/tickets',
    poolSize: num('POOL_SIZE', 20),
    dbConnectTimeoutMs: num('DB_CONNECT_TIMEOUT_MS', 5_000),
    redisUrls: (
      process.env.REDIS_URLS ??
      'redis://127.0.0.1:16379,redis://127.0.0.1:16380,redis://127.0.0.1:16381'
    )
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean),
    redisKeyPrefix: process.env.REDIS_KEY_PREFIX ?? '',
    redisTimeoutMs: num('REDIS_TIMEOUT_MS', 500),
    strategy: strategyFromEnv(),
    holdTtlMs: num('HOLD_TTL_MS', 120_000),
    lockTtlMs: num('LOCK_TTL_MS', 3_000),
    redlockDbGuard: process.env.REDLOCK_DB_GUARD !== 'false',
    naiveRaceMs: num('NAIVE_RACE_MS', 20),
    sweepIntervalMs: num('SWEEP_INTERVAL_MS', 1_000),
    webhookSecret: process.env.WEBHOOK_SECRET ?? LOCAL_WEBHOOK_SECRET,
    rateLimitBurst: num('RATE_LIMIT_BURST', 10),
    rateLimitPerSecond: num('RATE_LIMIT_PER_SECOND', 5),
    maxDbQueue: num('MAX_DB_QUEUE', 500),
    maxWritesPerSecond: num('MAX_WRITES_PER_SECOND', 0),
    demoMode: flag('DEMO_MODE', !production),
    demoRecycleMs: num('DEMO_RECYCLE_MS', 0),
    autoInitDb: flag('AUTO_INIT_DB', production),
    repoUrl: process.env.REPO_URL ?? '',
    // Render sets RENDER_EXTERNAL_URL itself, so sharing tags are right even if this is unset.
    publicUrl: (process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? '').replace(/\/+$/, ''),
    embedOrigins: parseOrigins(process.env.EMBED_ORIGINS ?? ''),
    ...overrides,
  };
  if (!config.publicUrl) config.publicUrl = `http://${config.host}:${config.port}`;

  // The local default is public in the source code: anyone could forge a payment with it.
  if (config.production && [LOCAL_WEBHOOK_SECRET, ''].includes(config.webhookSecret)) {
    throw new Error('WEBHOOK_SECRET must be set to a private value in production');
  }
  return config;
}
