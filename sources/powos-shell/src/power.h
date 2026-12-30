// system.battery and power.*: what the machine is running on (docs/DESKTOP-SHELL.md "The system row").
//
// The phone answers these from Android's BatteryManager (system/Charging.kt); here they are UPower's composite
// DisplayDevice and net.hadess.PowerProfiles (tuned-ppd serves that name on this image). The page is the SAME page -
// ui/charge.ts words the charging line, ui/pet.tsx reacts to the level, the lock face shows it - so the shapes below
// are types.ts's Battery and PowerProfiles exactly, with no host of its own in the page.
#pragma once

#include <QJsonObject>
#include <QObject>
#include <QTimer>

/**
 * power.* and system.battery: the battery over UPower, the power profile over net.hadess.PowerProfiles.
 *
 * A tower has no battery, and that is a normal answer, not a failure: UPower's DisplayDevice exists there too and
 * reports PowerSupply false with 0%, which becomes `level: null` - what every consumer in the page already hides on
 * (charge.ts's chargeLine returns null, lock.tsx drops the suffix). Nothing here ever rejects.
 */
class Power : public QObject {
    Q_OBJECT
public:
    explicit Power(QObject *parent = nullptr);
    /** Battery (types.ts): level, charging, full/held, and the charger's class from its measured watts. */
    QJsonObject battery() const;
    /** PowerProfiles (types.ts): the active profile, the ones this machine offers, and why performance is held back. */
    QJsonObject profile() const;
    /** Asks for [name]; false when there is no power-profiles-daemon here or it refused the name (then [why]). */
    bool setProfile(const QString &name, QString *why = nullptr);
    /** The active profile is power-saver: SystemStatus.batterySaver (status.h reads it from here). */
    bool saver() const;
Q_SIGNALS:
    /** The battery again ("battery.changed"), at most every 200 ms however chatty UPower is. */
    void batteryChanged(const QJsonObject &battery);
    /** The profile was switched, here or by anything else (powerprofilesctl, Plasma's applet). */
    void profileChanged();

private Q_SLOTS:
    /** A PropertiesChanged from either daemon: both are cheap to read whole, so the changed names are not used. */
    void onBatteryProperties();
    void onProfileProperties();

private:
    QTimer m_coalesce;
};
