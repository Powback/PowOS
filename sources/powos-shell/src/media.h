// media.*: what plays on this desktop, over MPRIS2 (docs/DESKTOP-SHELL.md). Every org.mpris.MediaPlayer2.* on the
// session bus - a browser tab, a music player, a phone over Bluetooth through mpris-proxy - as the MediaState the
// phone's cards already read (shell/types.ts, shell/ui/media.tsx): one per process, shared by every page's Bridge.
#pragma once

#include <QHash>
#include <QJsonObject>
#include <QObject>
#include <QStringList>
#include <QTimer>
#include <QVariantMap>

class QDBusMessage;
class QNetworkAccessManager;

class Media : public QObject {
    Q_OBJECT
public:
    /** The one per process (the page's bridge is per page, the bus watch is not). */
    static Media *instance();

    /**
     * MediaState (types.ts): available, the shown session's fields on top and sessions[] under them - every player
     * with a track, playing first, at most four. Nothing playing: { available: false, playing: false }, which is what
     * the cards read as "no card".
     */
    QJsonObject state();
    /** "toggle" | "play" | "pause" | "next" | "previous" | "open" on [pkg]'s player, or the shown one when it is empty. */
    void control(const QString &command, const QString &pkg);
    /** [seconds] into [pkg]'s track (MPRIS SetPosition, which takes the track's id with it). */
    void seek(const QString &pkg, double seconds);
    /**
     * Where the sound goes: MPRIS says nothing about it, so the card's chip opens the system's own audio page
     * (kcmshell6 kcm_pulseaudio) until an audio service here can offer the devices themselves. False: no such page.
     */
    bool output();
    /** Whether anything is on the bus at all: the panel's pill asks before it draws. */
    bool any() const { return !m_players.isEmpty(); }

Q_SIGNALS:
    /** The state again, coalesced at 50 ms (a player sends several PropertiesChanged for one track change). */
    void changed(const QJsonObject &state);

private Q_SLOTS:
    /** A player came or went (org.freedesktop.DBus NameOwnerChanged, every name: the MPRIS ones are picked here). */
    void nameOwnerChanged(const QString &name, const QString &oldOwner, const QString &newOwner);
    /** A player's properties changed; the message says which (its unique name, m_owners). */
    void playerChanged(const QDBusMessage &message);

private:
    /** One player on the bus. [props]: the Player interface, read once and kept current by PropertiesChanged. */
    struct Player {
        QString bus;
        /** The bus name's suffix ("firefox.instance_1_7"): the page's `package`, what control/seek name. */
        QString key;
        QString app;
        QVariantMap props;
        /** µs into the track, and the monotonic ms it was read at (MPRIS Position does not tick on its own). */
        qint64 position = 0;
        qint64 positionAt = 0;
        /** Rises when a player appears or starts playing: the shown session is the newest playing one, as Plasma's. */
        qint64 active = 0;
        /** Epoch ms it stopped playing (MediaState.idle), 0 while it plays. */
        qint64 pausedAt = 0;
    };

    explicit Media(QObject *parent = nullptr);
    void add(const QString &bus);
    void remove(const QString &bus);
    /** Player and root properties in one go, at start and whenever a player appears. */
    void read(Player &p);
    QJsonObject session(Player &p);
    /** The order every list here uses: a playing session first, then whichever played last (state() and find()). */
    static bool before(const Player &a, const Player &b);
    /** The state again to the page, unless it is the one already sent. */
    void publish();
    /** The 1 s Position read: only once a page has asked for the state, and only while something plays. */
    void retick();
    Player *find(const QString &pkg);
    /** mpris:artUrl as an id for /_media/<id>: empty while a remote one is still being fetched. */
    QString art(const QString &url);
    void fetch(const QString &url, const QString &file, const QString &id);

    QList<Player> m_players;
    /** A player's unique bus name (":1.42") to its well-known one: PropertiesChanged only carries the unique one. */
    QHash<QString, QString> m_owners;
    QTimer m_coalesce;
    QTimer m_tick;
    qint64 m_stamp = 0;
    bool m_asked = false;
    QJsonObject m_sent;
    QNetworkAccessManager *m_net = nullptr;
    QStringList m_fetching;
};

/**
 * The picture behind /_media/<id> (server.cpp): a readable local file a player offered as its art, or empty for an id
 * no player gave - the page's ids are the only ones served, so a path never comes from the page.
 */
QString mediaArtFile(const QString &id);
