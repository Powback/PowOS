// system.status: the status row's icons on Linux (docs/DESKTOP-SHELL.md "The system row").
//
// The SAME icons the phone draws - shell/ui/statusicons.tsx, no desktop edition of it: the page asks system.status
// once and then follows the "system.status" event, and whatever this fills in lights up. The phone-only fields
// (SIM rows, NFC, the ringer, the next alarm) answer neutral here rather than being left out, because SystemStatus
// is one shape and the row must not have holes in it.
//
// Where each field comes from, all over plain QtDBus (dbus.h) so the host gains no new build dependency:
//   wifi / wifiInternet / hotspot  NetworkManager's devices and their access point
//   airplane                       /sys/class/rfkill - every radio soft-blocked, which is what KDE's airplane does
//   bluetooth / bluetoothBattery   BlueZ's ObjectManager: a powered adapter, a connected device, its Battery1
//   dnd                            org.freedesktop.Notifications' readable Inhibited property (plasmashell's)
//   batterySaver                   net.hadess.PowerProfiles, through Power (power.h)
//   location                       GeoClue2's InUse, read ONLY when geoclue is already running (dbus.h: never activate)
#pragma once

#include <QJsonObject>
#include <QObject>
#include <QTimer>

class Power;

/**
 * system.status: one SystemStatus for the whole process, re-read when any of its sources says something changed and
 * pushed on only when it really is another one (the Theme service's lesson: re-sending an identical value put 66
 * errors a minute into the page's log). Nothing here is polled.
 */
class SystemState : public QObject {
    Q_OBJECT
public:
    explicit SystemState(Power *power, QObject *parent = nullptr);
    /** SystemStatus (types.ts). The first call reads the sources; after that it is the last pushed value. */
    QJsonObject status() const;
    /** ChromeState.network: what carries this machine's traffic now - for the status strip's own state. */
    QString network() const;
    /** ChromeState.vpn: a VPN or WireGuard connection is up. */
    bool vpn() const;
Q_SIGNALS:
    /** Another status ("system.status"), at most every 500 ms however many sources changed at once. */
    void changed(const QJsonObject &status);

private Q_SLOTS:
    /** Any watched PropertiesChanged, and BlueZ's interfaces coming and going. */
    void onSourceChanged();

private:
    QJsonObject read() const;
    QTimer m_coalesce;
    Power *m_power;
    mutable QJsonObject m_last;
};
