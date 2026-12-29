package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** One fresh, machine-scoped snapshot. A session can be visible to multiple
 * registrations through the shared job directory, but only one owns the turn. */
final class WorkspaceRuns {
    private final Map<String, Map<String, String>> projects = new LinkedHashMap<>();

    private void add(Object rawProject, Object rawId, String owner) {
        if (!(rawProject instanceof String project) || project.isEmpty()
                || !(rawId instanceof String id) || id.isEmpty()) return;
        Map<String, String> sessions = projects.computeIfAbsent(project, key -> new LinkedHashMap<>());
        if (sessions.getOrDefault(id, "").isEmpty()) sessions.put(id, owner);
    }

    void addSnapshot(String node, JSONArray runs) {
        for (int i = 0; i < runs.length(); i++) {
            JSONObject run = runs.optJSONObject(i);
            if (run != null) add(run.opt("project"), run.opt("id"), run.optBoolean("shared") ? "" : node);
        }
    }

    /** Legacy nodes expose terminal turns in session lists and desktop turns in jobs. */
    void addSessions(String node, String project, JSONArray sessions) {
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject item = sessions.optJSONObject(i);
            if (item != null && item.optBoolean("running")) add(project, item.opt("id"), node);
        }
    }

    void addJobs(String node, JSONArray jobs) {
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job != null && "working".equals(job.optString("status"))) {
                add(job.opt("project_id"), job.opt("session_id"), job.optBoolean("accepts_input") ? node : "");
            }
        }
    }

    private void merge(WorkspaceRuns other) {
        other.projects.forEach((project, sessions) -> sessions.forEach((id, owner) -> add(project, id, owner)));
    }

    /** Only online terminals report live turns in the relay's device list. */
    static WorkspaceRuns terminals(List<RelayNode> members) {
        WorkspaceRuns runs = new WorkspaceRuns();
        for (RelayNode member : members) {
            if (!member.online) continue;
            for (RelayNode.LiveSession session : member.status.sessions) runs.add(session.project, session.id, member.id);
        }
        return runs;
    }

    /** Main-thread state of one open list. Never mutate a snapshot already on screen. */
    static final class Sources {
        private final Map<String, WorkspaceRuns> byNode = new LinkedHashMap<>();
        private final Set<String> legacy = new LinkedHashSet<>();
        private final WorkspaceRuns pages = new WorkspaceRuns();
        private WorkspaceRuns terminals = new WorkspaceRuns();
        private WorkspaceRuns summary = new WorkspaceRuns();

        void replace(String node, WorkspaceRuns runs, boolean needsPages) {
            byNode.put(node, runs);
            if (needsPages) legacy.add(node); else legacy.remove(node);
            rebuild();
        }

        void relay(List<RelayNode> members) {
            terminals = terminals(members);
            rebuild();
        }

        private void rebuild() {
            summary = new WorkspaceRuns();
            for (WorkspaceRuns runs : byNode.values()) summary.merge(runs);
            terminals.projects.forEach((project, sessions) -> sessions.forEach((id, node) -> {
                if (legacy.contains(node)) summary.add(project, id, node);
            }));
            // Once a turn is covered by the faster feed, a stale running:true
            // in its history must not keep it pinned after the next idle poll.
            pages.projects.forEach((project, sessions) -> sessions.entrySet().removeIf(entry ->
                    !legacy.contains(entry.getValue()) || summary.owner(project, entry.getKey()) != null));
        }

        boolean needsPages(String node) { return legacy.contains(node); }

        WorkspaceRuns summary() { return summary; }

        void page(String node, String project, JSONArray sessions, WorkspaceRuns requested) {
            if (!needsPages(node)) return;
            pages.projects.remove(project);
            pages.addSessions(node, project, sessions);
            Map<String, String> flags = pages.projects.get(project);
            if (flags != null) flags.keySet().removeIf(id -> requested.owner(project, id) != null
                    || summary.owner(project, id) != null);
        }

        WorkspaceRuns current() {
            WorkspaceRuns result = new WorkspaceRuns();
            result.merge(summary);
            result.merge(pages);
            return result;
        }
    }

    boolean sameAs(WorkspaceRuns other) { return other != null && projects.equals(other.projects); }

    String badge(String project) {
        int agents = count(project);
        return agents == 0 ? "" : agents + " 个 Agent 正在工作";
    }

    int count(String project) {
        Map<String, String> sessions = projects.get(project);
        return sessions == null ? 0 : sessions.size();
    }

    /** Null = idle, empty = running on a different process with no known relay route. */
    String owner(String project, String id) {
        Map<String, String> sessions = projects.get(project);
        return sessions == null ? null : sessions.get(id);
    }

    boolean changed(String project, WorkspaceRuns previous) {
        return !Objects.equals(projects.get(project), previous.projects.get(project));
    }

    List<Machine.Route> ordered(List<Machine.Route> routes) {
        // Stable sort: keep the machine's original name order for equal counts.
        List<Machine.Route> result = new ArrayList<>(routes);
        result.sort((a, b) -> Integer.compare(count(b.project), count(a.project)));
        return result;
    }
}
