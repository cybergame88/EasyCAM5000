/*!
 * @file        utils/zip-reader.js
 * @description Minimal ZIP reader (stored + deflate) for importing archives in the browser.
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
(function() {
  'use strict';
  const ROOT = globalThis;

  const EOCD_SIG = 0x06054b50;
  const CENTRAL_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;
  // An archive is read whole into memory; refuse anything that would
  // inflate past this (a zip bomb, or simply not a PCB job).
  const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

  function findEndOfCentralDirectory(view) {
    // EOCD is 22 bytes plus a comment of up to 65535.
    const min = Math.max(0, view.byteLength - 22 - 0xFFFF);
    for (let i = view.byteLength - 22; i >= min; i--) {
      if (view.getUint32(i, true) === EOCD_SIG) return i;
    }
    return -1;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress zip archives (no DecompressionStream).');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  const ZipReader = {
    /** True when the name looks like a zip archive. */
    isArchiveName(name) {
      return /\.zip$/i.test(String(name || ''));
    },

    /**
     * Reads every regular file in a zip archive.
     * Directories, macOS resource forks (__MACOSX/) and dotfiles are left out.
     * Encrypted entries and unsupported methods are reported in `skipped`.
     * @param {Blob|ArrayBuffer|Uint8Array} source
     * @returns {Promise<{entries: Array<{path: string, name: string, bytes: Uint8Array}>,
     *   skipped: Array<{path: string, reason: string}>}>}
     */
    async read(source) {
      const buffer = source instanceof Uint8Array
        ? source
        : new Uint8Array(source instanceof ArrayBuffer ? source : await source.arrayBuffer());
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const eocd = findEndOfCentralDirectory(view);
      if (eocd < 0) throw new Error('Not a zip archive (no end of central directory).');
      const count = view.getUint16(eocd + 10, true);
      const dirOffset = view.getUint32(eocd + 16, true);
      if (count === 0xFFFF || dirOffset === 0xFFFFFFFF) throw new Error('ZIP64 archives are not supported.');

      const utf8 = new TextDecoder('utf-8');
      const latin = new TextDecoder('latin1');
      const entries = [];
      const skipped = [];
      let total = 0;
      let p = dirOffset;
      for (let i = 0; i < count; i++) {
        if (p + 46 > view.byteLength || view.getUint32(p, true) !== CENTRAL_SIG) {
          throw new Error('Corrupt zip archive (bad central directory).');
        }
        const flags = view.getUint16(p + 8, true);
        const method = view.getUint16(p + 10, true);
        const compSize = view.getUint32(p + 20, true);
        const size = view.getUint32(p + 24, true);
        const nameLen = view.getUint16(p + 28, true);
        const extraLen = view.getUint16(p + 30, true);
        const commentLen = view.getUint16(p + 32, true);
        const localOffset = view.getUint32(p + 42, true);
        const nameBytes = buffer.subarray(p + 46, p + 46 + nameLen);
        const path = ((flags & 0x0800) ? utf8 : latin).decode(nameBytes).replace(/\\/g, '/');
        p += 46 + nameLen + extraLen + commentLen;

        const name = path.split('/').pop();
        if (!name || path.endsWith('/')) continue;
        if (path.startsWith('__MACOSX/') || name.startsWith('.')) continue;
        if (flags & 0x0001) { skipped.push({ path, reason: 'encrypted' }); continue; }
        if (method !== 0 && method !== 8) { skipped.push({ path, reason: `compression method ${method}` }); continue; }
        total += size;
        if (total > MAX_TOTAL_BYTES) throw new Error('Zip archive is too large to import.');

        if (view.getUint32(localOffset, true) !== LOCAL_SIG) throw new Error(`Corrupt zip entry: ${path}`);
        const localName = view.getUint16(localOffset + 26, true);
        const localExtra = view.getUint16(localOffset + 28, true);
        const start = localOffset + 30 + localName + localExtra;
        const data = buffer.subarray(start, start + compSize);
        const bytes = method === 0 ? data.slice() : await inflateRaw(data);
        entries.push({ path, name, bytes });
      }
      return { entries, skipped };
    },

    /**
     * Reads an archive into File objects named by their base name.
     * @param {File|Blob} archive
     * @returns {Promise<{files: File[], skipped: Array<{path: string, reason: string}>}>}
     */
    async readFiles(archive) {
      const { entries, skipped } = await this.read(archive);
      return { files: entries.map(e => new File([e.bytes], e.name)), skipped };
    }
  };

  ROOT.ZipReader = ZipReader;
})();
