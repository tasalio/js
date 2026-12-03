// Mirrors spec/contracts/*.json; test/contracts.test.ts keeps them equal.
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
  /^Loading (?:CSS )?chunk \d+ failed/,
];

export const SENSITIVE = ['password', 'passwd', 'pwd', 'secret', 'token', 'auth', 'authorization', 'api key', 'apikey', 'private key', 'jwt', 'bearer', 'session', 'session id', 'sessionid', 'sid', 'cookie', 'set cookie', 'csrf', 'xsrf', 'credential', 'credentials', 'card number', 'cvv', 'ssn', 'iban'];
