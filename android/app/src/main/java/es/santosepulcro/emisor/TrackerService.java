package es.santosepulcro.emisor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Servicio en primer plano: lee el GPS y envía las posiciones al servidor.
 * Si no hay cobertura, las guarda en una cola (también en disco) y las reenvía después.
 */
public class TrackerService extends Service {
    static final String CHANNEL = "emision";
    static final int NOTIF_ID = 1;
    static final int MAX_QUEUE = 20000;
    static final int BATCH = 500;

    // Estado que la pantalla principal consulta.
    static volatile boolean running = false;
    static volatile Location lastFix = null;
    static volatile long lastSendAt = 0;
    static volatile String lastSendMsg = "—";
    static volatile boolean lastSendOk = false;
    static volatile int pending = 0;

    private final List<JSONObject> queue = new ArrayList<>();
    private LocationManager lm;
    private PowerManager.WakeLock wakeLock;
    private ScheduledExecutorService exec;
    private Prefs prefs;
    private long lastGpsAt = 0;

    private final LocationListener listener = new LocationListener() {
        @Override public void onLocationChanged(Location l) { onFix(l); }
        @Override public void onStatusChanged(String p, int s, Bundle b) {}
        @Override public void onProviderEnabled(String p) {}
        @Override public void onProviderDisabled(String p) {}
    };

    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        prefs = new Prefs(this);
        if (intent != null && "stop".equals(intent.getAction())) {
            prefs.setRunning(false);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_STICKY;

        createChannel();
        Notification n = buildNotification("Iniciando GPS…");
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        else startForeground(NOTIF_ID, n);

        prefs.setRunning(true);
        running = true;
        loadQueue();

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "emisor:gps");
        wakeLock.acquire(12 * 60 * 60 * 1000L);

        long every = prefs.intervalSec() * 1000L;
        lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, every, 0, listener, Looper.getMainLooper());
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER))
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, every, 0, listener, Looper.getMainLooper());
        } catch (SecurityException | IllegalArgumentException e) {
            lastSendMsg = "Sin permiso de ubicación";
        }

        exec = Executors.newSingleThreadScheduledExecutor();
        exec.scheduleWithFixedDelay(this::flush, 2, prefs.intervalSec(), TimeUnit.SECONDS);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (lm != null) lm.removeUpdates(listener);
        if (exec != null) exec.shutdownNow();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        saveQueue();
        super.onDestroy();
    }

    private void onFix(Location l) {
        boolean gps = LocationManager.GPS_PROVIDER.equals(l.getProvider());
        if (gps) lastGpsAt = System.currentTimeMillis();
        // La red solo se usa si el GPS lleva 30 s sin dar posición (p. ej. bajo soportales).
        else if (System.currentTimeMillis() - lastGpsAt < 30000) return;
        lastFix = l;
        try {
            JSONObject o = new JSONObject();
            o.put("p", prefs.procession()); // a qué procesión pertenece, por si se cambia con envíos pendientes
            o.put("lat", l.getLatitude());
            o.put("lon", l.getLongitude());
            o.put("ts", l.getTime() > 0 ? l.getTime() : System.currentTimeMillis());
            if (l.hasAccuracy()) o.put("acc", Math.round(l.getAccuracy() * 10) / 10.0);
            if (l.hasSpeed()) o.put("speed", Math.round(l.getSpeed() * 100) / 100.0);
            if (l.hasBearing()) o.put("heading", Math.round(l.getBearing()));
            int bat = battery();
            if (bat >= 0) o.put("battery", bat);
            synchronized (queue) {
                queue.add(o);
                while (queue.size() > MAX_QUEUE) queue.remove(0);
                pending = queue.size();
            }
        } catch (Exception ignored) { }
    }

    /** Envía lo pendiente en lotes. Se ejecuta en segundo plano cada intervalo. */
    private void flush() {
        Photos.sendPending(this); // en su propio hilo: una foto lenta no retrasa las posiciones
        while (true) {
            List<JSONObject> batch = new ArrayList<>();
            String pid;
            synchronized (queue) {
                if (queue.isEmpty()) break;
                // Cada lote lleva posiciones de una sola procesión.
                pid = queue.get(0).optString("p", prefs.procession());
                for (JSONObject o : queue) {
                    if (batch.size() >= BATCH || !o.optString("p", prefs.procession()).equals(pid)) break;
                    batch.add(o);
                }
            }
            JSONArray arr = new JSONArray();
            for (JSONObject o : batch) arr.put(o);
            String url = prefs.server() + "/api/p/" + pid + "/positions";
            Net.Result r = Net.request("POST", url, prefs.token(), arr.toString());
            lastSendAt = System.currentTimeMillis();
            if (r.ok() || r.code == 400) {
                // 400 = datos no válidos (p. ej. hora del móvil mal): se descartan para no bloquear la cola.
                synchronized (queue) {
                    queue.subList(0, Math.min(batch.size(), queue.size())).clear();
                    pending = queue.size();
                }
                lastSendOk = r.ok();
                lastSendMsg = r.ok() ? "Enviado (" + batch.size() + ")" : "Datos rechazados por el servidor";
            } else {
                lastSendOk = false;
                lastSendMsg = r.code == 401 ? "Clave del emisor incorrecta"
                        : r.code == -1 ? "Sin conexión, guardando posiciones"
                        : "Error del servidor (" + r.code + ")";
                break;
            }
        }
        saveQueue();
        updateNotification();
    }

    private int battery() {
        BatteryManager bm = (BatteryManager) getSystemService(Context.BATTERY_SERVICE);
        return bm == null ? -1 : bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
    }

    // ---------- cola en disco ----------

    private File queueFile() { return new File(getFilesDir(), "cola.json"); }

    private void loadQueue() {
        try {
            File f = queueFile();
            if (!f.exists()) return;
            JSONArray arr = new JSONArray(new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
            synchronized (queue) {
                queue.clear();
                for (int i = 0; i < arr.length(); i++) queue.add(arr.getJSONObject(i));
                pending = queue.size();
            }
        } catch (Exception ignored) { }
    }

    private void saveQueue() {
        try {
            JSONArray arr = new JSONArray();
            synchronized (queue) { for (JSONObject o : queue) arr.put(o); }
            try (FileOutputStream os = new FileOutputStream(queueFile())) {
                os.write(arr.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) { }
    }

    // ---------- notificación ----------

    private void createChannel() {
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Emisión de la posición", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    private Notification buildNotification(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL)
                .setContentTitle("Emitiendo: " + prefs.processionName())
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .setContentIntent(open)
                .build();
    }

    private void updateNotification() {
        String t = lastSendMsg + (pending > 0 ? " · " + pending + " pendientes" : "");
        getSystemService(NotificationManager.class).notify(NOTIF_ID, buildNotification(t));
    }
}
