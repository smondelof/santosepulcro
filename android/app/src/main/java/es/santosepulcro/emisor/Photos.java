package es.santosepulcro.emisor;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.location.Location;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Fotos del recorrido: las reduce, las guarda en una cola en disco y las envía al servidor.
 * Sin cobertura se quedan en la cola y se reintentan (la pantalla y el servicio llaman a sendPending).
 */
final class Photos {
    private static final int FULL_PX = 1280, THUMB_PX = 320;

    private static final ExecutorService exec = Executors.newSingleThreadExecutor();
    private static final AtomicBoolean sending = new AtomicBoolean();
    private static volatile String lastMsg = "";

    private Photos() { }

    /** Prepara la foto recién hecha y la envía. */
    static void add(Context c, Uri uri, String pid, Location where) {
        final Context app = c.getApplicationContext();
        final long ts = System.currentTimeMillis();
        lastMsg = "Preparando la foto…";
        exec.execute(() -> {
            try {
                Bitmap full = load(app, uri, FULL_PX);
                JSONObject o = new JSONObject();
                o.put("id", UUID.randomUUID().toString());
                o.put("ts", ts);
                if (where != null) { o.put("lat", where.getLatitude()); o.put("lon", where.getLongitude()); }
                // Al volver a comprimir no se conservan los datos EXIF del móvil.
                o.put("full", jpeg(full, 78));
                o.put("thumb", jpeg(scale(full, THUMB_PX), 70));
                File tmp = new File(dir(app), ts + ".tmp");
                try (FileOutputStream os = new FileOutputStream(tmp)) { os.write(o.toString().getBytes(StandardCharsets.UTF_8)); }
                // El nombre lleva la hora (para enviarlas en orden) y la procesión.
                if (!tmp.renameTo(new File(dir(app), ts + "~" + pid + ".json"))) throw new Exception("cola");
                lastMsg = "";
            } catch (Exception | OutOfMemoryError e) {
                lastMsg = "No se pudo preparar la foto (está en la galería)";
            }
        });
        sendPending(app);
    }

    static void sendPending(Context c) {
        final Context app = c.getApplicationContext();
        if (!sending.compareAndSet(false, true)) return;
        exec.execute(() -> {
            try {
                Prefs prefs = new Prefs(app);
                for (File f : queue(app)) {
                    String name = f.getName();
                    String pid = name.substring(name.indexOf('~') + 1, name.length() - 5);
                    String body = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                    Net.Result r = Net.request("POST", prefs.server() + "/api/p/" + pid + "/photos", prefs.token(), body, 60000);
                    if (r.ok()) lastMsg = "Foto publicada ✔";
                    else if (r.code == 409) lastMsg = "Límite de fotos alcanzado: no se ha publicado (está en la galería)";
                    else if (r.code == 400 || r.code == 413) lastMsg = "Foto rechazada por el servidor (está en la galería)";
                    else {
                        lastMsg = r.code == 401 ? "Clave del emisor incorrecta" : r.code == -1 ? "Sin conexión" : "Error del servidor (" + r.code + ")";
                        break;
                    }
                    Files.deleteIfExists(f.toPath());
                }
            } catch (Exception e) {
                lastMsg = "No se pudo enviar la foto";
            } finally {
                sending.set(false);
            }
        });
    }

    /** Texto para la pantalla principal. */
    static String status(Context c) {
        int n = queue(c).length;
        String wait = n == 0 ? "" : n == 1 ? "1 foto pendiente de enviar" : n + " fotos pendientes de enviar";
        return lastMsg.isEmpty() || wait.isEmpty() ? lastMsg + wait : lastMsg + " · " + wait;
    }

    private static File dir(Context c) {
        File d = new File(c.getFilesDir(), "fotos");
        d.mkdirs();
        return d;
    }

    private static File[] queue(Context c) {
        File[] fs = dir(c).listFiles((d, n) -> n.endsWith(".json"));
        if (fs == null) return new File[0];
        Arrays.sort(fs);
        return fs;
    }

    // ---------- imagen ----------

    /** Abre la foto reducida a `max` píxeles de lado mayor y ya girada. */
    private static Bitmap load(Context c, Uri uri, int max) throws Exception {
        if (Build.VERSION.SDK_INT >= 28) {
            return ImageDecoder.decodeBitmap(ImageDecoder.createSource(c.getContentResolver(), uri), (d, info, s) -> {
                int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                float k = Math.min(1f, max / (float) Math.max(w, h));
                d.setTargetSize(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
                d.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
            });
        }
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        try (InputStream is = c.getContentResolver().openInputStream(uri)) { BitmapFactory.decodeStream(is, null, o); }
        o.inSampleSize = 1;
        while (Math.max(o.outWidth, o.outHeight) / (o.inSampleSize * 2) >= max) o.inSampleSize *= 2;
        o.inJustDecodeBounds = false;
        Bitmap b;
        try (InputStream is = c.getContentResolver().openInputStream(uri)) { b = BitmapFactory.decodeStream(is, null, o); }
        if (b == null) throw new Exception("imagen");
        int rot = 0;
        try (InputStream is = c.getContentResolver().openInputStream(uri)) {
            int or = new ExifInterface(is).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1);
            rot = or == 6 ? 90 : or == 3 ? 180 : or == 8 ? 270 : 0;
        }
        b = scale(b, max);
        if (rot == 0) return b;
        Matrix m = new Matrix();
        m.postRotate(rot);
        return Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
    }

    private static Bitmap scale(Bitmap b, int max) {
        float k = max / (float) Math.max(b.getWidth(), b.getHeight());
        return k >= 1 ? b : Bitmap.createScaledBitmap(b, Math.max(1, Math.round(b.getWidth() * k)), Math.max(1, Math.round(b.getHeight() * k)), true);
    }

    private static String jpeg(Bitmap b, int quality) {
        ByteArrayOutputStream os = new ByteArrayOutputStream();
        b.compress(Bitmap.CompressFormat.JPEG, quality, os);
        return Base64.encodeToString(os.toByteArray(), Base64.NO_WRAP);
    }
}
