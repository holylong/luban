package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

public class WorkspaceRunsTest {
    private static Machine.Route route(String name) { return new Machine.Route(name, "/" + name, "daemon"); }

    @Test public void countsEachSessionOnceAndPrefersItsLiveOwnerOverSharedJobFiles() throws Exception {
        WorkspaceRuns runs = new WorkspaceRuns();
        runs.addSnapshot("daemon", new JSONArray("[{project:'beta',id:'a',shared:true},{project:'gamma',id:'a'}]"));
        runs.addSnapshot("terminal", new JSONArray("[{project:'beta',id:'a'},{project:'beta',id:'b'},{project:'beta',id:''}]"));
        runs.addSnapshot("third", new JSONArray("[{project:'beta',id:'a',shared:true},null,{}]"));
        assertEquals(2, runs.count("beta"));
        assertEquals(1, runs.count("gamma"));
        assertEquals("terminal", runs.owner("beta", "a"));
        assertEquals("daemon", runs.owner("gamma", "a"));
        assertNull(runs.owner("alpha", "a"));
    }

    @Test public void sortsByActiveCountThenStableNameWithoutChangingTheMachinesRoutes() throws Exception {
        Machine.Route a = route("a"), b = route("b"), c = route("c"), d = route("d");
        List<Machine.Route> routes = List.of(a, b, c, d);
        WorkspaceRuns runs = new WorkspaceRuns();
        runs.addSnapshot("n", new JSONArray("[{project:'d',id:'1'},{project:'c',id:'1'},{project:'b',id:'2'},{project:'d',id:'2'}]"));
        assertEquals(List.of(d, b, c, a), runs.ordered(routes));
        WorkspaceRuns refreshed = new WorkspaceRuns();
        refreshed.addSnapshot("n", new JSONArray("[{project:'b',id:'3'},{project:'c',id:'1'}]"));
        assertEquals(List.of(b, c, a, d), refreshed.ordered(routes));
        assertTrue(refreshed.changed("d", runs));
        assertTrue(refreshed.changed("b", runs)); // same count, different conversation
        assertFalse(refreshed.changed("c", runs));
        assertEquals(List.of(a, b, c, d), new WorkspaceRuns().ordered(routes));
    }

    @Test public void activeFirstThenLatestSessionAcrossIdleWorkspacesEvenAfterRunsFinish() throws Exception {
        Machine.Route a = route("a"), b = route("b"), c = route("c"), d = route("d"), e = route("e");
        List<Machine.Route> routes = List.of(a, b, c, d, e);
        Map<String, Long> times = new HashMap<>();
        times.put("b", 10L);
        times.put("d", 10L);
        times.put("e", 90L);
        WorkspaceRuns busy = new WorkspaceRuns();
        busy.addSnapshot("daemon", new JSONArray("[{project:'c',id:'turn'}]"));
        assertEquals(List.of(c, e, b, d, a), busy.ordered(routes, times));
        // The next history response changes the order without a live-state change.
        times.put("d", 100L);
        assertEquals(List.of(c, d, e, b, a), busy.ordered(routes, times));
        WorkspaceRuns idle = new WorkspaceRuns();
        assertEquals(List.of(d, e, b, a, c), idle.ordered(routes, times));
        times.put("d", 0L); // last conversation deleted
        assertEquals(List.of(e, b, a, c, d), idle.ordered(routes, times));
        assertEquals(List.of(a, b, c, d, e), idle.ordered(routes, Map.of()));
    }

    @Test public void latestHistoryUsesActualInstantsIncludingTimeZonesAndLegacyNumericEpochs() throws Exception {
        JSONArray history = new JSONArray("[null,{updatedAt:'invalid'},"
                + "{updatedAt:'2026-01-01T08:00:00.010+08:00'},"
                + "{updatedAt:'2026-01-01T00:00:00.123Z'},"
                + "{updated:1767225600},{updated_at:1767225600122}]");
        assertEquals(1767225600123L, WorkspaceRuns.latestMillis(history));
        assertEquals(1767225600010L, WorkspaceRuns.sessionMillis(history.getJSONObject(2)));
        assertEquals(1767225600000L, WorkspaceRuns.sessionMillis(history.getJSONObject(4)));
        assertEquals(1767225600122L, WorkspaceRuns.sessionMillis(history.getJSONObject(5)));
        assertEquals(1767225600000L, WorkspaceRuns.latestMillis(new JSONArray("[{createdAt:'2026-01-01T00:00:00Z'}]")));
        assertEquals(0L, WorkspaceRuns.latestMillis(new JSONArray("[null,{}, {updated:-1},{updatedAt:'bad'}]")));
        assertEquals(0L, WorkspaceRuns.latestMillis(new JSONArray()));
        WorkspaceRuns idle = new WorkspaceRuns();
        JSONArray cached = new JSONArray("[{id:'x',running:true,updated:123}]");
        assertEquals(123000L, WorkspaceRuns.latestMillis(cached));
        assertEquals(0, idle.count("cached"));
    }

    @Test public void promotesBeforeAnyPageAndAnOlderPageCannotResurrectAFinishedJob() throws Exception {
        WorkspaceRuns.Sources sources = new WorkspaceRuns.Sources();
        List<Machine.Route> routes = List.of(route("alpha"), route("beta"), route("zeta"));
        WorkspaceRuns jobs = new WorkspaceRuns();
        jobs.addJobs("old", new JSONArray("[{project_id:'zeta',session_id:'job',status:'working'}]"));
        sources.replace("old", jobs, true);
        WorkspaceRuns requested = sources.summary();
        assertEquals("zeta", sources.current().ordered(routes).get(0).project);
        assertEquals("1 个 Agent 正在工作", sources.current().badge("zeta"));
        sources.replace("old", new WorkspaceRuns(), true);
        assertEquals(routes, sources.current().ordered(routes));
        assertEquals("", sources.current().badge("zeta"));
        sources.page("old", "zeta", new JSONArray("[{id:'job',running:true}]"), requested);
        assertEquals(0, sources.current().count("zeta"));
        assertEquals(1, requested.count("zeta"));
        sources.page("old", "beta", new JSONArray("[{id:'terminal',running:true}]"), requested);
        assertEquals("beta", sources.current().ordered(routes).get(0).project);
        sources.replace("old", jobs, true);
        assertEquals(1, sources.current().count("beta"));
        sources.page("old", "beta", new JSONArray(), sources.summary());
        assertEquals("zeta", sources.current().ordered(routes).get(0).project);
    }

    @Test public void independentPollsMergeOwnersAndOnlyLiveLegacyTerminalsSupplementSnapshots() throws Exception {
        WorkspaceRuns.Sources sources = new WorkspaceRuns.Sources();
        WorkspaceRuns shared = new WorkspaceRuns();
        shared.addJobs("old", new JSONArray("[{project_id:'zeta',session_id:'s',status:'working'}]"));
        sources.replace("old", shared, true);
        WorkspaceRuns modern = new WorkspaceRuns();
        modern.addSnapshot("new", new JSONArray("[{project:'zeta',id:'s'},{project:'zeta',id:'other'}]"));
        sources.replace("new", modern, false);
        sources.relay(RelayNode.parseAll(new JSONArray("["
                + "{id:'old',online:true,status:{sessions:[{id:'tty',project:'beta'}]}},"
                + "{id:'new',online:true,status:{sessions:[{id:'stale',project:'alpha'}]}},"
                + "{id:'other',online:true,status:{sessions:[{id:'foreign',project:'alpha'}]}},"
                + "{id:'old',online:false,status:{sessions:[{id:'offline',project:'alpha'}]}}]")));
        sources.page("old", "beta", new JSONArray("[{id:'tty',running:true}]"), sources.summary());
        sources.page("new", "alpha", new JSONArray("[{id:'done',running:true}]"), sources.summary());
        WorkspaceRuns first = sources.current();
        assertEquals(0, first.count("alpha"));
        assertEquals("old", first.owner("beta", "tty"));
        assertEquals(2, first.count("zeta"));
        assertEquals("new", first.owner("zeta", "s"));
        sources.replace("old", new WorkspaceRuns(), true);
        assertTrue(first.sameAs(sources.current()));
        sources.relay(List.of());
        assertEquals(0, sources.current().count("beta"));
        assertEquals(2, sources.current().count("zeta"));
        assertFalse(first.sameAs(sources.current()));
        assertEquals(1, first.count("beta"));
    }

    @Test public void legacyJobsAndSessionListsOverlapAndOnlyExecutingTurnsCount() throws Exception {
        WorkspaceRuns runs = new WorkspaceRuns();
        runs.addSessions("tty", "work", new JSONArray("[{id:'one',running:true,messages:0},{id:'old',messages:50}]"));
        JSONArray jobs = new JSONArray("[{project_id:'work',session_id:'one',status:'working'},"
                + "{project_id:'work',session_id:'two',status:'working'},{project_id:'work',status:'working'},"
                + "{project_id:'work',session_id:null,status:'working'}]");
        for (String status : new String[]{"queued", "pending", "paused", "done", "cancelled", "failed"}) {
            jobs.put(new JSONObject().put("project_id", "work").put("session_id", status).put("status", status));
        }
        runs.addJobs("desktop", jobs);
        assertEquals(2, runs.count("work"));
        assertEquals("tty", runs.owner("work", "one"));
        assertEquals("", runs.owner("work", "two"));
        assertNull(runs.owner("work", "old"));
    }
}
