export interface ExtractedText {
  evidenceText?: string
  text: string
  note: string | null
}

export function isTextLike(name: string): boolean

export function assessPdfText(text: string): { snippet: string; note: string | null; needsOcr?: boolean }

export function extractText(
  path: string,
  options?: { maxChars?: number; withEvidence?: boolean },
): Promise<ExtractedText>
