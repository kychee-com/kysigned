import { PDFDocument } from 'pdf-lib';

/**
 * F-017 / #177 — can assembly use `bytes` as the creator's document?
 *
 * A creator-supplied `pdf_url` that fetches successfully but is NOT a PDF (e.g. a
 * GitHub README), or a `pdf_base64` blob of non-PDF content, must be a clean coded
 * 400 — never the uncoded 500 that pdf-lib throws deep in per-signer assembly.
 *
 * `PDFDocument.load` alone is not enough (#177): it accepts a bare header, a file with
 * no root and a catalog with no page tree, and `assembleCanonicalPdf` then throws when
 * it reads the pages. So this does what assembly does with the source — load it with
 * no options, list its pages, copy them into a new document — and also refuses a
 * document with no pages, which has nothing to sign.
 */
export async function isPdfParseable(bytes: Uint8Array): Promise<boolean> {
  try {
    const source = await PDFDocument.load(bytes);
    const indices = source.getPageIndices();
    if (indices.length === 0) return false;
    const probe = await PDFDocument.create();
    await probe.copyPages(source, indices);
    return true;
  } catch {
    return false;
  }
}
