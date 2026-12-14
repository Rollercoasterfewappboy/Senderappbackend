const DEFAULT_SMTP_CONFIG = Object.freeze({
  multithreadingEnabled: false,
  threadCount: 5,
  maxConcurrentConnections: 5,
  connectionTimeout: 30000,
  autoAdjustThreads: false,
  sendingDelayEnabled: false,
  sendingDelay: 0,
  sendingDelayUnit: 'seconds',
  delayScope: 'global',
  randomizedDelayEnabled: false,
  minimumDelay: 0,
  maximumDelay: 0,
  retryEnabled: false,
  maxRetryAttempts: 3,
});

const booleanFields = [
  'multithreadingEnabled',
  'autoAdjustThreads',
  'sendingDelayEnabled',
  'randomizedDelayEnabled',
  'retryEnabled',
];

function normalizeSmtpConfig(config = {}) {
  const asNumber = (value, fallback) => value === undefined || value === null || value === ''
    ? fallback
    : Number(value);
  const asBoolean = (value, fallback) => {
    if (value === undefined || value === null) return fallback;
    return value === true || value === 'true' || value === 1 || value === '1';
  };
  const normalized = {
    ...config,
    ...DEFAULT_SMTP_CONFIG,
    multithreadingEnabled: asBoolean(config.multithreadingEnabled, DEFAULT_SMTP_CONFIG.multithreadingEnabled),
    threadCount: asNumber(config.threadCount, DEFAULT_SMTP_CONFIG.threadCount),
    maxConcurrentConnections: asNumber(config.maxConcurrentConnections, DEFAULT_SMTP_CONFIG.maxConcurrentConnections),
    connectionTimeout: asNumber(config.connectionTimeout, DEFAULT_SMTP_CONFIG.connectionTimeout),
    autoAdjustThreads: asBoolean(config.autoAdjustThreads, DEFAULT_SMTP_CONFIG.autoAdjustThreads),
    sendingDelayEnabled: asBoolean(config.sendingDelayEnabled, DEFAULT_SMTP_CONFIG.sendingDelayEnabled),
    sendingDelay: asNumber(config.sendingDelay, DEFAULT_SMTP_CONFIG.sendingDelay),
    sendingDelayUnit: config.sendingDelayUnit || DEFAULT_SMTP_CONFIG.sendingDelayUnit,
    delayScope: config.delayScope || DEFAULT_SMTP_CONFIG.delayScope,
    randomizedDelayEnabled: asBoolean(config.randomizedDelayEnabled, DEFAULT_SMTP_CONFIG.randomizedDelayEnabled),
    minimumDelay: asNumber(config.minimumDelay, DEFAULT_SMTP_CONFIG.minimumDelay),
    maximumDelay: asNumber(config.maximumDelay, DEFAULT_SMTP_CONFIG.maximumDelay),
    retryEnabled: asBoolean(config.retryEnabled, DEFAULT_SMTP_CONFIG.retryEnabled),
    maxRetryAttempts: asNumber(config.maxRetryAttempts, DEFAULT_SMTP_CONFIG.maxRetryAttempts),
  };

  if (typeof normalized.threadCount !== 'number' || !Number.isInteger(normalized.threadCount) || normalized.threadCount < 1 || normalized.threadCount > 30) {
    throw new Error('Thread count must be an integer from 1 to 30');
  }
  if (typeof normalized.maxConcurrentConnections !== 'number' || !Number.isInteger(normalized.maxConcurrentConnections) || normalized.maxConcurrentConnections < 1 || normalized.maxConcurrentConnections > 30) {
    throw new Error('Maximum SMTP connections must be an integer from 1 to 30');
  }
  if (typeof normalized.connectionTimeout !== 'number' || !Number.isInteger(normalized.connectionTimeout) || normalized.connectionTimeout < 1000 || normalized.connectionTimeout > 120000) {
    throw new Error('SMTP connection timeout must be between 1000 and 120000 milliseconds');
  }
  if (!['seconds', 'milliseconds'].includes(normalized.sendingDelayUnit)) {
    throw new Error('Sending delay unit must be seconds or milliseconds');
  }
  if (!['global', 'per-thread'].includes(normalized.delayScope)) {
    throw new Error('Delay scope must be global or per-thread');
  }

  const maxDelay = normalized.sendingDelayUnit === 'seconds' ? 3600 : 3600000;
  for (const field of ['sendingDelay', 'minimumDelay', 'maximumDelay']) {
    const value = normalized[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maxDelay) {
      throw new Error(`${field} must be between 0 and ${maxDelay} ${normalized.sendingDelayUnit}`);
    }
  }
  if (normalized.minimumDelay > normalized.maximumDelay) {
    throw new Error('Minimum sending delay cannot exceed maximum sending delay');
  }
  if (typeof normalized.maxRetryAttempts !== 'number' || !Number.isInteger(normalized.maxRetryAttempts) || normalized.maxRetryAttempts < 0 || normalized.maxRetryAttempts > 10) {
    throw new Error('Maximum retry attempts must be an integer from 0 to 10');
  }
  for (const field of booleanFields) {
    normalized[field] = asBoolean(normalized[field], DEFAULT_SMTP_CONFIG[field]);
  }
  normalized.sendingDelay = Number(normalized.sendingDelay);
  normalized.minimumDelay = Number(normalized.minimumDelay);
  normalized.maximumDelay = Number(normalized.maximumDelay);
  normalized.port = config.port ? String(config.port) : '';
  normalized.enabled = config.enabled !== false;
  normalized.requireAuth = !(config.requireAuth === false || config.requireAuth === 'false' || config.requireAuth === '0' || config.requireAuth === 0);
  normalized.encryption = ['ssl', 'tls', 'none'].includes(config.encryption) ? config.encryption : 'ssl';
  return normalized;
}

function getDelayMilliseconds(config, random = Math.random) {
  if (!config?.sendingDelayEnabled) return 0;
  const unitFactor = config.sendingDelayUnit === 'milliseconds' ? 1 : 1000;
  const min = config.randomizedDelayEnabled ? config.minimumDelay : config.sendingDelay;
  const max = config.randomizedDelayEnabled ? config.maximumDelay : config.sendingDelay;
  const selected = min + random() * Math.max(0, max - min);
  return Math.round(selected * unitFactor);
}

module.exports = {
  DEFAULT_SMTP_CONFIG,
  normalizeSmtpConfig,
  getDelayMilliseconds,
};
