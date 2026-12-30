#include "desktops.h"
#include "services.h"

#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusVariant>
#include <QFile>
#include <QJsonObject>
#include <QStandardPaths>
#include <algorithm>

namespace {
const QString kService = QStringLiteral("org.kde.KWin");
const QString kPath = QStringLiteral("/VirtualDesktopManager");
const QString kInterface = QStringLiteral("org.kde.KWin.VirtualDesktopManager");

QDBusMessage call(const QString &interface, const QString &method, const QVariantList &args)
{
    QDBusMessage m = QDBusMessage::createMethodCall(kService, kPath, interface, method);
    m.setArguments(args);
    return QDBusConnection::sessionBus().call(m);
}

/**
 * One of KWin's properties. NOT named `property`: Desktops is a QObject, so inside its own methods an unqualified
 * property("current") binds to QObject::property - the member hides this namespace-scope function, and it answers with
 * an invalid QVariant for a name Qt knows nothing about. That is what every read here did until 12-30: fetch() came
 * back empty on every session, every current() was "", and ensure() read "no desktops" and created a fresh "Page 1"
 * at position 0 each time the shell started (25 virtual desktops on the dev box, 23 of them ours).
 */
QVariant kwinProperty(const QString &name)
{
    const QDBusMessage reply = call(QStringLiteral("org.freedesktop.DBus.Properties"), QStringLiteral("Get"), {kInterface, name});
    if (reply.type() != QDBusMessage::ReplyMessage || reply.arguments().isEmpty())
        return {};
    return reply.arguments().first().value<QDBusVariant>().variant();
}
}

bool desktopMode()
{
    if (qEnvironmentVariable("POWOS_DESKTOP_MODE") == QLatin1String("1"))
        return true;
    // The switch powos-desktop-shell writes (an empty file: it exists while desktop mode is on). Not cached: the
    // session passes POWOS_DESKTOP_MODE=0 to a shell started before the switch was flipped.
    return QFile::exists(QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation)
                         + QStringLiteral("/powos/desktop-mode"));
}

Desktops::Desktops(Windows *windows, QObject *parent)
    : QObject(parent)
    , m_windows(windows)
{
    auto bus = QDBusConnection::sessionBus();
    bus.connect(kService, kPath, kInterface, QStringLiteral("currentChanged"), this, SLOT(kwinCurrentChanged(QString)));
    // The set itself changed. Slots without arguments: the created/removed signals carry KWin's own (iss) struct,
    // which this process has no metatype for - with nothing to demarshall QtDBus delivers them all the same.
    for (const char *signal : {"countChanged", "desktopCreated", "desktopRemoved", "desktopDataChanged"})
        bus.connect(kService, kPath, kInterface, QString::fromLatin1(signal), this, SLOT(kwinSetChanged()));
    m_coalesce.setSingleShot(true);
    m_coalesce.setInterval(50);
    connect(&m_coalesce, &QTimer::timeout, this, [this] { Q_EMIT changed(list()); });
    if (m_windows)
        m_windows->setDesktops(this);
}

QList<Desktops::Desktop> Desktops::fetch() const
{
    QList<Desktop> out;
    // desktops: KWin's DBusDesktopDataStruct {position, id, name}, read off the wire (no registered type). KWin's
    // INTROSPECTION says a(iss) and the wire carries a(uss) (checked with busctl on this box and on a nested KWin,
    // 12-30): the struct's uint is what arrives, and reading it as int gets an empty list back, which is the one
    // failure that used to end in created desktops (see ensure).
    const QVariant v = kwinProperty(QStringLiteral("desktops"));
    if (!v.canConvert<QDBusArgument>())
        return out;
    const QDBusArgument arg = v.value<QDBusArgument>();
    arg.beginArray();
    while (!arg.atEnd()) {
        Desktop d;
        arg.beginStructure();
        arg >> d.position >> d.id >> d.name;
        arg.endStructure();
        out << d;
    }
    arg.endArray();
    std::sort(out.begin(), out.end(), [](const Desktop &a, const Desktop &b) { return a.position < b.position; });
    return out;
}

QString Desktops::current() const
{
    return kwinProperty(QStringLiteral("current")).toString();
}

QJsonArray Desktops::list() const
{
    const QString now = current();
    const QList<Desktop> desktops = fetch();
    QJsonArray out;
    for (int i = 0; i < desktops.size(); ++i)
        out.append(QJsonObject{{QStringLiteral("id"), desktops[i].id},
                               {QStringLiteral("name"), desktops[i].name},
                               {QStringLiteral("index"), i},
                               {QStringLiteral("current"), desktops[i].id == now}});
    return out;
}

QString Desktops::idAt(int index) const
{
    const QList<Desktop> desktops = fetch();
    return index >= 0 && index < desktops.size() ? desktops[index].id : QString();
}

QHash<QString, int> Desktops::indexes() const
{
    const QList<Desktop> desktops = fetch();
    QHash<QString, int> out;
    out.reserve(desktops.size());
    for (int i = 0; i < desktops.size(); ++i)
        out.insert(desktops[i].id, i);
    return out;
}

bool Desktops::setCurrent(int index)
{
    const QList<Desktop> desktops = fetch();
    if (index < 0 || index >= desktops.size())
        return false;
    if (desktops[index].id == current())
        return true;
    const QDBusMessage reply = call(QStringLiteral("org.freedesktop.DBus.Properties"), QStringLiteral("Set"),
                                    {kInterface, QStringLiteral("current"), QVariant::fromValue(QDBusVariant(desktops[index].id))});
    return reply.type() == QDBusMessage::ReplyMessage;
}

QJsonArray Desktops::ensure(int count, bool create)
{
    const QList<Desktop> desktops = fetch();
    // Never create blind. An unanswered read looks like "no desktops", and KWin always has at least one - so an empty
    // list means KWin is not there (or not up yet), and creating against it adds one desktop EVERY try: the dev box
    // had 25 virtual desktops, 23 of them ours, all named "Page 1" and the user's two pushed to the end (12-30).
    if (!create || desktops.isEmpty())
        return list();
    for (int i = desktops.size(); i < count; ++i)
        call(kInterface, QStringLiteral("createDesktop"), {uint(i), QStringLiteral("Page %1").arg(i + 1)});
    return list();
}

void Desktops::kwinCurrentChanged(const QString &id)
{
    const QList<Desktop> desktops = fetch();
    for (int i = 0; i < desktops.size(); ++i)
        if (desktops[i].id == id)
            return Q_EMIT currentChanged(i);
}

void Desktops::kwinSetChanged()
{
    m_coalesce.start();
}
