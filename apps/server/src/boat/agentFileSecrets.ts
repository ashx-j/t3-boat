const EXAMPLE_NAME = /[.-](?:example|sample|template|dist)$/i;
const SECRET_NAME =
  /^(?:\.env(?:[.-].*)?|\.envrc|\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.htpasswd|\.git-credentials|\.?(?:credentials?|secrets?|tokens?)(?:\.(?!mdx?$|txt$)[^.]+)?|auth\.json|service[-_]account.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:env|pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|asc|gpg))$/i;

/** Whether a file of this name holds a sign-in or a key by convention. */
export const isSecretFileName = (name: string) =>
  SECRET_NAME.test(name) && !EXAMPLE_NAME.test(name);

/** Group 1 is the random part. Text about keys has placeholders there, such as `xxxx`. */
const SECRETS = [
  /\bsk-(?:ant-|or-v1-|proj-|svcacct-|admin-)?([A-Za-z0-9_-]{32,})/g,
  /\bgh[pousr]_([A-Za-z0-9]{36,})/g,
  /\bgithub_pat_([A-Za-z0-9_]{50,})/g,
  /\bglpat-([A-Za-z0-9_-]{20,})/g,
  /\bxox[abeoprs]-([A-Za-z0-9-]{20,})/g,
  /\bxapp-([A-Za-z0-9-]{20,})/g,
  /\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g,
  /\bAIza([0-9A-Za-z_-]{35})/g,
  /\b(?:sk|rk|whsec)_(?:live_|test_)?([A-Za-z0-9]{24,})/g,
  /\b(?:npm|hf|gsk|r8|boat|dop_v1|shpat|lin_api|ntn|secret|figd)_([A-Za-z0-9]{32,})/g,
  /\b(?:xai|pplx|tvly)-([A-Za-z0-9]{32,})/g,
  /\bpypi-([A-Za-z0-9_-]{50,})/g,
  /\bSG\.([A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,})/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----\s+([A-Za-z0-9+/=\s:,-]{40,})/g,
  /\bBearer\s+([A-Za-z0-9._~+/-]{24,})/gi,
  // A long mixed value next to a word such as `token`, in code or in a settings file.
  /(?:api[_-]?key|token|secret|passw(?:or)?d|credential)s?["'`]?\s*(?:[:=]|=>)\s*["'`]?([A-Za-z0-9+=]{24,})/gi,
];

const looksRandom = (value: string) =>
  /\d/.test(value) && /[a-z]/i.test(value) && new Set(value).size >= 10 && !/EXAMPLE/.test(value);

/** Whether the text of a file holds something that looks like a key, a token or a password. */
export const hasSecret = (text: string) =>
  SECRETS.some((pattern) =>
    text.matchAll(pattern).some(([, random]) => random !== undefined && looksRandom(random)),
  );
