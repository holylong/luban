package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SessionContrastTest {
    @Test public void listAndDrawerKeepReadableTextInBothThemes() {
        for (Theme theme : new Theme[]{Theme.light(), Theme.dark()}) {
            assertEquals(theme.dark ? android.R.style.Theme_Material_Dialog_Alert
                    : android.R.style.Theme_Material_Light_Dialog_Alert, theme.alertStyle());
            readable(theme.surface, theme.text, theme.muted, theme.accentText());
            readable(theme.canvas(), theme.ink(), theme.secondary(), theme.accentText());
            // The dark selection tint is translucent over the drawer canvas.
            readable(over(theme.accentSoft, theme.canvas()), theme.ink(), theme.secondary(), theme.accentText());
        }
    }

    private static void readable(int background, int... colors) {
        assertEquals(255, background >>> 24);
        double bg = luminance(background);
        for (int color : colors) {
            assertEquals(255, color >>> 24);
            double fg = luminance(color);
            double ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
            assertTrue(String.format("%08x on %08x has %.2f:1 contrast", color, background, ratio), ratio >= 4.5);
        }
    }

    private static int over(int tint, int base) {
        int alpha = tint >>> 24;
        int color = 0xff000000;
        for (int shift = 0; shift <= 16; shift += 8) {
            int mix = ((tint >> shift) & 255) * alpha + ((base >> shift) & 255) * (255 - alpha);
            color |= ((mix + 127) / 255) << shift;
        }
        return color;
    }

    private static double luminance(int rgb) {
        return 0.2126 * linear(rgb >> 16) + 0.7152 * linear(rgb >> 8) + 0.0722 * linear(rgb);
    }

    private static double linear(int component) {
        double c = (component & 255) / 255.0;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
}
