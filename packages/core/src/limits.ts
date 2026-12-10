// Mirrors spec/contracts/*.json; test/core.test.ts keeps them equal.
export const MAX_BATCH_ITEMS = 1000;
export const MAX_ERROR_ITEMS = 50;
export const MAX_BODY_BYTES = 5_242_880;
export const MAX_PROPS = 255;
export const MAX_STRING = 255;
export const MAX_DEPTH = 3;
export const MAX_EXCEPTIONS = 5;
export const MAX_FRAMES = 50;
export const MAX_TYPE = 256;
export const MAX_MESSAGE = 8192;
export const MAX_STACK_RAW = 16384;
export const MAX_FRAME_STRING = 512;
export const MAX_BREADCRUMBS = 50;
export const MAX_TAGS = 32;
export const MAX_TAG_KEY = 32;
export const MAX_TAG_VALUE = 200;
export const MAX_TRAIT_VALUE = 255;
export const MAX_TRAIT_KEY = 128;
export const MAX_TRAITS = 100;
export const MAX_AGE_MS = 7 * 86_400_000;

export const BLOCKED_IDS = ['anonymous', 'guest', 'distinct_id', 'distinctid', 'device_id', 'deviceid', 'user_id', 'userid', 'id', 'undefined', 'null', 'nan', 'none', 'true', 'false', '0', '[object object]'];

export const RESERVED_TRAITS = ['$email', '$name', '$username', '$avatar', '$created'];
export const TRAIT_ALIASES: Record<string, string> = { email: '$email', name: '$name', username: '$username', avatar: '$avatar', created: '$created', createdat: '$created' };

export const DENY_MESSAGES = ['ResizeObserver loop limit exceeded', 'ResizeObserver loop completed with undelivered notifications', 'Script error.', 'Non-Error promise rejection captured', 'Non-Error exception captured'];
export const NON_APP_SCHEMES = ['chrome-extension://', 'moz-extension://', 'safari-extension://', 'safari-web-extension://', 'chrome://', 'about:'];
export const BROWSER_NOISE = [
  /^Script error\.?$/,
  /^ResizeObserver loop/,
  /^Cannot redefine property: googletag$/,
  /^Can't find variable: gmo$/,
  /^undefined is not an object \(evaluating 'a\.[A-Z]'\)$/,
  /^vv\(\)\.getRestrictions is not a function$/,
  /_AutofillCallbackHandler/,
  /^Object Not Found Matching Id:\d+/,
  /^Java exception was raised during method invocation$/,
  /Cannot redefine property: (?:ethereum|solana)/,
  /^Non-Error promise rejection captured with value: Object Not Found Matching Id/,
  /^Blocked a frame with origin/,
  /__firefox__/,
  /__gCrWeb/,
  /isolatedAPI\.contexts\.topHostname/,
  /^No response from target$/,
];

export const SENSITIVE = ['password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'auth', 'authorization', 'api key', 'apikey', 'private key', 'jwt', 'bearer', 'session', 'session id', 'sessionid', 'sid', 'cookie', 'set cookie', 'csrf', 'xsrf', 'credential', 'credentials', 'signature', 'dsn', 'connection string', 'card number', 'cvv', 'cvc', 'pin', 'otp', 'ssn', 'iban'];

/** Strings are cut to their limit plus this before redaction and to the limit after, so a secret is never half cut (spec section 19.3). */
export const SLACK = 1024;
export const REDACT_MIN_BYTES = 8;
export type RedactCheck = 'credential' | 'luhn' | 'iban_mod97';
/** `lead` names the run a pattern begins with and keeps: a URL's scheme, or the start of a key's name. */
export const REDACT: readonly (readonly [pattern: RegExp, replace: string, check?: RedactCheck, lead?: 'scheme' | 'name'])[] = [
  [/-----BEGIN[A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----|[\s\S]*$)/g, '[Filtered]'],
  [/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[Filtered]@', undefined, 'scheme'],
  [/([?&#;][^=&#\s]*(?:token|passw|pwd|secret|api[_-]?key|access[_-]?key|signature|credential|auth)[^=&#\s]*=|[?&#;](?:sig|key|code)=)[^&#\s"'<>]+/gi, '$1[Filtered]'],
  [/([A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|api[_-]?key|token|private[_-]?key|credential)[A-Za-z0-9_.-]*["']?[ \t]*[:=][ \t]*["']?)([^\s"',;&{}\[][^\s"',;&{}]{3,})/gi, '$1[Filtered]', undefined, 'name'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*)?/g, '[Filtered]'],
  [/\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|[a-z]{3}_sk_[A-Za-z0-9]{10,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|npm_[A-Za-z0-9]{36}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g, '[Filtered]'],
  [/\b(Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})/gi, '$1 [Filtered]', 'credential'],
  [/\b[2-6](?:[ -]?[0-9]){12,18}\b/g, '[Filtered]', 'luhn'],
  [/\b[A-Z]{2}[0-9]{2}(?:[ ]?[A-Z0-9]){11,30}\b/g, '[Filtered]', 'iban_mod97'],
];

export const BOTS = ['Googlebot', 'Bingbot', 'AhrefsBot', 'SemrushBot', 'YandexBot', 'DuckDuckBot', 'Baiduspider', 'facebookexternalhit', 'Twitterbot', 'Applebot', 'PetalBot', 'HeadlessChrome', 'PhantomJS', 'Lighthouse', 'Tasalio-Uptime'];

export const OTLP_VALUE = 2048;
export const OTLP_LONG_VALUE = 16384;
export const OTLP_LONG_KEYS = ['exception.stacktrace', 'db.query.text', 'db.statement'];
export const OTLP_BODY = 32768;
export const OTLP_NAME = 512;
export const OTLP_ATTRIBUTES = 128;
