#include "services.h"
#include "desktops.h"

#include <KApplicationTrader>
#include <KIO/ApplicationLauncherJob>
#include <KServiceAction>
#include <KService>
#include <KSycoca>
#include <QCollator>
#include <QColor>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QProcess>
#include <QRegularExpression>
#include <QSaveFile>
#include <QScreen>
#include <QSet>
#include <QStandardPaths>
#include <QJsonObject>
#include <QUrl>
#include <algorithm>

#include <taskmanager/abstracttasksmodel.h>
#include <taskmanager/tasksmodel.h>

using TaskManager::AbstractTasksModel;

QString iconUrl(const QString &name)
{
    return QStringLiteral("powos://icon/") + QString::fromLatin1(QUrl::toPercentEncoding(name));
}

// ---- apps ----

namespace {
/** Where Flatpak exports the .desktop files of the apps it installed: the only apps a PC can remove one by one. */
bool flatpakApp(const KService::Ptr &service)
{
    return service->entryPath().contains(QLatin1String("/exports/share/applications/"))
        && service->entryPath().contains(QLatin1String("flatpak"));
}

/**
 * [service] read from its own .desktop file. KSycoca's copy of an app carries no Actions, so an app read from the
 * database answers actions() with nothing however many the file declares (Konsole's two, Firefox's windows) - the
 * file has to be read again for them.
 */
KService::Ptr withActions(const KService::Ptr &service)
{
    QString path = service->entryPath();
    if (path.isEmpty())
        return service;
    if (QFileInfo(path).isRelative())
        path = QStandardPaths::locate(QStandardPaths::ApplicationsLocation, path);
    if (path.isEmpty() || !QFileInfo::exists(path))
        return service;
    return KService::Ptr(new KService(path));
}

/** Its Flatpak application id ("org.mozilla.firefox"), from the exported file's name. */
QString flatpakId(const KService::Ptr &service)
{
    return QFileInfo(service->entryPath()).completeBaseName();
}
}

Apps::Apps(Windows *windows, QObject *parent)
    : QObject(parent)
    , m_windows(windows)
{
    connect(KSycoca::self(), &KSycoca::databaseChanged, this, &Apps::changed);
}

KService::Ptr Apps::service(const QString &key)
{
    return key.startsWith(QLatin1String("l:")) ? KService::serviceByDesktopName(key.mid(2)) : KService::Ptr();
}

QJsonArray Apps::list() const
{
    KService::List services = KApplicationTrader::query([](const KService::Ptr &s) {
        return !s->noDisplay() && s->showInCurrentDesktop();
    });
    QCollator collator;
    collator.setCaseSensitivity(Qt::CaseInsensitive);
    std::sort(services.begin(), services.end(), [&](const KService::Ptr &a, const KService::Ptr &b) {
        return collator.compare(a->name(), b->name()) < 0;
    });
    QJsonArray out;
    for (const auto &s : services) {
        // [categories] is the app library's folders (library.tsx categoryOf reads it; without it every Linux app fell
        // through its name-guessing regexes). [system] is "cannot be removed app by app" - true for everything the
        // image ships, so the menu's uninstall row is only ever offered for a Flatpak.
        out.append(QJsonObject{
            {QStringLiteral("key"), QStringLiteral("l:") + s->desktopEntryName()},
            {QStringLiteral("label"), s->name()},
            {QStringLiteral("icon"), iconUrl(s->icon().isEmpty() ? QStringLiteral("application-x-executable") : s->icon())},
            {QStringLiteral("kind"), QStringLiteral("linux")},
            {QStringLiteral("categories"), s->categories().join(QLatin1Char(';'))},
            {QStringLiteral("system"), !flatpakApp(s)},
        });
    }
    return out;
}

bool Apps::launch(const QString &key)
{
    if (!key.startsWith(QLatin1String("l:")))
        return false;
    const KService::Ptr service = KService::serviceByDesktopName(key.mid(2));
    if (!service)
        return false;
    auto *job = new KIO::ApplicationLauncherJob(service);
    connect(job, &KJob::result, this, [key](KJob *job) {
        if (job->error())
            qWarning().noquote() << "powos-shell: launching" << key << "failed:" << job->errorString();
    });
    job->start();
    return true;
}

QJsonArray Apps::shortcuts(const QString &key) const
{
    const KService::Ptr found = service(key);
    QJsonArray out;
    if (!found)
        return out;
    const KService::Ptr app = withActions(found);
    // The .desktop Actions, in the file's own order, as stock launchers list an Android app's shortcuts. An action
    // with NoDisplay is the app saying "not in a menu": left out, not drawn disabled.
    const QList<KServiceAction> actions = app->actions();
    for (const KServiceAction &action : actions) {
        if (action.noDisplay() || action.isSeparator() || action.exec().isEmpty())
            continue;
        out.append(QJsonObject{{QStringLiteral("id"), action.name()}, {QStringLiteral("label"), action.text()},
                               {QStringLiteral("icon"), action.icon().isEmpty() ? QJsonValue::Null : QJsonValue(iconUrl(action.icon()))},
                               {QStringLiteral("enabled"), true}});
    }
    return out;
}

bool Apps::startShortcut(const QString &key, const QString &id)
{
    const KService::Ptr found = service(key);
    if (!found)
        return false;
    const KService::Ptr app = withActions(found);
    const QList<KServiceAction> actions = app->actions();
    for (const KServiceAction &action : actions) {
        if (action.name() != id)
            continue;
        // The same job a launch uses, so an action gets its own systemd scope and startup feedback too.
        auto *job = new KIO::ApplicationLauncherJob(action);
        connect(job, &KJob::result, this, [key, id](KJob *j) {
            if (j->error())
                qWarning().noquote() << "powos-shell: starting" << key << id << "failed:" << j->errorString();
        });
        job->start();
        return true;
    }
    return false;
}

bool Apps::info(const QString &key)
{
    const KService::Ptr app = service(key);
    // Plasma Discover is the only "app info" a PC has. A bootc image ships none, and then there is nothing to open:
    // answer false rather than start a process that is not there (the menu leaves the row out).
    const QString discover = QStandardPaths::findExecutable(QStringLiteral("plasma-discover"));
    if (!app || discover.isEmpty())
        return false;
    const QString id = flatpakApp(app) ? flatpakId(app) : app->desktopEntryName();
    return QProcess::startDetached(discover, {QStringLiteral("--details"), QStringLiteral("appstream://") + id});
}

bool Apps::uninstall(const QString &key)
{
    const KService::Ptr app = service(key);
    const QString flatpak = QStandardPaths::findExecutable(QStringLiteral("flatpak"));
    if (!app || flatpak.isEmpty() || !flatpakApp(app))
        return false;
    // --user: only what this user installed. A system-wide Flatpak would need a root prompt this surface has no
    // place for, and the image's own apps are not removable one by one at all ([list] marks them "system").
    return QProcess::startDetached(flatpak, {QStringLiteral("uninstall"), QStringLiteral("--user"), QStringLiteral("-y"), flatpakId(app)});
}

QJsonObject Apps::running() const
{
    // A window means running, which is all a PC can honestly say: the run mark under an icon, and the window rows the
    // app menu draws from it (apps.tsx windowItems). "frozen" is powos-sleep-gui's and only the phone has it.
    QJsonObject out;
    if (!m_windows)
        return out;
    const QJsonArray wins = m_windows->list();
    for (const QJsonValue &v : wins) {
        const QString app = v.toObject().value(QStringLiteral("app")).toString();
        if (!app.isEmpty())
            out.insert(QStringLiteral("l:") + app, QStringLiteral("running"));
    }
    return out;
}

bool Apps::close(const QString &key)
{
    if (!m_windows || !key.startsWith(QLatin1String("l:")))
        return false;
    const QString app = key.mid(2);
    bool any = false;
    const QJsonArray wins = m_windows->list();
    for (const QJsonValue &v : wins) {
        const QJsonObject w = v.toObject();
        if (w.value(QStringLiteral("app")).toString() == app)
            any = m_windows->close(w.value(QStringLiteral("id")).toString()) || any;
    }
    return any;
}

// ---- windows ----

Windows::Windows(QObject *parent)
    : QObject(parent)
    , m_model(new TaskManager::TasksModel(this))
{
    // One row per window (no grouping), every screen and desktop: phase 0's taskbar is the plain list.
    m_model->setGroupMode(TaskManager::TasksModel::GroupDisabled);
    m_model->setSortMode(TaskManager::TasksModel::SortManual);
    m_model->setFilterByScreen(false);
    m_model->setFilterByVirtualDesktop(false);
    m_model->setFilterByActivity(false);

    m_coalesce.setSingleShot(true);
    m_coalesce.setInterval(50);
    connect(&m_coalesce, &QTimer::timeout, this, [this] { Q_EMIT changed(list()); });
    auto later = [this] { m_coalesce.start(); };
    connect(m_model, &QAbstractItemModel::dataChanged, this, later);
    connect(m_model, &QAbstractItemModel::rowsInserted, this, later);
    connect(m_model, &QAbstractItemModel::rowsRemoved, this, later);
    connect(m_model, &QAbstractItemModel::rowsMoved, this, later);
    connect(m_model, &QAbstractItemModel::modelReset, this, later);
    connect(m_model, &QAbstractItemModel::layoutChanged, this, later);
}

QString Windows::idOf(const QModelIndex &index)
{
    // Wayland: the plasma window's uuid (a string); X11: the window id. The first of the row's (one, ungrouped).
    const QVariantList ids = index.data(AbstractTasksModel::WinIdList).toList();
    return ids.isEmpty() ? QString() : ids.first().toString();
}

void Windows::setDesktops(Desktops *desktops)
{
    m_desktops = desktops;
}

/**
 * The screen a window is on, by name, as the page knows its own (index.html?screen=<name>): a panel shows the windows
 * of ITS screen and no other. The model gives the screen's geometry, not its name - matched exactly first, then by the
 * screen holding the rect's centre (a fractional scale can leave the two a pixel apart). "": it matched none.
 */
static QString screenName(const QRect &geometry)
{
    if (geometry.isEmpty())
        return {};
    const QList<QScreen *> screens = QGuiApplication::screens();
    for (const QScreen *screen : screens)
        if (screen->geometry() == geometry)
            return screen->name();
    for (const QScreen *screen : screens)
        if (screen->geometry().contains(geometry.center()))
            return screen->name();
    return {};
}

QModelIndex Windows::find(const QString &id) const
{
    for (int row = 0; row < m_model->rowCount(); ++row) {
        const QModelIndex index = m_model->index(row, 0);
        if (idOf(index) == id)
            return index;
    }
    return {};
}

QJsonObject Windows::describe(const QModelIndex &index, const QHash<QString, int> &pages) const
{
    const QString id = idOf(index);
    const QIcon icon = index.data(Qt::DecorationRole).value<QIcon>();
    m_icons.insert(id, icon);
    // An Android app (the phone's rooted session: app id android-<package>, targets/android/session): in a window of
    // its own when scrcpy draws it (powos-android-app), else a stand-in for an app on the phone's own screen
    // (powos-android-tasks: activating it moves the app into a window).
    const QString appId = index.data(AbstractTasksModel::AppId).toString();
    const bool android = appId.startsWith(QLatin1String("android-"));
    bool mirrored = false;
    if (android) {
        QFile comm(QStringLiteral("/proc/%1/comm").arg(index.data(AbstractTasksModel::AppPid).toUInt()));
        mirrored = comm.open(QIODevice::ReadOnly) && comm.readAll().trimmed() == "scrcpy";
    }
    // A theme name when the icon has one (cacheable, any size); else the window's own pixmap, by id.
    const QString url = !icon.name().isEmpty()
        ? iconUrl(icon.name())
        : QStringLiteral("powos://icon/_task/") + QString::fromLatin1(QUrl::toPercentEncoding(id));
    // Its home page: the index of the virtual desktop it is on. On all of them, or on one this process cannot name
    // (KWin did not answer), it belongs to no single page and the page shows it on every one: -1.
    const bool all = index.data(AbstractTasksModel::IsOnAllVirtualDesktops).toBool();
    const QVariantList desktops = index.data(AbstractTasksModel::VirtualDesktops).toList();
    const int page = all || desktops.isEmpty() ? -1 : pages.value(desktops.first().toString(), -1);
    return QJsonObject{
        {QStringLiteral("id"), id},
        {QStringLiteral("title"), index.data(Qt::DisplayRole).toString()},
        {QStringLiteral("app"), appId},
        {QStringLiteral("appName"), index.data(AbstractTasksModel::AppName).toString()},
        {QStringLiteral("icon"), url},
        {QStringLiteral("active"), index.data(AbstractTasksModel::IsActive).toBool()},
        {QStringLiteral("minimized"), index.data(AbstractTasksModel::IsMinimized).toBool()},
        {QStringLiteral("screen"), screenName(index.data(AbstractTasksModel::ScreenGeometry).toRect())},
        {QStringLiteral("desktop"), page},
        {QStringLiteral("onAllDesktops"), all},
        {QStringLiteral("android"), android},
        {QStringLiteral("onPhone"), android && !mirrored},
    };
}

QJsonArray Windows::list() const
{
    QJsonArray out;
    m_icons.clear();
    // Every window's page in one read of KWin's desktops, not one per window (list() runs on every model change).
    const QHash<QString, int> pages = m_desktops ? m_desktops->indexes() : QHash<QString, int>();
    for (int row = 0; row < m_model->rowCount(); ++row) {
        const QModelIndex index = m_model->index(row, 0);
        if (!index.data(AbstractTasksModel::IsWindow).toBool() || index.data(AbstractTasksModel::IsStartup).toBool())
            continue;
        // A window that asks to stay out of task bars (a splash, a tooltip window, a shell surface of our own) is not
        // one the dock or the switcher may offer: that flag IS the window saying so.
        if (index.data(AbstractTasksModel::SkipTaskbar).toBool())
            continue;
        if (idOf(index).isEmpty())
            continue;
        out.append(describe(index, pages));
    }
    return out;
}

bool Windows::activate(const QString &id)
{
    const QModelIndex index = find(id);
    if (!index.isValid())
        return false;
    m_model->requestActivate(index);
    return true;
}

bool Windows::minimize(const QString &id)
{
    const QModelIndex index = find(id);
    if (!index.isValid())
        return false;
    m_model->requestToggleMinimized(index);
    return true;
}

bool Windows::close(const QString &id)
{
    const QModelIndex index = find(id);
    if (!index.isValid())
        return false;
    m_model->requestClose(index);
    return true;
}

bool Windows::move(const QString &id, int index)
{
    const QModelIndex row = find(id);
    if (!row.isValid() || !m_desktops)
        return false;
    const QString desktop = m_desktops->idAt(index);
    if (desktop.isEmpty())
        return false;
    m_model->requestVirtualDesktops(row, {desktop});
    return true;
}

QIcon Windows::icon(const QString &id) const
{
    return m_icons.value(id);
}

// ---- store ----

Store::Store(QObject *parent)
    : QObject(parent)
    , m_dir(QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation) + QStringLiteral("/powos/shell-data"))
{
    QDir().mkpath(m_dir);
}

bool Store::valid(const QString &name)
{
    static const QRegularExpression plain(QStringLiteral("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"));
    return plain.match(name).hasMatch() && !name.contains(QLatin1String(".."));
}

QJsonValue Store::get(const QString &name) const
{
    QFile file(m_dir + QLatin1Char('/') + name + QStringLiteral(".json"));
    if (!valid(name) || !file.open(QIODevice::ReadOnly))
        return QJsonValue::Null;
    // Any JSON value (a bare string too, as the phone stores it): through a one-element array.
    const QJsonDocument doc = QJsonDocument::fromJson("[" + file.readAll() + "]");
    return doc.isArray() ? doc.array().at(0) : QJsonValue::Null;
}

void Store::set(const QString &name, const QJsonValue &value)
{
    if (!valid(name))
        return;
    const QByteArray wrapped = QJsonDocument(QJsonArray{value}).toJson(QJsonDocument::Compact);
    QSaveFile file(m_dir + QLatin1Char('/') + name + QStringLiteral(".json"));
    if (file.open(QIODevice::WriteOnly)) {
        file.write(wrapped.mid(1, wrapped.size() - 2));
        file.commit();
    }
}

// ---- theme ----

namespace {
/** The applied color scheme's own groups: kdeglobals holds them, so this is the colors in use, not a file on disk. */
QString kdeglobals()
{
    return QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation) + QStringLiteral("/kdeglobals");
}

/** "key = value" lines under [group] headers (kdeglobals, *.colors), as "<group>/<key>". Nothing nested, no escapes. */
QHash<QString, QString> readIni(const QString &path)
{
    QHash<QString, QString> out;
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly | QIODevice::Text))
        return out;
    QString group;
    const QStringList lines = QString::fromUtf8(file.readAll()).split(QLatin1Char('\n'));
    for (const QString &raw : lines) {
        const QString line = raw.trimmed();
        if (line.startsWith(QLatin1Char('[')) && line.endsWith(QLatin1Char(']'))) {
            group = line.mid(1, line.size() - 2);
            continue;
        }
        const int eq = line.indexOf(QLatin1Char('='));
        if (eq > 0 && !line.startsWith(QLatin1Char('#')))
            out.insert(group + QLatin1Char('/') + line.left(eq).trimmed(), line.mid(eq + 1).trimmed());
    }
    return out;
}

/** A KDE color entry ("32,35,38"), or [fallback] where the scheme has none. */
QColor kdeColor(const QHash<QString, QString> &ini, const char *key, const char *fallback)
{
    const QStringList parts = ini.value(QLatin1String(key)).split(QLatin1Char(','));
    if (parts.size() < 3)
        return QColor(QLatin1String(fallback));
    return QColor(parts.at(0).toInt(), parts.at(1).toInt(), parts.at(2).toInt());
}

/**
 * A Plasma color scheme as the page's tokens, the same shape Omarchy's colors.toml is mapped to - so the SAME
 * ui/theme.ts applies it, html[data-light] is set from its own background, and no surface needs to know the host.
 */
QJsonObject plasmaColors(const QHash<QString, QString> &ini)
{
    const QColor background = kdeColor(ini, "Colors:Window/BackgroundNormal", "#1a1b26");
    const QJsonObject css{
        {QStringLiteral("background"), background.name()},
        {QStringLiteral("surface"), kdeColor(ini, "Colors:Button/BackgroundNormal", "#24283b").name()},
        {QStringLiteral("overlay"), QStringLiteral("rgba(%1, %2, %3, 0.9)").arg(background.red()).arg(background.green()).arg(background.blue())},
        {QStringLiteral("foreground"), kdeColor(ini, "Colors:Window/ForegroundNormal", "#c0caf5").name()},
        {QStringLiteral("muted"), kdeColor(ini, "Colors:Window/ForegroundInactive", "#565f89").name()},
        {QStringLiteral("accent"), kdeColor(ini, "Colors:Selection/BackgroundNormal", "#7aa2f7").name()},
        {QStringLiteral("border"), kdeColor(ini, "Colors:Window/BackgroundAlternate", "#414868").name()},
        {QStringLiteral("red"), kdeColor(ini, "Colors:Window/ForegroundNegative", "#f7768e").name()},
        {QStringLiteral("green"), kdeColor(ini, "Colors:Window/ForegroundPositive", "#9ece6a").name()},
    };
    // The swatch's row (editsheet.tsx ACCENTS): KDE's neutral is its yellow and its visited link its magenta.
    QJsonObject colors = css;
    colors.insert(QStringLiteral("yellow"), kdeColor(ini, "Colors:Window/ForegroundNeutral", "#e0af68").name());
    colors.insert(QStringLiteral("magenta"), kdeColor(ini, "Colors:Window/ForegroundVisited", "#bb9af7").name());
    return QJsonObject{{QStringLiteral("light"), background.lightnessF() > 0.5}, {QStringLiteral("css"), css}, {QStringLiteral("colors"), colors}};
}

/**
 * Enough of a scheme's colors to tell it from the others: BreezeClassic and BreezeLight share their window and
 * selection colors and differ only in the view, button and complementary ones, so a one-key match names the wrong
 * theme and the strip frames the wrong swatch.
 */
QString fingerprint(const QHash<QString, QString> &ini)
{
    static const char *keys[] = {"Colors:Window/BackgroundNormal", "Colors:View/BackgroundNormal", "Colors:Button/BackgroundNormal",
                                 "Colors:Selection/BackgroundNormal", "Colors:Window/ForegroundNormal", "Colors:Complementary/BackgroundNormal"};
    QStringList out;
    for (const char *key : keys)
        out.append(ini.value(QLatin1String(key)));
    return out.join(QLatin1Char('|'));
}

/** Where Plasma's color schemes live, the user's first (plasma-apply-colorscheme reads the same set). */
QStringList schemeFiles()
{
    QStringList out;
    const QStringList dirs = QStandardPaths::standardLocations(QStandardPaths::GenericDataLocation);
    for (const QString &dir : dirs) {
        const QFileInfoList files = QDir(dir + QStringLiteral("/color-schemes")).entryInfoList({QStringLiteral("*.colors")}, QDir::Files, QDir::Name);
        for (const QFileInfo &f : files)
            out.append(f.absoluteFilePath());
    }
    return out;
}
}

Theme::Theme(QObject *parent)
    : QObject(parent)
    , m_file(QStandardPaths::writableLocation(QStandardPaths::GenericStateLocation) + QStringLiteral("/omarchy/current/theme/colors.toml"))
{
    // omarchy-theme-set swaps the current/theme link: the file, and the folders above it as they come and go.
    connect(&m_watcher, &QFileSystemWatcher::fileChanged, this, &Theme::refresh);
    connect(&m_watcher, &QFileSystemWatcher::directoryChanged, this, &Theme::refresh);
    watch();
    m_last = get();
}

void Theme::refresh()
{
    watch();
    const QJsonValue now = get();
    if (now == m_last)
        return;
    m_last = now;
    Q_EMIT changed(now);
}

void Theme::watch()
{
    for (QString dir = QFileInfo(m_file).absolutePath(); dir.size() > 1; dir = QFileInfo(dir).absolutePath()) {
        if (QFileInfo::exists(dir)) {
            m_watcher.addPath(dir);
            break;
        }
    }
    if (QFileInfo::exists(m_file))
        m_watcher.addPath(m_file);
    // Without Omarchy the theme is Plasma's, and kdeglobals is where a picked scheme lands: watched the same way, so
    // "theme.changed" follows a scheme change from System Settings as it follows omarchy-theme-set.
    if (QFileInfo::exists(kdeglobals()) && !m_watcher.files().contains(kdeglobals()))
        m_watcher.addPath(kdeglobals());
}

QJsonValue Theme::omarchy() const
{
    QFile file(m_file);
    if (!file.open(QIODevice::ReadOnly | QIODevice::Text))
        return QJsonValue::Null;
    // colors.toml: key = "value" lines (Omarchy's format; nothing nested).
    static const QRegularExpression entry(QStringLiteral(R"(^\s*([A-Za-z0-9_]+)\s*=\s*"([^"]*)\")"));
    QJsonObject colors;
    QString mode;
    for (const QString &l : QString::fromUtf8(file.readAll()).split(QLatin1Char('\n'))) {
        const auto m = entry.match(l);
        if (!m.hasMatch())
            continue;
        if (m.captured(1) == QLatin1String("mode"))
            mode = m.captured(2);
        else if (QColor::isValidColorName(m.captured(2)))
            colors.insert(m.captured(1), QColor(m.captured(2)).name());
    }
    // As the phone's ThemePalette (ui/Theme.kt): which of the theme's colors each token is, and its defaults.
    const auto c = [&](const char *key, const char *fallback) { return colors.value(QLatin1String(key)).toString(QLatin1String(fallback)); };
    const QColor background(c("background", "#1a1b26"));
    const QJsonObject css{
        {QStringLiteral("background"), background.name()},
        {QStringLiteral("surface"), c("lighter_background", "#24283b")},
        {QStringLiteral("overlay"), QStringLiteral("rgba(%1, %2, %3, 0.9)").arg(background.red()).arg(background.green()).arg(background.blue())},
        {QStringLiteral("foreground"), c("foreground", "#c0caf5")},
        {QStringLiteral("muted"), c("dark_foreground", "#565f89")},
        {QStringLiteral("accent"), c("accent", "#7aa2f7")},
        {QStringLiteral("border"), c("muted", "#414868")},
        {QStringLiteral("red"), c("red", "#f7768e")},
        {QStringLiteral("green"), c("green", "#9ece6a")},
    };
    QFile name(QFileInfo(m_file).absolutePath() + QStringLiteral("/../theme.name"));
    const QString picked = name.open(QIODevice::ReadOnly) ? QString::fromUtf8(name.readAll()).trimmed() : QString();
    return QJsonObject{{QStringLiteral("name"), picked}, {QStringLiteral("light"), mode == QLatin1String("light")},
                       {QStringLiteral("css"), css}, {QStringLiteral("colors"), colors}};
}

QStringList Theme::themeDirs()
{
    QStringList out;
    const QString config = QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation) + QStringLiteral("/omarchy/themes");
    if (QFileInfo::exists(config))
        out.append(config);
    const QStringList dirs = QStandardPaths::standardLocations(QStandardPaths::GenericDataLocation);
    for (const QString &dir : dirs)
        if (QFileInfo::exists(dir + QStringLiteral("/omarchy/themes")))
            out.append(dir + QStringLiteral("/omarchy/themes"));
    return out;
}

QJsonValue Theme::get() const
{
    const QJsonValue theme = omarchy();
    if (!theme.isNull())
        return theme;
    // No Omarchy on this box: the colors in use are Plasma's own, read from the groups System Settings wrote into
    // kdeglobals. Before this the page got null here and kept theme.css's kanagawa defaults over a BreezeDark
    // desktop - and html[data-light] was never set at all, which is the switch every light/dark rule reads.
    const QHash<QString, QString> ini = readIni(kdeglobals());
    if (!ini.contains(QStringLiteral("Colors:Window/BackgroundNormal")))
        return QJsonValue::Null;
    // Which scheme it is: kdeglobals says so where the session wrote it, else the one whose own file matches the
    // applied colors (a look-and-feel package sets the colors and only a hash of them: this box's kdeglobals has
    // ColorSchemeHash and no ColorScheme at all).
    QString name = ini.value(QStringLiteral("General/ColorScheme"));
    const QString applied = fingerprint(ini);
    const QStringList schemes = schemeFiles();
    for (const QString &path : schemes) {
        if (!name.isEmpty())
            break;
        if (fingerprint(readIni(path)) == applied)
            // Its file's name, which is what plasma-apply-colorscheme takes - two schemes can claim the same
            // ColorScheme key (Vapor.colors says "Breeze Dark"), and a name that cannot be picked is not a name.
            name = QFileInfo(path).completeBaseName();
    }
    QJsonObject out = plasmaColors(ini);
    out.insert(QStringLiteral("name"), name);
    return out;
}

QJsonArray Theme::list() const
{
    QJsonArray out;
    QSet<QString> seen;
    const QStringList dirs = themeDirs();
    for (const QString &dir : dirs) {
        const QFileInfoList themes = QDir(dir).entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot, QDir::Name);
        for (const QFileInfo &f : themes) {
            const QHash<QString, QString> toml = readIni(f.absoluteFilePath() + QStringLiteral("/colors.toml"));
            if (toml.isEmpty() || seen.contains(f.fileName()))
                continue;
            seen.insert(f.fileName());
            // Omarchy's colors.toml is flat, so readIni's keys carry no group: "/background", "/accent", ...
            QJsonObject colors;
            for (auto it = toml.cbegin(); it != toml.cend(); ++it) {
                const QString value = QString(it.value()).remove(QLatin1Char('"'));
                if (QColor::isValidColorName(value))
                    colors.insert(it.key().mid(1), QColor(value).name());
            }
            out.append(QJsonObject{{QStringLiteral("name"), f.fileName()},
                                   {QStringLiteral("title"), QString(f.fileName()).replace(QLatin1Char('-'), QLatin1Char(' '))},
                                   {QStringLiteral("colors"), colors}});
        }
    }
    if (!out.isEmpty())
        return out;
    // No Omarchy: this box's Plasma color schemes, each read into the same ThemeChoice shape, so the same strip of
    // swatches draws them. Their names are what plasma-apply-colorscheme takes.
    const QStringList schemes = schemeFiles();
    for (const QString &path : schemes) {
        const QHash<QString, QString> scheme = readIni(path);
        const QString name = QFileInfo(path).completeBaseName();
        if (name.isEmpty() || seen.contains(name) || scheme.isEmpty())
            continue;
        seen.insert(name);
        out.append(QJsonObject{{QStringLiteral("name"), name},
                               {QStringLiteral("title"), scheme.value(QStringLiteral("General/Name"), name)},
                               {QStringLiteral("colors"), plasmaColors(scheme).value(QStringLiteral("colors"))}});
    }
    return out;
}

bool Theme::pick(const QString &name)
{
    static const QRegularExpression plain(QStringLiteral("^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$"));
    if (!plain.match(name).hasMatch())
        return false;
    // An Omarchy theme: its own switcher, which swaps current/theme and relights its own apps too. The file watch
    // above turns that into "theme.changed" with no further work here.
    const QString omarchySet = QStandardPaths::findExecutable(QStringLiteral("omarchy-theme-set"));
    const QStringList dirs = themeDirs();
    for (const QString &dir : dirs)
        if (QFileInfo::exists(dir + QLatin1Char('/') + name) && !omarchySet.isEmpty())
            return QProcess::startDetached(omarchySet, {name});
    const QString apply = QStandardPaths::findExecutable(QStringLiteral("plasma-apply-colorscheme"));
    if (apply.isEmpty())
        return false;
    // Plasma writes the scheme into kdeglobals, which is watched: the page recolors from "theme.changed", and the
    // rest of the desktop (every Qt app, the decorations) follows the same pick - one theme, not the shell's own.
    return QProcess::startDetached(apply, {name});
}

// ---- ai ----

Ai::Ai(Store *store, QObject *parent)
    : QObject(parent)
    , m_store(store)
    , m_items(store->get(QStringLiteral("desktop-chat")).toArray())
{
}

QJsonObject Ai::chat() const
{
    return QJsonObject{{QStringLiteral("busy"), m_turn != nullptr}, {QStringLiteral("items"), m_items},
                       {QStringLiteral("thread"), QJsonValue::Null}};
}

void Ai::add(const QJsonObject &item)
{
    m_items.append(item);
    // The chat's history, as long as the phone keeps one (older items go).
    while (m_items.size() > 200)
        m_items.removeFirst();
    Q_EMIT changed(chat());
}

// A step's output as the chat shows it opened (manager.py TOOL_IO_MAX): a screenful, not the whole log.
static constexpr qsizetype ToolIoMax = 8000;

void Ai::finishTool(const QString &id, bool ok, const QString &out)
{
    // The call [id] names (parallel calls finish in any order); an older manager sends none: the newest running one.
    for (qsizetype i = m_items.size() - 1; i >= 0; --i) {
        QJsonObject item = m_items.at(i).toObject();
        if (item.value(QStringLiteral("kind")).toString() != QLatin1String("tool") || !item.value(QStringLiteral("ok")).isNull())
            continue;
        if (!id.isEmpty() && item.value(QStringLiteral("id")).toString() != id)
            continue;
        item.insert(QStringLiteral("ok"), ok);
        if (!out.isEmpty())
            item.insert(QStringLiteral("out"), out.left(ToolIoMax));
        m_items.replace(i, item);
        Q_EMIT changed(chat());
        return;
    }
}

bool Ai::send(const QString &text)
{
    const QString shown = text.trimmed();
    if (shown.isEmpty() || m_turn)
        return false;
    add(QJsonObject{{QStringLiteral("kind"), QStringLiteral("user")}, {QStringLiteral("text"), shown}});
    m_turn = new QProcess(this);
    m_buffer.clear();
    m_lastError.clear();
    m_answered = false;
    m_turn->setWorkingDirectory(QDir::homePath());
    connect(m_turn, &QProcess::readyReadStandardOutput, this, [this] {
        m_buffer += m_turn->readAllStandardOutput();
        for (qsizetype nl; (nl = m_buffer.indexOf('\n')) >= 0;) {
            const QByteArray l = m_buffer.left(nl);
            m_buffer.remove(0, nl + 1);
            line(l);
        }
    });
    connect(m_turn, &QProcess::readyReadStandardError, this, [this] {
        for (const QByteArray &l : m_turn->readAllStandardError().split('\n'))
            if (!l.trimmed().isEmpty())
                m_lastError = QString::fromUtf8(l.trimmed());
    });
    connect(m_turn, &QProcess::finished, this, [this](int exit, QProcess::ExitStatus status) { done(status == QProcess::NormalExit ? exit : -1); });
    connect(m_turn, &QProcess::errorOccurred, this, [this](QProcess::ProcessError e) {
        if (e == QProcess::FailedToStart)
            done(-1);
    });
    m_turn->start(QStringLiteral("powos"), {QStringLiteral("manager"), QStringLiteral("--once-stdin"), QStringLiteral("--json-events")});
    if (!m_turn)
        return true; // it didn't start (no powos): done() said so in the chat
    m_turn->write(text.toUtf8());
    m_turn->closeWriteChannel();
    Q_EMIT changed(chat());
    return true;
}

void Ai::line(const QByteArray &l)
{
    const QJsonObject ev = QJsonDocument::fromJson(l).object();
    const QString kind = ev.value(QStringLiteral("kind")).toString();
    if (kind == QLatin1String("assistant")) {
        m_answered = true;
        add(QJsonObject{{QStringLiteral("kind"), kind}, {QStringLiteral("text"), ev.value(QStringLiteral("text")).toString()}});
    } else if (kind == QLatin1String("tool_use")) {
        // The step as the chat shows it: its title (the call's own description), what it was given, then (finishTool)
        // what it returned.
        QJsonObject tool{{QStringLiteral("kind"), QStringLiteral("tool")}, {QStringLiteral("name"), ev.value(QStringLiteral("name")).toString()},
                         {QStringLiteral("hint"), ev.value(QStringLiteral("hint")).toString()}, {QStringLiteral("ok"), QJsonValue::Null}};
        for (const auto key : {QStringLiteral("title"), QStringLiteral("input"), QStringLiteral("id")}) {
            const QString v = ev.value(key).toString();
            if (!v.isEmpty())
                tool.insert(key, v.left(ToolIoMax));
        }
        if (ev.value(QStringLiteral("sub")).toBool())
            tool.insert(QStringLiteral("sub"), true);
        add(tool);
    } else if (kind == QLatin1String("tool_result")) {
        finishTool(ev.value(QStringLiteral("id")).toString(), ev.value(QStringLiteral("ok")).toBool(true), ev.value(QStringLiteral("out")).toString());
    } else if (kind == QLatin1String("inbox")) {
        add(QJsonObject{{QStringLiteral("kind"), QStringLiteral("note")}, {QStringLiteral("text"), ev.value(QStringLiteral("text")).toString()},
                        {QStringLiteral("error"), false}});
    }
}

void Ai::done(int exit)
{
    if (!m_turn)
        return;
    m_turn->deleteLater();
    m_turn = nullptr;
    if (exit != 0 || !m_answered)
        add(QJsonObject{{QStringLiteral("kind"), QStringLiteral("note")},
                        {QStringLiteral("text"), QStringLiteral("PowOS AI didn't answer") + (m_lastError.isEmpty() ? QStringLiteral(" (exit %1)").arg(exit) : QStringLiteral(": ") + m_lastError)},
                        {QStringLiteral("error"), true}});
    m_store->set(QStringLiteral("desktop-chat"), m_items);
    Q_EMIT changed(chat());
}
