import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {RamUsageIndicator} from './ramMonitor.js';
import {NetSpeedIndicator} from './speedMonitor.js';
import {readSysfsInt} from './sysfs.js';
import {TopAppsBar} from './topAppsBar.js';
import {TouchpadGesturesManager} from './touchpadGestures.js';

const GSD_BUS_NAME = 'org.gnome.SettingsDaemon.Power';
const GSD_OBJECT_PATH = '/org/gnome/SettingsDaemon/Power';
const GSD_KBD_IFACE = 'org.gnome.SettingsDaemon.Power.Keyboard';

const UPOWER_BUS_NAME = 'org.freedesktop.UPower';
const UPOWER_OBJECT_PATH = '/org/freedesktop/UPower/KbdBacklight';
const UPOWER_KBD_IFACE = 'org.freedesktop.UPower.KbdBacklight';

const LOGIND_BUS_NAME = 'org.freedesktop.login1';
const LOGIND_MANAGER_PATH = '/org/freedesktop/login1';
const LOGIND_MANAGER_IFACE = 'org.freedesktop.login1.Manager';
const LOGIND_SESSION_AUTO_PATH = '/org/freedesktop/login1/session/auto';
const LOGIND_SESSION_IFACE = 'org.freedesktop.login1.Session';
const LOGIND_USER_IFACE = 'org.freedesktop.login1.User';

const FNLOCK_LED_NAME = 'platform::fnlock';
const FNLOCK_LED_BRIGHTNESS_PATH = '/sys/class/leds/platform::fnlock/brightness';
const FNLOCK_ATTR_PATH = '/sys/bus/platform/devices/VPC2004:00/fn_lock';
const FNLOCK_OPEN_POLL_INTERVAL_MS = 500;

const LOCATION_SCHEMA = 'org.gnome.system.location';
const LOCATION_ENABLED_KEY = 'enabled';

const GSD_KBD_XML = `
<node>
  <interface name="org.gnome.SettingsDaemon.Power.Keyboard">
    <property name="Brightness" type="i" access="readwrite"/>
    <property name="Steps" type="i" access="read"/>
    <signal name="BrightnessChanged">
      <arg name="brightness" type="i"/>
      <arg name="source" type="s"/>
    </signal>
  </interface>
</node>`;

const GsdKeyboardProxy = Gio.DBusProxy.makeProxyWrapper(GSD_KBD_XML);

const MAX_QUICKSETTINGS_WAIT_ATTEMPTS = 50;
const QUICKSETTINGS_WAIT_INTERVAL_MS = 100;

/**
 * Return display label, subtitle, and symbolic icon name for a backlight stage.
 *
 * @param {number} stage Current hardware stage (0..maxStage).
 * @param {number} maxStage Maximum hardware stage supported by the device.
 * @returns {{menuTitle: string, subtitle: string, iconName: string}}
 */
function getStageMeta(stage, maxStage) {
    if (stage <= 0) {
        return {
            menuTitle: 'Stage 0 — Off',
            subtitle: 'Stage 0 · Off',
            iconName: 'keyboard-brightness-off-symbolic',
        };
    }

    if (maxStage === 2 && stage === 1) {
        return {
            menuTitle: 'Stage 1 — Low',
            subtitle: 'Stage 1 · Low',
            iconName: 'keyboard-brightness-medium-symbolic',
        };
    }

    if (stage >= maxStage) {
        return {
            menuTitle: `Stage ${stage} — High`,
            subtitle: `Stage ${stage} · High`,
            iconName: 'keyboard-brightness-high-symbolic',
        };
    }

    return {
        menuTitle: `Stage ${stage}`,
        subtitle: `Stage ${stage}`,
        iconName: 'keyboard-brightness-medium-symbolic',
    };
}

const KeyboardLightToggle = GObject.registerClass(
class KeyboardLightToggle extends QuickMenuToggle {
    _init() {
        super._init({
            title: 'Keyboard',
            iconName: 'keyboard-brightness-off-symbolic',
            menuButtonAccessibleName: 'Select keyboard backlight stage',
            visible: false,
        });

        this._maxStage = 2;
        this._stage = 0;
        this._hasUpowerStage = false;
        this._stageItems = new Map();
        this._cancellable = new Gio.Cancellable();
        this._upowerSignalId = 0;
        this._gsdProxy = null;

        this._stageSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._stageSection);
        this._rebuildStageMenu();

        this.connect('clicked', () => {
            const nextStage = (this._stage + 1) % (this._maxStage + 1);
            this._applyStage(nextStage);
        });

        this.connect('destroy', () => this._onDestroy());

        this._initBackends();
    }

    _rebuildStageMenu() {
        this._stageSection.removeAll();
        this._stageItems.clear();

        for (let stage = 0; stage <= this._maxStage; stage++) {
            const {menuTitle, iconName} = getStageMeta(stage, this._maxStage);
            const item = new PopupMenu.PopupImageMenuItem(menuTitle, iconName);
            item.connect('activate', () => this._applyStage(stage));
            this._stageSection.addMenuItem(item);
            this._stageItems.set(stage, item);
        }

        this._syncUI();
    }

    _initBackends() {
        this._upowerSignalId = Gio.DBus.system.signal_subscribe(
            UPOWER_BUS_NAME,
            UPOWER_KBD_IFACE,
            'BrightnessChanged',
            UPOWER_OBJECT_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [value] = params.deepUnpack();
                this._updateFromStage(value, true);
            }
        );

        this._queryUpowerMaxBrightness();

        this._gsdProxy = new GsdKeyboardProxy(
            Gio.DBus.session,
            GSD_BUS_NAME,
            GSD_OBJECT_PATH,
            (proxy, error) => {
                if (this._cancellable.is_cancelled())
                    return;

                if (error) {
                    console.debug(`KeyboardLightToggle: gsd-power init warning: ${error.message}`);
                    return;
                }

                proxy.connectObject(
                    'g-properties-changed',
                    (_p, properties) => {
                        if (properties.lookup_value('Brightness', null) ||
                            properties.lookup_value('Steps', null))
                            this._syncFromGsdProxy();
                    },
                    'notify::g-name-owner',
                    () => {
                        if (!this._hasUpowerStage)
                            this._syncFromGsdProxy();
                    },
                    this
                );

                if (!this._hasUpowerStage)
                    this._syncFromGsdProxy();
            },
            this._cancellable
        );
    }

    _queryUpowerMaxBrightness() {
        Gio.DBus.system.call(
            UPOWER_BUS_NAME,
            UPOWER_OBJECT_PATH,
            UPOWER_KBD_IFACE,
            'GetMaxBrightness',
            null,
            new GLib.VariantType('(i)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._cancellable.is_cancelled())
                    return;

                try {
                    const reply = conn.call_finish(res);
                    const [maxVal] = reply.deepUnpack();
                    if (Number.isInteger(maxVal) && maxVal >= 1) {
                        if (maxVal !== this._maxStage) {
                            this._maxStage = maxVal;
                            this._rebuildStageMenu();
                        }
                        this.visible = true;
                        this._queryUpowerBrightness();
                    }
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`KeyboardLightToggle: GetMaxBrightness failed: ${e.message}`);
                }
            }
        );
    }

    _queryUpowerBrightness() {
        Gio.DBus.system.call(
            UPOWER_BUS_NAME,
            UPOWER_OBJECT_PATH,
            UPOWER_KBD_IFACE,
            'GetBrightness',
            null,
            new GLib.VariantType('(i)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._cancellable.is_cancelled())
                    return;

                try {
                    const reply = conn.call_finish(res);
                    const [val] = reply.deepUnpack();
                    this._updateFromStage(val, true);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`KeyboardLightToggle: GetBrightness failed: ${e.message}`);
                }
            }
        );
    }

    _syncFromGsdProxy() {
        if (!this._gsdProxy || !this._gsdProxy.g_name_owner)
            return;

        const steps = this._gsdProxy.Steps;
        if (Number.isInteger(steps) && steps >= 2) {
            const maxStage = steps - 1;
            if (maxStage !== this._maxStage) {
                this._maxStage = maxStage;
                this._rebuildStageMenu();
            }
        }

        const brightness = this._gsdProxy.Brightness;
        if (Number.isInteger(brightness) && brightness >= 0) {
            this.visible = true;
            const stage = Math.round((brightness * this._maxStage) / 100);
            this._updateFromStage(stage, false);
        }
    }

    _updateFromStage(stage, fromUpower) {
        if (!Number.isInteger(stage) || stage < 0)
            return;

        const clamped = Math.max(0, Math.min(this._maxStage, stage));
        if (fromUpower)
            this._hasUpowerStage = true;

        this.visible = true;
        this._stage = clamped;
        this._syncUI();
    }

    _applyStage(targetStage) {
        const clamped = Math.max(0, Math.min(this._maxStage, targetStage));
        this._stage = clamped;
        this._syncUI();

        const pct = clamped === 0
            ? 0
            : Math.round((clamped * 100) / this._maxStage);

        if (this._gsdProxy?.g_name_owner && this._gsdProxy.Brightness !== pct) {
            Gio.DBus.session.call(
                GSD_BUS_NAME,
                GSD_OBJECT_PATH,
                'org.freedesktop.DBus.Properties',
                'Set',
                new GLib.Variant('(ssv)', [
                    GSD_KBD_IFACE,
                    'Brightness',
                    GLib.Variant.new_int32(pct),
                ]),
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable,
                (conn, res) => {
                    if (this._cancellable.is_cancelled())
                        return;

                    try {
                        conn.call_finish(res);
                    } catch (e) {
                        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            this._setUpowerBrightness(clamped);
                    }
                }
            );
            return;
        }

        this._setUpowerBrightness(clamped);
    }

    _setUpowerBrightness(stage) {
        Gio.DBus.system.call(
            UPOWER_BUS_NAME,
            UPOWER_OBJECT_PATH,
            UPOWER_KBD_IFACE,
            'SetBrightness',
            new GLib.Variant('(i)', [stage]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._cancellable.is_cancelled())
                    return;

                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`KeyboardLightToggle: SetBrightness failed: ${e.message}`);
                }
            }
        );
    }

    _syncUI() {
        const {subtitle, iconName} = getStageMeta(this._stage, this._maxStage);

        this.checked = this._stage > 0;
        this.iconName = iconName;
        this.subtitle = subtitle;
        this.menu.setHeader(iconName, 'Keyboard Light', subtitle);

        for (const [stage, item] of this._stageItems) {
            item.setOrnament(stage === this._stage
                ? PopupMenu.Ornament.CHECK
                : PopupMenu.Ornament.NONE);
        }
    }

    _onDestroy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._upowerSignalId) {
            Gio.DBus.system.signal_unsubscribe(this._upowerSignalId);
            this._upowerSignalId = 0;
        }

        if (this._gsdProxy) {
            this._gsdProxy.disconnectObject(this);
            this._gsdProxy = null;
        }

        if (this.menu) {
            this.menu.close(0);
            this.menu.destroy();
            this.menu = null;
        }
    }
});

const FnLockToggle = GObject.registerClass(
class FnLockToggle extends QuickToggle {
    _init() {
        super._init({
            title: 'Fn Lock',
            iconName: 'changes-allow-symbolic',
            visible: false,
        });

        this._locked = false;
        this._cancellable = new Gio.Cancellable();
        this._fileMonitor = null;
        this._fileMonitorId = 0;
        this._openPollId = 0;

        this.connect('clicked', () => this._applyLocked(!this._locked));
        this.connect('destroy', () => this._onDestroy());

        this._initMonitor();
        this.syncFromHardware();
    }

    _initMonitor() {
        const ledFile = Gio.File.new_for_path(FNLOCK_LED_BRIGHTNESS_PATH);
        if (!ledFile.query_exists(null))
            return;

        try {
            this._fileMonitor = ledFile.monitor_file(Gio.FileMonitorFlags.NONE, this._cancellable);
            this._fileMonitorId = this._fileMonitor.connect('changed', (_m, _f, _other, eventType) => {
                if (eventType === Gio.FileMonitorEvent.CHANGED ||
                    eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT)
                    this.syncFromHardware();
            });
        } catch (e) {
            console.debug(`FnLockToggle: monitor_file warning: ${e.message}`);
        }
    }

    syncFromHardware() {
        const ledVal = readSysfsInt(FNLOCK_LED_BRIGHTNESS_PATH);
        const val = ledVal !== null ? ledVal : readSysfsInt(FNLOCK_ATTR_PATH);

        if (val === null) {
            this.visible = false;
            return;
        }

        this.visible = true;
        this._locked = val > 0;
        this._syncUI();
    }

    setMenuOpen(isOpen) {
        if (this._openPollId) {
            GLib.Source.remove(this._openPollId);
            this._openPollId = 0;
        }

        if (!isOpen || !this.visible)
            return;

        this.syncFromHardware();
        this._openPollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            FNLOCK_OPEN_POLL_INTERVAL_MS,
            () => {
                this.syncFromHardware();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _applyLocked(targetLocked) {
        this._locked = targetLocked;
        this._syncUI();

        const value = targetLocked ? 1 : 0;
        this._callSetBrightness(LOGIND_SESSION_AUTO_PATH, value, err => {
            if (!err) {
                this.syncFromHardware();
                return;
            }

            this._resolveGraphicalSessionPath(sessionPath => {
                if (!sessionPath) {
                    console.error(`FnLockToggle: SetBrightness failed: ${err.message}`);
                    this.syncFromHardware();
                    return;
                }

                this._callSetBrightness(sessionPath, value, fallbackErr => {
                    if (fallbackErr)
                        console.error(`FnLockToggle: SetBrightness fallback failed: ${fallbackErr.message}`);
                    this.syncFromHardware();
                });
            });
        });
    }

    _callSetBrightness(sessionPath, value, callback) {
        if (!this._cancellable || this._cancellable.is_cancelled())
            return;

        Gio.DBus.system.call(
            LOGIND_BUS_NAME,
            sessionPath,
            LOGIND_SESSION_IFACE,
            'SetBrightness',
            new GLib.Variant('(ssu)', ['leds', FNLOCK_LED_NAME, value]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (!this._cancellable || this._cancellable.is_cancelled())
                    return;

                try {
                    conn.call_finish(res);
                    callback(null);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        callback(e);
                }
            }
        );
    }

    _resolveGraphicalSessionPath(callback) {
        if (!this._cancellable || this._cancellable.is_cancelled())
            return;

        const uid = new Gio.Credentials().get_unix_user();
        Gio.DBus.system.call(
            LOGIND_BUS_NAME,
            LOGIND_MANAGER_PATH,
            LOGIND_MANAGER_IFACE,
            'GetUser',
            new GLib.Variant('(u)', [uid]),
            new GLib.VariantType('(o)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (!this._cancellable || this._cancellable.is_cancelled())
                    return;

                try {
                    const [userPath] = conn.call_finish(res).deepUnpack();
                    Gio.DBus.system.call(
                        LOGIND_BUS_NAME,
                        userPath,
                        'org.freedesktop.DBus.Properties',
                        'Get',
                        new GLib.Variant('(ss)', [LOGIND_USER_IFACE, 'Display']),
                        new GLib.VariantType('(v)'),
                        Gio.DBusCallFlags.NONE,
                        -1,
                        this._cancellable,
                        (c2, r2) => {
                            if (!this._cancellable || this._cancellable.is_cancelled())
                                return;

                            try {
                                const [displayVar] = c2.call_finish(r2).deepUnpack();
                                const [, sessionPath] = displayVar.deepUnpack();
                                callback(sessionPath && sessionPath !== '/' ? sessionPath : null);
                            } catch {
                                callback(null);
                            }
                        }
                    );
                } catch {
                    callback(null);
                }
            }
        );
    }

    _syncUI() {
        this.checked = this._locked;
        this.subtitle = this._locked ? 'Locked' : 'Unlocked';
        this.iconName = this._locked
            ? 'changes-prevent-symbolic'
            : 'changes-allow-symbolic';
    }

    _onDestroy() {
        if (this._openPollId) {
            GLib.Source.remove(this._openPollId);
            this._openPollId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._fileMonitor) {
            if (this._fileMonitorId) {
                this._fileMonitor.disconnect(this._fileMonitorId);
                this._fileMonitorId = 0;
            }
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
    }
});

const LocationToggle = GObject.registerClass(
class LocationToggle extends QuickToggle {
    _init() {
        super._init({
            title: 'Location',
            iconName: 'location-services-disabled-symbolic',
            visible: false,
        });

        this._settings = null;

        const schema = Gio.SettingsSchemaSource.get_default().lookup(LOCATION_SCHEMA, true);
        if (!schema)
            return;

        this.visible = true;
        this._settings = Gio.Settings.new_full(schema, null, null);
        this._settings.connectObject(
            `changed::${LOCATION_ENABLED_KEY}`,
            () => this._sync(),
            this
        );

        this.connect('clicked', () => {
            if (!this._settings)
                return;

            const enabled = this._settings.get_boolean(LOCATION_ENABLED_KEY);
            this._settings.set_boolean(LOCATION_ENABLED_KEY, !enabled);
        });

        this.connect('destroy', () => this._onDestroy());
        this._sync();
    }

    _sync() {
        if (!this._settings)
            return;

        const enabled = this._settings.get_boolean(LOCATION_ENABLED_KEY);
        this.checked = enabled;
        this.subtitle = enabled ? 'On' : 'Off';
        this.iconName = enabled
            ? 'location-services-active-symbolic'
            : 'location-services-disabled-symbolic';
    }

    _onDestroy() {
        if (this._settings) {
            this._settings.disconnectObject(this);
            this._settings.run_dispose();
            this._settings = null;
        }
    }
});

const KeyboardControlsIndicator = GObject.registerClass(
class KeyboardControlsIndicator extends SystemIndicator {
    _init() {
        super._init();

        this._keyboardToggle = new KeyboardLightToggle();
        this._fnLockToggle = new FnLockToggle();
        this._locationToggle = new LocationToggle();

        this.quickSettingsItems.push(
            this._keyboardToggle,
            this._fnLockToggle,
            this._locationToggle
        );
    }

    get fnLockToggle() {
        return this._fnLockToggle;
    }
});

export default class KeyboardLightStagesExtension extends Extension {
    enable() {
        this._waitSourceId = 0;
        this._waitAttempts = 0;
        this._indicator = null;
        this._ramIndicator = null;
        this._netSpeedIndicator = null;
        this._topAppsBar = null;
        this._touchpadGestures = null;
        this._builtinItem = null;
        this._builtinVisibleId = 0;
        this._hidingBuiltin = false;
        this._menu = null;
        this._menuOpenChangedId = 0;

        this._tryAttach();
    }

    _tryAttach() {
        const quickSettings = Main.panel.statusArea.quickSettings;
        if (!quickSettings?._backgroundApps) {
            if (this._waitAttempts < MAX_QUICKSETTINGS_WAIT_ATTEMPTS) {
                this._waitAttempts += 1;
                this._waitSourceId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT,
                    QUICKSETTINGS_WAIT_INTERVAL_MS,
                    () => {
                        this._waitSourceId = 0;
                        this._tryAttach();
                        return GLib.SOURCE_REMOVE;
                    }
                );
            }
            return;
        }

        this._indicator = new KeyboardControlsIndicator();
        quickSettings.addExternalIndicator(this._indicator);

        this._netSpeedIndicator = new NetSpeedIndicator(this.dir);
        quickSettings.addExternalIndicator(this._netSpeedIndicator);

        this._ramIndicator = new RamUsageIndicator(this.dir);
        quickSettings.addExternalIndicator(this._ramIndicator);

        const indicatorsBox = quickSettings._indicators;
        if (indicatorsBox && quickSettings._network &&
            this._netSpeedIndicator.get_parent() === indicatorsBox &&
            quickSettings._network.get_parent() === indicatorsBox) {
            indicatorsBox.set_child_below_sibling(this._netSpeedIndicator, quickSettings._network);
            if (this._ramIndicator.get_parent() === indicatorsBox)
                indicatorsBox.set_child_below_sibling(this._ramIndicator, this._netSpeedIndicator);
        }

        const builtinItem = quickSettings._backlight?.quickSettingsItems?.[0] ?? null;
        const anchorItem = builtinItem ??
            quickSettings._rfkill?.quickSettingsItems?.[0] ??
            quickSettings._autoRotate?.quickSettingsItems?.[0] ??
            null;

        const grid = quickSettings.menu?._grid;
        if (grid && anchorItem && anchorItem.get_parent() === grid) {
            for (const item of this._indicator.quickSettingsItems) {
                if (item.get_parent() === grid)
                    grid.set_child_below_sibling(item, anchorItem);
            }
        }

        if (builtinItem) {
            this._builtinItem = builtinItem;
            this._hideBuiltinItem();
            this._builtinVisibleId = builtinItem.connect('notify::visible', () => {
                this._hideBuiltinItem();
            });
        }

        if (quickSettings.menu) {
            this._menu = quickSettings.menu;
            this._menuOpenChangedId = this._menu.connect('open-state-changed', (_m, isOpen) => {
                this._indicator?.fnLockToggle?.setMenuOpen(isOpen);
            });
        }

        this._topAppsBar = new TopAppsBar();
        const leftChildren = Main.panel._leftBox?.get_children?.() ?? [];
        const activitiesIdx = leftChildren.indexOf(Main.panel.statusArea.activities?.container);
        const topBarPos = activitiesIdx !== -1 ? activitiesIdx + 1 : 1;
        Main.panel.addToStatusArea('top-pinned-apps', this._topAppsBar, topBarPos, 'left');

        this._touchpadGestures = new TouchpadGesturesManager();
        this._touchpadGestures.setSwipeCallbacks({
            onProgress: (entries, progress) => this._topAppsBar?.syncSwipeProgress(entries, progress),
            onEnd: (entries, targetIdx, duration) => this._topAppsBar?.animateSwipeEnd(entries, targetIdx, duration),
        });
        this._touchpadGestures.enable();
    }

    _hideBuiltinItem() {
        if (!this._builtinItem || this._hidingBuiltin)
            return;

        if (this._builtinItem.visible) {
            this._hidingBuiltin = true;
            try {
                this._builtinItem.visible = false;
            } finally {
                this._hidingBuiltin = false;
            }
        }
    }

    disable() {
        if (this._waitSourceId) {
            GLib.Source.remove(this._waitSourceId);
            this._waitSourceId = 0;
        }

        if (this._menu) {
            if (this._menuOpenChangedId) {
                this._menu.disconnect(this._menuOpenChangedId);
                this._menuOpenChangedId = 0;
            }
            this._menu = null;
        }

        if (this._builtinItem) {
            if (this._builtinVisibleId) {
                this._builtinItem.disconnect(this._builtinVisibleId);
                this._builtinVisibleId = 0;
            }
            try {
                this._builtinItem._sync?.();
            } catch {
                // ignore if built-in toggle was already torn down
            }
            this._builtinItem = null;
        }

        if (this._touchpadGestures) {
            this._touchpadGestures.disable();
            this._touchpadGestures = null;
        }

        if (this._topAppsBar) {
            this._topAppsBar.destroy();
            this._topAppsBar = null;
        }

        if (this._ramIndicator) {
            this._ramIndicator.destroy();
            this._ramIndicator = null;
        }

        if (this._netSpeedIndicator) {
            this._netSpeedIndicator.destroy();
            this._netSpeedIndicator = null;
        }

        if (this._indicator) {
            for (const item of this._indicator.quickSettingsItems)
                item.destroy();
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
