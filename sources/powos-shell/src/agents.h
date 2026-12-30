// agents.*: the Agents view's rows on a PC, read from powos-agentsd's spool (docs/AGENTS-VIEW-DESIGN.md §3) - the
// Qt side of what AgentsSpool.kt does on the phone, so the SAME shell/ui/agents.tsx lights up on both hosts.
#pragma once

#include <QFileSystemWatcher>
#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QObject>
#include <QSet>
#include <QTimer>

/**
 * agents.*: which agents run on this box, their subagents, tasks, comms and asks, as powos-agentsd writes them -
 *   <spool>/state.json, messages.json, events/<agent>.json   this box's agents
 *   <spool>/mirror/<host>.json                               another host's, folded (the Mac's)
 * - merged by agent id (ids are host-prefixed, so hosts never collide). <spool> is the daemon's own choice:
 * POWOS_AGENTS_DIR, else $XDG_RUNTIME_DIR/agents, else $TMPDIR|/tmp/powos-agents-$USER (powos-agentsd spool_dir()).
 *
 * Nothing polls: a QFileSystemWatcher per folder, and only while a page is subscribed - an idle desktop costs
 * nothing, and a busy board never wakes the shell behind a page that doesn't show it. An absent or empty spool
 * (agentsd exits after 10 idle minutes) reads as "no agents", never as an error.
 *
 * Every row is passed through as the daemon wrote it: unknown fields ride along, a malformed file is skipped. The
 * spool is powos-agentsd's format with no stability promise, so this reads it tolerantly on purpose.
 */
class Agents : public QObject {
    Q_OBJECT
public:
    explicit Agents(QObject *parent = nullptr);

    /** Everything now ({ full: true, agents, tasks, asks, messages }); [who] is subscribed until unsubscribe(). */
    QJsonObject snapshot(QObject *who);
    /** [who] gets no more deltas; with nobody left, the watch goes and the spool is not read again. */
    void unsubscribe(QObject *who);
    /** [who] shows [agent]'s events and conversation (empty: none): "agents.delta" with eventsOf, now and on change. */
    void events(QObject *who, const QString &agent);
    /** The agent the shell opens for prompts and widget work. On a PowOS box that is PowOS AI itself (Agents.kt). */
    static QString defaultAgent();
    /** The user's answer to an ask: a file in <spool>/asks that powos-agent-ask is waiting on. False: not written. */
    bool answer(const QString &ask, const QString &behavior, const QString &reason);
    /** Mail to an agent's comms inbox, as the user (`powos comms send <role> <text> --from user`). */
    bool message(const QString &role, const QString &text);
    /** Into a session's terminal as typed there (`powos terms send`); [key] "Enter" / "Escape" alone is allowed. */
    bool type(const QString &host, const QString &session, const QString &text, const QString &key);
    /** Ends [agent]'s turn (SIGINT to its pid; the session stays). This box's agents only: a pid is host-local. */
    bool interrupt(const QString &agent);

Q_SIGNALS:
    /** An AgentsDelta (types.ts): only the rows whose JSON changed since the last one sent. */
    void delta(const QJsonObject &d);

private:
    /** What one source holds: "local" (state.json + messages.json) or "mirror:<host>". */
    struct Source {
        QJsonArray agents, tasks, messages, asks;
        /** A mirror carries its agents' events and conversations; a local agent's are its own events file. */
        QJsonObject events, convos;
    };
    void watch();
    void unwatch();
    void touched(const QString &source);
    void read(const QString &source);
    void merge();
    void sendEvents(const QString &agent, QObject *force);
    QString file(const QString &name) const;
    static QString safeFile(const QString &agent);

    QString m_dir;
    QFileSystemWatcher m_watcher;
    QTimer m_coalesce;
    QSet<QString> m_dirty;
    QHash<QString, Source> m_sources;
    /** The last merge as sent: each row's JSON by id, so a delta names only what really changed. */
    QHash<QString, QString> m_agentRows, m_taskRows, m_eventRows;
    QString m_askRows;
    QSet<QString> m_messageIds;
    QJsonObject m_full;
    /** The subscribed pages, and the agent each one watches (its Bridge; dropped when the page goes). */
    QSet<QObject *> m_on;
    QHash<QObject *, QString> m_watching;
};
