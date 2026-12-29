package dev.luban.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.os.SystemClock;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.BackgroundColorSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;
import android.text.style.TypefaceSpan;
import android.util.TypedValue;
import android.view.View;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

/** One selectable, full-width reply for both saved history and streaming updates. */
final class ChatReply extends LinearLayout {
    private final TextView body, notice;
    private final ImageButton copy;
    private final LinearLayout author;
    private final Theme theme;
    private String original = "";
    private ReplyProgress progress;
    private TextView phase, clock;
    private View spinner;
    private final Runnable tick = this::tick;

    ChatReply(Ui ui, String answer, String problem) {
        super(ui.context);
        theme = ui.theme;
        setOrientation(VERTICAL);
        setPadding(0, 0, 0, ui.dp(12));
        author = ui.row();
        author.setPadding(0, 0, 0, ui.dp(9));
        author.addView(ui.assistantAvatar());
        TextView name = ui.text("鲁班", 15, theme.ink(), true);
        name.setPaddingRelative(ui.dp(9), 0, ui.dp(12), 0);
        author.addView(name, new LayoutParams(-2, -2));
        addView(author);
        body = ui.body("", ui.theme.ink());
        body.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(16));
        body.setLineSpacing(ui.dp(6), 1f);
        addView(body);
        copy = ui.icon(R.drawable.ic_copy, "复制回答", v -> {
            ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
            if (clipboard == null) return;
            clipboard.setPrimaryClip(ClipData.newPlainText("鲁班", original));
            // Android 13+ shows its own clipboard preview.
            if (android.os.Build.VERSION.SDK_INT < 33) Toast.makeText(getContext(), "已复制", Toast.LENGTH_SHORT).show();
        });
        copy.setImageTintList(ColorStateList.valueOf(ui.theme.secondary()));
        copy.setPaddingRelative(0, 0, ui.dp(20), 0);
        addView(copy);
        notice = ui.body("", ui.theme.danger);
        notice.setPadding(ui.dp(14), ui.dp(10), ui.dp(14), ui.dp(10));
        notice.setBackground(ui.shape(ui.theme.dangerSoft, 0, 12));
        addView(notice);
        update(answer, problem, true);
    }

    /** The placeholder and the answer are the same row. History doesn't allocate a timer. */
    static ChatReply pending(Ui ui, String initial) {
        ChatReply reply = new ChatReply(ui, "", "");
        reply.progress = new ReplyProgress(initial, SystemClock.elapsedRealtime());
        reply.spinner = ui.spinner(15);
        reply.author.addView(reply.spinner);
        reply.clock = ui.text("", 12.5f, ui.theme.secondary(), false);
        reply.clock.setPaddingRelative(ui.dp(7), 0, 0, 0);
        reply.author.addView(reply.clock, new LayoutParams(0, -2, 1));
        reply.phase = ui.text("", 15, ui.theme.ink(), false);
        // Announce a new phase, not every second of elapsed time.
        reply.phase.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        reply.addView(reply.phase);
        reply.setVisibility(VISIBLE);
        reply.renderProgress();
        return reply;
    }

    void received(JSONObject stream, String waiting) {
        progress.received(stream, waiting, SystemClock.elapsedRealtime(), System.currentTimeMillis());
        renderProgress();
    }

    void disconnected(String message) {
        progress.disconnected(message);
        renderProgress();
    }

    private void renderProgress() {
        long now = SystemClock.elapsedRealtime();
        spinner.setVisibility(progress.spinning(now) ? VISIBLE : GONE);
        String stamp = progress.clock(now);
        if (!stamp.contentEquals(clock.getText())) clock.setText(stamp);
        String label = progress.label(now, body.getVisibility() == VISIBLE || notice.getVisibility() == VISIBLE);
        if (!label.contentEquals(phase.getText())) phase.setText(label);
        phase.setTextColor(progress.delayed(now) ? theme.warn : theme.ink());
        phase.setVisibility(label.isEmpty() ? GONE : VISIBLE);
    }

    private void tick() {
        if (progress == null || !isAttachedToWindow() || getWindowVisibility() != VISIBLE) return;
        renderProgress();
        postDelayed(tick, 1000);
    }

    @Override protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(visibility);
        if (progress == null) return;
        removeCallbacks(tick);
        if (visibility == VISIBLE) tick();
    }

    @Override protected void onDetachedFromWindow() {
        removeCallbacks(tick);
        super.onDetachedFromWindow();
    }

    void update(String answer, String problem, boolean complete) {
        if (complete && progress != null) {
            removeCallbacks(tick);
            progress = null;
            spinner.setVisibility(GONE);
            clock.setVisibility(GONE);
            phase.setVisibility(GONE);
        }
        boolean hasAnswer = !answer.trim().isEmpty();
        boolean hasNotice = !problem.isEmpty() && !answer.contains(problem);
        if (!answer.equals(original)) {
            original = answer;
            ReplyText reply = new ReplyText(answer);
            SpannableString text = new SpannableString(reply.text);
            int flags = Spanned.SPAN_EXCLUSIVE_EXCLUSIVE;
            for (ReplyText.Range span : reply.styles) {
                if (span.style == ReplyText.Style.CODE) {
                    text.setSpan(new TypefaceSpan("monospace"), span.start, span.end, flags);
                    text.setSpan(new RelativeSizeSpan(.92f), span.start, span.end, flags);
                    text.setSpan(new BackgroundColorSpan(0x26888888), span.start, span.end, flags);
                } else {
                    text.setSpan(new StyleSpan(Typeface.BOLD), span.start, span.end, flags);
                    if (span.style == ReplyText.Style.HEADING) {
                        text.setSpan(new RelativeSizeSpan(1.14f), span.start, span.end, flags);
                    }
                }
            }
            body.setText(text);
        }
        if (!problem.contentEquals(notice.getText())) notice.setText(problem);
        body.setVisibility(hasAnswer ? VISIBLE : GONE);
        copy.setVisibility(hasAnswer && complete ? VISIBLE : GONE);
        notice.setVisibility(hasNotice ? VISIBLE : GONE);
        setVisibility(hasAnswer || hasNotice || progress != null ? VISIBLE : GONE);
    }
}
