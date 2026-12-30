import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import NM from 'gi://NM';
import St from 'gi://St';

import {SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {readSysfsIntAsync} from './sysfs.js';

const NET_SAMPLE_INTERVAL_SEC = 1;
const IGNORED_NM_TYPES = new Set(['loopback', 'bridge', 'tun', 'dummy']);

/**
 * Format a byte-per-second rate into separate fixed-column number and unit strings.
 *
 * @param {number} bytesPerSec Non-negative throughput in bytes/second.
 * @returns {{num: string, unit: string}}
 */
export function formatNetSpeed(bytesPerSec) {
    const bps = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;

    if (bps < 1023.5)
        return {num: `${Math.round(bps)}`, unit: 'B/s'};

    const kb = bps / 1024;
    if (kb < 1023.5) {
        return {
            num: kb < 100 ? kb.toFixed(1) : Math.round(kb).toString(),
            unit: 'KB/s',
        };
    }

    const mb = kb / 1024;
    if (mb < 1023.5) {
        let num;
        if (mb < 10)
            num = mb.toFixed(2);
        else if (mb < 100)
            num = mb.toFixed(1);
        else
            num = Math.round(mb).toString();
        return {num, unit: 'MB/s'};
    }

    const gb = mb / 1024;
    return {
        num: gb < 10 ? gb.toFixed(2) : gb.toFixed(1),
        unit: 'GB/s',
    };
}

/**
 * Create a symbolic icon actor from extension icons/ or fallback theme icon.
 *
 * @param {Gio.File | null} extensionDir Extension base directory.
 * @param {string} filename Bundled SVG filename inside icons/.
 * @param {string} fallbackName Fallback theme symbolic icon name.
 * @returns {St.Icon}
 */
function createSpeedIcon(extensionDir, filename, fallbackName) {
    const iconFile = extensionDir?.get_child('icons')?.get_child(filename) ?? null;
    if (iconFile?.query_exists(null)) {
        return new St.Icon({
            style_class: 'net-speed-icon',
            gicon: new Gio.FileIcon({file: iconFile}),
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    return new St.Icon({
        style_class: 'net-speed-icon',
        icon_name: fallbackName,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

/**
 * Build one compact speed row with fixed-position icon, right-aligned number, and fixed unit slot.
 *
 * @param {Gio.File | null} extensionDir Extension base directory.
 * @param {string} iconFile Bundled SVG filename.
 * @param {string} fallbackIcon Fallback theme icon name.
 * @returns {{row: St.BoxLayout, numLabel: St.Label, unitLabel: St.Label}}
 */
function createSpeedRow(extensionDir, iconFile, fallbackIcon) {
    const numLabel = new St.Label({
        style_class: 'net-speed-value',
        text: '0',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const unitLabel = new St.Label({
        style_class: 'net-speed-unit',
        text: 'B/s',
        y_align: Clutter.ActorAlign.CENTER,
    });

    const row = new St.BoxLayout({
        style_class: 'net-speed-row',
        y_align: Clutter.ActorAlign.CENTER,
    });
    row.add_child(createSpeedIcon(extensionDir, iconFile, fallbackIcon));
    row.add_child(new St.Bin({
        style_class: 'net-speed-num-slot',
        x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.CENTER,
        child: numLabel,
    }));
    row.add_child(new St.Bin({
        style_class: 'net-speed-unit-slot',
        x_align: Clutter.ActorAlign.START,
        y_align: Clutter.ActorAlign.CENTER,
        child: unitLabel,
    }));

    return {row, numLabel, unitLabel};
}

export const NetSpeedIndicator = GObject.registerClass(
class NetSpeedIndicator extends SystemIndicator {
    _init(extensionDir = null) {
        super._init();

        this.add_style_class_name('net-speed-indicator');
        this.visible = false;

        this._cancellable = new Gio.Cancellable();
        this._client = null;
        this._clientSignalIds = [];
        this._primaryConn = null;
        this._primarySignalIds = [];
        this._activeIface = null;

        this._prevRx = null;
        this._prevTx = null;
        this._prevTimeUs = 0;

        this._sampleTimerId = 0;
        this._samplingInFlight = false;

        const box = new St.BoxLayout({
            style_class: 'net-speed-box',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(box);

        const down = createSpeedRow(extensionDir, 'net-down-symbolic.svg', 'go-down-symbolic');
        const up = createSpeedRow(extensionDir, 'net-up-symbolic.svg', 'go-up-symbolic');

        this._downNumLabel = down.numLabel;
        this._downUnitLabel = down.unitLabel;
        this._upNumLabel = up.numLabel;
        this._upUnitLabel = up.unitLabel;

        box.add_child(down.row);
        box.add_child(up.row);

        this.connect('destroy', () => this._onDestroy());

        NM.Client.new_async(this._cancellable, (_obj, res) => {
            if (!this._cancellable || this._cancellable.is_cancelled())
                return;

            try {
                this._client = NM.Client.new_finish(res);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.debug(`NetSpeedIndicator: NM.Client init failed: ${e.message}`);
                return;
            }

            this._clientSignalIds = [
                'notify::nm-running',
                'notify::state',
                'notify::primary-connection',
                'notify::active-connections',
            ].map(sig => this._client.connect(sig, () => this._syncConnection()));
            this._syncConnection();
        });
    }

    _pickDeviceIface(devices) {
        for (const dev of devices ?? []) {
            const iface = dev.get_ip_iface() || dev.get_iface();
            if (!iface || iface === 'lo')
                continue;
            if (GLib.file_test(`/sys/class/net/${iface}/statistics/rx_bytes`, GLib.FileTest.EXISTS))
                return iface;
        }
        return null;
    }

    _resolveConnectedInterface() {
        if (!this._client || !this._client.nm_running)
            return null;

        if (this._client.get_state() < NM.State.CONNECTED_LOCAL)
            return null;

        const primary = this._client.get_primary_connection();
        if (primary && primary.get_state() === NM.ActiveConnectionState.ACTIVATED) {
            const primaryIface = this._pickDeviceIface(primary.get_devices());
            if (primaryIface)
                return primaryIface;
        }

        for (const ac of this._client.get_active_connections() ?? []) {
            if (ac.get_state() !== NM.ActiveConnectionState.ACTIVATED)
                continue;
            if (IGNORED_NM_TYPES.has(ac.get_connection_type()))
                continue;
            const iface = this._pickDeviceIface(ac.get_devices());
            if (iface)
                return iface;
        }

        return null;
    }

    _syncConnection() {
        const nextPrimary = this._client?.get_primary_connection() ?? null;
        if (nextPrimary !== this._primaryConn) {
            this._disconnectPrimaryConn();
            this._primaryConn = nextPrimary;
            if (this._primaryConn) {
                this._primarySignalIds = [
                    'notify::state',
                    'notify::devices',
                ].map(sig => this._primaryConn.connect(sig, () => this._syncConnection()));
            }
        }

        const iface = this._resolveConnectedInterface();
        if (!iface) {
            this._stopSampling();
            this._activeIface = null;
            this._prevRx = null;
            this._prevTx = null;
            this.visible = false;
            return;
        }

        if (iface !== this._activeIface) {
            this._activeIface = iface;
            this._prevRx = null;
            this._prevTx = null;
            this._prevTimeUs = 0;
            this._renderRates(0, 0);
            this._sample();
        }

        this._startSampling();
        this.visible = true;
    }

    _startSampling() {
        if (this._sampleTimerId)
            return;

        this._sampleTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT_IDLE,
            NET_SAMPLE_INTERVAL_SEC,
            () => {
                this._sample();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopSampling() {
        if (this._sampleTimerId) {
            GLib.Source.remove(this._sampleTimerId);
            this._sampleTimerId = 0;
        }
    }

    async _sample() {
        const iface = this._activeIface;
        if (!iface || this._samplingInFlight || !this._cancellable || this._cancellable.is_cancelled())
            return;

        this._samplingInFlight = true;
        try {
            const base = `/sys/class/net/${iface}/statistics`;
            const [rx, tx] = await Promise.all([
                readSysfsIntAsync(`${base}/rx_bytes`, this._cancellable),
                readSysfsIntAsync(`${base}/tx_bytes`, this._cancellable),
            ]);

            if (!this._cancellable || this._cancellable.is_cancelled() || iface !== this._activeIface)
                return;

            const nowUs = GLib.get_monotonic_time();
            if (rx === null || tx === null) {
                this._syncConnection();
                return;
            }

            if (this._prevRx === null || this._prevTx === null ||
                rx < this._prevRx || tx < this._prevTx || nowUs <= this._prevTimeUs) {
                this._prevRx = rx;
                this._prevTx = tx;
                this._prevTimeUs = nowUs;
                return;
            }

            const dtSec = (nowUs - this._prevTimeUs) / 1000000;
            const rxBps = (rx - this._prevRx) / dtSec;
            const txBps = (tx - this._prevTx) / dtSec;

            this._prevRx = rx;
            this._prevTx = tx;
            this._prevTimeUs = nowUs;

            this._renderRates(rxBps, txBps);
        } finally {
            this._samplingInFlight = false;
        }
    }

    _renderRates(rxBps, txBps) {
        const down = formatNetSpeed(rxBps);
        const up = formatNetSpeed(txBps);

        if (this._downNumLabel.text !== down.num)
            this._downNumLabel.text = down.num;
        if (this._downUnitLabel.text !== down.unit)
            this._downUnitLabel.text = down.unit;

        if (this._upNumLabel.text !== up.num)
            this._upNumLabel.text = up.num;
        if (this._upUnitLabel.text !== up.unit)
            this._upUnitLabel.text = up.unit;
    }

    _disconnectPrimaryConn() {
        if (this._primaryConn) {
            for (const id of this._primarySignalIds)
                this._primaryConn.disconnect(id);
            this._primarySignalIds = [];
            this._primaryConn = null;
        }
    }

    _onDestroy() {
        this._stopSampling();

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        this._disconnectPrimaryConn();

        if (this._client) {
            for (const id of this._clientSignalIds)
                this._client.disconnect(id);
            this._clientSignalIds = [];
            this._client = null;
        }
    }
});
