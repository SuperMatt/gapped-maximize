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
// "Gap-maximised" is decided from our own record (the size we left the window
// at), compared with the size the window had just before this maximise, which
// the shell's size-change signal reports. Tiling Assistant's per-window state
// isn't reliable enough for this: it can be gone by the time the click lands.
//
// It does nothing unless Tiling Assistant is enabled and `maximize-with-gap` is on.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ExtensionUtils from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TA_UUID = 'tiling-assistant@ubuntu.com';
const TA_SCHEMA = 'org.gnome.shell.extensions.tiling-assistant';
const DEBUG = false;
const SETTLE_MS = 500; // Wayland clients ack geometry changes asynchronously
const TOLERANCE = 4; // px; clients may round their size (e.g. terminals)

function dbg(msg) {
    if (DEBUG)
        console.log(`[gapped-maximize] ${msg}`);
}

function rectStr(r) {
    return r ? `${r.x},${r.y} ${r.width}x${r.height}` : 'none';
}

function sameSize(a, b) {
    return Math.abs(a.width - b.width) <= TOLERANCE &&
        Math.abs(a.height - b.height) <= TOLERANCE;
}

function plain(r) {
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

export default class GappedMaximizeExtension extends Extension {
    enable() {
        this._taSettings = new Gio.Settings({schema_id: TA_SCHEMA});
        this._windowSignals = new Map(); // Meta.Window -> [signal ids]
        this._normalRect = new Map(); // Meta.Window -> size before any maximise
        this._gappedRect = new Map(); // Meta.Window -> size we gap-maximised it to
        this._busy = new Set(); // windows we're moving ourselves
        this._sources = new Set(); // GLib source ids to remove on disable

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._track(win));
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);

        // The shell's maximise-animation hook. Fires once for every native
        // maximise and tells us the frame rect from just before it.
        this._sizeChangeId = global.window_manager.connect('size-change',
            (_wm, actor, change, oldFrame) => {
                if (change === Meta.SizeChange.MAXIMIZE)
                    this._onMaximize(actor.meta_window, plain(oldFrame));
            });
        dbg('enabled');
    }

    disable() {
        global.display.disconnect(this._createdId);
        global.window_manager.disconnect(this._sizeChangeId);
        for (const id of this._sources)
            GLib.source_remove(id);
        for (const [win, ids] of this._windowSignals)
            ids.forEach(id => win.disconnect(id));

        this._windowSignals = null;
        this._normalRect = null;
        this._gappedRect = null;
        this._busy = null;
        this._sources = null;
        this._taSettings = null;
    }

    _later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources?.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _track(win) {
        if (!win || this._windowSignals.has(win))
            return;
        const onGeometry = () => this._onGeometry(win);
        this._windowSignals.set(win, [
            win.connect('size-changed', onGeometry),
            win.connect('position-changed', onGeometry),
            win.connect('unmanaged', () => this._untrack(win)),
        ]);
        this._onGeometry(win);
    }

    _untrack(win) {
        this._windowSignals.get(win)?.forEach(id => win.disconnect(id));
        this._windowSignals.delete(win);
        this._normalRect.delete(win);
        this._gappedRect.delete(win);
        this._busy.delete(win);
    }

    // Keep track of the window's ordinary size, and notice when the user
    // takes a gap-maximised window out of that state some other way
    // (dragging it off the top, Super+Down, resizing).
    _onGeometry(win) {
        if (this._busy.has(win) || win.maximizedHorizontally ||
            win.maximizedVertically || win.is_fullscreen())
            return;

        const rect = plain(win.get_frame_rect());
        const gapped = this._gappedRect.get(win);
        if (gapped) {
            if (sameSize(rect, gapped))
                return;
            dbg(`"${win.get_title()}" left the gapped size; forgetting it`);
            this._gappedRect.delete(win);
        }
        // A window at the gapped size was gap-maximised by Tiling Assistant
        // (whose own record of that can be missing), so it isn't a normal size.
        if (!win.tiledRect && !sameSize(rect, this._expectedGappedRect(win)))
            this._normalRect.set(win, rect);
    }

    _onMaximize(win, oldFrame) {
        if (!win || this._busy.has(win) || !this._windowSignals?.has(win))
            return;
        if (win.get_window_type() !== Meta.WindowType.NORMAL || win.customJS_ding ||
            win.is_skip_taskbar())
            return;
        if (!this._tilingAssistantReady()) {
            dbg('Tiling Assistant not active or maximize-with-gap off; skipping');
            return;
        }

        // Ours, or gap-maximised by Tiling Assistant directly (drag to top, Super+Up).
        const gapped = this._gappedRect.get(win) ?? this._expectedGappedRect(win);
        const restore = sameSize(oldFrame, gapped);
        dbg(`maximise "${win.get_title()}" from ${rectStr(oldFrame)}; gapped=${rectStr(gapped)} -> ${restore ? 'restore' : 'gap-maximise'}`);

        // Let mutter finish its maximise before we undo it.
        this._busy.add(win);
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._sources?.delete(id);
            this._apply(win, restore)
                .catch(e => console.error(`[gapped-maximize] ${e}\n${e.stack}`))
                .finally(() => this._sources && this._later(SETTLE_MS, () => this._settled(win, restore)));
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _tilingAssistantReady() {
        const ext = Main.extensionManager.lookup(TA_UUID);
        const States = ExtensionUtils.ExtensionState;
        const active = States.ACTIVE ?? States.ENABLED;
        return ext?.state === active && this._taSettings.get_boolean('maximize-with-gap');
    }

    async _apply(win, restore) {
        if (!this._windowSignals?.has(win) || !win.get_compositor_private())
            return;

        // Same module URLs Tiling Assistant loads, so this is its live instance.
        const base = `file://${Main.extensionManager.lookup(TA_UUID).path}/src/extension`;
        const {TilingWindowManager: Twm} = await import(`${base}/tilingWindowManager.js`);
        const {Rect} = await import(`${base}/utility.js`);

        const workArea = win.get_work_area_current_monitor();
        let normal = this._normalRect.get(win);
        if (!normal || sameSize(normal, this._expectedGappedRect(win)))
            normal = this._defaultRect(workArea);
        // Not allows_move()/allows_resize(): GNOME reports both as false while a
        // window is maximised. Tiling Assistant unmaximises first and checks then.
        win.untiledRect = new Rect(normal.x, normal.y, normal.width, normal.height);

        if (restore) {
            this._gappedRect.delete(win);
            Twm.untile(win); // unmaximises, then moves to untiledRect
        } else {
            await Twm.tile(win, new Rect(workArea), {openTilingPopup: false});
        }
    }

    _settled(win, restore) {
        this._busy?.delete(win);
        if (!this._windowSignals?.has(win))
            return;
        const rect = plain(win.get_frame_rect());
        if (!restore && !win.maximizedHorizontally && !win.maximizedVertically)
            this._gappedRect.set(win, rect);
        dbg(`settled "${win.get_title()}" at ${rectStr(rect)} (${restore ? 'restored' : 'gapped'})`);
    }

    _expectedGappedRect(win) {
        const wa = win.get_work_area_current_monitor();
        const g = k => this._taSettings.get_int(k);
        return {
            x: wa.x + g('screen-left-gap'),
            y: wa.y + g('screen-top-gap'),
            width: wa.width - g('screen-left-gap') - g('screen-right-gap'),
            height: wa.height - g('screen-top-gap') - g('screen-bottom-gap'),
        };
    }

    // For windows that were already maximised when we first saw them.
    _defaultRect(workArea) {
        const width = Math.round(workArea.width * 0.7);
        const height = Math.round(workArea.height * 0.75);
        return {
            x: workArea.x + Math.round((workArea.width - width) / 2),
            y: workArea.y + Math.round((workArea.height - height) / 2),
            width, height,
        };
    }
}
