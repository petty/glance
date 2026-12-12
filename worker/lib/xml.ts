// A small, tolerant XML parser for RSS/Atom feeds (Workers have no DOMParser).
//
// It mirrors what api/news.go relies on from encoding/xml in non-strict mode:
// element local names (namespace prefixes dropped), attributes, character data
// with HTML entities decoded, and CDATA kept verbatim. Mismatched end tags are
// tolerated by closing up to the nearest matching open element.

import { decodeHTML } from 'entities';

export interface XNode {
  name: string; // local name
  attrs: Record<string, string>; // keyed by local name
  children: XNode[];
  text: string; // direct character data (chardata)
}

function localName(qname: string): string {
  const c = qname.indexOf(':');
  return c >= 0 ? qname.slice(c + 1) : qname;
}

const attrRe = /([^\s=/>]+)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  attrRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(src))) {
    const val = m[3] ?? m[4] ?? m[5] ?? '';
    out[localName(m[1])] = decodeHTML(val);
  }
  return out;
}

/** Parse a document; returns a synthetic root whose children are the top-level elements. */
export function parseXML(src: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XNode[] = [root];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      top.text += decodeHTML(src.slice(i));
      break;
    }
    if (lt > i) top.text += decodeHTML(src.slice(i, lt));
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      const stop = end < 0 ? n : end;
      top.text += src.slice(lt + 9, stop);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      // DOCTYPE (may contain an internal subset in [...])
      let j = lt + 2;
      let depth = 0;
      while (j < n) {
        const ch = src[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth--;
        else if (ch === '>' && depth <= 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    // find tag end, respecting quoted attribute values
    let j = lt + 1;
    let quote = '';
    while (j < n) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j++;
    }
    if (j >= n) break; // truncated document
    const inner = src.slice(lt + 1, j);
    i = j + 1;
    if (inner.startsWith('/')) {
      const name = localName(inner.slice(1).trim());
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const sp = body.search(/\s/);
    const qname = sp < 0 ? body : body.slice(0, sp);
    if (!qname) continue;
    const node: XNode = { name: localName(qname), attrs: sp < 0 ? {} : parseAttrs(body.slice(sp)), children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

/** Go's `xml:",chardata"` semantics plus innerxml-ish text of a whole element (DecodeElement into string). */
export function allText(node: XNode): string {
  // DecodeElement(&string) collects all character data inside the element, nested too.
  let s = node.text;
  for (const c of node.children) s += allText(c);
  return s;
}

export function child(node: XNode, name: string): XNode | undefined {
  return node.children.find((c) => c.name === name);
}

export function children(node: XNode, name: string): XNode[] {
  return node.children.filter((c) => c.name === name);
}
