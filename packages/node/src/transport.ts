import {
  type ActorType,
  type AuditScope,
  AuditstreamError,
  audit,
  type CachedScopePayload,
  codeAt,
  getCachedScopePayload,
  hasForbiddenPrototypeKey,
  isPlainObject,
  MAX_PAYLOAD_BYTES,
  OrderedJsonObject,
  rawJsonHasOverflowNumber,
  readOwnPropertySafe,
  readValidatedActorCore,
  readValidatedKnownContext,
  serializeScopeParts,
} from "./context.js";

/**
 * Maximum character length of an unpadded base64url actor payload in a trailing SQL comment
 * (`ceil(512 * 4 / 3) = 683` per Auditstream Specification 0.2).
 */
export const MAX_ENCODED_COMMENT_CHARS: 683 = 683;

/**
 * Mechanism that produced a decoded actor payload (`spec/transport.md`).
 */
export type ActorSource = "set_config" | "comment" | "jwt" | "invalid";

/**
 * Result returned by {@link decodeScope} when inspecting a SQL statement's trailing comment.
 */
export interface DecodedTransport {
  /** Decoded actor object, or `null` when absent or malformed. */
  readonly actor: Record<string, unknown> | null;
  /** Decoded execution context object, or `null` when absent or malformed. */
  readonly context: Record<string, unknown> | null;
  /** Transport source (`"comment"`, `"invalid"`, or `null` when no `auditstream` tag is present). */
  readonly actorSource: "comment" | "invalid" | null;
}

const VALID_ACTOR_TYPES: ReadonlySet<string> = new Set<ActorType>([
  "user",
  "api_key",
  "ai_agent",
  "service",
  "system",
]);
const KNOWN_CONTEXT_KEYS: readonly string[] = ["requestId", "source", "ip", "userAgent"];

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_DECODE_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_DECODE_LUT[BASE64URL_ALPHABET.codePointAt(i) ?? 0] = i;
}

const TAIL_SLICE_CHARS = 4096;

// Preserve leading UTF-8 BOM (0xEF 0xBB 0xBF) so JSON.parse() rejects it, matching PostgreSQL
// convert_from(..., 'UTF8')::jsonb (which does not strip BOM and yields actor_source = 'invalid').
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function getOwnValue(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidOptionalNonEmptyString(obj: Record<string, unknown>, key: string): boolean {
  return !Object.hasOwn(obj, key) || isNonEmptyString(obj[key]);
}

function isValidNestedActorObject(value: unknown): boolean {
  if (!isPlainObject(value) || hasForbiddenPrototypeKey(value)) {
    return false;
  }
  const type = getOwnValue(value, "type");
  const id = getOwnValue(value, "id");
  return (
    typeof type === "string" &&
    VALID_ACTOR_TYPES.has(type) &&
    isNonEmptyString(id) &&
    !Object.hasOwn(value, "onBehalfOf") &&
    isValidOptionalNonEmptyString(value, "tenant")
  );
}

/** Internal Spec 0.2 actor payload validator shared with `history.ts`. */
export function isValidActorObject(value: unknown): boolean {
  try {
    if (!isPlainObject(value) || hasForbiddenPrototypeKey(value)) {
      return false;
    }
    const type = getOwnValue(value, "type");
    const id = getOwnValue(value, "id");
    if (
      typeof type !== "string" ||
      !VALID_ACTOR_TYPES.has(type) ||
      !isNonEmptyString(id) ||
      !isValidOptionalNonEmptyString(value, "tenant")
    ) {
      return false;
    }
    if (Object.hasOwn(value, "onBehalfOf")) {
      return isValidNestedActorObject(getOwnValue(value, "onBehalfOf"));
    }
    return true;
  } catch {
    return false;
  }
}

/** Internal Spec 0.2 context payload validator shared with `history.ts`. */
export function isValidContextObject(value: unknown): value is Record<string, unknown> {
  try {
    if (!isPlainObject(value) || hasForbiddenPrototypeKey(value)) {
      return false;
    }
    for (const key of KNOWN_CONTEXT_KEYS) {
      if (!isValidOptionalNonEmptyString(value, key)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Internal RFC 4648 unpadded base64url encoder shared with `query.ts` cursors.
 */
export function encodeBase64UrlUnpadded(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  let i = 0;

  while (i + 2 < len) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const chunk = (b0 << 16) | (b1 << 8) | b2;
    out +=
      BASE64URL_ALPHABET.charAt((chunk >> 18) & 0x3f) +
      BASE64URL_ALPHABET.charAt((chunk >> 12) & 0x3f) +
      BASE64URL_ALPHABET.charAt((chunk >> 6) & 0x3f) +
      BASE64URL_ALPHABET.charAt(chunk & 0x3f);
    i += 3;
  }

  const remaining = len - i;
  if (remaining === 1) {
    const b0 = bytes[i] ?? 0;
    out +=
      BASE64URL_ALPHABET.charAt((b0 >> 2) & 0x3f) + BASE64URL_ALPHABET.charAt((b0 << 4) & 0x3f);
  } else if (remaining === 2) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const chunk = (b0 << 8) | b1;
    out +=
      BASE64URL_ALPHABET.charAt((chunk >> 10) & 0x3f) +
      BASE64URL_ALPHABET.charAt((chunk >> 4) & 0x3f) +
      BASE64URL_ALPHABET.charAt((chunk << 2) & 0x3f);
  }

  return out;
}

function decodeBase64UrlChar(encoded: string, index: number): number {
  const code = encoded.codePointAt(index) ?? 128;
  return code < 128 ? (BASE64URL_DECODE_LUT[code] ?? -1) : -1;
}

/**
 * Internal RFC 4648 unpadded base64url decoder shared with `query.ts` cursors.
 */
export function decodeBase64UrlUnpadded(
  encoded: string,
  maxLen: number = MAX_ENCODED_COMMENT_CHARS,
): Uint8Array | null {
  const len = encoded.length;
  if (len === 0 || len > maxLen || len % 4 === 1) {
    return null;
  }

  const byteLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(byteLen);
  const rem = len % 4;
  const fullEnd = len - rem;
  let outIdx = 0;

  for (let i = 0; i < fullEnd; i += 4) {
    const c0 = decodeBase64UrlChar(encoded, i);
    const c1 = decodeBase64UrlChar(encoded, i + 1);
    const c2 = decodeBase64UrlChar(encoded, i + 2);
    const c3 = decodeBase64UrlChar(encoded, i + 3);
    if ((c0 | c1 | c2 | c3) < 0) {
      return null;
    }
    out[outIdx++] = (c0 << 2) | (c1 >> 4);
    out[outIdx++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    out[outIdx++] = ((c2 & 0x03) << 6) | c3;
  }

  if (rem === 2) {
    const c0 = decodeBase64UrlChar(encoded, fullEnd);
    const c1 = decodeBase64UrlChar(encoded, fullEnd + 1);
    if ((c0 | c1) < 0) {
      return null;
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
  } else if (rem === 3) {
    const c0 = decodeBase64UrlChar(encoded, fullEnd);
    const c1 = decodeBase64UrlChar(encoded, fullEnd + 1);
    const c2 = decodeBase64UrlChar(encoded, fullEnd + 2);
    if ((c0 | c1 | c2) < 0) {
      return null;
    }
    out[outIdx++] = (c0 << 2) | (c1 >> 4);
    out[outIdx] = ((c1 & 0x0f) << 4) | (c2 >> 2);
  }

  return out;
}

/**
 * Locale-independent UTF-16 code-unit comparator matching `spec/transport.md` lexicographic
 * key ordering without depending on the host's default locale.
 */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

const KNOWN_NESTED_ACTOR_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "tenant",
  "onBehalfOf",
]);
const KNOWN_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(KNOWN_CONTEXT_KEYS);
const KNOWN_ACTOR_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "onBehalfOf",
  "tenant",
  "context",
]);

/**
 * Appends the unknown keys of `raw` to `members` in UTF-16 code-unit order, after the known keys
 * the caller already added. Returns whether it appended any.
 */
function appendCanonicalExtensionKeys(
  raw: Record<string, unknown>,
  members: [string, unknown][],
  knownKeys: ReadonlySet<string>,
  errorCode: "INVALID_ACTOR" | "INVALID_CONTEXT",
): boolean {
  const label = errorCode === "INVALID_CONTEXT" ? "context" : "actor";
  let sortedKeys: string[];
  try {
    sortedKeys = Object.keys(raw).sort(compareCodeUnits);
  } catch {
    throw new AuditstreamError(errorCode, `${label} is not JSON-serializable`);
  }

  let appendedAny = false;
  for (const key of sortedKeys) {
    if (knownKeys.has(key)) {
      continue;
    }
    const value = readOwnPropertySafe(raw, key, `${label}.${key}`, errorCode);
    if (value === undefined) {
      continue;
    }
    if (key === "toJSON" && typeof value === "function") {
      throw new AuditstreamError(errorCode, `${label} must not define a toJSON method`);
    }
    members.push([key, value]);
    appendedAny = true;
  }
  return appendedAny;
}

function canonicalizeNestedActor(raw: unknown): OrderedJsonObject {
  const { type, id, tenant } = readValidatedActorCore(raw, "actor.onBehalfOf", true);
  // Emit keys in strict spec/transport.md canonical order: type, id, tenant, then unknown keys.
  const members: [string, unknown][] = [
    ["type", type],
    ["id", id],
  ];
  if (tenant !== undefined) {
    members.push(["tenant", tenant]);
  }
  appendCanonicalExtensionKeys(
    raw as Record<string, unknown>,
    members,
    KNOWN_NESTED_ACTOR_KEYS,
    "INVALID_ACTOR",
  );
  return new OrderedJsonObject(members);
}

function canonicalizeContext(raw: unknown): OrderedJsonObject {
  // Emit keys in strict spec/transport.md canonical order: requestId, source, ip, userAgent, then
  // unknown keys.
  const members: [string, unknown][] = Object.entries(readValidatedKnownContext(raw));
  appendCanonicalExtensionKeys(
    raw as Record<string, unknown>,
    members,
    KNOWN_CONTEXT_KEY_SET,
    "INVALID_CONTEXT",
  );
  return new OrderedJsonObject(members);
}

function serializeCanonicalPayload(scope: AuditScope): { json: string; bytes: Uint8Array } {
  if (typeof scope !== "object" || scope === null) {
    throw new AuditstreamError("INVALID_ACTOR", "scope must be an object");
  }
  let rawActor: unknown;
  try {
    rawActor = scope.actor;
  } catch {
    throw new AuditstreamError("INVALID_ACTOR", "actor is not readable");
  }
  let rawContext: unknown;
  try {
    rawContext = scope.context;
  } catch {
    throw new AuditstreamError("INVALID_CONTEXT", "context is not readable");
  }

  const { type, id, tenant } = readValidatedActorCore(rawActor, "actor", false);
  const rawOnBehalfOf = readOwnPropertySafe(
    rawActor as Record<string, unknown>,
    "onBehalfOf",
    "actor.onBehalfOf",
    "INVALID_ACTOR",
  );
  const nested = rawOnBehalfOf === undefined ? undefined : canonicalizeNestedActor(rawOnBehalfOf);
  const canonicalContext = rawContext === undefined ? undefined : canonicalizeContext(rawContext);

  // Emit keys in strict spec/transport.md canonical order: type, id, onBehalfOf, tenant, context,
  // then unknown keys.
  const knownMembers: [string, unknown][] = [
    ["type", type],
    ["id", id],
  ];
  if (nested !== undefined) {
    knownMembers.push(["onBehalfOf", nested]);
  }
  if (tenant !== undefined) {
    knownMembers.push(["tenant", tenant]);
  }

  const extraMembers: [string, unknown][] = [];
  const hasExtras = appendCanonicalExtensionKeys(
    rawActor as Record<string, unknown>,
    extraMembers,
    KNOWN_ACTOR_KEYS,
    "INVALID_ACTOR",
  );

  return serializeScopeParts(
    new OrderedJsonObject(knownMembers),
    canonicalContext,
    hasExtras ? new OrderedJsonObject(extraMembers) : undefined,
  );
}

function getOrEncodeCached(cached: CachedScopePayload): string {
  if (cached.encoded === undefined) {
    cached.encoded = encodeBase64UrlUnpadded(cached.bytes);
  }
  return cached.encoded;
}

interface BlockCommentSpan {
  readonly start: number;
  readonly end: number;
  /** Closed and free of `/` in its body (the only shape the engine can read). */
  readonly valid: boolean;
}

interface SqlTailInfo {
  readonly endsInLineComment: boolean;
  /**
   * The text ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or
   * block comment, which PostgreSQL rejects. A tag appended to it would not be a comment: its first
   * `'` would close the open string and the rest would be read as SQL.
   */
  readonly endsInsideToken: boolean;
  readonly trailingBlockCommentBody: string | null;
  /** Block comments after the last SQL token (`--` comments may sit between them), in order. */
  readonly trailingComments: readonly BlockCommentSpan[];
}

type ParsedCommentTag =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "found"; readonly value: string };

/**
 * Matches PostgreSQL `scan.l` `space` (`[ \t\n\r\f\v]`) and `resolve_actor()`'s
 * `rtrim(..., E' \t\n\r\f\v;')`. Non-ASCII whitespace (such as `\u00A0`) is lexed as an
 * identifier character by PostgreSQL, not whitespace.
 */
function isSqlWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x09 ||
    code === 0x0c ||
    code === 0x0b
  );
}

function isNewlineCode(code: number): boolean {
  return code === 0x0a || code === 0x0d;
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code >= 0x80
  );
}

function isIdentContCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39) || code === 0x24;
}

function isDollarTagContCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39);
}

/**
 * Matches `spec/transport.md` sqlcommenter keys plus the unescaped `encodeURIComponent`
 * characters emitted by Drizzle 1.x and Prisma 7 (`A-Za-z0-9-_.!~*()%`).
 */
function isSqlcommenterKeyChar(code: number): boolean {
  if (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39)
  ) {
    return true;
  }
  return (
    code === 0x5f ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x25 ||
    code === 0x21 ||
    code === 0x7e ||
    code === 0x2a ||
    code === 0x28 ||
    code === 0x29
  );
}

function isLineCommentStart(sql: string, index: number): boolean {
  return sql.charCodeAt(index) === 0x2d && sql.charCodeAt(index + 1) === 0x2d;
}

function matchDollarQuoteTag(sql: string, start: number): string | null {
  if (start > 0 && isIdentContCode(codeAt(sql, start - 1))) {
    return null;
  }
  const next = codeAt(sql, start + 1);
  if (next === 0x24) {
    return "$$";
  }
  if (!isIdentStartCode(next)) {
    return null;
  }
  let j = start + 2;
  while (j < sql.length && isDollarTagContCode(codeAt(sql, j))) {
    j += 1;
  }
  return codeAt(sql, j) === 0x24 ? sql.slice(start, j + 1) : null;
}

/** Index returned by the token scanners for a string or quote that the text never closes. */
const UNTERMINATED = -1;

/** Returns the index after the closing quote, or `UNTERMINATED` when the text ends first. */
function skipQuotedToken(sql: string, start: number, quoteCode: number): number {
  const quote = quoteCode === 0x27 ? "'" : '"';
  let i = start + 1;
  for (;;) {
    const close = sql.indexOf(quote, i);
    if (close === -1) {
      return UNTERMINATED;
    }
    // A doubled quote is a quote character inside the token.
    if (sql.charCodeAt(close + 1) !== quoteCode) {
      return close + 1;
    }
    i = close + 2;
  }
}

function skipLineComment(
  sql: string,
  start: number,
): { readonly nextIndex: number; readonly terminated: boolean } {
  const len = sql.length;
  let i = start + 2;
  while (i < len) {
    const c = codeAt(sql, i);
    i += 1;
    if (isNewlineCode(c)) {
      return { nextIndex: i, terminated: true };
    }
  }
  return { nextIndex: len, terminated: false };
}

/**
 * Matches PostgreSQL `scan.l` `<xe>{quotecontinue}` (`{whitespace_with_newline}'`) so
 * multi-line `E'...'` continuations keep backslash escaping active across chunks.
 */
function matchQuoteContinue(sql: string, afterQuote: number): number {
  const len = sql.length;
  let j = afterQuote;
  let seenNewline = false;

  while (j < len) {
    const c = codeAt(sql, j);
    if (isSqlWhitespaceCode(c)) {
      seenNewline ||= isNewlineCode(c);
      j += 1;
    } else if (isLineCommentStart(sql, j)) {
      const line = skipLineComment(sql, j);
      if (!line.terminated) {
        return -1;
      }
      seenNewline = true;
      j = line.nextIndex;
    } else {
      return c === 0x27 && seenNewline ? j + 1 : -1;
    }
  }
  return -1;
}

/** Returns the index after the closing quote, or `UNTERMINATED` when the text ends first. */
function skipEscapeString(sql: string, start: number): number {
  const len = sql.length;
  let i = start + 2;
  while (i < len) {
    const c = codeAt(sql, i);
    if (c === 0x5c) {
      i += 2;
    } else if (c !== 0x27) {
      i += 1;
    } else if (codeAt(sql, i + 1) === 0x27) {
      i += 2;
    } else {
      const cont = matchQuoteContinue(sql, i + 1);
      if (cont === -1) {
        return i + 1;
      }
      i = cont;
    }
  }
  return UNTERMINATED;
}

function scanBlockComment(
  sql: string,
  start: number,
): { readonly nextIndex: number; readonly closed: boolean; readonly hasSlashInBody: boolean } {
  const len = sql.length;
  let i = start + 2;
  let depth = 1;
  let hasSlashInBody = false;

  while (i < len && depth > 0) {
    const c = codeAt(sql, i);
    const next = codeAt(sql, i + 1);
    if (c === 0x2f && next === 0x2a) {
      depth += 1;
      hasSlashInBody = true;
      i += 2;
    } else if (c === 0x2a && next === 0x2f) {
      depth -= 1;
      hasSlashInBody ||= depth > 0;
      i += 2;
    } else {
      hasSlashInBody ||= c === 0x2f;
      i += 1;
    }
  }

  return { nextIndex: i, closed: depth === 0, hasSlashInBody };
}

function isEscapeStringStart(sql: string, index: number, ch: number): boolean {
  return (
    (ch === 0x45 || ch === 0x65) &&
    codeAt(sql, index + 1) === 0x27 &&
    (index === 0 || !isIdentContCode(codeAt(sql, index - 1)))
  );
}

/**
 * Skips the token that starts with the quote or `$` at `index`: a string, escape string, quoted
 * identifier or dollar-quoted string, or a `$` that opens none (as in `$1`). Returns the index after
 * it, or `UNTERMINATED` when the text ends inside it.
 */
function skipNonCommentToken(sql: string, index: number, ch: number): number {
  if (ch === 0x24) {
    const tag = matchDollarQuoteTag(sql, index);
    if (tag === null) {
      return index + 1;
    }
    const closeIdx = sql.indexOf(tag, index + tag.length);
    return closeIdx === -1 ? UNTERMINATED : closeIdx + tag.length;
  }
  // The `E` of `E'...'` is skipped with the text before the quote, so the escape string starts there.
  if (ch === 0x27 && index > 0 && isEscapeStringStart(sql, index - 1, codeAt(sql, index - 1))) {
    return skipEscapeString(sql, index - 1);
  }
  return skipQuotedToken(sql, index, ch);
}

/** `'`, `"`, `$`, `-` and `/`: the ASCII characters that start a quote, a dollar quote or a comment. */
const SPECIAL_CHAR = new Uint8Array(0x80);
for (const char of "'\"$-/") {
  SPECIAL_CHAR[char.charCodeAt(0)] = 1;
}

/** Returns the index of the next quote, `$`, `--` or `/*` at or after `index`, or the text's length. */
function findSpecialToken(sql: string, index: number): number {
  const len = sql.length;
  for (let i = index; i < len; i += 1) {
    const code = sql.charCodeAt(i);
    if (code >= 0x80 || SPECIAL_CHAR[code] !== 1) {
      continue;
    }
    const next = sql.charCodeAt(i + 1);
    if ((code !== 0x2d || next === 0x2d) && (code !== 0x2f || next === 0x2a)) {
      return i;
    }
  }
  return len;
}

/** `true` when `sql` holds a character other than SQL whitespace or `;` between `start` and `end`. */
function hasTokenBetween(sql: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = sql.charCodeAt(i);
    if (code !== 0x3b && !isSqlWhitespaceCode(code)) {
      return true;
    }
  }
  return false;
}

/**
 * Matches PostgreSQL `pg_catalog.right(current_query(), 4096)` (Unicode code points).
 */
function isWithinTailWindow(sql: string, startIndex: number): boolean {
  const codeUnits = sql.length - startIndex;
  if (codeUnits <= TAIL_SLICE_CHARS) {
    return true;
  }
  if (codeUnits > TAIL_SLICE_CHARS * 2) {
    return false;
  }
  let codePoints = 0;
  let i = startIndex;
  while (i < sql.length) {
    codePoints += 1;
    if (codePoints > TAIL_SLICE_CHARS) {
      return false;
    }
    i += codeAt(sql, i) > 0xffff ? 2 : 1;
  }
  return true;
}

/**
 * Single-pass PostgreSQL lexical scanner determining whether `sql` ends inside an unterminated
 * `--` line comment and extracting the final trailing `/*...*\/` block comment (if within the
 * 4,096-code-point tail window and containing no `/`, outside strings, quotes, and `--` comments).
 */
function scanSqlTail(sql: string): SqlTailInfo {
  const len = sql.length;
  let trailingComments: BlockCommentSpan[] = [];
  let lastIsBlockComment = false;
  let endsInLineComment = false;
  let endsInsideToken = false;

  let i = 0;
  for (;;) {
    // Jump to the next quote, `$`, `--` or `/*` (only `--` and `/*` stop it at `-` and `/`): the text
    // before it holds only words, numbers, operators, SQL whitespace and `;`, and it ends a run of
    // trailing comments when it holds a token.
    const next = findSpecialToken(sql, i);
    if ((lastIsBlockComment || trailingComments.length > 0) && hasTokenBetween(sql, i, next)) {
      trailingComments = [];
      lastIsBlockComment = false;
    }
    if (next === len) {
      break;
    }
    const ch = sql.charCodeAt(next);
    if (ch === 0x2d) {
      lastIsBlockComment = false;
      const lineComment = skipLineComment(sql, next);
      endsInLineComment = !lineComment.terminated;
      i = lineComment.nextIndex;
    } else if (ch === 0x2f) {
      const block = scanBlockComment(sql, next);
      const valid = block.closed && !block.hasSlashInBody;
      trailingComments.push({ start: next, end: block.nextIndex, valid });
      lastIsBlockComment = true;
      endsInsideToken = !block.closed;
      i = block.nextIndex;
    } else {
      if (trailingComments.length > 0) {
        trailingComments = [];
      }
      lastIsBlockComment = false;
      const end = skipNonCommentToken(sql, next, ch);
      if (end === UNTERMINATED) {
        endsInsideToken = true;
        break;
      }
      i = end;
    }
  }

  const last = lastIsBlockComment ? trailingComments.at(-1) : undefined;
  // Readers skip a final comment whose `/*` directly follows `*` (`RETURNING *` + comment): from the
  // text alone, `*/*` may be the end of an earlier comment and the start of the next.
  const trailingBlockCommentBody =
    last?.valid && !followsStar(sql, last.start) && isWithinTailWindow(sql, last.start)
      ? sql.slice(last.start + 2, last.end - 2)
      : null;
  return { endsInLineComment, endsInsideToken, trailingBlockCommentBody, trailingComments };
}

function followsStar(sql: string, start: number): boolean {
  return start > 0 && sql.charCodeAt(start - 1) === 0x2a;
}

function endsWithBlockCommentClose(sql: string): boolean {
  let end = sql.length - 1;
  while (end >= 0) {
    const code = codeAt(sql, end);
    if (code === 0x3b || isSqlWhitespaceCode(code)) {
      end -= 1;
      continue;
    }
    break;
  }
  return end >= 3 && codeAt(sql, end) === 0x2f && codeAt(sql, end - 1) === 0x2a;
}

function hasAuditstreamMarkerInTail(sql: string): boolean {
  return sql.indexOf("auditstream='", Math.max(0, sql.length - TAIL_SLICE_CHARS * 2)) !== -1;
}

/**
 * Cheap check that `sql` may end inside a token: only text with a quote, `/*` or a dollar sign that
 * can open a dollar quote can. A `false` result means the text ends outside every token.
 */
function mayEndInsideToken(sql: string): boolean {
  if (sql.includes("'") || sql.includes('"') || sql.includes("/*")) {
    return true;
  }
  for (let i = sql.indexOf("$"); i !== -1; i = sql.indexOf("$", i + 1)) {
    const next = sql.charCodeAt(i + 1);
    if (next === 0x24 || isIdentStartCode(next)) {
      return true;
    }
  }
  return false;
}

function endsInsideToken(sql: string): boolean {
  return mayEndInsideToken(sql) && scanSqlTail(sql).endsInsideToken;
}

function hasLineCommentCandidate(sql: string): boolean {
  const lastBreak = Math.max(sql.lastIndexOf("\n"), sql.lastIndexOf("\r"));
  return sql.indexOf("--", lastBreak + 1) !== -1;
}

/**
 * Cheap check that the text after the last SQL token can be a comment run. A run whose last
 * element is a block comment ends with `*\/`; one whose last element is a `--` comment has `--`
 * on the last line. Trailing whitespace and `;` are ignored in both cases. A `false` result means
 * no comment follows the last token and the statement does not end inside a `--` comment.
 */
function mayEndWithCommentRun(sql: string): boolean {
  if (endsWithBlockCommentClose(sql)) {
    return true;
  }
  let end = sql.length;
  while (end > 0) {
    const code = codeAt(sql, end - 1);
    if (code !== 0x3b && !isSqlWhitespaceCode(code)) {
      break;
    }
    end -= 1;
  }
  // The last `--` must sit on the last line: no CR/LF between it and the last non-blank character.
  const dash = end === 0 ? -1 : sql.lastIndexOf("--", end - 1);
  if (dash === -1) {
    return false;
  }
  const lf = sql.indexOf("\n", dash);
  const cr = sql.indexOf("\r", dash);
  return (lf === -1 || lf >= end) && (cr === -1 || cr >= end);
}

/**
 * Internal driver-wrapper helper: `true` when a reader may find a tag in `sql`, that is when the
 * text ends with `*\/` (after SQL whitespace and `;`) and its tail holds `auditstream='`.
 *
 * Wider than {@link isTagged} on purpose: the database reader also reads a tag that ends the text
 * inside a `--` comment, which {@link decodeScope} ignores. Outside a scope the wrappers use it to
 * keep named and prepared statements off every text that may carry a tag.
 */
export function mayCarryTag(sql: string): boolean {
  return endsWithBlockCommentClose(sql) && hasAuditstreamMarkerInTail(sql);
}

function extractTrailingCommentBody(sql: string): string | null {
  if (!endsWithBlockCommentClose(sql) || !hasAuditstreamMarkerInTail(sql)) {
    return null;
  }
  return scanSqlTail(sql).trailingBlockCommentBody;
}

function readSqlcommenterValue(
  body: string,
  start: number,
  allowBackslashEscapes: boolean,
): { readonly value: string; readonly nextIndex: number } | null {
  const len = body.length;
  let i = start;
  while (i < len) {
    const c = codeAt(body, i);
    if (allowBackslashEscapes && c === 0x5c) {
      const next = codeAt(body, i + 1);
      if (next === 0x27 || next === 0x5c) {
        i += 2;
        continue;
      }
    }
    if (c === 0x27) {
      return { value: body.slice(start, i), nextIndex: i + 1 };
    }
    i += 1;
  }
  return null;
}

function readSqlcommenterKeyEnd(
  body: string,
  start: number,
  allowEscapedApostrophe: boolean,
): number {
  let i = start;
  while (i < body.length) {
    const c = codeAt(body, i);
    if (isSqlcommenterKeyChar(c)) {
      i += 1;
    } else if (allowEscapedApostrophe && c === 0x5c && codeAt(body, i + 1) === 0x27) {
      i += 2;
    } else {
      break;
    }
  }
  return i;
}

function readSqlcommenterPair(
  body: string,
  start: number,
  allowOtherBackslashEscapes: boolean,
): { readonly key: string; readonly value: string; readonly nextIndex: number } | null {
  const keyEnd = readSqlcommenterKeyEnd(body, start, allowOtherBackslashEscapes);
  if (keyEnd === start || codeAt(body, keyEnd) !== 0x3d || codeAt(body, keyEnd + 1) !== 0x27) {
    return null;
  }
  const key = body.slice(start, keyEnd);
  const parsedVal = readSqlcommenterValue(
    body,
    keyEnd + 2,
    allowOtherBackslashEscapes && key !== "auditstream",
  );
  if (parsedVal === null) {
    return null;
  }
  return { key, value: parsedVal.value, nextIndex: parsedVal.nextIndex };
}

function advancePastPairSeparator(body: string, index: number): number {
  if (index === body.length) {
    return index;
  }
  return codeAt(body, index) === 0x2c && index + 1 < body.length ? index + 1 : -1;
}

function hasEarlierAuditstreamCollision(body: string, foundStart: number): boolean {
  return foundStart > 0 && body.indexOf(",auditstream='") !== foundStart - 1;
}

function parseCommentPairs(body: string, allowOtherBackslashEscapes: boolean): ParsedCommentTag {
  let i = 0;
  let foundValue: string | null = null;
  let foundStart = -1;
  let duplicate = false;

  while (i < body.length) {
    const pairStart = i;
    const pair = readSqlcommenterPair(body, pairStart, allowOtherBackslashEscapes);
    if (pair === null) {
      return { kind: "absent" };
    }
    if (pair.key === "auditstream") {
      duplicate ||= foundValue !== null;
      if (foundValue === null) {
        foundValue = pair.value;
        foundStart = pairStart;
      }
    }
    i = advancePastPairSeparator(body, pair.nextIndex);
    if (i < 0) {
      return { kind: "absent" };
    }
  }

  if (foundValue === null) {
    return { kind: "absent" };
  }
  return duplicate || hasEarlierAuditstreamCollision(body, foundStart)
    ? { kind: "invalid" }
    : { kind: "found", value: foundValue };
}

function parseAuditstreamFromCommentBody(body: string): ParsedCommentTag {
  if (body.length === 0) {
    return { kind: "absent" };
  }
  // Prefer strict unescaped ABNF (matching spec/transport.md and PG resolve_actor()),
  // falling back to Drizzle/Google sqlcommenter `\'` escaping only when strict parsing fails.
  const strict = parseCommentPairs(body, false);
  if (strict.kind !== "absent" || !body.includes("\\'")) {
    return strict;
  }
  return parseCommentPairs(body, true);
}

function splitCommentPairs(
  body: string,
  allowOtherBackslashEscapes: boolean,
): Array<{ readonly key: string; readonly text: string }> | null {
  const pairs: Array<{ readonly key: string; readonly text: string }> = [];
  let i = 0;
  while (i < body.length) {
    const pair = readSqlcommenterPair(body, i, allowOtherBackslashEscapes);
    if (pair === null) {
      return null;
    }
    pairs.push({ key: pair.key, text: body.slice(i, pair.nextIndex) });
    i = advancePastPairSeparator(body, pair.nextIndex);
    if (i < 0) {
      return null;
    }
  }
  return pairs;
}

/**
 * Returns the raw text of every non-`auditstream` pair of a sqlcommenter comment body that
 * carries an `auditstream` key (valid or not), parsed in the same strict-then-escaped order as
 * {@link parseAuditstreamFromCommentBody}; returns `null` for any other comment.
 */
function otherPairsOfTaggedComment(body: string): string[] | null {
  const hasTag = (pairs: ReturnType<typeof splitCommentPairs>): boolean =>
    pairs?.some((pair) => pair.key === "auditstream") === true;
  let pairs = splitCommentPairs(body, false);
  if (!hasTag(pairs) && body.includes("\\'")) {
    pairs = splitCommentPairs(body, true);
  }
  if (pairs === null || !hasTag(pairs)) {
    return null;
  }
  return pairs.filter((pair) => pair.key !== "auditstream").map((pair) => pair.text);
}

function parseHexDigit(code: number): number {
  if (code <= 0x39) {
    return code - 0x30;
  }
  if (code <= 0x46) {
    return code - 0x37;
  }
  return code - 0x57;
}

function parseHex4(raw: string, start: number): number {
  const d0 = parseHexDigit(codeAt(raw, start));
  const d1 = parseHexDigit(codeAt(raw, start + 1));
  const d2 = parseHexDigit(codeAt(raw, start + 2));
  const d3 = parseHexDigit(codeAt(raw, start + 3));
  return (d0 << 12) | (d1 << 8) | (d2 << 4) | d3;
}

function isFollowedByLowSurrogateEscape(raw: string, nextIndex: number): boolean {
  if (codeAt(raw, nextIndex) !== 0x5c || codeAt(raw, nextIndex + 1) !== 0x75) {
    return false;
  }
  const low = parseHex4(raw, nextIndex + 2);
  return low >= 0xdc00 && low <= 0xdfff;
}

function classifyJsonEscape(raw: string, backslashIndex: number): number {
  if (codeAt(raw, backslashIndex + 1) !== 0x75) {
    return 2;
  }
  const code = parseHex4(raw, backslashIndex + 2);
  if (code === 0 || (code >= 0xdc00 && code <= 0xdfff)) {
    return -1;
  }
  if (code >= 0xd800 && code <= 0xdbff) {
    return isFollowedByLowSurrogateEscape(raw, backslashIndex + 6) ? 12 : -1;
  }
  return 6;
}

/**
 * Scans valid raw JSON text for `\u0000` (NUL) or unpaired UTF-16 surrogate escapes inside any
 * string literal (including overwritten duplicate object keys dropped by `JSON.parse()`).
 */
function rawJsonHasInvalidEscape(raw: string): boolean {
  if (!raw.includes("\\u")) {
    return false;
  }
  const len = raw.length;
  let i = 0;
  let inString = false;

  while (i < len) {
    const ch = codeAt(raw, i);
    if (ch === 0x22) {
      inString = !inString;
      i += 1;
    } else if (inString && ch === 0x5c) {
      const advance = classifyJsonEscape(raw, i);
      if (advance < 0) {
        return true;
      }
      i += advance;
    } else {
      i += 1;
    }
  }

  return false;
}

/**
 * Validates `scope` against Auditstream Specification 0.2, serializes it into canonical
 * compact UTF-8 JSON (key order `type`, `id`, `onBehalfOf`, `tenant`, `context`), and
 * returns the RFC 4648 unpadded base64url representation suitable for `/*auditstream='...'*\/`.
 *
 * Uses `TextEncoder` and a self-contained base64url encoder with no `Buffer` dependency so
 * it runs cleanly on Node.js, Bun, Deno, and Cloudflare Workers (`nodejs_als` only).
 *
 * @throws {@link AuditstreamError} if the actor/context is invalid or exceeds 512 UTF-8 bytes.
 */
export function encodeScope(scope: AuditScope): string {
  const cached = getCachedScopePayload(scope);
  if (cached !== undefined) {
    return getOrEncodeCached(cached);
  }
  const { bytes } = serializeCanonicalPayload(scope);
  return encodeBase64UrlUnpadded(bytes);
}

/**
 * Validates `scope` against Auditstream Specification 0.2 and returns the canonical
 * compact UTF-8 JSON string for `SELECT set_config('auditstream.actor', $1, true)`.
 *
 * @throws {@link AuditstreamError} if the actor/context is invalid or exceeds 512 UTF-8 bytes.
 */
export function setConfigValue(scope: AuditScope): string {
  const cached = getCachedScopePayload(scope);
  if (cached !== undefined) {
    return cached.json;
  }
  const { json } = serializeCanonicalPayload(scope);
  return json;
}

/**
 * Returns `true` if `sql` already ends with a trailing sqlcommenter block comment (outside
 * strings and `--` line comments, and whose `/*` does not directly follow `*`) containing a single
 * valid `auditstream` actor payload (with optional trailing ASCII whitespace or semicolons).
 */
export function isTagged(sql: string): boolean {
  return decodeScope(sql).actorSource === "comment";
}

function inspectSqlForTagging(sql: string): {
  readonly endsInsideToken: boolean;
  readonly alreadyTagged: boolean;
  readonly needsNewline: boolean;
} {
  const hasTailMarker = endsWithBlockCommentClose(sql) && hasAuditstreamMarkerInTail(sql);
  const hasLineCandidate = hasLineCommentCandidate(sql);
  if (!hasTailMarker && !hasLineCandidate && !mayEndInsideToken(sql)) {
    return { endsInsideToken: false, alreadyTagged: false, needsNewline: false };
  }
  const tail = scanSqlTail(sql);
  const alreadyTagged =
    hasTailMarker &&
    tail.trailingBlockCommentBody !== null &&
    decodeCommentBody(tail.trailingBlockCommentBody).actorSource === "comment";
  return {
    endsInsideToken: tail.endsInsideToken,
    alreadyTagged,
    needsNewline: tail.endsInLineComment,
  };
}

function openTokenError(): AuditstreamError {
  return new AuditstreamError(
    "INVALID_QUERY",
    "sql ends inside a quoted string, quoted identifier, dollar-quoted string or block comment, " +
      "which PostgreSQL rejects; a tag appended to it would be read as SQL",
  );
}

/**
 * Appends ` /*auditstream='<base64url>'*\/` (or `\n/*auditstream='<base64url>'*\/` when `sql`
 * ends inside a `--` single-line comment) to the end of `sql` for the active or supplied
 * {@link AuditScope}.
 *
 * - Defaults `scope` to `audit.current()`.
 * - Returns `sql` unchanged when no scope is active or when `sql` is already tagged (for any
 *   actor). The driver wrappers instead replace a tag that does not match the active scope.
 * - Never tags a statement twice; appends after any existing SQL comments. A final comment whose
 *   `/*` directly follows `*` is no tag (database readers skip it), so the tag goes after it.
 * - Throws {@link AuditstreamError} before building any SQL text when the scope is invalid
 *   or exceeds 512 UTF-8 bytes.
 * - Throws {@link AuditstreamError} (`INVALID_QUERY`) when `sql` ends inside a quoted string,
 *   escape string, quoted identifier, dollar-quoted string or block comment. PostgreSQL rejects
 *   such text, and the first `'` of an appended tag would close the open string instead.
 */
export function tagSql(sql: string, scope: AuditScope | undefined = audit.current()): string {
  if (scope === undefined) {
    return sql;
  }
  const inspected = inspectSqlForTagging(sql);
  if (inspected.endsInsideToken) {
    throw openTokenError();
  }
  return inspected.alreadyTagged ? sql : appendTagComment(sql, scope, inspected.needsNewline);
}

/**
 * Internal driver-wrapper helper: makes the active `scope` win over any existing tag.
 *
 * - Returns `sql` unchanged when the final trailing comment already carries `encodeScope(scope)`,
 *   starts the statement or follows SQL whitespace, and no other comment in the trailing comment
 *   run carries an `auditstream` key. (Database readers skip a final comment whose `/*` directly
 *   follows `*`, as in `RETURNING *` + comment, so such a tag is replaced and re-appended.)
 * - Otherwise removes every `auditstream` pair (valid or not) from the sqlcommenter comments that
 *   end the statement, keeping their other keys (a comment left empty is removed), and appends
 *   the scope's tag, so exactly one valid `auditstream` key ends the statement.
 * - Leaves other comments untouched (look-alike text, mid-statement comments, comments with `/`);
 *   the appended tag is always the trailing comment that the engine reads.
 * - Returns `sql` unchanged when it ends inside a quoted string, escape string, quoted identifier,
 *   dollar-quoted string or block comment: the driver sends it, and PostgreSQL rejects it with its
 *   own error, where an appended tag would close the open string and run as SQL.
 */
export function retagSql(sql: string, scope: AuditScope): string {
  if (!hasAuditstreamMarkerInTail(sql)) {
    // Without the marker no tag can end the statement: append one unless the text ends inside a token.
    const inspected = inspectSqlForTagging(sql);
    return inspected.endsInsideToken ? sql : appendTagComment(sql, scope, inspected.needsNewline);
  }
  // No comment can follow the last token, so there is no trailing `auditstream` key to replace and
  // no `--` comment to end: append the tag exactly as tagSql() would.
  if (!mayEndWithCommentRun(sql)) {
    return endsInsideToken(sql) ? sql : appendTagComment(sql, scope, false);
  }
  const tail = scanSqlTail(sql);
  if (tail.endsInsideToken) {
    return sql;
  }
  const edits = findTagEdits(sql, tail.trailingComments);
  const finalComment = tail.trailingComments.at(-1);
  if (
    edits.length === 1 &&
    finalComment !== undefined &&
    startsAfterSqlWhitespace(sql, finalComment.start) &&
    carriesTag(tail.trailingBlockCommentBody, encodeScope(scope))
  ) {
    return sql;
  }
  const stripped = removeAuditstreamPairs(sql, edits);
  const needsNewline = hasLineCommentCandidate(stripped) && scanSqlTail(stripped).endsInLineComment;
  return appendTagComment(stripped, scope, needsNewline);
}

/** `true` when the comment at `start` begins the statement or follows a SQL whitespace character. */
function startsAfterSqlWhitespace(sql: string, start: number): boolean {
  return start === 0 || isSqlWhitespaceCode(codeAt(sql, start - 1));
}

interface TagEdit {
  readonly span: BlockCommentSpan;
  readonly kept: readonly string[];
}

function findTagEdits(sql: string, spans: readonly BlockCommentSpan[]): TagEdit[] {
  const edits: TagEdit[] = [];
  for (const span of spans) {
    const kept = span.valid
      ? otherPairsOfTaggedComment(sql.slice(span.start + 2, span.end - 2))
      : null;
    if (kept !== null) {
      edits.push({ span, kept });
    }
  }
  return edits;
}

function carriesTag(body: string | null, encoded: string): boolean {
  const parsed = body === null ? null : parseAuditstreamFromCommentBody(body);
  return parsed?.kind === "found" && parsed.value === encoded;
}

function removeAuditstreamPairs(sql: string, edits: readonly TagEdit[]): string {
  let out = "";
  let cursor = 0;
  for (const { span, kept } of edits) {
    if (kept.length > 0) {
      out += `${sql.slice(cursor, span.start)}/*${kept.join(",")}*/`;
      cursor = span.end;
      continue;
    }
    const start = startOfDroppedComment(sql, cursor, span);
    out += sql.slice(cursor, start);
    // When the line break before the comment stays, drop the whitespace after the comment instead,
    // so the text that followed it starts the next line as before.
    cursor =
      start > 0 && isNewlineCode(codeAt(sql, start - 1))
        ? skipSqlWhitespace(sql, span.end)
        : span.end;
  }
  return out + sql.slice(cursor);
}

function skipSqlWhitespace(sql: string, index: number): number {
  let i = index;
  while (i < sql.length && isSqlWhitespaceCode(codeAt(sql, i))) {
    i += 1;
  }
  return i;
}

/**
 * Returns where the text dropped with an emptied tag comment starts: the comment plus the SQL
 * whitespace before it, but never before `floor`. When anything other than whitespace follows the
 * comment (`;` or another comment), the back-scan stops at a line break, so the `CR`/`LF` that
 * ends a preceding `--` comment stays and the text after it is not pulled into that comment.
 */
function startOfDroppedComment(sql: string, floor: number, span: BlockCommentSpan): number {
  const endsStatement = isOnlySqlWhitespaceFrom(sql, span.end);
  let start = span.start;
  while (start > floor) {
    const code = codeAt(sql, start - 1);
    if (!isSqlWhitespaceCode(code) || (!endsStatement && isNewlineCode(code))) {
      break;
    }
    start -= 1;
  }
  return start;
}

function isOnlySqlWhitespaceFrom(sql: string, index: number): boolean {
  for (let i = index; i < sql.length; i += 1) {
    if (!isSqlWhitespaceCode(codeAt(sql, i))) {
      return false;
    }
  }
  return true;
}

function appendTagComment(sql: string, scope: AuditScope, needsNewline: boolean): string {
  const cached = getCachedScopePayload(scope);
  if (cached !== undefined) {
    const encoded = getOrEncodeCached(cached);
    if (needsNewline) {
      return `${sql}\n/*auditstream='${encoded}'*/`;
    }
    if (cached.commentSuffix === undefined) {
      cached.commentSuffix = ` /*auditstream='${encoded}'*/`;
    }
    return `${sql}${cached.commentSuffix}`;
  }
  const encoded = encodeScope(scope);
  return needsNewline
    ? `${sql}\n/*auditstream='${encoded}'*/`
    : `${sql} /*auditstream='${encoded}'*/`;
}

function decodeCommentPayloadText(rawValue: string): string | null {
  const bytes = decodeBase64UrlUnpadded(rawValue);
  if (bytes === null || bytes.byteLength > MAX_PAYLOAD_BYTES) {
    return null;
  }
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

function parseDecodedActorPayload(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    rawJsonHasInvalidEscape(text) ||
    rawJsonHasOverflowNumber(text) ||
    !isValidActorObject(parsed)
  ) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function absentDecode(): DecodedTransport {
  return { actor: null, context: null, actorSource: null };
}

function invalidDecode(): DecodedTransport {
  return { actor: null, context: null, actorSource: "invalid" };
}

function decodeCommentBody(body: string): DecodedTransport {
  const parsedTag = parseAuditstreamFromCommentBody(body);
  if (parsedTag.kind === "absent") {
    return absentDecode();
  }
  if (parsedTag.kind === "invalid") {
    return invalidDecode();
  }

  const text = decodeCommentPayloadText(parsedTag.value);
  if (text === null) {
    return invalidDecode();
  }

  const parsedObj = parseDecodedActorPayload(text);
  if (parsedObj === null) {
    return invalidDecode();
  }

  let context: Record<string, unknown> | null = null;
  if (Object.hasOwn(parsedObj, "context")) {
    if (!isValidContextObject(parsedObj.context)) {
      return invalidDecode();
    }
    context = parsedObj.context;
  }

  const actor: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsedObj)) {
    if (key !== "context") {
      defineOwnDataProperty(actor, key, value);
    }
  }

  return { actor, context, actorSource: "comment" };
}

/**
 * Decodes a trailing `/*auditstream='...'*\/` SQL comment from `sql` following the exact
 * extraction and validation rules in `spec/transport.md`.
 *
 * - Returns `{ actor: null, context: null, actorSource: null }` when no trailing comment
 *   or no `auditstream` key is present, and when the final comment's `/*` directly follows `*`
 *   (as in `RETURNING *` + comment), which database readers skip.
 * - Ignores a tag inside a `--` comment that ends the text. The database reader, which only
 *   looks at the last 4,096 characters, does read it; {@link tagSql} and the driver wrappers
 *   append the scope's tag on a new line, so the real tag always comes last.
 * - Returns `{ actor: null, context: null, actorSource: "invalid" }` when an `auditstream`
 *   key is present but malformed, oversized (over 512 UTF-8 bytes or 683 chars), padded,
 *   invalid UTF-8, non-JSON, contains forbidden prototype keys, or violates the `spec/actor.md`
 *   actor/context schema (including the 5-value `type` enum, non-empty `id`/`tenant`, depth-1
 *   `onBehalfOf`, and object `context` with non-empty known fields).
 * - Preserves unknown additive keys in `actor`, `onBehalfOf`, and `context`.
 * - Never throws on malformed input.
 */
export function decodeScope(sql: string): DecodedTransport {
  const body = extractTrailingCommentBody(sql);
  if (body === null) {
    return absentDecode();
  }
  return decodeCommentBody(body);
}
