#include "server.h"
#include "media.h"
#include "services.h"

#include <QBuffer>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QIcon>
#include <QImageReader>
#include <QMimeDatabase>
#include <QMutex>
#include <QPixmap>
#include <QPointer>
#include <QProcess>
#include <QRegularExpression>
#include <QStandardPaths>
#include <QThreadPool>
#include <QUrlQuery>
#include <QWebEngineUrlRequestJob>

QStringList shellRoots()
{
    const QString override = QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation) + QStringLiteral("/powos/shell");
    const QString base = qEnvironmentVariableIsSet("POWOS_SHELL_DIR") ? qEnvironmentVariable("POWOS_SHELL_DIR")
                                                                     : QStringLiteral("/usr/share/powos/shell");
    return {override, base};
}

ShellServer::ShellServer(Windows *windows, QObject *parent)
    : QWebEngineUrlSchemeHandler(parent)
    , m_windows(windows)
{
}

static QByteArray mimeOf(const QString &path)
{
    // .ts/.tsx are source: the page compiles them with Sucrase in its fetch hook, and the CONTENT TYPE is what tells
    // it to (index.html: a file already compiled - the phone's ShellCompiled.kt - comes as javascript and is run as
    // it is). Saying javascript here handed the page raw TSX and every module failed to parse, so the desktop could
    // not run from a checkout at all (POWOS_SHELL_DIR, ~/.config/powos/shell).
    const QString suffix = QFileInfo(path).suffix().toLower();
    if (suffix == QLatin1String("ts") || suffix == QLatin1String("tsx"))
        return "application/typescript";
    if (suffix == QLatin1String("js") || suffix == QLatin1String("mjs"))
        return "text/javascript";
    if (suffix == QLatin1String("css"))
        return "text/css";
    if (suffix == QLatin1String("html"))
        return "text/html";
    if (suffix == QLatin1String("json"))
        return "application/json";
    if (suffix == QLatin1String("svg"))
        return "image/svg+xml";
    return QMimeDatabase().mimeTypeForFile(path, QMimeDatabase::MatchExtension).name().toLatin1();
}

/** /_media/<id>: a media session's art, the picture the player named (media.cpp holds the ids it handed out). */
static void mediaArt(QWebEngineUrlRequestJob *job, const QString &id)
{
    const QString path = mediaArtFile(id);
    QFile file(path);
    if (path.isEmpty() || !file.open(QIODevice::ReadOnly))
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    auto *buffer = new QBuffer(job);
    buffer->setData(file.readAll());
    job->reply(mimeOf(path), buffer);
}

void ShellServer::requestStarted(QWebEngineUrlRequestJob *job)
{
    const QUrl url = job->requestUrl();
    if (url.host() == QLatin1String("icon"))
        return icon(job);
    if (url.host() != QLatin1String("shell"))
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    QString rel = QDir::cleanPath(url.path());
    if (rel.startsWith(QLatin1Char('/')))
        rel.remove(0, 1);
    if (rel.isEmpty())
        rel = QStringLiteral("index.html");
    if (rel.startsWith(QLatin1String("..")))
        return job->fail(QWebEngineUrlRequestJob::RequestDenied);
    if (rel.startsWith(QLatin1String("_app/")))
        return appFile(job, rel.mid(5));
    if (rel == QLatin1String("_font/symbols"))
        return symbols(job);
    if (rel == QLatin1String("_wallpaper"))
        return wallpaper(job);
    if (rel.startsWith(QLatin1String("_media/")))
        return mediaArt(job, rel.mid(7));
    for (const QString &root : shellRoots()) {
        QFile file(root + QLatin1Char('/') + rel);
        if (!file.open(QIODevice::ReadOnly))
            continue;
        auto *buffer = new QBuffer(job);
        buffer->setData(file.readAll());
        job->reply(mimeOf(rel), buffer);
        return;
    }
    job->fail(QWebEngineUrlRequestJob::UrlNotFound);
}

void ShellServer::appFile(QWebEngineUrlRequestJob *job, const QString &rest)
{
    // "<app id>/<path>": a file of an installed PowOS app's UI (powos app install: ~/.local/share/powos/apps/<id>/
    // current/ui), never outside it - as the phone's ShellHost.appFile.
    static const QRegularExpression appId(QStringLiteral("^[a-z0-9][a-z0-9._-]*$"));
    const QString id = rest.section(QLatin1Char('/'), 0, 0);
    const QString name = rest.section(QLatin1Char('/'), 1);
    if (!appId.match(id).hasMatch() || name.isEmpty())
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    const QString apps = qEnvironmentVariable("POWOS_APPS_DIR", QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation) + QStringLiteral("/powos/apps"));
    const QString ui = QDir(apps + QLatin1Char('/') + id + QStringLiteral("/current/ui")).canonicalPath();
    const QString path = QFileInfo(ui + QLatin1Char('/') + name).canonicalFilePath();
    QFile file(path);
    if (ui.isEmpty() || !path.startsWith(ui + QLatin1Char('/')) || !file.open(QIODevice::ReadOnly))
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    auto *buffer = new QBuffer(job);
    buffer->setData(file.readAll());
    job->reply(mimeOf(name), buffer);
}

/**
 * Plasma's Image= is a picture or a wallpaper package (a folder: contents/images/<W>x<H>.<ext>, e.g. the stock
 * /usr/share/wallpapers/Next/): the package's largest picture.
 */
static QString plasmaImage(const QString &path)
{
    const QFileInfo info(path);
    if (info.isFile())
        return info.absoluteFilePath();
    if (!info.isDir())
        return {};
    static const QRegularExpression size(QStringLiteral("^(\\d+)x(\\d+)$"));
    QString best;
    qint64 bestArea = -1;
    const QFileInfoList files = QDir(path + QStringLiteral("/contents/images")).entryInfoList(QDir::Files, QDir::Name);
    for (const QFileInfo &f : files) {
        const auto m = size.match(f.completeBaseName());
        const qint64 area = m.hasMatch() ? m.captured(1).toLongLong() * m.captured(2).toLongLong() : 0;
        if (area > bestArea) {
            bestArea = area;
            best = f.absoluteFilePath();
        }
    }
    return best;
}

QString desktopWallpaper()
{
    const QString state = QStandardPaths::writableLocation(QStandardPaths::GenericStateLocation);
    for (const QString &ext : {QStringLiteral("jpg"), QStringLiteral("png"), QStringLiteral("webp")}) {
        const QString own = state + QStringLiteral("/powos/desktop-wallpaper.") + ext;
        if (QFileInfo(own).isFile())
            return own;
    }
    const QString omarchy = QFileInfo(state + QStringLiteral("/omarchy/current/background")).canonicalFilePath();
    if (!omarchy.isEmpty() && QFileInfo(omarchy).isFile())
        return omarchy;
    // Plasma's own: the desktop containment's Image= (plasma-org.kde.plasma.desktop-appletsrc), a file or a package.
    QFile rc(QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation) + QStringLiteral("/plasma-org.kde.plasma.desktop-appletsrc"));
    if (rc.open(QIODevice::ReadOnly)) {
        static const QRegularExpression image(QStringLiteral("^Image=(?:file://)?(.+)$"), QRegularExpression::MultilineOption);
        const auto m = image.match(QString::fromUtf8(rc.readAll()));
        if (m.hasMatch())
            return plasmaImage(m.captured(1).trimmed());
    }
    return {};
}

/** Picture formats the page's Chromium decodes itself: those files go to it as they are. */
static bool webPicture(const QString &path)
{
    static const QStringList web{QStringLiteral("jpg"), QStringLiteral("jpeg"), QStringLiteral("png"), QStringLiteral("webp"),
                                 QStringLiteral("gif"), QStringLiteral("bmp")};
    return web.contains(QFileInfo(path).suffix().toLower());
}

/**
 * Any other picture Qt reads (its image plugins: KImageFormats' JPEG XL - Bazzite/Fedora's default Plasma wallpaper
 * is a .jxl -, AVIF, HEIF...) as a JPEG, decoded once per file and mtime. Chromium decodes none of those: the
 * page's wallpaper layer kept the theme's grey over the whole desktop (the user, 12-14 on .58). Empty: unreadable.
 */
static QByteArray transcoded(const QString &path)
{
    static QMutex lock;
    static QString cachedFor;
    static QByteArray cached;
    const QString key = path + QLatin1Char('|') + QString::number(QFileInfo(path).lastModified().toMSecsSinceEpoch());
    QMutexLocker locked(&lock);
    if (key == cachedFor)
        return cached;
    QImageReader reader(path);
    reader.setAutoTransform(true);
    QImage picture = reader.read();
    QByteArray jpeg;
    if (picture.isNull()) {
        qWarning("powos-shell wallpaper: can't read %s: %s", qPrintable(path), qPrintable(reader.errorString()));
    } else {
        QBuffer out(&jpeg);
        out.open(QIODevice::WriteOnly);
        picture.convertToFormat(QImage::Format_RGB888).save(&out, "JPG", 92);
    }
    cachedFor = key;
    cached = jpeg;
    return jpeg;
}

void ShellServer::wallpaper(QWebEngineUrlRequestJob *job)
{
    const QString path = desktopWallpaper();
    if (webPicture(path)) {
        QFile file(path);
        if (!file.open(QIODevice::ReadOnly))
            return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
        auto *buffer = new QBuffer(job);
        buffer->setData(file.readAll());
        return job->reply(mimeOf(file.fileName()), buffer);
    }
    if (path.isEmpty())
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    // Decoding a 5K JPEG XL takes a while: off the UI thread, the reply back on it (the job may be gone by then).
    QPointer<QWebEngineUrlRequestJob> pending(job);
    QThreadPool::globalInstance()->start([this, pending, path] {
        const QByteArray jpeg = transcoded(path);
        QMetaObject::invokeMethod(this, [pending, jpeg] {
            if (!pending)
                return;
            if (jpeg.isEmpty())
                return pending->fail(QWebEngineUrlRequestJob::UrlNotFound);
            auto *buffer = new QBuffer(pending);
            buffer->setData(jpeg);
            pending->reply("image/jpeg", buffer);
        });
    });
}

void ShellServer::symbols(QWebEngineUrlRequestJob *job)
{
    // The terminals' icon glyphs (ui/terminal.tsx loads "/_font/symbols": Nerd Font's symbols, the phone's
    // res/font/nerd_symbols.ttf): the system's, found once through fontconfig.
    static const QString path = [] {
        QProcess fc;
        fc.start(QStringLiteral("fc-match"), {QStringLiteral("-f"), QStringLiteral("%{file}"), QStringLiteral("Symbols Nerd Font")});
        fc.waitForFinished(3000);
        const QString file = QString::fromLocal8Bit(fc.readAllStandardOutput()).trimmed();
        return file.contains(QLatin1String("Nerd"), Qt::CaseInsensitive) ? file : QString();
    }();
    QFile file(path);
    if (path.isEmpty() || !file.open(QIODevice::ReadOnly))
        return job->fail(QWebEngineUrlRequestJob::UrlNotFound);
    auto *buffer = new QBuffer(job);
    buffer->setData(file.readAll());
    job->reply("font/ttf", buffer);
}

/** [name]'s own file in the icon theme's folders or any data dir's hicolor, drawn at [size]; null when there is none. */
static QPixmap iconFile(const QString &name, int size)
{
    QStringList roots;
    const QStringList themes{QIcon::themeName(), QStringLiteral("breeze"), QStringLiteral("hicolor")};
    for (const QString &base : QIcon::themeSearchPaths())
        for (const QString &theme : themes)
            roots << base + QLatin1Char('/') + theme;
    for (const QString &data : QStandardPaths::standardLocations(QStandardPaths::GenericDataLocation))
        roots << data + QStringLiteral("/icons/hicolor");
    QString best;
    int bestSize = -1;
    for (const QString &root : std::as_const(roots)) {
        QDirIterator it(root, {name + QStringLiteral(".svg"), name + QStringLiteral(".png")}, QDir::Files, QDirIterator::Subdirectories);
        while (it.hasNext()) {
            const QString file = it.next();
            // "scalable" beats any size; else the largest "NN" or "NNxNN" folder on the way.
            const QRegularExpressionMatch m = QRegularExpression(QStringLiteral("/(\\d+)(?:x\\d+)?/")).match(file);
            const int s = file.contains(QLatin1String("/scalable/")) ? 100000 : m.hasMatch() ? m.captured(1).toInt() : 0;
            if (s > bestSize)
                bestSize = s, best = file;
        }
        if (!best.isEmpty())
            break;
    }
    return best.isEmpty() ? QPixmap() : QIcon(best).pixmap(size, size);
}

void ShellServer::icon(QWebEngineUrlRequestJob *job)
{
    const QUrl url = job->requestUrl();
    const QString path = url.path(QUrl::FullyDecoded).mid(1);
    const int size = qBound(16, QUrlQuery(url).queryItemValue(QStringLiteral("s")).toInt() ?: 64, 512);
    QIcon icon;
    if (path.startsWith(QLatin1String("_task/")))
        icon = m_windows->icon(path.mid(6));
    else if (QDir::isAbsolutePath(path))
        icon = QIcon(path);
    else
        icon = QIcon::fromTheme(path);
    if (icon.isNull() && !path.contains(QLatin1Char('/'))) {
        // An app's own icon outside the theme's lookup (Dolphin's org.kde.dolphin is only an SVG in hicolor's scalable
        // folder, which fromTheme missed): hicolor's sizes and /usr/share/pixmaps by file name, the largest first.
        for (const QString &dir : {QStringLiteral("/usr/share/icons/hicolor/scalable/apps"), QStringLiteral("/usr/share/icons/hicolor/512x512/apps"),
                                   QStringLiteral("/usr/share/icons/hicolor/256x256/apps"), QStringLiteral("/usr/share/icons/hicolor/128x128/apps"),
                                   QStringLiteral("/usr/share/icons/hicolor/64x64/apps"), QStringLiteral("/usr/share/icons/hicolor/48x48/apps"),
                                   QStringLiteral("/usr/share/pixmaps")}) {
            for (const QString &ext : {QStringLiteral(".svg"), QStringLiteral(".png")}) {
                if (QFileInfo(dir + QLatin1Char('/') + path + ext).isFile()) {
                    icon = QIcon(dir + QLatin1Char('/') + path + ext);
                    break;
                }
            }
            if (!icon.isNull())
                break;
        }
    }
    QPixmap pixmap = icon.isNull() ? QPixmap() : icon.pixmap(size, size);
    // Found but drawn empty (12-14: Konsole's utilities-terminal, debug-run, a flatpak's exported icon - a 0-byte PNG,
    // a blank launcher tile): the icon's own file, from the theme's folders and every data dir's hicolor (flatpak's
    // exports are only in XDG_DATA_DIRS), the largest first.
    if (pixmap.isNull() && !path.isEmpty() && !path.contains(QLatin1Char('/')))
        pixmap = iconFile(path, size);
    if (pixmap.isNull())
        pixmap = QIcon::fromTheme(QStringLiteral("application-x-executable")).pixmap(size, size);
    auto *buffer = new QBuffer(job);
    buffer->open(QIODevice::WriteOnly);
    pixmap.save(buffer, "PNG");
    buffer->close();
    job->reply("image/png", buffer);
}

// ---- watcher ----

Watcher::Watcher(const QStringList &roots, QObject *parent)
    : QObject(parent)
{
    for (const QString &root : roots) {
        QDir().mkpath(root);
        m_roots << QDir(root).canonicalPath();
    }
    for (const QString &root : std::as_const(m_roots))
        scan(root, false);
    connect(&m_fs, &QFileSystemWatcher::directoryChanged, this, [this](const QString &dir) { scan(dir, true); });
    connect(&m_fs, &QFileSystemWatcher::fileChanged, this, &Watcher::touched);
}

QString Watcher::relative(const QString &path) const
{
    for (const QString &root : m_roots)
        if (path.startsWith(root + QLatin1Char('/')))
            return path.mid(root.size() + 1);
    return path;
}

void Watcher::scan(const QString &dir, bool report)
{
    // Watches the folder and each file in it (an in-place write is a file event, a save-by-rename a folder event);
    // new folders are walked as they appear.
    if (!QFileInfo::exists(dir))
        return;
    m_fs.addPath(dir);
    const auto entries = QDir(dir).entryInfoList(QDir::Files | QDir::Dirs | QDir::NoDotAndDotDot | QDir::Hidden);
    for (const QFileInfo &entry : entries) {
        const QString path = entry.absoluteFilePath();
        if (entry.isDir()) {
            if (entry.fileName() == QLatin1String("node_modules") || entry.fileName() == QLatin1String(".git"))
                continue;
            if (!m_fs.directories().contains(path))
                scan(path, report);
            continue;
        }
        const QDateTime mtime = entry.lastModified();
        const auto known = m_mtimes.constFind(path);
        const bool fresh = known == m_mtimes.constEnd() || *known != mtime;
        m_mtimes.insert(path, mtime);
        if (!m_fs.files().contains(path))
            m_fs.addPath(path);
        if (report && fresh)
            Q_EMIT changed(relative(path));
    }
}

void Watcher::touched(const QString &file)
{
    if (!QFileInfo::exists(file))
        return; // removed or renamed over: its folder's event rescans it
    m_mtimes.insert(file, QFileInfo(file).lastModified());
    if (!m_fs.files().contains(file))
        m_fs.addPath(file);
    Q_EMIT changed(relative(file));
}
