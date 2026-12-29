package dev.luban.app;

/** A small rolling window of live activity, separate from both the answer and saved history. */
final class ReplyPreview {
    private static final int KEEP = 192;
    private static final int MAX_PENDING = 80;
    private final StringBuilder text = new StringBuilder();
    private int shown, lastLength;
    private String run = "";

    void line(String message) {
        run = "";
        append(message, 0, true);
    }

    /** Job events are deltas. A terminal can replace its last record with a longer one. */
    void fragment(String kind, String value, boolean replacingLast) {
        if (value.isEmpty()) return;
        boolean same = kind.equals(run);
        int start = 0;
        if (same && replacingLast && value.length() >= lastLength) {
            int check = Math.min(lastLength, text.length());
            if (value.regionMatches(lastLength - check, text.substring(text.length() - check), 0, check)) {
                start = lastLength;
            }
        }
        append(value, start, !same);
        lastLength = value.length();
        run = kind;
    }

    private void append(String value, int start, boolean newLine) {
        if (start >= value.length()) return;
        if (newLine && text.length() > 0 && text.charAt(text.length() - 1) != '\n') text.append('\n');
        // Even a large replay only copies a small suffix. Trim in blocks, not on every token.
        if (value.length() - start > KEEP) {
            text.setLength(0);
            shown = 0;
            start = value.length() - KEEP;
            if (Character.isLowSurrogate(value.charAt(start))) start++;
        }
        text.append(value, start, value.length());
        if (text.length() > KEEP * 2) {
            int cut = text.length() - KEEP;
            if (Character.isLowSurrogate(text.charAt(cut))) cut++;
            text.delete(0, cut);
            shown = Math.max(0, shown - cut);
        }
    }

    boolean empty() { return text.length() == 0; }
    boolean pending() { return shown < text.length(); }
    void catchUp() { shown = text.length(); }

    /** Reveal a burst over several frames, skipping ahead when a replay is already long. */
    String advance() {
        int end = text.length();
        shown = Math.max(shown, end - MAX_PENDING);
        shown += (end - shown + 6) / 7;
        if (shown < end && Character.isLowSurrogate(text.charAt(shown))) shown++;
        return text.substring(0, shown).trim();
    }
}
