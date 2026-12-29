package dev.luban.app;

import android.app.Dialog;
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
        super(ui.context, ui.theme.dark ? android.R.style.Theme_Material_Dialog_NoActionBar
                : android.R.style.Theme_Material_Light_Dialog_NoActionBar);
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
        panel.setBackgroundColor(theme.canvas());
        panel.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(6));
        LinearLayout top = ui.row();
        TextView title = action(workspace, "workspace", navigate);
        title.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        title.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        title.setSingleLine(true);
        title.setContentDescription("切换工作区，" + workspace);
        title.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_chevron, 0);
        title.setCompoundDrawableTintList(android.content.res.ColorStateList.valueOf(theme.secondary()));
        top.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        top.addView(ui.icon(R.drawable.ic_new_chat, "新对话", v -> { dismiss(); navigate.accept("new"); }));
        panel.addView(top);
        panel.addView(ui.gap(8));
        search = new EditText(getContext());
        search.setSingleLine(true);
        search.setHint("搜索对话标题");
        search.setTextColor(theme.ink());
        search.setHintTextColor(theme.secondary());
        search.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(15));
        search.setBackground(ui.shape(theme.bubble(), 0, 24));
        search.setPadding(ui.dp(16), ui.dp(10), ui.dp(16), ui.dp(10));
        search.setMinHeight(ui.dp(46));
        panel.addView(search);
        heading = ui.text("最近对话", 13, theme.secondary(), true);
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
                row.setMinimumHeight(ui.dp(50));
                row.setPadding(ui.dp(11), ui.dp(8), ui.dp(11), ui.dp(8));
                if (current) row.setBackground(ui.shape(theme.accentSoft, theme.accentLine, 14));
                TextView name = ui.text(titleOf(item), 15, theme.ink(), current);
                name.setSingleLine(true);
                name.setEllipsize(TextUtils.TruncateAt.END);
                row.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
                TextView time = ui.text(running ? "进行中" : when.apply(item), 13,
                        running ? theme.accentText() : theme.secondary(), running);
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
        empty = ui.text("正在读取对话…", 14, theme.secondary(), false);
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
        TextView button = ui.text(label, 15, ui.theme.ink(), true);
        button.setMinHeight(ui.dp(50));
        button.setGravity(Gravity.CENTER);
        button.setPadding(ui.dp(8), 0, ui.dp(8), 0);
        button.setBackground(ui.ripple(ui.shape(0, 0, 12)));
        button.setOnClickListener(v -> { dismiss(); navigate.accept(target); });
        return button;
    }

    void pending(int count) {
        tasks.setText(count > 0 ? "任务 " + count : "任务");
        tasks.setTextColor(count > 0 ? ui.theme.warn : ui.theme.ink());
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
