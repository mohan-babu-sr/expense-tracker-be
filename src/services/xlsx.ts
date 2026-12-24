import { deflateRawSync } from 'node:zlib';
import { APP_LOGO_PNG } from './app-logo-png';
import type { Cell, ColumnType, SheetTab } from './family-sheet';

/*
 * v17.7 (R82 AC2, design §42.2): a minimal Excel (.xlsx) writer — no npm package. An .xlsx file is a ZIP of a few XML
 * files (Office Open XML). We write only what Excel, Numbers, LibreOffice and Google Sheets need:
 *   [Content_Types].xml, _rels/.rels, xl/workbook.xml, xl/_rels/workbook.xml.rels, xl/styles.xml, xl/worksheets/sheetN.xml
 * Text is always an INLINE string (`t="inlineStr"`), never a formula, so a merchant named "=HYPERLINK(...)" stays
 * plain text (no spreadsheet formula injection). Dates / months become real Excel dates, money a ₹ number format.
 * v18.8 (R95, design §55.1): a `ReportTab` is drawn as a report — title block, coloured heading, stripes, total row. Its
 * total is the only formula, and it is ours.
 */

/** A sheet drawn as a report instead of a plain table. */
export interface ReportTab extends SheetTab {
  title: string;
  subtitle: string;
  /** Lines under the title block. */
  info: string[];
  /** The money column added up under the table (of the rows Excel's filter shows). */
  totalColumn: number;
}

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Style indexes in styles.xml `cellXfs` (order matters). */
const STYLE = {
  plain: 0, header: 1, money: 2, date: 3, month: 4,
  // report (v18.8); a striped row uses the same style + STRIPE
  title: 5, subtitle: 6, info: 7, head: 8, headRight: 9, text: 10, day: 11, amount: 12, textAlt: 13, dayAlt: 14, amountAlt: 15, total: 16, totalAmount: 17,
} as const;
const STRIPE = STYLE.textAlt - STYLE.text;
const MAX_WIDTH = 60;
const MAX_CELL_TEXT = 32_767; // Excel's limit per cell

/** XML 1.0 forbids most control characters (and lone surrogates); strip them, then escape. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point: Excel refuses a file with them
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const escapeXml = (s: string) =>
  s.replace(INVALID_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 0 → "A", 26 → "AA". */
function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Excel serial day (1900 date system: day 0 = 1899-12-30) of an ISO `YYYY-MM-DD` (or `YYYY-MM` → the 1st). */
function serialOf(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d || 1) / 86_400_000 + 25_569;
}

const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const textCell = (ref: string, text: string, style: number = STYLE.plain) =>
  `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${escapeXml(
    text.length > MAX_CELL_TEXT ? text.slice(0, MAX_CELL_TEXT) : text,
  )}</t></is></c>`;
const numberCell = (ref: string, n: number, style: number) => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${n}</v></c>`;

/**
 * One cell by its column type. A value that doesn't fit the type (e.g. "Ended" in a month column, "" in a money
 * column) is written as text, so nothing is ever lost or mis-typed. null / "" → no cell (empty).
 */
function cellXml(ref: string, value: Cell, type: ColumnType): string {
  if (value === null || value === '') return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return textCell(ref, String(value));
    return numberCell(ref, value, type === 'money' ? STYLE.money : STYLE.plain);
  }
  if (type === 'date' && ISO_DATE.test(value)) return numberCell(ref, serialOf(value), STYLE.date);
  if (type === 'month' && ISO_MONTH.test(value)) return numberCell(ref, serialOf(value), STYLE.month);
  return textCell(ref, value);
}

/** Shown width of a value, in characters (dates / months / money as formatted). */
function widthOf(value: Cell, type: ColumnType): number {
  if (value === null) return 0;
  if (typeof value === 'number') return type === 'money' ? value.toFixed(2).length + 5 : String(value).length;
  if (type === 'date' && ISO_DATE.test(value)) return 11;
  if (type === 'month' && ISO_MONTH.test(value)) return 8;
  return Math.max(...value.split('\n').map((l) => l.length));
}

function sheetXml(tab: SheetTab): string {
  const widths = tab.headers.map((h, i) =>
    Math.min(MAX_WIDTH, Math.max(8, h.length + 2, ...tab.rows.map((r) => widthOf(r[i] ?? null, tab.types[i]) + 2))),
  );
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const header = `<row r="1">${tab.headers.map((h, i) => textCell(`${colName(i)}1`, h, STYLE.header)).join('')}</row>`;
  const body = tab.rows
    .map((row, r) => {
      const n = r + 2;
      return `<row r="${n}">${row.map((v, i) => cellXml(`${colName(i)}${n}`, v ?? null, tab.types[i] ?? 'text')).join('')}</row>`;
    })
    .join('');
  return (
    `${XML_HEAD}<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
    // Header row frozen: it stays in view while scrolling.
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>' +
    `<sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${header}${body}</sheetData></worksheet>`
  );
}

/** Widest column of a report; longer text wraps. */
const REPORT_MAX_WIDTH = 42;

/** Column widths (in characters) of a report: heading, data and total fit, up to the limit. */
function reportWidths(tab: ReportTab, sum: number): number[] {
  return tab.headers.map((h, i) => {
    const longest = Math.max(...tab.rows.map((r) => widthOf(r[i] ?? null, tab.types[i])), i === tab.totalColumn ? widthOf(sum, 'money') : 0);
    return Math.min(REPORT_MAX_WIDTH, Math.max(h.length + 6, longest + 4)); // room for the padding and the filter arrow
  });
}

const reportSum = (tab: ReportTab) =>
  Math.round(tab.rows.reduce((s, r) => s + Math.round(Number(r[tab.totalColumn] ?? 0) * 100), 0)) / 100;

function reportXml(tab: ReportTab): string {
  const n = tab.headers.length;
  const last = colName(n - 1);
  const top = [tab.title, tab.subtitle, ...tab.info];
  const headRow = top.length + 2; // one empty row between the title block and the table
  const first = headRow + 1;
  const end = headRow + tab.rows.length;
  const totalRow = end + 2; // one empty row, so Excel's filter never takes the total for data
  const totalCol = colName(tab.totalColumn);
  const sum = reportSum(tab);

  const widths = reportWidths(tab, sum);
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  // A row with text that wraps gets no height: the spreadsheet program then fits it.
  const height = (row: Cell[]) =>
    row.some((v, i) => typeof v === 'string' && (v.includes('\n') || v.length + 4 > widths[i])) ? '' : ' ht="20" customHeight="1"';

  const styleOf = (type: ColumnType) => (type === 'money' ? STYLE.amount : type === 'date' ? STYLE.day : STYLE.text);
  const cell = (ref: string, value: Cell, type: ColumnType, stripe: number) => {
    if (value === null || value === '') return `<c r="${ref}" s="${STYLE.text + stripe}"/>`; // empty, but striped
    if (typeof value === 'number') return numberCell(ref, value, styleOf(type) + stripe);
    if (type === 'date' && ISO_DATE.test(value)) return numberCell(ref, serialOf(value), STYLE.day + stripe);
    return textCell(ref, value, STYLE.text + stripe);
  };
  const topRows = top
    .map((text, i) => {
      const style = i === 0 ? STYLE.title : i === 1 ? STYLE.subtitle : STYLE.info;
      // Every cell of the row gets the style: a merged area shows the colour of all its cells.
      const rest = Array.from({ length: n - 1 }, (_, c) => `<c r="${colName(c + 1)}${i + 1}" s="${style}"/>`).join('');
      return `<row r="${i + 1}" ht="${i === 0 ? 32 : i === 1 ? 22 : 18}" customHeight="1">${textCell(`A${i + 1}`, text, style)}${rest}</row>`;
    })
    .join('');
  const head = tab.headers.map((h, i) => textCell(`${colName(i)}${headRow}`, h, tab.types[i] === 'money' ? STYLE.headRight : STYLE.head)).join('');
  const body = tab.rows
    .map((row, r) => `<row r="${first + r}"${height(row)}>${row.map((v, i) => cell(`${colName(i)}${first + r}`, v ?? null, tab.types[i] ?? 'text', r % 2 ? STRIPE : 0)).join('')}</row>`)
    .join('');
  const total = tab.headers
    .map((_, i) => {
      const ref = `${colName(i)}${totalRow}`;
      if (i === 0) return textCell(ref, 'Total of rows shown', STYLE.total);
      // The value is stored too: phone previews show it without calculating.
      if (i === tab.totalColumn) return `<c r="${ref}" s="${STYLE.totalAmount}"><f>SUBTOTAL(109,${totalCol}${first}:${totalCol}${end})</f><v>${sum}</v></c>`;
      return `<c r="${ref}" s="${STYLE.total}"/>`;
    })
    .join('');
  const merges = [...top.map((_, i) => `A${i + 1}:${last}${i + 1}`), `A${totalRow}:${colName(tab.totalColumn - 1)}${totalRow}`];
  return (
    `${XML_HEAD}<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
    `<sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="${headRow}" topLeftCell="A${first}" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A${first}" sqref="A${first}"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="18"/><cols>${cols}</cols><sheetData>${topRows}<row r="${headRow}" ht="24" customHeight="1">${head}</row>${body}` +
    `<row r="${totalRow}" ht="24" customHeight="1">${total}</row></sheetData><autoFilter ref="A${headRow}:${last}${end}"/>` +
    `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells><drawing r:id="rId1"/></worksheet>`
  );
}

const DRAW_NS = 'http://schemas.openxmlformats.org/drawingml/2006';
const LOGO_PX = 50;
const EMU = 9525; // per pixel

/** The app logo at the right end of the green title block (rows 1–2, 72 px high). */
function logoDrawing(tab: ReportTab): string {
  const last = tab.headers.length - 1;
  const columnPx = Math.floor(reportWidths(tab, reportSum(tab))[last] * 7); // 7 px a character in Calibri 11
  const x = Math.max(0, columnPx - LOGO_PX - 12) * EMU;
  const size = LOGO_PX * EMU;
  return (
    `${XML_HEAD}<xdr:wsDr xmlns:xdr="${DRAW_NS}/spreadsheetDrawing" xmlns:a="${DRAW_NS}/main"><xdr:oneCellAnchor>` +
    `<xdr:from><xdr:col>${last}</xdr:col><xdr:colOff>${x}</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>${11 * EMU}</xdr:rowOff></xdr:from>` +
    `<xdr:ext cx="${size}" cy="${size}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Logo" descr="ExpenseTracker logo"/>` +
    '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
    `<xdr:blipFill><a:blip xmlns:r="${REL_NS}" r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
    `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${size}" cy="${size}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>` +
    '</xdr:pic><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>'
  );
}

/** A report's extra files: the logo, where it sits, and the links between them. */
function logoFiles(tabs: (SheetTab | ReportTab)[]): [string, string | Buffer][] {
  const link = (type: string, target: string) =>
    `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/${type}" Target="${target}"/></Relationships>`;
  const files = tabs.flatMap((t, i): [string, string | Buffer][] =>
    'title' in t
      ? [
          [`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, link('drawing', `../drawings/drawing${i + 1}.xml`)],
          [`xl/drawings/drawing${i + 1}.xml`, logoDrawing(t)],
          [`xl/drawings/_rels/drawing${i + 1}.xml.rels`, link('image', '../media/logo.png')],
        ]
      : [],
  );
  return files.length ? [...files, ['xl/media/logo.png', APP_LOGO_PNG]] : [];
}

/** Excel keeps a sheet's filter area under this hidden name too. */
function filterNames(tabs: (SheetTab | ReportTab)[], names: string[]): string {
  const areas = tabs.flatMap((t, i) => {
    if (!('title' in t)) return [];
    const head = t.info.length + 4;
    const area = `'${names[i].replace(/'/g, "''")}'!$A$${head}:$${colName(t.headers.length - 1)}$${head + t.rows.length}`;
    return `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escapeXml(area)}</definedName>`;
  });
  return areas.length ? `<definedNames>${areas.join('')}</definedNames>` : '';
}

const LINE = '<{s} style="thin"><color rgb="FFD5DEDA"/></{s}>';
const side = (s: string) => LINE.replaceAll('{s}', s);
const align = (h: string, more = '') => `<alignment horizontal="${h}" vertical="center"${more}/>`;
const reportXf = (fmt: number, font: number, fill: number, border: number, alignment: string) =>
  `<xf numFmtId="${fmt}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${alignment}</xf>`;
const PAD = ' indent="1"';
const rowXfs = (fill: number) =>
  reportXf(0, 0, fill, 1, align('left', ' indent="1" wrapText="1"')) + reportXf(165, 0, fill, 1, align('left', PAD)) + reportXf(167, 0, fill, 1, align('right', PAD));

const STYLES_XML =
  `${XML_HEAD}<styleSheet xmlns="${MAIN_NS}">` +
  '<numFmts count="4">' +
  '<numFmt numFmtId="164" formatCode="&quot;₹&quot;#,##0.00"/>' +
  '<numFmt numFmtId="165" formatCode="d mmm yyyy"/>' +
  '<numFmt numFmtId="166" formatCode="mmm yyyy"/>' +
  // Indian commas (₹12,34,567.00), as in the app
  '<numFmt numFmtId="167" formatCode="[&gt;=10000000]&quot;₹&quot;##\\,##\\,##\\,##0.00;[&gt;=100000]&quot;₹&quot;##\\,##\\,##0.00;&quot;₹&quot;##,##0.00"/>' +
  '</numFmts>' +
  '<fonts count="6"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="18"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><sz val="12"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
  '<font><sz val="11"/><color rgb="FF4A5568"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF064B39"/><name val="Calibri"/></font></fonts>' +
  // 2 = the app's green (DESIGN.md, Mint), 3 = its light green (heading, total), 4 = stripe
  '<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  ['FF08765A', 'FFCDEBDF', 'FFF4FAF7'].map((c) => `<fill><patternFill patternType="solid"><fgColor rgb="${c}"/><bgColor indexed="64"/></patternFill></fill>`).join('') +
  '</fills>' +
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
  `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border></borders>` +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="18">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  reportXf(0, 2, 2, 0, align('left', ' indent="1"')) +
  reportXf(0, 3, 2, 0, align('left', ' indent="1"')) +
  reportXf(0, 4, 0, 0, align('left', ' indent="1"')) +
  reportXf(0, 5, 3, 1, align('left', PAD)) +
  reportXf(0, 5, 3, 1, align('right', PAD)) +
  rowXfs(0) +
  rowXfs(4) +
  reportXf(0, 5, 3, 1, align('left', PAD)) +
  reportXf(167, 5, 3, 1, align('right', PAD)) +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

/** File-name part from the group name: lower case, letters / digits / "-", at most 30, "group" when nothing is left. */
export function fileSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');
  return slug || 'group';
}

/** Sheet names: ≤ 31 characters, none of []:*?/\, not empty, unique (Excel compares them without case). */
export function sheetNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const base = raw.replace(/[[\]:*?/\\]/g, '').replace(/^'+|'+$/g, '').trim().slice(0, 31).trimEnd() || 'Sheet';
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - ` (${n})`.length)} (${n})`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** The workbook as an .xlsx file. Fully synchronous; a group with thousands of expenses takes well under a second. */
export function toXlsx(tabs: (SheetTab | ReportTab)[]): Buffer {
  const names = sheetNames(tabs.map((t) => t.name));
  const logo = logoFiles(tabs);
  const files: [string, string | Buffer][] = [
    [
      '[Content_Types].xml',
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        (logo.length ? '<Default Extension="png" ContentType="image/png"/>' : '') +
        tabs
          .map((t, i) => ('title' in t ? `<Override PartName="/xl/drawings/drawing${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` : ''))
          .join('') +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        names
          .map(
            (_, i) =>
              `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
          )
          .join('') +
        '</Types>',
    ],
    [
      '_rels/.rels',
      `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">` +
        `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `${XML_HEAD}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><bookViews><workbookView/></bookViews><sheets>` +
        names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        `</sheets>${filterNames(tabs, names)}</workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">` +
        names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        `<Relationship Id="rId${names.length + 1}" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`,
    ],
    ['xl/styles.xml', STYLES_XML],
    ...tabs.map((t, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, 'title' in t ? reportXml(t) : sheetXml(t)]),
    ...logo,
  ];
  return zip(files.map(([name, text]) => ({ name, data: typeof text === 'string' ? Buffer.from(text, 'utf8') : text })));
}

// ---------- ZIP (PKWARE APPNOTE: local headers + central directory + end record) ----------

/** CRC-32 (IEEE) table — our own, so we don't rely on Node's newer `zlib.crc32`. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS time + date of "now" (the ZIP entry timestamp). */
function dosTime(d = new Date()): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const { time, date } = dosTime();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const packed = deflateRawSync(e.data);
    const crc = crc32(e.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed (2.0: deflate)
    local.writeUInt16LE(0x0800, 6); // flag bit 11: names are UTF-8
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    locals.push(local, name, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // 30 extra length, 32 comment length, 34 disk, 36 internal attrs, 38 external attrs: all 0 (alloc zero-fills)
    central.writeUInt32LE(offset, 42); // where the local header starts
    centrals.push(central, name);

    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(entries.length, 8); // entries on this disk
  end.writeUInt16LE(entries.length, 10); // entries in total
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16); // where the central directory starts
  return Buffer.concat([...locals, cd, end]);
}
