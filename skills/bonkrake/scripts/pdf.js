export const MAX_PDF_STREAM_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_TOTAL_BYTES = 10 * 1024 * 1024;

const PDF_STREAM_SKIP_RE = /Subtype|Type\/ObjStm|DCTDecode|XML/;
const PDF_LENGTH_RE = /\/Length (\d+)(?! \d+ R)/;
const PDF_STRING_RE = /\((?:\\.|[^\\)])*\)/g;
const PDF_OPERATOR_RE = /^[A-Za-z*'"]+$/;
const PDF_TEXT_ESCAPES = { n: '\n', r: '', t: '\t' };

const latin1Decoder = new TextDecoder('latin1');

function decodePdfString(token) {
  return token
    .slice(1, -1)
    .replace(/\\([0-7]{1,3}|.)/g, (_, group) =>
      /^[0-7]+$/.test(group)
        ? String.fromCharCode(parseInt(group, 8))
        : (PDF_TEXT_ESCAPES[group] ?? group)
    );
}

function roundCoord(value) {
  return Math.round(value * 10) / 10;
}

async function inflatePdfStream(bytes, maxBytes) {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (totalBytes + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        throw new Error('PDF stream too large');
      }
      totalBytes += value.byteLength;
      chunks.push(value);
    }
  } catch (err) {
    if (String(err).includes('too large')) throw err;
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return latin1Decoder.decode(out);
}

function parsePdfTextOperators(content, page, runs) {
  let scaleX = 1;
  let scaleY = 1;
  let cursorX = 0;
  let cursorY = 0;
  const operands = [];
  const tokenRe = /\((?:\\.|[^\\)])*\)|\[[^\]]*\]|[-\d.]+|\/\w+|[A-Za-z*'"]+/g;
  let tokenMatch;

  while ((tokenMatch = tokenRe.exec(content))) {
    const token = tokenMatch[0];
    if (token === 'Tm') {
      const matrix = operands.splice(-6).map(Number);
      scaleX = matrix[0];
      scaleY = matrix[3];
      cursorX = matrix[4];
      cursorY = matrix[5];
    } else if (token === 'Td' || token === 'TD') {
      const [dx, dy] = operands.splice(-2).map(Number);
      cursorX += dx * scaleX;
      cursorY += dy * scaleY;
    } else if (token === 'Tj') {
      const literal = operands.pop();
      if (literal) {
        runs.push([page, roundCoord(cursorY), roundCoord(cursorX), decodePdfString(literal)]);
      }
    } else if (token === 'TJ') {
      const arrayToken = operands.pop();
      if (arrayToken) {
        const joined = [...arrayToken.matchAll(PDF_STRING_RE)]
          .map((match) => decodePdfString(match[0]))
          .join('');
        runs.push([page, roundCoord(cursorY), roundCoord(cursorX), joined]);
      }
    } else if (token === 'BT') {
      scaleX = 1;
      scaleY = 1;
      cursorX = 0;
      cursorY = 0;
      operands.length = 0;
    } else if (PDF_OPERATOR_RE.test(token)) {
      operands.length = 0;
    } else {
      operands.push(token);
    }
  }
}

/**
 * Extract positioned text runs `[page, y, x, text]` from a PDF binary buffer.
 * @param {Uint8Array|ArrayBuffer} inputBytes
 * @param {{maxStreamBytes?: number, maxTotalBytes?: number}} [opts]
 * @returns {Promise<Array<[number, number, number, string]>>}
 */
export async function extractPdfRuns(inputBytes, opts = {}) {
  const maxBytes = opts.maxStreamBytes ?? MAX_PDF_STREAM_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_PDF_TOTAL_BYTES;
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const text = latin1Decoder.decode(bytes);
  const runs = [];
  const streamRe = /<<((?:[^<>]|<<[^<>]*>>)*?)>>\s*stream\r?\n/g;
  let cumulativeBytes = 0;
  let page = 0;
  let match;

  while ((match = streamRe.exec(text))) {
    const dict = match[1];
    if (PDF_STREAM_SKIP_RE.test(dict)) continue;

    const streamStart = match.index + match[0].length;
    const lengthMatch = dict.match(PDF_LENGTH_RE);
    const declaredLength = lengthMatch ? Number(lengthMatch[1]) : 0;
    const streamEnd = declaredLength ? streamStart + declaredLength : text.indexOf('endstream', streamStart);
    if (streamEnd < streamStart) continue;

    const raw = bytes.slice(streamStart, streamEnd);
    const content = /FlateDecode/.test(dict)
      ? await inflatePdfStream(raw, maxBytes)
      : latin1Decoder.decode(raw);
    cumulativeBytes += content.length;
    if (cumulativeBytes > maxTotalBytes) {
      throw new Error('PDF total content too large');
    }
    if (!/\bBT\b/.test(content)) continue;

    page += 1;
    parsePdfTextOperators(content, page, runs);
  }

  return runs;
}
