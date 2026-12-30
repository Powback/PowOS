#include "agents.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QProcess>
#include <QRegularExpression>
#include <QSaveFile>
#include <QStandardPaths>
#include <csignal>

namespace {
/** The daemon's own spool choice (powos-agentsd spool_dir()): keep the three in step or this watches nothing. */
QString spoolDir()
{
    const QString set = qEnvironmentVariable("POWOS_AGENTS_DIR");
    if (!set.isEmpty())
        return set;
    const QString run = qEnvironmentVariable("XDG_RUNTIME_DIR");
    if (!run.isEmpty())
        return run + QStringLiteral("/agents");
    const QString tmp = qEnvironmentVariable("TMPDIR", QStringLiteral("/tmp"));
    return tmp + QStringLiteral("/powos-agents-") + qEnvironmentVariable("USER", QStringLiteral("powos"));
}

/** A JSON object from [path], or an empty one: a file half-written, gone or not JSON is simply not read this time. */
QJsonObject readObject(const QString &path)
{
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly))
        return {};
    return QJsonDocument::fromJson(f.readAll()).object();
}

QString compact(const QJsonValue &v)
{
    return QString::fromUtf8(QJsonDocument(QJsonArray{v}).toJson(QJsonDocument::Compact));
}

/** `powos` as the user's shell would find it; empty where PowOS's bin is not on PATH (then those calls do nothing). */
QString powosBin()
{
    static const QString bin = QStandardPaths::findExecutable(QStringLiteral("powos"));
    return bin;
}

/** A role, host or session name: what the phone's AgentsSpool requires of one, so nothing reaches a shell unchecked. */
bool plainName(const QString &s)
{
    static const QRegularExpression ok(QStringLiteral("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$"));
    return ok.match(s).hasMatch();
}
}

Agents::Agents(QObject *parent)
    : QObject(parent)
    , m_dir(spoolDir())
{
    m_full = QJsonObject{{QStringLiteral("full"), true}};
    m_coalesce.setSingleShot(true);
    // Files written together (state, then messages) are read together, as AgentsSpool.kt's 50 ms does.
    m_coalesce.setInterval(50);
    connect(&m_coalesce, &QTimer::timeout, this, [this] {
        const QStringList todo(m_dirty.cbegin(), m_dirty.cend());
        m_dirty.clear();
        for (const QString &s : todo)
            read(s);
        merge();
    });
    auto changed = [this](const QString &path) {
        const QFileInfo info(path);
        if (info.fileName() == QLatin1String("events") || info.absolutePath().endsWith(QLatin1String("/events"))) {
            for (auto it = m_watching.cbegin(); it != m_watching.cend(); ++it)
                if (!it.value().isEmpty())
                    sendEvents(it.value(), nullptr);
            return;
        }
        if (info.fileName().startsWith(QLatin1String("mirror")) || info.absolutePath().endsWith(QLatin1String("/mirror")))
            touched(QStringLiteral("mirror"));
        touched(QStringLiteral("local"));
    };
    connect(&m_watcher, &QFileSystemWatcher::fileChanged, this, changed);
    connect(&m_watcher, &QFileSystemWatcher::directoryChanged, this, changed);
}

QString Agents::file(const QString &name) const
{
    return m_dir + QLatin1Char('/') + name;
}

QString Agents::safeFile(const QString &agent)
{
    // powos-agentsd's own name for an agent's ring (safe_file).
    static const QRegularExpression unsafe(QStringLiteral("[^A-Za-z0-9._-]"));
    return QString(agent).replace(unsafe, QStringLiteral("_")).left(150);
}

void Agents::watch()
{
    // The spool dir itself may not exist yet (agentsd has not run since boot): the watch then starts at the first
    // snapshot after it appears, which the page asks for whenever it shows the panel again.
    for (const QString &p : {m_dir, file(QStringLiteral("events")), file(QStringLiteral("mirror"))})
        if (QFileInfo::exists(p) && !m_watcher.directories().contains(p))
            m_watcher.addPath(p);
    for (const QString &p : {file(QStringLiteral("state.json")), file(QStringLiteral("messages.json"))})
        if (QFileInfo::exists(p) && !m_watcher.files().contains(p))
            m_watcher.addPath(p);
}

void Agents::unwatch()
{
    const QStringList all = m_watcher.directories() + m_watcher.files();
    if (!all.isEmpty())
        m_watcher.removePaths(all);
    m_coalesce.stop();
    m_dirty.clear();
}

void Agents::touched(const QString &source)
{
    m_dirty.insert(source);
    if (!m_coalesce.isActive())
        m_coalesce.start();
}

void Agents::read(const QString &source)
{
    if (source == QLatin1String("local")) {
        const QJsonObject state = readObject(file(QStringLiteral("state.json")));
        Source s;
        s.agents = state.value(QStringLiteral("agents")).toArray();
        s.tasks = state.value(QStringLiteral("tasks")).toArray();
        s.asks = state.value(QStringLiteral("asks")).toArray();
        s.messages = readObject(file(QStringLiteral("messages.json"))).value(QStringLiteral("messages")).toArray();
        m_sources.insert(QStringLiteral("local"), s);
        return;
    }
    // Every mirror at once: one file per host, and a host whose file went is dropped with it.
    for (auto it = m_sources.begin(); it != m_sources.end();) {
        if (it.key().startsWith(QLatin1String("mirror:")))
            it = m_sources.erase(it);
        else
            ++it;
    }
    const QDir dir(file(QStringLiteral("mirror")));
    for (const QFileInfo &f : dir.entryInfoList({QStringLiteral("*.json")}, QDir::Files)) {
        if (f.fileName().startsWith(QLatin1Char('.')))
            continue;
        const QJsonObject o = readObject(f.absoluteFilePath());
        Source s;
        s.agents = o.value(QStringLiteral("agents")).toArray();
        s.tasks = o.value(QStringLiteral("tasks")).toArray();
        s.asks = o.value(QStringLiteral("asks")).toArray();
        s.messages = o.value(QStringLiteral("messages")).toArray();
        s.events = o.value(QStringLiteral("events")).toObject();
        s.convos = o.value(QStringLiteral("convos")).toObject();
        m_sources.insert(QStringLiteral("mirror:") + f.completeBaseName(), s);
    }
}

void Agents::merge()
{
    QStringList order;
    QHash<QString, QJsonObject> agents;
    QHash<QString, QJsonArray> tasks;
    QStringList askOrder;
    QHash<QString, QJsonObject> asks;
    QList<QJsonObject> feed;
    QSet<QString> seenMessage;
    for (const Source &s : std::as_const(m_sources)) {
        for (const QJsonValue &v : s.agents) {
            const QString id = v.toObject().value(QStringLiteral("id")).toString();
            if (!agents.contains(id))
                order.append(id);
            agents.insert(id, v.toObject());
        }
        for (const QJsonValue &v : s.tasks)
            tasks[v.toObject().value(QStringLiteral("agent")).toString()].append(v);
        for (const QJsonValue &v : s.asks) {
            const QString id = v.toObject().value(QStringLiteral("id")).toString();
            if (!asks.contains(id))
                askOrder.append(id);
            asks.insert(id, v.toObject());
        }
        // The comms feed: each message once (one can be on two hosts' feeds), oldest first, the last 50 (§1.3).
        for (const QJsonValue &v : s.messages)
            if (!seenMessage.contains(v.toObject().value(QStringLiteral("id")).toString())) {
                seenMessage.insert(v.toObject().value(QStringLiteral("id")).toString());
                feed.append(v.toObject());
            }
    }
    std::sort(feed.begin(), feed.end(), [](const QJsonObject &a, const QJsonObject &b) {
        return a.value(QStringLiteral("ts")).toDouble() < b.value(QStringLiteral("ts")).toDouble();
    });
    if (feed.size() > 50)
        feed.erase(feed.begin(), feed.end() - 50);

    QJsonObject d;
    QJsonArray changedAgents, allAgents;
    QHash<QString, QString> rows;
    for (const QString &id : std::as_const(order)) {
        const QJsonObject a = agents.value(id);
        allAgents.append(a);
        const QString json = compact(a);
        rows.insert(id, json);
        if (m_agentRows.value(id) != json)
            changedAgents.append(a);
    }
    QJsonArray gone;
    for (auto it = m_agentRows.cbegin(); it != m_agentRows.cend(); ++it)
        if (!rows.contains(it.key()))
            gone.append(it.key());

    QHash<QString, QString> taskRows;
    QJsonArray allTasks;
    for (auto it = tasks.cbegin(); it != tasks.cend(); ++it) {
        taskRows.insert(it.key(), compact(it.value()));
        for (const QJsonValue &t : it.value())
            allTasks.append(t);
    }
    QJsonArray tasksOf, deltaTasks;
    QSet<QString> taskKeys = QSet<QString>(taskRows.keyBegin(), taskRows.keyEnd());
    taskKeys.unite(QSet<QString>(m_taskRows.keyBegin(), m_taskRows.keyEnd()));
    for (const QString &id : std::as_const(taskKeys))
        if (taskRows.value(id) != m_taskRows.value(id)) {
            tasksOf.append(id);
            for (const QJsonValue &t : tasks.value(id))
                deltaTasks.append(t);
        }

    QJsonArray allAsks;
    for (const QString &id : std::as_const(askOrder))
        allAsks.append(asks.value(id));
    QJsonArray newMessages, allMessages;
    QSet<QString> ids;
    for (const QJsonObject &m : std::as_const(feed)) {
        allMessages.append(m);
        const QString id = m.value(QStringLiteral("id")).toString();
        ids.insert(id);
        if (!m_messageIds.contains(id))
            newMessages.append(m);
    }

    if (!changedAgents.isEmpty())
        d.insert(QStringLiteral("agents"), changedAgents);
    if (!gone.isEmpty())
        d.insert(QStringLiteral("gone"), gone);
    if (!tasksOf.isEmpty()) {
        d.insert(QStringLiteral("tasksOf"), tasksOf);
        d.insert(QStringLiteral("tasks"), deltaTasks);
    }
    if (compact(allAsks) != m_askRows)
        d.insert(QStringLiteral("asks"), allAsks);
    if (!newMessages.isEmpty())
        d.insert(QStringLiteral("messages"), newMessages);

    m_agentRows = rows;
    m_taskRows = taskRows;
    m_askRows = compact(allAsks);
    m_messageIds = ids;
    m_full = QJsonObject{{QStringLiteral("full"), true}, {QStringLiteral("agents"), allAgents}, {QStringLiteral("tasks"), allTasks},
                         {QStringLiteral("asks"), allAsks}, {QStringLiteral("messages"), allMessages}};
    if (!d.isEmpty())
        Q_EMIT delta(d);
    // A mirrored host's events come with its state: a watched agent's, if they changed.
    for (auto it = m_watching.cbegin(); it != m_watching.cend(); ++it)
        if (!it.value().isEmpty())
            sendEvents(it.value(), nullptr);
}

void Agents::sendEvents(const QString &agent, QObject *force)
{
    // A mirror's, else the agent's own events file ("convo": its conversation, from an agentsd that writes one).
    QJsonArray events;
    QJsonValue convo = QJsonValue::Undefined;
    for (const Source &s : std::as_const(m_sources)) {
        if (s.events.contains(agent))
            events = s.events.value(agent).toArray();
        if (s.convos.contains(agent))
            convo = s.convos.value(agent);
    }
    if (events.isEmpty() && convo.isUndefined()) {
        const QJsonObject own = readObject(file(QStringLiteral("events/") + safeFile(agent) + QStringLiteral(".json")));
        events = own.value(QStringLiteral("events")).toArray();
        if (own.contains(QStringLiteral("convo")))
            convo = own.value(QStringLiteral("convo"));
    }
    const QString json = compact(events) + (convo.isUndefined() ? QString() : compact(convo));
    const bool same = m_eventRows.value(agent) == json;
    m_eventRows.insert(agent, json);
    if (same && !force)
        return;
    QJsonObject payload{{QStringLiteral("eventsOf"), agent}, {QStringLiteral("events"), events}};
    if (!convo.isUndefined())
        payload.insert(QStringLiteral("convo"), convo);
    Q_EMIT delta(payload);
}

QJsonObject Agents::snapshot(QObject *who)
{
    const bool first = m_on.isEmpty();
    if (who && !m_on.contains(who)) {
        m_on.insert(who);
        connect(who, &QObject::destroyed, this, [this, who] { unsubscribe(who); });
    }
    if (first) {
        watch();
        read(QStringLiteral("local"));
        read(QStringLiteral("mirror"));
        merge();
    }
    return m_full;
}

void Agents::unsubscribe(QObject *who)
{
    m_on.remove(who);
    m_watching.remove(who);
    if (m_on.isEmpty())
        unwatch();
}

void Agents::events(QObject *who, const QString &agent)
{
    if (agent.isEmpty()) {
        m_watching.remove(who);
        return;
    }
    m_watching.insert(who, agent);
    sendEvents(agent, who);
}

QString Agents::defaultAgent()
{
    // PowOS's own agents run here (`powos ai`), so this box's default agent is PowOS AI - the same answer the phone
    // gives inside the PowOS session (Agents.kt: `if (powosSession()) POWOS_AI`). Without the CLI: none.
    return powosBin().isEmpty() ? QString() : QStringLiteral("PowOS AI");
}

bool Agents::answer(const QString &ask, const QString &behavior, const QString &reason)
{
    static const QRegularExpression name(QStringLiteral("^ask-[0-9a-f]{1,32}$"));
    if (!name.match(ask).hasMatch() || (behavior != QLatin1String("allow") && behavior != QLatin1String("deny")))
        return false;
    const QDir asks(file(QStringLiteral("asks")));
    if (!asks.exists())
        return false; // Nothing is waiting on an answer here: the agent asks at its terminal.
    const QJsonObject out{{QStringLiteral("answer"), behavior},
                          {QStringLiteral("reason"), reason.isEmpty() ? QJsonValue::Null : QJsonValue(reason)},
                          {QStringLiteral("by"), QStringLiteral("user")}};
    // powos-agent-ask polls for the file and re-reads it when it is half-written, but a rename is free: use one.
    QSaveFile f(asks.filePath(ask + QStringLiteral(".json")));
    if (!f.open(QIODevice::WriteOnly))
        return false;
    f.write(QJsonDocument(out).toJson(QJsonDocument::Compact));
    return f.commit();
}

bool Agents::message(const QString &role, const QString &text)
{
    if (!plainName(role) || text.isEmpty() || powosBin().isEmpty())
        return false;
    return QProcess::startDetached(powosBin(), {QStringLiteral("comms"), QStringLiteral("send"), role, text,
                                                QStringLiteral("--from"), QStringLiteral("user")});
}

bool Agents::type(const QString &host, const QString &session, const QString &text, const QString &key)
{
    if (!plainName(host) || !plainName(session) || powosBin().isEmpty())
        return false;
    if (!key.isEmpty() && key != QLatin1String("Enter") && key != QLatin1String("Escape"))
        return false;
    if (key.isEmpty() && text.isEmpty())
        return false;
    QStringList args{QStringLiteral("terms"), QStringLiteral("send"), host, session};
    if (!key.isEmpty())
        args << QStringLiteral("--key") << key;
    if (!text.isEmpty())
        args << text;
    return QProcess::startDetached(powosBin(), args);
}

bool Agents::interrupt(const QString &agent)
{
    // This box's sessions only: a pid means something on its own host alone, and a subagent ("<id>/<n>") has none.
    if (agent.contains(QLatin1Char('/')))
        return false;
    for (const QJsonValue &v : m_sources.value(QStringLiteral("local")).agents) {
        const QJsonObject a = v.toObject();
        if (a.value(QStringLiteral("id")).toString() != agent)
            continue;
        const int pid = a.value(QStringLiteral("pid")).toInt();
        return pid > 1 && ::kill(static_cast<pid_t>(pid), SIGINT) == 0;
    }
    return false;
}
