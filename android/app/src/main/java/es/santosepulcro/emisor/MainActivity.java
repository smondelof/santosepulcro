package es.santosepulcro.emisor;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.location.Location;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.View;
import android.view.WindowManager;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final int[] INTERVALS = {5, 10, 20, 30};
    private static final int REQ_PHOTO = 2;

    private Prefs prefs;
    private EditText server, token, notice;
    private CheckBox noticeWarning;
    private Button noticeSend;
    private Spinner procession, interval;
    private TextView status, info, photoInfo;
    private Uri photoUri; // foto que está haciendo la cámara
    private String photoPid;
    private int ticks = 0;
    private Button toggle;
    private final List<String> ids = new ArrayList<>();
    private final List<String> names = new ArrayList<>();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final SimpleDateFormat hhmmss = new SimpleDateFormat("HH:mm:ss", Locale.getDefault());

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        setContentView(R.layout.activity_main);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(getColor(R.color.bg));
        prefs = new Prefs(this);

        server = findViewById(R.id.server);
        token = findViewById(R.id.token);
        procession = findViewById(R.id.procession);
        interval = findViewById(R.id.interval);
        status = findViewById(R.id.status);
        info = findViewById(R.id.info);
        toggle = findViewById(R.id.toggle);
        notice = findViewById(R.id.notice);
        noticeWarning = findViewById(R.id.noticeWarning);
        noticeSend = findViewById(R.id.noticeSend);
        photoInfo = findViewById(R.id.photoInfo);
        // Android puede cerrar esta pantalla mientras la cámara está abierta.
        if (b != null) { photoUri = b.getParcelable("photoUri"); photoPid = b.getString("photoPid"); }

        server.setText(prefs.server());
        token.setText(prefs.token());

        List<String> iv = new ArrayList<>();
        for (int s : INTERVALS) iv.add(s + " segundos");
        interval.setAdapter(adapter(iv));
        for (int i = 0; i < INTERVALS.length; i++) if (INTERVALS[i] == prefs.intervalSec()) interval.setSelection(i);

        if (!prefs.procession().isEmpty()) { ids.add(prefs.procession()); names.add(prefs.processionName()); }
        procession.setAdapter(adapter(names));

        toggle.setOnClickListener(v -> onToggle());
        findViewById(R.id.photo).setOnClickListener(v -> takePhoto());
        findViewById(R.id.reload).setOnClickListener(v -> loadProcessions());
        findViewById(R.id.test).setOnClickListener(v -> testConnection());
        noticeSend.setOnClickListener(v -> confirmNotice());
        findViewById(R.id.battery).setOnClickListener(v -> askBattery());

        askPermissions();
        loadProcessions();
        // Si el sistema cerró la app mientras emitía, se reanuda.
        if (prefs.running() && !TrackerService.running) startService();
    }

    @Override protected void onResume() { super.onResume(); ui.post(tick); }
    @Override protected void onPause() { super.onPause(); ui.removeCallbacks(tick); }

    private ArrayAdapter<String> adapter(List<String> items) {
        ArrayAdapter<String> a = new ArrayAdapter<String>(this, android.R.layout.simple_spinner_item, items) {
            @Override public View getView(int p, View c, android.view.ViewGroup g) { return style(super.getView(p, c, g)); }
            @Override public View getDropDownView(int p, View c, android.view.ViewGroup g) { return style(super.getDropDownView(p, c, g)); }
            private View style(View v) {
                TextView t = (TextView) v;
                t.setTextColor(getColor(R.color.text));
                t.setTextSize(16);
                t.setPadding(24, 24, 24, 24);
                return v;
            }
        };
        a.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        return a;
    }

    private void saveForm() {
        int pos = procession.getSelectedItemPosition();
        boolean valid = pos >= 0 && pos < ids.size();
        String pid = valid ? ids.get(pos) : "";
        String name = valid ? names.get(pos) : "";
        prefs.save(server.getText().toString().trim(), token.getText().toString().trim(), pid, name,
                INTERVALS[Math.max(0, interval.getSelectedItemPosition())]);
    }

    private void onToggle() {
        if (TrackerService.running) {
            startService(new Intent(this, TrackerService.class).setAction("stop"));
            prefs.setRunning(false);
            return;
        }
        saveForm();
        if (prefs.procession().isEmpty()) { toast("Elige una procesión (pulsa ↻ para cargarlas)"); return; }
        if (prefs.token().isEmpty()) { toast("Escribe la clave del emisor"); return; }
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            askPermissions();
            toast("Hace falta permiso de ubicación precisa");
            return;
        }
        startService();
    }

    // ---------- fotos ----------

    private void takePhoto() {
        if (!TrackerService.running) saveForm(); // emitiendo, el formulario está bloqueado y ya guardado
        if (prefs.procession().isEmpty()) { toast("Elige una procesión (pulsa ↻ para cargarlas)"); return; }
        if (prefs.token().isEmpty()) { toast("Escribe la clave del emisor"); return; }
        if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, 3);
            toast("Permite guardar fotos y vuelve a pulsar el botón");
            return;
        }
        ContentValues v = new ContentValues();
        v.put(MediaStore.Images.Media.DISPLAY_NAME, "procesion-" + System.currentTimeMillis() + ".jpg");
        v.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
        if (Build.VERSION.SDK_INT >= 29) v.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Santo Sepulcro");
        try {
            photoUri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
            photoPid = prefs.procession();
            startActivityForResult(new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION), REQ_PHOTO);
        } catch (ActivityNotFoundException e) {
            discardPhoto();
            toast("Este móvil no tiene aplicación de cámara");
        } catch (Exception e) {
            discardPhoto();
            toast("No se pudo abrir la cámara");
        }
    }

    /** Quita de la galería el hueco de una foto que no se llegó a hacer. */
    private void discardPhoto() {
        if (photoUri != null) try { getContentResolver().delete(photoUri, null, null); } catch (Exception ignored) { }
        photoUri = null;
    }

    @Override
    protected void onSaveInstanceState(Bundle b) {
        super.onSaveInstanceState(b);
        b.putParcelable("photoUri", photoUri);
        b.putString("photoPid", photoPid);
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        super.onActivityResult(req, result, data);
        if (req != REQ_PHOTO || photoUri == null) return;
        if (result != RESULT_OK) { discardPhoto(); return; }
        Photos.add(this, photoUri, photoPid, photoLocation());
        photoUri = null;
    }

    /** Dónde se ha hecho la foto: la última posición de los últimos 2 minutos, si la hay. */
    private Location photoLocation() {
        Location best = TrackerService.lastFix;
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
            LocationManager lm = (LocationManager) getSystemService(LOCATION_SERVICE);
            for (String p : lm.getProviders(true)) {
                Location l = lm.getLastKnownLocation(p);
                if (l != null && (best == null || l.getTime() > best.getTime() + 30000)) best = l;
            }
        }
        return best != null && System.currentTimeMillis() - best.getTime() < 120000 ? best : null;
    }

    private void startService() {
        startForegroundService(new Intent(this, TrackerService.class));
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            boolean on = TrackerService.running;
            Location l = TrackerService.lastFix;
            boolean recent = l != null && System.currentTimeMillis() - l.getTime() < 60000;
            if (!on) {
                status.setText("DETENIDO");
                status.setTextColor(getColor(R.color.muted));
            } else if (!recent) {
                status.setText("ESPERANDO GPS…");
                status.setTextColor(getColor(R.color.gold));
            } else {
                status.setText(TrackerService.lastSendOk ? "● EMITIENDO" : "● GUARDANDO (SIN ENVÍO)");
                status.setTextColor(TrackerService.lastSendOk ? getColor(R.color.ok) : getColor(R.color.gold));
            }
            toggle.setText(on ? "DETENER EMISIÓN" : "INICIAR EMISIÓN");
            toggle.setBackgroundTintList(android.content.res.ColorStateList.valueOf(on ? Color.parseColor("#555055") : getColor(R.color.red)));
            setEnabled(!on);

            StringBuilder sb = new StringBuilder();
            if (l != null) {
                sb.append("Último GPS: ").append(hhmmss.format(new Date(l.getTime())));
                if (l.hasAccuracy()) sb.append(" · precisión ").append(Math.round(l.getAccuracy())).append(" m");
                sb.append('\n');
            }
            if (TrackerService.lastSendAt > 0)
                sb.append("Último envío: ").append(hhmmss.format(new Date(TrackerService.lastSendAt)))
                  .append(" · ").append(TrackerService.lastSendMsg).append('\n');
            if (TrackerService.pending > 0) sb.append("Pendientes de enviar: ").append(TrackerService.pending).append('\n');
            info.setText(sb.toString().trim());
            photoInfo.setText(Photos.status(MainActivity.this));
            if (ticks++ % 10 == 0) Photos.sendPending(MainActivity.this);
            ui.postDelayed(this, 1000);
        }
    };

    private void setEnabled(boolean e) {
        server.setEnabled(e); token.setEnabled(e); procession.setEnabled(e); interval.setEnabled(e);
    }

    private void loadProcessions() {
        final String base = server.getText().toString().trim().replaceAll("/+$", "");
        new Thread(() -> {
            Net.Result r = Net.request("GET", base + "/api/processions", null, null);
            ui.post(() -> {
                if (!r.ok()) { toast("No se pudo cargar la lista de procesiones"); return; }
                try {
                    JSONObject o = new JSONObject(r.body);
                    JSONArray list = o.getJSONArray("list");
                    String keep = prefs.procession();
                    ids.clear(); names.clear();
                    int sel = 0;
                    boolean found = false;
                    for (int i = 0; i < list.length(); i++) found |= list.getJSONObject(i).getString("id").equals(keep);
                    // Con varias procesiones hay que elegir a propósito, para no emitir en la de otro.
                    if (!found && list.length() > 1) { ids.add(""); names.add("Elige la procesión…"); }
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject p = list.getJSONObject(i);
                        ids.add(p.getString("id"));
                        names.add(p.getString("name"));
                        if (p.getString("id").equals(keep)) sel = ids.size() - 1;
                    }
                    procession.setAdapter(adapter(names));
                    if (!ids.isEmpty()) procession.setSelection(sel);
                    else toast("No hay procesiones creadas. Créalas en el panel web.");
                } catch (Exception e) { toast("Respuesta del servidor no válida"); }
            });
        }).start();
    }

    private void testConnection() {
        saveForm();
        final String url = prefs.server() + "/api/emitter-check";
        final String tok = prefs.token();
        new Thread(() -> {
            Net.Result r = Net.request("GET", url, tok, null);
            ui.post(() -> toast(r.ok() ? "Conexión correcta y clave válida ✔"
                    : r.code == 401 ? "La clave del emisor no es correcta"
                    : r.code == -1 ? "Sin conexión con el servidor" : "Error del servidor (" + r.code + ")"));
        }).start();
    }

    /** Pide confirmación: el aviso llega al momento a todos los que siguen la procesión. */
    private void confirmNotice() {
        final String text = notice.getText().toString().trim();
        if (text.isEmpty()) { toast("Escribe el aviso"); return; }
        if (!TrackerService.running) saveForm();
        final String pid = prefs.procession();
        if (pid.isEmpty()) { toast("Elige una procesión (pulsa ↻ para cargarlas)"); return; }
        if (prefs.token().isEmpty()) { toast("Escribe la clave del emisor"); return; }
        new AlertDialog.Builder(this)
                .setTitle("¿Enviar este aviso?")
                .setMessage(prefs.processionName() + "\n\n" + text)
                .setPositiveButton("Enviar", (d, w) -> sendNotice(pid, text, noticeWarning.isChecked()))
                .setNegativeButton("Cancelar", null)
                .show();
    }

    private void sendNotice(String pid, String text, boolean warning) {
        final String json;
        try {
            json = new JSONObject().put("text", text).put("level", warning ? "warning" : "info").toString();
        } catch (Exception e) { return; }
        final String url = prefs.server() + "/api/p/" + pid + "/notices";
        final String tok = prefs.token();
        noticeSend.setEnabled(false);
        new Thread(() -> {
            Net.Result r = Net.request("POST", url, tok, json);
            ui.post(() -> {
                noticeSend.setEnabled(true);
                if (r.ok()) {
                    notice.setText("");
                    noticeWarning.setChecked(false);
                    toast("Aviso enviado ✔");
                } else {
                    // El texto se conserva para poder reintentarlo.
                    toast(r.code == 401 ? "La clave del emisor no es correcta"
                            : r.code == -1 ? "Sin conexión: el aviso no se ha confirmado. Inténtalo de nuevo."
                            : "No se pudo enviar el aviso (" + r.code + ")");
                }
            });
        }).start();
    }

    private void askPermissions() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
            need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 1);
    }

    private void askBattery() {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm.isIgnoringBatteryOptimizations(getPackageName())) { toast("Ya está excluida del ahorro de batería ✔"); return; }
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
    }

    private void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_LONG).show(); }
}
