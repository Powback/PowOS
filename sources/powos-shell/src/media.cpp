#include "media.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusObjectPath>
#include <QDBusVariant>
#include <QDateTime>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QProcess>
#include <QStandardPaths>
#include <QUrl>
#include <algorithm>

namespace {
const QString kBus = QStringLiteral("org.freedesktop.DBus");
const QString kBusPath = QStringLiteral("/org/freedesktop/DBus");
const QString kPath = QStringLiteral("/org/mpris/MediaPlayer2");
const QString kRoot = QStringLiteral("org.mpris.MediaPlayer2");
const QString kPlayer = QStringLiteral("org.mpris.MediaPlayer2.Player");
const QString kProps = QStringLiteral("org.freedesktop.DBus.Properties");
const QString kPrefix = QStringLiteral("org.mpris.MediaPlayer2.");
/** A player that doesn't answer this fast is one the shell doesn't wait for: the page asks on the UI thread. */
constexpr int kTimeoutMs = 300;
/** The cards show at most four (types.ts: one per app, playing first). */
constexpr int kMaxSessions = 4;
/** Remote art bigger than this is not art (a player naming a whole video, a redirect to a page). */
constexpr qint64 kMaxArtBytes = 8 * 1024 * 1024;

/** Monotonic ms, for the one thing MPRIS does not send: how long ago Position was read. */
qint64 nowMs()
{
    static QElapsedTimer since = [] {
        QElapsedTimer t;
        t.start();
        return t;
    }();
    return since.elapsed();
}

QDBusMessage ask(const QString &bus, const QString &path, const QString &interface, const QString &method, const QVariantList &args)
{
    QDBusMessage m = QDBusMessage::createMethodCall(bus, path, interface, method);
    m.setArguments(args);
    return QDBusConnection::sessionBus().call(m, QDBus::Block, kTimeoutMs);
}

/** The bus daemon itself (which names are on it, and who owns one): its own object, not a player's. */
QDBusMessage daemon(const QString &method, const QVariantList &args)
{
    return ask(kBus, kBusPath, kBus, method, args);
}

/** a{sv} and as come off the wire as QDBusArgument, not as the QVariant kinds they look like. */
QVariantMap mapOf(const QVariant &v)
{
    if (v.canConvert<QDBusArgument>()) {
        QVariantMap m;
        v.value<QDBusArgument>() >> m;
        return m;
    }
    return v.toMap();
}

QStringList stringsOf(const QVariant &v)
{
    if (v.canConvert<QDBusArgument>()) {
        QStringList l;
        v.value<QDBusArgument>() >> l;
        return l;
    }
    return v.canConvert<QStringList>() ? v.toStringList() : QStringList{v.toString()};
}

/** The Player interface's properties in one round trip (GetAll), demarshalled. */
QVariantMap allProps(const QString &bus, const QString &interface)
{
    const QDBusMessage reply = ask(bus, kPath, kProps, QStringLiteral("GetAll"), {interface});
    if (reply.type() != QDBusMessage::ReplyMessage || reply.arguments().isEmpty())
        return {};
    return mapOf(reply.arguments().constFirst());
}

/** Whether a player plays: the one property every list here is ordered by. */
bool isPlaying(const QVariantMap &props)
{
    return props.value(QStringLiteral("PlaybackStatus")).toString() == QLatin1String("Playing");
}

/** The art ids handed to the page, each to the file it stands for: the page can only ask for one of these. */
QHash<QString, QString> &artFiles()
{
    static QHash<QString, QString> files;
    return files;
}

/**
 * Where a picture may come from. A player names its own art file and the shell serves it to the page as it is, so the
 * set is the user's own files and what a packaged app ships - never a path a player made up outside them.
 */
bool artAllowed(const QString &path)
{
    const QStringList roots{QDir::homePath(), QStringLiteral("/tmp"), QStringLiteral("/usr/share"), QStringLiteral("/var/tmp"),
                            qEnvironmentVariable("XDG_RUNTIME_DIR", QStringLiteral("/run/user"))};
    return std::any_of(roots.cbegin(), roots.cend(), [&](const QString &root) { return path.startsWith(root + QLatin1Char('/')); });
}

QString hashOf(const QString &text)
{
    return QString::fromLatin1(QCryptographicHash::hash(text.toUtf8(), QCryptographicHash::Sha1).toHex().left(20));
}

QString artCacheDir()
{
    return QStandardPaths::writableLocation(QStandardPaths::CacheLocation) + QStringLiteral("/media-art");
}

/** An art file under an id the page can ask for ("<hash>", with the file's mtime in it: a new cover is a new id). */
QString registerArt(const QString &path)
{
    const QFileInfo info(path);
    if (!info.isFile() || !info.isReadable() || !artAllowed(info.absoluteFilePath()))
        return {};
    const QString id = hashOf(info.absoluteFilePath() + QLatin1Char('|') + QString::number(info.lastModified().toMSecsSinceEpoch()));
    artFiles().insert(id, info.absoluteFilePath());
    return id;
}
}

QString mediaArtFile(const QString &id)
{
    const QString path = artFiles().value(id);
    return QFileInfo(path).isReadable() ? path : QString();
}

Media *Media::instance()
{
    static Media *one = nullptr;
    if (!one)
        one = new Media(qApp);
    return one;
}

Media::Media(QObject *parent)
    : QObject(parent)
{
    m_coalesce.setSingleShot(true);
    m_coalesce.setInterval(50);
    connect(&m_coalesce, &QTimer::timeout, this, &Media::publish);
    // MPRIS Position is read, never sent: while something plays the page gets it once a second, which is the tick
    // ui/media.tsx's seek line glides between. It is the only poll here, and it does not start until a page has asked
    // for the state once (retick): until then, and whenever nothing plays, this service makes no bus calls at all.
    m_tick.setInterval(1000);
    connect(&m_tick, &QTimer::timeout, this, &Media::publish);

    QDBusConnection bus = QDBusConnection::sessionBus();
    bus.connect(kBus, kBusPath, kBus, QStringLiteral("NameOwnerChanged"), this, SLOT(nameOwnerChanged(QString, QString, QString)));
    // One match rule for every player: /org/mpris/MediaPlayer2 is theirs alone, and the message says who sent it.
    bus.connect(QString(), kPath, kProps, QStringLiteral("PropertiesChanged"), this, SLOT(playerChanged(QDBusMessage)));

    const QDBusMessage names = daemon(QStringLiteral("ListNames"), {});
    if (names.type() == QDBusMessage::ReplyMessage && !names.arguments().isEmpty())
        for (const QString &name : names.arguments().constFirst().toStringList())
            if (name.startsWith(kPrefix))
                add(name);
}

void Media::nameOwnerChanged(const QString &name, const QString &oldOwner, const QString &newOwner)
{
    if (!name.startsWith(kPrefix))
        return;
    if (!oldOwner.isEmpty())
        m_owners.remove(oldOwner);
    if (newOwner.isEmpty())
        remove(name);
    else
        add(name);
    m_coalesce.start();
}

void Media::add(const QString &bus)
{
    remove(bus);
    Player p;
    p.bus = bus;
    p.key = bus.mid(kPrefix.size());
    p.active = ++m_stamp;
    read(p);
    if (p.props.isEmpty())
        return; // on the bus but not answering its Player interface: nothing to show
    m_players.append(p);
    const QDBusMessage owner = daemon(QStringLiteral("GetNameOwner"), {bus});
    if (owner.type() == QDBusMessage::ReplyMessage && !owner.arguments().isEmpty())
        m_owners.insert(owner.arguments().constFirst().toString(), bus);
    retick();
}

void Media::remove(const QString &bus)
{
    m_players.removeIf([&](const Player &p) { return p.bus == bus; });
    retick();
}

void Media::read(Player &p)
{
    p.props = allProps(p.bus, kPlayer);
    p.app = allProps(p.bus, kRoot).value(QStringLiteral("Identity")).toString();
    if (p.app.isEmpty())
        p.app = p.key.section(QLatin1Char('.'), 0, 0);
    p.position = p.props.value(QStringLiteral("Position")).toLongLong();
    p.positionAt = nowMs();
    if (!isPlaying(p.props))
        p.pausedAt = QDateTime::currentMSecsSinceEpoch();
}

void Media::playerChanged(const QDBusMessage &message)
{
    const QString bus = m_owners.value(message.service());
    if (bus.isEmpty() || message.arguments().value(0).toString() != kPlayer)
        return;
    const QVariantMap changed = mapOf(message.arguments().value(1));
    for (Player &p : m_players) {
        if (p.bus != bus)
            continue;
        const bool wasPlaying = isPlaying(p.props);
        for (auto it = changed.cbegin(); it != changed.cend(); ++it)
            p.props.insert(it.key(), it.value());
        if (changed.contains(QStringLiteral("Position")) || changed.contains(QStringLiteral("Metadata"))) {
            p.position = p.props.value(QStringLiteral("Position")).toLongLong();
            p.positionAt = nowMs();
        }
        const bool playing = isPlaying(p.props);
        if (playing != wasPlaying) {
            // The shown session is whichever started playing last: the same pick Plasma's multiplexer makes.
            p.pausedAt = playing ? 0 : QDateTime::currentMSecsSinceEpoch();
            if (playing)
                p.active = ++m_stamp;
        }
    }
    retick();
    m_coalesce.start();
}

QString Media::art(const QString &url)
{
    if (url.isEmpty())
        return {};
    const QUrl parsed(url);
    if (parsed.isLocalFile())
        return registerArt(parsed.toLocalFile());
    if (parsed.scheme() != QLatin1String("http") && parsed.scheme() != QLatin1String("https"))
        return {};
    // A browser's cover art is usually a URL, not a file. It is fetched once into the shell's cache and the page is
    // told again when it lands ("media.changed"), so a card never waits on the network for its picture.
    const QString file = artCacheDir() + QLatin1Char('/') + hashOf(url);
    if (QFileInfo(file).isFile())
        return registerArt(file);
    fetch(url, file, hashOf(url));
    return {};
}

void Media::fetch(const QString &url, const QString &file, const QString &id)
{
    if (m_fetching.contains(id))
        return;
    m_fetching.append(id);
    if (!m_net)
        m_net = new QNetworkAccessManager(this);
    QNetworkRequest request{QUrl(url)};
    request.setTransferTimeout(5000);
    QNetworkReply *reply = m_net->get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply, file, id] {
        reply->deleteLater();
        m_fetching.removeAll(id);
        const QByteArray body = reply->readAll();
        if (reply->error() != QNetworkReply::NoError || body.isEmpty() || body.size() > kMaxArtBytes)
            return;
        QDir().mkpath(artCacheDir());
        QFile out(file);
        if (!out.open(QIODevice::WriteOnly))
            return;
        out.write(body);
        out.close();
        publish();
    });
}

QJsonObject Media::session(Player &p)
{
    const QVariantMap meta = mapOf(p.props.value(QStringLiteral("Metadata")));
    const bool playing = isPlaying(p.props);
    if (playing && nowMs() - p.positionAt > 900) {
        const QDBusMessage reply = ask(p.bus, kPath, kProps, QStringLiteral("Get"), {kPlayer, QStringLiteral("Position")});
        if (reply.type() == QDBusMessage::ReplyMessage && !reply.arguments().isEmpty())
            p.position = reply.arguments().constFirst().value<QDBusVariant>().variant().toLongLong();
        p.positionAt = nowMs();
    }
    const qint64 length = meta.value(QStringLiteral("mpris:length")).toLongLong();
    const QStringList artists = stringsOf(meta.value(QStringLiteral("xesam:artist")));
    const QString artId = art(meta.value(QStringLiteral("mpris:artUrl")).toString());
    QJsonObject out{{QStringLiteral("available"), true},
                    {QStringLiteral("playing"), playing},
                    {QStringLiteral("title"), meta.value(QStringLiteral("xesam:title")).toString()},
                    {QStringLiteral("artist"), artists.join(QStringLiteral(", "))},
                    {QStringLiteral("album"), meta.value(QStringLiteral("xesam:album")).toString()},
                    {QStringLiteral("app"), p.app},
                    {QStringLiteral("package"), p.key},
                    {QStringLiteral("position"), double(p.position) / 1e6},
                    {QStringLiteral("duration"), length > 0 ? QJsonValue(double(length) / 1e6) : QJsonValue::Null},
                    {QStringLiteral("art"), artId.isEmpty() ? QJsonValue::Null : QJsonValue(artId)},
                    {QStringLiteral("seekable"), p.props.value(QStringLiteral("CanSeek")).toBool()},
                    {QStringLiteral("canNext"), p.props.value(QStringLiteral("CanGoNext")).toBool()},
                    {QStringLiteral("canPrevious"), p.props.value(QStringLiteral("CanGoPrevious")).toBool()},
                    // MPRIS has no CustomAction and no output of its own: the cards draw neither (types.ts).
                    {QStringLiteral("actions"), QJsonArray{}},
                    {QStringLiteral("output"), QJsonValue::Null}};
    out.insert(QStringLiteral("idle"), playing || !p.pausedAt ? QJsonValue::Null
                                                              : QJsonValue(double(QDateTime::currentMSecsSinceEpoch() - p.pausedAt) / 1000.0));
    return out;
}

QJsonObject Media::state()
{
    m_asked = true;
    // Playing first, then whichever was last playing: the top of this list is the session the cards show first.
    QList<int> order;
    for (int i = 0; i < m_players.size(); ++i)
        order.append(i);
    std::sort(order.begin(), order.end(), [this](int a, int b) { return before(m_players[a], m_players[b]); });
    QJsonArray sessions;
    for (int i : std::as_const(order)) {
        QJsonObject one = session(m_players[i]);
        // A player with no track (a browser with no tab playing, mpris-proxy with no phone) is not a card.
        if (one.value(QStringLiteral("title")).toString().isEmpty())
            continue;
        sessions.append(one);
        if (sessions.size() == kMaxSessions)
            break;
    }
    retick();
    if (sessions.isEmpty())
        return QJsonObject{{QStringLiteral("available"), false}, {QStringLiteral("playing"), false}};
    // The newest shape and the older one at once: sessions[] for the cards, the first session's fields on top for
    // anything that still reads one session (types.ts MediaState).
    QJsonObject out = sessions.constBegin()->toObject();
    out.insert(QStringLiteral("sessions"), sessions);
    return out;
}

bool Media::before(const Player &a, const Player &b)
{
    return isPlaying(a.props) != isPlaying(b.props) ? isPlaying(a.props) : a.active > b.active;
}

void Media::publish()
{
    const QJsonObject now = state();
    if (now == m_sent)
        return; // a player that re-sends the same properties (several do) is not an event
    m_sent = now;
    Q_EMIT changed(now);
}

void Media::retick()
{
    const bool plays = std::any_of(m_players.cbegin(), m_players.cend(), [](const Player &p) {
        return isPlaying(p.props);
    });
    // Nothing asked for the state yet (no card on screen on this host): no timer, no bus traffic.
    if (m_asked && plays && !m_tick.isActive())
        m_tick.start();
    else if ((!plays || !m_asked) && m_tick.isActive())
        m_tick.stop();
}

Media::Player *Media::find(const QString &pkg)
{
    for (Player &p : m_players)
        if (p.key == pkg)
            return &p;
    if (!pkg.isEmpty())
        return nullptr;
    // No package named: the session the cards show on top, by the same order state() lists them in - a control with
    // no package once went to whichever player the bus happened to name first, not the one on the card.
    Player *shown = nullptr;
    for (Player &p : m_players)
        if (!shown || before(p, *shown))
            shown = &p;
    return shown;
}

void Media::control(const QString &command, const QString &pkg)
{
    Player *p = find(pkg);
    if (!p)
        return;
    static const QHash<QString, QString> methods{{QStringLiteral("toggle"), QStringLiteral("PlayPause")},
                                                 {QStringLiteral("play"), QStringLiteral("Play")},
                                                 {QStringLiteral("pause"), QStringLiteral("Pause")},
                                                 {QStringLiteral("next"), QStringLiteral("Next")},
                                                 {QStringLiteral("previous"), QStringLiteral("Previous")}};
    // "open" is the player's own window on a desktop: MPRIS Raise, the same thing Plasma's task manager does.
    if (command == QLatin1String("open"))
        ask(p->bus, kPath, kRoot, QStringLiteral("Raise"), {});
    else if (methods.contains(command))
        ask(p->bus, kPath, kPlayer, methods.value(command), {});
    // "custom:*" has no MPRIS equivalent (the cards draw no custom actions here): nothing to do, nothing to fail.
}

void Media::seek(const QString &pkg, double seconds)
{
    Player *p = find(pkg);
    if (!p || !p->props.value(QStringLiteral("CanSeek")).toBool())
        return;
    // SetPosition takes the track it is about, so a late seek cannot land on the next song.
    const QVariantMap meta = mapOf(p->props.value(QStringLiteral("Metadata")));
    const QVariant id = meta.value(QStringLiteral("mpris:trackid"));
    const QString track = id.canConvert<QDBusObjectPath>() ? id.value<QDBusObjectPath>().path() : id.toString();
    ask(p->bus, kPath, kPlayer, QStringLiteral("SetPosition"),
        {QVariant::fromValue(QDBusObjectPath(track.isEmpty() ? QStringLiteral("/org/mpris/MediaPlayer2/TrackList/NoTrack") : track)),
         qint64(seconds * 1e6)});
    p->position = qint64(seconds * 1e6);
    p->positionAt = nowMs();
    m_coalesce.start();
}

bool Media::output()
{
    const QString settings = QStandardPaths::findExecutable(QStringLiteral("kcmshell6"));
    if (settings.isEmpty())
        return false;
    return QProcess::startDetached(settings, {QStringLiteral("kcm_pulseaudio")});
}
