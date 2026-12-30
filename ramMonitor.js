import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {readTextFileAsync} from './sysfs.js';

const MEMINFO_PATH = '/proc/meminfo';
const RAM_SAMPLE_INTERVAL_SEC = 1;
const BYTES_PER_KIB = 1024;
const BYTES_PER_GB = 1000 * 1000 * 1000;
const RAM_NORMAL_THRESHOLD_PCT = 50;
const RAM_HIGH_THRESHOLD_PCT = 80;

const RAM_STATE_CLASSES = {
    free: 'ram-state-free',
    normal: 'ram-state-normal',
    high: 'ram-state-high',
};

/**
 * Parse MemTotal and MemAvailable (falling back to MemFree) from /proc/meminfo text.
 *
 * @param {string} text Contents of /proc/meminfo.
 * @returns {{totalKb: number, usedKb: number, usedPct: number} | null}
 */
export function parseMemInfo(text) {
    if (!text)
        return null;

    let totalKb = null;
    let availableKb = null;
    let freeKb = null;

    for (const line of text.split('\n')) {
        if (line.startsWith('MemTotal:'))
            totalKb = Number.parseInt(line.slice(9).trim(), 10);
        else if (line.startsWith('MemAvailable:'))
            availableKb = Number.parseInt(line.slice(13).trim(), 10);
        else if (line.startsWith('MemFree:'))
            freeKb = Number.parseInt(line.slice(8).trim(), 10);

        if (totalKb !== null && availableKb !== null)
            break;
    }

    if (!Number.isInteger(totalKb) || totalKb <= 0)
        return null;

    const avail = Number.isInteger(availableKb)
        ? availableKb
        : (Number.isInteger(freeKb) ? freeKb : 0);
    const usedKb = Math.max(0, totalKb - avail);
    const usedPct = (usedKb / totalKb) * 100;

    return {totalKb, usedKb, usedPct};
}

/**
 * Classify memory usage percentage into 'free', 'normal', or 'high'.
 *
 * @param {number} usedPct Percentage of total RAM currently used.
 * @returns {'free' | 'normal' | 'high'}
 */
export function getRamState(usedPct) {
    if (usedPct >= RAM_HIGH_THRESHOLD_PCT)
        return 'high';
    if (usedPct >= RAM_NORMAL_THRESHOLD_PCT)
        return 'normal';
    return 'free';
}

/**
 * Format used and total RAM in SI GB (matching GNOME Resources) with percentage.
 *
 * @param {number} usedKb Used RAM in KiB.
 * @param {number} totalKb Total RAM in KiB.
 * @param {number} usedPct Percentage of RAM used.
 * @returns {string}
 */
export function formatRamUsage(usedKb, totalKb, usedPct) {
    const usedGb = ((usedKb * BYTES_PER_KIB) / BYTES_PER_GB).toFixed(2);
    const totalGb = ((totalKb * BYTES_PER_KIB) / BYTES_PER_GB).toFixed(2);
    const pct = Math.round(usedPct);
    return `${usedGb}/${totalGb} GB · ${pct}%`;
}

/**
 * Create a symbolic RAM icon from extension icons/ or fallback theme icon.
 *
 * @param {Gio.File | null} extensionDir Extension base directory.
 * @returns {St.Icon}
 */
function createRamIcon(extensionDir) {
    const iconFile = extensionDir?.get_child('icons')?.get_child('ram-symbolic.svg') ?? null;
    if (iconFile?.query_exists(null)) {
        return new St.Icon({
            style_class: 'ram-usage-icon',
            gicon: new Gio.FileIcon({file: iconFile}),
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    return new St.Icon({
        style_class: 'ram-usage-icon',
        icon_name: 'computer-chip-symbolic',
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export const RamUsageIndicator = GObject.registerClass(
class RamUsageIndicator extends SystemIndicator {
    _init(extensionDir = null) {
        super._init();

        this.add_style_class_name('ram-usage-indicator');
        this.visible = true;

        this._cancellable = new Gio.Cancellable();
        this._sampleTimerId = 0;
        this._samplingInFlight = false;
        this._currentState = null;

        this._box = new St.BoxLayout({
            style_class: 'ram-usage-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        this._icon = createRamIcon(extensionDir);
        this._label = new St.Label({
            style_class: 'ram-usage-label',
            text: '--.--/--.-- GB · --%',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._box.add_child(this._icon);
        this._box.add_child(this._label);

        this.connect('destroy', () => this._onDestroy());

        this._sample();
        this._sampleTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT_IDLE,
            RAM_SAMPLE_INTERVAL_SEC,
            () => {
                this._sample();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    async _sample() {
        if (this._samplingInFlight || !this._cancellable || this._cancellable.is_cancelled())
            return;

        this._samplingInFlight = true;
        try {
            const text = await readTextFileAsync(MEMINFO_PATH, this._cancellable);
            if (!text || !this._cancellable || this._cancellable.is_cancelled())
                return;

            const info = parseMemInfo(text);
            if (!info)
                return;

            this._render(info);
        } finally {
            this._samplingInFlight = false;
        }
    }

    _render({usedKb, totalKb, usedPct}) {
        const nextText = formatRamUsage(usedKb, totalKb, usedPct);
        if (this._label.text !== nextText)
            this._label.text = nextText;

        const nextState = getRamState(usedPct);
        if (nextState !== this._currentState) {
            if (this._currentState)
                this._box.remove_style_class_name(RAM_STATE_CLASSES[this._currentState]);
            this._box.add_style_class_name(RAM_STATE_CLASSES[nextState]);
            this._currentState = nextState;
        }
    }

    _onDestroy() {
        if (this._sampleTimerId) {
            GLib.Source.remove(this._sampleTimerId);
            this._sampleTimerId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }
});
