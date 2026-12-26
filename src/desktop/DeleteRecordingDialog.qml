import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

// "Excluir gravação…": says what goes to the Trash, what is deleted for good and what stays
// (delete-plan), and deletes only after an explicit confirmation (delete-run with the plan's
// consentKey, then delete-status). Cancel has the focus; nothing is deleted by Enter. When something
// could not be deleted the dialog stays open and names it, and the recording stays in the library.
FtDialog {
    id: deleteRecordingDialog
    objectName: "deleteRecordingDialog"
    property string recordingKey: ""
    property string recordingTitleText: ""
    // "" · planning · ready · deleting · failed
    property string stage: ""
    property var plan: ({})
    property string requestId: ""
    property string error: ""
    property int deletionGeneration: 0
    property alias consent: deleteConsent
    readonly property bool confirmable: stage === "ready" && plan.eligible === true
    readonly property var storeNames: ({
        "revisions": "revisões", "reviewed-summaries": "resumos revisados", "exports": "exportações", "diarization": "falantes", "visual-analysis": "análise de quadros",
        "client-override": "cliente escolhido", "calendar-link": "vínculo com a agenda", "live-transcript": "transcrição ao vivo", "assistant-threads": "conversas do assistente",
        "share-log": "histórico de envios", "backup-staging": "arquivos temporários de backup", "library-index": "índice de busca", "library-snapshot": "lista salva da biblioteca",
        "agent-cache": "cache de agentes", "notes": "notas", "summary-choices": "opções de resumo", "restore-cache": "cópia restaurada", "actions": "ações", "subtitles": "legendas",
        "job": "registro do processamento"
    })
    title: t("Excluir gravação")
    anchors.centerIn: parent
    width: Math.min(560, window.width - 48)
    modal: true
    closePolicy: stage === "deleting" ? Popup.NoAutoClose : Popup.CloseOnEscape

    function trashText() {
        const size = plan.mediaBytes === null || plan.mediaBytes === undefined ? "" : mediaRemoveDialog.sizeText(plan.mediaBytes)
        if (plan.processings > 0) return size ? tf("A mídia (%1), a transcrição e os resumos.", size) : t("A transcrição e os resumos.")
        return size ? tf("A mídia (%1).", size) : t("A mídia.")
    }
    function start() {
        deletionGeneration += 1; recordingKey = selected.key || ""; recordingTitleText = recordingTitle(selected) || selected.fileName || ""
        checkPlan()
    }
    // The recording shown at first is the one checked again, whatever is selected now.
    function checkPlan() {
        stage = "planning"; plan = ({}); requestId = ""; error = ""; deleteConsent.checked = false
        if (send("delete-plan", recordingKey, ({}), {origin: "deletion", deletionGeneration: deletionGeneration}) < 0) { stage = "failed"; error = t("Sem conexão com o FalaTrace.") }
    }
    function remove() {
        if (!confirmable || !deleteConsent.checked || !backend.available) return
        stage = "deleting"; error = ""; requestId = ""
        if (send("delete-run", recordingKey, {consentKey: plan.consentKey}, {origin: "deletion", deletionGeneration: deletionGeneration}) < 0) { stage = "failed"; error = t("Sem conexão com o FalaTrace.") }
    }
    Timer {
        interval: 500; repeat: true
        running: deleteRecordingDialog.requestId !== "" && deleteRecordingDialog.stage === "deleting" && backend.available
        onTriggered: { if (!hasPending("delete-status")) send("delete-status", "", {requestId: deleteRecordingDialog.requestId}, {origin: "deletion", deletionGeneration: deleteRecordingDialog.deletionGeneration}) }
    }
    function handleResponse(request, message) {
        if (request.deletionGeneration !== deletionGeneration) return
        if (!message.ok) { stage = "failed"; error = t(message.error); requestId = ""; if (request.op !== "delete-plan") refreshLibrary(); return }
        const result = message.result
        if (request.op === "delete-plan") { plan = result; stage = "ready"; return }
        if (request.op === "delete-run") { requestId = result.requestId || ""; return }
        if (result.status === "running") return
        requestId = ""
        const open = selected.key === recordingKey
        if (result.status === "failed") { stage = "failed"; error = t(result.error || "") || t("A exclusão não terminou. Confira a gravação e tente de novo."); refreshLibrary(); return }
        // The notes are gone: text still in the notepad must not be saved back.
        if (open) detailView.notesEditor.reset()
        if (result.deleted !== true) {
            stage = "failed"
            error = tf("Não foi possível apagar: %1. O resto foi excluído; confira de novo e repita.", asList(result.incomplete).map(function(name) { return t(storeNames[name] || name) }).join(", "))
            refreshLibrary()
            if (open) { detailLoading = true; send("detail", recordingKey) }
            return
        }
        const trashed = plan.mediaBytes !== null && plan.mediaBytes !== undefined || plan.processings > 0
        stage = ""
        close()
        if (open) { leaveRecording(); view = "home" }
        toast.show(result.keptShared === true ? t("Gravação excluída. Resultados usados por outra gravação ficaram.") : trashed ? t("Gravação excluída. O que foi para a Lixeira fica lá até você esvaziá-la.") : t("Gravação excluída."), "", null)
        refreshLibrary()
    }
    function connectionLost() {
        if (stage === "deleting") { stage = "failed"; error = t("Não deu para confirmar a exclusão. Confira a gravação depois de reconectar.") }
        else if (stage === "planning") { stage = "failed"; error = t("Sem conexão com o FalaTrace.") }
        requestId = ""
    }
    onOpened: { start(); deleteCancel.forceActiveFocus(Qt.TabFocusReason) }
    onClosed: { if (stage !== "deleting") { deletionGeneration += 1; stage = ""; requestId = "" } }

    component Fact: ColumnLayout {
        property string heading: ""
        property string body: ""
        Layout.fillWidth: true
        spacing: 2
        Label { text: parent.heading; textFormat: Text.PlainText; color: ink; font.pixelSize: 13; font.weight: Font.DemiBold; wrapMode: Text.WordWrap; Layout.fillWidth: true }
        Label { text: parent.body; textFormat: Text.PlainText; color: muted; font.pixelSize: 13; wrapMode: Text.WordWrap; Layout.fillWidth: true }
    }

    contentItem: ColumnLayout {
        spacing: 12
        Label { text: deleteRecordingDialog.recordingTitleText; visible: text !== ""; textFormat: Text.PlainText; color: muted; font.pixelSize: 13; elide: Text.ElideRight; Layout.fillWidth: true }
        RowLayout {
            visible: deleteRecordingDialog.stage === "planning"
            spacing: 10
            BusyIndicator { running: parent.visible; implicitWidth: 24; implicitHeight: 24 }
            Label { text: t("Conferindo a gravação…"); textFormat: Text.PlainText; color: muted; font.pixelSize: 13; wrapMode: Text.WordWrap; Layout.fillWidth: true }
        }
        Repeater { model: deleteRecordingDialog.stage === "ready" && deleteRecordingDialog.plan.eligible !== true ? asList(deleteRecordingDialog.plan.reasons) : []; Label { required property var modelData; text: t(modelData); textFormat: Text.PlainText; color: ink; font.pixelSize: 14; wrapMode: Text.WordWrap; Layout.fillWidth: true } }
        ColumnLayout {
            objectName: "deleteFacts"
            visible: deleteRecordingDialog.plan.eligible === true && (deleteRecordingDialog.stage === "ready" || deleteRecordingDialog.stage === "deleting")
            Layout.fillWidth: true
            spacing: 10
            Fact { objectName: "deleteTrash"; heading: t("Vai para a Lixeira"); body: deleteRecordingDialog.trashText() }
            Fact { objectName: "deleteForGood"; heading: t("Some de vez"); body: t("Suas notas, ações, nomes de falantes, revisões, conversas sobre esta reunião, exportações guardadas pelo FalaTrace e o registro do processamento. Restaurar da Lixeira não traz isso de volta.") }
            Fact { objectName: "deleteStays"; heading: t("Continua onde está"); body: (deleteRecordingDialog.plan.remoteCopies === true ? t("As cópias no Proton Drive e no outro computador: a gravação pode continuar na biblioteca como cópia remota.") + " " : "") + t("O que você já enviou, compartilhou ou salvou em outra pasta.") }
        }
        WrappedCheck {
            id: deleteConsent
            objectName: "deleteConsent"
            visible: deleteRecordingDialog.plan.eligible === true && (deleteRecordingDialog.stage === "ready" || deleteRecordingDialog.stage === "deleting")
            enabled: deleteRecordingDialog.confirmable
            text: t("Entendo que as notas e o resto não voltam.")
            Accessible.name: text
        }
        RowLayout {
            visible: deleteRecordingDialog.stage === "deleting"
            spacing: 10
            BusyIndicator { running: parent.visible; implicitWidth: 24; implicitHeight: 24 }
            Label { text: t("Excluindo a gravação…"); textFormat: Text.PlainText; color: muted; font.pixelSize: 13 }
        }
        Label { objectName: "deleteError"; visible: !!deleteRecordingDialog.error; text: deleteRecordingDialog.error; textFormat: Text.PlainText; color: errorColor; font.pixelSize: 13; wrapMode: Text.WordWrap; Layout.fillWidth: true }
    }
    footer: Item {
        implicitHeight: 64
        RowLayout {
            anchors.fill: parent; anchors.leftMargin: 20; anchors.rightMargin: 20
            spacing: 10
            FtButton { objectName: "deleteRetry"; visible: deleteRecordingDialog.stage === "failed"; compact: true; variant: "ghost"; iconName: "refresh"; text: t("Conferir de novo"); enabled: backend.available; onClicked: deleteRecordingDialog.checkPlan() }
            Item { Layout.fillWidth: true }
            FtButton { id: deleteCancel; objectName: "deleteCancel"; variant: "outline"; text: deleteRecordingDialog.stage === "failed" ? t("Fechar") : t("Cancelar"); enabled: deleteRecordingDialog.stage !== "deleting"; onClicked: deleteRecordingDialog.close() }
            FtButton {
                objectName: "deleteConfirm"
                variant: "danger"
                iconName: "trash"
                text: deleteRecordingDialog.stage === "deleting" ? t("Excluindo…") : t("Excluir gravação")
                enabled: backend.available && deleteRecordingDialog.confirmable && deleteConsent.checked
                onClicked: deleteRecordingDialog.remove()
            }
        }
    }
}
