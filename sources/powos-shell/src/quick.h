// qs.*: the control center's tiles and sliders, each one switching a real thing on this box
// (docs/DESKTOP-SHELL.md "quick settings"). The page is the phone's own ui/control.tsx - this file's whole job is to
// answer QuickState (types.ts) so those components light up with no desktop branch in them.
//
// Every backend is reached over its own protocol, DBus, with Qt's QtDBus (already linked for the launcher's
// org.powos.Shell): NetworkManager, BlueZ and power-profiles-daemon on the system bus, KWin's night light,
// PowerDevil's ScreenBrightness and the notification server on the session bus. NetworkManagerQt / BluezQt would
// each be another -devel package in source.conf and another soname pinned to the image's KF6 - libtaskmanager is
// already one of those, and these three ask between them about nine properties. Audio is the exception that has no
// DBus at all (audio.h).
//
// "Hide, don't fake" (shell/ui/control.tsx): a control this box cannot do is NOT in `tiles` and is false in caps() -
// never a tile that sits there dead. So there is no torch here, no mobile data, no auto-rotate, and no
// auto-brightness: a desktop PC has no ambient-light sensor.
#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QTimer>

class Audio;

/** qs.*: QuickState for the control center, and the switches behind it. */
class Quick : public QObject {
    Q_OBJECT
public:
    Quick(Audio *audio, QObject *parent = nullptr);
    /** QuickState (types.ts): torch, dnd, tiles, brightness, volume - read from the box each time. */
    QJsonObject state();
    /**
     * QuickCaps (types.ts): what this machine can do at all, so the page can leave out a control instead of drawing
     * a dead one. The tile list already hides its own; this is for the sliders and the icon beside them.
     */
    QJsonObject caps();
    /** A tile tapped. Throws (std::runtime_error) when the switch refused - polkit, or the service went away. */
    QJsonObject toggle(const QString &id);
    /** A slider: "brightness" / "volume" 0..1, "mute" 0/1, "ringer" (the phone's cycle) read as mute. */
    QJsonObject set(const QString &name, double value);
    /** A tile's own settings page: `systemsettings <kcm>`. False: nothing to open for that id. */
    bool open(const QString &id);
    /** The control center shown or shut: the live watches run while it is up. */
    void listening(bool on);

Q_SIGNALS:
    /** The state again, at most every 50 ms however busy the buses are (Windows::changed does the same). */
    void changed(const QJsonObject &state);

private Q_SLOTS:
    /** Any backend said something moved: one coalesced "qs.changed" for all of them. */
    void bump();

private:
    void watch();
    QJsonArray tiles();
    /** The adapter path (/org/bluez/hci0), empty when this box has no Bluetooth. */
    QString adapter();
    /** Whether NetworkManager knows a Wi-Fi device here (an ethernet-only box gets no Wi-Fi tile). */
    bool hasWifi();
    /** org.kde.ScreenBrightness's display objects, in its order (empty: nothing here takes a brightness). */
    QStringList displays();
    double brightness();
    void setBrightness(double value);
    bool night();
    void setNight(bool on);

    Audio *m_audio;
    QTimer m_coalesce;
    /** Our notification inhibition while do-not-disturb is on (0: none of ours). */
    uint m_dnd = 0;
    bool m_watching = false;
};
