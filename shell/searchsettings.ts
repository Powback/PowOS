/**
 * The desktop's own settings in the launcher search: KDE's configuration modules.
 *
 * search.ts's settingDestinations are PowOS's own screens (ui/screens.tsx) and they stay the same on both hosts - but
 * on a PC they are not the whole answer. "display", "keyboard", "mouse", "sound", "printers" are the system's, and
 * System Settings keeps each of them in its own module (a kcm_*.desktop KService). Those are what this file lists.
 *
 * It is a source, not a second launcher: the rows are ordinary SearchResults under one SearchGroup, so ui/drawer.tsx
 * draws them as the list under an icon it already draws for the Android settings - the phone's component, unchanged.
 *
 * Why the list is written out here instead of asked from the host: every kcm_*.desktop carries NoDisplay=true, so
 * Apps::list (services.cpp, KApplicationTrader with `!noDisplay()`) deliberately leaves them out, and the host has no
 * other call that enumerates them. Opening one needs no new call at all - Apps::launch resolves any .desktop name
 * through KService, so `apps.launch("l:kcm_kscreen")` already works today. A module that is not installed rejects
 * ("no such app"), and the row then opens System Settings itself, which is never wrong.
 *
 * HANDOFF, written down so it is not forgotten: the honest end state is a host call that lists the KCMs with their
 * own names, icons and keywords (KApplicationTrader over the KCModule service type), which would also translate them.
 * Until then this list is the desktop's floor, not its ceiling.
 */
import { powos } from "./bridge.ts";
import type { SearchGroup, SearchProvider, SearchResult } from "./search.ts";

/** Only powos-shell's host has System Settings; the phone has its own settings source (search.ts android-settings). */
const onDesktop = powos.host === "powos";

export const SYSTEM_SETTINGS: SearchGroup = { id: "kcm", label: "System settings", icon: "powos://icon/systemsettings" };

/** A KDE configuration module: its .desktop name, what it is called, and the words people look for it by. */
interface Module { key: string; label: string; keywords: string }
const m = (key: string, label: string, keywords: string): Module => ({ key, label, keywords });

/**
 * The modules a PC is actually searched for. Stock Plasma 6 names, each one verified present on a PowOS image
 * (/usr/share/applications/kcm_*.desktop). Ordered the way System Settings groups them, which is also roughly how
 * often they are wanted.
 */
export const MODULES: Module[] = [
  m("kcm_kscreen", "Display and monitor", "display monitor screen resolution refresh rate hz scaling hidpi arrangement ultrawide"),
  m("kcm_nightlight", "Night light", "night light colour color temperature warm blue evening"),
  m("kcm_wallpaper", "Wallpaper", "wallpaper background desktop picture image"),
  m("kcm_lookandfeel", "Global theme", "theme appearance look and feel global plasma style"),
  m("kcm_colors", "Colours", "colors colours scheme accent dark light theme"),
  m("kcm_fonts", "Fonts", "font fonts text size dpi antialiasing hinting"),
  m("kcm_icons", "Icons", "icons icon theme breeze"),
  m("kcm_cursortheme", "Cursors", "cursor pointer mouse theme size"),
  m("kcm_splashscreen", "Splash screen", "splash boot screen plasma startup"),
  m("kcm_pulseaudio", "Sound", "sound audio volume output input speakers headphones microphone pipewire devices"),
  m("kcm_bluetooth", "Bluetooth", "bluetooth pair headset controller device wireless"),
  m("kcm_networkmanagement", "Network", "network wifi wi-fi ethernet vpn connection internet wireless"),
  m("kcm_proxy", "Proxy", "proxy socks http network"),
  m("kcm_printer_manager", "Printers", "printer printing print cups scanner"),
  m("kcm_keyboard", "Keyboard", "keyboard layout repeat numlock language input keys"),
  m("kcm_keys", "Shortcuts", "shortcuts hotkeys keybindings keys global shortcut"),
  m("kcm_mouse", "Mouse", "mouse pointer speed acceleration buttons scroll"),
  m("kcm_touchpad", "Touchpad", "touchpad trackpad tap scroll gestures"),
  m("kcm_tablet", "Drawing tablet", "tablet stylus pen wacom pressure"),
  m("kcm_gamecontroller", "Game controller", "controller gamepad joystick xbox playstation steam deck"),
  m("kcm_powerdevilprofilesconfig", "Power management", "power battery sleep suspend screen off energy saving brightness"),
  m("kcm_screenlocker", "Screen locking", "lock screen locker password idle timeout"),
  m("kcm_users", "Users", "users user account password login avatar sudo administrator"),
  m("kcm_plasmalogin", "Login screen", "login sddm greeter display manager session"),
  m("kcm_autostart", "Autostart", "autostart startup login applications scripts boot"),
  m("kcm_notifications", "Notifications", "notifications do not disturb banners alerts popups"),
  m("kcm_kwin_effects", "Desktop effects", "effects animations compositor blur wobbly kwin transparency"),
  m("kcm_kwin_virtualdesktops", "Virtual desktops", "virtual desktops workspaces pages rows switch"),
  m("kcm_kwinrules", "Window rules", "window rules size position behaviour per application"),
  m("kcm_kwindecoration", "Window decorations", "titlebar decoration buttons close minimise maximise borders"),
  m("kcm_kwinoptions", "Window behaviour", "window focus follows mouse raise titlebar actions snapping"),
  m("kcm_kwintabbox", "Task switcher", "alt tab task switcher windows cycle"),
  m("kcm_componentchooser", "Default applications", "default applications browser email terminal file manager handler"),
  m("kcm_filetypes", "File associations", "file types mime open with association default program"),
  m("kcm_regionandlang", "Region and language", "language locale region time format date currency translation"),
  m("kcm_clock", "Date and time", "clock time date timezone ntp"),
  m("kcm_baloofile", "File search indexing", "baloo file search index content indexing"),
  m("kcm_access", "Accessibility", "accessibility a11y screen reader sticky keys bell magnifier"),
  m("kcm_desktoppaths", "Folder locations", "folders documents downloads pictures music videos desktop path"),
  m("kcm_trash", "Trash", "trash bin delete size limit"),
  m("kcm_about-distro", "About this system", "about system version kernel ram cpu specs distro powos"),
];

/** Opens module [key] in System Settings; a module this image does not ship opens System Settings itself. */
export function openModule(key: string) {
  void powos.apps.launch(`l:${key}`).catch(() => powos.apps.launch("l:systemsettings").catch(() => undefined));
}

export function moduleResults(): SearchResult[] {
  return MODULES.map((entry): SearchResult => ({
    id: `kcm:${entry.key}`,
    label: entry.label,
    source: SYSTEM_SETTINGS.label,
    group: SYSTEM_SETTINGS,
    detail: "System settings",
    keywords: `${entry.keywords} settings setting preferences configure system kde plasma`,
    open: () => openModule(entry.key),
  }));
}

/** The provider search.ts registers; empty everywhere but the desktop host. */
export function systemSettingsProvider(): SearchProvider {
  return { id: "system-settings", search: () => (onDesktop ? moduleResults() : []) };
}
