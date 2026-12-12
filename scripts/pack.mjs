import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { TARGETS } from './build.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = path.join(rootDir, 'skills', 'bonkrake');
const defaultOutPath = path.join(rootDir, 'dist', 'bonkrake.zip');

const EXPECTED_BUNDLES = TARGETS.map((target) => `${target.name}.js`).sort();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Collect the exact skill files to package under `bonkrake/`.
 */
export function collectSkillEntries() {
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    throw new Error(`Missing required skill entrypoint: ${skillMdPath}`);
  }

  const refsDir = path.join(skillDir, 'references');
  if (!fs.existsSync(refsDir)) {
    throw new Error(`Missing required references directory: ${refsDir}`);
  }
  const refFiles = fs
    .readdirSync(refsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();

  const distDir = path.join(skillDir, 'scripts', 'dist');
  for (const bundle of EXPECTED_BUNDLES) {
    const bundlePath = path.join(distDir, bundle);
    if (!fs.existsSync(bundlePath)) {
      throw new Error(`Missing required dist bundle (run "npm run build" first): ${bundlePath}`);
    }
  }

  const entries = [
    {
      zipPath: 'bonkrake/SKILL.md',
      data: fs.readFileSync(skillMdPath)
    },
    ...refFiles.map((file) => ({
      zipPath: `bonkrake/references/${file}`,
      data: fs.readFileSync(path.join(refsDir, file))
    })),
    ...EXPECTED_BUNDLES.slice()
      .sort()
      .map((bundle) => ({
        zipPath: `bonkrake/scripts/dist/${bundle}`,
        data: fs.readFileSync(path.join(distDir, bundle))
      }))
  ];

  entries.sort((a, b) => (a.zipPath < b.zipPath ? -1 : a.zipPath > b.zipPath ? 1 : 0));
  return entries;
}

/**
 * Build a deterministic ZIP archive containing the standalone skill folder.
 */
export function buildSkillZipBuffer(entries = collectSkillEntries()) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = compressed.length < rawData.length;
    const payload = useDeflate ? compressed : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, payload);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory signature
    centralHeader.writeUInt16LE(0x0314, 4); // version made by: Unix, 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attrs
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Write the packaged skill ZIP archive to `outPath`.
 */
export function packSkillZip(outPath = defaultOutPath) {
  const entries = collectSkillEntries();
  const zipBuffer = buildSkillZipBuffer(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zipBuffer);
  return { outPath, entriesCount: entries.length, bytes: zipBuffer.length };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  let outPath = defaultOutPath;
  const outIdx = process.argv.indexOf('--out');
  if (outIdx !== -1) {
    const value = process.argv[outIdx + 1];
    if (!value) {
      throw new Error('Missing path after --out');
    }
    outPath = path.resolve(value);
  }
  const result = packSkillZip(outPath);
  console.log(`Packed ${path.relative(rootDir, result.outPath)} (${result.entriesCount} files, ${result.bytes} bytes)`);
}
