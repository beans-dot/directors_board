import { unzipSync } from 'fflate';
import { SHEET_MAX_COLUMNS, SHEET_MAX_ROWS, spreadsheetColumnName, type ParsedWorkbook, type WorkbookCell, type WorkbookSheet } from '../domain/spreadsheet';

export interface XlsxPreviewStyle {
  backgroundColor?: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
}

type Attributes = Record<string, string>;
interface XmlTag { name: string; attributes: Attributes; closing: boolean; empty: boolean }
type StyledCell = WorkbookCell & { previewStyle?: XlsxPreviewStyle };
type StyledSheet = WorkbookSheet & {
  previewStyleTable?: XlsxPreviewStyle[];
  previewCellStyleRows?: Array<Uint32Array | undefined>;
  previewRowStyles?: Array<XlsxPreviewStyle | undefined>;
  previewColumnStyles?: Array<XlsxPreviewStyle | undefined>;
};
const MAX_STYLES = 65_536;
const NO_STYLE = 0xffffffff;
const THEME_NAMES = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
const DEFAULT_THEME = ['FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080'];
// ECMA-376 indexedColors default palette; 64/65 are system foreground/background.
const INDEXED = ('000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '800000 008000 000080 808000 800080 008080 C0C0C0 808080 ' +
  '9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF ' +
  '000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF ' +
  '00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 ' +
  '3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 ' +
  '003366 339966 003300 333300 993300 993366 333399 333333 000000 FFFFFF').split(' ');

function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (entity, hex: string, decimal: string, named: string) => {
    if (hex || decimal) {
      const code = Number.parseInt(hex || decimal, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[named.toLowerCase()] || entity;
  });
}

// A small XML tag reader works in Web Workers. It never expands DTDs or text.
function* tags(xml: string): Generator<XmlTag> {
  const pattern = /<(?:!--[\s\S]*?--|!\[CDATA\[[\s\S]*?\]\]|\?[\s\S]*?\?|(?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (const match of xml.matchAll(pattern)) {
    const raw = match[0];
    if (raw.startsWith('<!') || raw.startsWith('<?')) continue;
    const name = /^<\/?\s*([\w:.-]+)/.exec(raw)?.[1];
    if (!name) continue;
    const attributes: Attributes = Object.create(null) as Attributes;
    for (const attribute of raw.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attributes[attribute[1]] = decodeEntities(attribute[2] ?? attribute[3]);
    }
    yield { name: name.split(':').pop()!, attributes, closing: /^<\//.test(raw), empty: /\/\s*>$/.test(raw) };
  }
}

function xmlText(bytes: Uint8Array | undefined): string {
  if (!bytes) return '';
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes);
}

function readParts(bytes: Uint8Array, names: Set<string>) {
  return unzipSync(bytes, { filter: (entry) => names.has(entry.name) });
}

function partTarget(parent: string, target: string): string | undefined {
  if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith('//')) return undefined;
  let decoded = target;
  try { decoded = decodeURIComponent(target); } catch { /* keep a literal part name */ }
  const combined = decoded.startsWith('/') ? decoded.slice(1) : parent.slice(0, parent.lastIndexOf('/') + 1) + decoded;
  const segments: string[] = [];
  for (const segment of combined.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (!segments.length) return undefined; segments.pop(); }
    else segments.push(segment);
  }
  return segments.join('/');
}

function relationshipPath(part: string): string {
  const slash = part.lastIndexOf('/');
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

function relationships(xml: string, parent: string) {
  const result = new Map<string, { type: string; target: string }>();
  for (const tag of tags(xml)) if (tag.name === 'Relationship' && !tag.closing && tag.attributes.TargetMode !== 'External') {
    const target = partTarget(parent, tag.attributes.Target || '');
    if (tag.attributes.Id && target) result.set(tag.attributes.Id, { type: tag.attributes.Type || '', target });
  }
  return result;
}

function integer(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function rgb(value: string | undefined): string | undefined {
  return value && /^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(value) ? value.slice(-6).toUpperCase() : undefined;
}

function tinted(hex: string, tint: number): string {
  if (!Number.isFinite(tint) || tint < -1 || tint > 1 || !tint) return `#${hex}`;
  const [red, green, blue] = [0, 2, 4].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
  const high = Math.max(red, green, blue);
  const low = Math.min(red, green, blue);
  const delta = high - low;
  const lightness = (high + low) / 2;
  const saturation = delta ? delta / (1 - Math.abs(2 * lightness - 1)) : 0;
  let hue = 0;
  if (delta) {
    if (high === red) hue = ((green - blue) / delta) % 6;
    else if (high === green) hue = (blue - red) / delta + 2;
    else hue = (red - green) / delta + 4;
    hue = (hue + 6) % 6;
  }
  // ISO/IEC 29500: tint changes HLS luminance, preserving hue/saturation.
  const light = tint < 0 ? lightness * (1 + tint) : lightness * (1 - tint) + tint;
  const chroma = (1 - Math.abs(2 * light - 1)) * saturation;
  const x = chroma * (1 - Math.abs(hue % 2 - 1));
  const channels = hue < 1 ? [chroma, x, 0] : hue < 2 ? [x, chroma, 0] : hue < 3 ? [0, chroma, x] : hue < 4 ? [0, x, chroma] : hue < 5 ? [x, 0, chroma] : [chroma, 0, x];
  return '#' + channels.map((channel) => Math.round((channel + light - chroma / 2) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function themeColors(xml: string): string[] {
  const colors = DEFAULT_THEME.slice();
  let scheme = false;
  let index = -1;
  for (const tag of tags(xml)) {
    if (tag.name === 'clrScheme') { scheme = !tag.closing; continue; }
    if (!scheme) continue;
    if (THEME_NAMES.includes(tag.name)) index = tag.closing ? -1 : THEME_NAMES.indexOf(tag.name);
    if (index >= 0 && !tag.closing && (tag.name === 'srgbClr' || tag.name === 'sysClr')) {
      const color = rgb(tag.name === 'sysClr' ? tag.attributes.lastClr : tag.attributes.val);
      if (color) colors[index] = color;
    }
  }
  return colors;
}

function colorOf(attributes: Attributes, theme: string[], palette: string[]): string | undefined {
  if (attributes.auto === '1' || attributes.auto === 'true') return undefined;
  let color = rgb(attributes.rgb);
  const themeId = integer(attributes.theme);
  const index = integer(attributes.indexed);
  if (!color && themeId !== undefined) color = theme[themeId];
  if (!color && index !== undefined) color = palette[index];
  return color ? tinted(color, attributes.tint === undefined ? 0 : Number(attributes.tint)) : undefined;
}

function styleTable(xml: string, theme: string[]): XlsxPreviewStyle[] {
  const palette = INDEXED.slice();
  const fontDefinitions: Array<{ bold: boolean; italic: boolean; color?: Attributes }> = [];
  const fillDefinitions: Array<{ solid?: boolean; color?: Attributes }> = [];
  const formats: Attributes[] = [];
  const baseFormats: Attributes[] = [];
  const stack: string[] = [];
  let font: (typeof fontDefinitions)[number] | undefined;
  let fill: (typeof fillDefinitions)[number] | undefined;
  let paletteIndex = 0;
  for (const tag of tags(xml)) {
    const parent = stack[stack.length - 1];
    if (!tag.closing) {
      if (tag.name === 'font') {
        font = parent === 'fonts' ? { bold: false, italic: false } : undefined;
        if (font && fontDefinitions.length < MAX_STYLES) fontDefinitions.push(font);
      } else if (font && parent === 'font') {
        if (tag.name === 'b') font.bold = tag.attributes.val !== '0' && tag.attributes.val !== 'false';
        if (tag.name === 'i') font.italic = tag.attributes.val !== '0' && tag.attributes.val !== 'false';
        if (tag.name === 'color') font.color = tag.attributes;
      }
      if (tag.name === 'fill') {
        fill = parent === 'fills' ? {} : undefined;
        if (fill && fillDefinitions.length < MAX_STYLES) fillDefinitions.push(fill);
      } else if (fill && tag.name === 'patternFill' && parent === 'fill') fill.solid = tag.attributes.patternType === 'solid';
      else if (fill && tag.name === 'fgColor' && parent === 'patternFill') fill.color = tag.attributes;
      if (tag.name === 'xf' && parent === 'cellXfs' && formats.length < MAX_STYLES) formats.push(tag.attributes);
      if (tag.name === 'xf' && parent === 'cellStyleXfs' && baseFormats.length < MAX_STYLES) baseFormats.push(tag.attributes);
      if (tag.name === 'rgbColor' && parent === 'indexedColors') {
        const color = rgb(tag.attributes.rgb);
        if (color && paletteIndex < 64) palette[paletteIndex] = color;
        paletteIndex += 1;
      }
      if (!tag.empty && stack.length < 64) stack.push(tag.name);
      else if (!tag.empty) break;
    } else {
      if (tag.name === 'font') font = undefined;
      if (tag.name === 'fill') fill = undefined;
      if (stack[stack.length - 1] === tag.name) stack.pop();
    }
  }
  return (formats.length ? formats : [{}]).map((format) => {
    const base = baseFormats[integer(format.xfId) ?? 0] || {};
    const selectedFont = fontDefinitions[integer(format.fontId) ?? integer(base.fontId) ?? 0];
    const selectedFill = fillDefinitions[integer(format.fillId) ?? integer(base.fillId) ?? 0];
    const style: XlsxPreviewStyle = {};
    if (selectedFont) {
      style.bold = selectedFont.bold;
      style.italic = selectedFont.italic;
      const color = selectedFont.color && colorOf(selectedFont.color, theme, palette);
      if (color) style.color = color;
    }
    const background = selectedFill?.solid && selectedFill.color && colorOf(selectedFill.color, theme, palette);
    if (background) style.backgroundColor = background;
    return style;
  });
}

function address(value: string): { row: number; column: number } | undefined {
  const match = /^\$?([a-z]{1,3})\$?([1-9]\d{0,6})$/i.exec(value);
  if (!match) return undefined;
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { row: Number(match[2]) - 1, column: column - 1 };
}

function includeCell(sheet: StyledSheet, row: number, column: number) {
  const range = sheet['!ref']?.split(':');
  const start = range && address(range[0]);
  const end = range && address(range[range.length - 1]);
  const first = start ? { row: Math.min(start.row, row), column: Math.min(start.column, column) } : { row, column };
  const last = end ? { row: Math.max(end.row, row), column: Math.max(end.column, column) } : { row, column };
  sheet['!ref'] = `${spreadsheetColumnName(first.column)}${first.row + 1}:${spreadsheetColumnName(last.column)}${last.row + 1}`;
}

function applySheet(xml: string, sheet: StyledSheet, styles: XlsxPreviewStyle[]) {
  sheet.previewStyleTable = styles;
  const rowStyles: Array<XlsxPreviewStyle | undefined> = [];
  const columnStyles: Array<XlsxPreviewStyle | undefined> = [];
  const blankRows: Array<Uint32Array | undefined> = [];
  let row = -1;
  let column = -1;
  let firstBlankRow = SHEET_MAX_ROWS;
  let firstBlankColumn = SHEET_MAX_COLUMNS;
  let lastBlankRow = -1;
  let lastBlankColumn = -1;
  for (const tag of tags(xml)) {
    if (tag.closing) continue;
    if (tag.name === 'dimension' && !sheet['!ref']) {
      const range = tag.attributes.ref?.split(':');
      if (range && address(range[0]) && address(range[range.length - 1])) sheet['!ref'] = tag.attributes.ref;
    }
    if (tag.name === 'col') {
      const style = styles[integer(tag.attributes.style) ?? -1];
      const first = Math.max(0, (integer(tag.attributes.min) ?? 1) - 1);
      const last = Math.min(SHEET_MAX_COLUMNS - 1, (integer(tag.attributes.max) ?? 0) - 1);
      if (style) for (let current = first; current <= last; current += 1) columnStyles[current] = style;
    }
    if (tag.name === 'row') {
      row = (integer(tag.attributes.r) ?? row + 2) - 1;
      column = -1;
      const style = styles[integer(tag.attributes.s) ?? -1];
      if (style && row >= 0 && row < SHEET_MAX_ROWS && tag.attributes.customFormat !== '0' && tag.attributes.customFormat !== 'false') rowStyles[row] = style;
    }
    if (tag.name !== 'c') continue;
    const location = tag.attributes.r ? address(tag.attributes.r) : { row: row < 0 ? 0 : row, column: column + 1 };
    if (!location) continue;
    column = location.column;
    const r = location.row;
    const c = location.column;
    if (r < 0 || r >= SHEET_MAX_ROWS || c < 0 || c >= SHEET_MAX_COLUMNS) continue;
    const styleId = integer(tag.attributes.s);
    const explicit = styleId === undefined ? undefined : styles[styleId];
    const selected = explicit ?? rowStyles[r] ?? columnStyles[c] ?? styles[0];
    const cell = (sheet['!data'] ? sheet['!data'][r]?.[c] : sheet[`${spreadsheetColumnName(c)}${r + 1}`]) as StyledCell | undefined;
    if (cell && selected) cell.previewStyle = selected;
    else if (explicit && styleId !== undefined) {
      // Blank styled cells use bounded integer pairs, rather than millions of objects.
      blankRows[r] ??= new Uint32Array(SHEET_MAX_COLUMNS).fill(NO_STYLE);
      blankRows[r]![c] = styleId;
      firstBlankRow = Math.min(firstBlankRow, r);
      firstBlankColumn = Math.min(firstBlankColumn, c);
      lastBlankRow = Math.max(lastBlankRow, r);
      lastBlankColumn = Math.max(lastBlankColumn, c);
    }
  }
  if (lastBlankRow >= 0) {
    includeCell(sheet, firstBlankRow, firstBlankColumn);
    includeCell(sheet, lastBlankRow, lastBlankColumn);
  }
  sheet.previewRowStyles = rowStyles;
  sheet.previewColumnStyles = columnStyles;
  sheet.previewCellStyleRows = blankRows.map((stylesAtColumns) => {
    if (!stylesAtColumns) return undefined;
    const pairs: number[] = [];
    for (let c = 0; c < stylesAtColumns.length; c += 1) if (stylesAtColumns[c] !== NO_STYLE) pairs.push(c, stylesAtColumns[c]);
    return Uint32Array.from(pairs);
  });
}

/** Adds only preview colors/emphasis; source bytes, values, fonts and sizes stay unchanged. */
export function applyXlsxStyles(bytes: Uint8Array, workbook: ParsedWorkbook): void {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return;
  const rootParts = readParts(bytes, new Set(['_rels/.rels']));
  const rootRels = relationships(xmlText(rootParts['_rels/.rels']), '');
  const workbookPath = [...rootRels.values()].find((relation) => relation.type.endsWith('/officeDocument'))?.target || 'xl/workbook.xml';
  const relsPath = relationshipPath(workbookPath);
  const metadata = readParts(bytes, new Set([workbookPath, relsPath]));
  const rels = relationships(xmlText(metadata[relsPath]), workbookPath);
  const folder = workbookPath.slice(0, workbookPath.lastIndexOf('/') + 1);
  const stylesPath = [...rels.values()].find((relation) => relation.type.endsWith('/styles'))?.target || `${folder}styles.xml`;
  const themePath = [...rels.values()].find((relation) => relation.type.endsWith('/theme'))?.target || `${folder}theme/theme1.xml`;
  const definitions = readParts(bytes, new Set([stylesPath, themePath]));
  if (!definitions[stylesPath]) return;
  const styles = styleTable(xmlText(definitions[stylesPath]), themeColors(xmlText(definitions[themePath])));
  const sheets = new Map<string, string>();
  for (const tag of tags(xmlText(metadata[workbookPath]))) if (tag.name === 'sheet' && !tag.closing) {
    const id = Object.entries(tag.attributes).find(([name]) => name.endsWith(':id'))?.[1];
    const relation = id ? rels.get(id) : undefined;
    if (relation?.type.endsWith('/worksheet') && Object.hasOwn(workbook.Sheets, tag.attributes.name)) sheets.set(tag.attributes.name, relation.target);
  }
  if (!sheets.size) for (const [index, name] of workbook.SheetNames.entries()) sheets.set(name, `${folder}worksheets/sheet${index + 1}.xml`);
  const worksheets = readParts(bytes, new Set(sheets.values()));
  for (const [name, part] of sheets) if (worksheets[part] && Object.hasOwn(workbook.Sheets, name)) applySheet(xmlText(worksheets[part]), workbook.Sheets[name], styles);
}
