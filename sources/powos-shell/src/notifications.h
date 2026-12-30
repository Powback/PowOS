// notifications.*: this session's Linux notifications in the page (docs/DESKTOP-SHELL.md). PowOS does NOT own
// org.freedesktop.Notifications - plasmashell does, and a second owner is a conflict, not a feature: whoever takes
// the name last gets every notification and the other side goes dark. So this is Plasma's own watcher route
// (org.kde.NotificationManager.RegisterWatcher, KDE Connect's way, already proven in
// targets/android/session/powos-plasma-bridge): we export /NotificationWatcher, the server hands us every
// notification it takes, and acting on a card goes back the same way (InvokeAction, CloseNotification). Plasma keeps
// its history and its panel applet; this only reads and acts, so no notification is ever lost by us being here.
//
// One per process, shared by every page's Bridge (home and panel, one surface per screen). Another notification
// server (GNOME's, dunst) has no RegisterWatcher: the call fails, available stays false, and the page's panel shows
// an empty list instead of an error (shell/ui/notifications.tsx).
#pragma once

#include <QJsonObject>
#include <QList>
#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantMap>

class QDBusServiceWatcher;

class Notifications : public QObject {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.kde.NotificationWatcher")
public:
    /** The one per process; it registers the watcher the first time it is asked for (the Bridge's constructor). */
    static Notifications *instance();

    /**
     * NotificationList (types.ts): [available] a notification server took our watcher, [snooze] false (Plasma's server
     * has none, so the cards show no Snooze), [items] oldest first as the panel wants them.
     */
    QJsonObject list() const;
    /** Its default action ("default"), then closed unless it is resident. False: no such card, or it has no tap. */
    bool open(const QString &key);
    /** [key]'s button [index] (list order, the default lifted out), then closed unless resident. */
    bool action(const QString &key, int index);
    /** org.freedesktop.Notifications.CloseNotification: gone from Plasma's history and its applet too. */
    bool dismiss(const QString &key);
    /** Every card that says it is clearable (a resident one - a media control - stays, as it does in Plasma). */
    void clearAll();

public Q_SLOTS:
    /**
     * The server's call for each notification it takes (plasma-workspace sends these nine to every watcher; [id] is
     * the same id it answered the sending app with, so it is what InvokeAction and CloseNotification take).
     */
    Q_SCRIPTABLE void Notify(uint id, const QString &app, uint replaces, const QString &icon, const QString &summary,
                             const QString &body, const QStringList &actions, const QVariantMap &hints, int timeout);
    /**
     * The server's call when a notification is closed for good - dismissed, withdrawn by its app, or cleared. NOT
     * when its popup merely times out: measured on Plasma 6.8.4 (2026-12-30), a 3 s notification's popup went and no
     * watcher call followed, which is exactly right - Plasma keeps it in its history, so the shade keeps the card.
     */
    Q_SCRIPTABLE void CloseNotification(uint id);

Q_SIGNALS:
    /** The list again ("notifications.changed"), on every arrival, close and clear. */
    void changed(const QJsonObject &list);

private Q_SLOTS:
    /** The notification server came or went: plasmashell's restart drops our registration and renumbers its ids. */
    void serverOwnerChanged(const QString &service, const QString &oldOwner, const QString &newOwner);

private:
    /** One live notification: the card the page gets, plus what acting on it needs. */
    struct Item {
        uint id = 0;
        QJsonObject card;
        /** Its action keys in the card's button order (the "default" one is not among them). */
        QStringList keys;
        bool hasDefault = false;
        /** hints["resident"]: its own action does not close it (Plasma's media controls). */
        bool resident = false;
    };

    explicit Notifications(QObject *parent = nullptr);
    void registerWatcher();
    /** Index in m_items, or -1: "plasma:<id>" is the only key shape this host makes. */
    int find(const QString &key) const;
    void invoke(uint id, const QString &key);
    void close(uint id);
    void publish();

    QList<Item> m_items;
    QDBusServiceWatcher *m_watch = nullptr;
    bool m_exported = false;
    bool m_available = false;
};
