package es.santosepulcro.emisor;

import android.content.Context;
import android.content.SharedPreferences;

/** Ajustes guardados en el móvil. */
final class Prefs {
    static final String DEFAULT_SERVER = "https://santosepulcro.smondelof.workers.dev";

    private final SharedPreferences sp;

    Prefs(Context c) {
        sp = c.getSharedPreferences("emisor", Context.MODE_PRIVATE);
    }

    String server() {
        String s = sp.getString("server", DEFAULT_SERVER).trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }
    String token() { return sp.getString("token", ""); }
    String procession() { return sp.getString("procession", ""); }
    String processionName() { return sp.getString("processionName", procession()); }
    int intervalSec() { return sp.getInt("interval", 5); }
    boolean running() { return sp.getBoolean("running", false); }

    void save(String server, String token, String procession, String name, int interval) {
        sp.edit().putString("server", server).putString("token", token)
                .putString("procession", procession).putString("processionName", name).putInt("interval", interval).apply();
    }
    void setRunning(boolean r) { sp.edit().putBoolean("running", r).apply(); }
}
