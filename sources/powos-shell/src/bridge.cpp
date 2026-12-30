#include "agents.h"
#include "bridge.h"
#include "audio.h"
#include "desktops.h"
#include "media.h"
#include "net.h"
#include "notifications.h"
#include "power.h"
#include "quick.h"
#include "server.h"
#include "services.h"
#include "status.h"

#include <KWindowEffects>
#include <QClipboard>
#include <QDesktopServices>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QProcess>
#include <QStandardPaths>
#include <QTimer>
#include <QUrl>
#include <QJsonDocument>
#include <QJsonObject>
#include <stdexcept>

namespace {
/** Any JSON value as text (QJsonDocument holds only objects and arrays: through a one-element array). */
QString toJson(const QJsonValue &v)
{
    const QByteArray wrapped = QJsonDocument(QJsonArray{v}).toJson(QJsonDocument::Compact);
    return QString::fromUtf8(wrapped.mid(1, wrapped.size() - 2));
}

struct Unsupported : std::runtime_error {
    using std::runtime_error::runtime_error;
};
}

Bridge::Bridge(const Services &services, QObject *parent)
    : QObject(parent)
    , m_services(services)
    , m_net(new Net(this))
{
    connect(m_net, &Net::reply, this, &Bridge::nativeMessage);
    connect(services.windows, &Windows::changed, this, [this](const QJsonArray &list) {
        emitEvent(QStringLiteral("windows.changed"), list);
        // A window opened or closed IS an app starting or ending here, so the run marks under the icons and the app
        // menu's window rows follow it (ui/running.ts keeps the host's map by this event; nothing polls).
        emitEvent(QStringLiteral("apps.running"), m_services.apps->running());
    });
    connect(services.apps, &Apps::changed, this, [this] { emitEvent(QStringLiteral("apps.changed"), QJsonValue::Null); });
    connect(services.theme, &Theme::changed, this, [this](const QJsonValue &t) { emitEvent(QStringLiteral("theme.changed"), t); });
    connect(services.ai, &Ai::changed, this, [this](const QJsonObject &c) { emitEvent(QStringLiteral("ai.changed"), c); });
    connect(services.desktops, &Desktops::currentChanged, this, [this](int index) { emitEvent(QStringLiteral("desktops.current"), index); });
    connect(Media::instance(), &Media::changed, this, [this](const QJsonObject &s) { emitEvent(QStringLiteral("media.changed"), s); });
    connect(services.desktops, &Desktops::changed, this, [this](const QJsonArray &list) { emitEvent(QStringLiteral("desktops.changed"), list); });
    connect(Notifications::instance(), &Notifications::changed, this, [this](const QJsonObject &l) { emitEvent(QStringLiteral("notifications.changed"), l); });
    connect(services.quick, &Quick::changed, this, [this](const QJsonObject &s) { emitEvent(QStringLiteral("qs.changed"), s); });
    connect(services.audio, &Audio::changed, this, [this] { emitEvent(QStringLiteral("audio.changed"), QJsonValue::Null); });
    connect(services.power, &Power::batteryChanged, this, [this](const QJsonObject &b) { emitEvent(QStringLiteral("battery.changed"), b); });
    connect(services.status, &SystemState::changed, this, [this](const QJsonObject &s) { emitEvent(QStringLiteral("system.status"), s); });
    connect(services.agents, &Agents::delta, this, [this](const QJsonObject &d) { emitEvent(QStringLiteral("agents.delta"), d); });
}

void Bridge::native(const QString &message)
{
    if (message == QLatin1String("b.hello")) {
        // The page draws its own wallpaper (system.glass): KWin's blur behind the window would be under that picture,
        // so the page frosts it itself (ui/glass.ts), as the phone's home without live blur does.
        if (!desktopWallpaper().isEmpty()) {
            Q_EMIT nativeMessage(QStringLiteral("b.state 0"));
            return;
        }
        // The compositor blurs behind this page's surfaces when KWin's blur effect is on (the page tints only, then).
        const bool blur = KWindowEffects::isEffectAvailable(KWindowEffects::BlurBehind);
        Q_EMIT nativeMessage(blur ? QStringLiteral("b.state 1") : QStringLiteral("b.state 0"));
        // HACK: KWin 6.7 announces blur as ext_background_effect_v1's capabilities event, which reaches KWindowSystem
        // ~0.5 s after the first window (measured on the phone: off at the page's hello, on 500 ms later), and
        // KWindowEffects has no signal for it - so a "no" is asked again. Real fix: a change signal in KWindowSystem
        // (or binding ext_background_effect_manager_v1 here and following its capabilities event).
        if (!blur)
            for (int ms : {500, 3000})
                QTimer::singleShot(ms, this, [this] {
                    if (KWindowEffects::isEffectAvailable(KWindowEffects::BlurBehind))
                        Q_EMIT nativeMessage(QStringLiteral("b.state 1"));
                });
    } else if (message.startsWith(QLatin1String("b.r "))) {
        Q_EMIT glass(message.mid(4));
    } else if (message.startsWith(QLatin1String("n.req "))) {
        m_net->command(message.mid(6));
    } else if (message == QLatin1String("s.reset")) {
        // A new port (the page loaded again): what the last one had open goes.
        m_net->reset();
    } else if (message.startsWith(QLatin1String("open "))) {
        const QUrl url(message.mid(5));
        if (url.scheme() == QLatin1String("https") || url.scheme() == QLatin1String("http") || url.scheme() == QLatin1String("mailto"))
            QDesktopServices::openUrl(url);
    }
    // Anything else (surface tiles "s.*", liquid glass "b.liquid"): not on this host, the page falls back.
}

void Bridge::emitEvent(const QString &name, const QJsonValue &data)
{
    Q_EMIT event(name, toJson(data));
}

void Bridge::call(int id, const QString &method, const QString &args)
{
    const QJsonArray a = QJsonDocument::fromJson(args.toUtf8()).array();
    try {
        Q_EMIT resolved(id, toJson(dispatch(method, a)));
    } catch (const std::exception &e) {
        Q_EMIT rejected(id, QString::fromUtf8(e.what()));
    }
}

/**
 * Inside the phone's Plasma app the launcher is PowOS's one launcher, the APK's overlay (PullHost, shell/ui/pull.tsx),
 * not this page's own column: "pull.open" asks it through Andromarchy's android-request ("launcher <kind> <how>",
 * AndroidRequests.java). The phone: POWOS_PLATFORM or /etc/powos/platform says so and the helper is on PATH; a desktop
 * PC has neither and keeps desktop.tsx's launcher.
 */
static QString requestHelper()
{
    static const QString helper = [] {
        QString platform = qEnvironmentVariable("POWOS_PLATFORM");
        if (platform.isEmpty()) {
            QFile f(QStringLiteral("/etc/powos/platform"));
            if (f.open(QIODevice::ReadOnly))
                platform = QString::fromUtf8(f.readAll()).trimmed();
        }
        return platform == QLatin1String("phone") ? QStandardPaths::findExecutable(QStringLiteral("android-request")) : QString();
    }();
    return helper;
}

/**
 * Whether the APK serves "launcher" now: it lists the verbs it answers in run/android-request.verbs (written when its
 * session service starts). Read on every ask, so an APK installed after this process started is used at once, and one
 * from before it (no such verb) leaves the page its own launcher (pull.open answers false).
 */
static bool overlayLauncher()
{
    if (requestHelper().isEmpty())
        return false;
    QFile verbs(qEnvironmentVariable("XDG_RUNTIME_DIR", QStringLiteral("/tmp")) + QStringLiteral("/android-request.verbs"));
    if (!verbs.open(QIODevice::ReadOnly))
        return false;
    return QString::fromUtf8(verbs.readAll()).split(QLatin1Char('\n')).contains(QStringLiteral("launcher"));
}

QJsonValue Bridge::dispatch(const QString &method, const QJsonArray &a)
{
    // Areas this host doesn't have yet reject with "unsupported", as the phone's does for desktop-only ones.
    if (method == QLatin1String("apps.list"))
        return m_services.apps->list();
    if (method == QLatin1String("apps.launch")) {
        if (!m_services.apps->launch(a.at(0).toString()))
            throw std::runtime_error("no such app: " + a.at(0).toString().toStdString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("apps.shortcuts"))
        return m_services.apps->shortcuts(a.at(0).toString());
    if (method == QLatin1String("apps.startShortcut"))
        return m_services.apps->startShortcut(a.at(0).toString(), a.at(1).toString());
    if (method == QLatin1String("apps.info"))
        return m_services.apps->info(a.at(0).toString());
    if (method == QLatin1String("apps.uninstall"))
        return m_services.apps->uninstall(a.at(0).toString());
    if (method == QLatin1String("apps.running"))
        return m_services.apps->running();
    if (method == QLatin1String("apps.close"))
        return m_services.apps->close(a.at(0).toString());
    if (method == QLatin1String("windows.list"))
        return m_services.windows->list();
    if (method == QLatin1String("windows.activate"))
        return m_services.windows->activate(a.at(0).toString());
    if (method == QLatin1String("windows.minimize"))
        return m_services.windows->minimize(a.at(0).toString());
    if (method == QLatin1String("windows.close"))
        return m_services.windows->close(a.at(0).toString());
    if (method == QLatin1String("windows.move"))
        return m_services.windows->move(a.at(0).toString(), a.at(1).toInt());
    // Home pages are KWin's virtual desktops. READING them is nobody's business but ours and answers on any KWin
    // session: the page shows which page a window is on, and follows KWin when the user switches desktops elsewhere.
    // CHANGING them is desktop mode's alone (desktops.h desktopMode), because beside Plasma the desktops are the
    // user's: ensure() once filled Plasma with a "Page 1" per home page (10-30, "why does the Plasma screen have so
    // many virtual desktops?" - 23 of them were still there on 12-30), and a page change must not take a Plasma
    // session to another desktop. So ensure() grows nothing here (it answers with KWin's list, unchanged) and
    // setCurrent says no, which is the one call followDesktops (ui/desktop.tsx) already treats as "then I follow".
    if (method == QLatin1String("desktops.list"))
        return m_services.desktops->list();
    if (method == QLatin1String("desktops.setCurrent")) {
        if (!desktopMode())
            throw Unsupported("unsupported: " + method.toStdString() + " (desktop mode off)");
        return m_services.desktops->setCurrent(a.at(0).toInt());
    }
    if (method == QLatin1String("desktops.ensure"))
        return m_services.desktops->ensure(a.at(0).toInt(), desktopMode());
    if (method == QLatin1String("qs.state"))
        return m_services.quick->state();
    if (method == QLatin1String("qs.caps"))
        return m_services.quick->caps();
    if (method == QLatin1String("qs.toggle"))
        return m_services.quick->toggle(a.at(0).toString());
    if (method == QLatin1String("qs.set"))
        return m_services.quick->set(a.at(0).toString(), a.at(1).toDouble());
    if (method == QLatin1String("qs.open"))
        return m_services.quick->open(a.at(0).toString());
    if (method == QLatin1String("qs.listening")) {
        m_services.quick->listening(a.at(0).toBool());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("audio.outputs"))
        return m_services.audio->outputs();
    if (method == QLatin1String("audio.setOutput")) {
        if (!m_services.audio->setOutput(a.at(0).toString()))
            throw std::runtime_error("no such output: " + a.at(0).toString().toStdString());
        return QJsonValue::Null;
    }
    // notifications.*: the session's own notifications, watched off Plasma's server (notifications.h). Every call is
    // additive - a host whose server has no watcher answers an empty list, never an error.
    if (method == QLatin1String("notifications.list"))
        return Notifications::instance()->list();
    if (method == QLatin1String("notifications.open"))
        return Notifications::instance()->open(a.at(0).toString());
    if (method == QLatin1String("notifications.action"))
        return Notifications::instance()->action(a.at(0).toString(), a.at(1).toInt());
    if (method == QLatin1String("notifications.dismiss"))
        return Notifications::instance()->dismiss(a.at(0).toString());
    if (method == QLatin1String("notifications.clearAll")) {
        Notifications::instance()->clearAll();
        return QJsonValue::Null;
    }
    // Nothing to grant on Linux: left unsupported, the panel offers "allow the launcher to show your notifications"
    // (ui/notifications.tsx) for a permission screen no PC has.
    if (method == QLatin1String("notifications.access"))
        return QJsonValue::Null;
    // media.*: whatever plays over MPRIS2 (media.h), in the shape the phone's cards already read.
    if (method == QLatin1String("media.state"))
        return Media::instance()->state();
    if (method == QLatin1String("media.control")) {
        Media::instance()->control(a.at(0).toString(), a.at(1).toString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("media.seek")) {
        Media::instance()->seek(a.at(0).toString(), a.at(1).toDouble());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("media.output")) {
        if (!Media::instance()->output())
            throw Unsupported("unsupported: " + method.toStdString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("panel.height")) {
        Q_EMIT surfaceHeight(a.at(0).toInt());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("pull.open")) {
        if (requestHelper().isEmpty())
            throw Unsupported("unsupported: " + method.toStdString());
        if (!overlayLauncher())
            return false;
        const QString kind = a.at(0).toString() == QLatin1String("ai") ? QStringLiteral("ai") : QStringLiteral("apps");
        const QString how = QString::fromUtf8(QJsonDocument(a.at(1).toObject()).toJson(QJsonDocument::Compact));
        return QProcess::startDetached(requestHelper(), {QStringLiteral("launcher"), kind, how});
    }
    if (method == QLatin1String("store.get"))
        return m_services.store->get(a.at(0).toString());
    if (method == QLatin1String("store.set")) {
        m_services.store->set(a.at(0).toString(), a.at(1));
        return QJsonValue::Null;
    }
    if (method == QLatin1String("theme.get"))
        return m_services.theme->get();
    if (method == QLatin1String("theme.list"))
        return m_services.theme->list();
    if (method == QLatin1String("theme.pick"))
        return m_services.theme->pick(a.at(0).toString());
    // agents.*: powos-agentsd's spool (agents.h). Subscribed per page - this Bridge is the subscriber, so a page that
    // goes takes its watch with it and an idle desktop reads nothing.
    if (method == QLatin1String("agents.snapshot"))
        return m_services.agents->snapshot(this);
    if (method == QLatin1String("agents.unsubscribe")) {
        m_services.agents->unsubscribe(this);
        return QJsonValue::Null;
    }
    if (method == QLatin1String("agents.events")) {
        m_services.agents->events(this, a.at(0).toString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("agents.default")) {
        const QString name = Agents::defaultAgent();
        return name.isEmpty() ? QJsonValue::Null : QJsonValue(name);
    }
    if (method == QLatin1String("agents.answer"))
        return m_services.agents->answer(a.at(0).toString(), a.at(1).toString(), a.at(2).toString());
    if (method == QLatin1String("agents.message"))
        return m_services.agents->message(a.at(0).toString(), a.at(1).toString());
    if (method == QLatin1String("agents.type"))
        return m_services.agents->type(a.at(0).toString(), a.at(1).toString(), a.at(2).toString(), a.at(3).toString());
    if (method == QLatin1String("agents.interrupt"))
        return m_services.agents->interrupt(a.at(0).toString());
    // The agents' notification is Plasma's on this host, not this shell's: nothing of ours was ever tapped to open.
    if (method == QLatin1String("agents.takeOpen"))
        return false;
    // "new widget" / "new app" with PowOS AI: a turn of the manager's own chat, which is this host's agent.
    if (method == QLatin1String("agents.newWidget") || method == QLatin1String("agents.newApp")) {
        if (Agents::defaultAgent().isEmpty())
            return QStringLiteral("agents");
        const bool widget = method.endsWith(QLatin1String("Widget"));
        m_services.ai->send(widget ? QStringLiteral("Make me a new home-screen widget. Ask me what it should show first.")
                                   : QStringLiteral("Make me a new PowOS app. Ask me what it should do first."));
        return QStringLiteral("started");
    }
    if (method == QLatin1String("ai.chat"))
        return m_services.ai->chat();
    if (method == QLatin1String("ai.send")) {
        m_services.ai->send(a.at(0).toString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("system.glass")) {
        const QString file = desktopWallpaper();
        if (file.isEmpty())
            return QJsonObject{{QStringLiteral("wallpaper"), QJsonValue::Null}, {QStringLiteral("blurBehind"), false}};
        const QString rev = QString::number(QFileInfo(file).lastModified().toMSecsSinceEpoch());
        return QJsonObject{{QStringLiteral("wallpaper"), QJsonObject{{QStringLiteral("url"), QStringLiteral("./_wallpaper?r=") + rev},
                                                                    {QStringLiteral("rev"), rev}, {QStringLiteral("source"), QStringLiteral("file")}}},
                           {QStringLiteral("blurBehind"), false}};
    }
    // Agents' mail comes as comms notifications on this host (Plasma's), not into the page yet.
    if (method == QLatin1String("ai.mail"))
        return QJsonArray{};
    // What every page asks at start (app.tsx): no system bars or keyboard inside a layer surface.
    if (method == QLatin1String("system.insets"))
        return QJsonObject{{QStringLiteral("top"), 0}, {QStringLiteral("bottom"), 0}, {QStringLiteral("left"), 0},
                           {QStringLiteral("right"), 0}, {QStringLiteral("keyboard"), 0}};
    // The system row: the battery, the status icons and the power profile, from UPower / NetworkManager / BlueZ /
    // PowerProfiles (power.h, status.h). Each answers a neutral value on a machine that has no such hardware - a
    // tower's battery is level null - so the shared components light up here exactly as they do on the phone.
    if (method == QLatin1String("system.battery"))
        return m_services.power->battery();
    if (method == QLatin1String("system.status"))
        return m_services.status->status();
    if (method == QLatin1String("power.profile"))
        return m_services.power->profile();
    if (method == QLatin1String("power.setProfile")) {
        QString why;
        if (!m_services.power->setProfile(a.at(0).toString(), &why))
            throw std::runtime_error(why.toStdString());
        return m_services.power->profile();
    }
    // The launcher's inline math answer copies with this (searchsources.ts copyValue), and it was the one row on the
    // search panel that silently did nothing. QtWebEngine shuts both of the page's own ways here - execCommand("copy")
    // answers false, and navigator.clipboard.writeText never settles at all (measured on the offscreen instance: the
    // promise hangs, so awaiting it wedges the caller) - which leaves the host. Text only.
    if (method == QLatin1String("clipboard.read"))
        return QGuiApplication::clipboard()->text();
    if (method == QLatin1String("clipboard.write")) {
        QGuiApplication::clipboard()->setText(a.at(0).toString());
        return QJsonValue::Null;
    }
    if (method == QLatin1String("usage.recent"))
        return QJsonArray{};
    throw Unsupported("unsupported: " + method.toStdString());
}

QString bridgeScript()
{
    QFile channel(QStringLiteral(":/qtwebchannel/qwebchannel.js"));
    if (!channel.open(QIODevice::ReadOnly))
        qFatal("powos-shell: no qwebchannel.js in QtWebEngine's resources");
    // PowosHost exists from the first line of the page on (bridge.ts picks its host when it loads); calls made before
    // the channel is up wait in a queue. Answers go to window.__powosHost as on the phone.
    return QString::fromUtf8(channel.readAll()) + QStringLiteral(R"JS(
;(() => {
  const queue = [];
  let host = null;
  window.PowosHost = {
    name: "powos",
    launcherOverlay: )JS") + (requestHelper().isEmpty() ? QStringLiteral("false") : QStringLiteral("true")) + QStringLiteral(R"JS(,
    call(id, method, args) { host ? host.call(id, method, args) : queue.push([id, method, args]); },
  };
  new QWebChannel(qt.webChannelTransport, (channel) => {
    host = channel.objects.host;
    host.resolved.connect((id, json) => window.__powosHost.resolve(id, JSON.parse(json)));
    host.rejected.connect((id, message) => window.__powosHost.reject(id, message));
    host.event.connect((name, json) => window.__powosHost.emit(name, JSON.parse(json)));
    for (const [id, method, args] of queue.splice(0)) host.call(id, method, args);
    // The native port (apps/native.ts), as the phone's ShellNative hands one over: text both ways.
    host.nativeMessage.connect((text) => port && port.postMessage(text));
    for (const text of early.splice(0)) host.native(text);
  });
  let port = null;
  const early = [];
  window.PowosNative = {
    postMessage(message) {
      if (message !== "connect") return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = (e) => typeof e.data === "string" && (host ? host.native(e.data) : early.push(e.data));
      window.postMessage("powos-native", "*", [channel.port2]);
    },
  };
})();
)JS");
}
