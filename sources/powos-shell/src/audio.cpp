#include "audio.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcess>
#include <QStandardPaths>

namespace {
/** pactl's path, looked up once (empty: no PipeWire-pulse client here, so no volume control at all). */
QString pactl()
{
    static const QString path = QStandardPaths::findExecutable(QStringLiteral("pactl"));
    return path;
}

/** One pactl run, its stdout. Measured at 15 ms on this box, so the reads below are synchronous. */
QByteArray run(const QStringList &args, int ms = 2000)
{
    if (pactl().isEmpty())
        return {};
    QProcess p;
    p.start(pactl(), args);
    if (!p.waitForFinished(ms))
        return (p.kill(), QByteArray());
    return p.exitCode() == 0 ? p.readAllStandardOutput() : QByteArray();
}

/** A sink's level 0..1: the mean of its channels, PA's 65536 being 100% (volumes over 100% clamp to 1). */
double levelOf(const QJsonObject &sink)
{
    const QJsonObject channels = sink.value(QStringLiteral("volume")).toObject();
    if (channels.isEmpty())
        return 0;
    double total = 0;
    for (const QString &key : channels.keys())
        total += channels.value(key).toObject().value(QStringLiteral("value")).toDouble();
    return qBound(0.0, total / channels.size() / 65536.0, 1.0);
}

/** What to show a person: the sink's description, else its node name. */
QString labelOf(const QJsonObject &sink)
{
    const QString description = sink.value(QStringLiteral("description")).toString();
    return description.isEmpty() ? sink.value(QStringLiteral("name")).toString() : description;
}
}

Audio::Audio(QObject *parent)
    : QObject(parent)
{
    // A drag sends a level every frame; pactl is a process, so at most one per 40 ms, the last one asked for.
    m_write.setSingleShot(true);
    m_write.setInterval(40);
    connect(&m_write, &QTimer::timeout, this, &Audio::flush);
    refresh();
}

void Audio::refresh()
{
    const QJsonArray sinks = QJsonDocument::fromJson(run({QStringLiteral("-f"), QStringLiteral("json"), QStringLiteral("list"), QStringLiteral("sinks")})).array();
    const QString wanted = QString::fromUtf8(run({QStringLiteral("get-default-sink")})).trimmed();
    QJsonArray outputs;
    QJsonObject active;
    for (const QJsonValue &value : sinks) {
        const QJsonObject sink = value.toObject();
        const QString name = sink.value(QStringLiteral("name")).toString();
        // The shell's own loopback-ish sinks (a test harness leaves some behind) are outputs like any other: the
        // list is whatever PipeWire says can play sound, in its order.
        const bool isDefault = name == wanted;
        outputs.append(QJsonObject{{QStringLiteral("id"), name}, {QStringLiteral("label"), labelOf(sink)}, {QStringLiteral("active"), isDefault}});
        if (isDefault)
            active = sink;
    }
    if (active.isEmpty() && !sinks.isEmpty())
        active = sinks.first().toObject(); // a default the server does not name: the first sink is what plays
    const bool was = m_available;
    const double volume = m_volume;
    const bool muted = m_muted;
    const QString label = m_label;
    m_available = !active.isEmpty();
    m_volume = levelOf(active);
    m_muted = active.value(QStringLiteral("mute")).toBool();
    m_label = labelOf(active);
    m_default = active.value(QStringLiteral("name")).toString();
    const bool list = outputs != m_outputs;
    m_outputs = outputs;
    if (was != m_available || !qFuzzyCompare(volume + 1, m_volume + 1) || muted != m_muted || label != m_label || list)
        Q_EMIT changed();
}

void Audio::setVolume(double value)
{
    m_pending = qBound(0.0, value, 1.0);
    // Shown at once: the page's slider is already there, and the next refresh confirms it.
    if (!qFuzzyCompare(m_volume + 1, m_pending + 1)) {
        m_volume = m_pending;
        Q_EMIT changed();
    }
    if (!m_write.isActive())
        m_write.start();
}

void Audio::flush()
{
    if (m_pending < 0)
        return;
    const QString percent = QString::number(qRound(m_pending * 100)) + QLatin1Char('%');
    m_pending = -1;
    run({QStringLiteral("set-sink-volume"), QStringLiteral("@DEFAULT_SINK@"), percent});
}

void Audio::setMuted(bool on)
{
    run({QStringLiteral("set-sink-mute"), QStringLiteral("@DEFAULT_SINK@"), on ? QStringLiteral("1") : QStringLiteral("0")});
    refresh();
}

bool Audio::setOutput(const QString &id)
{
    bool known = false;
    for (const QJsonValue &out : std::as_const(m_outputs))
        known = known || out.toObject().value(QStringLiteral("id")).toString() == id;
    if (!known)
        return false;
    run({QStringLiteral("set-default-sink"), id});
    refresh();
    return true;
}

void Audio::listen(bool on)
{
    if (!on) {
        if (m_subscribe)
            m_subscribe->kill();
        m_subscribe = nullptr;
        return;
    }
    refresh();
    if (m_subscribe || pactl().isEmpty())
        return;
    // `pactl subscribe` prints a line per server event; sink and server lines are the ones that move this state.
    // Only while the control center is up - a shell that holds it open all session would keep a process for nothing.
    auto *p = new QProcess(this);
    m_subscribe = p;
    connect(p, &QProcess::readyReadStandardOutput, this, [this, p] {
        const QByteArray lines = p->readAllStandardOutput();
        if (lines.contains("sink") || lines.contains("server"))
            refresh();
    });
    connect(p, &QProcess::finished, p, &QObject::deleteLater);
    p->start(pactl(), {QStringLiteral("subscribe")});
}
