// The box's audio, behind the control center's volume slider and its output picker (docs/DESKTOP-SHELL.md "quick
// settings"): the default sink's level and mute, and every output with the active one marked.
//
// PipeWire, through pactl - its pulse client, which `-f json` makes a clean data source and `pactl subscribe` a
// change stream, so nothing here polls. Deliberately NOT PulseAudioQt: that library would be a fourth -devel
// package in source.conf and a fourth soname to keep in step with the image's, and it answers the same three
// questions this file asks. If per-app streams and per-stream volume land here (the audio-panel item), that is the
// point to reconsider - a stream list over `pactl subscribe` would want the model PulseAudioQt already has.
#pragma once

#include <QJsonArray>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QTimer>

class QProcess;

/** audio.*: the default output's level and mute, and the outputs to pick between. */
class Audio : public QObject {
    Q_OBJECT
public:
    explicit Audio(QObject *parent = nullptr);
    /** pactl is on PATH and the server answered with a sink: else there is no volume slider and no picker. */
    bool available() const { return m_available; }
    /** The default sink's level, 0..1 (the mean of its channels, PA's 65536 = 100%). */
    double volume() const { return m_volume; }
    bool muted() const { return m_muted; }
    /** The default sink's own words for itself ("Logitech G935 Analog Stereo"), for the slider's label. */
    QString outputLabel() const { return m_label; }
    /** AudioOutput[] (types.ts): id (the sink's name), label, active. */
    QJsonArray outputs() const { return m_outputs; }
    /** 0..1, coalesced: a slider drag sends one pactl per 40 ms, not one per frame. */
    void setVolume(double value);
    void setMuted(bool on);
    /** False: no sink by that name (the device went away between the list and the click). */
    bool setOutput(const QString &id);
    /** The control center is up (qs.listening): keep `pactl subscribe` running while it is. */
    void listen(bool on);
    /** Read the server again now; emits changed() when anything moved. */
    void refresh();

Q_SIGNALS:
    /** Anything above is another value. */
    void changed();

private:
    void flush();
    bool m_available = false;
    bool m_muted = false;
    double m_volume = 0;
    QString m_label;
    QString m_default;
    QJsonArray m_outputs;
    QPointer<QProcess> m_subscribe;
    QTimer m_write;
    double m_pending = -1;
};
