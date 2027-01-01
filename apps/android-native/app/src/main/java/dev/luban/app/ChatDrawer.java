package dev.luban.app;

import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.drawable.ColorDrawable;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.BaseAdapter;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import androidx.core.widget.TextViewCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.Consumer;
import java.util.function.Function;

/** A workspace's history is an overlay, never a new page or a second job observer. */
final class ChatDrawer extends Dialog {
    private final Ui ui;
    private final EditText search;
    private final TextView heading, empty, tasks;
    private final BaseAdapter adapter;
    private final List<JSONObject> matches = new ArrayList<>();
    private JSONArray sessions = new JSONArray();

    ChatDrawer(Ui ui, String workspace, String active, Function<JSONObject, String> when,
               Consumer<JSONObject> open, Consumer<String> navigate) {
        super(ui.context, com.google.android.material.R.style.Theme_Material3_DayNight_Dialog);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        this.ui = ui;
        Theme theme = ui.theme;
        Window window = getWindow();
        window.setGravity(Gravity.START);
        window.setBackgroundDrawable(new ColorDrawable(0));
        window.setDimAmount(.42f);
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
                | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        setCanceledOnTouchOutside(true);
        LinearLayout panel = ui.column();
        android.graphics.drawable.GradientDrawable shape = new android.graphics.drawable.GradientDrawable();
        shape.setColor(theme.surface);
        float r = ui.dp(24);
        shape.setCornerRadii(ui.context.getResources().getConfiguration().getLayoutDirection() == View.LAYOUT_DIRECTION_RTL
                ? new float[]{r, r, 0, 0, 0, 0, r, r} : new float[]{0, 0, r, r, r, r, 0, 0});
        panel.setBackground(shape);
        panel.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(8));
        LinearLayout top = ui.row();
        TextView title = action(workspace, "workspace", navigate);
        title.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        title.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        title.setSingleLine(true);
        title.setContentDescription("切换工作区，" + workspace);
        title.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_chevron, 0);
        TextViewCompat.setCompoundDrawableTintList(title, ColorStateList.valueOf(theme.muted));
        top.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        top.addView(ui.icon(R.drawable.ic_new_chat, "新对话", v -> { dismiss(); navigate.accept("new"); }));
        panel.addView(top);
        panel.addView(ui.gap(8));
        search = new EditText(ui.context);
        search.setSingleLine(true);
        search.setHint("搜索对话标题");
        search.setTextColor(theme.text);
        search.setHintTextColor(theme.muted);
        search.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(15));
        search.setBackground(ui.shape(theme.surfaceAlt, 0, 28));
        search.setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.ic_search, 0, 0, 0);
        TextViewCompat.setCompoundDrawableTintList(search, ColorStateList.valueOf(theme.muted));
        search.setCompoundDrawablePadding(ui.dp(12));
        search.setPadding(ui.dp(16), ui.dp(10), ui.dp(16), ui.dp(10));
        search.setMinHeight(ui.dp(52));
        panel.addView(search);
        heading = ui.text("最近对话", 13, theme.muted, true);
        heading.setPadding(ui.dp(10), ui.dp(20), ui.dp(10), ui.dp(6));
        panel.addView(heading);
        ListView rows = new ListView(getContext());
        rows.setDivider(null);
        rows.setVerticalScrollBarEnabled(false);
        adapter = new BaseAdapter() {
            public int getCount() { return matches.size(); }
            public JSONObject getItem(int i) { return matches.get(i); }
            public long getItemId(int i) { return i; }
            public View getView(int i, View recycled, ViewGroup parent) {
                JSONObject item = getItem(i);
                boolean current = !active.isEmpty() && active.equals(item.optString("id"));
                boolean running = item.optBoolean("running");
                LinearLayout row = ui.row();
                row.setMinimumHeight(ui.dp(56));
                row.setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(8));
                if (current) row.setBackground(ui.shape(theme.accentSoft, 0, 28));
                row.setActivated(current);
                TextView name = ui.text(titleOf(item), 15, current ? theme.onAccentSoft : theme.text, current);
                name.setSingleLine(true);
                name.setEllipsize(TextUtils.TruncateAt.END);
                row.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
                TextView time = ui.text(running ? "进行中" : when.apply(item), 13,
                        current ? theme.onAccentSoft : running ? theme.accent : theme.muted, running);
                time.setPaddingRelative(ui.dp(8), 0, 0, 0);
                row.addView(time);
                return row;
            }
        };
        rows.setAdapter(adapter);
        rows.setOnItemClickListener((parent, view, index, id) -> {
            JSONObject item = matches.get(index);
            dismiss();
            open.accept(item);
        });
        empty = ui.text("正在读取对话…", 14, theme.muted, false);
        empty.setGravity(Gravity.CENTER);
        rows.setEmptyView(empty);
        panel.addView(rows, new LinearLayout.LayoutParams(-1, 0, 1));
        panel.addView(empty, new LinearLayout.LayoutParams(-1, 0, 1));
        search.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            public void onTextChanged(CharSequence s, int start, int before, int count) { filter(); }
            public void afterTextChanged(Editable value) {}
        });
        panel.addView(ui.divider());
        LinearLayout footer = ui.row();
        tasks = action("任务", "jobs", navigate);
        footer.addView(action("设备", "devices", navigate), new LinearLayout.LayoutParams(0, -2, 1));
        footer.addView(tasks, new LinearLayout.LayoutParams(0, -2, 1));
        footer.addView(action("设置", "settings", navigate), new LinearLayout.LayoutParams(0, -2, 1));
        panel.addView(footer);
        setContentView(panel);
        int width = ui.context.getResources().getConfiguration().screenWidthDp;
        window.setLayout(ui.dp(Math.min(360, width * .86f)), -1);
    }

    private TextView action(String label, String target, Consumer<String> navigate) {
        boolean workspace = target.equals("workspace");
        TextView button = ui.text(label, workspace ? 17 : 13, ui.theme.text, true);
        if (!workspace) {
            int icon = target.equals("jobs") ? R.drawable.ic_tasks
                    : target.equals("devices") ? R.drawable.ic_computer : R.drawable.ic_settings;
            button.setCompoundDrawablesRelativeWithIntrinsicBounds(0, icon, 0, 0);
            button.setCompoundDrawablePadding(ui.dp(4));
            TextViewCompat.setCompoundDrawableTintList(button, ColorStateList.valueOf(ui.theme.muted));
        }
        button.setMinHeight(ui.dp(workspace ? 52 : 64));
        button.setGravity(Gravity.CENTER);
        button.setPadding(ui.dp(8), 0, ui.dp(8), 0);
        button.setBackground(ui.ripple(ui.shape(0, 0, 12)));
        button.setOnClickListener(v -> { dismiss(); navigate.accept(target); });
        return button;
    }

    void pending(int count) {
        tasks.setText(count > 0 ? "任务 " + count : "任务");
        tasks.setTextColor(count > 0 ? ui.theme.warn : ui.theme.text);
    }

    void display(JSONArray items, String status) {
        heading.setText(Ui.join(" · ", "最近对话", status));
        if (items == null && sessions.length() > 0) return;
        if (items != null) sessions = items;
        filter();
    }

    private static String titleOf(JSONObject item) {
        String title = item.optString("title").trim();
        return title.isEmpty() ? item.optString("id") : title;
    }

    private void filter() {
        String query = search.getText().toString().trim().toLowerCase(Locale.ROOT);
        matches.clear();
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject item = sessions.optJSONObject(i);
            if (item != null && titleOf(item).toLowerCase(Locale.ROOT).contains(query)) matches.add(item);
        }
        empty.setText(query.isEmpty() ? "还没有对话" : "没有匹配的对话");
        adapter.notifyDataSetChanged();
    }
}
