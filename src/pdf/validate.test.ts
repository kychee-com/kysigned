import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { isPdfParseable } from './validate.ts';

// F-017 (system-test Cycle 14): a `pdf_url` (or `pdf_base64`) whose bytes fetch/
// decode successfully but are NOT a PDF must be caught cleanly, not crash pdf-lib
// deep in per-signer assembly.
describe('isPdfParseable (F-017)', () => {
  it('returns true for a real, parseable PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const bytes = await doc.save();
    assert.equal(await isPdfParseable(bytes), true);
  });

  it('returns false for a successful-but-non-PDF blob (e.g. a README) — the F-017 case', async () => {
    const readme = new TextEncoder().encode('# Hello\n\nThis is a markdown file, not a PDF.\n');
    assert.equal(await isPdfParseable(readme), false);
  });

  it('returns false for empty bytes', async () => {
    assert.equal(await isPdfParseable(new Uint8Array(0)), false);
  });
});

// #177 (F-036): pdf-lib's `load` accepts bytes that are no usable PDF at all — a bare header,
// a file with no root, a catalog with no page tree — and assembly then throws deep in the
// per-signer build, which surfaced as a 500 on create. A PDF with no pages has nothing to
// sign. The check must refuse all four, so the create answers a clean 400 validation_pdf.
describe('isPdfParseable refuses what assembly cannot use (#177)', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const cases: Record<string, string> = {
    'a bare header': '%PDF-1.4\n%%EOF',
    'no root in the trailer': '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<<>>\n%%EOF',
    'a catalog with no page tree': '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
    'a page tree with no pages': '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
  };
  for (const [name, text] of Object.entries(cases)) {
    it(`returns false for ${name}`, async () => {
      assert.equal(await isPdfParseable(enc(text)), false);
    });
  }

  it('still accepts a minimal hand-built one-page PDF that assembly can use', async () => {
    const onePage = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
    assert.equal(await isPdfParseable(enc(onePage)), true);
  });
});
