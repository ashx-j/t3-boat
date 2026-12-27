const EXAMPLE_NAME = /[.-](?:example|sample|template|dist)$/i;
const SECRET_NAME = new RegExp(
  `^(?:${[
    String.raw`\.env(?:[.-].*)?|\.envrc|.*\.(?:env|tfvars|tfvars\.json|tfstate|tfstate\..*)`,
    String.raw`\.netrc|_netrc|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|\.s3cfg|\.boto`,
    String.raw`\.git-credentials|\.vault-token|(?:.*\.)?kubeconfig(?:\..*)?|auth\.json`,
    String.raw`\.(?:ssh|aws|azure|gcloud|gnupg|kube|docker|password-store)`,
    String.raw`\.?(?:credentials?|secrets?|tokens?|passwords?|passwd|api[-_]?keys?)(?:\.(?!mdx?$)[^.]+)?`,
    String.raw`.*credentials?.*\.json|.*[-_.](?:tokens?|secrets?)\.json|client[-_]?secrets?.*\.json|service[-_]account.*\.json`,
    String.raw`id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|asc|gpg|age)`,
  ].join("|")})$`,
  "i",
);

/** Whether a file or a folder of this name holds a sign-in or a key by convention. */
export const isSecretFileName = (name: string) =>
  SECRET_NAME.test(name) && !EXAMPLE_NAME.test(name);

const LOCAL_DATA_NAME =
  /(?:\.(?:db3?|sqlite\d?|mdb|ldb|log|jsonl|ndjson|har|dump|bak)(?:[-.](?:wal|shm|journal|gz|\d+))*|(?:^|[-_.])history|^cookies?(?:\..*)?|^.*storage[-_]?state.*|^login data.*|^local state|^settings\.local\.json)$/i;

/** Whether a file of this name is what a program wrote for itself, such as a chat or a session. */
export const isLocalDataName = (name: string) => LOCAL_DATA_NAME.test(name);

const looksRandom = (value: string) =>
  /\d/.test(value) && /[a-z]/i.test(value) && new Set(value).size >= 10 && !/EXAMPLE/.test(value);
const isPassword = (value: string) =>
  /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
const isUrlPassword = (value: string) => /\d/.test(value) && /[a-z]/i.test(value);
/** `name:password` in base64, which text such as `Basic Authentication` is not. */
const isBasicAuth = (value: string) =>
  /^[\x20-\x7e]+:[\x20-\x7e]+$/.test(Buffer.from(value, "base64").toString("latin1"));
const always = () => true;

const KEY_NAMES =
  "(?:api|access|account|auth|client|deploy|encryption|license|master|private|secret|service|session|shared|signing)[-_]?key|token|secret|passw(?:or)?d|passphrase|pwd|credential";

/**
 * Group 1 is what the check looks at. Text about keys has placeholders there, such as `xxxx`. A run
 * that something has to follow has a limit, so that one long line cannot take the scan forever.
 */
const SECRETS: ReadonlyArray<readonly [pattern: RegExp, check: (value: string) => boolean]> = [
  // Keys that start like no other text does.
  [/\bsk-(?:ant-|or-v1-|proj-|svcacct-|admin-)?([A-Za-z0-9_-]{32,})/g, looksRandom],
  [/\bgh[pousr]_([A-Za-z0-9]{36,})/g, looksRandom],
  [/\bgithub_pat_([A-Za-z0-9_]{50,})/g, looksRandom],
  [/\bgl(?:pat|oas|dt|rt|rtr|cbt|ptt|ft|imt|agent|soat|ffct|wt)-([\w.-]{20,})/g, looksRandom],
  [/\bxox[abeoprs]-([A-Za-z0-9-]{20,})/g, looksRandom],
  [/\bxapp-([A-Za-z0-9-]{20,})/g, looksRandom],
  [/\bhooks\.slack\.com\/(?:services|workflows|triggers)\/([\w/-]{20,})/g, looksRandom],
  [/\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{5,30}\/[\w-]{30,})/g, looksRandom],
  [/(?<!\d)\d{8,10}:(AA[\w-]{32,})/g, looksRandom],
  [/\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g, looksRandom],
  [/\bAIza([\w-]{35})/g, looksRandom],
  [/\bya29\.([\w.-]{20,})/g, looksRandom],
  [/(?<![\w/])1\/\/0([\w-]{30,})/g, looksRandom],
  [/\bGOCSPX-([\w-]{20,})/g, looksRandom],
  [/\b(?:sk|rk|whsec)_(?:live_|test_)?([A-Za-z0-9]{24,})/g, looksRandom],
  [/\b(?:npm|hf|gsk|r8|boat|dop_v1|lin_api|ntn|secret|figd)_([A-Za-z0-9]{32,})/g, looksRandom],
  [/\b(?:phx|phc|rnd|vcp|fm2|nf[pcoub]|sbp|sntry[su])_([\w+/=-]{30,})/g, looksRandom],
  [/\bsb_secret_([\w-]{20,})/g, looksRandom],
  [/\bdckr_[po]at_([\w-]{20,})/g, looksRandom],
  [/\bshp(?:at|ca|pa|ss|ua|sa)_([A-Fa-f0-9]{32})/g, looksRandom],
  [/\bgl(?:c|sa)_([\w+/=]{30,})/g, looksRandom],
  [/\b(?:xai|pplx|tvly)-(?:dev-|prod-)?([\w-]{20,})/g, looksRandom],
  [/\bfc-([a-f0-9]{32})/g, looksRandom],
  [/\b(?:PMAK|CFPAT|pul)-([\w-]{30,})/g, looksRandom],
  [/\bpat([A-Za-z0-9]{14}\.[a-f0-9]{64})/g, looksRandom],
  [/\bAT(?:ATT|CTT|BB)([\w=-]{24,})/g, looksRandom],
  [/\bdapi([a-f0-9]{32})/g, looksRandom],
  [/\btskey-([\w-]{16,})/g, looksRandom],
  [/\bhv[sbr]\.([\w-]{20,})/g, looksRandom],
  [/\bops_(eyJ[\w+/=-]{40,})/g, looksRandom],
  [/\bA3-([A-Z0-9]{6}(?:-[A-Z0-9]{5,6}){4,5})/g, looksRandom],
  [/\bAGE-SECRET-KEY-(?:PQ-)?(1[A-Z0-9]{50,})/g, looksRandom],
  [/\bpypi-([\w-]{50,})/g, looksRandom],
  [/\bSG\.([\w-]{20,80}\.[\w-]{40,})/g, looksRandom],
  [/(?<![\w-])eyJ[\w-]{10,1000}\.(eyJ[\w-]{10,4000}\.[\w-]{10,})/g, looksRandom],
  [/(-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY)/g, always],
  // The same in base64, as a Kubernetes file has it.
  [/(LS0tLS1CRUdJTi)/g, always],
  // Ways to hand over a sign-in.
  [/\bBearer\s{1,4}([\w.~+/-]{24,})/gi, looksRandom],
  [/\bBasic\s{1,4}([A-Za-z0-9+/]{8,400}={0,2})/gi, isBasicAuth],
  [/["']auth["']\s{0,4}:\s{0,4}["']([A-Za-z0-9+/]{8,400}={0,2})["']/gi, isBasicAuth],
  [/\b_auth(?:Token)?\s{0,4}=\s{0,4}["']?([\w+/=.-]{8,})/gi, isUrlPassword],
  [/:\/\/[^\s:/@"'`<>]{0,200}:([^\s/@"'`<>]{3,200})@/g, isUrlPassword],
  // A value next to a name that says what it is, in code, in a settings file or as an option.
  [
    new RegExp(
      `(?:${KEY_NAMES})s?["'\`\\]]{0,2}\\s{0,8}(?:[:=]|=>|:=)\\s{0,8}["'\`]?([\\w+=./-]{20,})`,
      "gi",
    ),
    looksRandom,
  ],
  [
    new RegExp(`--?(?:[a-z]+-)?(?:${KEY_NAMES})\\s{1,4}["'\`]?([\\w+=./-]{20,})`, "gi"),
    looksRandom,
  ],
  [
    /(?:passw(?:or)?d|passphrase|pwd|\bpass)["'`\]]{0,2}\s{0,8}(?:[:=]|=>)\s{0,8}["'`]?([^\s"'`,;]{8,200})/gi,
    isPassword,
  ],
];

/** Whether the text of a file holds something that looks like a key, a token or a password. */
export function hasSecret(content: string) {
  // UTF-16 has one in every second place.
  const text = content.replaceAll("\0", "");
  return SECRETS.some(([pattern, check]) =>
    text.matchAll(pattern).some(([, value]) => value !== undefined && check(value)),
  );
}
