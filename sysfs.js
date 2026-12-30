import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const _textDecoder = new TextDecoder();

/**
 * Parse a trimmed sysfs integer byte buffer.
 *
 * @param {Uint8Array} bytes Raw file contents.
 * @returns {number | null}
 */
function parseSysfsInt(bytes) {
    const parsed = Number.parseInt(_textDecoder.decode(bytes).trim(), 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Read a non-negative integer from a sysfs file synchronously.
 *
 * @param {string} path Absolute sysfs file path.
 * @returns {number | null}
 */
export function readSysfsInt(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? parseSysfsInt(bytes) : null;
    } catch {
        return null;
    }
}

/**
 * Read UTF-8 text from a file asynchronously off the main thread.
 *
 * @param {string} path Absolute file path.
 * @param {Gio.Cancellable | null} cancellable Optional cancellable.
 * @returns {Promise<string | null>}
 */
export function readTextFileAsync(path, cancellable = null) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(path);
        file.load_contents_async(cancellable, (f, res) => {
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                resolve(ok ? _textDecoder.decode(bytes) : null);
            } catch {
                resolve(null);
            }
        });
    });
}

/**
 * Read a non-negative integer from a sysfs file asynchronously off the main thread.
 *
 * @param {string} path Absolute sysfs file path.
 * @param {Gio.Cancellable | null} cancellable Optional cancellable.
 * @returns {Promise<number | null>}
 */
export async function readSysfsIntAsync(path, cancellable = null) {
    const text = await readTextFileAsync(path, cancellable);
    if (text === null)
        return null;

    const parsed = Number.parseInt(text.trim(), 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}
