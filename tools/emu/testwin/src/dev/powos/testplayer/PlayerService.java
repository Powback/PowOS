package dev.powos.testplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.IBinder;

/** tools/emu/testwin, built as dev.powos.testplayer (build.sh player): the media player tools/phone/verify/lock-media.sh
 *  brings, so the lock face's media card is judged on every device - the phone's own default player for a WAV was
 *  YouTube Music's AudioPreviewPlayerActivity, which never published a PLAYING MediaSession (12-03: "SKIP: no player
 *  played the tone"). A foreground media service: a near-silent 440 Hz tone looped (amplitude 32/32767), an active
 *  MediaSession titled "powos-lock-media-check" whose play/pause/stop do what they say, a MediaStyle notification.
 *  Started by `am start-foreground-service`, stopped by `am stopservice` (or a session stop); never on its own. */
public class PlayerService extends Service {
    static final String TITLE = "powos-lock-media-check";
    static final int RATE = 8000;
    private MediaSession session;
    private AudioTrack track;

    @Override
    public void onCreate() {
        super.onCreate();
        // One second, 440 whole cycles: the loop point falls on a zero crossing.
        short[] tone = new short[RATE];
        for (int i = 0; i < RATE; i++) tone[i] = (short) Math.round(32 * Math.sin(2 * Math.PI * 440 * i / RATE));
        track = new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(RATE * 2).build();
        track.write(tone, 0, tone.length);
        track.setLoopPoints(0, RATE, -1);
        session = new MediaSession(this, "powos-test-player");
        session.setMetadata(new MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, TITLE)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, "PowOS check").build());
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { play(); }
            @Override public void onPause() { pause(); }
            @Override public void onStop() { stopSelf(); }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("check", "PowOS check", NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(this, "check").setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(TITLE).setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken())).build();
        startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        play();
        return START_NOT_STICKY;
    }

    private void play() { track.play(); state(PlaybackState.STATE_PLAYING); }

    private void pause() { track.pause(); state(PlaybackState.STATE_PAUSED); }

    private void state(int s) {
        session.setPlaybackState(new PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP)
            .setState(s, 0, s == PlaybackState.STATE_PLAYING ? 1f : 0f).build());
    }

    @Override
    public void onDestroy() {
        track.stop();
        track.release();
        session.setActive(false);
        session.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent i) { return null; }
}
