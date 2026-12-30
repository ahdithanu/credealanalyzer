import { describe, it, expect, afterEach } from 'vitest';
import {
  downloadText, readTextFile, DOWNLOAD_UNSUPPORTED, DOWNLOAD_FAILED,
} from '../fileIo.js';

/**
 * Both halves of picking a file and handing one back.
 *
 * jsdom implements FileReader, File and Blob but NOT URL.createObjectURL, so
 * the download tests install it and take it away again. That absence is itself
 * the `unsupported` case, and it is tested first.
 */

const restores = [];
afterEach(() => { while (restores.length) restores.pop()(); });

/** Install object-URL support, recording the URLs created and revoked. */
function withObjectUrls({ fail = false } = {}) {
  const created = [];
  const revoked = [];
  const had = Object.prototype.hasOwnProperty.call(window.URL, 'createObjectURL');
  const prevCreate = window.URL.createObjectURL;
  const prevRevoke = window.URL.revokeObjectURL;

  window.URL.createObjectURL = (blob) => {
    if (fail) throw new Error('refused');
    const url = `blob:test/${created.length}`;
    created.push({ url, blob });
    return url;
  };
  window.URL.revokeObjectURL = (url) => { revoked.push(url); };

  restores.push(() => {
    if (had) {
      window.URL.createObjectURL = prevCreate;
      window.URL.revokeObjectURL = prevRevoke;
    } else {
      delete window.URL.createObjectURL;
      delete window.URL.revokeObjectURL;
    }
  });
  return { created, revoked };
}

/** Record what anchors are clicked, instead of letting jsdom navigate. */
function captureAnchorClicks() {
  const clicks = [];
  const prev = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function recorded() {
    clicks.push({ href: this.href, download: this.download, rel: this.rel });
  };
  restores.push(() => { window.HTMLAnchorElement.prototype.click = prev; });
  return clicks;
}

describe('downloadText', () => {
  it('reports unsupported where the object-URL API is absent', () => {
    // jsdom DEFINES createObjectURL but throws when it is called, so bare jsdom
    // produces `failed`, not `unsupported` — `delete` on the property does not
    // take, and the absent case has to be forced with defineProperty. (An
    // earlier note in this feature said the download path could not be tested
    // under jsdom at all. It can, and the rest of this block does.) What the
    // case is for is that the caller is TOLD, rather than the button appearing
    // to work and doing nothing.
    const prev = Object.getOwnPropertyDescriptor(window.URL, 'createObjectURL');
    Object.defineProperty(window.URL, 'createObjectURL', { value: undefined, configurable: true });
    restores.push(() => Object.defineProperty(window.URL, 'createObjectURL', prev));

    expect(downloadText('x.csv', 'a,b')).toEqual({ ok: false, reason: DOWNLOAD_UNSUPPORTED });
  });

  it('offers the file under the name it was given', () => {
    withObjectUrls();
    const clicks = captureAnchorClicks();
    expect(downloadText('loan-watchlist.csv', 'a,b')).toEqual({ ok: true, reason: null });
    expect(clicks).toHaveLength(1);
    expect(clicks[0].download).toBe('loan-watchlist.csv');
    expect(clicks[0].href).toBe('blob:test/0');
    expect(clicks[0].rel).toBe('noopener');
  });

  it('writes the body with a BOM so Excel reads it as UTF-8', async () => {
    const { created } = withObjectUrls();
    captureAnchorClicks();
    downloadText('x.csv', 'Parcel,Owner\r\n010-1,Société');

    // Checked as BYTES. Blob.text() decodes as UTF-8, and a UTF-8 decoder
    // strips a leading BOM by definition — so reading it back as a string
    // cannot see the thing under test.
    const bytes = new Uint8Array(await created[0].blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(await created[0].blob.text()).toContain('Société');
    expect(created[0].blob.type).toBe('text/csv;charset=utf-8');
  });

  it('can omit the BOM when asked', async () => {
    const { created } = withObjectUrls();
    captureAnchorClicks();
    downloadText('x.csv', 'a,b', { bom: false });
    const bytes = new Uint8Array(await created[0].blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
  });

  it('revokes the object URL it created', () => {
    const { created, revoked } = withObjectUrls();
    captureAnchorClicks();
    downloadText('x.csv', 'a,b');
    expect(revoked).toEqual(created.map((c) => c.url));
  });

  it('reports a refusal instead of throwing, and leaks nothing', () => {
    const { revoked } = withObjectUrls({ fail: true });
    captureAnchorClicks();
    expect(downloadText('x.csv', 'a,b')).toEqual({ ok: false, reason: DOWNLOAD_FAILED });
    // Nothing was created, so there is nothing to revoke — and no throw.
    expect(revoked).toEqual([]);
  });

  it('still revokes when the click itself throws', () => {
    const { created, revoked } = withObjectUrls();
    const prev = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = () => { throw new Error('blocked'); };
    restores.push(() => { window.HTMLAnchorElement.prototype.click = prev; });

    expect(downloadText('x.csv', 'a,b')).toEqual({ ok: false, reason: DOWNLOAD_FAILED });
    // An object URL that is never released pins its blob for the life of the
    // document, and the failure path is exactly where that gets forgotten.
    expect(revoked).toEqual(created.map((c) => c.url));
  });
});

describe('readTextFile', () => {
  it('reads a picked file as text', async () => {
    const file = new File(['Parcel ID,Lender\n010-1,Example Bank'], 'watchlist.csv', { type: 'text/csv' });
    await expect(readTextFile(file)).resolves.toBe('Parcel ID,Lender\n010-1,Example Bank');
  });

  it('resolves an empty file as an empty string, not as a failure', async () => {
    // A blank file is a legitimate thing to pick, and the importer has its own
    // reading of it ("The file is empty"). A failed read is a different event
    // and must not arrive the same way.
    await expect(readTextFile(new File([], 'blank.csv'))).resolves.toBe('');
  });

  it('reads UTF-8 content back intact', async () => {
    const file = new File(['Owner\nSociété Générale'], 'accents.csv');
    await expect(readTextFile(file)).resolves.toContain('Société Générale');
  });

  it('rejects when no file was given', async () => {
    await expect(readTextFile(null)).rejects.toThrow(/No file/);
    await expect(readTextFile(undefined)).rejects.toThrow(/No file/);
  });

  it('rejects when the read fails, naming the file', async () => {
    const prev = window.FileReader;
    window.FileReader = class {
      readAsText() {
        this.error = new Error('device unreadable');
        setTimeout(() => this.onerror?.(), 0);
      }
    };
    restores.push(() => { window.FileReader = prev; });

    await expect(readTextFile(new File(['x'], 'broken.csv'))).rejects.toThrow(/device unreadable/);
  });

  it('rejects an aborted read rather than resolving empty', async () => {
    const prev = window.FileReader;
    window.FileReader = class {
      readAsText() { setTimeout(() => this.onabort?.(), 0); }
    };
    restores.push(() => { window.FileReader = prev; });

    await expect(readTextFile(new File(['x'], 'cancelled.csv'))).rejects.toThrow(/cancelled/i);
  });

  it('rejects when readAsText throws outright', async () => {
    const prev = window.FileReader;
    window.FileReader = class {
      readAsText() { throw new Error('not a blob'); }
    };
    restores.push(() => { window.FileReader = prev; });

    await expect(readTextFile({})).rejects.toThrow(/not a blob/);
  });
});
