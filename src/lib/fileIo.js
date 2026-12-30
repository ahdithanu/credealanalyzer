/**
 * Reading a file the user picked, and handing one back.
 *
 * Both halves started inline in the watchlist screen, where neither could be
 * tested: the download sat behind a `catch {}` that swallowed every failure,
 * and the read had no error path at all — a file that could not be read
 * produced no rows, no message and no sign that anything had happened, which
 * from the user's side is indistinguishable from an empty file.
 *
 * Extracted so both report what they did, and so a test can drive them. Three
 * screens now share them: the watchlist's CSV import and export, the deal
 * import in App.jsx, and the deal export in DealModel.jsx. Neither function
 * touches the network: `readTextFile` reads a File the user chose, and
 * `downloadText` hands bytes to the browser. There is no fetch here and must
 * never be one.
 *
 * `exportCsv.js` still has its own inline download for the portfolio CSV. That
 * is deliberate for now: changing it would touch the deals export path, and it
 * should move here in a change of its own rather than riding along with this.
 */

/** Why a download could not be offered. */
export const DOWNLOAD_UNSUPPORTED = 'unsupported';
export const DOWNLOAD_FAILED = 'failed';

/**
 * Offer `body` to the browser as a file named `filename`.
 *
 * Prefixed with a BOM by default so Excel reads it as UTF-8 — a county parcel
 * ID or an owner name with an accent in it comes out mojibake otherwise, and
 * the existing deal export does the same.
 *
 * @returns {{ok:boolean, reason:string|null}}
 *   `unsupported` where the object-URL APIs are absent (a non-browser context);
 *   `failed` where the browser refused. Reported rather than swallowed, because
 *   a button that silently does nothing is indistinguishable from a broken one.
 */
export function downloadText(filename, body, { bom = true, type = 'text/csv;charset=utf-8' } = {}) {
  if (typeof window === 'undefined'
      || typeof window.URL?.createObjectURL !== 'function'
      || typeof document === 'undefined') {
    return { ok: false, reason: DOWNLOAD_UNSUPPORTED };
  }

  let url = null;
  try {
    const blob = new Blob([bom ? `\ufeff${body}` : body], { type });
    url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.click();
    return { ok: true, reason: null };
  } catch {
    return { ok: false, reason: DOWNLOAD_FAILED };
  } finally {
    // Always revoked, including on the failure path: an object URL that is
    // never released pins the whole blob in memory for the life of the document.
    if (url && typeof window.URL.revokeObjectURL === 'function') {
      try { window.URL.revokeObjectURL(url); } catch { /* best effort */ }
    }
  }
}

/**
 * Read a picked file as text.
 *
 * Rejects on a read error and on an aborted read, rather than resolving empty.
 * An empty string is a legitimate file — the user picked something blank, which
 * the importer reports as "the file is empty" — and a failed read is not the
 * same event, so the two must not arrive the same way.
 *
 * @param {File} file
 * @returns {Promise<string>}
 */
export function readTextFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('No file was given'));
      return;
    }
    if (typeof FileReader !== 'function') {
      reject(new Error('This browser cannot read files'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name || 'the file'}`));
    reader.onabort = () => reject(new Error(`Reading ${file.name || 'the file'} was cancelled`));
    try {
      reader.readAsText(file);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}
