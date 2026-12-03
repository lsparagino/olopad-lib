/** NFC, control characters and whitespace runs (newlines included) to single spaces, trimmed. */
export function cleanText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim();
}
