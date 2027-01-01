package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

import java.io.File;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

import javax.xml.parsers.DocumentBuilderFactory;

public class SessionContrastTest {
    @Test public void paletteIdsAreStableAndUnknownPreferencesKeepClassicBlue() {
        assertEquals(Theme.Palette.BLUE, Theme.Palette.fromId(null));
        assertEquals(Theme.Palette.BLUE, Theme.Palette.fromId("removed"));
        assertEquals(Theme.Palette.MINT, Theme.Palette.fromId("mint"));
        for (Theme.Palette palette : Theme.Palette.values()) {
            assertEquals(palette, Theme.Palette.fromId(palette.id));
        }
    }

    @Test public void listAndDrawerKeepReadableTextInEveryPaletteAndMode() throws Exception {
        Set<String> day = checkStyles("values");
        assertEquals(Theme.Palette.values().length, day.size());
        assertEquals(day, checkStyles("values-night"));
    }

    // Read the actual styles: JVM tests have no Android resource resolver.
    private static Set<String> checkStyles(String directory) throws Exception {
        Element resources = DocumentBuilderFactory.newInstance().newDocumentBuilder()
                .parse(new File("src/main/res/" + directory + "/colors.xml")).getDocumentElement();
        Map<String, Integer> status = colors(resources.getElementsByTagName("color"));
        for (String role : new String[]{"success", "warning", "error"}) {
            readable(status.get(role + "_container"), status.get(role));
        }
        Set<String> names = new HashSet<>();
        Set<Integer> accents = new HashSet<>();
        NodeList styles = resources.getElementsByTagName("style");
        for (int i = 0; i < styles.getLength(); i++) {
            Element style = (Element) styles.item(i);
            String name = style.getAttribute("name");
            assertTrue(name, names.add(name));
            Map<String, Integer> p = colors(style.getElementsByTagName("item"));
            assertTrue(name, accents.add(p.get("colorPrimary")));
            for (String surface : new String[]{"colorSurface", "colorSurfaceContainerLow", "colorSurfaceContainer", "colorSurfaceContainerHigh"}) {
                readable(p.get(surface), p.get("colorOnSurface"), p.get("colorOnSurfaceVariant"),
                        p.get("colorPrimary"), status.get("error"), status.get("warning"));
            }
            readable(p.get("colorPrimaryContainer"), p.get("colorOnSurface"), p.get("colorOnSurfaceVariant"),
                    p.get("colorOnPrimaryContainer"));
            readable(p.get("colorPrimary"), p.get("colorOnPrimary"));
            readable(p.get("colorSecondaryContainer"), p.get("colorOnSecondaryContainer"));
        }
        return names;
    }

    private static Map<String, Integer> colors(NodeList colors) {
        Map<String, Integer> result = new HashMap<>();
        for (int i = 0; i < colors.getLength(); i++) {
            Element color = (Element) colors.item(i);
            String rgb = color.getTextContent().trim();
            assertTrue(rgb.matches("#[0-9a-fA-F]{6}"));
            result.put(color.getAttribute("name"), 0xff000000 | Integer.parseInt(rgb.substring(1), 16));
        }
        return result;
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

    private static double luminance(int rgb) {
        return 0.2126 * linear(rgb >> 16) + 0.7152 * linear(rgb >> 8) + 0.0722 * linear(rgb);
    }

    private static double linear(int component) {
        double c = (component & 255) / 255.0;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
}
