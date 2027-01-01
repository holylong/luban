package dev.luban.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.core.widget.TextViewCompat;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.button.MaterialButtonToggleGroup;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.progressindicator.CircularProgressIndicator;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import java.util.function.Consumer;
import java.util.function.IntConsumer;

/** Shared Material components for the console, drawer and dialogs. */
final class Ui {
    final Context context;
    final Theme theme;
    final float scale;

    Ui(Context base, SharedPreferences prefs) {
        context = Theme.themedContext(base, prefs);
        theme = new Theme(context);
        scale = Theme.scaleOf(prefs);
    }

    int dp(float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    int sp(float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, value * scale,
                context.getResources().getDisplayMetrics()));
    }

    Drawable shape(int fill, int stroke, float radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radiusDp));
        if (stroke != 0) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    Drawable ripple(Drawable content) {
        return new RippleDrawable(ColorStateList.valueOf(theme.dark ? 0x26FFFFFF : 0x1F000000), content, null);
    }

    TextView text(String value, float size, int color, boolean strong) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_PX, sp(size));
        view.setTextColor(color);
        view.setTypeface(strong ? Typeface.create("sans-serif-medium", Typeface.NORMAL) : Typeface.SANS_SERIF);
        view.setLineSpacing(dp(3), 1f);
        return view;
    }

    TextView label(String value) {
        TextView view = text(value, 14, theme.muted, true);
        view.setPaddingRelative(0, dp(8), 0, dp(6));
        return view;
    }

    TextView section(String value, int icon) {
        TextView view = text(value, 17, theme.text, true);
        view.setGravity(Gravity.CENTER_VERTICAL);
        view.setCompoundDrawablesRelativeWithIntrinsicBounds(icon, 0, 0, 0);
        TextViewCompat.setCompoundDrawableTintList(view, ColorStateList.valueOf(theme.accent));
        view.setCompoundDrawablePadding(dp(10));
        view.setPaddingRelative(0, 0, 0, dp(12));
        androidx.core.view.ViewCompat.setAccessibilityHeading(view, true);
        return view;
    }

    TextView note(String value) { return text(value, 14, theme.muted, false); }

    TextView body(String value, int color) {
        TextView view = text(value, 15, color, false);
        view.setTextIsSelectable(true);
        return view;
    }

    ImageView tile(int resource, int size, int foreground, int background) {
        ImageView icon = new ImageView(context);
        icon.setImageResource(resource);
        icon.setImageTintList(ColorStateList.valueOf(foreground));
        icon.setBackground(shape(background, 0, size / 2f));
        icon.setScaleType(ImageView.ScaleType.CENTER);
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        icon.setLayoutParams(new LinearLayout.LayoutParams(dp(size), dp(size)));
        return icon;
    }

    View assistantAvatar() {
        ImageView icon = new ImageView(context);
        icon.setImageResource(R.drawable.ic_luban_native);
        icon.setBackground(shape(theme.accentSoft, 0, 18));
        icon.setClipToOutline(true);
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        icon.setLayoutParams(new LinearLayout.LayoutParams(dp(36), dp(36)));
        return icon;
    }

    TextView myAvatar(String account) {
        int first = account == null || account.isEmpty() ? 0 : account.codePointAt(0);
        String initial = Character.isLetterOrDigit(first)
                ? new String(Character.toChars(Character.toUpperCase(first))) : "我";
        TextView icon = text(initial, 16, theme.onAccent, true);
        icon.setGravity(Gravity.CENTER);
        icon.setIncludeFontPadding(false);
        icon.setBackground(shape(theme.accent, 0, 18));
        icon.setContentDescription("我");
        icon.setLayoutParams(new LinearLayout.LayoutParams(dp(36), dp(36)));
        return icon;
    }

    LinearLayout column() {
        LinearLayout view = new LinearLayout(context);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    LinearLayout row() {
        LinearLayout view = new LinearLayout(context);
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    View spinner(int size) {
        CircularProgressIndicator spinner = new CircularProgressIndicator(context);
        spinner.setTrackThickness(dp(2));
        spinner.setIndicatorSize(dp(size));
        spinner.setIndicatorInset(0);
        spinner.setIndeterminate(true);
        spinner.setLayoutParams(new LinearLayout.LayoutParams(dp(size), dp(size)));
        spinner.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return spinner;
    }

    LinearLayout loading(String label) {
        LinearLayout box = row();
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(12), dp(24), dp(12), dp(24));
        box.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        box.addView(spinner(20));
        TextView text = note(label);
        text.setPaddingRelative(dp(12), 0, 0, 0);
        box.addView(text);
        return box;
    }

    LinearLayout card() {
        LinearLayout view = column();
        int pad = dp(16);
        view.setPadding(pad, pad, pad, pad);
        view.setBackground(shape(theme.surface, 0, 20));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(12);
        view.setLayoutParams(params);
        return view;
    }

    LinearLayout actionCard(boolean current) {
        LinearLayout card = card();
        card.setBackground(ripple(shape(theme.surface, current ? theme.accent : 0, 20)));
        card.setSelected(current);
        return card;
    }

    TextView pill(String value, int foreground, int background) {
        TextView view = text(value, 12, foreground, true);
        view.setGravity(Gravity.CENTER);
        view.setSingleLine(true);
        view.setEllipsize(TextUtils.TruncateAt.END);
        view.setPadding(dp(10), dp(4), dp(10), dp(4));
        view.setBackground(shape(background, 0, 24));
        return view;
    }

    private MaterialButton button(String value, int style, View.OnClickListener click) {
        MaterialButton button = new MaterialButton(context, null, style);
        button.setText(value);
        button.setTextSize(TypedValue.COMPLEX_UNIT_PX, sp(14));
        button.setAllCaps(false);
        button.setMinHeight(dp(48));
        button.setMinWidth(dp(48));
        button.setPaddingRelative(dp(12), dp(8), dp(12), dp(8));
        button.setIconGravity(MaterialButton.ICON_GRAVITY_TEXT_START);
        button.setIconSize(dp(18));
        button.setIconPadding(dp(6));
        if (click != null) button.setOnClickListener(click);
        return button;
    }

    MaterialButton button(String value, boolean primary, View.OnClickListener click) {
        MaterialButton button = button(value, com.google.android.material.R.attr.materialButtonStyle, click);
        if (!primary) {
            button.setBackgroundTintList(ColorStateList.valueOf(theme.accentSoft));
            button.setTextColor(theme.onAccentSoft);
            button.setIconTint(ColorStateList.valueOf(theme.onAccentSoft));
        }
        return button;
    }

    MaterialButton outlineButton(String value, View.OnClickListener click) {
        return button(value, com.google.android.material.R.attr.materialButtonOutlinedStyle, click);
    }

    MaterialButton textButton(String value, View.OnClickListener click) {
        return button(value, androidx.appcompat.R.attr.borderlessButtonStyle, click);
    }

    MaterialButtonToggleGroup segments(String[] labels, int current, IntConsumer select) {
        MaterialButtonToggleGroup group = new MaterialButtonToggleGroup(context);
        group.setSingleSelection(true);
        group.setSelectionRequired(true);
        for (int i = 0; i < labels.length; i++) {
            MaterialButton item = outlineButton(labels[i], null);
            item.setId(View.generateViewId());
            item.setPaddingRelative(dp(6), dp(8), dp(6), dp(8));
            group.addView(item, new LinearLayout.LayoutParams(0, -2, 1f));
            if (i == current) group.check(item.getId());
        }
        group.addOnButtonCheckedListener((parent, id, checked) -> {
            int index = parent.indexOfChild(parent.findViewById(id));
            if (checked && index >= 0 && index != current) select.accept(index);
        });
        return group;
    }

    LinearLayout palettePicker(Theme.Palette current, Consumer<Theme.Palette> select) {
        LinearLayout grid = column();
        Theme.Palette[] palettes = Theme.Palette.values();
        for (int i = 0; i < palettes.length; i += 3) {
            if (i > 0) grid.addView(gap(8));
            LinearLayout row = row();
            row.setWeightSum(3);
            for (int j = i; j < Math.min(i + 3, palettes.length); j++) {
                Theme.Palette palette = palettes[j];
                // The actual style in the current night mode is the preview, not a second color table.
                Context sample = new ContextThemeWrapper(context, palette.style);
                int ink = Theme.color(sample, com.google.android.material.R.attr.colorOnPrimaryContainer);
                TextView tile = text(palette.title, 13, ink, palette == current);
                tile.setGravity(Gravity.CENTER);
                tile.setBackground(ripple(sample.getDrawable(R.drawable.palette_swatch)));
                tile.setClipToOutline(true);
                tile.setPaddingRelative(dp(3), dp(38), dp(3), dp(6));
                tile.setSelected(palette == current);
                if (tile.isSelected()) tile.setForeground(sample.getDrawable(R.drawable.palette_selected));
                tile.setOnClickListener(v -> {
                    if (palette != current) select.accept(palette);
                });
                LinearLayout.LayoutParams cell = new LinearLayout.LayoutParams(0, -2, 1f);
                if (j > i) cell.setMarginStart(dp(8));
                row.addView(tile, cell);
            }
            grid.addView(row);
        }
        return grid;
    }

    ImageButton icon(int resource, String label, View.OnClickListener click) {
        ImageButton button = new ImageButton(context);
        button.setImageResource(resource);
        button.setImageTintList(ColorStateList.valueOf(theme.text));
        button.setContentDescription(label);
        button.setTooltipText(label);
        button.setBackground(ripple(shape(0, 0, 24)));
        button.setPadding(0, 0, 0, 0);
        button.setOnClickListener(click);
        button.setLayoutParams(new LinearLayout.LayoutParams(dp(48), dp(48)));
        return button;
    }

    MaterialAlertDialogBuilder dialog() { return new MaterialAlertDialogBuilder(context); }

    TextInputLayout field(LinearLayout host, String label, int icon, int inputType, String value) {
        TextInputLayout field = new TextInputLayout(context);
        field.setHint(label);
        if (icon != 0) field.setStartIconDrawable(icon);
        TextInputEditText input = new TextInputEditText(field.getContext());
        input.setTextSize(TypedValue.COMPLEX_UNIT_PX, sp(16));
        input.setSingleLine((inputType & android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE) == 0);
        input.setInputType(inputType);
        input.setText(value);
        field.addView(input, new LinearLayout.LayoutParams(-1, -2));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(14);
        host.addView(field, params);
        return field;
    }

    LinearLayout dialogField(EditText input) {
        LinearLayout box = column();
        box.setPadding(dp(24), dp(8), dp(24), 0);
        input.setTextSize(TypedValue.COMPLEX_UNIT_PX, sp(16));
        input.setMinHeight(dp(52));
        box.addView(input);
        return box;
    }

    View divider() {
        View view = new View(context);
        view.setBackgroundColor(theme.line);
        view.setLayoutParams(new LinearLayout.LayoutParams(-1, dp(1)));
        return view;
    }

    View gap(int heightDp) {
        View view = new View(context);
        view.setLayoutParams(new LinearLayout.LayoutParams(1, dp(heightDp)));
        return view;
    }

    static void clear(ViewGroup group) { group.removeAllViews(); }

    static String ellipsize(String value, int max) {
        if (value == null) return "";
        String text = value.replace('\n', ' ').trim();
        return text.length() <= max ? text : text.substring(0, Math.max(0, max - 1)) + "…";
    }

    static String join(String separator, String... parts) {
        StringBuilder builder = new StringBuilder();
        for (String part : parts) {
            if (TextUtils.isEmpty(part)) continue;
            if (builder.length() > 0) builder.append(separator);
            builder.append(part);
        }
        return builder.toString();
    }
}
