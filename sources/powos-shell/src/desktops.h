// desktops.*: KWin's virtual desktops as home's pages (docs/DESKTOP-KWIN-NATIVE.md): a window belongs to the desktop
// it opened on, and switching home's page switches KWin's current desktop - KWin hides, shows and slides the windows
// itself. Over KWin's D-Bus org.kde.KWin /VirtualDesktopManager (org.kde.KWin.VirtualDesktopManager).
#pragma once

#include <QHash>
#include <QJsonArray>
#include <QTimer>
#include <QList>
#include <QObject>
#include <QString>

class Windows;

/**
 * Desktop mode: powos-shell IS the desktop - its dock and launcher are the session's, and home's pages own KWin's
 * virtual desktops. Off, it is a layer beside Plasma's own panel and the user's desktops are only READ and followed.
 * POWOS_DESKTOP_MODE=1 (the session passes it at start), else the switch `powos-desktop-shell desktop on|off` writes
 * (~/.config/powos/desktop-mode): asked on every call, so flipping the switch reaches a shell that is already running.
 */
bool desktopMode();

class Desktops : public QObject {
    Q_OBJECT
public:
    /** [windows]: the window list, told about this (Windows::setDesktops) so a window can name its page. */
    Desktops(Windows *windows, QObject *parent = nullptr);
    /** [{id, name, index, current}] in KWin's order: index = the home page's index. Empty: no KWin on this bus. */
    QJsonArray list() const;
    /** KWin's current desktop becomes [index]; false: there is no such desktop. */
    bool setCurrent(int index);
    /**
     * Grows KWin's desktops to [count] when [create], and NEVER removes one: a desktop the user made, or one holding
     * a window, is not the page count's to delete (it was: a fresh one-page home wiped desktops 2..4). Creating is
     * desktop mode's alone - beside Plasma this reports KWin's list and changes nothing. The list after.
     */
    QJsonArray ensure(int count, bool create);
    /** The id of the desktop at [index], "" when there is none (windows.move). */
    QString idAt(int index) const;
    /** Each desktop id to its index, in one read: a window's page number without a read per window. */
    QHash<QString, int> indexes() const;

Q_SIGNALS:
    /** KWin's current desktop changed (by anyone): its index. */
    void currentChanged(int index);
    /** A desktop was added, removed or renamed (by anyone): the list again, so the page can follow KWin's count. */
    void changed(const QJsonArray &list);

private Q_SLOTS:
    void kwinCurrentChanged(const QString &id);
    void kwinSetChanged();

private:
    struct Desktop {
        uint position = 0;
        QString id;
        QString name;
    };
    /** KWin's desktops by position (one blocking property read: KWin answers at once). Empty: it did not answer. */
    QList<Desktop> fetch() const;
    QString current() const;
    Windows *m_windows;
    /** One "changed" per change: KWin sends countChanged AND desktopCreated for the same new desktop. */
    QTimer m_coalesce;
};
