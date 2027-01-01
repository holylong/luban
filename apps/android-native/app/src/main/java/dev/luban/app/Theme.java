package dev.luban.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.view.ContextThemeWrapper;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.google.android.material.R.attr;
import com.google.android.material.color.MaterialColors;

/** Material components and custom transcript views resolve the same color roles. */
final class Theme {
    static final String PREF_DARK = "dark_theme";
    static final String PREF_PALETTE = "theme_palette";
    static final String PREF_SCALE = "font_scale";

    // Store stable IDs, not localized titles, resource IDs or positions in the picker.
    enum Palette {
        BLUE("blue", "经典蓝", R.style.Theme_Luban),
        MINT("mint", "薄荷青", R.style.Theme_Luban_Mint),
        MATCHA("matcha", "抹茶绿", R.style.Theme_Luban_Matcha),
        IRIS("iris", "鸢尾紫", R.style.Theme_Luban_Iris),
        SAKURA("sakura", "樱花粉", R.style.Theme_Luban_Sakura),
        SUNSET("sunset", "落日橙", R.style.Theme_Luban_Sunset),
        AMBER("amber", "琥珀金", R.style.Theme_Luban_Amber),
        LATTE("latte", "拿铁棕", R.style.Theme_Luban_Latte),
        INK("ink", "水墨灰", R.style.Theme_Luban_Ink);

        final String id, title;
        final int style;

        Palette(String id, String title, int style) {
            this.id = id;
            this.title = title;
            this.style = style;
        }

        static Palette fromId(String id) {
            for (Palette palette : values()) if (palette.id.equals(id)) return palette;
            return BLUE;
        }
    }

    static Palette paletteOf(SharedPreferences prefs) {
        return Palette.fromId(prefs.getString(PREF_PALETTE, null));
    }

    final boolean dark;
    final int bg, surface, surfaceAlt, line, text, muted, accent, onAccent,
            accentSoft, onAccentSoft, secondarySoft, onSecondarySoft,
            ok, okSoft, warn, warnSoft, danger, dangerSoft;

    // Apply the local preference to a view tree, not to the entire process. Changing
    // appearance must not recreate the Activity or restart the account/restore flow.
    static Context themedContext(Context base, SharedPreferences prefs) {
        Configuration config = new Configuration();
        config.uiMode = prefs.getBoolean(PREF_DARK, true)
                ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO;
        ContextThemeWrapper wrapper = new ContextThemeWrapper(base, paletteOf(prefs).style);
        wrapper.applyOverrideConfiguration(config);
        return wrapper;
    }

    static int color(Context context, int role) {
        return MaterialColors.getColor(context, role, "Luban");
    }

    Theme(Context context) {
        dark = (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        bg = color(context, attr.colorSurface);
        surface = color(context, attr.colorSurfaceContainerLow);
        surfaceAlt = color(context, attr.colorSurfaceContainer);
        line = color(context, attr.colorOutlineVariant);
        text = color(context, attr.colorOnSurface);
        muted = color(context, attr.colorOnSurfaceVariant);
        accent = color(context, androidx.appcompat.R.attr.colorPrimary);
        onAccent = color(context, attr.colorOnPrimary);
        accentSoft = color(context, attr.colorPrimaryContainer);
        onAccentSoft = color(context, attr.colorOnPrimaryContainer);
        secondarySoft = color(context, attr.colorSecondaryContainer);
        onSecondarySoft = color(context, attr.colorOnSecondaryContainer);
        ok = context.getColor(R.color.success);
        okSoft = context.getColor(R.color.success_container);
        warn = context.getColor(R.color.warning);
        warnSoft = context.getColor(R.color.warning_container);
        danger = context.getColor(R.color.error);
        dangerSoft = context.getColor(R.color.error_container);
    }

    static float scaleOf(SharedPreferences prefs) {
        try {
            float value = Float.parseFloat(prefs.getString(PREF_SCALE, "1"));
            return Math.max(0.85f, Math.min(1.35f, value));
        } catch (NumberFormatException ignored) {
            return 1f;
        }
    }

    void applyToWindow(Activity activity) {
        Window window = activity.getWindow();
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
        window.setStatusBarColor(bg);
        window.setNavigationBarColor(bg);
    }
}
