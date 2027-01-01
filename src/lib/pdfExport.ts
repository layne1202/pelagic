/**
 * Lightweight zero-dependency PDF 1.4 generator for publication-grade figure export.
 * Embeds a high-DPI JPEG canvas snapshot with crisp PDF page sizing (matches aspect ratio).
 * For pure-vector axes/text editing in Illustrator/Inkscape, users can use the companion SVG export.
 */

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const idx = dataUrl.indexOf(',');
  const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Build a valid single-page PDF 1.4 binary wrapping an RGB JPEG canvas render. */
export function buildPdfFromJpeg(
  jpegBytes: Uint8Array,
  imgWidthPx: number,
  imgHeightPx: number,
  metaTitle = 'Pelagic Figure',
  targetWidthPt = 720
): Uint8Array {
  const safeW = Math.max(16, Math.round(imgWidthPx));
  const safeH = Math.max(16, Math.round(imgHeightPx));
  const pageW = Math.max(144, targetWidthPt);
  const pageH = Math.round((pageW * safeH) / safeW);

  const safeTitle = metaTitle.replace(/[^\x20-\x7e]/g, ' ').replace(/[()\\]/g, '');
  const contentStream = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im0 Do\nQ\n`;
  const contentBytes = asciiBytes(contentStream);

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let cursor = 0;

  const push = (b: Uint8Array) => {
    chunks.push(b);
    cursor += b.length;
  };
  const startObj = (id: number) => {
    offsets[id] = cursor;
    push(asciiBytes(`${id} 0 obj\n`));
  };

  push(asciiBytes('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));

  startObj(1);
  push(asciiBytes('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));

  startObj(2);
  push(asciiBytes('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));

  startObj(3);
  push(
    asciiBytes(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
        `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
    )
  );

  startObj(4);
  push(
    asciiBytes(
      `<< /Type /XObject /Subtype /Image /Width ${safeW} /Height ${safeH} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    )
  );
  push(jpegBytes);
  push(asciiBytes('\nendstream\nendobj\n'));

  startObj(5);
  push(asciiBytes(`<< /Length ${contentBytes.length} >>\nstream\n`));
  push(contentBytes);
  push(asciiBytes('endstream\nendobj\n'));

  startObj(6);
  push(asciiBytes(`<< /Title (${safeTitle}) /Producer (Pelagic) >>\nendobj\n`));

  const xrefOffset = cursor;
  let xref = `xref\n0 7\n0000000000 65535 f \n`;
  for (let i = 1; i <= 6; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  push(asciiBytes(xref));

  return concatBytes(chunks);
}

/** Export any HTMLCanvasElement directly to a downloadable high-DPI PDF. */
export function downloadCanvasAsPdf(canvas: HTMLCanvasElement, filename: string, title = 'Pelagic Figure'): void {
  // Flatten transparent pixels onto pure white before JPEG encoding
  const flat = document.createElement('canvas');
  flat.width = canvas.width;
  flat.height = canvas.height;
  const ctx = flat.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(canvas, 0, 0);
  const jpegUrl = flat.toDataURL('image/jpeg', 0.94);
  const pdfBytes = buildPdfFromJpeg(dataUrlToBytes(jpegUrl), flat.width, flat.height, title);
  const blob = new Blob([pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.download = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
