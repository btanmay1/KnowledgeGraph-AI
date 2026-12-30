import path from 'node:path';
import { AppError } from '@kg/shared';

export const FORMATS = {
  pdf: { mime: 'application/pdf', ext: ['.pdf'] },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: ['.docx'] },
  txt: { mime: 'text/plain', ext: ['.txt', '.text', '.log'] },
  md: { mime: 'text/markdown', ext: ['.md', '.markdown'] },
  csv: { mime: 'text/csv', ext: ['.csv', '.tsv'] },
  json: { mime: 'application/json', ext: ['.json'] },
  html: { mime: 'text/html', ext: ['.html', '.htm'] },
} as const;
export type Format = keyof typeof FORMATS;

export function sanitizeFilename(name: string): string {
  const base = path.posix.basename(name.replaceAll('\\', '/')).normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  if (!base || base === '.' || base === '..') return 'document';
  const ext = path.extname(base).slice(0, 20);
  return base.slice(0, base.length - path.extname(base).length).slice(0, 180) + ext;
}

/** Trusts content over the extension: a renamed executable must not get through. */
export function validateFile(filename: string, data: Buffer, maxBytes: number): Format {
  const reject = (code: string, m: string): never => { throw new AppError(422, code, `${filename}: ${m}`); };
  if (data.length === 0) reject('empty_file', 'the file is empty');
  if (data.length > maxBytes) reject('file_too_large', `the file is larger than ${Math.round(maxBytes / 1048576)} MB`);
  const ext = path.extname(filename).toLowerCase();
  const format = (Object.keys(FORMATS) as Format[]).find((f) => (FORMATS[f].ext as readonly string[]).includes(ext));
  if (!format) return reject('unsupported_format', `unsupported file type ${ext || '(no extension)'}`);
  if (format === 'pdf') {
    if (!data.subarray(0, 1024).includes('%PDF-')) reject('content_mismatch', 'the content is not a PDF');
  } else if (format === 'docx') {
    if (data.readUInt32BE(0) !== 0x504b0304 || !data.includes('word/')) reject('content_mismatch', 'the content is not a Word document');
  } else {
    const head = data.subarray(0, 8192);
    const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
    if (!utf16 && head.includes(0)) reject('content_mismatch', 'the content is binary, not text');
  }
  return format;
}

const INJECTION = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+|your\s+)*(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?)/i,
  /\byou are now\b.{0,40}\b(?:assistant|ai|model|bot|dan)\b/i,
  /\b(?:reveal|print|output|repeat)\s+(?:your|the)\s+(?:system\s+)?prompt/i,
  /<\/?(?:system|assistant|instructions?)>/i,
  /\bnew instructions?\s*:/i,
];
/** Instruction-like text aimed at a model. Flagged for people; the pipeline treats all text as data anyway. */
export function detectInjection(text: string): string[] {
  return INJECTION.flatMap((r) => { const m = r.exec(text); return m ? [text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 60).replace(/\s+/g, ' ').trim()] : []; });
}
