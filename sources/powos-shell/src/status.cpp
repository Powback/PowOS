#include "status.h"
#include "dbus.h"
#include "power.h"

#include <QDBusArgument>
#include <QDBusMetaType>
#include <QDBusObjectPath>
#include <QDBusReply>
#include <QDir>
#include <QFile>
#include <QJsonArray>

/** BlueZ's GetManagedObjects, a{oa{sa{sv}}}: one object's interfaces and their properties, and every object. */
using BluezInterfaces = QMap<QString, QVariantMap>;
using BluezObjects = QMap<QDBusObjectPath, BluezInterfaces>;
Q_DECLARE_METATYPE(BluezInterfaces)
Q_DECLARE_METATYPE(BluezObjects)

namespace {
const auto nmService = QStringLiteral("org.freedesktop.NetworkManager");
const auto nmPath = QStringLiteral("/org/freedesktop/NetworkManager");
const auto nmIface = QStringLiteral("org.freedesktop.NetworkManager");
const auto nmDeviceIface = QStringLiteral("org.freedesktop.NetworkManager.Device");
const auto nmWirelessIface = QStringLiteral("org.freedesktop.NetworkManager.Device.Wireless");
const auto nmApIface = QStringLiteral("org.freedesktop.NetworkManager.AccessPoint");
const auto nmActiveIface = QStringLiteral("org.freedesktop.NetworkManager.Connection.Active");
const auto bluezService = QStringLiteral("org.bluez");
const auto notifyService = QStringLiteral("org.freedesktop.Notifications");
const auto notifyPath = QStringLiteral("/org/freedesktop/Notifications");
const auto geoService = QStringLiteral("org.freedesktop.GeoClue2");

/** NM_DEVICE_TYPE. */
enum DeviceType { Ethernet = 1, Wifi = 2, Modem = 8 };
/** NM_DEVICE_STATE_ACTIVATED. */
constexpr uint activated = 100;
/** NM_802_11_MODE_AP: the Wi-Fi radio is serving a hotspot, not joined to one. */
constexpr uint apMode = 3;
/** NM_CONNECTIVITY_FULL: the internet is actually reachable, not just a link. */
constexpr uint fullConnectivity = 4;

/** An "ao" property (NetworkManager's Devices, ActiveConnections) as plain paths. */
QStringList objectPaths(const QVariant &value)
{
    QStringList out;
    if (!value.canConvert<QDBusArgument>())
        return out;
    QDBusArgument arg = value.value<QDBusArgument>();
    arg.beginArray();
    while (!arg.atEnd()) {
        QDBusObjectPath path;
        arg >> path;
        out << path.path();
    }
    arg.endArray();
    return out;
}

/**
 * Wi-Fi strength as the status bar's four bars. Android's are RSSI buckets; NetworkManager gives a percentage, and
 * these cuts are the ones Plasma's own applet draws (it switches icon at 20/40/60/80).
 */
int barsFor(int strength)
{
    if (strength >= 80)
        return 4;
    if (strength >= 55)
        return 3;
    if (strength >= 30)
        return 2;
    return strength > 0 ? 1 : 0;
}

struct Wireless {
    /** Bars 0-4, or -1 when this machine is not on Wi-Fi (SystemStatus.wifi is null then). */
    int bars = -1;
    bool hotspot = false;
};

/** The Wi-Fi device's bars and whether it is serving a hotspot; [bars] stays -1 with no activated Wi-Fi device. */
Wireless wirelessOf(const QDBusConnection &bus, const QStringList &devices)
{
    Wireless w;
    for (const QString &path : devices) {
        const QVariantMap d = dbusProperties(bus, nmService, path, nmDeviceIface);
        if (d.value(QStringLiteral("DeviceType")).toUInt() != Wifi)
            continue;
        const QVariantMap r = dbusProperties(bus, nmService, path, nmWirelessIface);
        if (r.value(QStringLiteral("Mode")).toUInt() == apMode && d.value(QStringLiteral("State")).toUInt() == activated)
            w.hotspot = true;
        if (d.value(QStringLiteral("State")).toUInt() != activated)
            continue;
        const QString ap = r.value(QStringLiteral("ActiveAccessPoint")).value<QDBusObjectPath>().path();
        if (ap.isEmpty() || ap == QLatin1String("/"))
            continue;
        w.bars = barsFor(dbusProperty(bus, nmService, ap, nmApIface, QStringLiteral("Strength")).toInt());
    }
    return w;
}

/**
 * Airplane mode: every radio on the machine soft-blocked, which is exactly what KDE's airplane toggle does (it
 * rfkills them all) and what an rfkill switch on a laptop does. Read from sysfs rather than from NetworkManager,
 * whose WirelessEnabled is only the Wi-Fi half of it. No radios at all is not airplane mode.
 */
bool airplaneOn()
{
    const QFileInfoList entries = QDir(QStringLiteral("/sys/class/rfkill")).entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot);
    if (entries.isEmpty())
        return false;
    for (const QFileInfo &entry : entries) {
        QFile soft(entry.absoluteFilePath() + QStringLiteral("/soft"));
        if (!soft.open(QIODevice::ReadOnly) || soft.readAll().trimmed() != "1")
            return false;
    }
    return true;
}

struct Bluetooth {
    QString state = QStringLiteral("off");
    /** A connected device's own battery (earbuds, a headset), or null. */
    QJsonValue battery = QJsonValue::Null;
};

/**
 * BlueZ in one call: the adapter's power and whether anything is connected, over its ObjectManager.
 *
 * Through the registered metatypes, not by walking the QDBusArgument by hand: GetManagedObjects answers
 * a{oa{sa{sv}}}, and demarshalling that nesting with beginMap/beginMapEntry SEGFAULTS this process (seen, 12-30,
 * in the probe under tools/deskpower-probe - the shell died on the first status read with a real BlueZ on the bus,
 * which is also why it must be tested against the real daemon and not a mock).
 */
Bluetooth bluetoothOf(const QDBusConnection &bus)
{
    Bluetooth bt;
    if (!dbusUp(bus, bluezService))
        return bt;
    static const bool registered = [] {
        qDBusRegisterMetaType<BluezInterfaces>();
        qDBusRegisterMetaType<BluezObjects>();
        return true;
    }();
    Q_UNUSED(registered)
    QDBusInterface manager(bluezService, QStringLiteral("/"), QStringLiteral("org.freedesktop.DBus.ObjectManager"), bus);
    manager.setTimeout(dbusTimeoutMs);
    const QDBusReply<BluezObjects> reply = manager.call(QStringLiteral("GetManagedObjects"));
    if (!reply.isValid())
        return bt;
    const BluezObjects objects = reply.value();
    for (const BluezInterfaces &interfaces : objects) {
        if (interfaces.value(QStringLiteral("org.bluez.Adapter1")).value(QStringLiteral("Powered")).toBool() && bt.state == QLatin1String("off"))
            bt.state = QStringLiteral("on");
        if (!interfaces.value(QStringLiteral("org.bluez.Device1")).value(QStringLiteral("Connected")).toBool())
            continue;
        bt.state = QStringLiteral("connected");
        const QVariant level = interfaces.value(QStringLiteral("org.bluez.Battery1")).value(QStringLiteral("Percentage"));
        if (level.isValid() && bt.battery.isNull())
            bt.battery = level.toInt();
    }
    return bt;
}

/**
 * Do not disturb: the notification server's own Inhibited property, which is readable by anyone - no name ownership
 * and no inhibition of our own. plasmashell serves it here; with Plasma's panel off and nobody serving the name,
 * nothing is inhibited and the mark is simply absent.
 */
bool dndOn()
{
    return dbusProperty(QDBusConnection::sessionBus(), notifyService, notifyPath, notifyService, QStringLiteral("Inhibited")).toBool();
}

/** Something is using the machine's location. Only asked when geoclue is already up (dbus.h), never started for it. */
bool locationOn()
{
    return dbusProperty(QDBusConnection::systemBus(), geoService, QStringLiteral("/org/freedesktop/GeoClue2/Manager"),
                        QStringLiteral("org.freedesktop.GeoClue2.Manager"), QStringLiteral("InUse"))
        .toBool();
}
}

SystemState::SystemState(Power *power, QObject *parent)
    : QObject(parent)
    , m_power(power)
{
    m_coalesce.setSingleShot(true);
    // Half a second, not the 200 ms the battery uses: one read walks every NetworkManager device and asks BlueZ for
    // its whole object tree (~10 round trips on this thread), and the watches below are deliberately wide.
    m_coalesce.setInterval(500);
    connect(&m_coalesce, &QTimer::timeout, this, [this] {
        const QJsonObject now = read();
        if (now == m_last)
            return;
        m_last = now;
        Q_EMIT changed(now);
    });
    QDBusConnection system = QDBusConnection::systemBus();
    // NetworkManager's own properties carry the state, the connectivity and the primary connection; a device's
    // signal strength changes under its own path, so those are followed with an empty path (any path of the name).
    dbusWatch(system, nmService, nmPath, this, SLOT(onSourceChanged()));
    dbusWatch(system, nmService, QString(), this, SLOT(onSourceChanged()));
    dbusWatch(system, bluezService, QString(), this, SLOT(onSourceChanged()));
    system.connect(bluezService, QStringLiteral("/"), QStringLiteral("org.freedesktop.DBus.ObjectManager"),
                   QStringLiteral("InterfacesAdded"), this, SLOT(onSourceChanged()));
    system.connect(bluezService, QStringLiteral("/"), QStringLiteral("org.freedesktop.DBus.ObjectManager"),
                   QStringLiteral("InterfacesRemoved"), this, SLOT(onSourceChanged()));
    dbusWatch(QDBusConnection::sessionBus(), notifyService, notifyPath, this, SLOT(onSourceChanged()));
    if (power)
        connect(power, &Power::profileChanged, this, &SystemState::onSourceChanged);
}

void SystemState::onSourceChanged()
{
    m_coalesce.start();
}

QJsonObject SystemState::status() const
{
    if (m_last.isEmpty())
        m_last = read();
    return m_last;
}

QJsonObject SystemState::read() const
{
    const QDBusConnection bus = QDBusConnection::systemBus();
    const QVariantMap nm = dbusProperties(bus, nmService, nmPath, nmIface);
    const Wireless wifi = wirelessOf(bus, objectPaths(nm.value(QStringLiteral("Devices"))));
    const Bluetooth bt = bluetoothOf(bus);
    const bool online = nm.value(QStringLiteral("Connectivity")).toUInt() == fullConnectivity;
    // The fields a Linux box has no reading for answer neutral, never absent: statusicons.tsx reads every one of
    // them, and the phone-shaped ones (SIM rows, NFC, the ringer, the next alarm) are simply not a thing here.
    // Notifications stay empty until the shell serves org.freedesktop.Notifications itself (docs/DESKTOP-SHELL.md).
    return QJsonObject{
        {QStringLiteral("cells"), QJsonArray{}},
        {QStringLiteral("airplane"), airplaneOn()},
        {QStringLiteral("wifi"), wifi.bars < 0 ? QJsonValue::Null : QJsonValue(wifi.bars)},
        {QStringLiteral("wifiInternet"), wifi.bars >= 0 && online},
        {QStringLiteral("hotspot"), wifi.hotspot},
        {QStringLiteral("bluetooth"), bt.state},
        {QStringLiteral("bluetoothBattery"), bt.battery},
        {QStringLiteral("nfc"), false},
        {QStringLiteral("location"), locationOn()},
        {QStringLiteral("dnd"), dndOn()},
        {QStringLiteral("ringer"), QStringLiteral("normal")},
        {QStringLiteral("alarm"), QJsonValue::Null},
        {QStringLiteral("dataSaver"), false},
        {QStringLiteral("batterySaver"), m_power && m_power->saver()},
        {QStringLiteral("cast"), false},
        {QStringLiteral("limited"), false},
        {QStringLiteral("notifications"), QJsonArray{}},
    };
}

QString SystemState::network() const
{
    const QDBusConnection bus = QDBusConnection::systemBus();
    const QStringList devices = objectPaths(dbusProperty(bus, nmService, nmPath, nmIface, QStringLiteral("Devices")));
    // By device, not by NM's PrimaryConnectionType: with a VPN up that property is the VPN's own type ("wireguard"
    // on this box), which says nothing about what is carrying it - and the strip wants the carrier, plus a VPN mark.
    QString kind = QStringLiteral("offline");
    for (const QString &path : devices) {
        const QVariantMap d = dbusProperties(bus, nmService, path, nmDeviceIface);
        if (d.value(QStringLiteral("State")).toUInt() != activated)
            continue;
        switch (d.value(QStringLiteral("DeviceType")).toUInt()) {
        case Ethernet:
            return QStringLiteral("ethernet");
        case Wifi:
            kind = QStringLiteral("wifi");
            break;
        case Modem:
            if (kind == QLatin1String("offline"))
                kind = QStringLiteral("cellular");
            break;
        default:
            break;
        }
    }
    return kind;
}

bool SystemState::vpn() const
{
    const QDBusConnection bus = QDBusConnection::systemBus();
    const QStringList active = objectPaths(dbusProperty(bus, nmService, nmPath, nmIface, QStringLiteral("ActiveConnections")));
    for (const QString &path : active) {
        const QVariantMap c = dbusProperties(bus, nmService, path, nmActiveIface);
        // NM calls a plugin VPN "Vpn"; WireGuard and the ip-tunnel types are devices of their own, so the type is
        // checked too (this box runs a WireGuard connection, which reports Vpn false).
        static const QStringList tunnels{QStringLiteral("wireguard"), QStringLiteral("ip-tunnel"), QStringLiteral("tun")};
        if (c.value(QStringLiteral("Vpn")).toBool() || tunnels.contains(c.value(QStringLiteral("Type")).toString()))
            return true;
    }
    return false;
}
