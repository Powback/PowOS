// Reading another daemon's state over D-Bus, the two calls the whole shell needs (power.h, status.h): every property
// of an interface, and one property. Header-only on purpose - it is Qt's QDBusInterface with this host's three rules
// around it, not a layer.
//
// The rules, each learned the hard way on a desktop:
//   - never ACTIVATE a service by reading it. A Get on a name that is merely activatable starts that daemon
//     (org.freedesktop.GeoClue2 is the one that bites: reading "InUse" would launch the location stack on a machine
//     that has never used it). dbusUp() is checked first, and "not up" answers the neutral value, same as "absent".
//   - never block the UI thread for long. A hung daemon must not hang the page's call, so every read has a short
//     timeout and an empty answer is a normal answer.
//   - a missing service is not an error. These are all optional on a given box (no UPower in a container, no BlueZ
//     without an adapter, no power-profiles-daemon on a server), and the page's contract wants a neutral value,
//     never a rejection.
#pragma once

#include <QDBusConnection>
#include <QDBusConnectionInterface>
#include <QDBusInterface>
#include <QDBusMessage>
#include <QDBusReply>
#include <QDBusVariant>
#include <QVariantMap>

/** How long a property read may take before it is treated as absent (ms). */
inline constexpr int dbusTimeoutMs = 2000;

/** True when [service] holds its name on [bus] right now; false also means "could be started, and must not be". */
inline bool dbusUp(const QDBusConnection &bus, const QString &service)
{
    QDBusConnectionInterface *iface = bus.interface();
    return iface && iface->isServiceRegistered(service).value();
}

/** Every property of [path]'s [interface]; empty when the service is not up, the path is gone or it refused. */
inline QVariantMap dbusProperties(const QDBusConnection &bus, const QString &service, const QString &path, const QString &interface)
{
    if (!dbusUp(bus, service))
        return {};
    QDBusInterface props(service, path, QStringLiteral("org.freedesktop.DBus.Properties"), bus);
    props.setTimeout(dbusTimeoutMs);
    const QDBusReply<QVariantMap> reply = props.call(QStringLiteral("GetAll"), interface);
    return reply.isValid() ? reply.value() : QVariantMap{};
}

/** One property (the variant unwrapped); an invalid QVariant when there is none. */
inline QVariant dbusProperty(const QDBusConnection &bus, const QString &service, const QString &path, const QString &interface, const QString &name)
{
    if (!dbusUp(bus, service))
        return {};
    QDBusInterface props(service, path, QStringLiteral("org.freedesktop.DBus.Properties"), bus);
    props.setTimeout(dbusTimeoutMs);
    const QDBusMessage reply = props.call(QStringLiteral("Get"), interface, name);
    if (reply.type() != QDBusMessage::ReplyMessage || reply.arguments().isEmpty())
        return {};
    return reply.arguments().constFirst().value<QDBusVariant>().variant();
}

/**
 * [slot] on [receiver] (a no-argument slot: PropertiesChanged's own arguments say only what changed, and these
 * services are cheap to re-read whole) for every PropertiesChanged of [path] - or of every path of [service] when
 * [path] is empty, which is how BlueZ's per-device changes are followed without watching each device.
 */
inline bool dbusWatch(QDBusConnection bus, const QString &service, const QString &path, QObject *receiver, const char *slot)
{
    return bus.connect(service, path, QStringLiteral("org.freedesktop.DBus.Properties"), QStringLiteral("PropertiesChanged"), receiver, slot);
}
