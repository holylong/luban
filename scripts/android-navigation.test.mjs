import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('../apps/android-native/app/src/main/java/dev/luban/app/MainActivity.java', import.meta.url), 'utf8');
/** @param {string} name */
const method = name => {
  const marker = new RegExp(`private [A-Za-z][\\w.<>\\[\\]]* ${name}\\(`).exec(source);
  assert.ok(marker, `method ${name} not found`);
  const start = marker.index;
  const end = source.indexOf('\n    private ', start + 1);
  return source.slice(start, end < 0 ? undefined : end);
};
test('jobs retain history and recover without submitting replacements', () => {
  assert.match(method('openJob'), /appendHistory/);
  assert.match(method('openJob'), /baseline/);
  assert.match(method('resumeJob'), /client.resume\(node, id\)/);
  assert.doesNotMatch(method('resumeJob'), /\.submit\(/);
  assert.match(method('sendDraft'), /mutations.execute/);
  assert.match(method('sendDraft'), /submission_pending/);
  assert.match(method('sendDraft'), /instruction:/);
  assert.match(method('restoreActive'), /openJob\(jobId\)/);
  assert.doesNotMatch(source, /io.shutdownNow\(/);
});
test('prompts are rendered and background polling is client-only', () => {
  assert.match(method('renderInteractions'), /client.decide/);
  assert.match(method('renderInteractions'), /client.answer/);
  assert.match(method('renderInteractions'), /modelConsent \? "同意本进程使用" : "允许本次"/);
  assert.match(source, /private String mode = "personal";/);
  assert.match(source, /MODES = \{"personal", "edits", "agent", "read"\}/);
  assert.match(method('sendDraft'), /requestedMode = mode;[\s\S]*client.submit\(node, instruction, projectId, requestedMode, target\)/);
  assert.match(source, /onStop\(\)[\s\S]*?background = true/);
  assert.doesNotMatch(source.slice(source.indexOf('onStop()'), source.indexOf('private void saveActive')), /\.cancel\(/);
});
test('foreground recovery reloads history and reports offline without cancelling work', () => {
  const resume = source.slice(source.indexOf('onResume()'), source.indexOf('private void observeSubmission'));
  assert.match(resume, /openJob\(jobId\)/);
  assert.ok(resume.indexOf('background = false') < resume.indexOf('observeSubmission()'));
  assert.match(method('pollJob'), /电脑端任务不会因此取消/);
});
test('chat moves navigation and pending prompts into a drawer without leaving the page', () => {
  const drawer = readFileSync(new URL('../apps/android-native/app/src/main/java/dev/luban/app/ChatDrawer.java', import.meta.url), 'utf8');
  assert.match(method('buildNav'), /if \(isChat\(\)\)[\s\S]*navBar.setVisibility\(View.GONE\)[\s\S]*updateChatBadge\(\);\s*return;/);
  assert.match(method('chatHeader'), /showChatDrawer\(\)[\s\S]*showOperations\(\)[\s\S]*loadSessions\(\)/);
  assert.match(method('updateChatBadge'), /chatDrawer.pending\(pendingInteractions\)/);
  for (const target of ['devices', 'jobs', 'settings', 'workspace']) assert.ok(drawer.includes(`"${target}"`));
  assert.match(drawer, /search.addTextChangedListener[\s\S]*contains\(query\)/);
  const history = method('showChatDrawer');
  assert.doesNotMatch(history, /beginPage\(|pollToken|buildComposer\(|client.cancel\(/);
  assert.match(history, /if \(chatDrawer != drawer\) return/);
  assert.match(method('beginPage'), /chatDrawer.dismiss\(\)/);
});

test('dialogs and fields use the same local Material 3 palette as the session list', () => {
  const root = new URL('../apps/android-native/app/src/main/', import.meta.url);
  const ui = readFileSync(new URL('java/dev/luban/app/Ui.java', root), 'utf8');
  const theme = readFileSync(new URL('java/dev/luban/app/Theme.java', root), 'utf8');
  assert.match(ui, /context = Theme.themedContext\(base, prefs\);[\s\S]*new Theme\(context\)/);
  assert.match(theme, /PREF_DARK[\s\S]*UI_MODE_NIGHT_YES[\s\S]*UI_MODE_NIGHT_NO[\s\S]*applyOverrideConfiguration/);
  assert.match(ui, /new MaterialAlertDialogBuilder\(context\)/);
  assert.match(ui, /new TextInputLayout\(context\)/);
  assert.match(method('showWorkspaceDialog'), /ui\.dialog\(\)[\s\S]*sessionScroll\.setBackgroundColor\(theme\.surface\)/);
  assert.match(method('confirmDeleteSession'), /ui\.dialog\(\)/);
  assert.doesNotMatch(source, /new AlertDialog\.Builder\(this/);
});

test('the Material navigation badge clears and the selected destination follows the actual page', () => {
  assert.match(method('buildNav'), /findItem\(selected\).setChecked\(true\)/);
  assert.match(method('buildNav'), /getOrCreateBadge\(R.id.jobs\)[\s\S]*setNumber\(pendingInteractions\)/);
  assert.match(method('buildNav'), /removeBadge\(R.id.jobs\)/);
  assert.match(method('showLogin'), /navBar.setVisibility\(View.GONE\)/);
});

test('a new chat and starter do not submit, clear another draft, or wait for history', () => {
  const fresh = method('loadSessions');
  assert.match(fresh, /sessionId = "";\s*jobId = "";/);
  assert.match(fresh, /chatHeader\([\s\S]*buildComposer\(\)/);
  assert.doesNotMatch(fresh, /api.sessions\(|\.submit\(/);
  assert.match(method('starter'), /draft.length\(\) > 0[\s\S]*draft.setText\(prompt\)/);
  assert.doesNotMatch(method('starter'), /sendDraft\(|submit\(/);
});
test('async results are guarded against page changes and destruction', () => {
  assert.match(method('postResult'), /generation == pageGeneration/);
  assert.match(method('postResult'), /!isDestroyed\(\)/);
  assert.doesNotMatch(source, /\b(?:io|historyIo)\.execute\(/);
  assert.equal((source.match(/executor\.execute\(/g) || []).length, 1);
  assert.match(source, /executor\.execute\(\(\) -> \{\s*if \(generation != pageGeneration\) return;\s*requestPage\.set\(generation\)/);
  assert.equal((source.match(/main.post\(/g) || []).length, 1);
  for (const name of ['showDevices', 'showJobs', 'showSettings', 'loadSessions', 'openSession', 'openJob']) {
    assert.match(method(name), /beginPage\(/);
  }
});
test('polling stops before submitting another obsolete request', () => {
  assert.match(method('pollJob'), /if \(token != pollToken \|\| isDestroyed\(\) \|\| background \|\| !liveRunning\) return/);
});
test('a live job keeps polling until its own status says it finished', () => {
  const poll = method('pollJob');
  // Re-arming inside `finally` keeps the loop alive when an answer is failed or dropped.
  assert.match(poll, /finally \{[\s\S]*?main\.postDelayed\(\(\) -> pollJob\(/);
  // `events.complete` only reports that the replay buffer covered `since`.
  assert.match(poll, /boolean complete = job\.optString\("status"\)\.matches\("done\|failed\|cancelled\|paused"\)/);
  assert.doesNotMatch(poll, /optBoolean\("complete"\)/);
});
test('one inline reply owns progress, avatars, and the final answer without copying the clock', () => {
  const reply = readFileSync(new URL('../apps/android-native/app/src/main/java/dev/luban/app/ChatReply.java', import.meta.url), 'utf8');
  assert.match(method('userBubble'), /row.addView\(ui.myAvatar\(email\)\)/);
  assert.match(reply, /author.addView\(ui.assistantAvatar\(\)\)/);
  assert.match(method('sendDraft'), /pending.addView\(userBubble[\s\S]*pending.addView\(ChatReply.pending/);
  assert.match(method('openJob'), /stream.addView\(liveInputs\)[\s\S]*playback.reply\(ui\)[\s\S]*stream.addView\(output\)/);
  const state = readFileSync(new URL('../apps/android-native/app/src/main/java/dev/luban/app/JobPlayback.java', import.meta.url), 'utf8');
  assert.match(state, /ChatReply.pending\(ui, progress\)[\s\S]*reply.update\(answer, failure, complete\)/);
  assert.match(method('pollJob'), /output.update\(answer, failure, complete\)[\s\S]*output.received\(job, prompt\)[\s\S]*output.disconnected/);
  assert.doesNotMatch(method('pollJob'), /正在工作|new ChatReply/);
  assert.match(reply, /newPlainText\("鲁班", original\)/);
  assert.match(reply, /if \(complete && progress != null\)[\s\S]*removeCallbacks\(tick\)/);
  assert.match(reply, /onDetachedFromWindow\(\)[\s\S]*removeCallbacks\(tick\)/);
});

test('terminal snapshots show actionable prompts even without a new event, but have no job inbox', () => {
  assert.match(method('openSession'), /new TerminalWatch\(node, workspace, id\)/);
  const terminal = source.slice(source.indexOf('private final class TerminalWatch'), source.indexOf('private View userBubble'));
  assert.match(terminal, /token != pollToken \|\| background[\s\S]*api.session\(node, workspace, id, previous\)/);
  assert.match(terminal, /status = attachInteractions\(stream\)/);
  assert.match(terminal, /operations.resetReplay\(\)[\s\S]*\n            \}\n[\s\S]*live.optJSONArray\("questions"\)[\s\S]*showInteractions\(status, id, approvals, questions, ""\)[\s\S]*output.received\(live, prompt\)/);
  assert.match(terminal, /watchingTerminal = false;[\s\S]*Ui.clear\(interactions\)[\s\S]*setPendingInteractions\(0\)/);
  assert.match(method('mutate'), /if \(!watchingTerminal\) buildComposer\(\)/);
  assert.doesNotMatch(terminal, /\.steer\(|\.submit\(|\.cancel\(/);
});

test('detail screens have separate back destinations and mode changes preserve drafts', () => {
  assert.match(source, /screen.equals\("job"\)\) \{ showJobs\(\)/);
  assert.match(source, /screen.equals\("transcript"\)/);
  assert.match(method('showChatOptions'), /draft != input[\s\S]*mode = MODES\[which\]/);
  assert.doesNotMatch(method('showChatOptions'), /buildComposer\(|draft.setText\(/);
});

test('one workspace belongs to the computer, so any live instance can serve it', () => {
  for (const name of ['openWorkspace', 'sendDraft', 'loadMachineSessions']) {
    assert.match(method(name), /servingNode\(/, `${name} must route through the machine, not one registration`);
  }
  assert.doesNotMatch(method('openWorkspace'), /nodeId = route\.nodeId/);
  assert.match(method('sendDraft'), /电脑离线/);
});

test('workspace activity is live, machine-scoped and does not rebuild the page on a heartbeat', () => {
  const start = method('watchWorkspaces');
  const poll = method('pollWorkspaceRuns');
  const history = method('loadMachineSessions');
  assert.match(start, /background[\s\S]*!machine\.online[\s\S]*for \(RelayNode member : machine.members\)[\s\S]*if \(member.online\) pollWorkspaceRuns/);
  assert.match(poll, /!watch\.active\(\)[\s\S]*runningSessions\(member.id\)[\s\S]*addJobs\([\s\S]*watch\.display\(\)/);
  assert.match(poll, /main\.postDelayed\(\(\) -> pollWorkspaceRuns\([\s\S]*watch\.picker == null\) loadMachineSessions/);
  assert.doesNotMatch(poll, /client\.sessions\(/);
  assert.match(history, /watch\.loading[\s\S]*requested\.changed\([\s\S]*runIo\(historyIo,[\s\S]*client\.sessions[\s\S]*watch\.sources\.page\(/);
  assert.doesNotMatch(poll + history + method('displayWorkspaceRuns'), /showMachine\(|setBody\(|openMachine\(/);
  assert.match(method('openMachine'), /workspaceRuns = new WorkspaceRuns\(\)/);
  assert.match(method('openWorkspace'), /workspaceRuns.owner\([\s\S]*openLiveSession/);
  assert.doesNotMatch(method('workspaceSessionRow') + method('openWorkspace'), /session.optBoolean\("running"/);
});

test('native workspace time changes re-order existing cards even on an idle heartbeat', () => {
  assert.match(method('workspaceNames'), /ordered\(machine.routes, cachedWorkspaceTimes\(machine\)\)/);
  assert.match(method('showMachine'), /cachedWorkspaceTimes\(machine\)[\s\S]*ordered\(machine.routes, workspaceTimes\)/);
  assert.match(method('workspaceTimeKey'), /machine\.id[\s\S]*project/);
  assert.match(method('loadMachineSessions'), /latestMillis\(sessions\)[\s\S]*storeWorkspacePage\(/);
  assert.match(method('confirmDeleteSession'), /storeWorkspacePage\([\s\S]*latestMillis\(kept\)/);
  assert.match(method('storeWorkspacePage'), /workspaceTimes.put\(project, latest\)[\s\S]*displayWorkspaceRuns\(machine, workspaceRuns\)/);
  assert.doesNotMatch(method('storeWorkspacePage'), /setBody\(|showMachine\(|beginPage\(/);
});

test('the local palette survives account resets independently of night mode and text size', () => {
  assert.match(method('showSettings'), /palettePicker\(Theme.paletteOf\(settings\), this::setPalette\)/);
  assert.match(method('setPalette'), /putString\(Theme.PREF_PALETTE, palette.id\).apply\(\)[\s\S]*applyTheme\(\)/);
  assert.match(method('publicSettings'), /PREF_DARK[\s\S]*PREF_PALETTE[\s\S]*PREF_SCALE/);
});

test('both chat workspace pickers use the live order for display and selection without interrupting chat', () => {
  const picker = method('chooseProject');
  assert.match(method('chatHeader'), /chooseProject\(\)/);
  assert.match(method('showChatDrawer'), /"workspace"\)\) chooseProject\(\)/);
  assert.match(picker, /cachedWorkspaceTimes\(machine\)[\s\S]*routes = next\.ordered\(machine.routes, latest\)[\s\S]*runs\.badge\(route.project\)[\s\S]*route.path/);
  assert.match(picker, /openWorkspace\(machine, projects.getItem\(which\), null\)[\s\S]*setOnDismissListener[\s\S]*watchWorkspaces\(machine, picker, projects::display\)/);
  assert.doesNotMatch(picker, /beginPage\(|pollToken\+\+|client\.sessions\(/);
  assert.match(method('beginPage'), /projectPicker\.dismiss\(\)/);
});

test('an unreachable session is readable and retryable instead of a dead end', () => {
  assert.match(method('openSession'), /offlineTranscript\(/);
  assert.match(method('offlineTranscript'), /openSession\(id, title, project\)/);
  assert.match(method('openSession'), /machineReachable\(\)/);
});

test('the job list is one queue for the whole computer and can be cancelled', () => {
  assert.match(method('showJobs'), /pollJobs\(pollToken, nodeIds/);
  assert.match(method('pollJobs'), /fetchJobs\(nodeIds, true\)/);
  assert.match(source, /fetchJobs\(List<String> nodeIds, boolean preserveOnFailure\)[\s\S]*?for \(String node : nodeIds\)/);
  assert.match(method('openJob'), /jobOwner\.get\(id\)/);
  assert.match(method('cancelJob'), /client\.cancel\(node, id\)/);
  assert.match(method('pollJob'), /cancelButton/);
});

test('a running session opens its live stream instead of a frozen transcript', () => {
  assert.match(source, /openLiveSession\(id, label, work\)/);
  assert.match(method('openLiveSession'), /queued\|pending\|working/);
  assert.match(method('openLiveSession'), /openJob\(job\)/);
});

test('returning to a conversation paints before network and never reuses permission to send', () => {
  const live = method('openLiveSession');
  assert.match(live, /showCachedSession\([\s\S]*runIo\([\s\S]*fetchJobs\(/);
  const session = method('openSession');
  assert.match(session, /showCachedSession\([\s\S]*api.session\(node, workspace, id, snapshot\)[\s\S]*postResult\([\s\S]*buildComposer\(\)/);
  assert.doesNotMatch(method('showCachedSession'), /buildComposer|renderInteractions|\.submit\(/);
  assert.match(method('openJob'), /playbacks.get\([\s\S]*canStop = false[\s\S]*pollJob\(token, id, playback.since/);
  assert.doesNotMatch(method('openJob'), /renderInteractions\(/);
  assert.match(method('pollJob'), /token != pollToken \|\| background[\s\S]*playback.needsReplay\(job\)[\s\S]*playback.since =/);
  assert.match(method('beginPage'), /cache\(positions, readingKey, readingPosition\(\)\)/);
  assert.match(method('clearPageCaches'), /transcripts.clear\(\)[\s\S]*playbacks.clear\(\)[\s\S]*positions.clear\(\)/);
});

test('a live composer only steers the original job, and only after the agent starts', () => {
  assert.match(method('openJob'), /liveRunning = true;[\s\S]*buildComposer\(\)/);
  assert.match(method('pollJob'), /!"working"\.equals\(jobStatus\)[\s\S]*"accepts_input"/);
  assert.match(method('buildComposer'), /draft != input[\s\S]*if \(steering\) sendSteer\(draftKey\)/);
  const steer = method('sendSteer');
  assert.match(steer, /!liveRunning \|\| !steerWait\.isEmpty\(\)/);
  assert.match(steer, /final String id = jobId, node = nodeId/);
  assert.match(steer, /client\.steer\(node, id, text\)/);
  assert.doesNotMatch(steer, /\.submit\(|\.cancel\(|\.resume\(|openJob\(|servingNode\(|sendDraft\(|liveSince =/);
  assert.match(method('openSession'), /live\.optString\("jobId"\)[\s\S]*openJob\(owner\)/);
});

test('sending keeps the transcript on screen and stopping always requires confirmation', () => {
  assert.match(method('sendDraft'), /userBubble\(instruction, false\)[\s\S]*正在发送[\s\S]*client.submit/);
  assert.match(method('sendDraft'), /list.removeView\(pending\)/);
  assert.match(method('setSendReady'), /submission_pending[\s\S]*steerWait.isEmpty[\s\S]*trim\(\).isEmpty/);
  assert.match(method('buildComposer'), /draft == input && canStop && liveRunning\) cancelJob\(\)/);
  assert.match(method('cancelJob'), /setPositiveButton\("取消任务"[\s\S]*client.cancel\(node, id\)/);
  assert.match(method('updateSteerButton'), /canStop && draft.length\(\) == 0/);
});

test('input receipts and replay share an id, with drafts protected from late callbacks', () => {
  const steer = method('sendSteer');
  assert.match(steer, /submission_pending[\s\S]*\.commit\(\)[\s\S]*mutations\.execute/);
  assert.match(steer, /original\.equals\(prefs\.getString\(draftKey/);
  assert.match(steer, /refusedInput\(\)[\s\S]*submit_notice/);
  assert.match(steer, /showSteer\(inputId, text\)/);
  assert.match(method('updateLiveActivity'), /case "input":[\s\S]*showSteer\(/);
  assert.match(method('showSteer'), /playback\.inputs\.putIfAbsent\(inputId, text\) != null/);
  assert.match(method('buildComposer'), /leftover[\s\S]*confirmNextTurn\(input\)/);
});

test('approvals can be remembered and questions offer their options', () => {
  const prompts = method('renderInteractions');
  assert.match(prompts, /ui\.textButton\("本会话都允许"[\s\S]*client\.decide\(node, prompt, "always"\)/);
  assert.match(prompts, /ui\.textButton\("这个工具都允许"[\s\S]*client\.decide\(node, prompt, "tool"\)/);
  assert.doesNotMatch(prompts, /remember\.setOnClickListener/);
  assert.match(method('renderInteractions'), /once_only/);
  assert.match(method('renderInteractions'), /optJSONArray\("options"\)/);
});

test('the model can be switched from settings', () => {
  assert.match(method('showSettings'), /modelCard\(\)/);
  assert.match(method('switchModel'), /client\.setModel\(node, id, effort\)/);
  assert.match(method('chooseModel'), /reasoning_efforts/);
});

test('a cold start fetches the fleet instead of claiming zero computers', () => {
  const devices = method('showDevices');
  // Painted from an unloaded list, the header reads "0 台在线 / 共 0 台电脑" and a
  // manual refresh is the only way back.
  assert.match(devices, /if \(!devicesLoaded\) \{/);
  assert.ok(devices.indexOf('if (!devicesLoaded)') < devices.indexOf('beginPage('));
  assert.match(devices, /loadDevices\(\);\s*return;/);
  assert.match(method('loadDevices'), /devicesLoaded = true;[\s\S]*showDevices\(\)/);
  assert.match(method('showCachedDevices'), /devicesLoaded = true;/);
  // An authenticated, empty fleet means the last device may have been revoked.
  assert.doesNotMatch(method('saveNodesCache'), /if \(nodes\.isEmpty\(\)\) return;/);
  assert.match(method('saveNodesCache'), /clearActiveDevice\(\)[\s\S]*PREF_NODES_CACHE, array\.toString\(\)/);
  assert.match(method('showCachedDevices'), /offline \? loadNodesCache\(\) : Collections\.emptyList\(\)/);
});

test('retrying from the sessions tab restores the selection only after device sync', () => {
  assert.match(method('navigate'), /!devicesLoaded[\s\S]*loadDevices\(target\.equals\("sessions"\)\);\s*return;/);
  assert.match(method('loadDevices'), /api\.nodes\(\)[\s\S]*saveNodesCache\(\);\s*if \(restore\) \{\s*restoreActive\(\)/);
  assert.match(method('restoreActive'), /activeDeviceMissing\(\)[\s\S]*openSession\(sessionId, "会话", project\)/);
});

test('only a verified owner can restore private preferences and outliving submissions', () => {
  const login = method('showLogin');
  assert.match(login, /authenticate\(new Api\(address, ""\), user, secret\)/);
  assert.doesNotMatch(login, /address = DEFAULT_SERVER|serverField\.setVisibility\(View\.GONE\)/);
  assert.match(method('authenticate'), /candidate\.me\(\)[\s\S]*expected\.equals\(id\)[\s\S]*postResult\(\(\) -> enterAccount/);
  assert.match(method('enterAccount'), /PREF_SERVER[\s\S]*PREF_OWNER[\s\S]*UUID\.randomUUID\(\)[\s\S]*getSharedPreferences\(store/);
  assert.match(method('forgetAccount'), /clear\(\)[\s\S]*mutations\.execute\([\s\S]*deleteSharedPreferences\(store\)/);
  assert.match(method('leaveAccount'), /forgetAccount\(\)[\s\S]*recreate\(\)/);
  assert.doesNotMatch(source, /new Api\(api\.base\(\), api\.cookie\(\)\)/);
});

test('revocation works online too and refreshes even after a partial failure', () => {
  const card = method('machineCard');
  assert.match(card, /撤销授权/);
  assert.doesNotMatch(card, /if \(!machine\.online\)/);
  assert.match(method('confirmRemoveMachine'), /共用令牌[\s\S]*revokeMachine\(machine\)/);
  assert.match(method('revokeMachine'), /remove\(PREF_NODES_CACHE\)[\s\S]*api\.deleteDevice\(id\)[\s\S]*catch[\s\S]*loadDevices\(\)/);
});

test('tapping a computer card opens it, not only its bottom button', () => {
  assert.match(method('machineCard'), /card\.setOnClickListener\(v -> openMachine\(machine\.id\)\)/);
});

test('the job queue refreshes itself and marks a blocked task', () => {
  // A phone leaves this list open while the computer works; the status pill
  // must change without a manual refresh.
  assert.match(method('showJobs'), /pollJobs\(pollToken/);
  assert.match(method('pollJobs'), /main\.postDelayed\(\(\) -> pollJobs\(/);
  assert.match(method('pollJobs'), /screen\.equals\("jobs"\)/);
  assert.match(method('pollJobs'), /setPendingInteractions\(prompts\.total\)/);
  // An unchanged list is not redrawn, so the reader keeps their scroll position.
  assert.match(method('pollJobs'), /signature\.equals\(jobsSignatureValue\)/);
  assert.match(method('renderJobs'), /showReading\(content, cacheKey\("jobs",/);
  assert.match(method('showReading'), /readingPosition\(\) : positions\.getOrDefault/);
  assert.match(source, /generation == pageGeneration && v\.getParent\(\) == list\)\s*scroll\.scrollTo/);
  assert.match(method('fetchPrompts'), /api\.approvals\(node\)/);
  assert.match(method('fetchPrompts'), /api\.questions\(node\)/);
});

test('a task waiting for the phone is visible from another screen', () => {
  assert.match(method('jobCard'), /String attention/);
  assert.match(method('jobCard'), /ui\.pill\(attention/);
  assert.match(method('buildNav'), /pendingInteractions/);
  assert.match(method('setPendingInteractions'), /buildNav\(\)/);
  assert.match(method('pollJob'), /showInteractions\(status, id, approvals, questions, statusText\)/);
  assert.match(method('showInteractions'), /renderInteractions\(owner, approvals, questions\)[\s\S]*setPendingInteractions\(interactions.getChildCount\(\)\)/);
  // Coming back from the background re-reads the queue instead of showing it stale.
  assert.match(source, /screen\.equals\("jobs"\)\) \{\s*showJobs\(\)/);
});

test('a monitored run keeps the phone display awake', () => {
  const shell = readFileSync(new URL('../apps/android-app/app/src/main/java/dev/luban/remote/MainActivity.java', import.meta.url), 'utf8');
  assert.match(shell, /import android\.view\.WindowManager;/);
  assert.match(shell, /FLAG_KEEP_SCREEN_ON/);
  // The flag follows the console's working state instead of being pinned on.
  assert.match(shell, /setKeepAwake\(!line\.isEmpty\(\)\)/);
  assert.match(shell, /private void setKeepAwake\(boolean awake\) \{\s*if \(awake == keepAwake\) return;/);
});
