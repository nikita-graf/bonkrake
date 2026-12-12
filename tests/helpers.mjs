import vm from 'node:vm';

/**
 * Create a JSON Response test double.
 * @param {unknown} body
 * @param {number} [status]
 */
export function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

/**
 * Create an isolated vm context simulating a browser window for dist bundle testing.
 * @param {string} hostname
 * @param {Function} fetchMock
 * @param {string} [protocol]
 */
export function createBrowserContext(hostname, fetchMock, protocol = 'https:') {
  const revoked = [];
  const removed = [];
  const windowObj = {
    location: { protocol, hostname },
    fetch: fetchMock,
    Blob,
    URL: {
      createObjectURL: () => 'blob:mock-1',
      revokeObjectURL: (u) => revoked.push(u)
    },
    document: {
      createElement: () => ({
        style: {},
        click() {},
        remove() {
          removed.push(true);
        }
      }),
      body: { appendChild() {} }
    }
  };
  windowObj.window = windowObj;
  const ctx = vm.createContext({
    window: windowObj,
    location: windowObj.location,
    document: windowObj.document,
    Blob,
    URL: windowObj.URL,
    fetch: fetchMock,
    TextDecoder,
    DecompressionStream,
    DOMParser: class {
      parseFromString() {
        return {
          querySelector: () => ({ textContent: 'Artikel\nMilch  1  2.00  2.00  1' }),
          querySelectorAll: () => []
        };
      }
    },
    setTimeout,
    clearTimeout
  });
  return { ctx, windowObj, revoked, removed };
}

/**
 * Minimal DOMParser test double sufficient for Migros and Lidl receipt fixtures.
 */
export class MiniDOMParser {
  parseFromString(html) {
    const elements = [];
    const stack = [];
    const tagRe = /<\/?([a-zA-Z0-9]+)([^>]*)>/g;
    let lastIdx = 0;
    let m;

    while ((m = tagRe.exec(html))) {
      const textChunk = html.slice(lastIdx, m.index);
      if (textChunk && stack.length) {
        stack[stack.length - 1].textContent += textChunk;
      }
      lastIdx = tagRe.lastIndex;

      if (m[0].startsWith('</')) {
        const closed = stack.pop();
        if (closed && stack.length) {
          stack[stack.length - 1].textContent += closed.textContent;
        }
        continue;
      }

      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(m[2]))) {
        attrs[am[1]] = am[2];
      }

      const dataset = {};
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          dataset[camel] = v;
        }
      }

      const classList = (attrs.class || '').split(/\s+/).filter(Boolean);
      const node = {
        tagName: m[1].toLowerCase(),
        id: attrs.id || '',
        className: attrs.class || '',
        classes: new Set(classList),
        dataset,
        parent: stack[stack.length - 1] || null,
        textContent: '',
        matches(selectorList) {
          return selectorList.split(',').some((sel) => {
            const s = sel.trim();
            if (s.startsWith('.')) return this.classes.has(s.slice(1));
            return false;
          });
        }
      };
      elements.push(node);
      stack.push(node);
    }

    const matchSel = (el, sel) => {
      if (sel === '.wrapper > div') {
        return el.tagName === 'div' && el.parent?.classes.has('wrapper');
      }
      if (sel.startsWith('.purchase_list [id^=purchase_list_line_]')) {
        return el.parent?.classes.has('purchase_list') && el.id.startsWith('purchase_list_line_');
      }
      if (sel.startsWith('.purchase_summary [id^=purchase_summary_]')) {
        return el.parent?.classes.has('purchase_summary') && el.id.startsWith('purchase_summary_');
      }
      if (sel.startsWith('.')) return el.classes.has(sel.slice(1));
      return false;
    };

    return {
      querySelector(sel) {
        return elements.find((el) => matchSel(el, sel)) || null;
      },
      querySelectorAll(sel) {
        return elements.filter((el) => matchSel(el, sel));
      }
    };
  }
}

async function deflateLatin1(str) {
  const bytes = Uint8Array.from(str, (c) => c.charCodeAt(0));
  const cs = new CompressionStream('deflate');
  const w = cs.writable.getWriter();
  w.write(bytes);
  w.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Build a minimal Flate-compressed PDF fixture containing a single content stream.
 * @param {string} contentStream
 */
export async function buildTestPdf(contentStream) {
  const compressed = await deflateLatin1(contentStream);
  const head = `%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`;
  const tail = `\nendstream\nendobj\n%%EOF\n`;
  const headB = Uint8Array.from(head, (c) => c.charCodeAt(0));
  const tailB = Uint8Array.from(tail, (c) => c.charCodeAt(0));
  const out = new Uint8Array(headB.length + compressed.length + tailB.length);
  out.set(headB, 0);
  out.set(compressed, headB.length);
  out.set(tailB, headB.length + compressed.length);
  return out;
}
