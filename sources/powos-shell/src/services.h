// The KDE models the bridge puts a web UI on (docs/DESKTOP-WEB-SHELL.md §2): one of each per process, shared by
// every page's Bridge.
#pragma once

#include <QFileSystemWatcher>
#include <QHash>
#include <QSet>
#include <QIcon>
#include <QJsonArray>
#include <QModelIndex>
#include <QJsonObject>
#include <QObject>
#include <QProcess>
#include <QTimer>

#include <KService>

class Agents;
class Audio;
class Desktops;
class Power;
class Quick;
class SystemState;
class Windows;

namespace TaskManager {
class TasksModel;
}

/** apps.*: the installed applications (KSycoca), launched the way Plasma launches them. */
class Apps : public QObject {
    Q_OBJECT
public:
    /** [windows]: what the app menu's window rows and the run marks under the icons read (apps.running / .close). */
    explicit Apps(Windows *windows, QObject *parent = nullptr);
    /**
     * App[] (types.ts): key "l:<desktop id>", label, icon (powos://icon/<name>), kind "linux", and [categories] -
     * the .desktop Categories line the app library's folders are built from (library.tsx categoryOf).
     */
    QJsonArray list() const;
    /** KIO::ApplicationLauncherJob: systemd app scope, xdg-activation token, startup feedback. False: no such app. */
    bool launch(const QString &key);
    /** AppShortcut[]: the app's own .desktop Actions ("New Private Window"), as the phone lists an app's shortcuts. */
    QJsonArray shortcuts(const QString &key) const;
    /** Starts one of [shortcuts]'s by its Action name. False: no such app or action. */
    bool startShortcut(const QString &key, const QString &id);
    /**
     * "app info": the app's page in Plasma Discover (appstream://<id>). False where Discover is absent - a bootc image
     * is exactly that case, and the menu must leave the row out rather than open nothing.
     */
    bool info(const QString &key);
    /**
     * Removes the app, only where that is honest: a .desktop under a Flatpak exports dir (`flatpak uninstall --user`).
     * False for anything from the image, which cannot be removed app by app at all - those are marked [system] in
     * [list], which is how the menu already knows not to offer the row (apps.tsx menuItems).
     */
    bool uninstall(const QString &key);
    /** Record<string, RunState>: the apps with a window now ("apps.running" carries it again on every change). */
    QJsonObject running() const;
    /** Closes every window of app [key] (each asked, as its own close button does). False: it has none. */
    bool close(const QString &key);
Q_SIGNALS:
    void changed();

private:
    /** [key] ("l:<desktop id>") as KSycoca knows it, or null. */
    static KService::Ptr service(const QString &key);
    Windows *m_windows;
};

/** windows.*: the window list over TaskManager::TasksModel (org_kde_plasma_window_management on KWin). */
class Windows : public QObject {
    Q_OBJECT
public:
    explicit Windows(QObject *parent = nullptr);
    /** Which desktop a window is on, and where windows.move sends one (Desktops does this to itself). */
    void setDesktops(Desktops *desktops);
    /** DesktopWindow[] (types.ts), in the model's order. */
    QJsonArray list() const;
    bool activate(const QString &id);
    /** Toggles: a minimized window comes back. */
    bool minimize(const QString &id);
    /** Asks the window to close (the app may ask to save first). */
    bool close(const QString &id);
    /** Moves it to the virtual desktop at [index] - home's page of that number. False: no such window or desktop. */
    bool move(const QString &id, int index);
    /** A window's icon when its theme has no name for it (served on powos://icon/_task/<id>). */
    QIcon icon(const QString &id) const;
Q_SIGNALS:
    /** The list again, at most every 50 ms however busy the model is. */
    void changed(const QJsonArray &list);

private:
    QModelIndex find(const QString &id) const;
    static QString idOf(const QModelIndex &index);
    /** One window as the page sees it ([pages]: each desktop id to its index, read once for the whole list). */
    QJsonObject describe(const QModelIndex &index, const QHash<QString, int> &pages) const;
    TaskManager::TasksModel *m_model;
    QTimer m_coalesce;
    mutable QHash<QString, QIcon> m_icons;
    Desktops *m_desktops = nullptr;
};

/**
 * store.*: the shell's own data files (layout, dock, settings), one JSON file per name in
 * ~/.local/share/powos/shell-data/<name>.json - the phone's files/shell-data, same names and contents.
 */
class Store : public QObject {
    Q_OBJECT
public:
    explicit Store(QObject *parent = nullptr);
    QJsonValue get(const QString &name) const;
    void set(const QString &name, const QJsonValue &value);
    /** A name that is a plain file name, nothing else (no "/", no ".."). */
    static bool valid(const QString &name);

private:
    QString m_dir;
};

/**
 * theme.*: PowOS's theme on Linux, Omarchy's current one: ~/.local/state/omarchy/current/theme/colors.toml, mapped
 * to the page's tokens as the phone's ThemePalette does. Watched: a picked theme recolors the page ("theme.changed").
 *
 * Without Omarchy (a plain Plasma box: this PC has no ~/.local/state/omarchy at all) the colors in use are KDE's
 * own - kdeglobals holds the applied scheme's [Colors:*] groups - and the themes to pick from are the installed
 * color schemes (share/color-schemes/*.colors), picked with plasma-apply-colorscheme. So the page always has a
 * theme and html[data-light] is always set, instead of falling back to theme.css's kanagawa defaults forever.
 */
class Theme : public QObject {
    Q_OBJECT
public:
    explicit Theme(QObject *parent = nullptr);
    /** ThemeColors (types.ts), or null when there is no theme at all (the page keeps theme.css's defaults). */
    QJsonValue get() const;
    /** ThemeChoice[]: Omarchy's themes where it is installed, else this box's Plasma color schemes. */
    QJsonArray list() const;
    /** Picks [name] from [list] (omarchy-theme-set, else plasma-apply-colorscheme). False: no such theme. */
    bool pick(const QString &name);
Q_SIGNALS:
    void changed(const QJsonValue &theme);

private:
    void watch();
    /** "changed" only when the theme is another: with no theme yet, the watch sits on an ancestor (~/.local/state)
     * every other app writes to, and each write re-sent the same null (66 page errors in 3 min on a fresh .58). */
    void refresh();
    /** Omarchy's colors.toml mapped to the page's tokens, or null: the file is absent or unreadable. */
    QJsonValue omarchy() const;
    /** The folders Omarchy keeps its themes in (the user's, then the shipped set), those that exist. */
    static QStringList themeDirs();
    QString m_file;
    QFileSystemWatcher m_watcher;
    QJsonValue m_last;
};

/**
 * ai.*: PowOS AI's chat - the manager's one conversation (docs/DESIGN-LANGUAGE.md 7): each ask is one turn of
 * `powos manager --once-stdin --json-events` in ~, streamed into the chat's items as the phone's PowosAiChat does.
 * The items are kept in the store (desktop-chat) across restarts.
 */
class Ai : public QObject {
    Q_OBJECT
public:
    Ai(Store *store, QObject *parent = nullptr);
    /** Chat (types.ts): busy, items. */
    QJsonObject chat() const;
    /** False: a turn is under way (as the phone's: what's sent meanwhile is dropped; the page queues it). */
    bool send(const QString &text);
Q_SIGNALS:
    void changed(const QJsonObject &chat);

private:
    void add(const QJsonObject &item);
    void finishTool(const QString &id, bool ok, const QString &out);
    void line(const QByteArray &line);
    void done(int exit);
    Store *m_store;
    QJsonArray m_items;
    QProcess *m_turn = nullptr;
    QByteArray m_buffer;
    QString m_lastError;
    bool m_answered = false;
};

/** Every service, handed to each page's Bridge. */
struct Services {
    Apps *apps;
    Windows *windows;
    Store *store;
    Theme *theme;
    Ai *ai;
    /** desktops.*: KWin's virtual desktops, one per home page (desktops.h). */
    Desktops *desktops;
    /** qs.*: the control center's tiles and sliders over NetworkManager, BlueZ, KWin, PowerDevil (quick.h). */
    Quick *quick;
    /** audio.*: the default output's level and mute, and the outputs to pick between (audio.h). */
    Audio *audio;
    /** system.battery and power.*: UPower's battery, net.hadess.PowerProfiles' profile (power.h). */
    Power *power;
    /** system.status: the status row's icons - NetworkManager, BlueZ, do not disturb, airplane (status.h). */
    SystemState *status;
    /** agents.*: powos-agentsd's spool, what the Agents panel and screen show (agents.h). */
    Agents *agents;
};

/** powos://icon/<name>: a theme icon by name (QIcon::fromTheme), percent-encoded. */
QString iconUrl(const QString &name);
