package dev.luban.app;

import android.util.TypedValue;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** One stable row for both history and job updates. The name and task notices
 * aren't part of the selectable answer, or shown while waiting for text. */
final class ChatReply extends LinearLayout {
    private final LinearLayout author;
    private final TextView body;
    private final TextView notice;

    ChatReply(Ui ui, String answer, String problem) {
        super(ui.context);
        setOrientation(VERTICAL);
        setPadding(ui.dp(3), 0, ui.dp(3), ui.dp(20));
        author = ui.row();
        ImageView logo = new ImageView(getContext());
        logo.setImageResource(R.drawable.ic_luban_native);
        logo.setBackground(ui.shape(ui.theme.surface, 0, 6));
        logo.setClipToOutline(true);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        author.addView(logo, new LayoutParams(ui.dp(22), ui.dp(22)));
        TextView name = ui.text("鲁班", 14, ui.theme.text, true);
        name.setPaddingRelative(ui.dp(7), 0, 0, 0);
        author.addView(name);
        addView(author);

        body = ui.body("", ui.theme.text);
        body.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(16));
        body.setPadding(0, ui.dp(6), 0, 0);
        body.setLineSpacing(ui.dp(5), 1f);
        addView(body);
        notice = ui.body("", ui.theme.danger);
        notice.setPadding(ui.dp(14), ui.dp(10), ui.dp(14), ui.dp(10));
        notice.setBackground(ui.shape(ui.theme.dangerSoft, 0, 12));
        LayoutParams params = new LayoutParams(-1, -2);
        params.topMargin = ui.dp(8);
        addView(notice, params);
        update(answer, problem);
    }

    void update(String answer, String problem) {
        boolean hasAnswer = !answer.trim().isEmpty();
        boolean hasNotice = !problem.isEmpty() && !answer.contains(problem);
        if (!answer.contentEquals(body.getText())) body.setText(answer);
        if (!problem.contentEquals(notice.getText())) notice.setText(problem);
        author.setVisibility(hasAnswer ? VISIBLE : GONE);
        body.setVisibility(author.getVisibility());
        notice.setVisibility(hasNotice ? VISIBLE : GONE);
        setVisibility(hasAnswer || hasNotice ? VISIBLE : GONE);
    }
}
