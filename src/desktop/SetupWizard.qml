import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

// Guided first use. Nothing is saved or installed until "Concluir", the OpenAI key included;
// the audio test and model downloads only run on their own explicit buttons. Saving goes
// through the same allowlist, revision check and backup as the settings dialog.
FtDialog {
    id:setupWizard; objectName:"setupWizard"; title:t("Configurar o FalaTrace")
    anchors.centerIn:parent; width:Math.min(window.width-48,760); height:Math.min(window.height-48,720); modal:true
    closePolicy:busy?Popup.NoAutoClose:Popup.CloseOnEscape
    readonly property var steps: [t("Boas-vindas"), t("Captura"), t("Processamento"), t("Gravação automática"), t("Revisão"), t("Pronto")]
    property int step: 0
    property int generation: 0
    property var data: ({})
    property var draft: ({})
    property var diag: ({})
    // Only the newest diagnostic is shown: an older one may describe choices made before it.
    property int diagSeq: 0
    property var audioTest: null
    property var catalog: ({})
    property var downloads: ({})
    property bool consentAck: false
    property bool applyMonitor: true
    property bool applyTimer: true
    property bool applyTray: false
    property var results: []
    // The OpenAI key typed here stays in memory and is written only by Finish, after the configuration.
    property string pendingKey: ""
    property string error: ""
    property string notice: ""
    property bool busy: hasPending("settings-save") || hasPending("settings-secret-set") || hasPending("settings-service")
    // A lost connection drops the replies of whatever was in flight, so what was saved or applied is
    // unknown: the assistant waits, keeping the choices made here, until it has read the configuration again.
    property bool stale: false
    readonly property bool fresh: data.exists === false

    // The review shows what the diagnostic says about exactly the choices it lists.
    onStepChanged:if (step === 4 && visible && backend.available) diagnose()
    onOpened:{ generation += 1; stale = false; step = 0; data = ({}); draft = ({}); diag = ({}); audioTest = null; catalog = ({}); downloads = ({}); downloadSamples = ({}); finishWhenDownloaded = false; consentAck = false; results = []; pendingKey = ""; error = ""; notice = ""; applyTray = false; load(); wizardNext.forceActiveFocus(Qt.TabFocusReason) }
    onClosed:{ languagePreview = ""; generation += 1; data = ({}); draft = ({}); pendingKey = ""; refreshFeatures(); onboardingButton.forceActiveFocus(Qt.TabFocusReason) }

    function connectionLost() {
        if (!visible) return
        const working = busy
        generation += 1; stale = true
        error = working ? t("Não deu para confirmar se salvou. Ao reconectar, o assistente relê a configuração.") : t("Sem conexão com o FalaTrace. Ao reconectar, o assistente relê a configuração.")
    }
    // Stays stopped until the configuration is read again: nothing runs on the state from before the disconnect.
    function reconnected() {
        if (!visible || !stale) return
        error = t("Reconectado. Relendo a configuração…")
        request("settings-read"); diagnose(); request("settings-model-catalog")
    }
    function request(op, payload, extra) { return send(op, "", payload || ({}), Object.assign({ origin: "wizard", wizardGeneration: generation }, extra || ({}))) }
    // One status request in flight per download, so concurrent downloads all progress.
    function statusPending(key) { return Object.keys(pending).some(function(id){ return pending[id].origin === "wizard" && pending[id].op === "settings-model-status" && pending[id].downloadKey === key && pending[id].wizardGeneration === generation }) }
    function hasPending(op) { return Object.keys(pending).some(function(id){ return pending[id].origin === "wizard" && pending[id].op === op && pending[id].wizardGeneration === generation }) }
    function load() { if (!backend.available) { error = t("Sem conexão com o FalaTrace."); return } request("settings-read"); diagnose(); request("settings-model-catalog") }
    // The checks follow the draft: a preset picked here is diagnosed before it is saved.
    function diagnose() { diagSeq += 1; request("settings-diagnose", Object.keys(draft).length ? { changes: changes() } : ({}), { diagSeq: diagSeq }) }
    function value(field) { return Object.prototype.hasOwnProperty.call(draft, field) ? draft[field] : (data.values || ({}))[field] }
    // What the configuration says once saved (the last page reads it after Finish cleared the draft).
    function savedValue(field) { return (data.values || ({}))[field] }
    function set(field, newValue) { const next = Object.assign({}, draft); next[field] = newValue; draft = next; if (field === "studio.language") languagePreview = newValue }
    function changes() {
        // On first use every explicit choice is written, even when it equals today's default,
        // so a later release changing a default cannot silently change what the user picked.
        const values = data.values || ({}), result = {}
        for (const field in draft) if (fresh || JSON.stringify(draft[field]) !== JSON.stringify(values[field])) result[field] = draft[field]
        return result
    }
    function recommend() {
        // Least capture and no external destination: audio only, local processing, detection off. The notes
        // are made as soon as a recording stops (the fast path: local only, no service to apply).
        set("backend", "audio"); set("capture.audioSource", "both"); set("capture.microphone", "default"); set("capture.desktop", "default")
        setPreset("local"); set("callDetection.enabled", false); set("processing.autoEnqueue", false); set("processing.notifyOnCompletion", true)
        set("processing.fastPath", true)
        if (!value("backend") || ["audio", "gpu-screen-recorder", "obs"].indexOf(value("backend")) < 0) set("backend", "audio")
        diagnose()
        step = 4
    }
    function applyPreset(name) { setPreset(name); diagnose() }
    function setPreset(name) {
        if (name === "local") { set("transcription.provider", "whisper-cpp"); set("summary.provider", "ollama"); set("summary.ollamaUrl", "http://127.0.0.1:11434") }
        else if (name === "hybrid") { set("transcription.provider", "whisper-cpp"); set("summary.provider", "openai") }
        else { set("transcription.provider", "openai"); set("summary.provider", "openai") }
        set("processing.defaultTarget", "local")
    }
    function preset() {
        const tr = value("transcription.provider"), su = value("summary.provider")
        return tr === "whisper-cpp" && su === "ollama" ? "local" : tr === "whisper-cpp" && su === "openai" ? "hybrid" : tr === "openai" && su === "openai" ? "cloud" : "custom"
    }
    function check(id) { return ((diag.checks || []).concat(diag.automation || [])).find(function(item){ return item.id === id }) || null }
    // The draft's Ollama model is missing; the diagnostic follows the draft, so a preset picked here counts.
    function offersOllamaDownload() { const ollama = check("ollama"); return value("summary.provider") === "ollama" && !!ollama && ollama.status === "warning" }
    function credential(name) { return ((data.credentials && data.credentials.details) || []).find(function(detail){ return detail.name === name }) || ({}) }
    function needsKey(name) {
        if (name === "OPENAI_API_KEY") return value("transcription.provider") === "openai" || value("summary.provider") === "openai"
        return value("transcription.provider") === "gemini"
    }
    function deviceOptions(monitor) {
        const audio = diag.audio || ({}), current = value(monitor ? "capture.desktop" : "capture.microphone")
        const fallback = monitor ? audio.defaultDesktop : audio.defaultMicrophone
        const options = [{ label: t("Padrão do sistema") + (fallback ? " (" + fallback + ")" : ""), value: "default" }]
        for (const device of (audio.devices || [])) if (device.monitor === monitor) options.push({ label: device.description + " · " + device.name, value: device.name })
        if (current && current !== "default" && !options.some(function(option){ return option.value === current })) options.push({ label: current + t(" (não encontrado agora)"), value: current })
        return options
    }
    function recommendedModel() { return ((catalog.whisper && catalog.whisper.models) || []).find(function(model){ return model.recommended }) || null }
    function downloadState(kind, id) { return downloads[kind + ":" + id] || null }
    // Finish waits for every model download started here, also while its request has not been answered: a
    // Whisper download sets the model path when it completes, and processing needs a pulled Ollama model.
    function modelDownloadRunning() { return Object.keys(downloads).some(function(key){ return downloads[key].state === "running" }) }
    function downloadBlocksFinish() { return hasPending("settings-model-download") || modelDownloadRunning() }
    // What local processing still needs to download (the recommended Whisper model, the Ollama model),
    // so both can start early and run while the rest of the setup goes on.
    function missingDownloads() {
        const list = []
        const model = recommendedModel(), whisperModel = check("whisper-model")
        if (value("transcription.provider") === "whisper-cpp" && model && !model.installed && !(whisperModel && whisperModel.status === "ok"))
            list.push({kind: "whisper", id: model.id, bytes: Number(model.bytes) || 0})
        if (offersOllamaDownload()) list.push({kind: "ollama", id: String(value("summary.ollamaModel") || ""), bytes: 0})
        return list.filter(function(item){ return !!item.id })
    }
    function startMissingDownloads() {
        if (!backend.available) return
        for (const item of missingDownloads()) {
            const state = downloadState(item.kind, item.id)
            if (state && (state.state === "running" || state.state === "completed")) continue
            const payload = item.kind === "whisper" ? {kind: "whisper", model: item.id, consent: true} : {kind: "ollama", model: item.id, consent: true, ollamaUrl: String(value("summary.ollamaUrl") || "")}
            request("settings-model-download", payload)
        }
    }
    // When each download started (bytes then) and its latest progress: the rate gives an honest estimate.
    property var downloadSamples: ({})
    function noteDownload(result) {
        const key = result.kind + ":" + result.id, next = Object.assign({}, downloadSamples), now = Date.now()
        const first = next[key] && next[key].first ? next[key].first : {at: now, bytes: Number(result.receivedBytes) || 0}
        next[key] = {first: first, last: {at: now, bytes: Number(result.receivedBytes) || 0}}
        downloadSamples = next
    }
    function sizeText(bytes) {
        const gb = bytes / 1e9
        const number = gb >= 1 ? gb.toFixed(1) : String(Math.max(1, Math.round(bytes / 1e6)))
        return (uiLanguage === "en" ? number : number.replace(".", ",")) + (gb >= 1 ? " GB" : " MB")
    }
    // "574 MB · ≈ 1 min a 100 Mb/s" before; "38 % · ≈ 2 min restantes" while running.
    function downloadsText() {
        const items = missingDownloads()
        const running = Object.keys(downloads).filter(function(key){ return downloads[key].state === "running" })
        if (running.length) {
            let total = 0, received = 0, rate = 0, unknown = false
            for (const key of running) {
                const state = downloads[key], sample = downloadSamples[key]
                if (!state.totalBytes) unknown = true
                total += Number(state.totalBytes) || 0; received += Number(state.receivedBytes) || 0
                if (sample && sample.last.at > sample.first.at) rate += Math.max(0, sample.last.bytes - sample.first.bytes) / ((sample.last.at - sample.first.at) / 1000)
            }
            const percent = total ? Math.floor(100 * received / total) : 0
            if (!total || rate <= 0) return unknown && !total ? t("Baixando…") : tf("Baixando · %1%", percent)
            const minutes = Math.max(1, Math.round((total - received) / rate / 60))
            return tf("Baixando · %1% · ≈ %2 min restantes", percent, minutes)
        }
        const bytes = items.reduce(function(sum, item){ return sum + item.bytes }, 0)
        const ollama = items.some(function(item){ return item.kind === "ollama" })
        if (!bytes) return ollama ? t("O tamanho do modelo do Ollama aparece quando o download começar.") : ""
        const minutes = Math.max(1, Math.round(bytes * 8 / 100e6 / 60))
        return tf("%1 · ≈ %2 min a 100 Mb/s", sizeText(bytes), minutes) + (ollama ? t(", mais o modelo do Ollama") : "")
    }
    // Finish runs by itself once the downloads it waits for end well (the review step's check box).
    property bool finishWhenDownloaded: false
    function useKey(text) { pendingKey = String(text || "").trim() }
    function savedKey(name) { const source = credential(name).source; return !!source && source !== "missing" }
    function keyReady() { return pendingKey !== "" || savedKey("OPENAI_API_KEY") }
    // Local processing that sends audio or text out cannot run without a key background jobs can read. The OpenAI
    // key can be typed here; the Gemini key is saved in Settings, so Finish waits for it there.
    function missingKeys() {
        if (value("processing.defaultTarget") === "remote") return []
        return ["OPENAI_API_KEY", "GEMINI_API_KEY"].filter(function(name){ return needsKey(name) && !(name === "OPENAI_API_KEY" ? keyReady() : savedKey(name)) })
    }
    function missingRequiredKey() { return missingKeys().length > 0 }
    // Processing dependencies the diagnostic of the reviewed choices reports missing; keys are handled above.
    // Every provider needs FFmpeg here to extract the audio; jobs sent to the remote worker use the worker's,
    // which must be configured.
    function processingProblems() {
        const ids = value("processing.defaultTarget") === "remote" ? ["whisper", "whisper-model", "ollama", "remote-worker"] : ["ffmpeg", "whisper", "whisper-model", "ollama"]
        return (diag.checks || []).concat(diag.automation || []).filter(function(item){ return ids.indexOf(item.id) >= 0 && item.status !== "ok" && item.status !== "skipped" })
    }
    // Automation the diagnostic of the reviewed choices flags and Finish does not fix: Finish clears only a warning
    // whose action it applies, the monitor or the processing timer. The remote worker counts as processing.
    // After Finish the problems reviewed when it started stand, since the save clears the draft.
    function automationProblems() {
        if (step === 5) return plannedProblems
        const applied = serviceActions()
        // A state that cannot be read counts too: nothing confirms that a service Finish leaves alone will run.
        const problems = (diag.automation || []).filter(function(item){ return item.id !== "remote-worker" && ["missing", "warning", "skipped"].indexOf(item.status) >= 0 && applied.indexOf(item.action || automationActions[item.id]) < 0 })
        // The monitor reads the configuration when it starts: one left running keeps an earlier configuration.
        const monitor = diag.services && diag.services.calls
        if (value("callDetection.enabled") === true && applied.indexOf("calls-apply") < 0 && !!monitor && monitor.active
                && (monitor.staleConfig || monitor.outdated || fresh || Object.keys(changes()).length > 0))
            problems.push({ id: "monitor-stale", label: "Gravação automática", status: "warning", detail: t("O monitor de chamadas segue com uma configuração anterior: aplique-o em Serviços para usar a atual.") })
        return problems
    }
    // The service each automation check depends on; Finish applies only the monitor and the processing timer.
    readonly property var automationActions: ({ "automatic-backend": "calls-apply", "call-notifications": "calls-apply", "processing-timer": "sync-apply", "archive-timer": "archive-apply", "backup-timer": "backup-apply" })
    function recordingProblem(item) { return ["automatic-backend", "call-notifications", "monitor-stale"].indexOf(item.id) >= 0 }
    // What will not run yet: the capture, processing and automatic recording. Empty until the choices are diagnosed.
    function pendingIssues() {
        const issues = []
        if (diag.recording && diag.recording.blockedReason) issues.push({ label: t("Captura"), detail: diag.recording.blockedReason })
        for (const item of processingProblems().concat(automationProblems())) issues.push({ label: item.label, detail: item.detail })
        return issues
    }
    function serviceActions() {
        const actions = []
        const monitor = diag.services && diag.services.calls
        if (applyMonitor && value("callDetection.enabled") === true) actions.push("calls-apply")
        // A monitor already installed keeps the configuration it started with: stop it when detection is turned off.
        // Unless the diagnostic shows it is not installed, disable it; disabling a missing monitor changes nothing.
        else if (value("callDetection.enabled") !== true && !(monitor && monitor.installed === false)) actions.push("calls-disable")
        if (applyTimer && value("processing.autoEnqueue") === true) actions.push("sync-apply")
        if (applyTray) actions.push("tray-apply")
        return actions
    }
    function finish() {
        if (stale) return
        if (downloadBlocksFinish()) { error = t("Aguarde o download do modelo terminar, ou cancele-o, antes de concluir."); return }
        if (missingRequiredKey()) { error = missingKeys().indexOf("OPENAI_API_KEY") >= 0 ? t("Cole a chave da OpenAI no passo Processamento, ou escolha tudo neste computador, antes de concluir.") : t("Salve a chave do Gemini em Configurações, em Chaves de API, ou escolha outra opção no passo Processamento, antes de concluir."); return }
        error = ""; notice = ""; results = []
        // Decided from what the person reviewed: the save clears the draft and may not return the new values.
        plannedActions = serviceActions()
        plannedProblems = automationProblems()
        // An existing configuration with nothing changed only needs the key and services steps.
        if (!fresh && !Object.keys(changes()).length) { addResult(t("Configuração"), true, t("Sem alterações.")); saveKey(); return }
        request("settings-save", { revision: data.revision, changes: changes(), initialize: fresh })
    }
    function saveKey() {
        if (!pendingKey) { runServices(); return }
        // The key stays in memory until it is written, so a failed write can be retried from the review step.
        request("settings-secret-set", { name: "OPENAI_API_KEY", value: pendingKey })
    }
    function runServices() {
        pendingActions = plannedActions
        nextService()
    }
    property var pendingActions: []
    property var plannedActions: []
    property var plannedProblems: []
    // Stops the transient unit; the status poll that follows uses the model the bridge echoes back.
    function cancelDownload(kind, id) { request("settings-model-cancel", { kind: kind, model: id }) }
    function nextService() {
        if (!pendingActions.length) { step = 5; return }
        const action = pendingActions[0]
        pendingActions = pendingActions.slice(1)
        request("settings-service", { action: action }, { action: action })
    }
    function serviceLabel(action) { return action === "calls-apply" || action === "calls-disable" ? t("Monitor de chamadas") : action === "sync-apply" ? t("Processamento em segundo plano") : action === "tray-apply" ? t("Bandeja") : action }
    function addResult(label, ok, detail) { results = results.concat([{ label: label, ok: ok, detail: detail }]) }

    function handleResponse(req, message) {
        if (req.wizardGeneration !== generation || !setupWizard.visible) return
        const result = message.result
        if (req.op === "settings-read") {
            if (!message.ok) { error = message.error; return }
            data = result
            if (stale) { stale = false; error = "" }
            if (["audio", "gpu-screen-recorder", "obs"].indexOf(result.values.backend) < 0) set("backend", "audio")
        } else if (req.op === "settings-diagnose") {
            if (message.ok && req.diagSeq === diagSeq) diag = result
        } else if (req.op === "settings-model-catalog") {
            if (message.ok) catalog = result
        } else if (req.op === "settings-audio-test") {
            audioTest = message.ok ? result : { error: message.error }
        } else if (req.op === "settings-secret-set") {
            // Without the key the reviewed setup cannot run: stay on the review step with the key, apply no
            // service and report nothing as ready; Finish tries again.
            if (!message.ok) { error = message.error; step = 4; return }
            pendingKey = ""
            addResult(t("Chave da OpenAI"), true, t("Salva em arquivo privado."))
            if (result.credentials) data = Object.assign({}, data, { credentials: result.credentials })
            runServices()
        } else if (req.op === "settings-model-cancel") {
            if (!message.ok) { error = message.error; return }
            request("settings-model-status", { kind: result.kind, model: result.id })
        } else if (req.op === "settings-model-download" || req.op === "settings-model-status") {
            if (!message.ok) { error = message.error; finishWhenDownloaded = false; return }
            const next = Object.assign({}, downloads); next[result.kind + ":" + result.id] = result; downloads = next
            noteDownload(result)
            if (result.state === "failed") finishWhenDownloaded = false
            if (result.state === "completed") {
                if (result.kind === "whisper" && result.path) set("transcription.whisperCpp.modelPath", result.path)
                request("settings-model-catalog"); diagnose(); refreshFeatures()
            }
        } else if (req.op === "settings-save") {
            if (!message.ok) { error = message.error; return }
            addResult(t("Configuração"), true, result.backupCreated ? t("Salva, com cópia de segurança da anterior.") : t("Salva."))
            // Saved, but the reread failed: read again so the assistant shows what was written.
            if (result.values) data = result
            else request("settings-read")
            draft = ({})
            saveKey()
        } else if (req.op === "settings-service") {
            addResult(serviceLabel(req.action), message.ok, message.ok ? (req.action === "calls-disable" ? t("Desativado.") : t("Aplicado.")) : message.error)
            nextService()
        }
    }
    // "Concluir sozinho quando o download terminar": once nothing downloads any more (and the checks of the
    // new models came back), Finish runs as if clicked. A failed download clears the choice instead.
    Timer {
        interval:500; repeat:true
        running:setupWizard.visible && setupWizard.finishWhenDownloaded && setupWizard.step === 4
        onTriggered:{ if (!setupWizard.downloadBlocksFinish() && !setupWizard.hasPending("settings-diagnose") && !setupWizard.hasPending("settings-model-catalog") && !setupWizard.busy) { setupWizard.finishWhenDownloaded = false; setupWizard.finish() } }
    }
    Timer {
        interval:2000; repeat:true
        running:setupWizard.visible && Object.keys(setupWizard.downloads).some(function(key){ return setupWizard.downloads[key].state === "running" })
        onTriggered:{ for (const key in setupWizard.downloads) { const state = setupWizard.downloads[key]; if (state.state === "running" && !setupWizard.statusPending(key)) setupWizard.request("settings-model-status", { kind: state.kind, model: state.id }, { downloadKey: key }) } }
    }

    component Choice: Button {
        id:choice
        property string heading: ""
        property string detail: ""
        property bool selected: false
        Layout.fillWidth:true; implicitHeight:choiceColumn.implicitHeight + 20; hoverEnabled:true
        Accessible.role:Accessible.RadioButton; Accessible.name:heading; Accessible.checked:selected
        contentItem:ColumnLayout { id:choiceColumn; spacing:2
            Label { text:choice.heading; color:ink; font.weight:Font.DemiBold; wrapMode:Text.WordWrap; Layout.fillWidth:true }
            Label { text:choice.detail; color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true; visible:!!text }
        }
        background:Rectangle { radius:10; color:choice.selected?selectedSurface:choice.hovered?hoverSurface:surfaceAlt; border.width:choice.visualFocus?2:choice.selected?2:1; border.color:choice.visualFocus||choice.selected?accent:divider }
    }
    component Status: RowLayout {
        id:statusRow
        property string label: ""
        property string status: ""
        property string detail: ""
        Layout.fillWidth:true; spacing:8
        FtChip { Layout.alignment:Qt.AlignTop; text:statusRow.status==="ok"?"OK":statusRow.status==="skipped"?"—":t("Atenção"); kind:statusRow.status==="ok"?"accent":statusRow.status==="skipped"?"neutral":"warning"; iconName:statusRow.status==="ok"?"check":"" }
        ColumnLayout { Layout.fillWidth:true; spacing:0
            Label { text:t(statusRow.label); color:ink; font.weight:Font.DemiBold; wrapMode:Text.WordWrap; Layout.fillWidth:true }
            Label { text:t(statusRow.detail); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true; textFormat:Text.PlainText }
        }
    }

    contentItem:ColumnLayout { spacing:12
      RowLayout { Layout.fillWidth:true; spacing:6
        Repeater { model:setupWizard.steps
          Rectangle { required property int index; Layout.fillWidth:true; implicitHeight:4; radius:2; color:index<=setupWizard.step?accent:divider }
        }
      }
      Label { text:tf("Passo %1 de %2 · %3", setupWizard.step + 1, setupWizard.steps.length, setupWizard.steps[setupWizard.step]); color:muted; font.pixelSize:12 }
      Label { visible:!!setupWizard.error; text:t(setupWizard.error); color:errorColor; wrapMode:Text.WordWrap; Layout.fillWidth:true; textFormat:Text.PlainText }
      Label { visible:!!setupWizard.notice; text:t(setupWizard.notice); color:accent; wrapMode:Text.WordWrap; Layout.fillWidth:true; textFormat:Text.PlainText }
      StackLayout { currentIndex:setupWizard.step; Layout.fillWidth:true; Layout.fillHeight:true

        // 0 · Boas-vindas
        ColumnLayout { spacing:12
          Label { text:t("Bem-vindo ao FalaTrace"); color:ink; font.pixelSize:22; font.weight:Font.DemiBold; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Label { text:t("Anote o que importa durante a reunião. O FalaTrace completa as notas, e cada ponto leva ao momento em que foi dito."); color:ink; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Label { objectName:"wizardNothingYet"; text:t("Nada é gravado, enviado ou instalado até você concluir. O teste de áudio e os downloads só acontecem nos próprios botões."); color:muted; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          RowLayout {
            Layout.fillWidth:true; spacing:10
            Label { text:t("Idioma do Studio"); color:ink }
            // Reading the model in currentIndex re-selects the choice when the labels change language.
            FtComboBox {
              objectName:"wizardLanguage"; Layout.preferredWidth:300
              textRole:"label"; valueRole:"value"
              model:[{label:t("Automático (idioma do sistema)"),value:"auto"},{label:"Português (Brasil)",value:"pt-BR"},{label:"English",value:"en"}]
              currentIndex:model.length ? Math.max(0, ["auto","pt-BR","en"].indexOf(setupWizard.value("studio.language") || "auto")) : -1
              onActivated:function(index){ setupWizard.set("studio.language", ["auto","pt-BR","en"][index]) }
              Accessible.name:t("Idioma do Studio")
            }
          }
          WrappedCheck { objectName:"wizardConsent"; text:t("Vou gravar só com a permissão das pessoas envolvidas e conforme as regras que valem para mim."); checked:setupWizard.consentAck; onToggled:setupWizard.consentAck = checked }
          Item { Layout.fillHeight:true }
          // The quick path: one click to the review with the recommended choices.
          Button {
            id:wizardRecommended; objectName:"wizardRecommended"
            Layout.fillWidth:true; implicitHeight:recommendedRow.implicitHeight + 24; hoverEnabled:true
            enabled:setupWizard.consentAck && !!setupWizard.data.revision
            Accessible.role:Accessible.Button; Accessible.name:t("Começar rápido (recomendado)"); Accessible.description:t("Só áudio, tudo neste computador, notas geradas assim que a gravação parar.")
            onClicked:setupWizard.recommend()
            contentItem:RowLayout { id:recommendedRow; spacing:12
              Rectangle { Layout.alignment:Qt.AlignTop; implicitWidth:36; implicitHeight:36; radius:10; color:wizardRecommended.enabled?accentInk:surfaceAlt; opacity:0.95
                FtIcon { anchors.centerIn:parent; name:"spark"; tint:accent; size:18 } }
              ColumnLayout { Layout.fillWidth:true; spacing:2
                Label { text:t("Começar rápido (recomendado)"); textFormat:Text.PlainText; color:wizardRecommended.enabled?accentInk:muted; font.pixelSize:16; font.weight:Font.DemiBold; wrapMode:Text.WordWrap; Layout.fillWidth:true }
                Label { text:t("Só áudio, tudo neste computador, notas geradas assim que a gravação parar."); textFormat:Text.PlainText; color:wizardRecommended.enabled?accentInk:muted; font.pixelSize:13; wrapMode:Text.WordWrap; Layout.fillWidth:true; opacity:wizardRecommended.enabled?0.92:1 }
              }
            }
            background:Rectangle { radius:12; color:wizardRecommended.enabled?(wizardRecommended.down?shade(accent,0.16):wizardRecommended.hovered?shade(accent,0.08):accent):surfaceAlt; border.width:wizardRecommended.enabled?0:1; border.color:divider
              Rectangle { anchors.fill:parent; anchors.margins:-3; radius:15; color:"transparent"; border.width:2; border.color:accent; visible:wizardRecommended.visualFocus } }
          }
          Label { visible:!setupWizard.consentAck; text:t("Confirme a permissão acima para continuar."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
        }

        // 1 · Captura
        ScrollView { ScrollBar.vertical.policy:contentHeight>availableHeight?ScrollBar.AlwaysOn:ScrollBar.AsNeeded; rightPadding:14; id:captureScroll; clip:true; contentWidth:availableWidth
         ColumnLayout { width:captureScroll.availableWidth; spacing:10
          Label { text:t("O que gravar"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold }
          Choice { heading:t("Só áudio"); detail:t("Microfone e som do sistema com o FFmpeg. Basta para transcrever e resumir. Recomendado."); selected:setupWizard.value("backend")==="audio"; onClicked:setupWizard.set("backend","audio") }
          Choice { heading:t("Tela e áudio"); detail:Qt.platform.os==="osx"?t("Grava a tela inteira em que está a janela em uso quando a gravação começa, com tudo o que aparecer nela. O macOS pede a permissão de Gravação de Tela na primeira vez."):setupWizard.diag.recording&&setupWizard.diag.recording.capabilities&&!setupWizard.diag.recording.capabilities.gpuRecorder?t("Precisa do GPU Screen Recorder, que não foi encontrado neste computador."):t("Grava a tela pelo GPU Screen Recorder; o sistema pede permissão para compartilhar a tela."); selected:setupWizard.value("backend")==="gpu-screen-recorder"; onClicked:setupWizard.set("backend","gpu-screen-recorder") }
          Label { text:t("Quem usa o OBS pode escolhê-lo depois em Configurações, em Integrações."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Label { text:t("Áudio"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold; Layout.topMargin:6 }
          FtComboBox { Layout.fillWidth:true; textRole:"label"; valueRole:"value"; model:[{label:t("Microfone e áudio do sistema"),value:"both"},{label:t("Só microfone"),value:"microphone"},{label:t("Só áudio do sistema"),value:"desktop"}]
            currentIndex:model.findIndex(function(option){ return option.value===setupWizard.value("capture.audioSource") }); onActivated:function(index){ setupWizard.set("capture.audioSource", model[index].value) }; Accessible.name:t("Fontes de áudio") }
          Label { text:t("Microfone"); color:ink }
          FtComboBox { Layout.fillWidth:true; textRole:"label"; valueRole:"value"; model:setupWizard.deviceOptions(false); currentIndex:model.findIndex(function(option){ return option.value===setupWizard.value("capture.microphone") }); onActivated:function(index){ setupWizard.set("capture.microphone", model[index].value) }; Accessible.name:t("Microfone") }
          Label { text:t("Áudio do sistema"); color:ink }
          FtComboBox { Layout.fillWidth:true; textRole:"label"; valueRole:"value"; model:setupWizard.deviceOptions(true); currentIndex:model.findIndex(function(option){ return option.value===setupWizard.value("capture.desktop") }); onActivated:function(index){ setupWizard.set("capture.desktop", model[index].value) }; Accessible.name:t("Áudio do sistema") }
          RowLayout { spacing:8
            FtButton { objectName:"wizardAudioTest"; text:setupWizard.hasPending("settings-audio-test")?t("Gravando 5 s…"):t("Testar áudio (5 s)"); iconName:"record"; compact:true; enabled:backend.available&&!setupWizard.hasPending("settings-audio-test"); onClicked:{ setupWizard.audioTest=null; setupWizard.request("settings-audio-test",{seconds:5,audioSource:setupWizard.value("capture.audioSource"),microphone:setupWizard.value("capture.microphone"),desktop:setupWizard.value("capture.desktop")}) } }
            Label { text:t("Grava 5 segundos neste computador, mede o nível e apaga. Fale e toque algum som."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          }
          Repeater { model:setupWizard.audioTest&&setupWizard.audioTest.tracks?setupWizard.audioTest.tracks:[]
            RowLayout { required property var modelData; Layout.fillWidth:true; spacing:10
              Label { text:modelData.label; color:ink; Layout.preferredWidth:140 }
              Rectangle { Layout.fillWidth:true; implicitHeight:10; radius:5; color:surfaceAlt; border.width:1; border.color:divider
                Rectangle { height:parent.height; radius:5; width:parent.width*Math.max(0,Math.min(1,modelData.peakDb===null?0:(modelData.peakDb+60)/60)); color:modelData.hasSignal?accent:warningColor }
              }
              Label { text:modelData.peakDb===null?t("silêncio"):Math.round(modelData.peakDb)+" dB"; color:modelData.hasSignal?muted:warningColor; Layout.preferredWidth:70 }
            }
          }
          Repeater { model:setupWizard.audioTest?(setupWizard.audioTest.warnings||[]):[]; Label { required property var modelData; text:modelData; color:warningColor; wrapMode:Text.WordWrap; Layout.fillWidth:true; font.pixelSize:12 } }
          Label { visible:!!(setupWizard.audioTest&&setupWizard.audioTest.error); text:setupWizard.audioTest&&setupWizard.audioTest.error?t(setupWizard.audioTest.error):""; color:warningColor; wrapMode:Text.WordWrap; Layout.fillWidth:true }
         }
        }

        // 2 · Processamento
        ScrollView { ScrollBar.vertical.policy:contentHeight>availableHeight?ScrollBar.AlwaysOn:ScrollBar.AsNeeded; rightPadding:14; id:processingScroll; clip:true; contentWidth:availableWidth
         ColumnLayout { width:processingScroll.availableWidth; spacing:10
          Label { text:t("Onde transcrever e resumir"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold }
          Choice { objectName:"wizardPresetLocal"; heading:t("Tudo neste computador"); detail:t("Whisper.cpp transcreve e o Ollama resume. Nada sai do computador; precisa dos modelos instalados."); selected:setupWizard.preset()==="local"; onClicked:setupWizard.applyPreset("local") }
          Choice { heading:t("Transcrição local, resumo pela OpenAI"); detail:t("O áudio fica aqui; só o texto da transcrição vai para a OpenAI. Precisa de uma chave de API."); selected:setupWizard.preset()==="hybrid"; onClicked:setupWizard.applyPreset("hybrid") }
          Choice { heading:t("Tudo pela OpenAI"); detail:t("O áudio e a transcrição vão para a OpenAI. Não exige modelos locais; precisa de uma chave de API e gera custo na sua conta."); selected:setupWizard.preset()==="cloud"; onClicked:setupWizard.applyPreset("cloud") }
          Label { text:t("O que falta"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold; Layout.topMargin:6 }
          Label { visible:!setupWizard.diag.checks; text:t("Verificando este computador…"); color:muted }
          // Both downloads at once, started now so they run while you finish the setup.
          Rectangle {
            visible:setupWizard.missingDownloads().length > 0 || setupWizard.modelDownloadRunning()
            Layout.fillWidth:true; implicitHeight:downloadAllRow.implicitHeight + 20; radius:10; color:accentSoft
            RowLayout { id:downloadAllRow; anchors.left:parent.left; anchors.right:parent.right; anchors.verticalCenter:parent.verticalCenter; anchors.margins:10; spacing:10
              FtIcon { name:"export"; tint:accent; size:18 }
              ColumnLayout { Layout.fillWidth:true; spacing:2
                Label { text:setupWizard.modelDownloadRunning() ? t("Baixando os modelos") : t("Os modelos deste computador ainda não foram baixados"); textFormat:Text.PlainText; color:ink; font.weight:Font.DemiBold; wrapMode:Text.WordWrap; Layout.fillWidth:true }
                Label { objectName:"wizardDownloadEstimate"; text:setupWizard.downloadsText(); visible:text !== ""; textFormat:Text.PlainText; color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
              }
              FtButton { objectName:"wizardDownloadAll"; visible:!setupWizard.modelDownloadRunning(); compact:true; variant:"primary"; text:t("Baixar o que falta"); enabled:backend.available&&!setupWizard.hasPending("settings-model-download"); onClicked:setupWizard.startMissingDownloads() }
            }
          }
          // What this step does not show on its own: FFmpeg missing here, or a remote worker never configured.
          Repeater { model:setupWizard.processingProblems().filter(function(item){ return item.id==="ffmpeg"||item.id==="remote-worker" })
            Status { required property var modelData; objectName:"wizardProblem-"+modelData.id; label:modelData.label; status:modelData.status; detail:modelData.detail } }
          Status { visible:setupWizard.value("transcription.provider")==="whisper-cpp"; label:"Whisper.cpp"; status:setupWizard.check("whisper")?setupWizard.check("whisper").status:"skipped"; detail:setupWizard.check("whisper")?setupWizard.check("whisper").detail:t("Salve e verifique depois em Serviços e diagnóstico.") }
          ColumnLayout { visible:setupWizard.value("transcription.provider")==="whisper-cpp"&&!!setupWizard.recommendedModel(); Layout.fillWidth:true; spacing:6
            readonly property var model: setupWizard.recommendedModel()
            readonly property var download: model ? setupWizard.downloadState("whisper", model.id) : null
            Status { label:t("Modelo do Whisper"); status:parent.model&&parent.model.installed?"ok":"warning"; detail:parent.model&&parent.model.installed?t("Modelo recomendado instalado."):t("O modelo recomendado (")+(parent.model?parent.model.id:"")+", "+(parent.model?Math.round(parent.model.bytes/1048576):0)+t(" MiB) ainda não foi baixado.") }
            // The recommended model is installed but the configured file is missing: offer the installed one.
            RowLayout { visible:!!parent.model&&parent.model.installed&&setupWizard.value("transcription.whisperCpp.modelPath")!==parent.model.path&&setupWizard.check("whisper-model")!==null&&setupWizard.check("whisper-model").status==="missing"; spacing:8
              FtButton { objectName:"wizardUseModel"; text:t("Usar este modelo"); compact:true; variant:"outline"; onClicked:{ setupWizard.set("transcription.whisperCpp.modelPath", parent.parent.model.path); setupWizard.diagnose() } }
              Label { text:t("O arquivo de modelo configurado não existe; o modelo recomendado já está instalado."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
            }
            RowLayout { visible:!!parent.model&&!parent.model.installed; spacing:8
              FtButton { objectName:"wizardDownloadModel"; text:parent.parent.download&&parent.parent.download.state==="running"?t("Baixando…"):t("Baixar o modelo recomendado"); compact:true; variant:"outline"; enabled:backend.available&&!setupWizard.hasPending("settings-model-download")&&!(parent.parent.download&&parent.parent.download.state==="running"); onClicked:setupWizard.request("settings-model-download",{kind:"whisper",model:parent.parent.model.id,consent:true}) }
              FtButton { objectName:"wizardCancelModel"; visible:!!(parent.parent.download&&parent.parent.download.state==="running"); text:t("Cancelar"); compact:true; variant:"outline"; onClicked:setupWizard.cancelDownload("whisper",parent.parent.model.id) }
              Label { text:parent.parent.download?(parent.parent.download.state==="running"&&parent.parent.download.totalBytes?Math.floor(100*parent.parent.download.receivedBytes/parent.parent.download.totalBytes)+"%":parent.parent.download.state==="failed"?(t(parent.parent.download.error)||t("Falhou.")):parent.parent.download.state==="completed"?t("Conferido pelo SHA-256."):""):t("Baixa de huggingface.co e confere pelo SHA-256."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
            }
          }
          Status { visible:setupWizard.value("summary.provider")==="ollama"; label:"Ollama"; status:setupWizard.check("ollama")?setupWizard.check("ollama").status:"skipped"; detail:setupWizard.check("ollama")?setupWizard.check("ollama").detail:t("Verificando este computador…") }
          RowLayout { visible:setupWizard.offersOllamaDownload(); spacing:8
            readonly property var download: setupWizard.downloadState("ollama", String(setupWizard.value("summary.ollamaModel")||""))
            FtButton { text:parent.download&&parent.download.state==="running"?t("Baixando…"):t("Baixar ")+setupWizard.value("summary.ollamaModel")+t(" pelo Ollama"); compact:true; variant:"outline"; enabled:backend.available&&!setupWizard.hasPending("settings-model-download")&&!(parent.download&&parent.download.state==="running"); onClicked:setupWizard.request("settings-model-download",{kind:"ollama",model:String(setupWizard.value("summary.ollamaModel")),consent:true,ollamaUrl:String(setupWizard.value("summary.ollamaUrl")||"")}) }
            FtButton { visible:!!(parent.download&&parent.download.state==="running"); text:t("Cancelar"); compact:true; variant:"outline"; onClicked:setupWizard.cancelDownload("ollama",String(setupWizard.value("summary.ollamaModel"))) }
            Label { text:parent.download&&parent.download.state==="failed"?(t(parent.download.error)||t("Falhou.")):t("O Ollama deste computador baixa do registro dele."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          }
          ColumnLayout { visible:setupWizard.needsKey("OPENAI_API_KEY"); Layout.fillWidth:true; spacing:6
            Status { label:t("Chave da OpenAI"); status:setupWizard.keyReady()?"ok":"warning"; detail:setupWizard.pendingKey!==""?t("A chave será salva em arquivo privado quando você concluir."):setupWizard.keyReady()?t("Configurada."):t("Cole a chave da API da OpenAI. Ela fica num arquivo privado e nunca é mostrada.") }
            RowLayout { spacing:8
              FtTextField { id:wizardKey; objectName:"wizardOpenAIKey"; Layout.fillWidth:true; echoMode:TextInput.Password; passwordCharacter:"•"; placeholderText:t("sk-…"); inputMethodHints:Qt.ImhSensitiveData|Qt.ImhNoPredictiveText; Accessible.name:t("Chave da OpenAI") }
              FtButton { text:t("Usar esta chave"); compact:true; enabled:wizardKey.text.trim().length>0; onClicked:{ setupWizard.useKey(wizardKey.text); wizardKey.text="" } }
            }
          }
          Status { visible:setupWizard.needsKey("GEMINI_API_KEY"); label:t("Chave do Gemini"); status:setupWizard.savedKey("GEMINI_API_KEY")?"ok":"warning"; detail:setupWizard.savedKey("GEMINI_API_KEY")?t("Configurada."):t("A transcrição usa o Gemini. Salve a chave dele em Configurações, em Chaves de API, ou escolha uma das opções acima.") }
          Label { text:t("Dá para trocar cada escolha depois em Configurações, em Processamento e IA."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
         }
        }

        // 3 · Gravação automática
        ColumnLayout { spacing:10
          Label { text:t("Gravar chamadas sozinho?"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold }
          Label { text:t("Quando um app usar o microfone (Zoom, Meet, Teams, Slack…), o FalaTrace pode avisar ou já começar a gravar. Ditado e testes de câmera também contam."); color:muted; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Choice { heading:t("Não, eu inicio as gravações"); detail:t("Use Gravar… no Studio ou a bandeja."); selected:setupWizard.value("callDetection.enabled")!==true; onClicked:setupWizard.set("callDetection.enabled", false) }
          Choice { heading:t("Avisar quando uma chamada começar"); detail:t("Uma notificação aparece; nada é gravado sozinho. Bom para começar."); selected:setupWizard.value("callDetection.enabled")===true&&setupWizard.value("callDetection.mode")==="notify-only"; onClicked:{ setupWizard.set("callDetection.enabled", true); setupWizard.set("callDetection.mode", "notify-only") } }
          Choice { objectName:"wizardAutoRecord"; heading:t("Gravar automaticamente"); detail:t("Começa a gravar com o backend escolhido e para quando a chamada termina. Confirme a permissão das pessoas antes."); selected:setupWizard.value("callDetection.enabled")===true&&setupWizard.value("callDetection.mode")==="record"; onClicked:{ setupWizard.set("callDetection.enabled", true); setupWizard.set("callDetection.mode", "record") } }
          WrappedCheck { text:t("Processar cada gravação nova automaticamente"); checked:setupWizard.value("processing.autoEnqueue")===true; onToggled:setupWizard.set("processing.autoEnqueue", checked) }
          WrappedCheck { text:t("Avisar quando um processamento terminar"); checked:setupWizard.value("processing.notifyOnCompletion")!==false; onToggled:setupWizard.set("processing.notifyOnCompletion", checked) }
          Label { text:t("Discord, Signal, Telegram e Element ficam desligados por levarem ligações pessoais; ative-os em Configurações se quiser."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Item { Layout.fillHeight:true }
        }

        // 4 · Revisão
        ScrollView { ScrollBar.vertical.policy:contentHeight>availableHeight?ScrollBar.AlwaysOn:ScrollBar.AsNeeded; rightPadding:14; id:reviewScroll; clip:true; contentWidth:availableWidth
         ColumnLayout { width:reviewScroll.availableWidth; spacing:10
          Label { text:t("Revise antes de concluir"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold }
          Status { objectName:"wizardReviewCapture"; label:t("Captura"); status:setupWizard.diag.recording&&setupWizard.diag.recording.blockedReason?"warning":"ok"; detail:(setupWizard.value("backend")==="gpu-screen-recorder"?t("Tela e áudio"):setupWizard.value("backend")==="obs"?"OBS":t("Só áudio"))+" · "+({both:t("microfone e áudio do sistema"),microphone:t("só microfone"),desktop:t("só áudio do sistema"),none:t("sem áudio")})[setupWizard.value("capture.audioSource")||"both"]+(setupWizard.diag.recording&&setupWizard.diag.recording.blockedReason?"\n"+t(setupWizard.diag.recording.blockedReason):"") }
          Status { objectName:"wizardReviewProcessing"; label:t("Processamento"); status:setupWizard.preset()==="local"&&!setupWizard.processingProblems().length?"ok":"warning"; detail:(setupWizard.preset()==="local"?t("Tudo neste computador."):setupWizard.preset()==="hybrid"?t("Transcrição aqui; o texto vai para a OpenAI para resumir."):setupWizard.preset()==="cloud"?t("Áudio e texto vão para a OpenAI."):t("Combinação personalizada; veja Configurações."))+setupWizard.processingProblems().map(function(item){ return "\n" + t(item.detail) }).join("") }
          RowLayout { Layout.fillWidth:true; spacing:8
            FtButton { objectName:"wizardShowMissing"; visible:setupWizard.processingProblems().length>0; text:t("Ver o que falta"); iconName:"back"; compact:true; variant:"outline"; onClicked:setupWizard.step=2 }
            FtButton { objectName:"wizardReviewDownload"; visible:setupWizard.missingDownloads().length>0 && !setupWizard.modelDownloadRunning(); text:t("Baixar o que falta"); iconName:"export"; compact:true; variant:"outline"; enabled:backend.available&&!setupWizard.hasPending("settings-model-download"); onClicked:setupWizard.startMissingDownloads() }
            Label { visible:setupWizard.missingDownloads().length>0 || setupWizard.modelDownloadRunning(); text:setupWizard.downloadsText(); textFormat:Text.PlainText; color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          }
          Status { visible:setupWizard.pendingKey!==""; label:t("Chave da OpenAI"); status:"ok"; detail:t("Salva em arquivo privado ao concluir.") }
          Status { objectName:"wizardReviewAutomation"; label:t("Gravação automática"); status:(setupWizard.value("callDetection.enabled")===true&&setupWizard.value("callDetection.mode")==="record")||setupWizard.automationProblems().some(setupWizard.recordingProblem)?"warning":"ok"; detail:(setupWizard.value("callDetection.enabled")!==true?t("Desligada."):setupWizard.value("callDetection.mode")==="record"?t("Grava sozinho as chamadas detectadas."):t("Só avisa."))+setupWizard.automationProblems().filter(setupWizard.recordingProblem).map(function(item){ return "\n" + t(item.detail) }).join("") }
          Repeater { model:setupWizard.automationProblems().filter(function(item){ return !setupWizard.recordingProblem(item) })
            Status { required property var modelData; objectName:"wizardReviewProblem-"+modelData.id; label:modelData.label; status:"warning"; detail:modelData.detail } }
          Label { text:t("Aplicar agora"); color:ink; font.pixelSize:16; font.weight:Font.DemiBold; Layout.topMargin:6 }
          WrappedCheck { visible:setupWizard.value("callDetection.enabled")===true; text:t("Iniciar o monitor de chamadas"); checked:setupWizard.applyMonitor; onToggled:setupWizard.applyMonitor=checked }
          WrappedCheck { visible:setupWizard.value("processing.autoEnqueue")===true; text:t("Ativar o processamento em segundo plano"); checked:setupWizard.applyTimer; onToggled:setupWizard.applyTimer=checked }
          WrappedCheck { text:t("Instalar o indicador na bandeja (REC, pausar, parar)"); checked:setupWizard.applyTray; onToggled:setupWizard.applyTray=checked }
          Label { text:setupWizard.fresh?t("Concluir cria a configuração. Você pode mudar tudo depois em Configurações."):t("Concluir salva só o que você mudou, com cópia de segurança da configuração atual."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Label { visible:setupWizard.downloadBlocksFinish(); text:t("O download do modelo ainda está em andamento. Concluir fica disponível quando ele terminar ou for cancelado."); color:warningColor; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          WrappedCheck { objectName:"wizardFinishAfterDownload"; visible:setupWizard.downloadBlocksFinish(); enabled:!setupWizard.missingRequiredKey(); text:t("Concluir sozinho quando o download terminar"); checked:setupWizard.finishWhenDownloaded; onToggled:setupWizard.finishWhenDownloaded = checked }
          Label { visible:setupWizard.missingKeys().indexOf("OPENAI_API_KEY")>=0; text:t("Falta a chave da OpenAI que este processamento usa: cole-a no passo Processamento, ou escolha tudo neste computador."); color:warningColor; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Label { visible:setupWizard.missingKeys().indexOf("GEMINI_API_KEY")>=0; text:t("Falta a chave do Gemini que esta transcrição usa: salve-a em Configurações, em Chaves de API, ou escolha outra opção no passo Processamento."); color:warningColor; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
         }
        }

        // 5 · Pronto
        ColumnLayout { spacing:10
          // "Tudo pronto" only when every step worked and nothing the review found is still missing.
          Label { objectName:"wizardDoneTitle"; text:setupWizard.pendingIssues().length||setupWizard.results.some(function(result){ return !result.ok })?t("Concluído, com pendências"):t("Tudo pronto"); color:ink; font.pixelSize:22; font.weight:Font.DemiBold }
          Repeater { model:setupWizard.results; Status { required property var modelData; label:modelData.label; status:modelData.ok?"ok":"warning"; detail:modelData.detail } }
          Repeater { model:setupWizard.pendingIssues(); Status { required property var modelData; label:modelData.label; status:"warning"; detail:modelData.detail } }
          Label { text:t("Grave uma conversa de teste de um minuto para ver suas primeiras notas."); color:ink; wrapMode:Text.WordWrap; Layout.fillWidth:true; Layout.topMargin:6 }
          // One click: the capture consent ("Conversa de teste"), then the notepad in test mode, which stops
          // by itself after a minute; with the fast path the notes follow and Início celebrates them.
          FtButton {
            id:wizardRecordTest; objectName:"wizardRecordTest"
            variant:"primary"; iconName:"record"; iconTint:accentInk
            text:t("Gravar 1 minuto de teste")
            enabled:backend.available && captureKnown && !captureBusy && !captureStatus.active
            Accessible.name:t("Gravar 1 minuto de teste: pede confirmação e para sozinho")
            onClicked:{ setupWizard.close(); startCaptureFor(t("Conversa de teste"), true) }
          }
          Label { text:setupWizard.savedValue("processing.fastPath") === true ? t("As notas começam assim que a gravação parar, neste computador.") : setupWizard.savedValue("processing.autoEnqueue") === true ? t("As notas são geradas depois que a gravação parar.") : t("Depois de parar, abra a reunião e gere as notas."); color:muted; font.pixelSize:12; wrapMode:Text.WordWrap; Layout.fillWidth:true }
          Item { Layout.fillHeight:true }
        }
      }
    }
    footer:Item { implicitHeight:60; RowLayout { anchors.fill:parent; anchors.margins:12; spacing:10
      FtButton { text:setupWizard.step===5?t("Fechar"):t("Agora não"); variant:"outline"; enabled:!setupWizard.busy; onClicked:setupWizard.close() }
      Item { Layout.fillWidth:true }
      FtButton { visible:setupWizard.step>0&&setupWizard.step<5; text:t("Voltar"); variant:"outline"; enabled:!setupWizard.busy; onClicked:setupWizard.step-=1 }
      FtButton { visible:setupWizard.step===5; text:t("Abrir configurações"); variant:"outline"; onClicked:{ setupWizard.close(); settingsDialog.open() } }
      FtButton {
        id:wizardNext; objectName:"wizardNext"
        visible:setupWizard.step<5
        // On the welcome step the quick start is the primary choice; this one personalizes step by step.
        variant:setupWizard.step===0?"outline":enabled?"primary":"secondary"
        text:setupWizard.step===4?(setupWizard.busy?t("Concluindo…"):t("Concluir")):setupWizard.step===0?t("Personalizar"):t("Continuar")
        enabled:backend.available&&!!setupWizard.data.revision&&!setupWizard.busy&&!setupWizard.stale&&(setupWizard.step!==0||setupWizard.consentAck)&&(setupWizard.step!==4||(!setupWizard.downloadBlocksFinish()&&!setupWizard.missingRequiredKey()))
        onClicked:if (setupWizard.step===4) setupWizard.finish(); else setupWizard.step+=1
      }
    } }
}
