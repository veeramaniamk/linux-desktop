import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ShellMountOperation from 'resource:///org/gnome/shell/ui/shellMountOperation.js';

const DISK_ICON_SIZE = 17;
const HOVER_SCALE = 1.18;
const HOVER_TRANSLATE_Y = -1.5;
const HOVER_IN_MS = 150;
const HOVER_OUT_MS = 160;

/**
 * Collects user-visible mountable volumes (including unmounted disks/partitions)
 * and standalone non-shadowed mounts from Gio.VolumeMonitor.
 *
 * @param {Gio.VolumeMonitor} volumeMonitor
 * @returns {Array<{
 *   kind: 'volume' | 'mount',
 *   key: string,
 *   volume: ?Gio.Volume,
 *   mount: ?Gio.Mount,
 *   mounted: boolean,
 *   name: string,
 *   gicon: ?Gio.Icon,
 *   canMount: boolean,
 *   canUnmount: boolean,
 *   canEject: boolean,
 * }>}
 */
export function collectMountableLocations(volumeMonitor) {
    if (!volumeMonitor)
        return [];

    const volumes = volumeMonitor.get_volumes?.() ?? [];
    const mounts = volumeMonitor.get_mounts?.() ?? [];
    const seenMounts = new Set();
    const items = [];

    for (let i = 0; i < volumes.length; i++) {
        const volume = volumes[i];
        if (!volume)
            continue;

        const mount = volume.get_mount?.() ?? null;
        if (mount) {
            seenMounts.add(mount);
            if (mount.is_shadowed?.())
                continue;
            if (!mount.can_unmount?.() && !mount.can_eject?.())
                continue;
        } else {
            if (!volume.can_mount?.() && !volume.can_eject?.())
                continue;
        }

        const source = mount ?? volume;
        const name = source.get_name?.() ?? 'Disk';
        const key = volume.get_uuid?.() ||
            volume.get_identifier?.('unix-device') ||
            `vol:${name}:${i}`;

        items.push({
            kind: 'volume',
            key,
            volume,
            mount,
            mounted: Boolean(mount),
            name,
            gicon: source.get_icon?.() ?? null,
            canMount: Boolean(!mount && volume.can_mount?.()),
            canUnmount: Boolean(mount && mount.can_unmount?.()),
            canEject: Boolean(mount ? (mount.can_eject?.() || volume.can_eject?.()) : volume.can_eject?.()),
        });
    }

    for (let i = 0; i < mounts.length; i++) {
        const mount = mounts[i];
        if (!mount || seenMounts.has(mount))
            continue;
        if (mount.is_shadowed?.())
            continue;
        if (!mount.can_unmount?.() && !mount.can_eject?.())
            continue;

        const name = mount.get_name?.() ?? 'Drive';
        const key = mount.get_uuid?.() ||
            mount.get_root?.()?.get_uri?.() ||
            `mnt:${name}:${i}`;

        items.push({
            kind: 'mount',
            key,
            volume: null,
            mount,
            mounted: true,
            name,
            gicon: mount.get_icon?.() ?? null,
            canMount: false,
            canUnmount: Boolean(mount.can_unmount?.()),
            canEject: Boolean(mount.can_eject?.()),
        });
    }

    return items;
}

function getMountUri(mount) {
    return mount?.get_default_location?.()?.get_uri?.() ??
        mount?.get_root?.()?.get_uri?.() ??
        null;
}

function openUriInFileManager(uri, timestamp) {
    if (!uri)
        return;

    try {
        const context = global.create_app_launch_context?.(timestamp || global.get_current_time(), -1) ?? null;
        Gio.AppInfo.launch_default_for_uri(uri, context);
    } catch (e) {
        Main.notifyError?.('Failed to open drive', e.message);
    }
}

function isHandledMountError(error) {
    if (!error?.matches)
        return false;
    return error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED_HANDLED);
}

/**
 * Compact panel button representing a mountable/unmounted or mounted disk.
 * Left-click mounts (if unmounted) and opens it in Files; right-click offers Mount/Open/Unmount/Eject.
 */
export const DiskBarButton = GObject.registerClass(
class DiskBarButton extends St.Widget {
    _init(item, {onHoverChanged, onActivateAttempt}) {
        super._init({
            layout_manager: new Clutter.BinLayout(),
            style_class: item.mounted
                ? 'top-app-button top-disk-button top-disk-mounted'
                : 'top-app-button top-disk-button top-disk-unmounted',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_expand: true,
            accessible_name: item.name,
            accessible_role: Atk.Role.PUSH_BUTTON,
        });

        this._item = item;
        this._onHoverChanged = onHoverChanged;
        this._onActivateAttempt = onActivateAttempt;
        this._cancellable = new Gio.Cancellable();
        this._menu = null;
        this._menuOpenId = 0;
        this._busy = false;

        const iconParams = {
            style_class: 'top-disk-icon',
            icon_size: DISK_ICON_SIZE,
            fallback_icon_name: 'drive-harddisk-symbolic',
        };
        if (item.gicon)
            iconParams.gicon = item.gicon;
        else
            iconParams.icon_name = 'drive-harddisk-symbolic';

        this._icon = new St.Icon(iconParams);
        this._iconHolder = new St.Bin({
            child: this._icon,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'top-app-icon-holder',
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this.add_child(this._iconHolder);

        this._mountDot = new St.Widget({
            style_class: 'top-disk-mounted-dot',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            opacity: item.mounted ? 235 : 0,
        });
        this.add_child(this._mountDot);

        const primaryClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_PRIMARY,
        });
        primaryClick.connect('recognize', () => this._activateDisk(Clutter.get_current_event_time()));
        this.add_action(primaryClick);

        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        rightClick.connect('recognize', () => this.popupMenu());
        this.add_action(rightClick);

        this._hoverId = this.connect('notify::hover', () => this._onHoverNotify());
        this._keyId = this.connect('key-release-event', (_actor, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_space) {
                this._activateDisk(event.get_time());
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Menu) {
                this.popupMenu();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.connect('destroy', () => this._onDestroy());
    }

    get item() {
        return this._item;
    }

    get tooltipText() {
        const suffix = this._item.mounted ? 'Mounted' : 'Unmounted • Click to mount';
        return `${this._item.name} (${suffix})`;
    }

    _animateClick() {
        this._iconHolder.remove_all_transitions();
        this._iconHolder.scale_x = 0.88;
        this._iconHolder.scale_y = 0.88;
        this._iconHolder.ease({
            scale_x: this.hover ? HOVER_SCALE : 1.0,
            scale_y: this.hover ? HOVER_SCALE : 1.0,
            translation_y: this.hover ? HOVER_TRANSLATE_Y : 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _onHoverNotify() {
        const hovered = this.hover;
        this._iconHolder.remove_all_transitions();

        if (hovered) {
            this._iconHolder.ease({
                scale_x: HOVER_SCALE,
                scale_y: HOVER_SCALE,
                translation_y: HOVER_TRANSLATE_Y,
                duration: HOVER_IN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        } else {
            this._iconHolder.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                translation_y: 0,
                duration: HOVER_OUT_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        this._onHoverChanged?.(this, hovered);
    }

    _activateDisk(timestamp) {
        this._onActivateAttempt?.();
        this._animateClick();

        if (this._item.mounted && this._item.mount) {
            openUriInFileManager(getMountUri(this._item.mount), timestamp);
            return;
        }

        if (this._item.canMount)
            this._mountVolume(true, timestamp);
    }

    _mountVolume(openAfterMount, timestamp) {
        const volume = this._item.volume;
        if (!volume || this._busy)
            return;

        this._busy = true;
        this._iconHolder.opacity = 160;
        const operation = new ShellMountOperation.ShellMountOperation(volume);

        volume.mount(Gio.MountMountFlags.NONE, operation.mountOp, this._cancellable, (_vol, res) => {
            try {
                volume.mount_finish(res);
                if (openAfterMount) {
                    const mount = volume.get_mount?.();
                    openUriInFileManager(getMountUri(mount), timestamp);
                }
            } catch (e) {
                if (!isHandledMountError(e))
                    Main.notifyError?.(`Failed to mount "${this._item.name}"`, e.message);
            } finally {
                operation.close?.();
                this._busy = false;
                if (!this._cancellable.is_cancelled())
                    this._iconHolder.opacity = 255;
            }
        });
    }

    _unmountDisk() {
        const mount = this._item.mount;
        if (!mount || this._busy)
            return;

        this._busy = true;
        const operation = new ShellMountOperation.ShellMountOperation(mount);
        mount.unmount_with_operation(Gio.MountUnmountFlags.FORCE, operation.mountOp, this._cancellable, (_mnt, res) => {
            try {
                mount.unmount_with_operation_finish(res);
            } catch (e) {
                if (!isHandledMountError(e))
                    Main.notifyError?.(`Failed to unmount "${this._item.name}"`, e.message);
            } finally {
                operation.close?.();
                this._busy = false;
            }
        });
    }

    _ejectDisk() {
        const target = this._item.mount ?? this._item.volume;
        if (!target || this._busy)
            return;

        this._busy = true;
        const operation = new ShellMountOperation.ShellMountOperation(target);
        target.eject_with_operation(Gio.MountUnmountFlags.FORCE, operation.mountOp, this._cancellable, (_tgt, res) => {
            try {
                target.eject_with_operation_finish(res);
            } catch (e) {
                if (!isHandledMountError(e))
                    Main.notifyError?.(`Failed to eject "${this._item.name}"`, e.message);
            } finally {
                operation.close?.();
                this._busy = false;
            }
        });
    }

    _rebuildMenuItems() {
        this._menu.removeAll();

        if (this._item.mounted) {
            this._menu.addAction('Open in Files', () => {
                openUriInFileManager(getMountUri(this._item.mount), Clutter.get_current_event_time());
            });
            if (this._item.canUnmount)
                this._menu.addAction('Unmount', () => this._unmountDisk());
        } else if (this._item.canMount) {
            this._menu.addAction('Mount & Open', () => this._mountVolume(true, Clutter.get_current_event_time()));
            this._menu.addAction('Mount', () => this._mountVolume(false, Clutter.get_current_event_time()));
        }

        if (this._item.canEject)
            this._menu.addAction('Eject', () => this._ejectDisk());
    }

    popupMenu() {
        this._onActivateAttempt?.();

        if (!this._menu) {
            this._menu = new PopupMenu.PopupMenu(this, 0.5, St.Side.TOP);
            this._menuOpenId = this._menu.connect('open-state-changed', (_m, isOpen) => {
                if (isOpen)
                    this.add_style_pseudo_class('checked');
                else
                    this.remove_style_pseudo_class('checked');
            });
            Main.uiGroup.add_child(this._menu.actor);
            Main.panel.menuManager?.addMenu(this._menu);
        }

        this._rebuildMenuItems();
        this._menu.open(BoxPointer.PopupAnimation.FULL);
    }

    _onDestroy() {
        this._cancellable.cancel();

        if (this._hoverId) {
            this.disconnect(this._hoverId);
            this._hoverId = 0;
        }
        if (this._keyId) {
            this.disconnect(this._keyId);
            this._keyId = 0;
        }

        this._iconHolder.remove_all_transitions();
        this._mountDot.remove_all_transitions();

        if (this._menu) {
            if (this._menuOpenId) {
                this._menu.disconnect(this._menuOpenId);
                this._menuOpenId = 0;
            }
            Main.panel.menuManager?.removeMenu(this._menu);
            this._menu.close();
            this._menu.destroy();
            this._menu = null;
        }
    }
});
