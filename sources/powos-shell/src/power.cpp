#include "power.h"
#include "dbus.h"

#include <QDBusArgument>
#include <QDBusInterface>
#include <QJsonArray>

namespace {
const auto upowerService = QStringLiteral("org.freedesktop.UPower");
/** UPower's composite of every power-supply battery on the machine: one answer whatever the hardware is. */
const auto displayDevice = QStringLiteral("/org/freedesktop/UPower/devices/DisplayDevice");
const auto deviceIface = QStringLiteral("org.freedesktop.UPower.Device");
const auto profilesService = QStringLiteral("net.hadess.PowerProfiles");
const auto profilesPath = QStringLiteral("/net/hadess/PowerProfiles");
const auto profilesIface = QStringLiteral("net.hadess.PowerProfiles");

/** org.freedesktop.UPower.Device State. */
enum DeviceState { Charging = 1, FullyCharged = 4, PendingCharge = 5 };

/**
 * The charger's class by the power it is actually delivering, with Charging.kt's own thresholds (types.ts Battery:
 * slow < 5 W, normal, fast >= 7.5 W, superfast >= 20 W) - so chargeKind() words a PowOS laptop exactly as it words
 * the phone. UPower's EnergyRate is in watts while charging, which is the measured rate, not the charger's rating:
 * that is why wattsFrom is "measured" and not "charger".
 */
QString speedFor(double watts)
{
    if (watts >= 20)
        return QStringLiteral("superfast");
    if (watts >= 7.5)
        return QStringLiteral("fast");
    return watts < 5 ? QStringLiteral("slow") : QStringLiteral("normal");
}

/** net.hadess.PowerProfiles' Profiles (aa{sv}): the profile names it offers, in its own order. */
QJsonArray profileNames(const QVariant &value)
{
    QJsonArray names;
    if (!value.canConvert<QDBusArgument>())
        return names;
    QDBusArgument arg = value.value<QDBusArgument>();
    arg.beginArray();
    while (!arg.atEnd()) {
        QVariantMap entry;
        arg >> entry;
        const QString name = entry.value(QStringLiteral("Profile")).toString();
        if (!name.isEmpty())
            names.append(name);
    }
    arg.endArray();
    return names;
}
}

Power::Power(QObject *parent)
    : QObject(parent)
{
    // UPower pushes a PropertiesChanged per property as it polls, and a laptop on the charger is chatty; one emit per
    // burst, as Windows::changed coalesces the task model (services.h).
    m_coalesce.setSingleShot(true);
    m_coalesce.setInterval(200);
    connect(&m_coalesce, &QTimer::timeout, this, [this] { Q_EMIT batteryChanged(battery()); });
    QDBusConnection bus = QDBusConnection::systemBus();
    dbusWatch(bus, upowerService, displayDevice, this, SLOT(onBatteryProperties()));
    dbusWatch(bus, profilesService, profilesPath, this, SLOT(onProfileProperties()));
}

void Power::onBatteryProperties()
{
    m_coalesce.start();
}

void Power::onProfileProperties()
{
    Q_EMIT profileChanged();
}

QJsonObject Power::battery() const
{
    const QVariantMap d = dbusProperties(QDBusConnection::systemBus(), upowerService, displayDevice, deviceIface);
    // No UPower, or a machine whose only batteries are peripherals: a mouse and a headset are NOT the system battery
    // (this box reports hidpp_battery_1 and _3), and the composite filters them out with PowerSupply.
    if (d.isEmpty() || !d.value(QStringLiteral("PowerSupply")).toBool() || !d.value(QStringLiteral("IsPresent")).toBool())
        return QJsonObject{{QStringLiteral("level"), QJsonValue::Null}, {QStringLiteral("charging"), false}};
    const uint state = d.value(QStringLiteral("State")).toUInt();
    QJsonObject b{{QStringLiteral("level"), qRound(d.value(QStringLiteral("Percentage")).toDouble())},
                  {QStringLiteral("charging"), state == Charging},
                  {QStringLiteral("full"), state == FullyCharged},
                  {QStringLiteral("held"), state == PendingCharge}};
    const double watts = d.value(QStringLiteral("EnergyRate")).toDouble();
    if (state == Charging && watts > 0) {
        b[QStringLiteral("watts")] = watts;
        b[QStringLiteral("wattsFrom")] = QStringLiteral("measured");
        b[QStringLiteral("speed")] = speedFor(watts);
    }
    // TimeToFull is 0 until UPower has enough history, and untilFull() would round that up to "1 min until full":
    // left out entirely, which is what "the host can't tell" means in the contract.
    const qint64 toFull = d.value(QStringLiteral("TimeToFull")).toLongLong();
    if (state == Charging && toFull > 0)
        b[QStringLiteral("fullInMs")] = toFull * 1000;
    return b;
}

QJsonObject Power::profile() const
{
    const QVariantMap p = dbusProperties(QDBusConnection::systemBus(), profilesService, profilesPath, profilesIface);
    if (p.isEmpty())
        return QJsonObject{{QStringLiteral("active"), QJsonValue::Null}, {QStringLiteral("profiles"), QJsonArray{}},
                           {QStringLiteral("degraded"), QJsonValue::Null}};
    // PerformanceDegraded is "" when it is not, else a reason ("lap-detected", "high-operating-temperature"): the
    // page shows the reason rather than a performance tile that quietly does nothing.
    const QString degraded = p.value(QStringLiteral("PerformanceDegraded")).toString();
    return QJsonObject{{QStringLiteral("active"), p.value(QStringLiteral("ActiveProfile")).toString()},
                       {QStringLiteral("profiles"), profileNames(p.value(QStringLiteral("Profiles")))},
                       {QStringLiteral("degraded"), degraded.isEmpty() ? QJsonValue::Null : QJsonValue(degraded)}};
}

bool Power::setProfile(const QString &name, QString *why)
{
    const QDBusConnection bus = QDBusConnection::systemBus();
    if (!dbusUp(bus, profilesService)) {
        if (why)
            *why = QStringLiteral("no power-profiles-daemon on this machine");
        return false;
    }
    QDBusInterface props(profilesService, profilesPath, QStringLiteral("org.freedesktop.DBus.Properties"), bus);
    props.setTimeout(dbusTimeoutMs);
    const QDBusMessage reply = props.call(QStringLiteral("Set"), profilesIface, QStringLiteral("ActiveProfile"),
                                          QVariant::fromValue(QDBusVariant(name)));
    // The daemon refuses a name it does not offer, and polkit can refuse the call: the page is told which, so the
    // tile shows the refusal instead of snapping back with no word (the risk noted in the control-center map).
    if (reply.type() == QDBusMessage::ErrorMessage) {
        if (why)
            *why = reply.errorMessage();
        return false;
    }
    Q_EMIT profileChanged();
    return true;
}

bool Power::saver() const
{
    return dbusProperty(QDBusConnection::systemBus(), profilesService, profilesPath, profilesIface,
                        QStringLiteral("ActiveProfile"))
               .toString()
           == QLatin1String("power-saver");
}
