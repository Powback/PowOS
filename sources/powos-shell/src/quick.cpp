#include "quick.h"

#include "audio.h"

#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusObjectPath>
#include <QDBusVariant>
#include <QProcess>
#include <QRegularExpression>
#include <QSettings>
#include <QStandardPaths>
#include <QStringList>
#include <stdexcept>

namespace {
const QLatin1String kNm("org.freedesktop.NetworkManager");
const QLatin1String kNmPath("/org/freedesktop/NetworkManager");
const QLatin1String kBluez("org.bluez");
const QLatin1String kProfiles("net.hadess.PowerProfiles");
const QLatin1String kProfilesPath("/net/hadess/PowerProfiles");
const QLatin1String kNotify("org.freedesktop.Notifications");
const QLatin1String kNotifyPath("/org/freedesktop/Notifications");
const QLatin1String kNight("org.kde.KWin.NightLight");
const QLatin1String kNightPath("/org/kde/KWin/NightLight");
const QLatin1String kBright("org.kde.ScreenBrightness");
const QLatin1String kBrightPath("/org/kde/ScreenBrightness");
const QLatin1String kProps("org.freedesktop.DBus.Properties");

/** One property. An invalid QVariant means the service, the object or the property is not there - never a value. */
QVariant prop(const QDBusConnection &bus, const QString &service, const QString &path, const QString &iface, const QString &name)
{
    QDBusMessage ask = QDBusMessage::createMethodCall(service, path, kProps, QStringLiteral("Get"));
    ask << iface << name;
    const QDBusMessage got = bus.call(ask, QDBus::Block, 1500);
    if (got.type() != QDBusMessage::ReplyMessage || got.arguments().isEmpty())
        return {};
    return got.arguments().constFirst().value<QDBusVariant>().variant();
}

/** A property written. False: the service refused it (polkit, read-only, gone) - the caller tells the page so. */
bool setProp(const QDBusConnection &bus, const QString &service, const QString &path, const QString &iface, const QString &name, const QVariant &value)
{
    QDBusMessage ask = QDBusMessage::createMethodCall(service, path, kProps, QStringLiteral("Set"));
    ask << iface << name << QVariant::fromValue(QDBusVariant(value));
    return bus.call(ask, QDBus::Block, 4000).type() == QDBusMessage::ReplyMessage;
}

/**
 * A list of object paths ("ao") as plain strings. QVariant::toStringList() answers an EMPTY list for one: a property
 * carries it as a QDBusArgument to demarshal, a method reply as QList<QDBusObjectPath>, and neither is a QStringList.
 * That silence is what left this box - which has a Wi-Fi card - with no Wi-Fi tile at all the first time (seen on
 * the offscreen host, 12-30).
 */
QStringList paths(const QVariant &value)
{
    QStringList out;
    if (value.canConvert<QDBusArgument>()) {
        const QDBusArgument arg = value.value<QDBusArgument>();
        arg.beginArray();
        while (!arg.atEnd()) {
            QDBusObjectPath one;
            arg >> one;
            out << one.path();
        }
        arg.endArray();
        return out;
    }
    const auto list = value.value<QList<QDBusObjectPath>>();
    for (const QDBusObjectPath &one : list)
        out << one.path();
    return out;
}

/** A method called, its reply (an ErrorMessage when it refused). */
QDBusMessage invoke(const QDBusConnection &bus, const QString &service, const QString &path, const QString &iface, const QString &method,
                    const QVariantList &args = {})
{
    QDBusMessage ask = QDBusMessage::createMethodCall(service, path, iface, method);
    ask.setArguments(args);
    return bus.call(ask, QDBus::Block, 4000);
}

/**
 * An object's children, by their node names. Introspection rather than ObjectManager on purpose: BlueZ's
 * GetManagedObjects answers a{oa{sa{sv}}}, three nested demarshals for the one thing wanted here - which hci and
 * which devices hang off it.
 */
QStringList childNodes(const QDBusConnection &bus, const QString &service, const QString &path)
{
    const QDBusMessage got = invoke(bus, service, path, QStringLiteral("org.freedesktop.DBus.Introspectable"), QStringLiteral("Introspect"));
    if (got.type() != QDBusMessage::ReplyMessage || got.arguments().isEmpty())
        return {};
    static const QRegularExpression node(QStringLiteral("<node name=\"([^\"]+)\""));
    QStringList names;
    auto it = node.globalMatch(got.arguments().constFirst().toString());
    while (it.hasNext())
        names << it.next().captured(1);
    return names;
}

/** A tile as QuickTile (types.ts). [on] null is an action or a page, not a switch. */
QJsonObject tile(const QString &id, const QString &label, const QVariant &on, const QString &detail = {})
{
    return QJsonObject{{QStringLiteral("id"), id},
                       {QStringLiteral("label"), label},
                       {QStringLiteral("on"), on.isValid() ? QJsonValue(on.toBool()) : QJsonValue::Null},
                       {QStringLiteral("detail"), detail.isEmpty() ? QJsonValue::Null : QJsonValue(detail)}};
}

/** Each tile's system settings module (`systemsettings <kcm>`), for a long press or a right click. */
QString kcmOf(const QString &id)
{
    static const QHash<QString, QString> pages{{QStringLiteral("wifi"), QStringLiteral("kcm_networkmanagement")},
                                               {QStringLiteral("airplane"), QStringLiteral("kcm_networkmanagement")},
                                               {QStringLiteral("bt"), QStringLiteral("kcm_bluetooth")},
                                               {QStringLiteral("dnd"), QStringLiteral("kcm_notifications")},
                                               {QStringLiteral("night"), QStringLiteral("kcm_nightlight")},
                                               {QStringLiteral("battery"), QStringLiteral("kcm_powerdevilprofilesconfig")},
                                               {QStringLiteral("brightness"), QStringLiteral("kcm_powerdevilprofilesconfig")},
                                               {QStringLiteral("volume"), QStringLiteral("kcm_pulseaudio")}};
    return pages.value(id);
}
}

Quick::Quick(Audio *audio, QObject *parent)
    : QObject(parent)
    , m_audio(audio)
{
    m_coalesce.setSingleShot(true);
    m_coalesce.setInterval(50);
    connect(&m_coalesce, &QTimer::timeout, this, [this] { Q_EMIT changed(state()); });
    connect(m_audio, &Audio::changed, this, &Quick::bump);
}

void Quick::bump()
{
    if (!m_coalesce.isActive())
        m_coalesce.start();
}

QJsonObject Quick::state()
{
    watch();
    const QVariant inhibited = prop(QDBusConnection::sessionBus(), kNotify, kNotifyPath, kNotify, QStringLiteral("Inhibited"));
    return QJsonObject{// No torch on a desktop: null, which is what the phone answers for a device without one.
                       {QStringLiteral("torch"), QJsonValue::Null},
                       {QStringLiteral("dnd"), inhibited.isValid() ? QJsonValue(inhibited.toBool()) : QJsonValue::Null},
                       {QStringLiteral("tiles"), tiles()},
                       // auto false, always: there is no ambient-light sensor on a PC, and caps() says so too.
                       {QStringLiteral("brightness"), QJsonObject{{QStringLiteral("value"), brightness()}, {QStringLiteral("auto"), false}}},
                       // The phone's ringer, read as mute: 0 silent, 2 ring. caps().ringer is false, so a desktop
                       // control center asks set("mute") instead of cycling three ways.
                       {QStringLiteral("volume"),
                        QJsonObject{{QStringLiteral("value"), m_audio->volume()}, {QStringLiteral("ringer"), m_audio->muted() ? 0 : 2}}}};
}

QJsonObject Quick::caps()
{
    return QJsonObject{{QStringLiteral("brightness"), !displays().isEmpty()},
                       {QStringLiteral("autoBrightness"), false},
                       {QStringLiteral("volume"), m_audio->available()},
                       {QStringLiteral("mute"), m_audio->available()},
                       {QStringLiteral("ringer"), false},
                       {QStringLiteral("outputs"), m_audio->outputs().size() > 1},
                       {QStringLiteral("torch"), false},
                       {QStringLiteral("destinations"), !QStandardPaths::findExecutable(QStringLiteral("systemsettings")).isEmpty()}};
}

QJsonArray Quick::tiles()
{
    const QDBusConnection system = QDBusConnection::systemBus();
    const QDBusConnection session = QDBusConnection::sessionBus();
    QJsonArray out;
    if (hasWifi()) {
        // The SSID as the phone shows the carrier: the active 802-11-wireless connection's name, else "off".
        QString ssid;
        const QVariant active = prop(system, kNm, kNmPath, kNm, QStringLiteral("ActiveConnections"));
        for (const QString &path : paths(active)) {
            const QLatin1String iface("org.freedesktop.NetworkManager.Connection.Active");
            if (prop(system, kNm, path, iface, QStringLiteral("Type")).toString() == QLatin1String("802-11-wireless"))
                ssid = prop(system, kNm, path, iface, QStringLiteral("Id")).toString();
        }
        const bool on = prop(system, kNm, kNmPath, kNm, QStringLiteral("WirelessEnabled")).toBool();
        out.append(tile(QStringLiteral("wifi"), QStringLiteral("Wi-Fi"), on, on ? (ssid.isEmpty() ? QStringLiteral("not connected") : ssid) : QString()));
        out.append(tile(QStringLiteral("airplane"), QStringLiteral("Airplane mode"),
                        !prop(system, kNm, kNmPath, kNm, QStringLiteral("NetworkingEnabled")).toBool()));
    }
    if (!adapter().isEmpty()) {
        QString device;
        for (const QString &child : childNodes(system, kBluez, adapter())) {
            const QString path = adapter() + QLatin1Char('/') + child;
            const QLatin1String iface("org.bluez.Device1");
            if (prop(system, kBluez, path, iface, QStringLiteral("Connected")).toBool())
                device = prop(system, kBluez, path, iface, QStringLiteral("Alias")).toString();
        }
        const bool on = prop(system, kBluez, adapter(), QStringLiteral("org.bluez.Adapter1"), QStringLiteral("Powered")).toBool();
        out.append(tile(QStringLiteral("bt"), QStringLiteral("Bluetooth"), on, on ? device : QString()));
    }
    if (prop(session, kNotify, kNotifyPath, kNotify, QStringLiteral("Inhibited")).isValid())
        out.append(tile(QStringLiteral("dnd"), QStringLiteral("Do not disturb"),
                        prop(session, kNotify, kNotifyPath, kNotify, QStringLiteral("Inhibited")).toBool()));
    if (prop(session, QStringLiteral("org.kde.KWin"), kNightPath, kNight, QStringLiteral("available")).toBool()) {
        const bool running = prop(session, QStringLiteral("org.kde.KWin"), kNightPath, kNight, QStringLiteral("running")).toBool();
        const uint kelvin = prop(session, QStringLiteral("org.kde.KWin"), kNightPath, kNight, QStringLiteral("currentTemperature")).toUInt();
        out.append(tile(QStringLiteral("night"), QStringLiteral("Night colour"), night(),
                        running ? QString::number(kelvin) + QStringLiteral(" K") : (night() ? QStringLiteral("at sunset") : QString())));
    }
    const QString profile = prop(system, kProfiles, kProfilesPath, kProfiles, QStringLiteral("ActiveProfile")).toString();
    if (!profile.isEmpty())
        out.append(tile(QStringLiteral("battery"), QStringLiteral("Power saver"), profile == QLatin1String("power-saver"), profile));
    return out;
}

QJsonObject Quick::toggle(const QString &id)
{
    const QDBusConnection system = QDBusConnection::systemBus();
    const QDBusConnection session = QDBusConnection::sessionBus();
    bool done = false;
    if (id == QLatin1String("wifi")) {
        const bool on = prop(system, kNm, kNmPath, kNm, QStringLiteral("WirelessEnabled")).toBool();
        done = setProp(system, kNm, kNmPath, kNm, QStringLiteral("WirelessEnabled"), !on);
    } else if (id == QLatin1String("airplane")) {
        // NetworkingEnabled is read-only; Enable() is how NetworkManager takes it (and it asks polkit).
        const bool on = prop(system, kNm, kNmPath, kNm, QStringLiteral("NetworkingEnabled")).toBool();
        done = invoke(system, kNm, kNmPath, kNm, QStringLiteral("Enable"), {!on}).type() == QDBusMessage::ReplyMessage;
    } else if (id == QLatin1String("bt") && !adapter().isEmpty()) {
        const QLatin1String iface("org.bluez.Adapter1");
        const bool on = prop(system, kBluez, adapter(), iface, QStringLiteral("Powered")).toBool();
        done = setProp(system, kBluez, adapter(), iface, QStringLiteral("Powered"), !on);
    } else if (id == QLatin1String("dnd")) {
        // The freedesktop notification server's own inhibition, held by this process: no config of the user's is
        // written, and it lifts by itself if the shell goes. Someone else's inhibition shows as on and is not ours
        // to lift - UnInhibit only takes our own cookie.
        if (m_dnd) {
            done = invoke(session, kNotify, kNotifyPath, kNotify, QStringLiteral("UnInhibit"), {m_dnd}).type() == QDBusMessage::ReplyMessage;
            m_dnd = 0;
        } else {
            const QDBusMessage got = invoke(session, kNotify, kNotifyPath, kNotify, QStringLiteral("Inhibit"),
                                            {QStringLiteral("powos-shell"), QStringLiteral("Do not disturb"), QVariantMap{}});
            done = got.type() == QDBusMessage::ReplyMessage && !got.arguments().isEmpty();
            if (done)
                m_dnd = got.arguments().constFirst().toUInt();
        }
    } else if (id == QLatin1String("night")) {
        setNight(!night());
        done = true;
    } else if (id == QLatin1String("battery")) {
        const QString profile = prop(system, kProfiles, kProfilesPath, kProfiles, QStringLiteral("ActiveProfile")).toString();
        const QString next = profile == QLatin1String("power-saver") ? QStringLiteral("balanced") : QStringLiteral("power-saver");
        done = setProp(system, kProfiles, kProfilesPath, kProfiles, QStringLiteral("ActiveProfile"), next);
    }
    if (!done)
        throw std::runtime_error(("qs.toggle refused: " + id).toStdString());
    bump();
    return state();
}

QJsonObject Quick::set(const QString &name, double value)
{
    if (name == QLatin1String("brightness"))
        setBrightness(value);
    else if (name == QLatin1String("volume"))
        m_audio->setVolume(value);
    // "mute" is the desktop's, "ringer" the phone's three-way cycle read as one: under half is silent.
    else if (name == QLatin1String("mute") || name == QLatin1String("ringer"))
        m_audio->setMuted(name == QLatin1String("mute") ? value >= 0.5 : value < 0.5);
    else if (name != QLatin1String("auto-brightness")) // no sensor: caps().autoBrightness is false, nothing to do
        throw std::runtime_error(("qs.set: no slider " + name).toStdString());
    bump();
    return state();
}

bool Quick::open(const QString &id)
{
    const QString kcm = kcmOf(id);
    const QString settings = QStandardPaths::findExecutable(QStringLiteral("systemsettings"));
    if (settings.isEmpty())
        return false;
    return QProcess::startDetached(settings, kcm.isEmpty() ? QStringList{} : QStringList{kcm});
}

void Quick::listening(bool on)
{
    watch();
    m_audio->listen(on);
}

/**
 * The buses' own change signals, connected once: NetworkManager, BlueZ and power-profiles-daemon announce
 * PropertiesChanged, PowerDevil a BrightnessChanged of its own. Each lands on bump(), which sends ONE qs.changed at
 * most every 50 ms - a Bluetooth scan alone fires a property a second per device in range.
 */
void Quick::watch()
{
    if (m_watching)
        return;
    m_watching = true;
    QDBusConnection system = QDBusConnection::systemBus();
    QDBusConnection session = QDBusConnection::sessionBus();
    system.connect(kNm, kNmPath, kProps, QStringLiteral("PropertiesChanged"), this, SLOT(bump()));
    system.connect(kProfiles, kProfilesPath, kProps, QStringLiteral("PropertiesChanged"), this, SLOT(bump()));
    // Every BlueZ object at once (no path): the adapter's Powered and each device's Connected are the two that show.
    system.connect(kBluez, QString(), kProps, QStringLiteral("PropertiesChanged"), this, SLOT(bump()));
    session.connect(kNotify, kNotifyPath, kProps, QStringLiteral("PropertiesChanged"), this, SLOT(bump()));
    session.connect(QStringLiteral("org.kde.KWin"), kNightPath, kProps, QStringLiteral("PropertiesChanged"), this, SLOT(bump()));
    session.connect(kBright, kBrightPath, kBright, QStringLiteral("BrightnessChanged"), this, SLOT(bump()));
}

QString Quick::adapter()
{
    static const QString path = [] {
        for (const QString &child : childNodes(QDBusConnection::systemBus(), kBluez, QStringLiteral("/org/bluez")))
            return QStringLiteral("/org/bluez/") + child;
        return QString();
    }();
    return path;
}

bool Quick::hasWifi()
{
    static const bool any = [] {
        const QDBusConnection system = QDBusConnection::systemBus();
        const QDBusMessage got = invoke(system, kNm, kNmPath, kNm, QStringLiteral("GetAllDevices"));
        if (got.type() != QDBusMessage::ReplyMessage || got.arguments().isEmpty())
            return false;
        for (const QString &path : paths(got.arguments().constFirst()))
            // NM_DEVICE_TYPE_WIFI. An ethernet-only box answers none, and gets no Wi-Fi and no airplane tile:
            // WirelessHardwareEnabled is true there too, so the property alone would have drawn a dead switch.
            if (prop(system, kNm, path, QStringLiteral("org.freedesktop.NetworkManager.Device"), QStringLiteral("DeviceType")).toUInt() == 2)
                return true;
        return false;
    }();
    return any;
}

QStringList Quick::displays()
{
    return prop(QDBusConnection::sessionBus(), kBright, kBrightPath, kBright, QStringLiteral("DisplaysDBusNames")).toStringList();
}

double Quick::brightness()
{
    const QDBusConnection session = QDBusConnection::sessionBus();
    const QLatin1String iface("org.kde.ScreenBrightness.Display");
    for (const QString &name : displays()) {
        const QString path = kBrightPath + QLatin1Char('/') + name;
        const int max = prop(session, kBright, path, iface, QStringLiteral("MaxBrightness")).toInt();
        if (max > 0)
            return qBound(0.0, prop(session, kBright, path, iface, QStringLiteral("Brightness")).toInt() / double(max), 1.0);
    }
    return 0;
}

/**
 * One slider for every display that takes a brightness, each scaled by its own ceiling. A desktop's control center
 * spans the whole box, not one monitor, and the alternative - guessing which screen the surface is on - dims the
 * wrong panel on a two-monitor box as often as the right one.
 */
void Quick::setBrightness(double value)
{
    const QDBusConnection session = QDBusConnection::sessionBus();
    const QLatin1String iface("org.kde.ScreenBrightness.Display");
    for (const QString &name : displays()) {
        const QString path = kBrightPath + QLatin1Char('/') + name;
        const int max = prop(session, kBright, path, iface, QStringLiteral("MaxBrightness")).toInt();
        if (max > 0)
            invoke(session, kBright, path, iface, QStringLiteral("SetBrightness"), {int(qBound(0.0, value, 1.0) * max), 0u});
    }
}

bool Quick::night()
{
    const QDBusConnection session = QDBusConnection::sessionBus();
    return prop(session, QStringLiteral("org.kde.KWin"), kNightPath, kNight, QStringLiteral("enabled")).toBool()
        && !prop(session, QStringLiteral("org.kde.KWin"), kNightPath, kNight, QStringLiteral("inhibited")).toBool();
}

/**
 * Night light has no writable property and no setter on the bus - only inhibit/uninhibit, which suspend a schedule
 * that is already on. Switching it at all is kwinrc [NightColor] Active plus a reconfigure, which is exactly what
 * Plasma's own night light page does.
 */
void Quick::setNight(bool on)
{
    QSettings kwinrc(QStandardPaths::writableLocation(QStandardPaths::GenericConfigLocation) + QStringLiteral("/kwinrc"), QSettings::IniFormat);
    kwinrc.setValue(QStringLiteral("NightColor/Active"), on);
    kwinrc.sync();
    invoke(QDBusConnection::sessionBus(), QStringLiteral("org.kde.KWin"), QStringLiteral("/KWin"), QStringLiteral("org.kde.KWin"),
           QStringLiteral("reconfigure"));
}
