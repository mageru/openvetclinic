const IMPLICIT_LE = '1.2.840.10008.1.2';
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const EXPLICIT_BE = '1.2.840.10008.1.2.2';
const JPEG_BASELINE = ['1.2.840.10008.1.2.4.50', '1.2.840.10008.1.2.4.51'];
const undefinedLength = 0xffffffff;
const longVrs = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);

export interface DicomImage {
  rows: number;
  columns: number;
  frames: number;
  samples: 1 | 3;
  bitsAllocated: number;
  bitsStored: number;
  signed: boolean;
  littleEndian: boolean;
  planar: boolean;
  photometric: string;
  slope: number;
  intercept: number;
  window: { center: number; width: number } | null;
  /** Pixel height divided by pixel width. */
  aspect: number;
  pixels?: Uint8Array;
  jpeg?: Uint8Array[];
}

export interface DicomFile {
  transferSyntax: string;
  metadata: [label: string, value: string][];
  image: DicomImage | null;
  unsupported: string;
}

export function isDicom(bytes: Uint8Array) {
  return bytes.length > 132 && String.fromCharCode(...bytes.subarray(128, 132)) === 'DICM';
}

type Header = { tag: number; vr: string; length: number; offset: number };

export function parseDicom(bytes: Uint8Array): DicomFile {
  if (!isDicom(bytes)) throw new Error('This is not a DICOM Part 10 file.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const elements = new Map<number, Uint8Array>();
  const fragments: Uint8Array[] = [];
  let transferSyntax = IMPLICIT_LE;
  let littleEndian = true;
  let explicit = true;

  function header(at: number): Header {
    if (at + 8 > bytes.length) throw new Error('The DICOM file is truncated.');
    const little = littleEndian || view.getUint16(at, true) === 2;
    const group = view.getUint16(at, little);
    const tag = group * 0x10000 + view.getUint16(at + 2, little);
    if (group === 0xfffe || (!explicit && group !== 2)) return { tag, vr: '', length: view.getUint32(at + 4, little), offset: at + 8 };
    const vr = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!);
    if (!longVrs.has(vr)) return { tag, vr, length: view.getUint16(at + 6, little), offset: at + 8 };
    if (at + 12 > bytes.length) throw new Error('The DICOM file is truncated.');
    return { tag, vr, length: view.getUint32(at + 8, little), offset: at + 12 };
  }

  function end({ offset, length }: Header) {
    if (offset + length > bytes.length) throw new Error('The DICOM file is truncated.');
    return offset + length;
  }

  function skipUndefined(at: number, delimiter: number, depth: number): number {
    if (depth > 16) throw new Error('The DICOM file is nested too deeply.');
    for (;;) {
      const item = header(at);
      if (item.tag === delimiter) return item.offset;
      at = item.length === undefinedLength
        ? skipUndefined(item.offset, item.tag === 0xfffee000 ? 0xfffee00d : 0xfffee0dd, depth + 1)
        : end(item);
    }
  }

  let at = 132;
  let inMeta = true;
  while (at + 8 <= bytes.length) {
    if (inMeta && view.getUint16(at, true) !== 2) {
      inMeta = false;
      const syntax = elements.get(0x00020010);
      if (syntax) transferSyntax = String.fromCharCode(...syntax).replace(/[\0 ]+$/, '');
      if (transferSyntax === '1.2.840.10008.1.2.1.99') throw new Error('Deflated DICOM files are not supported.');
      explicit = transferSyntax !== IMPLICIT_LE;
      littleEndian = transferSyntax !== EXPLICIT_BE;
    }
    const element = header(at);
    if (element.length === undefinedLength) {
      if (element.tag !== 0x7fe00010) {
        at = skipUndefined(element.offset, 0xfffee0dd, 0);
        continue;
      }
      let item = header(element.offset);
      for (let index = 0; item.tag === 0xfffee000; index++) {
        const next = end(item);
        if (index > 0) fragments.push(bytes.subarray(item.offset, next));
        item = header(next);
      }
      at = item.offset;
      continue;
    }
    at = end(element);
    elements.set(element.tag, bytes.subarray(element.offset, at));
  }

  const characterSet = elements.get(0x00080005);
  const utf8 = !!characterSet && String.fromCharCode(...characterSet).includes('ISO_IR 192');
  const decoder = new TextDecoder(utf8 ? 'utf-8' : 'latin1');
  const string = (tag: number) => {
    const value = elements.get(tag);
    return value ? decoder.decode(value).replace(/\0/g, '').trim() : '';
  };
  const number = (tag: number, fallback: number) => {
    const value = Number.parseFloat(string(tag).split('\\')[0]!);
    return Number.isFinite(value) ? value : fallback;
  };
  const short = (tag: number, fallback = 0) => {
    const value = elements.get(tag);
    return value && value.length >= 2 ? new DataView(value.buffer, value.byteOffset, 2).getUint16(0, littleEndian) : fallback;
  };

  const rows = short(0x00280010);
  const columns = short(0x00280011);
  const metadata = ([
    ['Patient name', string(0x00100010).replaceAll('^', ' ').trim()], ['Patient ID', string(0x00100020)],
    ['Birth date', dicomDate(string(0x00100030))], ['Sex', string(0x00100040)],
    ['Study date', dicomDate(string(0x00080020))], ['Modality', string(0x00080060)],
    ['Accession number', string(0x00080050)], ['Study description', string(0x00081030)],
    ['Series description', string(0x0008103e)], ['Body part', string(0x00180015)], ['View', string(0x00185101)],
    ['Institution', string(0x00080080)], ['Manufacturer', string(0x00080070)],
    ['Image size', rows && columns ? `${columns} × ${rows}` : ''], ['Pixel spacing (mm)', string(0x00280030).replace('\\', ' × ')],
    ['Transfer syntax', transferSyntax],
  ] as [string, string][]).filter(([, value]) => value);

  const file = (image: DicomImage | null, unsupported = ''): DicomFile => ({ transferSyntax, metadata, image, unsupported });
  const pixels = elements.get(0x7fe00010);
  const samples = short(0x00280002, 1);
  const bitsAllocated = short(0x00280100, 8);
  const photometric = string(0x00280004) || 'MONOCHROME2';
  const frames = Math.max(1, Math.trunc(number(0x00280008, 1)));
  if (!rows || !columns || (!pixels && !fragments.length)) return file(null, 'This file has no image pixel data.');
  if (rows > 8192 || columns > 8192) return file(null, 'Images larger than 8192 pixels are not supported.');
  const jpeg = JPEG_BASELINE.includes(transferSyntax) ? fragments : undefined;
  if (!jpeg && ![IMPLICIT_LE, EXPLICIT_LE, EXPLICIT_BE].includes(transferSyntax)) {
    return file(null, 'This compressed transfer syntax cannot be displayed in the browser. Download the file to view it.');
  }
  if ((samples !== 1 && samples !== 3) || (bitsAllocated !== 8 && bitsAllocated !== 16) ||
    !(samples === 1 ? /^MONOCHROME[12]$/ : /^(RGB|YBR_FULL|YBR_FULL_422)$/).test(photometric) ||
    (!jpeg && (photometric === 'YBR_FULL_422' || (samples === 3 && bitsAllocated !== 8)))) {
    return file(null, 'This pixel format is not supported.');
  }
  const center = number(0x00281050, Number.NaN);
  const width = number(0x00281051, Number.NaN);
  const image: DicomImage = {
    rows, columns, frames, samples, bitsAllocated, photometric, littleEndian,
    bitsStored: Math.min(short(0x00280101, bitsAllocated), bitsAllocated),
    signed: short(0x00280103) === 1,
    planar: short(0x00280006) === 1,
    slope: number(0x00281053, 1) || 1,
    intercept: number(0x00281052, 0),
    window: Number.isFinite(center) && width >= 1 ? { center, width } : null,
    aspect: pixelAspect(string(0x00280030) || string(0x00181164) || string(0x00280034)),
  };
  if (jpeg) {
    if (frames > 1 && jpeg.length !== frames) return file(null, 'This multi-frame JPEG layout is not supported.');
    image.jpeg = frames === 1 ? [concatBytes(jpeg)] : jpeg;
  } else {
    if (!pixels || pixels.length < rows * columns * samples * (bitsAllocated / 8) * frames) {
      return file(null, 'The pixel data is incomplete.');
    }
    image.pixels = pixels;
  }
  return file(image);
}

/** Pixel Spacing, Imager Pixel Spacing and Pixel Aspect Ratio all list the vertical value first. */
function pixelAspect(value: string) {
  const [vertical, horizontal] = value.split('\\').map(Number);
  const aspect = vertical! / horizontal!;
  return Number.isFinite(aspect) && aspect > 0 ? Math.min(10, Math.max(0.1, aspect)) : 1;
}

/** Modality values for a decoded grayscale JPEG frame. */
export function jpegGrayValues(image: DicomImage, rgba: Uint8ClampedArray) {
  return Float32Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4]! * image.slope + image.intercept);
}

export function concatBytes(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

export function dicomDate(value: string) {
  return /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}` : value;
}

/** Modality values (rescale applied) for one uncompressed grayscale frame. */
export function grayValues(image: DicomImage, frame: number) {
  const count = image.rows * image.columns;
  const bytes = image.bitsAllocated / 8;
  const data = image.pixels!;
  const view = new DataView(data.buffer, data.byteOffset + frame * count * bytes, count * bytes);
  const shift = 32 - image.bitsStored;
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const raw = bytes === 2 ? view.getUint16(i * 2, image.littleEndian) : view.getUint8(i);
    const stored = image.signed ? raw << shift >> shift : raw << shift >>> shift;
    values[i] = stored * image.slope + image.intercept;
  }
  return values;
}

export function valueRange(values: Float32Array) {
  let min = Infinity, max = -Infinity;
  for (const value of values) { if (value < min) min = value; if (value > max) max = value; }
  return { center: (min + max + 1) / 2, width: Math.max(1, max - min + 1) };
}

/** DICOM PS3.3 C.11.2.1.2 linear window, written into an RGBA buffer. */
export function applyWindow(values: Float32Array, center: number, width: number, invert: boolean, rgba: Uint8ClampedArray) {
  const low = center - 0.5 - (width - 1) / 2;
  const span = Math.max(width - 1, 1e-6);
  for (let i = 0; i < values.length; i++) {
    const level = Math.min(255, Math.max(0, (values[i]! - low) / span * 255));
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = invert ? 255 - level : level;
    rgba[i * 4 + 3] = 255;
  }
}

export function colorFrame(image: DicomImage, frame: number, rgba: Uint8ClampedArray) {
  const count = image.rows * image.columns;
  const data = image.pixels!.subarray(frame * count * 3, (frame + 1) * count * 3);
  for (let i = 0; i < count; i++) {
    let a = data[image.planar ? i : i * 3]!;
    let b = data[image.planar ? count + i : i * 3 + 1]!;
    let c = data[image.planar ? count * 2 + i : i * 3 + 2]!;
    if (image.photometric === 'YBR_FULL') {
      const y = a, cb = b - 128, cr = c - 128;
      a = y + 1.402 * cr;
      b = y - 0.344136 * cb - 0.714136 * cr;
      c = y + 1.772 * cb;
    }
    rgba.set([a, b, c, 255], i * 4);
  }
}
