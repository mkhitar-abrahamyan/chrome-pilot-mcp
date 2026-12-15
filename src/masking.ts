export const MASK = '•••';

const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-|one-time-code|current-password|new-password)/i;
const SENSITIVE_WORDS =
  /\b(pw|pwd|pass|password|passwd|passcode|passphrase|secret|token|otp|pin|ssn|iban|cvv|cvc|api ?key|private ?key|security ?code|card ?(number|num|no)|cc ?(number|num))\b/i;

const SENSITIVE_QUERY_KEYS =
  /^(token|access_token|refresh_token|id_token|api_?key|apikey|key|secret|password|passwd|pwd|code|session|session_id|sig|signature|auth|authorization|jwt)$/i;

const BEARER_OR_JWT =
  /(Bearer\s+[A-Za-z0-9\-._~+/]+=*|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;

export function splitWords(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase();
}

export interface FieldMetadata {
  type?: string | null;
  autocomplete?: string | null;
  name?: string | null;
  id?: string | null;
  ariaLabel?: string | null;
  placeholder?: string | null;
  labelText?: string | null;
  hasMaskAttr?: boolean;
}

export function isSensitiveField(meta: FieldMetadata): boolean {
  if (meta.hasMaskAttr) return true;
  const type = (meta.type || '').toLowerCase();
  if (type === 'password' || type === 'hidden') return true;
  if (meta.autocomplete && SENSITIVE_AUTOCOMPLETE.test(meta.autocomplete)) return true;

  const combined = [
    meta.name,
    meta.id,
    meta.ariaLabel,
    meta.placeholder,
    meta.labelText,
  ]
    .filter(Boolean)
    .join(' ');

  if (!combined) return false;
  return SENSITIVE_WORDS.test(splitWords(combined));
}

export function toEnvVarName(meta: FieldMetadata): string {
  const raw =
    meta.labelText ||
    meta.ariaLabel ||
    meta.placeholder ||
    meta.name ||
    meta.id ||
    'SECRET_VALUE';

  const normalized = splitWords(raw)
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Z0-9_]/gi, '')
    .toUpperCase();

  return `E2E_${normalized || 'SECRET_VALUE'}`;
}

export function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = MASK;
      parsed.password = MASK;
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.test(key)) {
        parsed.searchParams.set(key, MASK);
      }
    }
    return parsed.toString().replace(BEARER_OR_JWT, MASK);
  } catch {
    return rawUrl.replace(BEARER_OR_JWT, MASK);
  }
}

export function sanitizeText(text: string): string {
  return text.replace(BEARER_OR_JWT, MASK);
}

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_WORDS.test(splitWords(key)) || SENSITIVE_QUERY_KEYS.test(key);
}

export function sanitizeResponseSnippet(raw: string, maxChars = 400): string {
  const cleaned = sanitizeText(raw).replace(
    /("(?:password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_?key|authorization|jwt|session|cookie|cvv|cvc|ssn)"\s*:\s*)"[^"]*"/gi,
    `$1"${MASK}"`,
  );
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) + '…' : cleaned;
}
