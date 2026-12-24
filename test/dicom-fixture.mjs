/** Minimal DICOM Part 10 builder for tests: a 2x2 16-bit grayscale image by default. */
export function dicom({ syntax = '1.2.840.10008.1.2.1', pixels = [0, 100, 200, 300], rows = 2, columns = 2, signed = false,
  intercept = 0, window = [40, 400], sequence = false, fragment, syntaxOnly = false, patientName = 'Biscuit^Demo', study, spacing } = {}) {
  const implicit = syntax === '1.2.840.10008.1.2';
  const big = syntax === '1.2.840.10008.1.2.2';
  const u16 = (value, be = big) => { const b = Buffer.alloc(2); b[be ? 'writeUInt16BE' : 'writeUInt16LE'](value & 0xffff); return b; };
  const u32 = (value, be = big) => { const b = Buffer.alloc(4); b[be ? 'writeUInt32BE' : 'writeUInt32LE'](value); return b; };
  function element(group, id, vr, value, { meta = false, length } = {}) {
    const be = !meta && big;
    let data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (data.length % 2) data = Buffer.concat([data, Buffer.from(vr === 'UI' ? '\0' : ' ')]);
    const size = length ?? data.length;
    const tag = [u16(group, be), u16(id, be)];
    if (implicit && !meta) return Buffer.concat([...tag, u32(size, be), data]);
    return ['OB', 'OW', 'SQ'].includes(vr)
      ? Buffer.concat([...tag, Buffer.from(vr), Buffer.alloc(2), u32(size, be), data])
      : Buffer.concat([...tag, Buffer.from(vr), u16(size, be), data]);
  }
  const item = (id, data, length = data.length) => Buffer.concat([u16(0xfffe), u16(id), u32(length), data]);
  const image = [
    ...(study ? [element(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.1.1'), element(0x0008, 0x0018, 'UI', study.uid + '.1.1')] : []),
    element(0x0008, 0x0020, 'DA', '20260304'), ...(study ? [element(0x0008, 0x0050, 'SH', study.accession)] : []),
    element(0x0008, 0x0060, 'CS', 'DX'), ...(study ? [element(0x0008, 0x1030, 'LO', study.description)] : []),
    ...(sequence ? [element(0x0008, 0x1140, 'SQ', Buffer.concat([
      item(0xe000, Buffer.concat([element(0x0010, 0x0010, 'PN', 'Nested^Name'), item(0xe00d, Buffer.alloc(0))]), 0xffffffff),
      item(0xe0dd, Buffer.alloc(0)),
    ]), { length: 0xffffffff })] : []),
    element(0x0010, 0x0010, 'PN', patientName),
    ...(study ? [element(0x0010, 0x0020, 'LO', 'DEMO-1'), element(0x0020, 0x000d, 'UI', study.uid),
      element(0x0020, 0x000e, 'UI', study.uid + '.1')] : []),
    element(0x0028, 0x0002, 'US', u16(1)), element(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    element(0x0028, 0x0010, 'US', u16(rows)), element(0x0028, 0x0011, 'US', u16(columns)),
    ...(spacing ? [element(0x0028, 0x0030, 'DS', spacing)] : []),
    element(0x0028, 0x0100, 'US', u16(fragment ? 8 : 16)), element(0x0028, 0x0101, 'US', u16(fragment ? 8 : 16)),
    element(0x0028, 0x0103, 'US', u16(signed ? 1 : 0)),
    element(0x0028, 0x1050, 'DS', String(window[0])), element(0x0028, 0x1051, 'DS', String(window[1])),
    element(0x0028, 0x1052, 'DS', String(intercept)),
  ];
  if (fragment) {
    image.push(element(0x7fe0, 0x0010, 'OB', Buffer.concat([
      item(0xe000, Buffer.alloc(0)), item(0xe000, Buffer.from(fragment)), item(0xe0dd, Buffer.alloc(0)),
    ]), { length: 0xffffffff }));
  } else if (!syntaxOnly) {
    image.push(element(0x7fe0, 0x0010, 'OW', Buffer.concat(pixels.map(value => u16(value)))));
  } else image.push(element(0x7fe0, 0x0010, 'OB', Buffer.alloc(4)));
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), element(0x0002, 0x0010, 'UI', syntax, { meta: true }), ...image]);
}
