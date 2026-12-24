// PowOS Monitor plasmoid — live graphs only: GPU util, VRAM, temps, power,
// CPU, RAM, network. One process spawn per 3s tick; CPU% and net rates are
// computed from /proc deltas in QML. The identity/containers panel is the
// separate "PowOS Overview" widget.
import QtQuick
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import org.kde.plasma.components as PC3
import org.kde.kirigami as Kirigami
import org.kde.plasma.plasma5support as P5Support

PlasmoidItem {
    id: root

    // Polling slow-down, read once: interval_scale=N in /etc/powos/widgets.conf (default 1 - real hardware unchanged).
    // Every poll spawns processes; an emulated CPU (PowOS in a browser) can't afford that every few seconds, so
    // emulated targets set it high.
    property real intervalScale: 1
    P5Support.DataSource {
        engine: "executable"
        connectedSources: ["sed -n 's/^interval_scale=//p' /etc/powos/widgets.conf 2>/dev/null"]
        onNewData: (source, data) => {
            var v = parseFloat(data.stdout)
            if (v >= 1) root.intervalScale = v
            disconnectSource(source)
        }
    }
    preferredRepresentation: fullRepresentation
    Layout.minimumWidth: Kirigami.Units.gridUnit * 16
    Layout.minimumHeight: Kirigami.Units.gridUnit * 10

    property int maxSamples: 100                 // 100 × 3s = 5 min window
    // GPU histories are keyed by UUID, never discovery order or model name.
    property var gpus: []
    property var gpuHistory: ({})
    readonly property var noGpu: ({uuid: "sysfs", index: "", pci: "", name: "", util: NaN, vram: NaN, total: NaN, temp: NaN, power: NaN, clock: NaN,
                                   memClock: NaN, hist_util: [], hist_vram: [], hist_temp: [], hist_power: []})
    property string ramInfo: ""                                 // "DDR5 6000 MT/s" from hwinfo cache
    // CPU
    property var histCpu: [];   property var histCpuTempS: []
    property real curCpu: 0;    property real curCpuTemp: 0
    property real curFreq: 0;   property real load1: 0
    property real prevCpuTotal: 0; property real prevCpuIdle: 0
    // Per-core: [{pct}] current utilization for the bar background
    property var coreUtils: []
    property var prevCores: []   // [{total, idle}] from last tick
    // RAM
    property var histRam: []
    property real ramTotal: 0;  property real curRam: 0        // GiB
    // NET (MB/s)
    property var histRx: [];    property var histTx: []
    property real curRx: 0;     property real curTx: 0
    property real prevRxB: -1;  property real prevTxB: -1
    property double prevNetMs: 0
    // DISK I/O (MB/s, whole-disk totals from /proc/diskstats sectors × 512)
    property var histDr: [];    property var histDw: []
    property real curDr: 0;     property real curDw: 0
    property real prevDrS: -1;  property real prevDwS: -1
    property double prevDiskMs: 0

    // Top offenders (10s poll): [{name,val}] each
    property var topCpu: [];  property var topMem: [];  property var topIo: []
    property var topNet: []   // by connection count (bandwidth needs root)

    // Line 1: aggregate cpu, lines 2..N+1: per-core cpuN, then __END_CPU__
    // then mem | net | gpu-csv | Tctl | freq | load1 | diskstats
    readonly property string fastCmd:
        "grep '^cpu' /proc/stat; echo __END_CPU__; " +
        "awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo; " +
        "awk 'NR>2 {gsub(/:/,\" \"); rx+=$2; tx+=$10} END{print rx, tx}' /proc/net/dev; " +
        // Every probe prints exactly one line, whatever the machine has: a pipeline whose first command is missing
        // still succeeds, printing nothing - the lines shifted and every value read 0 (no nvidia-smi: AMD, Intel,
        // phones; no lm_sensors).
        // GPU: util,vram used,vram total (MiB),temp,power (W),clock,memory clock (MHz) - a field the GPU doesn't report
        // is empty (shown as absent, not 0). NVIDIA (nvidia-smi), else AMD (amdgpu sysfs), else Qualcomm Adreno (kgsl:
        // phones; its memory is the system's, no power reading).
        "{ python3 /usr/lib/powos/desktop_gpu.py 2>/dev/null; " +
        "for d in /sys/class/drm/card[0-9]*/device; do [ -r $d/gpu_busy_percent ] || continue; h=$(ls -d $d/hwmon/hwmon* 2>/dev/null | head -1); " +
        "echo \"$(cat $d/gpu_busy_percent),$(awk '{print int($1/1048576)}' $d/mem_info_vram_used 2>/dev/null),$(awk '{print int($1/1048576)}' $d/mem_info_vram_total 2>/dev/null)," +
        "$(awk '{print int($1/1000)}' $h/temp1_input 2>/dev/null),$(awk '{printf \"%.1f\", $1/1000000}' $h/power1_average 2>/dev/null)," +
        "$(awk '/\\*/{print $2+0}' $d/pp_dpm_sclk 2>/dev/null),$(awk '/\\*/{print $2+0}' $d/pp_dpm_mclk 2>/dev/null)\"; break; done; " +
        "K=/sys/class/kgsl/kgsl-3d0; [ -r $K/gpu_busy_percentage ] && echo \"$(tr -dc 0-9 < $K/gpu_busy_percentage),,,$(awk '{print int($1/1000)}' $K/temp 2>/dev/null),,$(awk '{print int($1/1000000)}' $K/gpuclk 2>/dev/null),\"; " +
        "} | head -1 | grep . || echo na; " +
        // CPU temperature: lm_sensors' Tctl (AMD), else the hottest CPU thermal zone (ARM: phones, boards).
        "{ sensors 2>/dev/null | awk '/^Tctl:/{gsub(/[+°C]/,\"\"); print $2; exit}'; " +
        "for z in /sys/class/thermal/thermal_zone*; do case $(cat $z/type 2>/dev/null) in *cpu*|*CPU*) cat $z/temp 2>/dev/null;; esac; done | " +
        "awk '$1>m{m=$1} END{if(m) printf \"%.1f\\n\", m/1000}'; } | head -1 | grep . || echo 0; " +
        "awk '/^cpu MHz/{s+=$4; n++} END{if(n) printf \"%.2f\\n\", s/n/1000; else print 0}' /proc/cpuinfo; " +
        "cut -d' ' -f1 /proc/loadavg; " +
        "awk '$3 ~ /^(nvme[0-9]+n[0-9]+|sd[a-z]+)$/ {r+=$6; w+=$10} END{print r, w}' /proc/diskstats"
    // Top offenders per resource, each line "comm value container". Disk sampler
    // uses grep -s (gawk fatals on unreadable/vanished /proc files); per-process
    // io = own processes only.
    //
    // Container attribution: rc() maps a host PID to its owning podman container.
    // rootless podman puts a container's processes under a libpod-<64hex>.scope
    // cgroup; `podman ps --no-trunc` lists that same 64-hex id → name. A PID with
    // no container cgroup (or a container we can't see, e.g. root-owned) → "host".
    // podman absent → empty map → everything resolves to "host" (graceful).
    readonly property string mediumCmd:
        "CM=$(mktemp); podman ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null > $CM || true; " +
        "rc(){ cid=$(grep -hoE '[0-9a-f]{64}' /proc/\"$1\"/cgroup 2>/dev/null | head -1); n=''; " +
        "[ -n \"$cid\" ] && n=$(awk -v c=\"$cid\" '$1==c{print $2; exit}' $CM); " +
        "[ -n \"$n\" ] && printf '%s' \"$n\" || printf host; }; " +
        "ps -eo pid,%cpu,comm --sort=-%cpu --no-headers | head -3 | while read pid val comm; do echo \"$comm $val $(rc $pid)\"; done; " +
        "echo __M__; " +
        "ps -eo pid,%mem,comm --sort=-%mem --no-headers | head -3 | while read pid val comm; do echo \"$comm $val $(rc $pid)\"; done; " +
        "echo __D__; " +
        "T1=$(mktemp); T2=$(mktemp); " +
        // Only this user's /proc/PID/io (the only readable ones without root): globbing every pid made each
        // refresh try the others too - on Android each try is an SELinux denial in the log (11-09 razr).
        "IOF=$(find /proc -mindepth 1 -maxdepth 1 -user \"$(id -u)\" -name '[0-9]*' -printf '%p/io\\n' 2>/dev/null); " +
        "grep -sH -E '^(read_bytes|write_bytes)' $IOF </dev/null | awk -F: '{s[$1]+=$3} END{for(f in s) print f, s[f]}' > $T1; " +
        "sleep 1; " +
        "grep -sH -E '^(read_bytes|write_bytes)' $IOF </dev/null | awk -F: '{s[$1]+=$3} END{for(f in s) print f, s[f]}' > $T2; " +
        "awk 'NR==FNR{a[$1]=$2; next} ($1 in a) && ($2>a[$1]) {d=$2-a[$1]; split($1,p,\"/\"); pid=p[3]; cf=\"/proc/\"pid\"/comm\"; c=\"?\"; if((getline c < cf)>0) close(cf); print d, pid, c}' $T1 $T2 | sort -k1 -rn | head -3 | while read d pid c; do mb=$(awk -v x=\"$d\" 'BEGIN{printf \"%.2f\", x/1048576}'); echo \"$c $mb $(rc $pid)\"; done; " +
        "rm -f $T1 $T2; " +
        // Per-process net BANDWIDTH needs root (nethogs); unprivileged proxy is
        // socket ownership — who's actively talking, by connection count.
        "echo __N__; " +
        "ss -tunp 2>/dev/null | grep -oE 'users:\\(\\(\"[^\"]+\",pid=[0-9]+' | sed -E 's/users:\\(\\(//; s/\"//g; s/,pid=/ /' | awk '{cnt[$1]++; pid[$1]=$2} END{for(c in cnt) print c, cnt[c], pid[c]}' | sort -k2 -rn | head -3 | while read comm cnt pid; do echo \"$comm $cnt $(rc $pid)\"; done; " +
        "echo __HW__; " +
        "cat /var/lib/powos/state/hwinfo.json 2>/dev/null || echo '{}'; " +
        "rm -f $CM"

    function pushHist(arr, v) { var a = arr.slice(); a.push(v); if (a.length > maxSamples) a.shift(); return a }

    P5Support.DataSource {
        id: exec
        engine: "executable"
        connectedSources: []
        onNewData: function(source, data) {
            disconnectSource(source)
            if (source === root.mediumCmd) root.parseMedium(data.stdout || "")
            else root.parseFast(data.stdout || "")
        }
    }
    Timer { interval: 3000 * root.intervalScale; running: true; repeat: true; triggeredOnStart: true
            onTriggered: exec.connectSource(root.fastCmd) }
    Timer { interval: 10000 * root.intervalScale; running: true; repeat: true; triggeredOnStart: true
            onTriggered: exec.connectSource(root.mediumCmd) }

    // each line is "name value container" (container may be absent → "host").
    // comm is a single token, so name is field 0; value + container trail it.
    function parseOffenders(txt, unit) {
        var out = []
        txt.trim().split("\n").forEach(function(ln) {
            var f = ln.trim().split(/\s+/)
            if (f.length < 2) return
            var hasCtr = f.length >= 3
            var ctr = hasCtr ? f[f.length - 1] : "host"
            var valF = hasCtr ? f[f.length - 2] : f[f.length - 1]
            var nameEnd = hasCtr ? f.length - 2 : f.length - 1
            out.push({ name: f.slice(0, nameEnd).join(" "),
                       val: (parseFloat(valF) || 0).toFixed(1) + unit,
                       ctr: ctr })
        })
        return out
    }
    function parseMedium(out) {
        var seg = out.split("__M__")
        topCpu = parseOffenders(seg[0], "%")
        if (seg.length < 2) return
        var rest = seg[1].split("__D__")
        topMem = parseOffenders(rest[0], "%")
        if (rest.length < 2) return
        var tail = rest[1].split("__N__")
        topIo = parseOffenders(tail[0], " MB/s")
        if (tail.length < 2) return
        var last = tail[1].split("__HW__")
        topNet = parseOffenders(last[0], " conns")
        if (last.length > 1) {
            try {
                var hw = JSON.parse(last[1].trim())
                if (hw.ram_type && hw.ram_speed_mts)
                    ramInfo = hw.ram_type + " " + hw.ram_speed_mts + " MT/s" + (hw.dimms ? " · " + hw.dimms + " DIMMs" : "")
            } catch (e) { /* cache absent until powos-hwinfo runs once */ }
        }
    }

    // Charts repaint themselves via onSeriesChanged — never reference chart ids
    // from here (fullRepresentation is a separate component scope).
    function parseFast(out) {
        // Split at the sentinel — everything before __END_CPU__ is cpu lines,
        // after it is the 7 fixed lines (mem, net, gpu, Tctl, freq, load, disk).
        var parts = out.split("__END_CPU__")
        if (parts.length < 2) return
        var cpuLines = parts[0].trim().split("\n")
        var L = parts[1].trim().split("\n")
        if (L.length < 7) return

        // Aggregate cpu (first "cpu " line)
        if (cpuLines.length > 0) {
            var c = cpuLines[0].trim().split(/\s+/).slice(1).map(Number)
            if (c.length >= 5) {
                var total = c.reduce(function(a,b){ return a+b }, 0)
                var idle = c[3] + (c[4] || 0)
                if (prevCpuTotal > 0 && total > prevCpuTotal) {
                    var dT = total - prevCpuTotal, dI = idle - prevCpuIdle
                    curCpu = Math.max(0, Math.min(100, 100 * (dT - dI) / dT))
                    histCpu = pushHist(histCpu, curCpu)
                }
                prevCpuTotal = total; prevCpuIdle = idle
            }
        }

        // Per-core lines (cpu0, cpu1, …) → coreUtils as [{pct}]
        var newCores = [], newPrev = []
        for (var ci = 1; ci < cpuLines.length; ci++) {
            var cl = cpuLines[ci].trim()
            if (cl.indexOf("cpu") !== 0) continue
            var cv = cl.split(/\s+/).slice(1).map(Number)
            if (cv.length < 5) continue
            var ct = cv.reduce(function(a,b){ return a+b }, 0)
            var ci2 = cv[3] + (cv[4] || 0)
            var pct = 0
            if (prevCores.length > newCores.length) {
                var p = prevCores[newCores.length]
                if (p && ct > p.total) {
                    var cdt = ct - p.total, cdi = ci2 - p.idle
                    pct = Math.max(0, Math.min(100, 100 * (cdt - cdi) / cdt))
                }
            }
            newCores.push({ pct: pct })
            newPrev.push({ total: ct, idle: ci2 })
        }
        coreUtils = newCores
        prevCores = newPrev

        var m = L[0].trim().split(/\s+/).map(Number)
        if (m.length >= 2 && m[0] > 0) {
            ramTotal = m[0] / 1048576
            curRam = (m[0] - m[1]) / 1048576
            histRam = pushHist(histRam, curRam)
        }
        var n = L[1].trim().split(/\s+/).map(Number)
        if (n.length >= 2) {
            var now = Date.now()
            if (prevRxB >= 0 && now > prevNetMs) {
                var dt = (now - prevNetMs) / 1000
                curRx = Math.max(0, (n[0] - prevRxB) / dt / 1048576)
                curTx = Math.max(0, (n[1] - prevTxB) / dt / 1048576)
                histRx = pushHist(histRx, curRx)
                histTx = pushHist(histTx, curTx)
            }
            prevRxB = n[0]; prevTxB = n[1]; prevNetMs = now
        }
        var g = L[2].trim(), samples = []
        if (g.charAt(0) === "[") {
            try { samples = JSON.parse(g) } catch (e) { samples = [] }
        } else if (g !== "na" && g.indexOf(",") > 0) {
            samples = [{uuid: "sysfs", index: "", pci: "", name: "GPU", values: g.split(",").map(function(s) { var n = parseFloat(s); return isNaN(n) ? null : n })}]
        }
        var nextHistory = {}, nextGpus = []
        for (var gi = 0; gi < samples.length; gi++) {
            var gpu = samples[gi], old = gpuHistory[gpu.uuid] || {}, v = gpu.values
            var entry = {uuid: gpu.uuid, index: gpu.index, pci: gpu.pci, name: gpu.name, values: v}
            var keys = ["util", "vram", "total", "temp", "power", "clock", "memClock"]
            for (var k = 0; k < keys.length; k++) {
                entry[keys[k]] = v[k] === null ? NaN : v[k]
                entry["hist_" + keys[k]] = v[k] === null ? [] : pushHist(old["hist_" + keys[k]] || [], v[k])
            }
            nextHistory[gpu.uuid] = entry; nextGpus.push(entry)
        }
        gpuHistory = nextHistory; gpus = nextGpus
        var t = parseFloat(L[3]); if (!isNaN(t) && t > 0) { curCpuTemp = t; histCpuTempS = pushHist(histCpuTempS, t) }
        var fq = parseFloat(L[4]); if (!isNaN(fq)) curFreq = fq
        var ld = parseFloat(L[5]); if (!isNaN(ld)) load1 = ld
        if (L.length >= 7) {
            var dk = L[6].trim().split(/\s+/).map(Number)
            if (dk.length >= 2) {
                var dnow = Date.now()
                if (prevDrS >= 0 && dnow > prevDiskMs) {
                    var ddt = (dnow - prevDiskMs) / 1000
                    curDr = Math.max(0, (dk[0] - prevDrS) * 512 / ddt / 1048576)
                    curDw = Math.max(0, (dk[1] - prevDwS) * 512 / ddt / 1048576)
                    histDr = pushHist(histDr, curDr)
                    histDw = pushHist(histDw, curDw)
                }
                prevDrS = dk[0]; prevDwS = dk[1]; prevDiskMs = dnow
            }
        }
    }

    function fmtGiB(mib) { return (mib / 1024).toFixed(1) }
    function fmtRate(mbs) { return mbs >= 1 ? mbs.toFixed(1) + " MB/s" : (mbs * 1024).toFixed(0) + " KB/s" }

    component Spark: Canvas {
        id: cv
        property var series: []
        property var series2: []
        property real maxValue: 100
        property color lineColor: Kirigami.Theme.highlightColor
        property color lineColor2: Kirigami.Theme.neutralTextColor
        Layout.fillWidth: true
        Layout.preferredHeight: Kirigami.Units.gridUnit * 2.1
        onSeriesChanged: requestPaint()
        onSeries2Changed: requestPaint()
        onMaxValueChanged: requestPaint()
        onWidthChanged: requestPaint()
        Component.onCompleted: requestPaint()
        function drawSeries(ctx, s, col, mx, w, h) {
            if (!s || s.length < 2) return
            var step = w / (root.maxSamples - 1)
            var x0 = w - (s.length - 1) * step
            ctx.beginPath()
            for (var i = 0; i < s.length; i++) {
                var x = x0 + i * step
                var y = h - Math.min(1, s[i] / mx) * (h - 2) - 1
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
            }
            ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.stroke()
            ctx.lineTo(x0 + (s.length - 1) * step, h); ctx.lineTo(x0, h); ctx.closePath()
            ctx.fillStyle = Qt.rgba(col.r, col.g, col.b, 0.22); ctx.fill()
        }
        onPaint: {
            var ctx = getContext("2d"); ctx.reset()
            var w = width, h = height
            ctx.strokeStyle = Qt.rgba(Kirigami.Theme.textColor.r, Kirigami.Theme.textColor.g, Kirigami.Theme.textColor.b, 0.15)
            ctx.lineWidth = 1; ctx.beginPath()
            for (var gy = 1; gy <= 3; gy++) { ctx.moveTo(0, h * gy / 4); ctx.lineTo(w, h * gy / 4) }
            ctx.stroke()
            var mx = maxValue
            if (mx <= 0) {
                mx = 0.001
                var all = (series || []).concat(series2 || [])
                for (var i = 0; i < all.length; i++) if (all[i] > mx) mx = all[i]
            }
            drawSeries(ctx, series, lineColor, mx, w, h)
            drawSeries(ctx, series2, lineColor2, mx, w, h)
        }
    }
    component GraphHeader: RowLayout {
        property alias label: l.text
        property alias value: r.text
        Layout.fillWidth: true
        PC3.Label { id: l; font.bold: true }
        Item { Layout.fillWidth: true }
        PC3.Label { id: r; opacity: 0.7; font.pointSize: Kirigami.Theme.smallFont.pointSize }
    }
    // one-line "worst offenders" strip under a graph, grouped by owning container:
    //   "db: postgres 8%  ·  host: chrome 12% node 5%"
    // When every offender is on the host (no containers involved) it collapses to
    // the plain "› name val · name val" form so the common case stays uncluttered.
    component Offenders: PC3.Label {
        property var list: []
        visible: list.length > 0
        text: {
            var groups = [], idx = {}
            for (var i = 0; i < list.length; i++) {
                var p = list[i], key = p.ctr || "host"
                if (!(key in idx)) { idx[key] = groups.length; groups.push({ ctr: key, items: [] }) }
                groups[idx[key]].items.push(p.name + " " + p.val)
            }
            if (groups.length === 1 && groups[0].ctr === "host")
                return "› " + groups[0].items.join("  ·  ")
            return "› " + groups.map(function(g){ return g.ctr + ": " + g.items.join(" ") }).join("   ·   ")
        }
        opacity: 0.6; font.pointSize: Kirigami.Theme.smallFont.pointSize
        elide: Text.ElideRight
        Layout.fillWidth: true
    }

    fullRepresentation: Item {
        Layout.preferredWidth: Kirigami.Units.gridUnit * 18
        Layout.minimumHeight: content.implicitHeight + Kirigami.Units.largeSpacing * 2
        Layout.preferredHeight: content.implicitHeight + Kirigami.Units.largeSpacing * 2

        ColumnLayout {
            id: content
            anchors { fill: parent; margins: Kirigami.Units.largeSpacing }
            spacing: Kirigami.Units.smallSpacing

            RowLayout {
                Kirigami.Icon { source: "office-chart-line-stacked"; Layout.preferredWidth: Kirigami.Units.iconSizes.smallMedium; Layout.preferredHeight: Kirigami.Units.iconSizes.smallMedium }
                Kirigami.Heading { level: 3; text: "Monitor"; Layout.fillWidth: true }
            }

            PC3.Label {
                visible: root.gpus.length === 0
                text: "GPU telemetry unavailable"
                Layout.fillWidth: true
            }
            Repeater {
                model: root.gpus.length   // the count, so a card's rows stay and only their values change every 3 s
                delegate: ColumnLayout {
                    required property int index
                    readonly property var modelData: root.gpus[index] || root.noGpu
                    Layout.fillWidth: true
                    PC3.Label {
                        visible: modelData.uuid !== "sysfs"
                        text: "GPU " + modelData.index + " · " + modelData.name + (root.gpus.length > 1 ? " · " + modelData.pci.replace(/^0+:/, "") : "")
                        elide: Text.ElideMiddle; Layout.fillWidth: true
                    }
                    GraphHeader {
                        label: "GPU " + (isNaN(modelData.util) ? "unavailable" : modelData.util.toFixed(0) + "%")
                               + (modelData.clock > 0 ? " · " + modelData.clock.toFixed(0) + " MHz" : "")
                        value: isNaN(modelData.temp) ? "" : modelData.temp.toFixed(0) + "°C"
                    }
                    Spark { series: modelData.hist_util; maxValue: 100 }
                    GraphHeader {
                        visible: !isNaN(modelData.vram)
                        label: "VRAM " + fmtGiB(modelData.vram) + " GiB"
                        value: (modelData.total > 0 ? "of " + fmtGiB(modelData.total) + " GiB" : "")
                               + (modelData.memClock > 0 ? " · " + modelData.memClock.toFixed(0) + " MHz" : "")
                    }
                    Spark { visible: !isNaN(modelData.vram); series: modelData.hist_vram; maxValue: modelData.total > 0 ? modelData.total : 1; lineColor: Kirigami.Theme.positiveTextColor }
                    GraphHeader { label: "TEMP gpu " + (isNaN(modelData.temp) ? "unavailable" : modelData.temp.toFixed(0) + "°C"); value: "cpu " + root.curCpuTemp.toFixed(0) + "°C" }
                    Spark { series: modelData.hist_temp; series2: root.histCpuTempS; maxValue: 100; lineColor: Kirigami.Theme.negativeTextColor; lineColor2: Kirigami.Theme.neutralTextColor }
                    GraphHeader { visible: !isNaN(modelData.power); label: "POWER " + modelData.power.toFixed(0) + " W"; value: "gpu board draw" }
                    Spark { visible: !isNaN(modelData.power); series: modelData.hist_power; maxValue: 0 }
                }
            }

            Kirigami.Separator { Layout.fillWidth: true }

            GraphHeader {
                label: "CPU " + root.curCpu.toFixed(0) + "%" + (root.curFreq > 0 ? " · " + root.curFreq.toFixed(2) + " GHz" : "")
                value: "load " + root.load1.toFixed(2) + (root.curCpuTemp > 0 ? " · " + root.curCpuTemp.toFixed(0) + "°C" : "")
            }
            // Per-core utilization bars as a background behind the CPU sparkline
            Item {
                Layout.fillWidth: true
                Layout.preferredHeight: Kirigami.Units.gridUnit * 2.6
                // Core bars — one vertical bar per core, filled by utilization %
                Row {
                    anchors.fill: parent
                    spacing: 1
                    Repeater {
                        model: root.coreUtils.length
                        delegate: Item {
                            width: (parent.width - Math.max(0, root.coreUtils.length - 1)) / Math.max(1, root.coreUtils.length)
                            height: parent.height
                            Rectangle {
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.bottom: parent.bottom
                                height: parent.height * Math.min(1, (root.coreUtils[index] ? root.coreUtils[index].pct : 0) / 100)
                                color: {
                                    var pct = root.coreUtils[index] ? root.coreUtils[index].pct : 0
                                    return pct > 80 ? Qt.rgba(Kirigami.Theme.negativeTextColor.r,
                                                              Kirigami.Theme.negativeTextColor.g,
                                                              Kirigami.Theme.negativeTextColor.b, 0.35)
                                         : pct > 40 ? Qt.rgba(Kirigami.Theme.neutralTextColor.r,
                                                              Kirigami.Theme.neutralTextColor.g,
                                                              Kirigami.Theme.neutralTextColor.b, 0.25)
                                         : Qt.rgba(Kirigami.Theme.textColor.r,
                                                   Kirigami.Theme.textColor.g,
                                                   Kirigami.Theme.textColor.b, 0.12)
                                }
                                Behavior on height { NumberAnimation { duration: 500; easing.type: Easing.OutCubic } }
                                Behavior on color { ColorAnimation { duration: 500 } }
                            }
                        }
                    }
                }
                // Sparkline on top
                Spark { anchors.fill: parent; series: root.histCpu; maxValue: 100; lineColor: Kirigami.Theme.textColor }
            }
            // Per-core % labels (compact: only show if ≤32 cores to avoid clutter)
            Flow {
                visible: root.coreUtils.length > 0 && root.coreUtils.length <= 32
                Layout.fillWidth: true
                spacing: 2
                Repeater {
                    model: root.coreUtils.length
                    delegate: PC3.Label {
                        text: (root.coreUtils[index] ? root.coreUtils[index].pct.toFixed(0) : "0")
                        font.pointSize: Kirigami.Theme.smallFont.pointSize - 1
                        font.family: "monospace"
                        width: Math.max(Kirigami.Units.gridUnit * 1.2,
                               (parent.parent.width - (root.coreUtils.length - 1) * 2) / root.coreUtils.length)
                        horizontalAlignment: Text.AlignHCenter
                        opacity: {
                            var pct = root.coreUtils[index] ? root.coreUtils[index].pct : 0
                            return pct > 50 ? 0.9 : 0.45
                        }
                        color: {
                            var pct = root.coreUtils[index] ? root.coreUtils[index].pct : 0
                            return pct > 80 ? Kirigami.Theme.negativeTextColor
                                 : pct > 40 ? Kirigami.Theme.neutralTextColor
                                 : Kirigami.Theme.textColor
                        }
                    }
                }
            }
            Offenders { list: root.topCpu }
            GraphHeader {
                label: "RAM " + root.curRam.toFixed(1) + " GiB"
                value: (root.ramTotal > 0 ? "of " + root.ramTotal.toFixed(0) + " GiB" : "")
                       + (root.ramInfo !== "" ? " · " + root.ramInfo : "")
            }
            Spark { series: root.histRam; maxValue: root.ramTotal > 0 ? root.ramTotal : 1; lineColor: Kirigami.Theme.positiveTextColor }
            Offenders { list: root.topMem }
            GraphHeader { label: "NET ↓ " + fmtRate(root.curRx); value: "↑ " + fmtRate(root.curTx) }
            Spark { series: root.histRx; series2: root.histTx; maxValue: 0
                    lineColor: Kirigami.Theme.highlightColor; lineColor2: Kirigami.Theme.neutralTextColor }
            Offenders { list: root.topNet }
            GraphHeader { label: "DISK r " + fmtRate(root.curDr); value: "w " + fmtRate(root.curDw) }
            Spark { series: root.histDr; series2: root.histDw; maxValue: 0
                    lineColor: Kirigami.Theme.positiveTextColor; lineColor2: Kirigami.Theme.negativeTextColor }
            Offenders { list: root.topIo }
            Item { Layout.fillHeight: true }
        }
    }
}
