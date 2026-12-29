package dev.luban.app;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Small display-only Markdown subset. Never interpret HTML, URLs or code as actions. */
final class ReplyText {
    enum Style { HEADING, STRONG, CODE }
    static final class Range {
        final Style style;
        final int start, end;
        Range(Style style, int start, int end) {
            this.style = style;
            this.start = start;
            this.end = end;
        }
    }

    private static final Pattern INLINE = Pattern.compile("`([^`]+)`|\\*\\*([^*]+)\\*\\*");
    private static final Pattern HEADING = Pattern.compile("^#{1,6} +");
    final StringBuilder text = new StringBuilder();
    final List<Range> styles = new ArrayList<>();

    ReplyText(String source) {
        boolean fenced = false, first = true;
        int codeStart = 0;
        for (String line : source.split("\\r?\\n", -1)) {
            if (line.startsWith("```") && (fenced ? line.trim().equals("```") : line.indexOf('`', 3) < 0)) {
                if (fenced) mark(Style.CODE, codeStart);
                else codeStart = text.length() + (first ? 0 : 1);
                fenced = !fenced;
                continue;
            }
            if (!first) text.append('\n');
            first = false;
            if (fenced) text.append(line);
            else prose(line);
        }
        // The closing fence may still be in flight.
        if (fenced) mark(Style.CODE, codeStart);
    }

    private void prose(String line) {
        int start = text.length();
        Matcher heading = HEADING.matcher(line);
        boolean title = heading.find();
        if (title) line = line.substring(heading.end());
        else if (line.startsWith("- ") || line.startsWith("* ")) line = "• " + line.substring(2);
        Matcher match = INLINE.matcher(line);
        int last = 0;
        while (match.find()) {
            text.append(line, last, match.start());
            int from = text.length();
            boolean code = match.group(1) != null;
            text.append(match.group(code ? 1 : 2));
            mark(code ? Style.CODE : Style.STRONG, from);
            last = match.end();
        }
        text.append(line, last, line.length());
        if (title) mark(Style.HEADING, start);
    }

    private void mark(Style style, int start) {
        if (text.length() > start) styles.add(new Range(style, start, text.length()));
    }
}
