// Gapped Maximize
//
// GNOME's own maximise (the title-bar button, double-clicking the title bar,
// the window menu) ignores Tiling Assistant's screen gaps; only Tiling
// Assistant's own maximise (drag to top, Super+Up) uses them. This extension
// watches for a native full maximise and hands the window to Tiling
// Assistant instead:
//
//   * normal window gets maximised      -> Tiling Assistant maximise with gaps
//   * gap-maximised window gets maximised again (the button still shows
//     "maximise", because the window isn't natively maximised)
//                                        -> restore it to its earlier size
//
// It reuses Tiling Assistant's TilingWindowManager, so restoring, dragging a
// gap-maximised window off the top, Super+Down etc. all keep working as before.
// It does nothing unless Tiling Assistant is enabled and `maximize-with-gap` is on.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ExtensionUtils from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TA_UUID = 'tiling-assistant@ubuntu.com';
const TA_SCHEMA = 'org.gnome.shell.extensions.tiling-assistant';
const DEBUG = true;

function dbg(msg) {
    if (DEBUG)
        console.log(`[gapped-maximize] ${msg}`);
}

function isFullyMaximized(win) {
    if (win.get_maximize_flags)
        return win.get_maximize_flags() === Meta.MaximizeFlags.BOTH;
    return win.maximizedHorizontally && win.maximizedVertically;
}

export default class GappedMaximizeExtension extends Extension {
    enable() {
        this._taSettings = new Gio.Settings({schema_id: TA_SCHEMA});
        this._windowSignals = new Map(); // Meta.Window -> [signal ids]
        this._lastNormalRect = new Map(); // Meta.Window -> {x, y, width, height}
        this._pending = new Map(); // Meta.Window -> idle source id
        this._busy = new Set(); // windows we're currently moving ourselves

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._track(win));
        // The shell's own maximise animation hook; fires for every native maximise.
        this._sizeChangeId = global.window_manager.connect('size-change',
            (_wm, actor, change) => {
                if (change === Meta.SizeChange.MAXIMIZE) {
                    dbg(`size-change MAXIMIZE: ${actor.meta_window?.get_title()}`);
                    this._onMaximizeChanged(actor.meta_window);
                }
            });
        dbg('enabled');
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    disable() {
        global.display.disconnect(this._createdId);
        global.window_manager.disconnect(this._sizeChangeId);
        for (const id of this._pending.values())
            GLib.source_remove(id);
        for (const [win, ids] of this._windowSignals)
            ids.forEach(id => win.disconnect(id));

        this._windowSignals = null;
        this._lastNormalRect = null;
        this._pending = null;
        this._busy = null;
        this._taSettings = null;
    }

    _track(win) {
        if (!win || this._windowSignals.has(win))
            return;

        const onMaxChanged = () => this._onMaximizeChanged(win);
        const onGeometry = () => {
            if (isFullyMaximized(win))
                this._onMaximizeChanged(win);
            else
                this._rememberNormalRect(win);
        };
        const ids = [
            win.connect('notify::maximized-horizontally', onMaxChanged),
            win.connect('notify::maximized-vertically', onMaxChanged),
            win.connect('size-changed', onGeometry),
            win.connect('position-changed', onGeometry),
        ];
        ids.push(win.connect('unmanaged', () => this._untrack(win)));
        this._windowSignals.set(win, ids);
        this._rememberNormalRect(win);
    }

    _untrack(win) {
        const ids = this._windowSignals.get(win);
        ids?.forEach(id => win.disconnect(id));
        this._windowSignals.delete(win);
        this._lastNormalRect.delete(win);
        const pending = this._pending.get(win);
        if (pending)
            GLib.source_remove(pending);
        this._pending.delete(win);
        this._busy.delete(win);
    }

    // The size a window had before any kind of maximise or tiling, so a
    // gap-maximised window restores to it rather than to the maximised size.
    _rememberNormalRect(win) {
        if (win.maximizedHorizontally || win.maximizedVertically ||
            win.is_fullscreen() || win.tiledRect || this._busy.has(win))
            return;
        const {x, y, width, height} = win.get_frame_rect();
        this._lastNormalRect.set(win, {x, y, width, height});
    }

    _onMaximizeChanged(win) {
        if (!win || this._busy.has(win) || this._pending.has(win))
            return;
        if (!isFullyMaximized(win))
            return;
        dbg(`maximised: "${win.get_title()}" type=${win.get_window_type()}`);
        if (win.get_window_type() !== Meta.WindowType.NORMAL || win.customJS_ding)
            return;
        if (!this._tilingAssistantReady()) {
            dbg('Tiling Assistant not active or maximize-with-gap off; skipping');
            return;
        }

        // Let mutter finish the maximise before we undo it.
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pending.delete(win);
            this._handle(win).catch(e => console.error(`[gapped-maximize] ${e}`));
            return GLib.SOURCE_REMOVE;
        });
        this._pending.set(win, id);
    }

    _tilingAssistantReady() {
        const ext = Main.extensionManager.lookup(TA_UUID);
        const States = ExtensionUtils.ExtensionState;
        const active = States.ACTIVE ?? States.ENABLED;
        return ext?.state === active && this._taSettings.get_boolean('maximize-with-gap');
    }

    async _handle(win) {
        if (!this._windowSignals || !win.get_compositor_private())
            return dbg('window gone');
        if (!isFullyMaximized(win))
            return dbg('no longer maximised by the time we ran');
        // Not allows_move()/allows_resize(): GNOME reports both as false while a
        // window is maximised. Tiling Assistant unmaximises first and checks then.
        if (win.customJS_ding || win.is_skip_taskbar() || !win.can_maximize())
            return dbg('not a normal app window (e.g. the desktop icons layer); skipping');

        // Same module URLs Tiling Assistant loads, so this is its live instance.
        const base = `file://${Main.extensionManager.lookup(TA_UUID).path}/src/extension`;
        const {TilingWindowManager: Twm} = await import(`${base}/tilingWindowManager.js`);
        const {Rect} = await import(`${base}/utility.js`);

        const workArea = new Rect(win.get_work_area_current_monitor());
        const wasGapMaximized = !win.isTiled && win.tiledRect?.equal(workArea);

        dbg(`handling "${win.get_title()}": wasGapMaximized=${wasGapMaximized} untiledRect=${!!win.untiledRect}`);
        this._busy.add(win);
        try {
            if (wasGapMaximized) {
                Twm.untile(win);
            } else {
                const normal = this._lastNormalRect.get(win);
                if (!win.untiledRect && normal)
                    win.untiledRect = new Rect(normal.x, normal.y, normal.width, normal.height);
                await Twm.tile(win, workArea, {openTilingPopup: false});
            }
        } finally {
            // Geometry signals from our own move arrive asynchronously on Wayland.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                const r = win.get_frame_rect();
                dbg(`after 500ms: ${r.x},${r.y} ${r.width}x${r.height} maximised=${isFullyMaximized(win)} tiledRect=${!!win.tiledRect}`);
                this._busy?.delete(win);
                return GLib.SOURCE_REMOVE;
            });
        }
    }
}
