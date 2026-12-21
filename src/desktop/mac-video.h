// RecordingVideo on macOS. MpvQt has no macOS package, so the Studio plays recordings with Qt Multimedia
// (AVFoundation) behind the part of the mpv interface the QML uses: setPropertyAsync, commandAsync,
// getProperty and the ready signal. Properties mpv has and this player does not read as undefined,
// which the QML already treats as "not known yet".
#pragma once
#include <QAudioOutput>
#include <QMediaPlayer>
#include <QQmlComponent>
#include <QQmlContext>
#include <QQmlEngine>
#include <QQuickItem>
#include <QTimer>
#include <QUrl>
#include <QVideoSink>

class MacRecordingVideo : public QQuickItem {
  Q_OBJECT
public:
  explicit MacRecordingVideo(QQuickItem *parent = nullptr) : QQuickItem(parent) {
    player.setAudioOutput(&audio);
    audio.setVolume(0.7f);
  }

  Q_INVOKABLE void setPropertyAsync(const QString &name, const QVariant &value, int = 0) {
    if (name == "pause") {
      paused = value.toBool();
      if (paused) { if (player.playbackState() == QMediaPlayer::PlayingState) player.pause(); }
      else if (!player.source().isEmpty()) player.play();
    } else if (name == "volume") {
      audio.setVolume(float(qBound(0.0, value.toDouble(), 100.0) / 100.0));
    } else if (name == "mute") {
      audio.setMuted(value.toBool());
    } else if (name == "speed") {
      player.setPlaybackRate(value.toDouble());
    }
    // hwdec, sub-auto, sid and osd-level are mpv settings with no counterpart here.
  }

  Q_INVOKABLE void commandAsync(const QVariantList &args, int = 0) {
    const QString command = args.value(0).toString();
    if (command == "loadfile") {
      player.stop();
      player.setSource(QUrl::fromLocalFile(args.value(1).toString()));
      if (!paused) player.play();
    } else if (command == "stop") {
      player.stop();
      player.setSource(QUrl());
    } else if (command == "seek") {
      player.setPosition(qint64(args.value(1).toString().toDouble() * 1000));
    }
  }

  Q_INVOKABLE QVariant getProperty(const QString &name) const {
    const auto status = player.mediaStatus();
    const bool loaded = status == QMediaPlayer::LoadedMedia || status == QMediaPlayer::BufferingMedia
      || status == QMediaPlayer::BufferedMedia || status == QMediaPlayer::EndOfMedia;
    if (name == "duration") return loaded && player.duration() > 0 ? QVariant(player.duration() / 1000.0) : QVariant();
    if (name == "time-pos") return loaded ? QVariant(player.position() / 1000.0) : QVariant();
    if (name == "pause") return player.playbackState() != QMediaPlayer::PlayingState;
    if (name == "video-codec") return loaded && player.hasVideo() ? QVariant(QStringLiteral("video")) : QVariant();
    if (name == "video-params/aspect") {
      const QSize size = sink ? sink->videoSize() : QSize();
      return size.height() > 0 ? QVariant(double(size.width()) / size.height()) : QVariant();
    }
    if (name == "hwdec-current") return QString();
    if (name == "frame-drop-count") return 0;
    return {};
  }

signals:
  void ready();

protected:
  void componentComplete() override {
    QQuickItem::componentComplete();
    // A VideoOutput child draws the frames over the whole item, keeping the picture's proportions.
    QQmlComponent component(qmlEngine(this));
    component.setData("import QtQuick\nimport QtMultimedia\nVideoOutput { anchors.fill: parent; fillMode: VideoOutput.PreserveAspectFit }", QUrl());
    if (auto *output = qobject_cast<QQuickItem *>(component.beginCreate(qmlContext(this)))) {
      output->setParent(this);
      output->setParentItem(this);
      component.completeCreate();
      player.setVideoOutput(output);
      sink = player.videoSink();
    }
    QTimer::singleShot(0, this, [this] { emit ready(); });
  }

private:
  QMediaPlayer player;
  QAudioOutput audio;
  QVideoSink *sink = nullptr;
  bool paused = true;
};
