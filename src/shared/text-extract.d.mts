export interface ExtractedText {
  text: string
  note: string | null
}

export function isTextLike(name: string): boolean

export function extractText(
  path: string,
  options?: { maxChars?: number },
): Promise<ExtractedText>
