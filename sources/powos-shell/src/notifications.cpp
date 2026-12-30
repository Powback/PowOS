#include "notifications.h"
#include "services.h"

#include <KService>
#include <QBuffer>
#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCall>
#include <QDBusPendingCallWatcher>
#include <QDBusServiceWatcher>
#include <QDateTime>
#include <QFileInfo>
#include <QImage>
#include <QJsonArray>
#include <QRegularExpression>
#include <qcoreapplication.h>

namespace {
const QString kService = QStringLiteral("org.freedesktop.Notifications");
const QString kPath = QStringLiteral("/org/freedesktop/Notifications");
const QString kManager = QStringLiteral("org.kde.NotificationManager");
const QString kWatcherPath = QStringLiteral("/NotificationWatcher");
/** A picture is sent inline as a data: URL, so it is bounded: scaled into this box, and dropped past this many bytes. */
constexpr int kPictureSide = 640;
constexpr int kPictureBytes = 512 * 1024;

/** Plasma's body markup (the spec's subset of HTML) as plain text, as the Python bridge's text() does. */
QString plainText(const QString &body)
{
    static const QRegularExpression br(QStringLiteral("<br\\s*/?>"), QRegularExpression::CaseInsensitiveOption);
    static const QRegularExpression tag(QStringLiteral("<[^>]+>"));
    QString out = body;
    out.replace(br, QStringLiteral("\n"));
    out.remove(tag);
    // The five entities the spec's markup escapes; & last, or "&amp;lt;" would come out as "<".
    out.replace(QLatin1String("&lt;"), QStringLiteral("<"));
    out.replace(QLatin1String("&gt;"), QStringLiteral(">"));
    out.replace(QLatin1String("&quot;"), QStringLiteral("\""));
    out.replace(QLatin1String("&apos;"), QStringLiteral("'"));
    out.replace(QLatin1String("&amp;"), QStringLiteral("&"));
    return out.trimmed();
}

/**
 * The "image-data" hint, (iiibiiay) off the wire (no registered type, as desktops.cpp reads KWin's a(uss)):
 * width, height, rowstride, has alpha, bits per sample, channels, the pixels.
 */
QImage imageData(const QVariant &value)
{
    if (!value.canConvert<QDBusArgument>())
        return {};
    int width = 0, height = 0, stride = 0, bits = 0, channels = 0;
    bool alpha = false;
    QByteArray pixels;
    // CONST, as desktops.cpp's read is: beginStructure() on a non-const QDBusArgument is the MARSHALLING one, and
    // libdbus aborts the process on the first field ("type struct 114 not a basic type"), seen 2026-12-30.
    const QDBusArgument arg = value.value<QDBusArgument>();
    arg.beginStructure();
    arg >> width >> height >> stride >> alpha >> bits >> channels >> pixels;
    arg.endStructure();
    const QImage::Format format = alpha ? QImage::Format_RGBA8888 : QImage::Format_RGB888;
    if (width <= 0 || height <= 0 || bits != 8 || channels != (alpha ? 4 : 3) || stride < width * channels
        || qint64(stride) * (height - 1) + qint64(width) * channels > pixels.size())
        return {};
    // The QImage borrows the QByteArray's bytes: copy() before `pixels` goes out of scope.
    return QImage(reinterpret_cast<const uchar *>(pixels.constData()), width, height, stride, format).copy();
}

/** A picture for the card: a data: URL (the page's origin serves no file of ours), or empty. */
QString pictureUrl(const QImage &picture)
{
    if (picture.isNull())
        return {};
    const QImage scaled = picture.width() > kPictureSide || picture.height() > kPictureSide
        ? picture.scaled(kPictureSide, kPictureSide, Qt::KeepAspectRatio, Qt::SmoothTransformation)
        : picture;
    QByteArray png;
    QBuffer out(&png);
    out.open(QIODevice::WriteOnly);
    if (!scaled.save(&out, "PNG") || png.size() > kPictureBytes)
        return {};
    return QStringLiteral("data:image/png;base64,") + QString::fromLatin1(png.toBase64());
}

/** hints["desktop-entry"] without its suffix: the app's desktop id, which is Apps::list's key without "l:". */
QString desktopEntry(const QVariantMap &hints)
{
    QString entry = hints.value(QStringLiteral("desktop-entry")).toString();
    if (entry.endsWith(QLatin1String(".desktop")))
        entry.chop(8);
    return entry;
}

/**
 * The card's icon: the app's own from its desktop entry (so a notification's icon is the same picture as that app's
 * tile), else what the sender gave - app_icon, or the "image-path" hint, which is where notify-send's -i lands and
 * is an icon name as often as a path (both work: powos://icon/ takes either).
 */
QJsonValue iconFor(const QVariantMap &hints, const QString &appIcon)
{
    const QString entry = desktopEntry(hints);
    if (!entry.isEmpty()) {
        const KService::Ptr service = KService::serviceByDesktopName(entry);
        if (service && !service->icon().isEmpty())
            return iconUrl(service->icon());
    }
    for (const QString &name : {appIcon, hints.value(QStringLiteral("image-path")).toString(),
                                hints.value(QStringLiteral("image_path")).toString()})
        if (!name.isEmpty())
            return iconUrl(name.startsWith(QLatin1String("file://")) ? QUrl(name).toLocalFile() : name);
    return QJsonValue::Null;
}
}

Notifications *Notifications::instance()
{
    static Notifications *one = nullptr;
    if (!one)
        one = new Notifications(qApp);
    return one;
}

Notifications::Notifications(QObject *parent)
    : QObject(parent)
{
    QDBusConnection bus = QDBusConnection::sessionBus();
    m_exported = bus.registerObject(kWatcherPath, this, QDBusConnection::ExportScriptableSlots);
    if (!m_exported) {
        qWarning().noquote() << "powos-shell: /NotificationWatcher not exported:" << bus.lastError().message();
        return;
    }
    // plasmashell restarting drops every watcher it held and starts its ids again from 1: register again, and throw
    // the old cards away first - their ids now name other notifications (the Python bridge's "reset").
    m_watch = new QDBusServiceWatcher(kService, bus, QDBusServiceWatcher::WatchForOwnerChange, this);
    connect(m_watch, &QDBusServiceWatcher::serviceOwnerChanged, this, &Notifications::serverOwnerChanged);
    registerWatcher();
}

void Notifications::registerWatcher()
{
    QDBusMessage message = QDBusMessage::createMethodCall(kService, kPath, kManager, QStringLiteral("RegisterWatcher"));
    auto *call = new QDBusPendingCallWatcher(QDBusConnection::sessionBus().asyncCall(message), this);
    connect(call, &QDBusPendingCallWatcher::finished, this, [this](QDBusPendingCallWatcher *done) {
        done->deleteLater();
        // No notification server, or one without Plasma's watcher extension (GNOME's, dunst): the page's panel gets
        // available false and shows nothing, rather than an error. Said once, at start, so a desktop that has no
        // notifications in its shade says why.
        if (done->isError()) {
            qWarning().noquote() << "powos-shell: no notification watcher:" << done->error().message();
            return;
        }
        m_available = true;
        publish();
    });
}

void Notifications::serverOwnerChanged(const QString &, const QString &, const QString &newOwner)
{
    m_available = false;
    m_items.clear();
    publish();
    if (!newOwner.isEmpty())
        registerWatcher();
}

int Notifications::find(const QString &key) const
{
    if (!key.startsWith(QLatin1String("plasma:")))
        return -1;
    const uint id = key.mid(7).toUInt();
    for (int i = 0; i < m_items.size(); ++i)
        if (m_items[i].id == id)
            return i;
    return -1;
}

void Notifications::Notify(uint id, const QString &app, uint replaces, const QString &icon, const QString &summary,
                           const QString &body, const QStringList &actions, const QVariantMap &hints, int timeout)
{
    Q_UNUSED(timeout)
    Item item;
    item.id = id;
    item.resident = hints.value(QStringLiteral("resident")).toBool();
    // The action list is key, label, key, label...; the "default" one is the card's tap, not a button of its own.
    QJsonArray buttons;
    for (int i = 0; i + 1 < actions.size(); i += 2) {
        if (actions[i] == QLatin1String("default")) {
            item.hasDefault = true;
            continue;
        }
        item.keys << actions[i];
        buttons.append(QJsonObject{{QStringLiteral("title"), actions[i + 1]},
                                   // Plasma's server advertises "inline-reply", and an app that takes one says so with
                                   // this action key; sending the typed text back needs a server method that does not
                                   // exist yet, so the card offers the field and types.ts's [text] goes nowhere.
                                   {QStringLiteral("input"), actions[i] == QLatin1String("inline-reply")}});
    }
    const QString entry = desktopEntry(hints);
    const QString displayName = hints.value(QStringLiteral("x-kde-display-appname")).toString();
    const QString picture = pictureUrl(imageData(hints.value(QStringLiteral("image-data")).isValid()
                                                     ? hints.value(QStringLiteral("image-data"))
                                                     : hints.value(QStringLiteral("image_data"))));
    item.card = QJsonObject{
        {QStringLiteral("key"), QStringLiteral("plasma:") + QString::number(id)},
        {QStringLiteral("app"), displayName.isEmpty() ? app : displayName},
        {QStringLiteral("icon"), iconFor(hints, icon)},
        {QStringLiteral("title"), plainText(summary)},
        {QStringLiteral("text"), plainText(body)},
        {QStringLiteral("time"), QDateTime::currentSecsSinceEpoch()},
        // Resident ones (Plasma's media controls) are the only ones a clear leaves alone, as in Plasma's own list.
        {QStringLiteral("clearable"), !item.resident},
        {QStringLiteral("profile"), QJsonValue::Null},
        {QStringLiteral("group"), QJsonValue::Null},
        {QStringLiteral("tappable"), item.hasDefault},
        // "urgency" 0 is low: Android's silent, which apps/notifdots.ts counts as no dot either.
        {QStringLiteral("dot"), hints.value(QStringLiteral("urgency"), 1).toUInt() > 0},
    };
    if (!buttons.isEmpty())
        item.card.insert(QStringLiteral("actions"), buttons);
    if (!entry.isEmpty())
        item.card.insert(QStringLiteral("pkg"), QStringLiteral("l:") + entry);
    if (hints.contains(QStringLiteral("category")))
        item.card.insert(QStringLiteral("category"), hints.value(QStringLiteral("category")).toString());
    if (!picture.isEmpty())
        item.card.insert(QStringLiteral("picture"), picture);
    // An update keeps its place in the list (a download's progress must not jump to the end on every percent).
    const int at = find(item.card.value(QStringLiteral("key")).toString());
    const int was = replaces ? find(QStringLiteral("plasma:") + QString::number(replaces)) : -1;
    if (at >= 0)
        m_items[at] = item;
    else if (was >= 0)
        m_items[was] = item;
    else
        m_items << item;
    publish();
}

void Notifications::CloseNotification(uint id)
{
    const int at = find(QStringLiteral("plasma:") + QString::number(id));
    if (at < 0)
        return;
    m_items.removeAt(at);
    publish();
}

void Notifications::invoke(uint id, const QString &key)
{
    QDBusMessage message = QDBusMessage::createMethodCall(kService, kPath, kManager, QStringLiteral("InvokeAction"));
    message.setArguments({id, key});
    QDBusConnection::sessionBus().asyncCall(message);
}

void Notifications::close(uint id)
{
    QDBusMessage message = QDBusMessage::createMethodCall(kService, kPath, kService, QStringLiteral("CloseNotification"));
    message.setArguments({id});
    QDBusConnection::sessionBus().asyncCall(message);
}

QJsonObject Notifications::list() const
{
    QJsonArray items;
    for (const Item &item : m_items)
        items.append(item.card);
    // snooze: Plasma's server has none and a timer of our own would hide a card the applet still shows - the cards
    // leave Snooze out rather than promise something the system does not do.
    return QJsonObject{{QStringLiteral("available"), m_available}, {QStringLiteral("snooze"), false},
                       {QStringLiteral("items"), items}};
}

void Notifications::publish()
{
    Q_EMIT changed(list());
}

bool Notifications::open(const QString &key)
{
    const int at = find(key);
    if (at < 0 || !m_items[at].hasDefault)
        return false;
    const Item item = m_items[at];
    invoke(item.id, QStringLiteral("default"));
    if (!item.resident)
        dismiss(key);
    return true;
}

bool Notifications::action(const QString &key, int index)
{
    const int at = find(key);
    if (at < 0 || index < 0 || index >= m_items[at].keys.size())
        return false;
    const Item item = m_items[at];
    invoke(item.id, item.keys[index]);
    if (!item.resident)
        dismiss(key);
    return true;
}

bool Notifications::dismiss(const QString &key)
{
    const int at = find(key);
    if (at < 0)
        return false;
    // Closed here as well as on the bus: the server calls our CloseNotification back, but the card must leave the
    // list in the frame the finger let go of it, not a round trip later.
    const uint id = m_items[at].id;
    m_items.removeAt(at);
    close(id);
    publish();
    return true;
}

void Notifications::clearAll()
{
    for (int i = m_items.size() - 1; i >= 0; --i) {
        if (m_items[i].resident)
            continue;
        close(m_items[i].id);
        m_items.removeAt(i);
    }
    publish();
}
