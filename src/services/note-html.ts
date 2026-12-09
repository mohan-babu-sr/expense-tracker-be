import sanitizeHtml from 'sanitize-html';

/**
 * Month notes (R44 AC3, AC10, design §22.3). The client's editor (Tiptap) sends HTML; the server keeps ONLY the
 * formatting the editor itself can produce, so a hand-made request can never store something that runs code in
 * another member's browser. The allowlist mirrors the editor's schema — change both together.
 */
const TAGS = ['p', 'br', 'strong', 'em', 'u', 's', 'mark', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'hr', 'a'];

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: TAGS,
  allowedAttributes: {
    a: ['href', 'target', 'rel'],
    ol: ['start'],
    // Checklists: Tiptap marks them with data attributes. Only these exact values pass.
    ul: [{ name: 'data-type', multiple: false, values: ['taskList'] }],
    li: [
      { name: 'data-type', multiple: false, values: ['taskItem'] },
      { name: 'data-checked', multiple: false, values: ['true', 'false'] },
    ],
  },
  // Any other scheme (javascript:, data:, vbscript:, file: …) loses its href → the link becomes plain text.
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesAppliedToAttributes: ['href'],
  allowProtocolRelative: false,
  // Tiptap's <label><input type=checkbox><span> inside task items, <div> wrappers, <img>, <table>… are dropped;
  // their text (if any) stays. <script>/<style>/<textarea> are dropped WITH their content (default nonTextTags).
  disallowedTagsMode: 'discard',
  transformTags: {
    // Every link opens in a new tab and can't reach back into the app (window.opener) or leak the URL.
    a: (tagName, attribs) => ({
      tagName,
      attribs: {
        ...(attribs['href'] ? { href: attribs['href'] } : {}),
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      },
    }),
    ol: (tagName, attribs) => {
      const start = Number(attribs['start']);
      const keep: sanitizeHtml.Attributes = {};
      if (Number.isInteger(start) && start > 1 && start < 100_000) keep['start'] = String(start);
      return { tagName, attribs: keep };
    },
  },
};

export function cleanNoteHtml(html: string): string {
  const clean = sanitizeHtml(html, OPTIONS).trim();
  // An "empty" editor sends <p></p>; store it as truly empty.
  return /^(<p>\s*(<br\s*\/?>)?\s*<\/p>\s*)*$/.test(clean) ? '' : clean;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

interface ListState {
  kind: 'ul' | 'ol' | 'task';
  next: number;
}

/**
 * Plain text of CLEAN note HTML (output of cleanNoteHtml — a known, well-formed tag set, so a small tokenizer is
 * enough; never use this on raw input). Returns
 *  - `lines`: one per paragraph / heading / list item, list items prefixed "• ", "1. ", "☐ " / "☑ " (nested items
 *    indented) — for the family sheet (R44 AC9);
 *  - `length`: characters of text only (no prefixes / line breaks) — the 20,000 limit (R44 AC4). The editor counts
 *    a little more (it adds separators), so its limit always stops typing before the server would refuse.
 */
export function noteText(cleanHtml: string): { lines: string[]; length: number } {
  const lines: string[] = [];
  const lists: ListState[] = [];
  let line = '';
  let prefix = '';
  let length = 0;

  const flush = () => {
    if (line.trim()) lines.push(line.trimEnd());
    line = '';
  };
  const write = (text: string) => {
    if (!line && prefix) {
      line = prefix;
      prefix = '';
    }
    line += text;
  };

  const token = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  for (let m = token.exec(cleanHtml); m; m = token.exec(cleanHtml)) {
    const [, closing, rawTag, attrs, rawText] = m;
    if (rawText !== undefined) {
      const text = decode(rawText).replace(/\s+/g, ' ');
      length += text.length;
      write(text);
      continue;
    }
    const tag = rawTag.toLowerCase();
    if (closing) {
      if (['p', 'h2', 'h3', 'blockquote', 'li'].includes(tag)) flush();
      if (tag === 'ul' || tag === 'ol') {
        flush();
        lists.pop();
      }
      if (tag === 'li') prefix = '';
      continue;
    }
    switch (tag) {
      case 'br':
        flush();
        break;
      case 'hr':
        flush();
        lines.push('———');
        break;
      case 'ul':
        flush();
        lists.push({ kind: /data-type="taskList"/.test(attrs) ? 'task' : 'ul', next: 1 });
        break;
      case 'ol': {
        flush();
        const start = Number(/start="(\d+)"/.exec(attrs)?.[1] ?? 1);
        lists.push({ kind: 'ol', next: start });
        break;
      }
      case 'li': {
        flush();
        const list = lists[lists.length - 1];
        const indent = '  '.repeat(Math.max(0, lists.length - 1));
        if (!list || list.kind === 'ul') prefix = `${indent}• `;
        else if (list.kind === 'ol') prefix = `${indent}${list.next++}. `;
        else prefix = `${indent}${/data-checked="true"/.test(attrs) ? '☑' : '☐'} `;
        break;
      }
    }
  }
  flush();
  return { lines, length };
}
