# Gapped Maximize

A small GNOME Shell extension (GNOME 51) that makes GNOME's **native maximise** — the title-bar maximise button, double-clicking the title bar, the window menu — use **Tiling Assistant's gapped maximise**, so every maximised window gets the same screen gaps as dragging it to the top or pressing Super+Up.

- Maximise a normal window → it fills the work area minus Tiling Assistant's screen gaps.
- Maximise it again → it goes back to its earlier size. (While gap-maximised the window isn't natively maximised, so the button keeps showing "maximise"; clicking it toggles back.)
- Windows gap-maximised by Tiling Assistant itself (drag to top, Super+Up) toggle back the same way.

It does nothing unless [Tiling Assistant](https://github.com/Leleat/Tiling-Assistant) (`tiling-assistant@ubuntu.com`, shipped with Ubuntu) is enabled and its `maximize-with-gap` setting is on. The desktop-icons window (DING) and windows not shown in the taskbar are left alone.

## How it works

It listens to the shell's `size-change` signal for `Meta.SizeChange.MAXIMIZE`, which also reports the window's frame rect from just before the maximise. On the next idle it hands the window to Tiling Assistant's own `TilingWindowManager.tile()` (gap-maximise) or `untile()` (restore), imported from Tiling Assistant's installed files so it uses the live instance. Whether a click means "restore" is decided by comparing the pre-maximise size with the gapped size, not from Tiling Assistant's per-window state, which can already be gone by then.

Because it reacts after GNOME has maximised the window, there can be a brief flash of the full-size window.

## Install

```sh
git clone https://github.com/SuperMatt/gapped-maximize ~/gits/gapped-maximize
ln -sfn ~/gits/gapped-maximize ~/.local/share/gnome-shell/extensions/gapped-maximize@supermatt
# Wayland: log out and back in so the shell sees the new extension, then
gnome-extensions enable gapped-maximize@supermatt
```

Turn on gaps in Tiling Assistant, e.g. 8 px everywhere:

```sh
S=org.gnome.shell.extensions.tiling-assistant
gsettings set $S maximize-with-gap true
for k in screen-top-gap screen-bottom-gap screen-left-gap screen-right-gap window-gap single-screen-gap; do
  gsettings set $S $k 8
done
```

## Debugging

Set `DEBUG = true` at the top of `extension.js`, log out and back in, then:

```sh
journalctl --user -b -o cat | grep gapped-maximize
```

Code changes only take effect after logging out and back in (GNOME caches extension modules).
