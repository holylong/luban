package dev.luban.app;

import android.app.Activity;
import androidx.appcompat.app.AlertDialog;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.widget.TextViewCompat;

import com.google.android.material.badge.BadgeDrawable;
import com.google.android.material.bottomnavigation.BottomNavigationView;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.navigation.NavigationBarView;
import com.google.android.material.textfield.TextInputLayout;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.text.TextUtils;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.Editable;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageView;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/**
 * Native phone console for luban.
 *
 * The WebView shell (`dev.luban.remote`) keeps rendering the relay's `/m` page;
 * this app talks to the same relay REST API directly so the chrome, lists and
 * transcript are real Android views instead of a web page in a box.
 */
public final class MainActivity extends Activity {
    private static final String PREF_SERVER = "server_url";
    private static final String PREF_COOKIE = "account_cookie";
    private static final String PREF_EMAIL = "account_email";
    private static final String PREF_OWNER = "account_id";
    private static final String PREF_STORE = "account_store";
    private static final String PREF_MACHINE = "active_machine";
    /** Last `/relay/nodes` snapshot, so a phone with no network still shows
     *  the workspaces it was working in a minute ago. */
    private static final String PREF_NODES_CACHE = "cache_nodes";
    private static final String PREF_NODES_CACHE_AT = "cache_nodes_at";
    private static final String DEFAULT_SERVER = "https://thickness-oxygen-life-resistant.trycloudflare.com";
    private static final String[] MODES = {"personal", "edits", "agent", "read"};
    private static final String[] MODE_LABELS = {"跟随电脑（未共享时修改前确认）", "自动编辑", "修改前确认", "只读"};

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newFixedThreadPool(2);
    // A slow history page must not block either live workspace status or navigation.
    private final ExecutorService historyIo = Executors.newSingleThreadExecutor();
    // Mutations outlive pages and Activity destruction. Never automatically retry a POST.
    private static final ExecutorService mutations = Executors.newSingleThreadExecutor();
    // A rotation may outlive a POST. A different login must not inherit its lock.
    private static final Set<SharedPreferences> submissions = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private boolean submitting() { return prefs != null && submissions.contains(prefs); }
    private boolean background;
    private LinearLayout liveBaseline, liveInputs;
    private ImageButton steerSend, cancelButton;
    private TextView steerHint;
    private boolean canStop;
    private String steerWait;
    private boolean historyRequested;
    private LinearLayout interactions;
    private String interactionSignature = "";
    private TextView resumeButton, headerSubtitle;
    private JobPlayback playback;
    private final Map<String, JobPlayback> playbacks = new LinkedHashMap<>();
    private final Map<String, Integer> positions = new LinkedHashMap<>();
    private String readingKey;
    private static final int TAIL = -1;

    private SharedPreferences settings;
    // Assigned once per Activity, after verifying both the server and account.
    private SharedPreferences prefs;
    private Theme theme;
    private Ui ui;
    private Api api;

    private LinearLayout column;
    private LinearLayout topBar;
    private LinearLayout liveDock;
    private boolean watchingTerminal;
    private TextView chatTitle, chatContext, chatBadge;
    private ImageButton operationButton;
    private ChatDrawer chatDrawer;
    private View starters;
    private OperationLog operations = new OperationLog();
    private AlertDialog operationDialog;
    private android.widget.BaseAdapter operationAdapter;
    private ScrollView scroll;
    private LinearLayout list;
    private LinearLayout composerBar;
    private BottomNavigationView navBar;

    private String screen = "login";
    /** Relay registration that owns the current workspace. */
    private String nodeId = "";
    /** Physical computer the user picked: several registrations share it. */
    private String machineId = "";
    private String nodeName = "";
    private String project = "";
    private String sessionId = "";
    private String jobId = "";
    private String email = "";
    private String mode = "personal";
    private List<RelayNode> nodes = new ArrayList<>();
    private List<Machine> machines = new ArrayList<>();
    /** True while the screen is showing the cached snapshot, not a live relay answer. */
    private boolean cached;
    private long cacheAt;
    /** A /relay/nodes read succeeded (live or from the offline cache) in this session. */
    private boolean devicesLoaded;
    private JSONObject nodeInfo;
    /** Per-workspace session lists of the machine currently open. */
    private final Map<String, JSONArray> workspaceSessions = new LinkedHashMap<>();
    private Map<String, Long> workspaceTimes = new LinkedHashMap<>();
    /** Which registration answered for a job, so opening it polls the right node. */
    private final Map<String, String> jobOwner = new java.util.concurrent.ConcurrentHashMap<>();
    private final Map<String, String> workspaceErrors = new LinkedHashMap<>();
    private record WorkspaceCard(View root, TextView count, TextView badge, TextView recent) {}
    private final Map<String, WorkspaceCard> workspaceCards = new LinkedHashMap<>();
    private LinearLayout workspaceList;
    private WorkspaceRuns workspaceRuns = new WorkspaceRuns();
    private volatile AlertDialog projectPicker;
    private Runnable refreshWorkspaceDialog;
    private String dialogProject;
    private volatile int pollToken;
    /** Pending approvals + questions on this machine, shown on the 任务 tab. */
    private int pendingInteractions;
    /** Last rendered job list, so a poll only redraws when something changed. */
    private String jobsSignatureValue = "";
    private final Map<String, JSONArray> sessionLists = new LinkedHashMap<>();
    private final Map<String, JSONObject> transcripts = new LinkedHashMap<>();
    private final Map<String, JSONArray> jobLists = new LinkedHashMap<>();
    private final Map<String, Prompts> jobPrompts = new LinkedHashMap<>();

    private String cacheKey(String... parts) { return String.join("\u0000", parts); }

    private <T> void cache(Map<String, T> entries, String key, T value) {
        entries.remove(key);
        entries.put(key, value);
        if (entries.size() > 24) entries.remove(entries.keySet().iterator().next());
    }
    private boolean liveRunning;
    private volatile int pageGeneration;
    private final ThreadLocal<Integer> requestPage = new ThreadLocal<>();

    private void beginPage(String target) {
        // Navigation callbacks may already have changed nodeId/project/sessionId.
        // Capture the identity of what is actually on screen, never the destination.
        if (readingKey != null) cache(positions, readingKey, readingPosition());
        readingKey = null;
        pageGeneration++;
        pollToken++;
        screen = target;
        if (chatDrawer != null) chatDrawer.dismiss();
        if (operationDialog != null) operationDialog.dismiss();
        if (projectPicker != null) projectPicker.dismiss();
        chatContext = chatBadge = null;
        starters = null;
        watchingTerminal = false;
        liveRunning = false;
        playback = null;
        list.setGravity(Gravity.TOP);
        int width = getResources().getConfiguration().screenWidthDp;
        int maxWidth = screen.equals("login") ? 440 : 680;
        int inset = ui.dp(Math.max(isChat() ? 20 : 16, (width - maxWidth) / 2));
        list.setPadding(inset, ui.dp(8), inset, ui.dp(20));
        composerBar.setPadding(0, 0, 0, 0);
        operations = new OperationLog();
        operationButton = null;
        Ui.clear(liveDock);
        liveDock.setVisibility(View.GONE);
        hideKeyboard();
        draft = null;
        Ui.clear(composerBar);
    }

    private void runIo(Runnable work) { runIo(io, work); }

    private void runIo(ExecutorService executor, Runnable work) {
        final int generation = pageGeneration;
        executor.execute(() -> {
            if (generation != pageGeneration) return;
            requestPage.set(generation);
            try { work.run(); } finally { requestPage.remove(); }
        });
    }

    private void postResult(Runnable result) {
        final Integer generation = requestPage.get();
        main.post(() -> {
            if (!isFinishing() && !isDestroyed()
                    && generation != null && generation == pageGeneration) result.run();
        });
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        settings = getPreferences(MODE_PRIVATE);
        email = settings.getString(PREF_EMAIL, "");
        String server = settings.getString(PREF_SERVER, "");
        api = server.isEmpty() ? new Api(DEFAULT_SERVER, "") : new Api(server, settings.getString(PREF_COOKIE, ""));
        buildShell();
        if (api.cookie().isEmpty() || api.base().isEmpty()) showLogin("");
        else authenticate(api, null, null);
    }

    @Override public void onDestroy() {
        if (chatDrawer != null) chatDrawer.dismiss();
        if (projectPicker != null) projectPicker.dismiss();
        if (operationDialog != null) operationDialog.dismiss();
        pollToken++;
        pageGeneration++;
        main.removeCallbacksAndMessages(null);
        io.shutdown();
        historyIo.shutdown();
        super.onDestroy();
    }

    @Override protected void onStop() {
        background = true;
        if (projectPicker != null) projectPicker.dismiss();
        pollToken++;
        super.onStop();
    }

    @Override protected void onResume() {
        super.onResume();
        boolean wasBackground = background;
        background = false;
        if (screen.equals("login") || !devicesLoaded) return;
        observeSubmission();
        if (!wasBackground) return;
        if (screen.equals("job") && !jobId.isEmpty()) {
            openJob(jobId); // Reload authoritative history and replay after a background gap.
        } else if (watchingTerminal) {
            openSession(sessionId, "会话", project);
        } else if (screen.equals("jobs")) {
            showJobs(); // The queue kept moving while the app was away.
        } else if (prefs.getBoolean("submission_pending", false) || !prefs.getString("submit_notice", "").isEmpty()) {
            restoreActive();
        } else if (screen.equals("machine")) {
            watchMachine(currentMachine());
        }
    }

    private void observeSubmission() {
        if (screen.equals("login") || !devicesLoaded || background || isDestroyed() || isFinishing()) return;
        if (submitting()) {
            main.postDelayed(this::observeSubmission, 1000);
            return;
        }
        String active = prefs.getString("active_job", "");
        if (!active.isEmpty() && !active.equals(jobId)) restoreActive();
    }

    private void saveActive() {
        prefs.edit().putString("active_node", nodeId).putString(PREF_MACHINE, machineId)
                .putString("active_name", nodeName)
                .putString("active_project", project).putString("active_session", sessionId)
                .putString("active_job", jobId).apply();
    }

    private void restoreActive() {
        nodeId = prefs.getString("active_node", nodeId);
        machineId = prefs.getString(PREF_MACHINE, machineId);
        // A receipt from a previous Activity may arrive after revocation.
        if (activeDeviceMissing()) {
            clearActiveDevice();
            showDevices();
            return;
        }
        nodeName = prefs.getString("active_name", nodeName);
        project = prefs.getString("active_project", project);
        sessionId = prefs.getString("active_session", sessionId);
        jobId = prefs.getString("active_job", "");
        if (!jobId.isEmpty()) openJob(jobId);
        else if (!sessionId.isEmpty()) openSession(sessionId, "会话", project);
        else if (!project.isEmpty() && !nodeId.isEmpty()) loadSessions();
        else if (!machineId.isEmpty()) openMachine(machineId);
        else if (!nodeId.isEmpty()) loadSessions();
        else showDevices();
    }

    @Override public void onBackPressed() {
        pollToken++;
        if (screen.equals("job")) { showJobs(); return; }
        if (screen.equals("transcript")) {
            sessionId = "";
            if (!machineId.isEmpty()) openMachine(machineId); else loadSessions();
            return;
        }
        if (screen.equals("sessions")) {
            sessionId = "";
            if (!machineId.isEmpty()) { openMachine(machineId); return; }
        }
        if (!screen.equals("devices") && !screen.equals("login")) {
            sessionId = "";
            navigate("devices");
            return;
        }
        super.onBackPressed();
    }

    /* ------------------------------------------------------------- scaffolding */

    private void buildShell() {
        ui = new Ui(this, settings);
        theme = ui.theme;
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        theme.applyToWindow(this);
        FrameLayout root = new FrameLayout(ui.context);
        root.setBackgroundColor(theme.bg);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            // BottomNavigationView otherwise adds the bottom system inset a second time.
            return WindowInsetsCompat.CONSUMED;
        });

        column = ui.column();
        column.setBackgroundColor(theme.bg);
        root.addView(column, new FrameLayout.LayoutParams(-1, -1));

        topBar = ui.column();
        column.addView(topBar, new LinearLayout.LayoutParams(-1, -2));

        FrameLayout bodyFrame = new FrameLayout(ui.context);
        LinearLayout.LayoutParams bodyParams = new LinearLayout.LayoutParams(-1, 0, 1f);
        column.addView(bodyFrame, bodyParams);
        scroll = new ScrollView(ui.context);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        list = ui.column();
        scroll.addView(list, new FrameLayout.LayoutParams(-1, -2));
        bodyFrame.addView(scroll, new FrameLayout.LayoutParams(-1, -1));

        ScrollView jobScroll = scroll;
        ImageButton latest = ui.icon(R.drawable.ic_send, "回到最新消息", v ->
                jobScroll.scrollTo(0, jobScroll.getChildAt(0).getBottom() - jobScroll.getHeight()));
        latest.setRotation(180);
        latest.setBackground(ui.ripple(ui.shape(theme.accentSoft, 0, 24)));
        latest.setImageTintList(ColorStateList.valueOf(theme.onAccentSoft));
        latest.setElevation(ui.dp(2));
        latest.setVisibility(View.GONE);
        FrameLayout.LayoutParams latestParams = new FrameLayout.LayoutParams(ui.dp(48), ui.dp(48),
                Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        latestParams.setMargins(ui.dp(16), 0, ui.dp(16), ui.dp(12));
        bodyFrame.addView(latest, latestParams);
        // Keyboard and multi-line input resize the viewport even without new messages.
        // Streamed output can change the scroll range without a scroll event.
        Runnable updateLatest = () -> {
            int visibility = (screen.equals("job") || screen.equals("transcript")) && jobScroll.canScrollVertically(1)
                    ? View.VISIBLE : View.GONE;
            if (latest.getVisibility() != visibility) latest.setVisibility(visibility);
        };
        jobScroll.setOnScrollChangeListener((v, x, y, oldX, oldY) -> updateLatest.run());
        jobScroll.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (isChat() && ob > ot && b - t < ob - ot && list.getHeight() - jobScroll.getScrollY() - (ob - ot) < ui.dp(40))
                followTail();
        });
        bodyFrame.getViewTreeObserver().addOnGlobalLayoutListener(updateLatest::run);

        liveDock = ui.row();
        liveDock.setVisibility(View.GONE);
        liveDock.setPadding(ui.dp(18), 0, ui.dp(12), 0);
        liveDock.setMinimumHeight(ui.dp(44));
        column.addView(liveDock, new LinearLayout.LayoutParams(-1, -2));
        composerBar = ui.column();
        column.addView(composerBar, new LinearLayout.LayoutParams(-1, -2));

        navBar = new BottomNavigationView(ui.context);
        navBar.setVisibility(View.GONE);
        navBar.setLabelVisibilityMode(NavigationBarView.LABEL_VISIBILITY_LABELED);
        navBar.setItemHorizontalTranslationEnabled(false);
        navBar.inflateMenu(R.menu.navigation);
        navBar.setOnItemSelectedListener(item -> {
            int id = item.getItemId();
            if (id == R.id.devices) navigate("devices");
            else if (id == R.id.sessions) navigate("sessions");
            else if (id == R.id.jobs) navigate("jobs");
            else if (id == R.id.settings) navigate("settings");
            // Only buildNav commits selection. A missing computer can redirect a tap.
            return false;
        });
        column.addView(navBar, new LinearLayout.LayoutParams(-1, -2));

        setContentView(root);
    }

    private void applyTheme() {
        int position = scroll.getScrollY();
        buildShell();
        switch (screen) {
            case "devices": showDevices(); break;
            case "machine": openMachine(machineId); break;
            case "sessions": loadSessions(); break;
            case "jobs": showJobs(); break;
            case "job": openJob(jobId); break;
            case "transcript": openSession(sessionId, "会话", project); break;
            case "settings": showSettings(position); break;
            default: showLogin("");
        }
    }

    private void header(String title, String subtitle, View right) {
        Ui.clear(topBar);
        boolean nested = screen.equals("machine");
        topBar.setVisibility(View.VISIBLE);
        topBar.setPaddingRelative(ui.dp(nested ? 4 : 20), ui.dp(16), ui.dp(12), ui.dp(12));
        headerSubtitle = null;
        topBar.setBackgroundColor(theme.bg);
        LinearLayout brandRow = ui.row();
        if (nested) brandRow.addView(ui.icon(R.drawable.ic_back, "返回设备", v -> showDevices()));
        LinearLayout titles = ui.column();
        TextView heading = ui.text(title, nested ? 22 : 28, theme.text, false);
        ViewCompat.setAccessibilityHeading(heading, true);
        heading.setSingleLine(true);
        heading.setEllipsize(TextUtils.TruncateAt.END);
        titles.addView(heading);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView sub = ui.note(subtitle);
            sub.setPadding(0, ui.dp(3), 0, 0);
            sub.setSingleLine(true);
            sub.setEllipsize(android.text.TextUtils.TruncateAt.END);
            titles.addView(sub);
            headerSubtitle = sub;
        }
        brandRow.addView(titles, new LinearLayout.LayoutParams(0, -2, 1f));
        if (right != null) brandRow.addView(right);
        topBar.addView(brandRow);
    }

    private int readingPosition() {
        return isChat() && nearBottom() ? TAIL : scroll.getScrollY();
    }

    private void setBody(LinearLayout content) {
        setBody(content, 0);
    }

    private void setBody(LinearLayout content, int position) {
        Ui.clear(list);
        list.addView(content, new LinearLayout.LayoutParams(-1, -2));
        // Restore after measurement but before first paint. A posted scroll can
        // otherwise show the top for one frame, or run against the previous height.
        int generation = pageGeneration;
        content.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
                v.removeOnLayoutChangeListener(this);
                if (generation == pageGeneration && v.getParent() == list)
                    scroll.scrollTo(0, position == TAIL ? list.getHeight() - scroll.getHeight() : position);
            }
        });
    }

    private void showReading(LinearLayout content, String key) {
        int position = key.equals(readingKey) ? readingPosition() : positions.getOrDefault(key, isChat() ? TAIL : 0);
        readingKey = key;
        setBody(content, position);
    }

    private void loading(String label) {
        setBody(ui.loading(label));
    }

    private void empty(String heading, String detail) {
        LinearLayout box = ui.column();
        box.setGravity(Gravity.CENTER);
        box.setPadding(ui.dp(12), ui.dp(48), ui.dp(12), ui.dp(32));
        box.addView(ui.tile(screen.equals("jobs") ? R.drawable.ic_tasks : R.drawable.ic_computer,
                64, theme.onSecondarySoft, theme.secondarySoft));
        box.addView(ui.gap(16));
        TextView title = ui.text(heading, 22, theme.text, true);
        title.setGravity(Gravity.CENTER);
        TextView note = ui.text(detail, 13.5f, theme.muted, false);
        note.setGravity(Gravity.CENTER);
        note.setPadding(0, ui.dp(8), 0, 0);
        box.addView(title);
        box.addView(note);
        setBody(box);
    }

    /** True when the transcript is parked at the newest line (or too short to
     *  scroll), so streaming can follow without yanking the reader upwards. */
    private boolean nearBottom() {
        View child = scroll.getChildAt(0);
        if (child == null) return true;
        int distance = child.getHeight() - (scroll.getScrollY() + scroll.getHeight());
        return distance < ui.dp(40);
    }

    private void followTail() {
        int generation = pageGeneration;
        scroll.post(() -> {
            if (generation == pageGeneration && !background && isChat())
                scroll.scrollTo(0, list.getBottom() - scroll.getHeight());
        });
    }

    private void toast(String message) {
        android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_SHORT).show();
    }

    private void navigate(String target) {
        if (!devicesLoaded && !target.equals("settings")) {
            // A retry from 会话 should continue the interrupted restore after sync.
            loadDevices(target.equals("sessions"));
            return;
        }
        if (target.equals("sessions")) {
            if (nodeId.isEmpty()) { toast("请先选择电脑"); showDevices(); }
            else if (screen.matches("transcript|job")) loadSessions();
            else if (!jobId.isEmpty()) openJob(jobId);
            else if (!sessionId.isEmpty()) openSession(sessionId, "会话", project);
            else loadSessions();
            return;
        }
        if (target.equals("devices")) showDevices();
        else if (target.equals("jobs")) showJobs();
        else if (target.equals("settings")) showSettings(0);
    }

    private boolean isChat() {
        return screen.equals("sessions") || screen.equals("transcript") || screen.equals("job");
    }

    private void buildNav() {
        if (isChat()) {
            navBar.setVisibility(View.GONE);
            updateChatBadge();
            return; // The same destinations are in the drawer, above the keyboard.
        }
        navBar.setVisibility(View.VISIBLE);
        int selected = screen.equals("jobs") ? R.id.jobs : screen.equals("settings") ? R.id.settings : R.id.devices;
        navBar.getMenu().findItem(selected).setChecked(true);
        if (pendingInteractions > 0) {
            BadgeDrawable badge = navBar.getOrCreateBadge(R.id.jobs);
            badge.setNumber(pendingInteractions);
        } else navBar.removeBadge(R.id.jobs);
    }

    /* ------------------------------------------------------------------- login */

    private void showLogin(String error) {
        beginPage("login");
        clearPageCaches();
        topBar.setVisibility(View.GONE);
        navBar.setVisibility(View.GONE);
        list.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout form = ui.column();
        form.setPadding(ui.dp(8), ui.dp(12), ui.dp(8), ui.dp(12));
        ImageView art = new ImageView(ui.context);
        art.setImageResource(R.drawable.illustration_connect);
        art.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        form.addView(art, new LinearLayout.LayoutParams(-1,
                ui.dp(getResources().getConfiguration().screenHeightDp < 700 ? 96 : 144)));
        TextView hero = ui.text(api.cookie().isEmpty() ? "登录鲁班" : "重新登录鲁班", 30, theme.text, true);
        ViewCompat.setAccessibilityHeading(hero, true);
        hero.setGravity(Gravity.CENTER);
        hero.setPadding(0, ui.dp(10), 0, 0);
        form.addView(hero);
        TextView sub = ui.text("手机上派活，电脑上执行", 16, theme.muted, false);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, ui.dp(6), 0, ui.dp(28));
        form.addView(sub);

        TextInputLayout addressField = ui.field(form, "中继地址", R.drawable.ic_relay,
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, api.base());
        addressField.setPlaceholderText("https://relay.example.com");
        EditText server = addressField.getEditText();
        EditText mail = ui.field(form, "邮箱", R.drawable.ic_email,
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, email).getEditText();
        TextInputLayout passwordField = ui.field(form, "密码", R.drawable.ic_lock,
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, "");
        passwordField.setEndIconMode(TextInputLayout.END_ICON_PASSWORD_TOGGLE);
        EditText password = passwordField.getEditText();

        if (!error.isEmpty()) {
            LinearLayout fail = ui.column();
            fail.setPadding(ui.dp(13), ui.dp(11), ui.dp(13), ui.dp(11));
            fail.setBackground(ui.shape(theme.dangerSoft, 0, 16));
            fail.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            fail.addView(ui.text(error, 14, theme.danger, false));
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
            params.bottomMargin = ui.dp(12);
            form.addView(fail, params);
        }

        MaterialButton submit = ui.button("登录", true, v -> {
            String address = Api.normalize(server.getText().toString());
            if (address.isEmpty()) {
                addressField.setError("请输入可信的 HTTPS 中继地址，不要附带令牌或其他参数");
                server.requestFocus();
                return;
            }
            addressField.setError(null);
            String user = mail.getText().toString().trim();
            String secret = password.getText().toString();
            if (user.isEmpty() || secret.isEmpty()) {
                EditText missing = user.isEmpty() ? mail : password;
                missing.requestFocus();
                missing.setError(user.isEmpty() ? "请填写邮箱" : "请填写密码");
                return;
            }
            authenticate(new Api(address, ""), user, secret);
        });
        submit.setMinHeight(ui.dp(56));
        submit.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(16));
        form.addView(submit, new LinearLayout.LayoutParams(-1, -2));
        TextView register = ui.note("还没有账号？请在可信中继的 /m/ 网页注册。");
        register.setGravity(Gravity.CENTER);
        register.setPadding(0, ui.dp(12), 0, ui.dp(24));
        form.addView(register);
        TextView hint = ui.text("请核对中继地址。中继可见账号和连接信息，配对后工作区内容端到端加密。", 13, theme.muted, false);
        hint.setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.ic_lock, 0, 0, 0);
        TextViewCompat.setCompoundDrawableTintList(hint, ColorStateList.valueOf(theme.muted));
        hint.setCompoundDrawablePadding(ui.dp(12));
        hint.setBackground(ui.shape(theme.surfaceAlt, 0, 16));
        hint.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(14));
        form.addView(hint);
        setBody(form);
    }

    private void authenticate(Api candidate, String user, String secret) {
        beginPage("login");
        loading("正在验证登录状态…");
        runIo(() -> {
            try {
                String expected = user == null ? settings.getString(PREF_OWNER, "")
                        : candidate.login(user, secret).getString("id");
                JSONObject account = candidate.me();
                String id = account.getString("id"), mail = account.getString("email");
                if (!expected.isEmpty() && !expected.equals(id)) throw new Api.Failure(401, "账号已变更");
                postResult(() -> enterAccount(candidate, id, mail));
            } catch (Exception error) {
                postResult(() -> {
                    if (user == null && error instanceof Api.Failure && ((Api.Failure) error).needsLogin()) {
                        forgetAccount();
                    }
                    api = new Api(candidate.base(), "");
                    showLogin(user == null ? messageOf(error) : error.getMessage() == null ? "登录失败" : error.getMessage());
                });
            }
        });
    }

    private SharedPreferences.Editor publicSettings() {
        // Discard unowned pre-upgrade drafts and selections, keeping only appearance and origin.
        return settings.edit().clear().putString(PREF_SERVER, api.base()).putBoolean(Theme.PREF_DARK, theme.dark)
                .putString(Theme.PREF_PALETTE, Theme.paletteOf(settings).id)
                .putString(Theme.PREF_SCALE, String.valueOf(Theme.scaleOf(settings)));
    }

    private void enterAccount(Api candidate, String id, String mail) {
        String store = settings.getString(PREF_STORE, "");
        if (store.isEmpty() || !candidate.base().equals(settings.getString(PREF_SERVER, ""))
                || !id.equals(settings.getString(PREF_OWNER, ""))) {
            forgetAccount();
            store = "console-" + java.util.UUID.randomUUID();
        }
        // Expiration belongs to the login, not the page that issued the request.
        // A late response must not log out a newer session.
        api = candidate.forAccount(id, () -> runOnUiThread(() -> {
            if (!isFinishing() && !isDestroyed() && !screen.equals("login")
                    && candidate.cookie().equals(settings.getString(PREF_COOKIE, ""))) {
                leaveAccount("登录已过期，请重新登录");
            }
        }));
        email = mail;
        publicSettings().putString(PREF_COOKIE, api.cookie()).putString(PREF_EMAIL, email)
                .putString(PREF_OWNER, id).putString(PREF_STORE, store).apply();
        prefs = getSharedPreferences(store, MODE_PRIVATE);
        api.crypto.useStore(new PairingStore(store, prefs));
        nodeId = prefs.getString("active_node", "");
        machineId = prefs.getString(PREF_MACHINE, "");
        loadDevices(true);
    }

    private void forgetAccount() {
        String store = settings.getString(PREF_STORE, "");
        publicSettings().apply();
        if (store.isEmpty()) return;
        // A late submission writes only to its retired store. Clean up after it finishes.
        getSharedPreferences(store, MODE_PRIVATE).edit().clear().apply();
        mutations.execute(() -> {
            new PairingStore(store, getSharedPreferences(store, MODE_PRIVATE)).destroy();
            getApplicationContext().deleteSharedPreferences(store);
        });
    }

    private void leaveAccount(String message) {
        beginPage("login");
        navBar.setVisibility(View.GONE);
        Ui.clear(list);
        forgetAccount();
        toast(message);
        recreate(); // Drop every in-memory snapshot and view before another login.
    }

    /* --------------------------------------------------------------- machines */

    /**
     * One card per physical computer.
     *
     * Since `luban daemon` every workspace can hold its own relay connection,
     * so a laptop shows up as several registrations with a shared machine id.
     * Grouping them here is what makes "打开电脑 → 挑工作区" possible instead of
     * scrolling a list of near-identical devices.
     */
    private void loadDevices(boolean restore) {
        beginPage("devices");
        if (!restore) buildNav();
        Ui.clear(composerBar);
        header("设备", "正在同步设备…", null);
        loading("正在同步电脑和工作区…");
        runIo(() -> {
            try {
                final List<RelayNode> fresh = RelayNode.parseAll(api.nodes());
                postResult(() -> {
                    nodes = fresh;
                    cached = false;
                    devicesLoaded = true;
                    machines = Machine.group(nodes);
                    saveNodesCache();
                    if (restore) {
                        restoreActive();
                        observeSubmission();
                    } else showDevices();
                });
            } catch (Exception error) {
                postResult(() -> showCachedDevices(error));
            }
        });
    }

    private void loadDevices() { loadDevices(false); }

    /** No network, but the last snapshot still says where work can continue. */
    private void showCachedDevices(Exception error) {
        // An unsupported relay, redirect or missing owner is not an offline response.
        boolean offline = error instanceof java.io.IOException
                && (!(error instanceof Api.Failure) || ((Api.Failure) error).status >= 500);
        List<RelayNode> snapshot = offline ? loadNodesCache() : Collections.emptyList();
        if (snapshot.isEmpty()) {
            devicesLoaded = false;
            nodes = Collections.emptyList();
            machines = Collections.emptyList();
            header("设备", "同步失败", ui.icon(R.drawable.ic_refresh, "重试同步", v -> loadDevices()));
            buildNav();
            empty("读取失败", messageOf(error));
            return;
        }
        nodes = snapshot;
        cached = true;
        devicesLoaded = true;
        machines = Machine.group(nodes);
        showDevices();
        toast("离线：显示上次同步的设备");
    }

    private boolean activeDeviceMissing() {
        return (!nodeId.isEmpty() && nodes.stream().noneMatch(item -> item.id.equals(nodeId) && !item.locked))
                || (!machineId.isEmpty() && Machine.find(machines, machineId) == null);
    }

    private void saveNodesCache() {
        // A successful empty list is authoritative: the last device may have been revoked.
        if (activeDeviceMissing()) clearActiveDevice();
        JSONArray array = new JSONArray();
        for (RelayNode node : nodes) array.put(node.toCache());
        cacheAt = System.currentTimeMillis() / 1000;
        prefs.edit().putString(PREF_NODES_CACHE, array.toString())
                .putLong(PREF_NODES_CACHE_AT, cacheAt).apply();
    }

    private void clearActiveDevice() {
        machineId = nodeId = nodeName = project = sessionId = jobId = "";
        pendingInteractions = 0;
        nodeInfo = null;
        clearPageCaches();
        saveActive();
    }

    private void clearPageCaches() {
        jobOwner.clear();
        sessionLists.clear(); transcripts.clear(); jobLists.clear(); jobPrompts.clear();
        playbacks.clear(); positions.clear();
        readingKey = null;
    }

    private List<RelayNode> loadNodesCache() {
        cacheAt = prefs.getLong(PREF_NODES_CACHE_AT, 0);
        try {
            return RelayNode.parseAll(new JSONArray(prefs.getString(PREF_NODES_CACHE, "[]")));
        } catch (JSONException ignored) {
            return new ArrayList<>();
        }
    }

    /** Re-read the relay list after a workspace was created or removed. */
    private void refreshMachines(Runnable then) {
        runIo(() -> {
            try {
                final List<RelayNode> fresh = RelayNode.parseAll(api.nodes());
                postResult(() -> {
                    nodes = fresh;
                    cached = false;
                    devicesLoaded = true;
                    machines = Machine.group(nodes);
                    saveNodesCache();
                    then.run();
                });
            } catch (Exception error) {
                postResult(() -> { toast(messageOf(error)); then.run(); });
            }
        });
    }

    private void showDevices() {
        // Cold start (fresh install, restored page, back navigation) has nothing to
        // paint yet. Fetching here beats showing "0 台在线 / 共 0 台电脑", which reads
        // as "my computers are gone" and needs a manual refresh to recover.
        if (!devicesLoaded) {
            loadDevices();
            return;
        }
        beginPage("devices");
        Ui.clear(composerBar);
        buildNav();
        int online = 0;
        for (Machine machine : machines) if (machine.online) online++;
        String subtitle = online + " 台在线 / 共 " + machines.size() + " 台电脑";
        if (cached && cacheAt > 0) subtitle = subtitle + " · 离线缓存 " + relative(cacheAt);
        header("设备", subtitle, ui.icon(R.drawable.ic_refresh, "刷新设备", v -> loadDevices()));

        if (machines.isEmpty()) {
            empty("还没有电脑", "在电脑上运行 luban login relay <中继地址>，确认授权并登录同一账号。重启 luban 后在电脑终端运行 luban pair，在这里配对。");
            return;
        }
        LinearLayout content = ui.column();
        for (Machine machine : machines) content.addView(machineCard(machine));
        setBody(content);
    }

    private View machineCard(Machine machine) {
        boolean current = machine.id.equals(machineId);
        boolean locked = machine.representative().locked;
        LinearLayout card = locked ? ui.card() : ui.actionCard(current);
        if (!locked) card.setOnClickListener(v -> openMachine(machine.id));
        LinearLayout head = ui.row();
        head.addView(ui.tile(locked ? R.drawable.ic_lock : R.drawable.ic_computer, 48,
                machine.online ? theme.onAccentSoft : theme.muted, machine.online ? theme.accentSoft : theme.surfaceAlt));
        LinearLayout titles = ui.column();
        titles.setPaddingRelative(ui.dp(12), 0, ui.dp(8), 0);
        TextView title = ui.text(machine.name, 18, theme.text, true);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.END);
        titles.addView(title);
        titles.addView(ui.note(locked ? "等待配对" : Ui.join(" · ", current ? "当前设备" : "",
                machine.routes.size() + " 个工作区")));
        head.addView(titles, new LinearLayout.LayoutParams(0, -2, 1f));
        head.addView(ui.pill(machine.online ? "在线" : "离线",
                machine.online ? theme.ok : theme.muted, machine.online ? theme.okSoft : theme.surfaceAlt));
        card.addView(head);
        card.addView(ui.gap(12));

        if (locked) {
            card.addView(ui.note(machine.id));
            if (machine.online) {
                card.addView(ui.note("在电脑终端运行 luban pair，核对编号后输入密钥。"));
                card.addView(ui.gap(12));
                card.addView(ui.button("端到端配对", true, v -> pairMachine(machine)));
            } else card.addView(ui.note("请在电脑上启动新版 luban，联网后配对。"));
            card.addView(ui.textButton("撤销授权", v -> confirmRemoveMachine(machine)));
            return card;
        }
        String names = workspaceNames(machine);
        if (!names.isEmpty()) {
            TextView list = ui.text(names, 15, theme.text, false);
            list.setMaxLines(2);
            list.setEllipsize(android.text.TextUtils.TruncateAt.END);
            card.addView(list);
        }

        String version = machine.members.get(0).version;
        String meta = Ui.join(" · ", machine.model, version.isEmpty() ? "" : "v" + version,
                machine.activeJobs > 0 ? machine.activeJobs + " 个进行中" : "");
        if (!meta.isEmpty()) {
            TextView detail = ui.note(meta);
            detail.setPadding(0, ui.dp(6), 0, 0);
            detail.setSingleLine(true);
            detail.setEllipsize(android.text.TextUtils.TruncateAt.END);
            card.addView(detail);
        }

        String status = machine.subtitle();
        if (!status.isEmpty()) {
            TextView line = ui.note(status);
            line.setPadding(0, ui.dp(5), 0, 0);
            line.setSingleLine(true);
            line.setEllipsize(android.text.TextUtils.TruncateAt.END);
            card.addView(line);
        }

        LinearLayout actions = ui.row();
        MaterialButton open = ui.button(machine.online ? "打开并派活" : "查看缓存", machine.online,
                v -> openMachine(machine.id));
        actions.addView(open, new LinearLayout.LayoutParams(0, -2, 1f));
        actions.addView(ui.icon(R.drawable.ic_tasks, "查看任务", v -> {
            machineId = machine.id;
            nodeName = machine.name;
            nodeId = machine.representative().id;
            project = "";
            sessionId = jobId = "";
            saveActive();
            navigate("jobs");
        }));
        MaterialButton revoke = ui.textButton("撤销授权", v -> confirmRemoveMachine(machine));
        revoke.setTextColor(theme.muted);
        actions.addView(revoke);
        LinearLayout.LayoutParams actionParams = new LinearLayout.LayoutParams(-1, -2);
        actionParams.topMargin = ui.dp(12);
        card.addView(actions, actionParams);
        return card;
    }

    private String workspaceNames(Machine machine) {
        StringBuilder names = new StringBuilder();
        int shown = 0;
        for (Machine.Route route : WorkspaceRuns.terminals(machine.members).ordered(machine.routes, cachedWorkspaceTimes(machine))) {
            if (shown == 3) { names.append(" …"); break; }
            if (names.length() > 0) names.append(" · ");
            names.append(route.project);
            shown++;
        }
        return names.toString();
    }

    private void pairMachine(Machine machine) {
        EditText input = new EditText(ui.context);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setSaveEnabled(false);
        input.setSingleLine(true);
        input.setHint("43 位配对密钥，不是设备令牌");
        ui.dialog().setTitle("端到端配对")
                .setMessage("请核对电脑编号：" + machine.id + "\n密钥由 Android 密钥库加密保存，退出账号时清除。")
                .setView(ui.dialogField(input)).setNegativeButton("取消", null)
                .setPositiveButton("配对", (dialog, which) -> {
                    String secret = input.getText().toString().trim();
                    input.setText("");
                    Api client = api;
                    runIo(mutations, () -> {
                        try {
                            client.crypto.pair(machine.representative().id, secret);
                            postResult(() -> { toast("已配对"); loadDevices(); });
                        } catch (Exception error) {
                            postResult(() -> toast(messageOf(error)));
                        }
                    });
                }).show();
    }

    private void confirmRemoveMachine(Machine machine) {
        ui.dialog()
                .setTitle("撤销「" + machine.name + "」的授权？")
                .setMessage("这台电脑的 " + machine.members.size() + " 个工作区实例及共用令牌的实例将断开，"
                        + "需重新绑定才能接入。不会停止本机任务或删除文件。")
                .setPositiveButton("撤销授权", (dialog, which) -> revokeMachine(machine))
                .setNegativeButton("取消", null)
                .show();
    }

    private void revokeMachine(Machine machine) {
        Set<String> ids = new LinkedHashSet<>();
        for (RelayNode member : machine.members) ids.add(member.deviceId.isEmpty() ? member.id : member.deviceId);
        beginPage("devices");
        navBar.setVisibility(View.GONE);
        header("设备", "正在撤销授权…", null);
        loading("正在撤销授权…");
        // A DELETE may have succeeded even when a later request fails. Do not
        // resurrect the stale snapshot on the next refresh or Activity restart.
        prefs.edit().remove(PREF_NODES_CACHE).remove(PREF_NODES_CACHE_AT).apply();
        devicesLoaded = false;
        if (machine.id.equals(machineId) || ids.contains(nodeId)) clearActiveDevice();
        runIo(() -> {
            try {
                api.crypto.forget(machine.id);
                boolean removed = false;
                // One credential can cover siblings; still check every distinct id.
                for (String id : ids) removed |= api.deleteDevice(id);
                String result = removed ? "电脑授权已撤销" : "设备记录已变更，请核对设备列表";
                postResult(() -> { toast(result); loadDevices(); });
            } catch (Exception error) {
                postResult(() -> { toast(messageOf(error)); loadDevices(); });
            }
        });
    }

    /** Open one computer: its workspaces come from every registration it owns. */
    private void openMachine(String id) {
        machineId = id;
        Machine machine = Machine.find(machines, id);
        if (machine == null) {
            // Cold start or a stale active machine: fetch the list, then retry.
            beginPage("devices");
            buildNav();
            Ui.clear(composerBar);
            header("luban", "正在连接…", null);
            loading("正在读取工作区…");
            runIo(() -> {
                try {
                    final List<RelayNode> fresh = RelayNode.parseAll(api.nodes());
                    postResult(() -> {
                        nodes = fresh;
                        cached = false;
                        devicesLoaded = true;
                        machines = Machine.group(nodes);
                        saveNodesCache();
                        if (Machine.find(machines, id) == null) {
                            showDevices();
                            toast("这台电脑已不在账户下");
                            return;
                        }
                        openMachine(id);
                    });
                } catch (Exception error) {
                    postResult(() -> showCachedDevices(error));
                }
            });
            return;
        }
        if (machine.representative().locked) {
            showDevices();
            if (machine.online) pairMachine(machine);
            return;
        }
        nodeName = machine.name;
        nodeId = machine.representative().id;
        project = "";
        sessionId = "";
        jobId = "";
        beginPage("machine");
        buildNav();
        Ui.clear(composerBar);
        saveActive();
        workspaceSessions.clear();
        workspaceErrors.clear();
        workspaceRuns = new WorkspaceRuns(); // Never promote a cached running flag to live state.
        for (Machine.Route route : machine.routes) {
            JSONArray saved = cachedSessions(machine, route);
            if (!machine.online || saved.length() > 0) workspaceSessions.put(route.project, saved);
        }
        showMachine(machine);
        watchMachine(machine);
    }

    private void showMachine(Machine machine) {
        workspaceCards.clear();
        screen = "machine";
        buildNav();
        Ui.clear(composerBar);
        String subtitle = Ui.join(" · ", machine.online ? "在线" : "离线",
                machine.routes.size() + " 个工作区", machine.model);
        header(machine.name, subtitle, ui.icon(R.drawable.ic_refresh, "刷新工作区",
                v -> refreshMachines(() -> openMachine(machine.id))));

        LinearLayout content = ui.column();
        if (!machine.online) {
            LinearLayout note = ui.column();
            note.setPadding(ui.dp(13), ui.dp(11), ui.dp(13), ui.dp(11));
            note.setBackground(ui.shape(theme.surfaceAlt, theme.line, 13));
            note.addView(ui.text("电脑离线，显示上次同步的工作区与会话", 13, theme.muted, true));
            note.addView(ui.note("电脑上的 luban daemon 重新连上中继后，这里的会话就能继续。"));
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
            params.bottomMargin = ui.dp(11);
            content.addView(note, params);
        }
        if (machine.routes.isEmpty()) {
            content.addView(ui.note("这台电脑还没有工作区，可以在下方新建，或添加电脑上已有的目录。"));
        }
        workspaceList = ui.column();
        workspaceTimes = cachedWorkspaceTimes(machine);
        for (Machine.Route route : workspaceRuns.ordered(machine.routes, workspaceTimes)) {
            WorkspaceCard card = workspaceCard(machine, route);
            workspaceCards.put(route.project, card);
            updateWorkspaceCount(route.project);
            workspaceList.addView(card.root);
        }
        content.addView(workspaceList);

        LinearLayout actions = ui.row();
        MaterialButton add = ui.button("新建工作区", true, v -> promptWorkspace(false));
        add.setIconResource(R.drawable.ic_add);
        MaterialButton existing = ui.outlineButton("添加已有目录", v -> promptWorkspace(true));
        existing.setIconResource(R.drawable.ic_folder);
        LinearLayout.LayoutParams half = new LinearLayout.LayoutParams(0, -2, 1f);
        LinearLayout.LayoutParams halfRight = new LinearLayout.LayoutParams(0, -2, 1f);
        halfRight.setMarginStart(ui.dp(8));
        actions.addView(add, half);
        actions.addView(existing, halfRight);
        LinearLayout.LayoutParams actionParams = new LinearLayout.LayoutParams(-1, -2);
        actionParams.topMargin = ui.dp(2);
        content.addView(actions, actionParams);
        add.setEnabled(machine.online);
        existing.setEnabled(machine.online);
        setBody(content);
    }

    private WorkspaceCard workspaceCard(Machine machine, Machine.Route route) {
        LinearLayout card = ui.actionCard(route.project.equals(project));
        LinearLayout head = ui.row();
        head.addView(ui.tile(R.drawable.ic_folder, 40, theme.onSecondarySoft, theme.secondarySoft));
        TextView name = ui.text(route.project, 17, theme.text, true);
        name.setPaddingRelative(ui.dp(12), 0, ui.dp(8), 0);
        name.setSingleLine(true);
        name.setEllipsize(android.text.TextUtils.TruncateAt.END);
        head.addView(name, new LinearLayout.LayoutParams(0, -2, 1f));
        TextView count = ui.pill("", theme.muted, theme.surfaceAlt);
        head.addView(count);
        card.addView(head);
        TextView badge = ui.pill("", theme.onAccentSoft, theme.accentSoft);
        badge.setVisibility(View.GONE);
        LinearLayout.LayoutParams badgeParams = new LinearLayout.LayoutParams(-2, -2);
        badgeParams.topMargin = ui.dp(6);
        card.addView(badge, badgeParams);

        LinearLayout detail = ui.row();
        detail.setPadding(0, ui.dp(6), 0, 0);
        TextView path = ui.text(route.path, 13, theme.muted, false);
        path.setTypeface(Typeface.MONOSPACE);
        path.setSingleLine(true);
        path.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        detail.addView(path, new LinearLayout.LayoutParams(0, -2, 1f));
        TextView recent = ui.text("", 12, theme.muted, false);
        recent.setPaddingRelative(ui.dp(8), 0, 0, 0);
        recent.setSingleLine(true);
        detail.addView(recent);
        card.addView(detail);

        LinearLayout actions = ui.row();
        LinearLayout.LayoutParams firstAction = new LinearLayout.LayoutParams(0, -2, 1f);
        firstAction.topMargin = ui.dp(10);
        MaterialButton fresh = ui.button("新对话", false, v -> openWorkspace(machine, route, null));
        fresh.setIconResource(R.drawable.ic_new_chat);
        LinearLayout.LayoutParams secondAction = new LinearLayout.LayoutParams(0, -2, 1f);
        secondAction.topMargin = ui.dp(10);
        secondAction.setMarginStart(ui.dp(8));
        MaterialButton toggle = ui.textButton("会话列表", v -> showWorkspaceDialog(machine, route));
        toggle.setIconResource(R.drawable.ic_chat);
        card.setOnClickListener(v -> showWorkspaceDialog(machine, route));
        actions.addView(fresh, firstAction);
        actions.addView(toggle, secondAction);
        card.addView(actions);
        if (!machine.online) {
            fresh.setAlpha(0.45f);
            fresh.setEnabled(false);
        }

        return new WorkspaceCard(card, count, badge, recent);
    }

    private void updateWorkspaceCount(String project) {
        WorkspaceCard card = workspaceCards.get(project);
        card.recent.setText(relative(workspaceTimes.getOrDefault(project, 0L) / 1000));
        TextView count = card.count;
        JSONArray sessions = workspaceSessions.get(project);
        boolean failed = workspaceErrors.containsKey(project);
        count.setText(failed ? "读取失败" : sessions == null ? "读取中" : sessions.length() + " 个会话");
        count.setTextColor(failed ? theme.danger : theme.muted);
    }

    /** Keep the same cards and scroll container when the live order changes. */
    private void displayWorkspaceRuns(Machine machine, WorkspaceRuns next) {
        WorkspaceRuns previous = workspaceRuns;
        workspaceRuns = next;
        int index = 0;
        for (Machine.Route route : next.ordered(machine.routes, workspaceTimes)) {
            WorkspaceCard card = workspaceCards.get(route.project);
            int agents = next.count(route.project);
            if (agents != previous.count(route.project)) {
                if (agents > 0) card.badge.setText(next.badge(route.project));
                card.badge.setVisibility(agents > 0 ? View.VISIBLE : View.GONE);
            }
            if (workspaceList.getChildAt(index) != card.root) {
                workspaceList.removeView(card.root);
                workspaceList.addView(card.root, index);
            }
            index++;
        }
        if (refreshWorkspaceDialog != null && next.changed(dialogProject, previous)) refreshWorkspaceDialog.run();
    }

    private boolean workspaceSessionRunning(Machine.Route route, JSONObject session) {
        return workspaceRuns.owner(route.project, session.optString("id")) != null;
    }

    private void showWorkspaceDialog(Machine machine, Machine.Route route) {
        AlertDialog.Builder builder = ui.dialog();
        ScrollView sessionScroll = new ScrollView(builder.getContext());
        sessionScroll.setBackgroundColor(theme.surface);
        LinearLayout box = ui.column();
        box.setPadding(ui.dp(20), ui.dp(8), ui.dp(20), ui.dp(12));
        sessionScroll.addView(box);
        builder.setTitle(route.project + " · 会话列表")
                .setView(sessionScroll).setNegativeButton("关闭", null);
        if (machine.online) builder.setPositiveButton("新对话", (d, which) -> openWorkspace(machine, route, null));
        AlertDialog dialog = builder.create();
        Runnable refresh = () -> {
            JSONArray sessions = workspaceSessions.get(route.project);
            String failure = workspaceErrors.get(route.project);
            Ui.clear(box);
            if (failure != null) box.addView(ui.note("会话刷新失败：" + failure));
            if (sessions == null) {
                if (failure == null) box.addView(ui.loading("正在读取会话…"));
            } else if (sessions.length() == 0) {
                box.addView(ui.note(workspaceRuns.count(route.project) > 0
                        ? "正在工作的会话还没有同步到历史记录。" : "还没有会话，点「新对话」开始。"));
            } else {
                for (int i = 0; i < sessions.length(); i++) {
                    JSONObject session = sessions.optJSONObject(i);
                    if (session == null) continue;
                    if (box.getChildCount() > 0) box.addView(ui.divider());
                    box.addView(workspaceSessionRow(machine, route, session, dialog));
                }
            }
        };
        refreshWorkspaceDialog = refresh;
        dialogProject = route.project;
        dialog.setOnDismissListener(d -> {
            if (refreshWorkspaceDialog == refresh) refreshWorkspaceDialog = null;
        });
        refresh.run();
        dialog.show();
    }

    private View workspaceSessionRow(Machine machine, Machine.Route route, JSONObject session, AlertDialog dialog) {
        LinearLayout row = ui.row();
        row.setPadding(0, ui.dp(9), 0, ui.dp(9));
        LinearLayout texts = ui.column();
        String id = session.optString("id");
        String title = session.optString("title", id);
        TextView name = ui.text(Ui.ellipsize(title.isEmpty() ? "未命名会话" : title, 90), 16, theme.text, true);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        texts.addView(name);
        boolean running = workspaceSessionRunning(route, session);
        TextView detail = ui.text(running ? "正在工作" : sessionWhen(session), 13,
                running ? theme.accent : theme.muted, running);
        detail.setPadding(0, ui.dp(4), 0, 0);
        texts.addView(detail);
        row.addView(texts, new LinearLayout.LayoutParams(0, -2, 1f));

        MaterialButton remove = ui.textButton("删除", v -> confirmDeleteSession(machine, route, session));
        remove.setContentDescription("删除会话：" + title);
        remove.setTextColor(theme.danger);
        row.addView(remove);
        row.setBackground(ui.ripple(ui.shape(theme.surface, 0, 12)));

        row.setOnClickListener(v -> {
            dialog.dismiss();
            openWorkspace(machine, route, session);
        });
        return row;
    }

    private void confirmDeleteSession(Machine machine, Machine.Route route, JSONObject session) {
        if (workspaceSessionRunning(route, session)) {
            toast("会话正在运行，结束后再删除");
            return;
        }
        String title = session.optString("title", session.optString("id"));
        ui.dialog()
                .setTitle("删除会话？")
                .setMessage("将删除「" + Ui.ellipsize(title, 40) + "」及其历史记录，无法恢复；不会删除工作区文件。")
                .setPositiveButton("删除", (dialog, which) -> {
                    final String id = session.optString("id");
                    if (workspaceSessionRunning(route, session)) {
                        toast("会话正在运行，结束后再删除");
                        return;
                    }
                    final Api client = api;
                    toast("正在删除…");
                    mutate(() -> client.deleteSession(machine.servingNode(route.project), route.project, id), () -> {
                        JSONArray list = workspaceSessions.get(route.project);
                        if (list != null) {
                            JSONArray kept = new JSONArray();
                            for (int i = 0; i < list.length(); i++) {
                                JSONObject item = list.optJSONObject(i);
                                if (item != null && id.equals(item.optString("id"))) continue;
                                kept.put(item);
                            }
                            storeWorkspacePage(machine, route, kept, WorkspaceRuns.latestMillis(kept));
                        }
                        toast("已删除会话");
                    });
                })
                .setNegativeButton("取消", null)
                .show();
    }

    /** Route the whole screen to one workspace, then continue in it. */
    private void openWorkspace(Machine machine, Machine.Route route, JSONObject session) {
        machineId = machine.id;
        nodeName = machine.name;
        String owner = session == null ? null : workspaceRuns.owner(route.project, session.optString("id"));
        nodeId = owner == null || owner.isEmpty() ? machine.servingNode(route.project) : owner;
        project = route.project;
        sessionId = "";
        jobId = "";
        saveActive();
        if (session == null) {
            loadSessions();
        } else if (owner != null) {
            openLiveSession(session.optString("id"), session.optString("title", "会话"), route.project);
        } else {
            openSession(session.optString("id"), session.optString("title", "会话"), route.project);
        }
    }

    /** The picker shares the same feeds without taking over the chat's poll token. */
    private final class WorkspaceWatch {
        final int token = pollToken;
        final Api client = api;
        final Machine machine;
        final AlertDialog picker;
        final Consumer<WorkspaceRuns> render;
        final WorkspaceRuns.Sources sources = new WorkspaceRuns.Sources();
        WorkspaceRuns shown, lastHistory;
        boolean loading, readingRelay;
        long nextPages, nextRelay;

        WorkspaceWatch(Machine machine, AlertDialog picker, Consumer<WorkspaceRuns> render) {
            this.machine = machine;
            this.picker = picker;
            this.render = render;
        }

        boolean active() {
            return token == pollToken && (picker == null || picker == projectPicker);
        }

        void display() {
            WorkspaceRuns next = sources.current();
            if (next.sameAs(shown)) return;
            shown = next;
            render.accept(next);
        }
    }

    private void watchMachine(Machine machine) {
        watchWorkspaces(machine, null, next -> displayWorkspaceRuns(machine, next));
    }

    private void watchWorkspaces(Machine machine, AlertDialog picker, Consumer<WorkspaceRuns> render) {
        if (background || isDestroyed() || machine == null || !machine.online || machine.routes.isEmpty()) return;
        WorkspaceWatch watch = new WorkspaceWatch(machine, picker, render);
        for (RelayNode member : machine.members) {
            if (member.online) pollWorkspaceRuns(watch, member, false);
        }
    }

    /** One independent heartbeat per online registration. Never wait for a history page. */
    private void pollWorkspaceRuns(WorkspaceWatch watch, RelayNode member, boolean legacy) {
        if (!watch.active() || background || isDestroyed()) return;
        runIo(() -> {
            if (!watch.active()) return;
            WorkspaceRuns runs = new WorkspaceRuns();
            JSONArray snapshot = null;
            boolean detected = legacy;
            try {
                if (!legacy) snapshot = watch.client.runningSessions(member.id);
                detected = snapshot == null;
            } catch (Exception ignored) {
                // A failed probe is not proof of an old node. Retry it next time.
            }
            if (!watch.active()) return;
            if (snapshot != null) runs.addSnapshot(member.id, snapshot);
            else {
                try { runs.addJobs(member.id, watch.client.jobs(member.id)); }
                catch (Exception ignored) { /* Relay and session flags can still contribute. */ }
            }
            boolean usePages = snapshot == null;
            boolean knownLegacy = detected;
            postResult(() -> {
                if (!watch.active()) return;
                watch.sources.replace(member.id, runs, usePages);
                watch.display();
                main.postDelayed(() -> pollWorkspaceRuns(watch, member, knownLegacy), 4000);
                if (usePages) refreshWorkspaceTerminals(watch);
                if (watch.picker == null) loadMachineSessions(watch);
            });
        });
    }

    /** The legacy jobs endpoint doesn't include terminal-only turns. The relay does. */
    private void refreshWorkspaceTerminals(WorkspaceWatch watch) {
        if (watch.readingRelay || SystemClock.elapsedRealtime() < watch.nextRelay) return;
        watch.readingRelay = true;
        runIo(() -> {
            if (!watch.active()) return;
            List<RelayNode> fresh = new ArrayList<>();
            try { fresh.addAll(RelayNode.parseAll(watch.client.nodes())); }
            catch (Exception ignored) { /* Don't keep an unconfirmed running flag. */ }
            postResult(() -> {
                if (!watch.active()) return;
                watch.readingRelay = false;
                watch.nextRelay = SystemClock.elapsedRealtime() + 3500;
                watch.sources.relay(fresh);
                watch.display();
            });
        });
    }

    /** Single-flight, slower history lane. A late page only contributes its own flags. */
    private void loadMachineSessions(WorkspaceWatch watch) {
        if (watch.loading) return;
        Machine machine = watch.machine;
        WorkspaceRuns requested = watch.sources.summary();
        boolean scan = SystemClock.elapsedRealtime() >= watch.nextPages;
        List<Machine.Route> batch = new ArrayList<>();
        for (Machine.Route route : watch.shown.ordered(machine.routes, workspaceTimes)) {
            if (watch.lastHistory == null || workspaceErrors.containsKey(route.project)
                    || requested.changed(route.project, watch.lastHistory)
                    || (scan && watch.sources.needsPages(machine.servingNode(route.project)))) batch.add(route);
        }
        if (batch.isEmpty()) return;
        watch.lastHistory = requested;
        watch.loading = true;
        runIo(historyIo, () -> {
            for (Machine.Route route : batch) {
                if (!watch.active()) return;
                String serving = machine.servingNode(route.project);
                try {
                    JSONArray sessions = startedSessions(watch.client.sessions(serving, route.project, 200));
                    long latest = WorkspaceRuns.latestMillis(sessions);
                    postResult(() -> {
                        if (!watch.active()) return;
                        watch.sources.page(serving, route.project, sessions, requested);
                        watch.display();
                        storeWorkspacePage(machine, route, sessions, latest);
                    });
                } catch (Exception error) {
                    postResult(() -> {
                        if (!watch.active()) return;
                        String message = messageOf(error);
                        if (!message.equals(workspaceErrors.put(route.project, message))) workspaceLoaded(route.project);
                    });
                }
            }
            postResult(() -> {
                watch.loading = false;
                if (scan) watch.nextPages = SystemClock.elapsedRealtime() + 8000;
            });
        });
    }

    private void storeWorkspacePage(Machine machine, Machine.Route route, JSONArray sessions, long latest) {
        String project = route.project;
        JSONArray old = workspaceSessions.put(project, sessions);
        long previous = workspaceTimes.getOrDefault(project, 0L);
        if (workspaceErrors.remove(project) == null && previous == latest && old != null
                && old.toString().equals(sessions.toString())) return;
        persistSessions(machine, route, sessions, latest);
        workspaceTimes.put(project, latest);
        workspaceLoaded(project);
        // New or deleted history can move idle workspaces without any live-state change.
        if (previous != latest) displayWorkspaceRuns(machine, workspaceRuns);
    }

    private void workspaceLoaded(String project) {
        updateWorkspaceCount(project);
        if (refreshWorkspaceDialog != null && project.equals(dialogProject)) refreshWorkspaceDialog.run();
    }

    /** Drafts with no message are not something anyone picks from a phone. */
    private JSONArray startedSessions(JSONArray sessions) {
        JSONArray started = new JSONArray();
        if (sessions == null) return started;
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject session = sessions.optJSONObject(i);
            if (session == null) continue;
            if (session.optBoolean("running", false) || session.optInt("messages", 0) > 0) started.put(session);
        }
        return started;
    }

    private String sessionCacheKey(String node, String project) {
        return "cache_sessions:" + node + "\u0000" + project;
    }

    private String workspaceTimeKey(Machine machine, String project) {
        return "workspace_time:" + android.net.Uri.encode(machine.id) + ":" + project;
    }

    // The picker and device preview use the same per-account index. A phone upgrading
    // from an earlier build can use its existing history without a network request.
    private Map<String, Long> cachedWorkspaceTimes(Machine machine) {
        Map<String, Long> times = new LinkedHashMap<>();
        for (Machine.Route route : machine.routes) {
            long latest = prefs.getLong(workspaceTimeKey(machine, route.project), -1L);
            if (latest < 0) latest = WorkspaceRuns.latestMillis(cachedSessions(machine, route));
            times.put(route.project, latest);
        }
        return times;
    }

    private void persistSessions(Machine machine, Machine.Route route, JSONArray list, long latest) {
        JSONArray slim = new JSONArray();
        for (int i = 0; i < Math.min(list.length(), 60); i++) slim.put(list.opt(i));
        prefs.edit().putString(sessionCacheKey(route.nodeId, route.project), slim.toString())
                .putLong(workspaceTimeKey(machine, route.project), latest).apply();
    }

    /** Offline list: what this phone fetched last, else what the relay remembered. */
    private JSONArray cachedSessions(Machine machine, Machine.Route route) {
        try {
            JSONArray stored = new JSONArray(prefs.getString(sessionCacheKey(route.nodeId, route.project), "[]"));
            if (stored.length() > 0) return stored;
        } catch (JSONException ignored) {
            // Fall through to the relay snapshot.
        }
        JSONArray list = new JSONArray();
        for (RelayNode member : machine.members) {
            for (RelayNode.LiveSession session : member.status.sessions) {
                if (!route.project.equals(session.project)) continue;
                try {
                    list.put(new JSONObject().put("id", session.id).put("title", session.title)
                            .put("project", session.project).put("messages", 0)
                            .put("updated", session.updatedAt));
                } catch (JSONException ignored) {
                    // A row that cannot be built is simply skipped.
                }
            }
        }
        return list;
    }

    private String sessionWhen(JSONObject session) {
        return relative(WorkspaceRuns.sessionMillis(session) / 1000);
    }

    /* ---------------------------------------------------------------- sessions */

    /** New chats are local drafts until the first send, not a list-loading screen. */
    private void loadSessions() {
        beginPage("sessions");
        sessionId = "";
        jobId = "";
        Machine machine = currentMachine();
        if (machine != null && !project.isEmpty()) nodeId = machine.servingNode(project);
        saveActive();
        buildNav();
        chatHeader("鲁班");
        list.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout welcome = ui.column();
        welcome.setGravity(Gravity.CENTER);
        welcome.addView(ui.tile(R.drawable.ic_spark, 64, theme.onAccentSoft, theme.accentSoft));
        welcome.addView(ui.gap(16));
        TextView title = ui.text("有什么可以帮你？", 26, theme.text, true);
        ViewCompat.setAccessibilityHeading(title, true);
        title.setGravity(Gravity.CENTER);
        welcome.addView(title);
        LinearLayout suggestions = ui.row();
        suggestions.setGravity(Gravity.CENTER);
        suggestions.setPadding(0, ui.dp(20), 0, 0);
        suggestions.addView(starter(R.drawable.ic_folder, "了解项目", "请介绍这个项目的目录结构、主要功能和启动方式。"));
        suggestions.addView(starter(R.drawable.ic_search, "检查改动", "请检查当前工作区的改动，指出潜在问题和建议补充的测试。"));
        starters = suggestions;
        welcome.addView(suggestions);
        setBody(welcome);
        buildComposer();
    }

    private View starter(int icon, String label, String prompt) {
        MaterialButton chip = ui.outlineButton(label, null);
        chip.setIconResource(icon);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-2, -2);
        params.setMargins(ui.dp(5), 0, ui.dp(5), 0);
        chip.setLayoutParams(params);
        chip.setOnClickListener(v -> {
            if (draft == null || draft.length() > 0) return;
            draft.setText(prompt);
            draft.setSelection(prompt.length());
            draft.requestFocus();
            getSystemService(InputMethodManager.class).showSoftInput(draft, InputMethodManager.SHOW_IMPLICIT);
        });
        return chip;
    }

    private void showChatDrawer() {
        if (chatDrawer != null) return;
        hideKeyboard();
        final Machine machine = currentMachine();
        final String workspace = project;
        final String node = machine == null ? nodeId : machine.servingNode(workspace);
        ChatDrawer drawer = new ChatDrawer(ui, Ui.join(" / ", nodeName, projectLabel()), sessionId,
                this::sessionWhen, session -> {
                    String id = session.optString("id");
                    String label = session.optString("title", id);
                    String work = session.optString("project", workspace);
                    nodeId = node;
                    if (session.optBoolean("running")) openLiveSession(id, label, work);
                    else openSession(id, label, work);
                }, target -> {
                    if (target.equals("new")) loadSessions();
                    else if (target.equals("workspace")) chooseProject();
                    else navigate(target);
                });
        chatDrawer = drawer;
        drawer.setOnDismissListener(d -> { if (chatDrawer == drawer) chatDrawer = null; });
        drawer.pending(pendingInteractions);
        drawer.show();
        String key = cacheKey(node, workspace);
        JSONArray snapshot = sessionLists.get(key);
        if (snapshot == null && machine != null && machine.routeFor(workspace) != null) {
            snapshot = cachedSessions(machine, machine.routeFor(workspace));
        }
        if (snapshot != null && snapshot.length() > 0) drawer.display(snapshot, "正在刷新");
        runIo(() -> {
            try {
                JSONArray sessions = startedSessions(api.sessions(node, workspace, 200));
                long latest = WorkspaceRuns.latestMillis(sessions);
                postResult(() -> {
                    if (chatDrawer != drawer) return;
                    cache(sessionLists, key, sessions);
                    Machine.Route route = machine == null ? null : machine.routeFor(workspace);
                    if (route != null) persistSessions(machine, route, sessions, latest);
                    drawer.display(sessions, "");
                });
            } catch (Exception error) {
                postResult(() -> {
                    if (chatDrawer == drawer) drawer.display(null, "刷新失败，请重新打开");
                });
            }
        });
    }

    private Machine currentMachine() {
        return Machine.find(machines, machineId);
    }

    private String projectLabel() {
        return project.isEmpty() ? "当前工作区" : project;
    }

    private void chooseProject() {
        Machine machine = currentMachine();
        Map<String, Long> latest = machine == null ? Collections.emptyMap() : cachedWorkspaceTimes(machine);
        class Projects extends android.widget.BaseAdapter {
            WorkspaceRuns runs = new WorkspaceRuns();
            List<Machine.Route> routes = machine == null ? Collections.emptyList() : runs.ordered(machine.routes, latest);

            void display(WorkspaceRuns next) {
                runs = next;
                routes = next.ordered(machine.routes, latest);
                notifyDataSetChanged();
            }

            public int getCount() { return routes.size(); }
            public Machine.Route getItem(int i) { return routes.get(i); }
            public long getItemId(int i) { return i; }
            public View getView(int i, View old, android.view.ViewGroup parent) {
                Machine.Route route = getItem(i);
                LinearLayout box = ui.column();
                box.setPadding(ui.dp(22), ui.dp(10), ui.dp(22), ui.dp(10));
                LinearLayout head = ui.row();
                TextView name = ui.text(route.project, 16, theme.text, true);
                name.setSingleLine(true);
                name.setEllipsize(TextUtils.TruncateAt.END);
                head.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
                String badge = runs.badge(route.project);
                if (!badge.isEmpty()) head.addView(ui.pill(badge, theme.onAccentSoft, theme.accentSoft));
                box.addView(head);
                TextView path = ui.note(route.path);
                path.setSingleLine(true);
                path.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                box.addView(path);
                return box;
            }
        }
        Projects projects = new Projects();
        AlertDialog picker = ui.dialog()
                .setTitle(machine == null ? "工作区" : machine.name + " 的工作区")
                .setAdapter(projects, (dialog, which) -> openWorkspace(machine, projects.getItem(which), null))
                .setNeutralButton("＋ 添加已有目录", (dialog, which) -> promptWorkspace(true))
                .setPositiveButton("＋ 新建工作区", (dialog, which) -> promptWorkspace(false))
                .create();
        projectPicker = picker;
        picker.setOnDismissListener(d -> { if (projectPicker == picker) projectPicker = null; });
        picker.show();
        watchWorkspaces(machine, picker, projects::display);
    }

    private void promptWorkspace(boolean existing) {
        EditText input = new EditText(ui.context);
        input.setSingleLine(true);
        input.setHint(existing ? "例如 /home/me/project 或 D:\\work\\project" : "例如 my-new-project");
        input.setInputType(InputType.TYPE_CLASS_TEXT
                | (existing ? InputType.TYPE_TEXT_VARIATION_URI : InputType.TYPE_TEXT_VARIATION_NORMAL));
        AlertDialog dialog = ui.dialog()
                .setTitle(existing ? "添加电脑上的目录" : "新建工作区")
                .setMessage(existing
                        ? "输入电脑上已存在的绝对路径。仅注册目录，不复制文件。"
                        : "输入名称，将在电脑默认工作区目录下创建。")
                .setView(ui.dialogField(input))
                .setPositiveButton("确定", null)
                .setNegativeButton("取消", null)
                .create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(v -> {
                    String value = input.getText().toString().trim();
                    if (value.isEmpty()) {
                        toast(existing ? "请填写目录绝对路径" : "请填写工作区名称");
                        return;
                    }
                    dialog.dismiss();
                    createWorkspace(value, existing);
                }));
        dialog.show();
    }

    private void createWorkspace(String value, boolean existing) {
        Machine machine = currentMachine();
        final String targetNode = machine == null ? nodeId : machine.representative().id;
        if (targetNode.isEmpty()) {
            toast("请先选择一台电脑");
            return;
        }
        toast(existing ? "正在添加目录…" : "正在创建工作区…");
        runIo(() -> {
            try {
                JSONObject reply = api.addProject(targetNode, value, existing);
                final String created = reply.optString("project", "");
                postResult(() -> {
                    toast("工作区已" + (reply.optBoolean("created") ? "创建" : "添加") + "：" + created);
                    refreshMachines(() -> {
                        Machine refreshed = currentMachine();
                        Machine.Route route = refreshed == null ? null : refreshed.routeFor(created);
                        if (refreshed != null && route != null) openWorkspace(refreshed, route, null);
                        else openMachine(machineId);
                    });
                });
            } catch (Exception error) {
                postResult(() -> toast(messageOf(error)));
            }
        });
    }

    /** A job poll often has more text than the saved session, especially between
     * the final event and the next save. Show it read-only during owner lookup. */
    private JobPlayback lastPlayback(String key) {
        JobPlayback latest = null;
        for (JobPlayback item : playbacks.values()) if (key.equals(item.previewKey)) latest = item;
        return latest;
    }

    private boolean showCachedSession(String key, String title) {
        JobPlayback item = lastPlayback(key);
        if (item != null) showPlayback(item, transcripts.get(item.sessionKey), key);
        else if (transcripts.containsKey(key)) showTranscript(transcripts.get(key), title);
        else return false;
        return true;
    }

    // A confirmed transcript supersedes every older preview for this conversation.
    private void clearPreviews(String key) {
        for (JobPlayback item : playbacks.values()) if (key.equals(item.previewKey)) item.previewKey = null;
    }

    private void showPlayback(JobPlayback item, JSONObject detail, String key) {
        chatHeader(Ui.ellipsize(item.title, 90));
        operations = item.operations;
        LinearLayout content = ui.column();
        try {
            appendHistory(content, TranscriptPage.baseline(detail == null ? new JSONObject() : detail, item.instruction));
        } catch (JSONException ignored) { /* A fresh snapshot is on the way. */ }
        for (String text : item.inputs.values()) content.addView(userBubble(text, true));
        content.addView(item.reply(ui));
        showReading(content, key);
    }

    /** Find the job that is writing a running session, then watch it live. */
    private void openLiveSession(String id, String title, String projectId) {
        Machine machine = currentMachine();
        List<String> nodeIds = new ArrayList<>();
        if (machine != null) {
            for (RelayNode member : machine.members) if (member.online) nodeIds.add(member.id);
        }
        if (nodeIds.isEmpty() && !nodeId.isEmpty()) nodeIds.add(nodeId);
        beginPage("transcript");
        project = projectId;
        sessionId = id;
        jobId = "";
        saveActive();
        buildNav();
        if (!showCachedSession(cacheKey(nodeId, project, id), title)) {
            chatHeader(title);
            loading("正在接入实时输出…");
        }
        runIo(() -> {
            String found = "";
            JSONArray jobs = fetchJobs(nodeIds);
            for (int i = 0; i < jobs.length() && found.isEmpty(); i++) {
                JSONObject item = jobs.optJSONObject(i);
                if (item == null || !id.equals(item.optString("session_id"))) continue;
                if (!projectId.isEmpty() && !projectId.equals(item.optString("project_id", projectId))) continue;
                if (!item.optString("status").matches("queued|pending|working")) continue;
                found = item.optString("id");
            }
            final String job = found;
            postResult(() -> {
                sessionId = id;
                project = projectId;
                if (!job.isEmpty()) openJob(job); else openSession(id, title, projectId);
            });
        });
    }

    private void openSession(String id, String title, String projectId) {
        beginPage("transcript");
        buildNav();
        sessionId = id;
        jobId = "";
        if (!projectId.isEmpty()) project = projectId;
        saveActive();
        final String node = nodeId, workspace = project;
        String key = cacheKey(node, workspace, id);
        JSONObject snapshot = transcripts.get(key);
        // A cached transcript can be read immediately, but cannot authorize a new turn.
        boolean preview = lastPlayback(key) != null;
        boolean painted = showCachedSession(key, title);
        if (!painted) {
            chatHeader(title);
            loading("正在读取最近消息…");
        }
        runIo(() -> {
            try {
                JSONObject detail = api.session(node, workspace, id, snapshot);
                int append = preview ? -1 : TranscriptPage.appendFrom(snapshot, detail);
                postResult(() -> {
                    cache(transcripts, key, detail);
                    clearPreviews(key);
                    JSONObject live = detail.optJSONObject("live");
                    boolean running = live != null && live.optBoolean("running");
                    String owner = running && live.opt("jobId") instanceof String ? live.optString("jobId") : "";
                    if (!owner.isEmpty()) {
                        jobOwner.put(owner, node);
                        openJob(owner);
                        return;
                    }
                    if (running) {
                        // Terminal runs have prompts but no job inbox for extra instructions.
                        watchingTerminal = true;
                        new TerminalWatch(node, workspace, id).start(detail);
                    } else {
                        if (append < 0) showTranscript(detail, title);
                        else {
                            chatTitle.setText(detail.optString("title", title));
                            JSONArray messages = detail.optJSONArray("messages");
                            if (append < messages.length()) {
                                boolean following = nearBottom();
                                appendMessages((LinearLayout) list.getChildAt(0), messages, append);
                                operations.history(detail, false);
                                updateOperations();
                                if (following) followTail();
                            }
                        }
                        buildComposer();
                    }
                });
            } catch (Exception error) {
                postResult(() -> {
                    if (painted) {
                        composerBar.addView(ui.outlineButton("刷新失败，点此重试", v -> openSession(id, title, workspace)));
                        return;
                    }
                    // Only an offline computer gets the "it will open later"
                    // wording; a deleted session must not look like a pause.
                    if (machineReachable()) offlineTranscript(title, id, "读取失败", messageOf(error));
                    else offlineTranscript(title, id, "这台电脑现在没有连上中继", messageOf(error));
                });
            }
        });
    }

    /**
     * A cached session row stays tappable while the computer is away.
     *
     * The relay cannot serve a transcript from a disconnected node, so the
     * honest answer is "this is what I remember; it will open again" plus a
     * retry that becomes the live transcript the moment the daemon is back.
     */
    private boolean machineReachable() {
        Machine machine = currentMachine();
        return machine == null || machine.online;
    }

    private void offlineTranscript(String title, String id, String headline, String reason) {
        screen = "transcript";
        chatHeader(title);
        Ui.clear(composerBar);
        LinearLayout content = ui.column();
        LinearLayout card = ui.card();
        card.setBackground(ui.shape(theme.surfaceAlt, theme.line, 18));
        card.addView(ui.text(headline, 15.5f, theme.text, true));
        if (machineReachable()) card.addView(ui.note("会话仍保存在电脑上，可以重试。"));
        else card.addView(ui.note("会话内容在电脑上，电脑恢复连接后会自动打开。"));
        if (!reason.isEmpty()) card.addView(ui.note(reason));
        content.addView(card);
        content.addView(ui.button("重试", true, v -> openSession(id, title, project)));
        content.addView(ui.outlineButton("回到工作区", v -> {
            if (!machineId.isEmpty()) openMachine(machineId); else loadSessions();
        }));
        setBody(content);
    }

    private TextView chatAction(String label, View.OnClickListener click) {
        return ui.textButton(label, click);
    }

    private void chatHeader(String title) {
        Ui.clear(topBar);
        topBar.setVisibility(View.VISIBLE);
        topBar.setPadding(ui.dp(4), ui.dp(8), ui.dp(4), ui.dp(8));
        topBar.setBackgroundColor(theme.bg);
        LinearLayout row = ui.row();
        FrameLayout menu = new FrameLayout(ui.context);
        menu.addView(ui.icon(R.drawable.ic_menu, "对话历史与导航", v -> showChatDrawer()),
                new FrameLayout.LayoutParams(ui.dp(48), ui.dp(48)));
        chatBadge = ui.pill("", theme.warn, theme.warnSoft);
        chatBadge.setPadding(ui.dp(4), 0, ui.dp(4), 0);
        menu.addView(chatBadge, new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.END));
        row.addView(menu, new LinearLayout.LayoutParams(-2, -2));
        LinearLayout titles = ui.column();
        titles.setMinimumHeight(ui.dp(48));
        titles.setGravity(Gravity.CENTER_VERTICAL);
        titles.setPaddingRelative(ui.dp(6), 0, ui.dp(4), 0);
        titles.setBackground(ui.ripple(ui.shape(0, 0, 12)));
        titles.setOnClickListener(v -> chooseProject());
        chatTitle = ui.text(title.isEmpty() ? "鲁班" : title, 18, theme.text, true);
        chatTitle.setSingleLine(true);
        chatTitle.setEllipsize(TextUtils.TruncateAt.END);
        chatTitle.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.ic_chevron, 0);
        chatTitle.setCompoundDrawablePadding(ui.dp(4));
        TextViewCompat.setCompoundDrawableTintList(chatTitle, ColorStateList.valueOf(theme.muted));
        titles.addView(chatTitle, new LinearLayout.LayoutParams(-2, -2));
        chatContext = ui.text("", 13, theme.muted, false);
        chatContext.setSingleLine(true);
        chatContext.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        titles.addView(chatContext);
        row.addView(titles, new LinearLayout.LayoutParams(0, -2, 1));
        operationButton = ui.icon(R.drawable.ic_operations, "操作记录", v -> showOperations());
        row.addView(operationButton);
        row.addView(ui.icon(R.drawable.ic_new_chat, "新对话", v -> loadSessions()));
        topBar.addView(row);
        updateChatBadge();
        updateChatContext();
        updateOperations();
    }

    private void updateChatBadge() {
        if (chatBadge != null) {
            chatBadge.setText(String.valueOf(pendingInteractions));
            chatBadge.setContentDescription(pendingInteractions + " 项待处理");
            chatBadge.setVisibility(pendingInteractions > 0 ? View.VISIBLE : View.GONE);
        }
        if (chatDrawer != null) chatDrawer.pending(pendingInteractions);
    }

    private void updateChatContext() {
        if (chatContext == null) return;
        String permission = draft == null || liveRunning ? ""
                : mode.equals("personal") ? "跟随电脑" : MODE_LABELS[indexOf(MODES, mode)];
        chatContext.setText(Ui.join(" · ", Ui.join(" / ", nodeName, projectLabel()), permission));
    }

    private void showTranscript(JSONObject detail, String title) {
        screen = "transcript";
        chatHeader(detail.optString("title", title));
        LinearLayout content = ui.column();
        operations = new OperationLog();
        appendHistory(content, detail);
        JSONObject live = detail.optJSONObject("live");
        if (live != null && live.optBoolean("running")) {
            appendReplay(content, live.optJSONArray("events"));
            content.addView(new ChatReply(ui, operations.answer(), operations.error()));
            updateOperations();
        } else if (content.getChildCount() == 0) content.addView(ui.note("还没有对话消息"));
        showReading(content, cacheKey(nodeId, project, sessionId));
    }

    private void appendReplay(LinearLayout inputs, JSONArray events) {
        for (int i = 0; events != null && i < events.length(); i++) {
            JSONObject record = events.optJSONObject(i);
            JSONObject event = record == null ? null : record.optJSONObject("event");
            if (event == null) continue;
            if ("input".equals(event.optString("kind"))) inputs.addView(userBubble(event.optString("text"), true));
            else operations.accept(event);
        }
    }

    /** A terminal has no /jobs cursor. Its live replay is replaced at each checkpoint,
     * and a delta may grow in place. Keep the reply view, not a concatenation of polls. */
    private final class TerminalWatch {
        final String node, workspace, id;
        final int token = pollToken;
        final ChatReply output = ChatReply.pending(ui, "正在同步进展…");
        final LinearLayout history = ui.column(), inputs = ui.column();
        TextView status;
        int total = -1;
        long lastSeq = -1;

        TerminalWatch(String node, String workspace, String id) {
            this.node = node;
            this.workspace = workspace;
            this.id = id;
        }

        void start(JSONObject detail) {
            chatHeader(detail.optString("title", "会话"));
            operations = new OperationLog();
            LinearLayout stream = ui.column();
            stream.addView(history);
            stream.addView(inputs);
            stream.addView(output);
            status = attachInteractions(stream);
            apply(detail, false);
            showReading(stream, cacheKey(node, workspace, id));
        }

        void apply(JSONObject detail, boolean following) {
            JSONObject live = detail.optJSONObject("live");
            if (live == null || !live.optBoolean("running")) {
                watchingTerminal = false;
                Ui.clear(interactions);
                liveDock.setVisibility(View.GONE);
                setPendingInteractions(0);
                if (following) showTranscript(detail, "会话");
                else {
                    // Keep earlier pages and the reader's position. Replace only the live tail.
                    output.update("", "", true);
                    appendMessages(inputs, detail.optJSONArray("messages"), Math.max(0, total - TranscriptPage.start(detail)));
                }
                buildComposer();
                return;
            }
            String owner = live.opt("jobId") instanceof String ? live.optString("jobId") : "";
            if (!owner.isEmpty()) {
                jobOwner.put(owner, node);
                openJob(owner);
                return;
            }
            int count = detail.optJSONObject("page").optInt("total");
            JSONArray events = live.optJSONArray("events");
            JSONObject last = events == null ? null : events.optJSONObject(events.length() - 1);
            long seq = last == null ? 0 : last.optLong("seq", -1);
            if (total != count || seq < 0 || seq != lastSeq) {
                if (total < 0 || count < total) {
                    Ui.clear(history);
                    appendHistory(history, detail);
                } else if (total != count) {
                    operations.history(detail, false);
                    appendMessages(history, detail.optJSONArray("messages"), Math.max(0, total - TranscriptPage.start(detail)));
                }
                total = count;
                lastSeq = seq;
                operations.resetReplay();
                Ui.clear(inputs);
                appendReplay(inputs, events);
                updateOperations();
                output.update(operations.answer(), operations.error(), false);
            }
            // A question can open or close without a single new replay event.
            JSONArray questions = live.optJSONArray("questions"), approvals = live.optJSONArray("approvals");
            String prompt = showInteractions(status, id, approvals, questions, "");
            output.received(live, prompt);
            if (following) followTail();
            main.postDelayed(this::poll, 2500);
        }

        void poll() {
            if (token != pollToken || background || isDestroyed() || !watchingTerminal) return;
            JSONObject previous = transcripts.get(cacheKey(node, workspace, id));
            runIo(() -> {
                try {
                    JSONObject detail = api.session(node, workspace, id, previous);
                    postResult(() -> {
                        if (token != pollToken || background) return;
                        cache(transcripts, cacheKey(node, workspace, id), detail);
                        apply(detail, nearBottom());
                    });
                } catch (Exception error) {
                    postResult(() -> {
                        if (token != pollToken || background) return;
                        output.disconnected("连接中断，正在重新同步会话");
                        liveDock.setVisibility(View.GONE);
                        main.postDelayed(this::poll, 4000);
                    });
                }
            });
        }
    }

    private View userBubble(String text, boolean steer) {
        LinearLayout row = ui.row();
        row.setGravity(Gravity.TOP);
        row.setPaddingRelative(ui.dp(24), 0, 0, ui.dp(24));
        LinearLayout bubble = ui.column();
        bubble.setGravity(Gravity.END);
        bubble.setPaddingRelative(0, 0, ui.dp(9), 0);
        if (steer) {
            TextView label = ui.text("补充指令", 13, theme.muted, false);
            label.setPaddingRelative(0, 0, ui.dp(6), ui.dp(5));
            bubble.addView(label, new LinearLayout.LayoutParams(-2, -2));
        }
        TextView body = ui.body(text, theme.onAccentSoft);
        body.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(16));
        body.setPadding(ui.dp(16), ui.dp(12), ui.dp(16), ui.dp(12));
        body.setBackground(ui.shape(theme.accentSoft, 0, 22));
        bubble.addView(body, new LinearLayout.LayoutParams(-2, -2));
        row.addView(bubble, new LinearLayout.LayoutParams(0, -2, 1));
        row.addView(ui.myAvatar(email));
        return row;
    }

    private void updateOperations() {
        if (operationButton != null) operationButton.setVisibility(operations.size() == 0 ? View.GONE : View.VISIBLE);
        if (operationAdapter != null) operationAdapter.notifyDataSetChanged();
    }

    /** The dialog owns its scroll and expansion state; only visible rows create views. */
    private void showOperations() {
        if (operations.size() == 0 || operationDialog != null) return;
        Set<OperationLog.Entry> expanded = new LinkedHashSet<>();
        android.widget.ListView rows = new android.widget.ListView(ui.context);
        rows.setBackgroundColor(theme.surface);
        operationAdapter = new android.widget.BaseAdapter() {
            public int getCount() { return operations.size(); }
            public OperationLog.Entry getItem(int i) { return operations.get(i); }
            public long getItemId(int i) { return i; }
            public View getView(int i, View old, android.view.ViewGroup parent) {
                OperationLog.Entry entry = getItem(i);
                boolean open = expanded.contains(entry);
                LinearLayout row = ui.column();
                row.setPadding(ui.dp(16), 0, ui.dp(16), 0);
                boolean hasDetail = entry.detail.length() > 0;
                String marker = !hasDetail ? "" : open ? "▾  " : "▸  ";
                TextView label = ui.text(marker + Ui.join(" · ", entry.title, entry.state), 14,
                        "失败".equals(entry.state) ? theme.danger : theme.text, true);
                label.setMinHeight(ui.dp(48));
                label.setGravity(Gravity.CENTER_VERTICAL);
                row.addView(label);
                if (hasDetail) label.setOnClickListener(v -> {
                    if (!expanded.remove(entry)) expanded.add(entry);
                    notifyDataSetChanged();
                });
                if (open) {
                    TextView body = ui.body(entry.detail.toString(), theme.text);
                    body.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(13));
                    body.setTypeface(Typeface.MONOSPACE);
                    body.setPadding(0, 0, 0, ui.dp(14));
                    row.addView(body);
                }
                return row;
            }
        };
        rows.setAdapter(operationAdapter);
        rows.setSelection(operations.size() - 1);
        AlertDialog dialog = ui.dialog().setTitle("操作记录")
                .setView(rows).setPositiveButton("关闭", null).create();
        operationDialog = dialog;
        dialog.setOnDismissListener(ignored -> {
            if (operationDialog == dialog) { operationDialog = null; operationAdapter = null; }
        });
        dialog.show();
    }

    /* -------------------------------------------------------------------- jobs */

    /**
     * One queue per computer, not per registration.
     *
     * A machine with two open workspaces registers twice, so asking a single
     * node hid the jobs started from the other workspace. Offline instances
     * simply contribute nothing instead of failing the whole screen.
     */
    private void showJobs() {
        beginPage("jobs");
        buildNav();
        Ui.clear(composerBar);
        Machine machine = currentMachine();
        List<String> nodeIds = new ArrayList<>();
        String title = machine == null ? nodeName : machine.name;
        if (machine != null) {
            for (RelayNode member : machine.members) if (member.online) nodeIds.add(member.id);
        } else if (!nodeId.isEmpty()) {
            nodeIds.add(nodeId);
        }
        if (machine == null && nodeIds.isEmpty()) {
            header("任务", "先选择一台设备", null);
            empty("还没有选择设备", "在「设备」里打开一台电脑，再查看它排队的任务。");
            return;
        }
        header("任务", title + " · 最近任务", ui.icon(R.drawable.ic_refresh, "刷新任务", v -> showJobs()));
        if (nodeIds.isEmpty()) {
            empty("电脑离线", "这台电脑恢复连接后，排队的任务会重新出现在这里。");
            return;
        }
        String key = machine == null ? nodeId : machine.id;
        JSONArray snapshot = jobLists.get(key);
        if (snapshot == null) loading("正在读取任务队列…");
        else {
            Prompts prompts = jobPrompts.getOrDefault(key, new Prompts());
            renderJobs(snapshot, prompts);
            jobsSignatureValue = jobsSignature(snapshot, prompts);
        }
        pollJobs(pollToken, nodeIds, key, snapshot != null);
    }

    /**
     * The queue is the screen a phone leaves open while the computer works, so
     * it polls itself: a task that finishes, fails or stops for an approval has
     * to change here without a manual refresh. Results land only while this is
     * still the page, and an unchanged list is not redrawn, so the reader keeps
     * their place.
     */
    private void pollJobs(final int token, final List<String> nodeIds, String key, final boolean quiet) {
        if (token != pollToken || background || isDestroyed()) return;
        runIo(() -> {
            JSONArray jobs = fetchJobs(nodeIds, true);
            if (!quiet && jobs != null) {
                // Don't hold the queue behind a second round trip to each computer.
                postResult(() -> {
                    if (token != pollToken || background) return;
                    Prompts initial = new Prompts();
                    jobsSignatureValue = jobsSignature(jobs, initial);
                    cache(jobLists, key, jobs);
                    cache(jobPrompts, key, initial);
                    renderJobs(jobs, initial);
                });
            }
            Prompts prompts = jobs == null ? new Prompts() : fetchPrompts(nodeIds);
            final String signature = jobsSignature(jobs, prompts);
            postResult(() -> {
                if (token != pollToken || background || !screen.equals("jobs")) return;
                if (jobs == null) {
                    headerSubtitle.setText("任务同步失败，正在重试");
                    main.postDelayed(() -> pollJobs(token, nodeIds, key, quiet), 4000);
                    return;
                }
                headerSubtitle.setText("最近任务 · 自动更新");
                cache(jobLists, key, jobs);
                cache(jobPrompts, key, prompts);
                if (!signature.equals(jobsSignatureValue)) {
                    jobsSignatureValue = signature;
                    renderJobs(jobs, prompts);
                }
                setPendingInteractions(prompts.total);
                main.postDelayed(() -> pollJobs(token, nodeIds, key, true), 4000);
            });
        });
    }

    private JSONArray fetchJobs(List<String> nodeIds) { return fetchJobs(nodeIds, false); }

    private JSONArray fetchJobs(List<String> nodeIds, boolean preserveOnFailure) {
        Map<String, JSONObject> byId = new LinkedHashMap<>();
        Map<String, String> owners = new LinkedHashMap<>();
        boolean reached = false;
        for (String node : nodeIds) {
            try {
                JSONArray jobs = api.jobs(node);
                reached = true;
                for (int i = 0; i < jobs.length(); i++) {
                    JSONObject job = jobs.optJSONObject(i);
                    if (job == null) continue;
                    String id = job.optString("id");
                    if (id.isEmpty()) continue;
                    // Sibling daemons see the same files, but only one owns the inbox.
                    // On older nodes prefer the known submitter over another registration.
                    JSONObject previous = byId.get(id);
                    if (previous != null && !job.optBoolean("accepts_input")
                            && (previous.optBoolean("accepts_input")
                            || !node.equals(jobOwner.getOrDefault(id, nodeId)))) continue;
                    byId.put(id, job);
                    owners.put(id, node);
                }
            } catch (Exception ignored) {
                // One quiet instance must not hide another instance's queue.
            }
        }
        if (!reached && preserveOnFailure) return null;
        postResult(() -> jobOwner.putAll(owners));
        List<JSONObject> list = new ArrayList<>(byId.values());
        Collections.sort(list, (left, right) -> Long.compare(right.optLong("created_at"), left.optLong("created_at")));
        return new JSONArray(list);
    }

    private void loadJobs() { showJobs(); }

    /** Pending prompts per job: the queue can say which task is blocked. */
    private static final class Prompts {
        final Map<String, String> byJob = new LinkedHashMap<>();
        int total;
    }

    /**
     * Read the phone-blocking prompts on every registration of the machine.
     *
     * An approval wins over a question when a job has both, because that is the
     * one that stops execution; a disconnected instance simply contributes
     * nothing instead of hiding the other one's prompts.
     */
    private Prompts fetchPrompts(List<String> nodeIds) {
        Prompts prompts = new Prompts();
        for (String node : nodeIds) {
            try {
                JSONArray approvals = api.approvals(node);
                prompts.total += approvals.length();
                for (int i = 0; i < approvals.length(); i++) {
                    JSONObject item = approvals.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("job_id");
                    if (!id.isEmpty()) prompts.byJob.put(id, "待授权");
                }
            } catch (Exception ignored) {
                // Offline instances have no prompts to report.
            }
            try {
                JSONArray questions = api.questions(node);
                prompts.total += questions.length();
                for (int i = 0; i < questions.length(); i++) {
                    JSONObject item = questions.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("job_id");
                    if (!id.isEmpty() && !prompts.byJob.containsKey(id)) prompts.byJob.put(id, "待回答");
                }
            } catch (Exception ignored) {
                // Same for a question list that cannot be reached.
            }
        }
        return prompts;
    }

    /** Only a status or prompt change is worth a redraw; timestamps are not. */
    private String jobsSignature(JSONArray jobs, Prompts prompts) {
        StringBuilder text = new StringBuilder();
        for (int i = 0; jobs != null && i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job == null) continue;
            String id = job.optString("id");
            text.append(id).append(':').append(job.optString("status"))
                    .append(prompts.byJob.get(id)).append(';');
        }
        return text.append(prompts.total).toString();
    }

    private void renderJobs(JSONArray jobs, Prompts prompts) {
        if (jobs == null || jobs.length() == 0) {
            if (machineReachable()) empty("还没有任务", "回到设备页派活，任务会出现在这里。");
            else empty("电脑离线", "这台电脑恢复连接后，排队的任务会重新出现在这里。");
            return;
        }
        LinearLayout content = ui.column();
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job == null) continue;
            content.addView(jobCard(job, prompts.byJob.get(job.optString("id"))));
        }
        showReading(content, cacheKey("jobs", machineId.isEmpty() ? nodeId : machineId));
    }

    /** The 任务 tab carries the count so a blocked task stays visible from a
     *  screen that has no queue on it. */
    private void setPendingInteractions(int total) {
        if (total == pendingInteractions) return;
        pendingInteractions = total;
        updateChatBadge();
        if (navBar != null && navBar.getVisibility() == View.VISIBLE) buildNav();
    }

    private View jobCard(JSONObject job, String attention) {
        LinearLayout card = ui.actionCard(false);
        LinearLayout head = ui.row();
        head.addView(statusPill(job.optString("status")));
        if (attention != null && !attention.isEmpty()) {
            LinearLayout.LayoutParams promptParams = new LinearLayout.LayoutParams(-2, -2);
            promptParams.setMarginStart(ui.dp(8));
            head.addView(ui.pill(attention, theme.warn, theme.warnSoft), promptParams);
        }
        TextView time = ui.text(relative(job.optLong("created_at")), 13, theme.muted, false);
        time.setGravity(Gravity.END);
        time.setSingleLine(true);
        time.setEllipsize(TextUtils.TruncateAt.END);
        head.addView(time, new LinearLayout.LayoutParams(0, -2, 1f));
        card.addView(head);
        TextView title = ui.text(Ui.ellipsize(job.optString("title", job.optString("instruction", job.optString("id"))), 100),
                17, theme.text, true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        title.setPadding(0, ui.dp(12), 0, 0);
        card.addView(title);
        String workspace = job.optString("project_id");
        if (!workspace.isEmpty()) {
            TextView detail = ui.note(workspace);
            detail.setPadding(0, ui.dp(4), 0, 0);
            detail.setSingleLine(true);
            detail.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            card.addView(detail);
        }
        card.setOnClickListener(v -> {
            project = job.optString("project_id", "");
            sessionId = job.optString("session_id", "");
            openJob(job.optString("id"));
        });
        return card;
    }

    private void openJob(String id) {
        beginPage("job");
        buildNav();
        jobId = id;
        // A job lives on the registration that accepted it, which may not be
        // the workspace currently open.
        String owner = jobOwner.get(id);
        if (owner != null && !owner.isEmpty()) nodeId = owner;
        saveActive();
        pollToken++;
        final int token = pollToken;
        String key = cacheKey("job", nodeId, id);
        playback = playbacks.get(key);
        if (playback == null) playback = new JobPlayback(prefs.getString("instruction:" + id, ""), SystemClock.elapsedRealtime());
        cache(playbacks, key, playback);
        operations = playback.operations;
        chatHeader(Ui.ellipsize(playback.title, 90));
        LinearLayout stream = ui.column();
        liveBaseline = ui.column();
        historyRequested = false;
        stream.addView(liveBaseline);
        JSONObject cached = transcripts.get(cacheKey(nodeId, project, sessionId));
        try {
            JSONObject baseline = TranscriptPage.baseline(cached == null ? new JSONObject() : cached, playback.instruction);
            appendHistory(liveBaseline, baseline);
        } catch (JSONException ignored) { /* The first replay will restore the turn. */ }
        liveInputs = ui.column();
        for (String text : playback.inputs.values()) liveInputs.addView(userBubble(text, true));
        stream.addView(liveInputs);
        ChatReply output = playback.reply(ui);
        stream.addView(output);
        TextView status = attachInteractions(stream);
        resumeButton = ui.outlineButton("继续原任务", v -> resumeJob());
        resumeButton.setVisibility(View.GONE);
        stream.addView(resumeButton);
        canStop = false;
        showReading(stream, key);
        liveRunning = true;
        steerWait = "正在连接原任务…";
        buildComposer();
        pollJob(token, id, playback.since, status, output);
    }

    private TextView attachInteractions(LinearLayout stream) {
        interactions = ui.column();
        interactionSignature = "";
        stream.addView(interactions);
        TextView status = chatAction("", v -> {
            if (interactions.getChildCount() > 0) scroll.smoothScrollTo(0, list.getPaddingTop() + interactions.getTop());
        });
        status.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        status.setClickable(false);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        liveDock.addView(status, new LinearLayout.LayoutParams(0, -2, 1f));
        return status;
    }

    private String showInteractions(TextView status, String owner, JSONArray approvals, JSONArray questions, String fallback) {
        renderInteractions(owner, approvals, questions);
        setPendingInteractions(interactions.getChildCount());
        boolean waiting = interactions.getChildCount() > 0;
        if (waiting && operationDialog != null && !status.isClickable()) operationDialog.dismiss();
        status.setClickable(waiting);
        status.setTextColor(waiting ? theme.accent : theme.muted);
        String prompt = !waiting ? "" : approvals.length() > 0 ? "等待授权" : "等待回答";
        String label = waiting ? prompt + " ›" : fallback;
        if (!label.contentEquals(status.getText())) status.setText(label);
        liveDock.setVisibility(waiting ? View.VISIBLE : View.GONE);
        return prompt;
    }

    /** The first poll supplies job metadata. History must never block progress or approvals. */
    private void loadJobHistory(int token, JSONObject job) {
        String sid = job.optString("session_id", "");
        String pid = job.optString("project_id", project);
        if (!sid.isEmpty() && (!sid.equals(sessionId) || !pid.equals(project))) {
            sessionId = sid;
            project = pid;
            updateChatContext();
            saveActive();
        }
        String instruction = prefs.getString("instruction:" + jobId, job.optString("instruction", ""));
        String title = job.optString("title", "");
        if (title.isEmpty()) title = instruction;
        if (!title.isEmpty()) {
            playback.title = title;
            chatTitle.setText(Ui.ellipsize(title, 90));
        }
        String key = cacheKey(nodeId, pid, sid);
        JSONObject cached = transcripts.get(key);
        if (!instruction.isEmpty() && (!instruction.equals(playback.instruction) || !key.equals(playback.sessionKey))) {
            playback.instruction = instruction;
            Ui.clear(liveBaseline);
            try { appendHistory(liveBaseline, TranscriptPage.baseline(cached == null ? new JSONObject() : cached, instruction)); }
            catch (JSONException ignored) { /* The saved page is still available. */ }
        }
        if (sid.isEmpty()) return;
        playback.sessionKey = key;
        if ("done".equals(job.optString("status"))) return;
        Machine machine = currentMachine();
        String preview = cacheKey(machine == null ? nodeId : machine.servingNode(pid), pid, sid);
        clearPreviews(preview);
        playback.previewKey = preview;
        historyRequested = true;
        final String jobNode = nodeId;
        final LinearLayout target = liveBaseline;
        runIo(() -> {
            try {
                JSONObject detail = api.session(jobNode, pid, sid, cached);
                JSONObject baseline = TranscriptPage.baseline(detail, instruction);
                postResult(() -> {
                    if (token != pollToken || background || !sid.equals(sessionId) || !target.isAttachedToWindow()) return;
                    if (!liveRunning && !resumeButton.isShown()) return;
                    cache(transcripts, key, detail);
                    if (!nearBottom() || (!TranscriptPage.cursor(cached).isEmpty()
                            && TranscriptPage.cursor(cached).equals(TranscriptPage.cursor(detail)))) return;
                    Ui.clear(target);
                    appendHistory(target, baseline);
                    followTail();
                });
            } catch (Exception ignored) {
                // Keep the cached turn and the stream when history is unavailable.
            }
        });
    }

    /** Both the HTTP receipt and the input event can arrive first. */
    private void showSteer(String inputId, String text) {
        if (inputId.isEmpty() || text.isEmpty() || playback.inputs.putIfAbsent(inputId, text) != null) return;
        liveInputs.addView(userBubble(text, true));
    }

    private void updateLiveActivity(JSONObject event) {
        switch (event.optString("kind")) {
            case "input":
                showSteer(event.optString("id"), event.optString("text"));
                break;
            default: operations.accept(event);
        }
    }

    private void pollJob(int token, String id, long since, TextView status, ChatReply output) {
        if (token != pollToken || isDestroyed() || background || !liveRunning) return;
        final String pollingNode = nodeId;
        final JobPlayback current = playback;
        runIo(() -> {
            try {
                JSONObject job = api.job(pollingNode, id, since);
                JSONArray approvals = job.getJSONArray("approvals");
                JSONArray questions = job.getJSONArray("questions");
                JSONArray list = job.optJSONArray("events");
                String statusText = statusLabel(job.optString("status"));
                // `events.complete` only reports that the replay buffer still covered
                // `since`; it is true on every first poll. Treating it as "the job
                // finished" froze the screen on 执行中 0% while the computer worked on.
                boolean complete = job.optString("status").matches("done|failed|cancelled|paused");
                String result = job.optString("result", "");
                String errorText = job.optString("error", "");
                String finishedSession = job.optString("session_id", "");
                postResult(() -> {
                    if (token != pollToken || background) return;
                    if (playback.needsReplay(job)) {
                        // A gap or a new attempt invalidates text, progress and the cursor together.
                        playbacks.remove(cacheKey("job", pollingNode, id));
                        openJob(id);
                        return;
                    }
                    boolean following = nearBottom();
                    if (!historyRequested) loadJobHistory(token, job);
                    playback.attempt = job.optInt("resume_count");
                    playback.since = job.optLong("event_next", since);
                    String prompt = showInteractions(status, id, approvals, questions, statusText);
                    String jobStatus = job.optString("status");
                    resumeButton.setVisibility(jobStatus.matches("failed|paused") ? View.VISIBLE : View.GONE);
                    canStop = jobStatus.matches("queued|pending|working");
                    cancelButton.setVisibility(canStop ? View.VISIBLE : View.GONE);
                    if (list != null) for (int i = 0; i < list.length(); i++) {
                        JSONObject record = list.optJSONObject(i);
                        JSONObject event = record == null ? null : record.optJSONObject("event");
                        if (record != null && record.optDouble("at", 0) > 0 && record.optDouble("at") < job.optDouble("queued_at", 0)) continue;
                        if (event != null) updateLiveActivity(event);
                    }
                    boolean done = "done".equals(jobStatus);
                    if (complete || (list != null && list.length() > 0)) {
                        updateOperations();
                        String answer = operations.answer();
                        if (complete && !result.trim().isEmpty()) {
                            if (done || answer.isEmpty()) answer = result;
                            else if (!answer.contains(result)) answer += "\n\n" + result;
                        }
                        String failure = errorText.isEmpty() && !done ? operations.error() : errorText;
                        if (done && answer.isEmpty() && failure.isEmpty()) answer = statusText;
                        playback.answer = answer;
                        playback.failure = failure;
                        playback.complete = complete;
                        output.update(answer, failure, complete);
                    }
                    if (complete) {
                        liveRunning = false;
                        project = job.optString("project_id", project);
                        if (!finishedSession.isEmpty()) sessionId = finishedSession;
                        saveActive();
                        liveDock.setVisibility(done ? View.GONE : View.VISIBLE);
                        if (jobStatus.matches("failed|cancelled")) status.setTextColor(theme.danger);
                        buildComposer();
                        if (following) followTail();
                        if (done && !sessionId.isEmpty()) {
                            refreshFinishedJob(token, pollingNode, project, sessionId, result, 2);
                        }
                    } else {
                        output.received(job, prompt);
                        steerWait = !"working".equals(jobStatus) ? "任务开始后即可补充指令"
                                : job.optBoolean("accepts_input", true) ? "" : "当前节点暂时无法接收补充";
                        updateSteerButton();
                        if (following) followTail();
                    }
                });
            } catch (Exception error) {
                postResult(() -> {
                    if (token != pollToken || background) return;
                    output.disconnected("连接中断，正在重连；电脑端任务不会因此取消");
                    liveDock.setVisibility(View.GONE);
                    canStop = false;
                    cancelButton.setVisibility(View.GONE);
                    steerWait = "重新连接后即可补充指令";
                    updateSteerButton();
                });
            } finally {
                // Re-arm in `finally` so a slow, failed or dropped answer cannot end
                // the loop; the guard above stops it once the job has finished.
                main.postDelayed(() -> pollJob(token, id, current.since, status, output), 1200);
            }
        });
    }

    private void refreshFinishedJob(int token, String node, String workspace, String sid, String result, int retries) {
        if (token != pollToken || background || liveRunning) return;
        String key = cacheKey(node, workspace, sid);
        JSONObject previous = transcripts.get(key);
        runIo(() -> {
            try {
                JSONObject detail = api.session(node, workspace, sid, previous);
                JSONArray messages = detail.optJSONArray("messages");
                JSONObject last = messages == null ? null : messages.optJSONObject(messages.length() - 1);
                String answer = last == null ? "" : last.optString("content").trim();
                if (!answer.isEmpty() && "assistant".equals(last.optString("role"))
                        && (result.trim().isEmpty() || result.contains(answer) || answer.contains(result.trim()))) {
                    postResult(() -> {
                        if (token != pollToken || background || liveRunning || !sid.equals(sessionId)) return;
                        boolean following = nearBottom();
                        cache(transcripts, key, detail);
                        if (playback.previewKey != null && !key.equals(playback.previewKey)) cache(transcripts, playback.previewKey, detail);
                        playback.previewKey = null;
                        if (!following) return; // Don't displace a reader paging through earlier turns.
                        LinearLayout transcript = ui.column();
                        // The job replay already owns the live calls; use the saved
                        // copy for a task reopened after its replay expired.
                        if (!operations.hasReplay()) operations.history(detail, false);
                        appendConversation(transcript, detail);
                        setBody(transcript, TAIL);
                    });
                    return;
                }
            } catch (Exception ignored) { /* Keep the final answer if session sync fails. */ }
            if (retries > 0) main.postDelayed(() -> refreshFinishedJob(token, node, workspace, sid, result, retries - 1), 1000);
        });
    }

    private void appendHistory(LinearLayout target, JSONObject detail) {
        operations.history(detail, false);
        appendConversation(target, detail);
    }

    private void appendConversation(LinearLayout target, JSONObject detail) {
        int before = TranscriptPage.start(detail);
        JSONObject prompt = TranscriptPage.prompt(detail);
        if (prompt != null) {
            View question = userBubble(prompt.optString("text"), false);
            question.setTag(prompt.optInt("index"));
            target.addView(question);
        }
        if (before > 0) addHistoryButton(target, before);
        appendMessages(target, detail.optJSONArray("messages"));
        updateOperations();
    }

    private void addHistoryButton(LinearLayout target, int before) {
        String node = nodeId, workspace = project, sid = sessionId;
        TextView more = ui.outlineButton("加载更早的消息", v -> {
            if (!v.isEnabled()) return;
            v.setEnabled(false);
            LinearLayout loading = ui.loading("正在读取更早的消息…");
            target.addView(loading, 0);
            v.setVisibility(View.GONE);
            runIo(() -> {
                try {
                    JSONObject older = api.sessionPage(node, workspace, sid, before);
                    postResult(() -> {
                        // A background refresh can replace this same session's views.
                        if (!target.isAttachedToWindow() || v.getParent() != target || !sid.equals(sessionId)) return;
                        target.removeView(loading);
                        target.removeView(v);
                        int next = TranscriptPage.start(older);
                        // Retire the extra question when its actual page arrives.
                        View question = target.getChildAt(0);
                        boolean pinned = question != null && question.getTag() instanceof Integer;
                        if (pinned && next <= (Integer) question.getTag()) {
                            target.removeView(question);
                            pinned = false;
                        }
                        operations.history(older, true);
                        updateOperations();
                        LinearLayout rows = ui.column();
                        appendMessages(rows, older.optJSONArray("messages"));
                        if (rows.getChildCount() > 0) target.addView(rows, pinned ? 1 : 0);
                        if (next > 0) addHistoryButton(target, next);
                        // Measure after Android has laid out the inserted rows, not before.
                        target.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
                            @Override public void onLayoutChange(View view, int l, int t, int r, int b,
                                                                 int oldL, int oldT, int oldR, int oldB) {
                                view.removeOnLayoutChangeListener(this);
                                if (view.isAttachedToWindow()) scroll.scrollBy(0, (b - t) - (oldB - oldT));
                            }
                        });
                    });
                } catch (Exception error) {
                    postResult(() -> {
                        if (!target.isAttachedToWindow() || v.getParent() != target) return;
                        target.removeView(loading);
                        ((TextView) v).setText("重试加载更早的消息");
                        v.setVisibility(View.VISIBLE);
                        v.setEnabled(true);
                        toast(messageOf(error));
                    });
                }
            });
        });
        target.addView(more, 0);
    }

    private void appendMessages(LinearLayout target, JSONArray messages) {
        appendMessages(target, messages, 0);
    }

    private void appendMessages(LinearLayout target, JSONArray messages, int start) {
        if (messages == null) return;
        for (int i = start; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null) continue;
            String role = message.optString("role");
            if (message.isNull("content") || OperationLog.hasCalls(message)) continue;
            String text = message.optString("content");
            if (text.trim().isEmpty()) continue;
            if ("user".equals(role)) target.addView(userBubble(text, false));
            else if ("assistant".equals(role)) target.addView(new ChatReply(ui, text, ""));
        }
    }

    private interface Mutation { void run() throws Exception; }

    private void mutate(Mutation operation, Runnable success) {
        final int generation = pageGeneration;
        mutations.execute(() -> {
            requestPage.set(generation);
            try {
                operation.run();
                postResult(success);
            } catch (Exception error) {
                postResult(() -> { interactionSignature = ""; toast(messageOf(error)); if (!watchingTerminal) buildComposer(); });
            } finally { requestPage.remove(); }
        });
    }

    private void resumeJob() {
        if (submitting() || prefs.getBoolean("submission_pending", false)) {
            toast("请先核对正在提交的任务"); return;
        }
        final String id = jobId, node = nodeId;
        if (!prefs.edit().putBoolean("submission_pending", true).remove("submit_notice").commit()) {
            toast("无法保存提交状态，请重试"); return;
        }
        resumeButton.setEnabled(false);
        submissions.add(prefs);
        observeSubmission();
        final Api client = api;
        mutate(() -> {
            try {
                client.resume(node, id); // Resume the same job; never submit a replacement.
                prefs.edit().putBoolean("submission_pending", false).remove("submit_notice").commit();
            } catch (Exception error) {
                prefs.edit().putString("submit_notice", "继续执行结果未知，请核对原任务：" + id).commit();
                throw error;
            } finally { submissions.remove(prefs); }
        }, () -> openJob(id));
    }

    /** Stop a running task; the computer keeps the transcript either way. */
    private void cancelJob() {
        final String id = jobId, node = nodeId;
        if (id.isEmpty()) return;
        ui.dialog()
                .setTitle("取消这个任务？")
                .setMessage("电脑端会立即停止执行，已经写下的内容会保留在会话里。")
                .setPositiveButton("取消任务", (dialog, which) -> {
                    if (cancelButton != null) cancelButton.setEnabled(false);
                    final Api client = api;
                    mutate(() -> client.cancel(node, id), () -> {
                        if (cancelButton != null) cancelButton.setEnabled(true);
                        interactionSignature = "";
                        toast("已请求取消");
                    });
                })
                .setNegativeButton("继续执行", null)
                .show();
    }

    /**
     * Pending prompts, with the same choices the web client offers.
     *
     * Everything here is a one-tap decision: an approval that only says
     * "allow this once" forces the phone user to sit through every call, and a
     * question whose options are printed as JSON is not answerable at all.
     */
    private void renderInteractions(String id, JSONArray approvals, JSONArray questions) {
        String signature = approvals.toString() + questions.toString();
        if (signature.equals(interactionSignature)) return;
        interactionSignature = signature;
        Ui.clear(interactions);
        for (int i = 0; i < approvals.length(); i++) {
            JSONObject item = approvals.optJSONObject(i);
            if (item == null || !id.equals(item.optString("job_id"))) continue;
            final String prompt = item.optString("id"), node = nodeId;
            final Api client = api;
            boolean onceOnly = item.optBoolean("once_only", false);
            String risk = item.optString("risk", "");
            String description = item.optString("description", "");
            String args = item.optString("args", "");
            LinearLayout card = ui.card();
            boolean modelConsent = "model_consent".equals(item.optString("tool"));
            card.addView(ui.body(modelConsent ? "确认模型服务地址" : "等待授权 · " + item.optString("tool"), theme.text));
            if (!risk.isEmpty()) card.addView(ui.text("风险：" + risk, 14, theme.warn, true));
            if (!description.isEmpty() && !description.equals(item.optString("tool"))) {
                card.addView(ui.note(description));
            }
            if (!modelConsent && !args.isEmpty()) card.addView(ui.note(Ui.ellipsize(args, 320)));
            LinearLayout allow = ui.row();
            allow.setPadding(0, ui.dp(10), 0, 0);
            allow.addView(ui.button(modelConsent ? "同意本进程使用" : "允许本次", false, v -> {
                card.setVisibility(View.GONE);
                mutate(() -> client.decide(node, prompt, "once"), () -> interactionSignature = "");
            }), new LinearLayout.LayoutParams(0, -2, 1f));
            LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(0, -2, 1f);
            gap.setMarginStart(ui.dp(8));
            allow.addView(ui.outlineButton("拒绝", v -> {
                card.setVisibility(View.GONE);
                mutate(() -> client.decide(node, prompt, "deny"), () -> interactionSignature = "");
            }), gap);
            card.addView(allow);
            if (!onceOnly) {
                // Only a tap on the precise scope can grant a persistent permission.
                card.addView(ui.textButton("本会话都允许", v -> {
                    card.setVisibility(View.GONE);
                    mutate(() -> client.decide(node, prompt, "always"), () -> interactionSignature = "");
                }));
                card.addView(ui.textButton("这个工具都允许", v -> {
                    card.setVisibility(View.GONE);
                    mutate(() -> client.decide(node, prompt, "tool"), () -> interactionSignature = "");
                }));
            }
            interactions.addView(card);
        }
        for (int i = 0; i < questions.length(); i++) {
            JSONObject item = questions.optJSONObject(i);
            if (item == null || !id.equals(item.optString("job_id"))) continue;
            final String prompt = item.optString("id"), node = nodeId;
            final Api client = api;
            final String key = "answer:" + prompt;
            LinearLayout card = ui.card();
            card.addView(ui.body("等待回答 · " + item.optString("question"), theme.text));
            JSONArray choices = item.optJSONArray("options");
            if (choices != null) for (int c = 0; c < choices.length(); c++) {
                JSONObject choice = choices.optJSONObject(c);
                if (choice == null) continue;
                String label = choice.optString("label", "");
                if (label.isEmpty()) continue;
                String description = choice.optString("description", "");
                TextView option = ui.outlineButton(description.isEmpty() ? label : label + " · " + Ui.ellipsize(description, 60),
                        v -> {
                            card.setVisibility(View.GONE);
                            mutate(() -> client.answer(node, prompt, label), () -> {
                                prefs.edit().remove(key).apply();
                                interactionSignature = "";
                            });
                        });
                LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
                params.topMargin = ui.dp(6);
                card.addView(option, params);
            }
            card.addView(ui.gap(12));
            EditText answer = ui.field(card, "直接输入回答", 0,
                    InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, prefs.getString(key, "")).getEditText();
            answer.setMaxLines(5);
            answer.addTextChangedListener(new TextWatcher() {
                public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                public void onTextChanged(CharSequence s, int start, int before, int count) {
                    prefs.edit().putString(key, s.toString()).apply();
                }
                public void afterTextChanged(Editable value) {}
            });
            card.addView(ui.button("提交回答", true, v -> {
                String text = answer.getText().toString().trim();
                if (text.isEmpty() || text.length() > 2000) { toast("回答需为 1–2000 字"); return; }
                card.setVisibility(View.GONE);
                mutate(() -> client.answer(node, prompt, text), () -> {
                    prefs.edit().remove(key).apply();
                    interactionSignature = "";
                });
            }));
            interactions.addView(card);
        }
        // Prompts stay above the stream instead of being scrolled out of view.
        if (interactions.getChildCount() > 0) scroll.smoothScrollTo(0, interactions.getTop());
    }

    private TextView statusPill(String status) {
        int color;
        int background;
        switch (status) {
            case "done": color = theme.ok; background = theme.okSoft; break;
            case "failed": case "cancelled": color = theme.danger; background = theme.dangerSoft; break;
            case "paused": color = theme.warn; background = theme.warnSoft; break;
            case "working": case "pending": case "queued": color = theme.onAccentSoft; background = theme.accentSoft; break;
            default: color = theme.muted; background = theme.surfaceAlt;
        }
        return ui.pill(statusLabel(status), color, background);
    }

    private String statusLabel(String status) {
        if (status == null) return "未知";
        switch (status) {
            case "queued": return "排队中";
            case "pending": return "等待中";
            case "working": return "执行中";
            case "paused": return "已暂停";
            case "done": return "已完成";
            case "failed": return "失败";
            case "cancelled": return "已取消";
            default: return status;
        }
    }

    /* ---------------------------------------------------------------- composer */

    private EditText draft;

    private void buildComposer() {
        Ui.clear(composerBar);
        composerBar.setBackgroundColor(theme.bg);
        int inset = ui.dp(Math.max(12, (getResources().getConfiguration().screenWidthDp - 680) / 2));
        composerBar.setPadding(inset, ui.dp(8), inset, ui.dp(12));
        final boolean steering = screen.equals("job") && liveRunning;
        LinearLayout box = ui.row();
        box.setGravity(Gravity.BOTTOM);
        box.setPaddingRelative(ui.dp(steering ? 18 : 4), ui.dp(5), ui.dp(5), ui.dp(5));
        box.setBackground(ui.shape(theme.surfaceAlt, 0, 29));
        EditText input = new EditText(ui.context);
        draft = input;
        updateChatContext();
        if (!steering) box.addView(ui.icon(R.drawable.ic_add, "发送选项", v -> showChatOptions(input)));
        input.setHint(steering ? "补充指令…" : "给鲁班发消息");
        input.setHintTextColor(theme.muted);
        input.setTextColor(theme.text);
        input.setTextSize(TypedValue.COMPLEX_UNIT_PX, ui.sp(16));
        input.setBackground(null);
        input.setPaddingRelative(ui.dp(3), ui.dp(10), ui.dp(8), ui.dp(10));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setMinHeight(ui.dp(48));
        input.setMaxLines(5);
        input.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        // A new job may not have a session yet. Never share its draft with a new task.
        String steerKey = "steer:" + nodeId + ":" + jobId;
        boolean leftover = !steering && screen.equals("job") && !prefs.getString(steerKey, "").isEmpty();
        final String draftKey = steering || leftover ? steerKey : "draft:" + nodeId + ":" + project + ":" + sessionId;
        input.setTag(draftKey);
        input.setText(prefs.getString(draftKey, ""));
        input.setSelection(input.length());
        box.addView(input, new LinearLayout.LayoutParams(0, -2, 1f));
        ImageButton send = roundAction(R.drawable.ic_send, steering ? "发送补充指令" : "发送", v -> {
            // A tap on the old button must never submit a replacement when a poll finishes.
            if (draft != input || !v.isEnabled()) return;
            if (steering) sendSteer(draftKey);
            else if (leftover && input.length() > 0) confirmNextTurn(input);
            else sendDraft();
        });
        if (steering) {
            cancelButton = roundAction(R.drawable.ic_stop, "停止任务", v -> {
                if (draft == input && canStop && liveRunning) cancelJob();
            });
            cancelButton.setVisibility(canStop ? View.VISIBLE : View.GONE);
            box.addView(cancelButton);
            steerSend = send;
            steerHint = ui.note("");
            steerHint.setPadding(ui.dp(6), 0, 0, ui.dp(4));
            composerBar.addView(steerHint);
        }
        box.addView(send);
        composerBar.addView(box);
        Runnable update = () -> {
            if (steering) updateSteerButton();
            else {
                setSendReady(send, input);
                if (starters != null) starters.setVisibility(input.length() == 0 ? View.VISIBLE : View.GONE);
            }
        };
        input.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                if (draft != input) return;
                prefs.edit().putString(draftKey, s.toString()).apply();
                update.run();
            }
            public void afterTextChanged(Editable value) {}
        });
        update.run();
        showSubmissionGuard(input);
    }

    private ImageButton roundAction(int icon, String label, View.OnClickListener click) {
        ImageButton button = ui.icon(icon, label, click);
        boolean stop = icon == R.drawable.ic_stop;
        button.setImageTintList(ColorStateList.valueOf(stop ? theme.danger : theme.onAccent));
        button.setBackground(ui.ripple(new android.graphics.drawable.InsetDrawable(
                ui.shape(stop ? theme.dangerSoft : theme.accent, 0, 24), ui.dp(3))));
        return button;
    }

    private void setSendReady(ImageButton send, EditText input) {
        boolean ready = !submitting() && !prefs.getBoolean("submission_pending", false)
                && (!liveRunning || steerWait.isEmpty()) && !input.getText().toString().trim().isEmpty();
        send.setEnabled(ready);
        send.setAlpha(ready ? 1f : .32f);
    }

    private void showChatOptions(EditText input) {
        if (draft != input || liveRunning || submitting()) return;
        ui.dialog()
                .setTitle("下一轮的权限")
                .setSingleChoiceItems(MODE_LABELS, indexOf(MODES, mode), (dialog, which) -> {
                    dialog.dismiss();
                    if (draft != input || liveRunning) return;
                    mode = MODES[which];
                    updateChatContext();
                })
                .setNeutralButton("切换工作区", (d, w) -> chooseProject())
                .setNegativeButton("关闭", null).show();
    }

    private void showSubmissionGuard(EditText input) {
        // Reopening the page while the previous Activity's POST is outstanding
        // must not leave a stale lock or an already-delivered draft on screen.
        if (submitting()) {
            main.postDelayed(() -> {
                if (!isDestroyed() && draft == input) {
                    if (submitting()) showSubmissionGuard(input); else buildComposer();
                }
            }, 500);
            return;
        }
        String notice = prefs.getString("submit_notice", "");
        if (prefs.getBoolean("submission_pending", false) && notice.isEmpty()) {
            notice = "上次发送结果未知，请先核对任务和对话记录，勿重复发送。";
        }
        if (!notice.isEmpty()) composerBar.addView(ui.note(notice));
        if (prefs.getBoolean("submission_pending", false) || !notice.isEmpty()) {
            composerBar.addView(ui.outlineButton("查看任务，核对后解锁发送", v -> {
                if (submitting()) { toast("提交仍在进行中"); return; }
                ui.dialog().setTitle("先核对原任务")
                    .setMessage("网络错误不代表服务器未收到。请在任务列表确认，避免重复执行。草稿会保留。")
                    .setPositiveButton("查看任务", (d, w) -> showJobs())
                    .setNeutralButton("已核对，解锁", (d, w) -> {
                        prefs.edit().putBoolean("submission_pending", false).remove("submit_notice").apply();
                        buildComposer();
                    }).setNegativeButton("取消", null).show();
            }));
        }
    }

    private void updateSteerButton() {
        setSendReady(steerSend, draft);
        steerSend.setVisibility(canStop && draft.length() == 0 ? View.GONE : View.VISIBLE);
        steerHint.setText(submitting() ? "正在发送…" : steerWait);
        steerHint.setVisibility(steerHint.length() == 0 ? View.GONE : View.VISIBLE);
    }

    private void confirmNextTurn(EditText input) {
        if (submitting() || prefs.getBoolean("submission_pending", false)) {
            toast("请先核对上次发送结果"); return;
        }
        ui.dialog().setTitle("原任务已停止执行")
                .setMessage(sessionId.isEmpty() ? "这条补充尚未发送。要作为新任务发送吗？" : "这条补充尚未发送。要在原会话中开始下一轮吗？")
                .setPositiveButton("发送", (d, w) -> { if (draft == input) sendDraft(); })
                .setNegativeButton("保留草稿", null).show();
    }

    private void sendSteer(String draftKey) {
        if (!screen.equals("job") || !liveRunning || !steerWait.isEmpty() || background) return;
        if (submitting() || prefs.getBoolean("submission_pending", false)) return;
        final String id = jobId, node = nodeId;
        final String original = draft.getText().toString();
        final String text = original.trim();
        if (id.isEmpty() || node.isEmpty() || text.isEmpty()) return;
        if (text.length() > 8000) { toast("补充指令不能超过 8000 字"); return; }
        if (!prefs.edit().putBoolean("submission_pending", true).remove("submit_notice").commit()) {
            toast("无法保存发送状态，请重试"); return;
        }
        submissions.add(prefs);
        updateSteerButton();
        final Api client = api;
        final int generation = pageGeneration;
        mutations.execute(() -> {
            requestPage.set(generation);
            try {
                String inputId = client.steer(node, id, text);
                SharedPreferences.Editor saved = prefs.edit().putBoolean("submission_pending", false);
                if (original.equals(prefs.getString(draftKey, ""))) saved.remove(draftKey);
                saved.commit();
                postResult(() -> {
                    boolean following = nearBottom();
                    showSteer(inputId, text);
                    if (liveRunning) {
                        if (original.contentEquals(draft.getText())) draft.setText("");
                        updateSteerButton();
                    } else buildComposer();
                    if (following) followTail();
                    toast("补充指令已发给原任务");
                });
            } catch (Exception error) {
                boolean refused = error instanceof Api.Failure && ((Api.Failure) error).refusedInput();
                if (refused) prefs.edit().putBoolean("submission_pending", false).commit();
                else prefs.edit().putString("submit_notice", "补充发送结果未知，请核对原任务和对话记录，不会自动重发。").commit();
                postResult(() -> {
                    toast(refused && ((Api.Failure) error).status == 409
                            ? "原任务暂时无法接收补充，已保留输入" : messageOf(error));
                    buildComposer();
                });
            } finally {
                submissions.remove(prefs);
                requestPage.remove();
            }
        });
    }

    private static int indexOf(String[] values, String value) {
        for (int i = 0; i < values.length; i++) if (values[i].equals(value)) return i;
        return 0;
    }

    private void sendDraft() {
        if (draft == null) return;
        String instruction = draft.getText().toString().trim();
        if (instruction.isEmpty()) return;
        if (nodeId.isEmpty()) {
            toast("先选择一台设备");
            return;
        }
        if (submitting() || prefs.getBoolean("submission_pending", false)) {
            toast("提交结果尚未核对，请勿重复发送"); return;
        }
        if (screen.equals("job") && liveRunning) return; // Only sendSteer may write during a run.
        hideKeyboard();
        Machine machine = currentMachine();
        if (machine != null && !machine.online) {
            toast("电脑离线，恢复连接后可以继续派活");
            return;
        }
        // A workspace is served by its own registration; route there, not to
        // whichever instance happened to answer the device list.
        if (machine != null && sessionId.isEmpty() && !project.isEmpty()) nodeId = machine.servingNode(project);
        final String target = sessionId, projectId = project, node = nodeId, name = nodeName;
        final String requestedMode = mode;
        final String draftKey = (String) draft.getTag();
        final Api client = api;
        final int generation = pageGeneration;
        saveActive();
        // Persist the uncertainty marker BEFORE making a request, including process death.
        if (!prefs.edit().putBoolean("submission_pending", true).remove("submit_notice").commit()) {
            toast("无法保存提交状态，请重试"); return;
        }
        submissions.add(prefs);
        // Keep the conversation and navigation visible while waiting for a receipt.
        // This temporary row is not part of the cached transcript or a new session.
        if (screen.equals("sessions")) {
            Ui.clear(list);
            list.setGravity(Gravity.TOP);
        }
        pollToken++; // A late history sync must not replace this pending turn.
        LinearLayout pending = ui.column();
        pending.addView(userBubble(instruction, false));
        pending.addView(ChatReply.pending(ui, "正在发送…"));
        list.addView(pending);
        draft = null;
        Ui.clear(composerBar);
        followTail();
        observeSubmission();
        mutations.execute(() -> {
            requestPage.set(generation);
            try {
                JSONObject reply = client.submit(node, instruction, projectId, requestedMode, target);
                String id = reply.optString("job_id");
                String sid = reply.optString("session_id", target);
                if (id.isEmpty()) throw new IllegalStateException("服务端未返回任务 ID，请核对任务列表");
                prefs.edit().putString("active_node", node).putString("active_name", name)
                        .putString("active_project", projectId).putString("active_session", sid)
                        .putString("active_job", id).putString("instruction:" + id, instruction).putBoolean("submission_pending", false)
                        .remove("submit_notice").commit();
                if (prefs.getString(draftKey, "").trim().equals(instruction)) prefs.edit().remove(draftKey).commit();
                postResult(() -> {
                    sessionId = sid;
                    jobOwner.put(id, node);
                    openJob(id);
                });
            } catch (Exception error) {
                prefs.edit().putString("submit_notice", "提交结果未知：" + messageOf(error) + "。请先核对任务列表。").commit();
                postResult(() -> {
                    list.removeView(pending);
                    toast(messageOf(error));
                    if (screen.equals("sessions")) loadSessions();
                    else buildComposer();
                });
            } finally {
                submissions.remove(prefs);
                requestPage.remove();
            }
        });
    }

    private void hideKeyboard() {
        InputMethodManager manager = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (manager != null && getCurrentFocus() != null) {
            manager.hideSoftInputFromWindow(getCurrentFocus().getWindowToken(), 0);
        }
    }

    /* ---------------------------------------------------------------- settings */

    private void showSettings(int position) {
        beginPage("settings");
        buildNav();
        Ui.clear(composerBar);
        header("设置", "外观、账户与连接", null);

        LinearLayout content = ui.column();

        LinearLayout appearance = ui.card();
        appearance.addView(ui.section("外观", R.drawable.ic_palette));
        appearance.addView(ui.segments(new String[]{"浅色", "深色"}, theme.dark ? 1 : 0,
                index -> setDark(index == 1)));
        appearance.addView(ui.label("主题配色"));
        appearance.addView(ui.palettePicker(Theme.paletteOf(settings), this::setPalette));
        appearance.addView(ui.label("文字大小"));
        float[] values = {1f, 1.15f, 1.3f};
        int size = ui.scale >= 1.23f ? 2 : ui.scale >= 1.08f ? 1 : 0;
        appearance.addView(ui.segments(new String[]{"标准", "大", "特大"}, size,
                index -> setScale(values[index])));
        content.addView(appearance);

        content.addView(modelCard());

        LinearLayout account = ui.card();
        account.addView(ui.section("账户", R.drawable.ic_person));
        account.addView(keyValue("邮箱", email.isEmpty() ? "—" : email));
        account.addView(keyValue("中继", api.base()));
        account.addView(keyValue("设备", machines.size() + " 台电脑"));
        TextView logout = ui.outlineButton("退出登录", v -> logout());
        LinearLayout.LayoutParams logoutParams = new LinearLayout.LayoutParams(-1, -2);
        logoutParams.topMargin = ui.dp(12);
        account.addView(logout, logoutParams);
        content.addView(account);

        LinearLayout about = ui.card();
        about.addView(ui.section("关于", R.drawable.ic_info));
        about.addView(keyValue("应用", "luban 原生 " + versionName()));
        about.addView(ui.note("本应用直接调用中继 REST API；WebView 版（luban 遥控）仍然保留。"));
        content.addView(about);

        setBody(content, position);
    }

    /**
     * The model card mirrors the desktop/web selector: which model the computer
     * is on, and — for models that support it — the reasoning effort. Jobs
     * snapshot the model when they start, so switching here only affects the
     * next task.
     */
    private LinearLayout modelCard() {
        LinearLayout card = ui.card();
        card.addView(ui.section("模型", R.drawable.ic_spark));
        LinearLayout body = ui.column();
        card.addView(body);
        Machine machine = currentMachine();
        if (machine == null) {
            body.addView(ui.note("还没有选择电脑。"));
            return card;
        }
        if (!machine.online) {
            body.addView(ui.note(machine.name + " 离线，恢复连接后才能切换模型。"));
            return card;
        }
        final String node = sessionId.isEmpty() && !project.isEmpty() ? machine.servingNode(project) : nodeId;
        body.addView(ui.loading("正在读取模型…"));
        runIo(() -> {
            try {
                JSONObject info = api.nodeInfo(node);
                postResult(() -> renderModel(body, node, info));
            } catch (Exception error) {
                postResult(() -> {
                    Ui.clear(body);
                    body.addView(ui.note("读取失败：" + messageOf(error)));
                });
            }
        });
        return card;
    }

    private void renderModel(LinearLayout body, String node, JSONObject info) {
        Ui.clear(body);
        String name = info.optString("model", info.optString("model_id", ""));
        String effort = info.isNull("reasoning_effort") ? "" : info.optString("reasoning_effort", "");
        String provider = info.optString("provider", "");
        body.addView(keyValue("当前", name + (effort.isEmpty() ? "" : " · " + effort)));
        if (!provider.isEmpty()) body.addView(keyValue("提供方", provider));
        if ("codex".equals(provider)) {
            LinearLayout quota = ui.column();
            body.addView(quota);
            loadCodexQuota(quota, node);
            body.addView(ui.outlineButton("刷新额度", v -> loadCodexQuota(quota, node)));
        }
        final JSONArray models = info.optJSONArray("models");
        if (models == null || models.length() == 0) {
            body.addView(ui.note("这台电脑没有可切换的模型。"));
            return;
        }
        TextView change = ui.outlineButton("切换模型", v ->
                chooseModel(node, models, info.optString("model_id", ""), () -> showSettings(scroll.getScrollY())));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = ui.dp(10);
        body.addView(change, params);
    }

    private void loadCodexQuota(LinearLayout body, String node) {
        Ui.clear(body);
        View loading = ui.loading("正在读取 Codex 额度…");
        body.addView(loading);
        runIo(() -> {
            try {
                JSONObject result = api.get("/api/codex/quota", node);
                postResult(() -> {
                    if (loading.getParent() != body) return;
                    Ui.clear(body);
                    String error = result.optString("error", "");
                    if (!error.isEmpty()) {
                        body.addView(ui.note("Codex 额度读取失败：" + Ui.join(" · ", error, result.optString("hint", ""))));
                        return;
                    }
                    JSONArray windows = result.optJSONArray("windows");
                    if (windows == null || windows.length() == 0) {
                        body.addView(ui.note("电脑端未返回 Codex 额度。"));
                        return;
                    }
                    body.addView(ui.label("Codex 额度"));
                    for (int i = 0; i < windows.length(); i++) {
                        JSONObject window = windows.optJSONObject(i);
                        if (window == null) continue;
                        double remaining = window.optDouble("remaining");
                        if (!Double.isFinite(remaining)) continue;
                        long reset = window.optLong("resetsAt", 0);
                        String value = String.format(Locale.getDefault(), "剩余 %.1f%%", remaining);
                        if (reset > 0) value += " · " + java.text.DateFormat.getDateTimeInstance(
                                java.text.DateFormat.SHORT, java.text.DateFormat.SHORT).format(new Date(reset * 1000L)) + " 重置";
                        body.addView(keyValue(window.optString("label", "额度"), value));
                    }
                });
            } catch (Exception error) {
                postResult(() -> {
                    if (loading.getParent() != body) return;
                    Ui.clear(body);
                    body.addView(ui.note("Codex 额度读取失败：" + (error instanceof Api.Failure
                            && ((Api.Failure) error).status == 404 ? "当前电脑版本不支持额度查询，请更新 luban。" : messageOf(error))));
                });
            }
        });
    }

    private void chooseModel(String node, JSONArray models, String currentId, Runnable done) {
        final String[] labels = new String[models.length()];
        for (int i = 0; i < models.length(); i++) {
            JSONObject item = models.optJSONObject(i);
            if (item == null) { labels[i] = "—"; continue; }
            String label = item.optString("name", item.optString("id", "—"));
            if (item.optString("id").equals(currentId)) label = label + "（当前）";
            labels[i] = label;
        }
        ui.dialog().setTitle("选择模型").setItems(labels, (dialog, which) -> {
            JSONObject item = models.optJSONObject(which);
            if (item == null) return;
            final String id = item.optString("id");
            JSONArray efforts = item.optJSONArray("reasoning_efforts");
            if (efforts == null || efforts.length() == 0) { switchModel(node, id, null, done); return; }
            String[] effortLabels = new String[efforts.length() + 1];
            effortLabels[0] = "默认";
            for (int i = 0; i < efforts.length(); i++) effortLabels[i + 1] = efforts.optString(i);
            ui.dialog().setTitle("推理强度")
                    .setItems(effortLabels, (inner, choice) ->
                            switchModel(node, id, choice == 0 ? null : effortLabels[choice], done))
                    .setNegativeButton("取消", null).show();
        }).setNegativeButton("取消", null).show();
    }

    private void switchModel(String node, String id, String effort, Runnable done) {
        final Api client = api;
        mutate(() -> {
            client.setModel(node, id, effort);
            if (!id.equals(client.nodeInfo(node).optString("model_id")))
                throw new IllegalStateException("执行节点未确认切换，请重试");
        }, () -> {
            toast("已切换模型，下一个任务生效");
            if (done != null) done.run();
        });
    }

    private View keyValue(String key, String value) {
        LinearLayout row = ui.row();
        row.setPadding(0, ui.dp(4), 0, ui.dp(6));
        TextView label = ui.note(key);
        label.setLayoutParams(new LinearLayout.LayoutParams(ui.dp(72), -2));
        TextView detail = ui.text(value, 15, theme.text, false);
        detail.setSingleLine(true);
        detail.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        row.addView(label);
        row.addView(detail, new LinearLayout.LayoutParams(0, -2, 1f));
        return row;
    }

    private void setDark(boolean dark) {
        settings.edit().putBoolean(Theme.PREF_DARK, dark).apply();
        applyTheme();
    }

    private void setPalette(Theme.Palette palette) {
        settings.edit().putString(Theme.PREF_PALETTE, palette.id).apply();
        applyTheme();
    }

    private void setScale(float scale) {
        settings.edit().putString(Theme.PREF_SCALE, String.valueOf(scale)).apply();
        applyTheme();
    }

    private void logout() {
        ui.dialog().setTitle("退出登录？")
                .setMessage("将清除本机配对密钥、草稿、任务选择和离线缓存，不会撤销电脑授权或停止任务。若有发送结果未知的指令，请先核对。")
                .setPositiveButton("退出登录", (dialog, which) -> {
                    Api client = api;
                    leaveAccount("已在本机退出登录");
                    mutations.execute(() -> {
                        try { client.logout(); } catch (Exception ignored) { /* Locally signed out even when offline. */ }
                    });
                }).setNegativeButton("取消", null).show();
    }

    private String versionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception ignored) {
            return "1.0.0";
        }
    }

    /* ----------------------------------------------------------------- helpers */

    private String messageOf(Exception error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) message = error.getClass().getSimpleName();
        if (error instanceof Api.Failure && ((Api.Failure) error).needsLogin()) {
            return "登录已过期，请重新登录";
        }
        return message;
    }

    private String relative(long epochSeconds) {
        if (epochSeconds <= 0) return "";
        long delta = System.currentTimeMillis() / 1000 - epochSeconds;
        if (delta < 60) return "刚刚";
        if (delta < 3600) return (delta / 60) + " 分钟前";
        if (delta < 86400) return (delta / 3600) + " 小时前";
        return (delta / 86400) + " 天前";
    }
}
