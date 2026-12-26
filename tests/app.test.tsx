import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import App from "../src/App";
import { agentConfig } from "../src/lib/agent-config";
import { api } from "../src/api";
import clientTools from "../agent-studio/tools/client-tools.json";
import { toolActivityMeta } from "../src/features/chat/tool-activity";
import { memoryAttachment, serializeAttachments, todoAttachment } from "../src/lib/agent-attachments";
import { toZonedDateTimeLocal, zonedDateTimeLocalToIso } from "../src/lib/timezone";
import type { Memory, Todo } from "../src/types";

/**
 * The fixtures below sit on fixed dates, and the UI prints a date landing on the
 * current day as "Today". Left to the wall clock the suite would pass every day
 * except the ones it describes, so every test reads from the same pinned instant.
 */
const now = new Date("2026-07-24T15:00:00.000Z");
beforeEach(() => {
  vi.setSystemTime(now);
  agentStream = [];
  // The chat widget parks a finished conversation in sessionStorage and restores
  // it on the next mount, which would carry one test's messages into the next.
  window.sessionStorage.clear();
  // Views and filters are remembered between visits, which would otherwise make
  // each test open in whatever state the one before it left behind.
  window.localStorage.clear();
  // The app opens a task in the chat by default. The editor flows below are the
  // ones this suite grew up on, so they run in editor mode and the chat-first
  // tests opt in.
  window.localStorage.setItem("fieldnote:todos:open-in", "editor");
  insightsRequests.length = 0;
  servedLifeAreas = lifeAreas;
  todoNotes = [];
  noteWrites.length = 0;
  failNoteWrites = false;
  deletedAttachments.length = 0;
  attachmentDeleteFails = false;
  revokedPages.length = 0;
});

it("uses the authenticated Worker settings in preference to the build environment", () => {
  const script = document.createElement("script");
  script.id = "fieldnote-client";
  script.type = "application/json";
  const settings = { appId: "app", apiKey: "search-only", agentId: "agent", indexName: "tasks" };
  script.textContent = JSON.stringify(settings);
  document.head.append(script);
  try {
    expect(agentConfig()).toEqual(settings);
  } finally {
    script.remove();
  }
  expect(agentConfig().appId).toBe("test-application-id");
});

const revokedPages: string[] = [];
const hostedPages = [
  {
    id: "page_poll", title: "Dinner Friday", kind: "poll", template: "pick_a_time", audience: "shared",
    url: "https://assistant.example.com/p/abcdefghijklmnopqrstuv", path: "/p/abcdefghijklmnopqrstuv", group: "Home",
    expires_at: "2026-08-20T00:00:00.000Z", revoked: false, live: true, view_count: 4,
    created_at: "2026-07-20T00:00:00.000Z", updated_at: "2026-07-20T00:00:00.000Z", results_posted: false, voters: 2,
  },
  {
    id: "page_today", title: "Today", kind: "today", template: "today", audience: "owner",
    url: "https://assistant.example.com/p/zyxwvutsrqponmlkjihgfe", path: "/p/zyxwvutsrqponmlkjihgfe", group: null,
    expires_at: "2026-07-26T00:00:00.000Z", revoked: false, live: true, view_count: 1,
    created_at: "2026-07-24T00:00:00.000Z", updated_at: "2026-07-24T00:00:00.000Z", results_posted: false, voters: 0,
  },
];

const health = {
  sqlite: { ok: true, records: 0 },
  algolia: { ok: false, configured: false },
  agentStudio: { configured: false },
  auth: { enabled: true },
  neuralSearch: { enabled: false },
  indices: { todos: "devcon_assistant_todos", memories: "devcon_assistant_memories", messages: "devcon_assistant_messages" },
  pendingIndexJobs: 0,
};

const lifeAreas = [
  { id: "area_work", slug: "work", name: "Work", color: "#2c5f8a", is_builtin: 1, is_group: 0 },
  { id: "area_personal", slug: "personal", name: "Personal", color: "#b27a22", is_builtin: 1, is_group: 0 },
  { id: "area_group", slug: "home", name: "Home", color: "#2f7d6d", is_builtin: 0, is_group: 1 },
];
/** What `/api/life-areas` answers; a test about a household with no group chats narrows it. */
let servedLifeAreas: Array<Record<string, unknown>> = lifeAreas;
const lifeAreaPatches: Array<{ id: string; body: Record<string, unknown> }> = [];
const askDrafts: Array<Record<string, unknown>> = [];
const moodTrendRequests: string[] = [];
const insightsRequests: string[] = [];

/** One window of the Insights payload: series line up with the buckets, one value each. */
function insightsFixture(days: number): import("../src/types").Insights {
  const buckets = Array.from({ length: days }, (_, index) => new Date(Date.UTC(2026, 6, 24) - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10));
  const zeros = buckets.map(() => 0);
  return {
    range: { days, from: buckets[0], to: buckets[buckets.length - 1], timezone: "America/New_York", granularity: "day", buckets },
    tasks: {
      kpis: { created: 14, completed: 9, completion_rate: 0.64, open: 5, overdue: 2, median_days_to_finish: 2, streak: 4, best_streak: 6, subtask_completion_rate: 0.5 },
      created: zeros, completed: zeros,
      by_status: [{ label: "pending", count: 3 }, { label: "done", count: 9 }],
      by_priority: [{ label: "high", count: 4 }, { label: "normal", count: 10 }],
      by_area: [{ id: null, name: "No area", color: null, created: 14, completed: 9 }],
      time_to_finish: [{ label: "Same day", count: 6 }, { label: "1–2 days", count: 3 }],
      overdue_aging: [{ label: "Today", count: 2 }],
      heatmap: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)),
      recurring: [{ label: "Water the plants", count: 5 }],
    },
    memories: {
      kpis: { saved: 11, journal_streak: 3, review_worthy: 2, with_pictures: 1, average_mood: 3.6, mood_entries: 5 },
      by_kind: [{ label: "note", count: 8 }, { label: "journal", count: 3 }],
      volume: { fact: zeros, note: zeros, journal: zeros },
      top_tags: [{ label: "work", count: 4 }],
      mood: { daily: buckets.map(() => null), distribution: [0, 1, 1, 2, 1], by_weekday: [4, null, null, null, null, null, null], top_labels: [{ label: "calm", count: 2 }] },
    },
    assistant: {
      kpis: { messages: 27, active_days: 8, tool_calls: 31, tool_success_rate: 0.9 },
      messages: { web: zeros, sms: zeros, group: zeros },
      top_tools: [{ tool: "create_todo", calls: 12, success_rate: 1 }],
      did_for_you: [{ label: "Tasks added", count: 12 }],
      sweeps: { runs: 4, sent: 3, failed: 1 },
    },
  };
}

const todo = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "todo_1",
  title: "Prepare the DevCon demo",
  notes: null,
  status: "pending",
  priority: "high",
  category_id: null,
  category_name: null,
  life_area_id: "area_work",
  life_area_name: "Work",
  life_area_slug: "work",
  life_area_source: "user",
  parent_id: null,
  due_at: "2026-08-01T16:00:00.000Z",
  reminder_at: null,
  extra_reminders: [],
  started_at: null,
  completed_at: null,
  created_at: "2026-07-20T12:00:00.000Z",
  updated_at: "2026-07-20T12:00:00.000Z",
  ...over,
});

const todos = [
  todo(),
  todo({ id: "todo_sub", title: "Write the outline", parent_id: "todo_1", status: "done" }),
  todo({ id: "todo_2", title: "Rehearse the walkthrough", status: "in_progress", priority: "normal" }),
  todo({ id: "todo_done", title: "Book the flight", status: "done", completed_at: "2026-07-21T12:00:00.000Z" }),
  // Captured from "tomorrow, remind me at 9am": a midnight due date in New York
  // plus reminders of its own.
  todo({
    id: "todo_reminder",
    title: "Review RFC for Alex",
    priority: null,
    due_at: "2026-07-29T04:00:00.000Z",
    reminder_at: "2026-07-29T13:00:00.000Z",
    extra_reminders: ["2026-07-29T18:00:00.000Z"],
  }),
  // A task with a step still standing, so finishing it has something to ask about.
  todo({ id: "todo_open_parent", title: "Wrap the sprint", priority: null, due_at: null }),
  todo({ id: "todo_open_sub", title: "Send the recap", parent_id: "todo_open_parent", priority: null, due_at: null }),
  // Asked for in a group chat, so filed under the group's own area.
  todo({
    id: "todo_group", title: "Buy cat litter", priority: null, due_at: null,
    life_area_id: "area_group", life_area_name: "Home", life_area_slug: "home", life_area_source: "agent",
  }),
];

/** Stateful so a saved preference reads back the way the server would return it. */
const taskPreferences = { autoCompleteParent: false };
/** Every SMS schedule the settings page saved. */
const notificationSaves: Array<Record<string, unknown>> = [];

/** Pictures texted to the assistant and kept on the server. */
const savedPictures = [
  {
    id: "attachment_receipt", kind: "document", content_type: "image/jpeg", byte_size: 2048,
    description: "Corner Market, invoice 4471, total 42.17 USD.", url: "/api/attachments/attachment_receipt/file",
    life_area_id: null, life_area_name: null, created_at: "2026-07-23T12:00:00.000Z", memory_ids: ["memory_1"],
  },
  {
    id: "attachment_dog", kind: "photo", content_type: "image/jpeg", byte_size: 1024,
    description: "A dog on a beach.", url: "/api/attachments/attachment_dog/file",
    life_area_id: "area_group", life_area_name: "Home", created_at: "2026-07-22T12:00:00.000Z", memory_ids: [],
  },
];
const deletedAttachments: string[] = [];
/** A test about a delete the server refuses sets this. */
let attachmentDeleteFails = false;

const memory = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "memory_1",
  kind: "note",
  title: "Talk framing",
  content: "Lead with the consistency contract.",
  mood_label: null,
  mood_score: null,
  category_id: null,
  category_name: null,
  life_area_id: "area_work",
  life_area_name: "Work",
  life_area_slug: "work",
  life_area_source: "user",
  occurred_at: "2026-07-18T12:00:00.000Z",
  review_worthy: false,
  tags: ["devcon"],
  created_at: "2026-07-18T12:00:00.000Z",
  updated_at: "2026-07-18T12:00:00.000Z",
  ...over,
});

const memories = [
  memory(),
  memory({ id: "memory_fact", kind: "fact", title: "Venue wifi", content: "Guest network is throttled.", attachments: [savedPictures[0]] }),
  memory({
    id: "memory_journal",
    kind: "journal",
    title: "Good run-through",
    content: "Felt ready.",
    mood_score: 4,
  }),
  // A group's shared evening entry: one mood per person, the combined ones derived.
  memory({
    id: "memory_home_day",
    kind: "journal",
    title: "Day wrap-up – Home",
    content: "Sarah: Long day.\nthe owner: Good one.",
    mood_label: "Sarah drained · the owner good",
    mood_score: 3,
    moods: [{ name: "Sarah", label: "drained", score: 2 }, { name: "the owner", label: "good", score: 4 }],
    life_area_id: "area_group",
    life_area_name: "Home",
    life_area_slug: "home",
    tags: ["end-of-day", "group"],
  }),
];

/** One hit per surface the palette groups, all matching the query "the". */
const universalHits = [
  {
    type: "memory", objectID: "memory_1", title: "Talk framing",
    snippet: "Lead with the consistency contract.", kind: "note", life_area_name: "Work",
  },
  {
    type: "todo", objectID: "todo_1", title: "Prepare the DevCon demo",
    snippet: null, status: "pending", life_area_name: "Work",
  },
  {
    type: "message", objectID: "message_launch", title: null,
    snippet: "We discussed the NeuralSearch launch plan.",
    threadId: "thread_web", channel: "web", role: "user",
  },
  // Out of type order on purpose: a relevance-ranked response interleaves types,
  // while the palette renders them grouped.
  {
    type: "memory", objectID: "memory_2", title: "Demo runbook",
    snippet: "Check the indices before the talk.", kind: "note", life_area_name: "Work",
  },
];

/** Query-string aware so the tests can assert what the page actually asked for. */
const requestedUrls: string[] = [];

/** Todo writes, so a form test can assert the payload and not just the call. */
const todoWrites: Array<{ method: string; body: Record<string, unknown> }> = [];

/** The notes the mock server holds on a task, so one posted in the editor reads back the way the API returns it. */
let todoNotes: Array<Record<string, unknown>> = [];
let failNoteWrites = false;
const noteWrites: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];

/** Lets a test stand in for an Algolia plan without NeuralSearch, or an unreachable one. */
let neuralSearchSetupDetails: Record<string, string> | null = null;

/**
 * Holds an admin action open so a test can look at the button row while one is
 * still running. These resolve instantly otherwise, and the pending state is
 * the whole point of the assertion.
 */
let adminActionGate: Promise<void> | null = null;

/** Mutable so one test can connect Atlassian and then configure a brief against it. */
let atlassian = {
  configured: false,
  status: "disconnected",
  siteUrl: null as string | null,
  email: null as string | null,
  accountId: null as string | null,
  displayName: null as string | null,
  jiraAvailable: false,
  confluenceAvailable: false,
};
let digestBriefs: Array<Record<string, unknown> & { id: string }> = [];

/**
 * What Agent Studio streams back, one entry per request the widget makes. A
 * client-side tool call ends a stream: the widget runs the tool, reports the
 * result, and asks for the rest of the turn in a second request, so a turn that
 * uses a tool is scripted as two entries.
 */
let agentStream: Array<Array<Record<string, unknown>>> = [];
const soulSaves: Array<string | null> = [];
const groupProfileSaves: Array<{ id: string; profile: string | null }> = [];
let ownerSoul: string | null = null;
/** What `/api/agent/context` answers: the owner's Soul and the facts for the draft. */
let turnMemory: { soul: string | null; ownerFacts: Array<{ title: string | null; content: string; tags: string[] }> } = { soul: null, ownerFacts: [] };

const streamChunks = (chunks: Array<Record<string, unknown>>) => new Response(new ReadableStream({
  start(controller) {
    const encoder = new TextEncoder();
    for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
    controller.close();
  },
}));

function resetAtlassianFixtures() {
  atlassian = {
    configured: false,
    status: "disconnected",
    siteUrl: null,
    email: null,
    accountId: null,
    displayName: null,
    jiraAvailable: false,
    confluenceAvailable: false,
  };
  digestBriefs = [];
  turnMemory = { soul: null, ownerFacts: [] };
  ownerSoul = null;
  soulSaves.length = 0;
}

vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  requestedUrls.push(url);
  // A test that has not scripted a reply gets an empty stream, which closes
  // without leaving a message behind for the tests that count them.
  if (url.includes("/agent-studio/1/agents/")) return streamChunks(agentStream.shift() ?? []);
  if (url.includes("/api/agent/context")) {
    return new Response(JSON.stringify({ success: true, data: turnMemory }));
  }
  if (url.includes("/api/agent/tools/set_todo_status")) {
    const { id, status } = JSON.parse(String(init?.body ?? "{}")) as { id: string; status: string };
    return new Response(JSON.stringify({
      success: true,
      data: todo({ id, title: "Review RFC for Alex", status }),
    }));
  }
  // The server refuses the group-chat tools on the web channel; the refusal is still an answer.
  if (url.includes("/api/agent/tools/react_to_message")) {
    return new Response(JSON.stringify({ success: false, error: "There is no message to react to here" }), { status: 400 });
  }
  if (url.endsWith("/api/admin/memories/tag-preferences")) {
    return new Response(JSON.stringify({ success: true, data: { applied: true, count: 2, memories: [] } }));
  }
  if (url.includes("/api/admin/algolia/neural-search")) {
    const { enabled } = JSON.parse(String(init?.body ?? "{}")) as { enabled: boolean };
    const details = neuralSearchSetupDetails;
    // The preference is saved before setup runs, so it sticks even on fallback.
    health.neuralSearch.enabled = enabled;
    return new Response(JSON.stringify({
      success: true,
      data: { enabled, setup: { configured: !details, details: details ?? undefined } },
    }));
  }
  if (url.includes("/api/admin/")) {
    if (adminActionGate) await adminActionGate;
    return new Response(JSON.stringify({ success: true, data: { queued: 0, processed: 0 } }));
  }
  if (url.includes("/api/health")) return new Response(JSON.stringify({ success: true, data: health }));
  if (url.endsWith("/api/checkins/draft-ask")) {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    askDrafts.push(body);
    return new Response(JSON.stringify({ success: true, data: { ask: `Drafted for: ${body.brief}` } }));
  }
  if (/\/api\/life-areas\/[^/]+\/profile/.test(url)) {
    const id = url.split("/life-areas/")[1].split("/")[0];
    const profile = url.endsWith("/refresh")
      ? "People: rewritten."
      : (JSON.parse(String(init?.body ?? "{}")) as { profile: string | null }).profile;
    groupProfileSaves.push({ id, profile });
    servedLifeAreas = servedLifeAreas.map(item => item.id === id ? { ...item, profile } : item);
    return new Response(JSON.stringify({ success: true, data: { profile, updatedAt: profile ? new Date().toISOString() : null } }));
  }
  if (url.includes("/api/life-areas")) {
    if (init?.method === "PATCH") {
      const id = url.split("/").pop() as string;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      lifeAreaPatches.push({ id, body });
      // Stateful, so a saved check-in time reads back the way the server would return it.
      servedLifeAreas = servedLifeAreas.map(item => item.id === id ? { ...item, ...body } : item);
      const area = servedLifeAreas.find(item => item.id === id)!;
      return new Response(JSON.stringify({ success: true, data: area }));
    }
    return new Response(JSON.stringify({ success: true, data: servedLifeAreas }));
  }
  const noteRoute = url.match(/^\/api\/todos\/([^/?]+)\/comments(?:\/([^/?]+))?$/);
  if (noteRoute) {
    const method = init?.method || "GET";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    noteWrites.push({ method, url, body });
    if (failNoteWrites) return new Response(JSON.stringify({ success: false, error: "The note was not saved" }), { status: 500 });
    if (method === "DELETE") {
      todoNotes = todoNotes.filter(note => note.id !== noteRoute[2]);
      return new Response(JSON.stringify({ success: true, data: { id: noteRoute[2] } }));
    }
    const note = {
      id: `comment_${todoNotes.length + 1}`, todo_id: noteRoute[1], body: body.body,
      author: "user", author_name: null, created_at: "2026-07-25T12:00:00.000Z",
    };
    todoNotes = [...todoNotes, note];
    return new Response(JSON.stringify({ success: true, data: note }), { status: 201 });
  }
  const detailRoute = url.match(/^\/api\/todos\/([^/?]+)$/);
  if (detailRoute && (init?.method || "GET") === "GET" && detailRoute[1] !== "completions") {
    const found = todos.find(item => item.id === detailRoute[1]);
    return new Response(JSON.stringify({
      success: true,
      data: { todo: found, subtasks: [], reminders: [], comments: todoNotes.filter(note => note.todo_id === detailRoute[1]) },
    }));
  }
  if (url.includes("/api/todos")) {
    const method = init?.method || "GET";
    if (method !== "GET") {
      todoWrites.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    }
    const includeDone = !url.includes("includeDone=false");
    return new Response(JSON.stringify({
      success: true,
      data: todos.filter(item => includeDone || item.status !== "done"),
    }));
  }
  if (url.includes("/api/attachments")) {
    if (init?.method === "DELETE") {
      if (attachmentDeleteFails) return new Response(JSON.stringify({ success: false, error: { message: "Disk is read-only" } }), { status: 500 });
      const id = url.split("/").pop() as string;
      deletedAttachments.push(id);
      return new Response(JSON.stringify({ success: true, data: { id } }));
    }
    const kind = new URLSearchParams(url.split("?")[1] || "").get("kind");
    return new Response(JSON.stringify({
      success: true,
      data: { attachments: savedPictures.filter(item => !kind || item.kind === kind), next_before: null },
    }));
  }
  if (url.includes("/api/memories?") || url.endsWith("/api/memories")) {
    const params = new URLSearchParams(url.split("?")[1] || "");
    const kind = params.get("kind");
    const query = (params.get("query") || "").toLowerCase();
    return new Response(JSON.stringify({
      success: true,
      data: {
        // Only a query can be ranked by Algolia; a plain list is a SQLite read.
        source: query ? "algolia" : "sqlite",
        memories: memories
          .filter(item => !kind || kind === "all" || item.kind === kind)
          .filter(item => !query || `${item.title} ${item.content}`.toLowerCase().includes(query)),
      },
    }));
  }
  if (url.includes("/api/search")) {
    const params = new URLSearchParams(url.split("?")[1] || "");
    const query = (params.get("q") || "").toLowerCase();
    const types = (params.get("types") || "todo,memory,message").split(",");
    const hits = universalHits
      .filter(hit => types.includes(hit.type))
      .filter(hit => `${hit.title ?? ""} ${hit.snippet ?? ""}`.toLowerCase().includes(query));
    return new Response(JSON.stringify({
      success: true,
      data: {
        source: "algolia",
        counts: {
          todo: hits.filter(hit => hit.type === "todo").length,
          memory: hits.filter(hit => hit.type === "memory").length,
          message: hits.filter(hit => hit.type === "message").length,
        },
        hits,
      },
    }));
  }
  if (url.includes("/api/insights")) {
    insightsRequests.push(url.slice(url.indexOf("insights")));
    const days = Number(new URLSearchParams(url.split("?")[1] || "").get("days") ?? 30);
    return new Response(JSON.stringify({ success: true, data: insightsFixture(days) }));
  }
  if (url.includes("/api/overview/mood-trend")) {
    moodTrendRequests.push(url.slice(url.indexOf("scope=") + 6));
    return new Response(JSON.stringify({
      success: true,
      data: [{
        id: "memory_family_day", title: "Day wrap-up – Family", at: "2026-07-27T00:00:00.000Z", score: 4, label: "Mom cheerful · the owner good",
        moods: [{ name: "Mom", label: "cheerful", score: 4 }, { name: "the owner", label: "good", score: 4 }],
        life_area_id: "area_family", life_area_name: "Family",
      }, {
        id: "memory_home_day", title: "Day wrap-up – Home", at: "2026-07-28T00:00:00.000Z", score: 3, label: "Sarah drained · the owner good",
        moods: [{ name: "Sarah", label: "drained", score: 2 }, { name: "the owner", label: "good", score: 4 }],
        life_area_id: "area_group", life_area_name: "Home",
      }],
    }));
  }
  if (url.includes("/api/overview")) return new Response(JSON.stringify({
    success: true,
    data: {
      counts: { pending: 0, in_progress: 0, blocked: 0, done: 0, cancelled: 0, active: 0, memories: 0 },
      in_progress: [], blocked: [], due_today: [], recent_memories: [], subtask_progress: {},
      mood_trend: [{ id: "memory_mine", title: "A quiet one", at: "2026-07-27T00:00:00.000Z", score: 4, label: "calm", moods: [] }],
      // One task, two schedule rows: its due date and the reminder it was asked for.
      upcoming_reminders: [
        {
          id: "reminder_due", todo_id: "todo_reminder", todo_title: "Review RFC for Alex",
          kind: "due", scheduled_for: "2026-07-29T04:00:00.000Z", status: "pending",
        },
        {
          id: "reminder_pre", todo_id: "todo_reminder", todo_title: "Review RFC for Alex",
          kind: "pre", scheduled_for: "2026-07-29T13:00:00.000Z", status: "pending",
        },
      ],
    },
  }));
  if (url.includes("/api/integrations/events")) return new Response(JSON.stringify({ success: true, data: [] }));
  if (url.includes("/api/integrations/atlassian/connect")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { siteUrl: string; email: string };
    atlassian = {
      configured: true,
      status: "connected",
      siteUrl: body.siteUrl,
      email: body.email,
      accountId: "acc_me",
      displayName: "Dana Scully",
      jiraAvailable: true,
      confluenceAvailable: true,
    };
    return new Response(JSON.stringify({ success: true, data: { config: atlassian } }));
  }
  // The board and space pickers read Atlassian through the agent tool endpoint,
  // so the UI sees exactly what the Agent would.
  if (url.includes("/api/agent/tools/list_jira_boards")) {
    const { name_filter: filter } = JSON.parse(String(init?.body ?? "{}")) as { name_filter: string | null };
    const boards = [{ id: 84, name: "Growth", project_key: "GROW" }]
      .filter(board => !filter || board.name.toLowerCase().includes(filter.toLowerCase()));
    return new Response(JSON.stringify({ success: true, data: { boards } }));
  }
  if (url.includes("/api/agent/tools/list_confluence_spaces")) return new Response(JSON.stringify({
    success: true,
    data: { spaces: [{ id: "77", key: "GROW", name: "Growth space" }] },
  }));
  if (url.includes("/api/pages")) {
    const method = init?.method || "GET";
    if (url.endsWith("/results")) {
      return new Response(JSON.stringify({ success: true, data: [{
        block_id: "poll1", type: "poll", question: "Where to eat?", closed: false, closes_at: null,
        voters: ["Sarah", "Dev"], leaders: ["Tacos"],
        options: [
          { id: "o1", label: "Tacos", count: 2, voters: ["Sarah", "Dev"] },
          { id: "o2", label: "Pizza", count: 0, voters: [] },
        ],
      }] }));
    }
    if (method === "DELETE") {
      const pageId = url.split("/").pop() as string;
      revokedPages.push(pageId);
      return new Response(JSON.stringify({ success: true, data: { ...hostedPages[0], id: pageId, revoked: true, live: false } }));
    }
    return new Response(JSON.stringify({ success: true, data: hostedPages }));
  }
  if (url.includes("/api/digest-briefs")) {
    const method = init?.method || "GET";
    if (url.endsWith("/test")) {
      const briefId = url.split("/").at(-2) || "";
      const brief = digestBriefs.find(entry => entry.id === briefId);
      if (!brief) return new Response(JSON.stringify({ success: false, error: "Digest brief not found" }), { status: 404 });
      return new Response(JSON.stringify({
        success: true,
        data: {
          text: "GROW-12 moved to In Review since yesterday.",
          sent: false,
          date: "2026-07-28",
          timezone: "America/New_York",
        },
      }));
    }
    const briefId = url.split("/").pop() || "";
    if (method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const brief = {
        id: `brief_${digestBriefs.length + 1}`,
        resources: [],
        enabled: true,
        createdAt: "2026-07-28T12:00:00.000Z",
        updatedAt: "2026-07-28T12:00:00.000Z",
        ...body,
      };
      digestBriefs.push(brief);
      return new Response(JSON.stringify({ success: true, data: brief }));
    }
    if (method === "PATCH") {
      const index = digestBriefs.findIndex(brief => brief.id === briefId);
      digestBriefs[index] = {
        ...digestBriefs[index],
        ...JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      };
      return new Response(JSON.stringify({ success: true, data: digestBriefs[index] }));
    }
    if (method === "DELETE") {
      digestBriefs = digestBriefs.filter(brief => brief.id !== briefId);
      return new Response(JSON.stringify({ success: true, data: { id: briefId } }));
    }
    return new Response(JSON.stringify({ success: true, data: digestBriefs }));
  }
  if (url.includes("/api/conversations/channels/thread_test/messages")) return new Response(JSON.stringify({
    success: true,
    data: [{
      id: "message_test",
      direction: "inbound",
      role: "user",
      content: "Remember this conversation",
      providerMessageId: "SB_remember",
      status: "received",
      metadata: { reactions: ["love"] },
      createdAt: "2026-07-20T20:00:00.000Z",
      updatedAt: "2026-07-20T20:00:00.000Z",
    }, {
      // The same call, stored the two ways the agent runner stores it: its own
      // tool row, then again inside the parts of the reply that closes the turn.
      id: "message_test_tool",
      direction: "outbound",
      role: "tool",
      content: "create_memory",
      status: "delivered",
      metadata: {
        toolCallId: "call_remember",
        input: { kind: "journal", title: "A day worth remembering" },
        output: { success: true, data: { title: "A day worth remembering" } },
      },
      createdAt: "2026-07-20T20:00:05.000Z",
      updatedAt: "2026-07-20T20:00:05.000Z",
    }, {
      // Two more calls in the same run, one of them repeated, so the archive has
      // a run to condense rather than three cards to stack.
      id: "message_test_tool_2",
      direction: "outbound",
      role: "tool",
      content: "set_todo_status",
      status: "delivered",
      metadata: {
        toolCallId: "call_status_a",
        input: { id: "todo_a", status: "done" },
        output: { success: true, data: { title: "Follow up with Paul" } },
      },
      createdAt: "2026-07-20T20:00:06.000Z",
      updatedAt: "2026-07-20T20:00:06.000Z",
    }, {
      id: "message_test_tool_3",
      direction: "outbound",
      role: "tool",
      content: "set_todo_status",
      status: "delivered",
      metadata: {
        toolCallId: "call_status_b",
        input: { id: "todo_b", status: "done" },
        output: { success: true, data: { title: "Ask Paul for a status update" } },
      },
      createdAt: "2026-07-20T20:00:07.000Z",
      updatedAt: "2026-07-20T20:00:07.000Z",
    }, {
      id: "message_test_reply",
      direction: "outbound",
      role: "assistant",
      content: "Saved it as today's journal entry.",
      status: "delivered",
      metadata: {
        replyTo: "SB_remember",
        parts: [{
          type: "tool-create_memory",
          tool_call_id: "call_remember",
          state: "output-available",
          input: { kind: "journal", title: "A day worth remembering" },
          output: { success: true, data: { title: "A day worth remembering" } },
        }, { type: "text", text: "Saved it as today's journal entry." }],
      },
      createdAt: "2026-07-20T20:00:08.000Z",
      updatedAt: "2026-07-20T20:00:08.000Z",
    }, {
      // A group's evening question echoed to the owner's own line, marked as the copy it is.
      id: "message_test_copy",
      direction: "outbound",
      role: "assistant",
      content: "[Home] Evening, both! How did today go?",
      status: "sent",
      metadata: { kind: "group_evening", date: "2026-07-20", groupId: "3fa85f64-5717-4562-b3fc-2c963f66afa6", copyOf: "area_group", groupName: "Home", internal: true },
      createdAt: "2026-07-20T20:30:00.000Z",
      updatedAt: "2026-07-20T20:30:00.000Z",
    }, {
      // A reply inside a thread: Sendblue's `replyTo` is only the message before
      // it (a tapback here), and `threadOriginator` is what it hangs off.
      id: "message_thread_root",
      direction: "inbound",
      role: "user",
      content: "Where is your check in?",
      providerMessageId: "SB_thread_root",
      status: "received",
      metadata: {},
      createdAt: "2026-07-20T21:00:00.000Z",
      updatedAt: "2026-07-20T21:00:00.000Z",
    }, {
      id: "message_thread_previous",
      direction: "inbound",
      role: "user",
      content: "Liked “Evening, both!”",
      providerMessageId: "SB_thread_previous",
      status: "received",
      metadata: { reactionText: true },
      createdAt: "2026-07-20T21:01:00.000Z",
      updatedAt: "2026-07-20T21:01:00.000Z",
    }, {
      id: "message_thread_reply",
      direction: "inbound",
      role: "user",
      content: "anxious 2/5",
      providerMessageId: "SB_thread_reply",
      status: "received",
      metadata: { replyTo: "SB_thread_previous", threadOriginator: "SB_thread_root" },
      createdAt: "2026-07-20T21:02:00.000Z",
      updatedAt: "2026-07-20T21:02:00.000Z",
    }, {
      id: "message_thread_answer",
      direction: "outbound",
      role: "assistant",
      content: "valid, that's a lot at once",
      providerMessageId: "SB_thread_answer",
      status: "delivered",
      metadata: { replyTo: "SB_thread_reply" },
      createdAt: "2026-07-20T21:02:05.000Z",
      updatedAt: "2026-07-20T21:02:05.000Z",
    }],
  }));
  if (url.includes("/api/conversations/channels/thread_reflection/messages")) return new Response(JSON.stringify({
    success: true,
    data: [{
      id: "message_reflection_request",
      direction: "inbound",
      role: "user",
      content: "Draft a personal reflection for This month. Call get_reflection_evidence with internal arguments.",
      status: "received",
      metadata: { kind: "reflection_generation", label: "This month · Jul 1–Jul 31", selectedCount: 2 },
      createdAt: "2026-07-22T21:57:00.000Z",
      updatedAt: "2026-07-22T21:57:00.000Z",
    }, {
      id: "message_reflection_result",
      direction: "outbound",
      role: "assistant",
      content: "## Highlights\n- Shipped onboarding",
      status: "delivered",
      metadata: {},
      createdAt: "2026-07-22T21:58:00.000Z",
      updatedAt: "2026-07-22T21:58:00.000Z",
    }],
  }));
  if (url.includes("/api/conversations/channels/thread_digest/messages")) return new Response(JSON.stringify({
    success: true,
    data: [{
      id: "message_brief_request",
      direction: "inbound",
      role: "user",
      content: [
        "Check the Operations Delivery board for ticket updates in the last 24 hours",
        "",
        "--- Context supplied by the app, not by me. Today is 2026-07-28 in America/New_York.",
        "Pinned Jira boards:",
        "- board_id 1002 \"Operations Delivery\"; columns: In Review [10083], Done [10001,10069]",
      ].join("\n"),
      status: "received",
      metadata: {
        kind: "digest_brief",
        briefId: "brief_1",
        briefName: "Morning Jira sweep",
        instruction: "Check the Operations Delivery board for ticket updates in the last 24 hours",
        date: "2026-07-28",
      },
      createdAt: "2026-07-28T11:00:00.000Z",
      updatedAt: "2026-07-28T11:00:00.000Z",
    }, {
      id: "message_brief_result",
      direction: "outbound",
      role: "assistant",
      content: "OPS-12 moved to In Review.",
      status: "sent",
      metadata: { kind: "digest_brief", briefName: "Morning Jira sweep" },
      createdAt: "2026-07-28T11:00:30.000Z",
      updatedAt: "2026-07-28T11:00:30.000Z",
    }],
  }));
  if (url.includes("/api/conversations/channels/thread_web/messages")) return new Response(JSON.stringify({
    success: true,
    data: Array.from({ length: 35 }, (_, index) => ({
      id: index === 14 ? "message_launch" : `message_web_${index}`,
      direction: index % 2 ? "outbound" : "inbound",
      role: index % 2 ? "assistant" : "user",
      content: index === 14 ? "We discussed the NeuralSearch launch plan." : `Web conversation message ${index + 1}`,
      status: "delivered",
      metadata: {},
      createdAt: `2026-07-20T20:${String(index).padStart(2, "0")}:00.000Z`,
      updatedAt: `2026-07-20T20:${String(index).padStart(2, "0")}:00.000Z`,
    })),
  }));
  if (url.includes("/api/conversations/search")) return new Response(JSON.stringify({
    success: true,
    data: {
      source: "algolia",
      hits: [{
        objectID: "message_launch",
        threadId: "thread_web",
        channel: "web",
        role: "user",
        content: "We discussed the NeuralSearch launch plan.",
        created_at: "2026-07-20T20:14:00.000Z",
      }],
    },
  }));
  if (url.endsWith("/api/activity/background")) return new Response(JSON.stringify({
    success: true,
    data: {
      chats: [{
        id: "owner", kind: "owner", name: "You", soul: "- Dry humour.", profile: "People: wife Sarah.",
        profileUpdatedAt: "2026-07-28T09:00:00.000Z", profileState: "stale", lastProfileRun: null,
        nextSweep: { pendingMessages: 1, needed: 4, at: null },
        lastReadAt: "2026-07-28T10:00:00.000Z", lastKeptAt: "2026-07-20T10:00:00.000Z",
        sweeps: [{
          id: "sweep_1", at: "2026-07-28T09:40:00.000Z", ranAt: "2026-07-28T10:00:00.000Z", status: "sent", error: null, summary: "Kept one fact.",
          changes: [{ action: "created", memoryId: "memory_1", title: "Sarah's birthday" }],
        }],
      }, {
        id: "area_group", kind: "group", name: "Sarah & me", soul: null, profile: null, profileUpdatedAt: null,
        profileState: "empty", lastProfileRun: null, sweeps: [],
        nextSweep: { pendingMessages: 5, needed: 4, at: "2099-01-01T12:00:00.000Z" },
        lastReadAt: null, lastKeptAt: null,
      }],
      digests: [{
        id: "message_brief_request", kind: "digest_brief", label: "Morning Jira sweep", at: "2026-07-28T11:00:00.000Z",
        draft: "OPS-12 moved to In Review.",
      }],
    },
  }));
  if (url.endsWith("/api/conversations/channels")) return new Response(JSON.stringify({
    success: true,
    data: [{
      id: "thread_web",
      channel: "web",
      address: "browser-agent",
      messageCount: 35,
      lastMessage: "Web conversation message 35",
      lastMessageAt: "2026-07-20T20:34:00.000Z",
      createdAt: "2026-07-20T20:00:00.000Z",
      updatedAt: "2026-07-20T20:34:00.000Z",
    }, {
      id: "thread_test",
      channel: "sms",
      address: "+17185551111",
      messageCount: 3,
      lastMessage: "Saved it as today's journal entry.",
      lastMessageAt: "2026-07-20T20:00:08.000Z",
      createdAt: "2026-07-20T20:00:00.000Z",
      updatedAt: "2026-07-20T20:00:00.000Z",
    }, {
      id: "thread_reflection",
      channel: "web",
      address: "reflection:1234567890abcdef1234",
      messageCount: 2,
      lastMessage: "## Highlights\n- Shipped onboarding",
      lastMessageAt: "2026-07-22T21:58:00.000Z",
      createdAt: "2026-07-22T21:57:00.000Z",
      updatedAt: "2026-07-22T21:58:00.000Z",
    }, {
      id: "thread_digest",
      channel: "sms",
      address: "digest:+17185551111",
      messageCount: 2,
      lastMessage: "OPS-12 moved to In Review.",
      lastMessageAt: "2026-07-28T11:00:30.000Z",
      createdAt: "2026-07-28T11:00:00.000Z",
      updatedAt: "2026-07-28T11:00:30.000Z",
    }, {
      id: "thread_group",
      channel: "sms",
      address: "group:3fa85f64-5717-4562-b3fc-2c963f66afa6",
      displayName: "Sarah & me",
      messageCount: 2,
      lastMessage: "On it, I'll remind you both here.",
      lastMessageAt: "2026-07-29T21:00:05.000Z",
      createdAt: "2026-07-29T21:00:00.000Z",
      updatedAt: "2026-07-29T21:00:05.000Z",
    }],
  }));
  if (url.includes("/api/conversations/channels/thread_group/messages")) return new Response(JSON.stringify({
    success: true,
    data: [{
      id: "message_group_1",
      direction: "inbound",
      role: "user",
      content: "Remind me to bring the print-outs Wednesday",
      providerMessageId: "SB_group_1",
      status: "received",
      metadata: { groupId: "3fa85f64-5717-4562-b3fc-2c963f66afa6", speaker: "+17185552222", speakerName: "Sarah" },
      createdAt: "2026-07-29T21:00:00.000Z",
      updatedAt: "2026-07-29T21:00:00.000Z",
    }, {
      id: "message_group_2",
      direction: "outbound",
      role: "assistant",
      content: "On it, I'll remind you both here.",
      providerMessageId: "SB_group_2",
      status: "sent",
      metadata: {},
      createdAt: "2026-07-29T21:00:05.000Z",
      updatedAt: "2026-07-29T21:00:05.000Z",
    }, {
      id: "message_group_3",
      direction: "inbound",
      role: "user",
      content: "leftovers for yall\n[Image: A plate of pasta in red sauce.]",
      providerMessageId: "SB_group_3",
      status: "received",
      metadata: { groupId: "3fa85f64-5717-4562-b3fc-2c963f66afa6", speaker: "+17185552222", speakerName: "Sarah", heldUntilNamed: true },
      createdAt: "2026-07-29T21:10:00.000Z",
      updatedAt: "2026-07-29T21:10:00.000Z",
    }, {
      id: "message_group_4",
      direction: "outbound",
      role: "tool",
      content: "view_image",
      status: "delivered",
      metadata: {
        toolCallId: "vision_1",
        input: { pictures: 1 },
        output: { success: true, data: { descriptions: ["[Image: A plate of pasta in red sauce.]"] } },
      },
      createdAt: "2026-07-29T21:11:00.000Z",
      updatedAt: "2026-07-29T21:11:00.000Z",
    }],
  }));
  if (url.endsWith("/api/integrations/tasks")) {
    Object.assign(taskPreferences, JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ success: true, data: taskPreferences }));
  }
  if (url.endsWith("/api/integrations/notifications")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    notificationSaves.push(body);
    return new Response(JSON.stringify({ success: true, data: { ...body, smsProvider: "twilio", optedOutAt: null } }));
  }
  if (url.endsWith("/api/integrations/soul")) {
    const { soul } = JSON.parse(String(init?.body ?? "{}")) as { soul: string | null };
    soulSaves.push(soul);
    ownerSoul = soul;
    return new Response(JSON.stringify({ success: true, data: { soul } }));
  }
  if (url.endsWith("/api/integrations")) return new Response(JSON.stringify({
    success: true,
    data: {
      secretStorageReady: true,
      soul: ownerSoul,
      twilio: { configured: false, status: "disconnected" },
      sendblue: { configured: false, status: "disconnected" },
      granola: { configured: false, status: "disconnected" },
      atlassian,
      notifications: {
        smsEnabled: false,
        smsProvider: "twilio",
        recipientPhone: null,
        timezone: "America/New_York",
        dailyDigestEnabled: false,
        dailyDigestTime: "09:00",
        quietHoursStart: "22:00",
        quietHoursEnd: "07:00",
        optedOutAt: null,
        trustedContacts: [],
        groupAllowAll: false,
        eveningCheckinTime: null,
        eveningCheckinPrompt: null,
      },
      tasks: { ...taskPreferences },
      checkinDefaults: {
        groupMorning: 'Write this morning\'s check-in for the group chat "{group}": two or three warm sentences.',
        groupEvening: 'Ask the group chat "{group}" how today went.',
        ownerEvening: "Ask me how today went, in one warm line.",
      },
      webhookPaths: {
        sms: "/api/webhooks/twilio/sms",
        status: "/api/webhooks/twilio/status",
        sendblueInbound: "/api/webhooks/sendblue/inbound",
        sendblueStatus: "/api/webhooks/sendblue/status",
      },
    },
  }));
  if (url.includes("/api/reflections/period")) return new Response(JSON.stringify({
    success: true,
    data: {
      range: {
        preset: "month", key: "month:2026-07", label: "This month · Jul 1–Jul 31",
        start: "2026-07-01T04:00:00.000Z", endExclusive: "2026-08-01T04:00:00.000Z",
        startDate: "2026-07-01", endDate: "2026-07-31", timezone: "America/New_York",
      },
      scope_key: "reflection:1234567890abcdef1234",
      scope: { life_area_ids: [], sources: ["memories", "todos"] },
      memories: [],
      todos: [],
      memory_candidates: [{
        id: "memory_win", title: "Shipped onboarding", content: "Reduced setup friction.", kind: "note",
        tags: ["highlight"], life_area_id: "area_work", life_area_name: "Work", life_area_slug: "work",
        occurred_at: "2026-07-10T14:00:00.000Z", review_worthy: true,
        created_at: "2026-07-10T14:00:00.000Z", updated_at: "2026-07-10T14:00:00.000Z",
      }],
      todo_candidates: [],
      selected: [],
      draft: null,
    },
  }));
  return new Response(JSON.stringify({ success: true, data: [] }));
}));


/** The in-page question that replaced `window.confirm`, which the macOS app's webview never draws. */
async function answerConfirm(answer: string) {
  const question = await screen.findByRole("dialog", { name: "Are you sure?" });
  await userEvent.click(within(question).getByRole("button", { name: answer }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Are you sure?" })).not.toBeInTheDocument());
}

it("renders the standalone assistant shell and overview", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>);
  expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
  expect(screen.getByText("Fieldnote")).toBeInTheDocument();

  // A due date and the reminder asked for around it belong to one task, and two
  // rows for it read as a duplicate. A due date that only ever carried a day
  // must also not claim midnight.
  const reminders = screen.getByText("Coming up").closest("article") as HTMLElement;
  const rows = within(reminders).getAllByText("Review RFC for Alex");
  expect(rows).toHaveLength(1);
  const row = rows[0].closest(".list-row") as HTMLElement;
  expect(within(row).getByText("Due Jul 29")).toBeInTheDocument();
  expect(within(row).getByText("Reminder")).toBeInTheDocument();
  expect(within(row).getByText("Jul 29 · 9:00 AM")).toBeInTheDocument();
  expect(within(row).getByText("Due")).toBeInTheDocument();
});

/**
 * The mood chart is the owner's own by default. With a group chat there is a
 * Shared view: the bar is the combined score and each person's own score is a
 * mark on it, so a 2 and a 4 do not simply read as a 3. The choice sticks.
 */
it("charts my own moods by default and switches to the shared ones, each person marked", async () => {
  moodTrendRequests.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(<QueryClientProvider client={client}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>);
  const card = (await screen.findByText("How the days have felt")).closest("article") as HTMLElement;
  expect(within(card).getByRole("button", { name: "Mine" })).toHaveAttribute("aria-pressed", "true");
  expect(within(card).getByLabelText(/Jul 2[67]: calm, 4 of 5/)).toBeInTheDocument();
  expect(within(card).getByText("calm")).toBeInTheDocument();
  expect(moodTrendRequests).toEqual([]);
  expect(card.querySelectorAll(".mood-mark")).toHaveLength(0);

  await userEvent.click(within(card).getByRole("button", { name: "Shared" }));
  expect(await within(card).findByText("Sarah drained 2 · you good 4")).toBeInTheDocument();
  expect(moodTrendRequests).toEqual(["shared"]);
  const column = within(card).getByLabelText(/Sarah drained 2 · you good 4, 3 of 5/);
  const marks = column.querySelectorAll(".mood-mark");
  expect(marks).toHaveLength(2);
  expect(marks[0]).toHaveAttribute("title", "Sarah: drained, 2 of 5");
  expect(marks[1]).toHaveAttribute("title", "you: good, 4 of 5");
  expect(within(card).getByRole("button", { name: "Shared" })).toHaveAttribute("aria-pressed", "true");
  // With more than one group charted, the caption says which one the latest entry is from.
  expect(within(card).getByText(/in Home on Jul 2[78]/)).toBeInTheDocument();
  expect(within(card).getByLabelText(/Family · Mom cheerful 4 · you good 4, 4 of 5/)).toBeInTheDocument();

  // Remembered on the next visit.
  unmount();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>);
  const again = (await screen.findByText("How the days have felt")).closest("article") as HTMLElement;
  expect(within(again).getByRole("button", { name: "Shared" })).toHaveAttribute("aria-pressed", "true");
  expect(await within(again).findByText("Sarah drained 2 · you good 4")).toBeInTheDocument();
});

/** Without a group chat there is nothing to share, so the card has no toggle. */
it("hides the mood toggle when there are no group chats", async () => {
  servedLifeAreas = lifeAreas.filter(area => !area.is_group);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>);
  const card = (await screen.findByText("How the days have felt")).closest("article") as HTMLElement;
  await within(card).findByText("calm");
  expect(within(card).queryByRole("button", { name: "Shared" })).not.toBeInTheDocument();
});

/**
 * Three tabs is the point of the rail, so the pages about the app rather than
 * about your work are one row down and one click in — but still reachable.
 */
it("keeps how it works and settings in the sidebar's footer menu", async () => {
  renderAt("/");
  expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "How it works" })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: /More/ }));
  const menu = screen.getByRole("menu");
  expect(within(menu).getByRole("menuitem", { name: "How it works" })).toHaveAttribute("href", "/setup");
  await userEvent.click(within(menu).getByRole("menuitem", { name: "Settings" }));
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  // Choosing something closes the menu behind you.
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
});

/**
 * The theme is an attribute on <html> and a tint on the browser chrome, so it
 * outlives the React tree that set it and has to be restored on the next visit.
 */
it("switches the theme from the sidebar and remembers the choice", async () => {
  window.localStorage.clear();
  const meta = document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  document.head.append(meta);
  try {
    const first = renderAt("/");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    // Nothing is stored yet, so the app follows the system, which jsdom reports
    // as light because it implements no colour-scheme query at all.
    expect(document.documentElement.dataset.theme).toBe("light");

    const appearance = () => screen.getByRole("group", { name: "Appearance" });
    await userEvent.click(within(appearance()).getByRole("button", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe("#101113");
    expect(window.localStorage.getItem("fieldnote:theme")).toBe("dark");

    first.unmount();
    renderAt("/");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    expect(within(appearance()).getByRole("button", { name: "Dark" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement.dataset.theme).toBe("dark");

    await userEvent.click(within(appearance()).getByRole("button", { name: "System" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(window.localStorage.getItem("fieldnote:theme")).toBe("system");
  } finally {
    meta.remove();
    window.localStorage.clear();
  }
});

/**
 * Collapsing the rail takes the labels off rows that are still there, so the test
 * asserts the links survive it — and that the choice outlives the tree, since a
 * rail you have to re-collapse on every visit is not a preference.
 */
it("collapses the sidebar to a rail and remembers it", async () => {
  window.localStorage.clear();
  try {
    const shell = () => document.querySelector(".app-shell");
    const first = renderAt("/");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    expect(shell()).toHaveAttribute("data-rail", "full");

    await userEvent.click(screen.getByRole("button", { name: "Collapse the navigation" }));
    expect(shell()).toHaveAttribute("data-rail", "collapsed");
    // Icon-only is a matter of CSS; every page has to stay reachable and named.
    expect(screen.getByRole("link", { name: "Memory" })).toHaveAttribute("href", "/memories");
    expect(window.localStorage.getItem("fieldnote:nav-collapsed")).toBe("true");

    first.unmount();
    renderAt("/");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    expect(shell()).toHaveAttribute("data-rail", "collapsed");

    await userEvent.click(screen.getByRole("button", { name: "Expand the navigation" }));
    expect(shell()).toHaveAttribute("data-rail", "full");
    expect(window.localStorage.getItem("fieldnote:nav-collapsed")).toBe("false");
  } finally {
    window.localStorage.clear();
  }
});

/** The panel stays mounted once opened, so "open" is a state, not presence. */
const agentPanel = () => document.querySelector(".agent-studio-panel");
/**
 * Both halves matter: the app's own wrapper and the chat widget, which keeps its
 * own open flag. Asserting only the wrapper would pass while the chat itself
 * stayed shut.
 */
const agentPanelIsOpen = () => agentPanel()?.getAttribute("data-open") === "true"
  && Boolean(document.querySelector(".ais-Chat-container--open"));
/** The widget schedules its own render, so opening settles a few ticks later. */
const expectPanel = (open: boolean) =>
  waitFor(() => expect(agentPanelIsOpen()).toBe(open), { timeout: 3000 });

describe("agent side panel", () => {
  it("opens from any page with Cmd+I and survives navigation", async () => {
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    // Nothing is mounted until the agent is asked for.
    expect(agentPanel()).toBeNull();

    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);
    const mounted = agentPanel();
    await userEvent.type(screen.getByPlaceholderText(/Ask about your work/), "half a thought");

    await userEvent.click(screen.getByRole("link", { name: "Memory" }));
    expect(await screen.findByText("Memory, made useful.")).toBeInTheDocument();
    // The same element, not a remount: the conversation has to outlive the route.
    expect(agentPanel()).toBe(mounted);
    expect(agentPanelIsOpen()).toBe(true);
    // Chat state lives in the widget, which is rebuilt if any of its props stop
    // being identical between renders. A surviving draft proves it was not.
    expect(screen.getByPlaceholderText(/Ask about your work/)).toHaveValue("half a thought");

    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(false);
    expect(agentPanel()).toBe(mounted);
  });

  it("redirects the retired /chat route home with the panel open", async () => {
    renderAt("/chat");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    await expectPanel(true);
    expect(screen.queryByRole("link", { name: "Agent" })).not.toBeInTheDocument();
  });

  it("opens from the floating launcher", async () => {
    renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: /Ask Fieldnote/ }));
    await expectPanel(true);
  });

  /**
   * The panel covers a corner of the page rather than taking a column out of it,
   * and how much of the corner is a choice that outlives one answer.
   */
  it("expands and collapses the panel from its header", async () => {
    renderAt("/");
    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);
    expect(agentPanel()).toHaveAttribute("data-expanded", "false");

    await userEvent.click(screen.getByRole("button", { name: "Expand the agent panel" }));
    await waitFor(() => expect(agentPanel()).toHaveAttribute("data-expanded", "true"));
    expect(document.querySelector(".ais-Chat-container--maximized")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Collapse the agent panel" }));
    await waitFor(() => expect(agentPanel()).toHaveAttribute("data-expanded", "false"));
    expect(document.querySelector(".ais-Chat-container--maximized")).toBeNull();
  });

  /**
   * A prefilled sentence is an invitation, not a command: the point of the chips
   * on Today is that the agent gets your words, so the draft has to arrive
   * editable and unsent.
   */
  it("starts a sentence from Today without sending it", async () => {
    renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "Add a todo" }));
    await expectPanel(true);
    const composer = screen.getByPlaceholderText(/Ask about your work/);
    await waitFor(() => expect(composer).toHaveValue("Add a todo to "));
    // Still on the empty state, so nothing was sent on the user's behalf.
    expect(screen.getByText("What should we work through?")).toBeInTheDocument();

    await userEvent.type(composer, "call the venue");
    expect(composer).toHaveValue("Add a todo to call the venue");
  });

  it("reads past conversations in the panel and hands the thread to History", async () => {
    renderAt("/");
    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);

    await userEvent.click(screen.getByRole("button", { name: "Conversations" }));
    const threads = await screen.findByRole("complementary", { name: "Conversations" });
    await userEvent.click(await within(threads).findByRole("button", { name: /Web agent/ }));
    expect(await within(threads).findByText("We discussed the NeuralSearch launch plan.")).toBeInTheDocument();
    // Traces and workflow blocks are the archive's job, and it is one link away.
    expect(within(threads).getByRole("link", { name: /Open the full thread/ }))
      .toHaveAttribute("href", "/history?thread=thread_web");

    // The live chat was covered, not closed, so the conversation is still there.
    await userEvent.click(within(threads).getByRole("button", { name: "Live chat" }));
    expect(screen.queryByRole("complementary", { name: "Conversations" })).toBeNull();
    expect(agentPanelIsOpen()).toBe(true);
  });

  /**
   * A result is matched back to the call it answers, and the widget will settle
   * for a match on the tool's *name* — which puts the second result on the first
   * call. Asking twice for the same tool is ordinary ("start it", then "it's
   * done"), and used to leave the second card spinning on a change that had
   * already been saved, with no reply after it, because the turn only continues
   * once every call it made has settled.
   */
  it("finishes the card the second time the agent reaches for one tool", async () => {
    const changesStatus = (toolCallId: string, status: string) => [
      { type: "start", messageId: `asst_${toolCallId}` },
      { type: "tool-input-available", toolCallId, toolName: "set_todo_status", input: { id: "todo_reminder", status } },
      { type: "finish" },
    ];
    const says = (id: string, text: string) => [
      { type: "start", messageId: `asst_${id}` },
      { type: "text-start", id },
      { type: "text-delta", id, delta: text },
      { type: "text-end", id },
      { type: "finish" },
    ];
    agentStream = [
      changesStatus("call_1", "in_progress"), says("said_1", "Marked it in progress."),
      changesStatus("call_2", "done"), says("said_2", "Marked it done."),
    ];

    renderAt("/");
    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    const composer = within(panel).getByPlaceholderText(/Ask about your work/);

    const send = async (text: string) => {
      await userEvent.type(composer, text);
      await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));
    };

    await send("Alex RFC is in progress");
    expect(await within(panel).findByText("Marked it in progress.")).toBeInTheDocument();

    await send("RFC for Alex is done");
    expect(await within(panel).findByText("Marked it done.")).toBeInTheDocument();

    expect(within(panel).getAllByText("Task status updated")).toHaveLength(2);
    expect(within(panel).queryByText("One moment…")).toBeNull();
  });

  /**
   * A tool the browser has no handler for is left to the widget's fallback,
   * which queues its result behind the stream that is waiting on it. The turn
   * never ends, Stop cannot free the queue, and nothing typed afterwards is
   * sent. Every published tool therefore has to be handled here, even those the
   * server only refuses on the web channel.
   */
  it("answers a group-chat tool the web channel refuses, and keeps the composer working", async () => {
    agentStream = [
      [
        { type: "start", messageId: "asst_react" },
        { type: "tool-input-available", toolCallId: "call_react", toolName: "react_to_message", input: { reaction: "like" } },
        { type: "finish" },
      ],
      [
        { type: "start", messageId: "asst_after_react" },
        { type: "text-start", id: "after_react" },
        { type: "text-delta", id: "after_react", delta: "Nice, that is all done." },
        { type: "text-end", id: "after_react" },
        { type: "finish" },
      ],
      [
        { type: "start", messageId: "asst_follow_up" },
        { type: "text-start", id: "follow_up" },
        { type: "text-delta", id: "follow_up", delta: "Nothing went wrong." },
        { type: "text-end", id: "follow_up" },
        { type: "finish" },
      ],
    ];

    renderAt("/");
    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    const composer = within(panel).getByPlaceholderText(/Ask about your work/);

    await userEvent.type(composer, "This is done now");
    await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));
    expect(await within(panel).findByText("Nice, that is all done.")).toBeInTheDocument();
    expect(requestedUrls.some(url => url.includes("/api/agent/tools/react_to_message"))).toBe(true);

    await userEvent.type(composer, "I think something went wrong");
    await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));
    expect(await within(panel).findByText("Nothing went wrong.")).toBeInTheDocument();
  });

  /** A tool Agent Studio publishes without a browser handler jams the chat, so the two lists must match. */
  it("has a browser handler for every tool Agent Studio publishes", () => {
    const published = (clientTools as Array<{ function: { name: string } }>).map(tool => tool.function.name).sort();
    expect(Object.keys(toolActivityMeta).sort()).toEqual(published);
  });
});

/**
 * What the widget put on the wire, which is the only place an attachment is
 * observable: it travels as turn context rather than as anything the user typed.
 */
function lastTurnContext(): Record<string, string> {
  const request = vi.mocked(fetch).mock.calls
    .filter(call => String(call[0]).includes("/agent-studio/1/agents/")).at(-1);
  const body = JSON.parse(String(request?.[1]?.body ?? "{}")) as {
    messages?: Array<{ metadata?: { turnContext?: Record<string, string> } }>;
  };
  return body.messages?.at(-1)?.metadata?.turnContext ?? {};
}

/** What the demo chat posted, which the panel may have prefixed for it. */
function lastChatMessage(): string | undefined {
  const request = vi.mocked(fetch).mock.calls
    .filter(call => String(call[0]).endsWith("/api/chat")).at(-1);
  return (JSON.parse(String(request?.[1]?.body ?? "{}")) as { content?: string }).content;
}

describe("attaching a record to the agent", () => {
  /**
   * The point of the paperclip is that the sentence after it can be short. The
   * record has to arrive whole — a parent with the ids and states of its steps —
   * or "the outline is done" is still a question about which outline.
   */
  it("carries an attached task into the turn and spends it on send", async () => {
    agentStream = [[
      { type: "start", messageId: "asst_attached" },
      { type: "text-start", id: "attached" },
      { type: "text-delta", id: "attached", delta: "Closed that step and added the next one." },
      { type: "text-end", id: "attached" },
      { type: "finish" },
    ]];
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();

    const row = taskRow("Prepare the DevCon demo");
    await userEvent.click(within(row).getByRole("button", { name: "Attach to chat: Prepare the DevCon demo" }));
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    expect(within(panel).getByText("Task")).toBeInTheDocument();
    expect(within(panel).getByText("Prepare the DevCon demo")).toBeInTheDocument();

    await userEvent.type(
      within(panel).getByPlaceholderText(/Ask about your work/),
      "the outline is done, follow it up with a rehearsal",
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));
    expect(await within(panel).findByText("Closed that step and added the next one.")).toBeInTheDocument();

    const context = lastTurnContext();
    expect(context.attachedRecordCount).toBe("1");
    const attached = JSON.parse(context.attachedRecords) as Array<Record<string, unknown>>;
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ type: "todo", id: "todo_1", status: "pending" });
    expect(attached[0].subtasks).toEqual([{ id: "todo_sub", title: "Write the outline", status: "done" }]);

    // No Soul and no facts: nothing blank is sent in their place.
    expect(context.soul).toBeUndefined();
    expect(context.ownerFacts).toBeUndefined();

    // The message stayed the user's own sentence, and the chip went with it.
    expect(within(panel).getByText("the outline is done, follow it up with a rehearsal")).toBeInTheDocument();
    await waitFor(() => expect(
      within(panel).queryByRole("button", { name: /^Remove Prepare the DevCon demo/ }),
    ).toBeNull());
  });

  /** The browser turn carries the owner's Soul and the facts for what was typed, as a text turn does. */
  it("carries the owner's Soul and relevant memories into a browser turn", async () => {
    turnMemory = {
      soul: "- Keep it short.",
      ownerFacts: [{ title: "Food", content: "Allergic to shellfish", tags: ["preference"] }],
    };
    agentStream = [[
      { type: "start", messageId: "asst_soul" },
      { type: "text-start", id: "soul" },
      { type: "text-delta", id: "soul", delta: "Skip the shrimp." },
      { type: "text-end", id: "soul" },
      { type: "finish" },
    ]];
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    await userEvent.keyboard("{Meta>}i{/Meta}");
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    await waitFor(() => expect(requestedUrls.some(url => url.includes("/api/agent/context"))).toBe(true));
    await userEvent.type(within(panel).getByPlaceholderText(/Ask about your work/), "what should I order?");
    const before = requestedUrls.length;
    await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));
    // Sending looks the message up at once, so the links in it are readable before the agent asks.
    await waitFor(() => expect(requestedUrls.slice(before).some(url => url.includes("/api/agent/context"))).toBe(true));
    expect(await within(panel).findByText("Skip the shrimp.")).toBeInTheDocument();
    const context = lastTurnContext();
    expect(context.soul).toBe("- Keep it short.");
    expect(JSON.parse(context.ownerFacts)).toEqual(["Food: Allergic to shellfish"]);
  });

  /** A subtask is attachable in its own right, and says which task it belongs to. */
  it("names the parent of an attached subtask", async () => {
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    await userEvent.click(within(taskRow("Prepare the DevCon demo")).getByText("1/1"));

    await userEvent.click(within(taskRow("Write the outline"))
      .getByRole("button", { name: "Attach to chat: Write the outline" }));
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    expect(within(panel).getByText("Subtask")).toBeInTheDocument();

    await userEvent.type(within(panel).getByPlaceholderText(/Ask about your work/), "this one is done");
    await userEvent.click(within(panel).getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(lastTurnContext().attachedRecords).toBeDefined());
    expect(JSON.parse(lastTurnContext().attachedRecords)[0]).toMatchObject({
      type: "subtask",
      id: "todo_sub",
      parent_id: "todo_1",
      parent_title: "Prepare the DevCon demo",
    });
  });

  /**
   * Pressing the same paperclip twice is someone checking it worked, not someone
   * asking for the record twice.
   */
  it("attaches a memory once and lets it be taken back off", async () => {
    renderAt("/memories");
    expect(await screen.findByText("Memory, made useful.")).toBeInTheDocument();

    const attach = await screen.findByRole("button", { name: "Attach to chat: Talk framing" });
    await userEvent.click(attach);
    await expectPanel(true);
    const panel = agentPanel() as HTMLElement;
    await userEvent.click(screen.getByRole("button", { name: "Attached to chat: Talk framing" }));
    expect(within(panel).getAllByText("Memory")).toHaveLength(1);

    await userEvent.click(within(panel).getByRole("button", { name: "Remove Talk framing from the message" }));
    expect(within(panel).queryByText("Memory")).toBeNull();
  });

  /** Reflection evidence is attachable too, so a highlight can be talked through. */
  it("attaches reflection evidence from the evidence list", async () => {
    renderAt("/reflections");
    expect(await screen.findByText("Reflections.")).toBeInTheDocument();

    await userEvent.click(await screen.findByRole("button", { name: "Attach to chat: Shipped onboarding" }));
    await expectPanel(true);
    expect(within(agentPanel() as HTMLElement).getByText("Shipped onboarding")).toBeInTheDocument();
  });

  /**
   * Turn context is validated for shape and length on the way in, so a rejected
   * payload would lose the whole turn rather than one over-long note.
   */
  it("keeps the serialized records inside the context contract", () => {
    const long = Array.from({ length: 8 }, (_, index) => memoryAttachment(
      memory({ id: `memory_${index}`, content: "x".repeat(4000) }) as unknown as Memory,
    ));
    const context = serializeAttachments(long);
    expect(context.attachedRecordCount).toBe("5");
    expect(context.attachedRecords.length).toBeLessThanOrEqual(3500);
    const records = JSON.parse(context.attachedRecords) as Array<{ id: string; content: string }>;
    expect(records.map(record => record.id)).toEqual([
      "memory_0", "memory_1", "memory_2", "memory_3", "memory_4",
    ]);
    // A truncated note says so rather than stopping mid-word with no sign.
    expect(records[0].content).toMatch(/x…$/);
    expect(records[0].content.length).toBeLessThan(300);

    expect(serializeAttachments([])).toEqual({});
  });

  /** Nulls the agent would have to reason about the absence of are left out. */
  it("sends only the fields a record actually has", () => {
    const bare = todoAttachment(todo({ due_at: null, priority: null }) as unknown as Todo);
    expect(bare.record).toEqual({
      type: "todo",
      id: "todo_1",
      title: "Prepare the DevCon demo",
      status: "pending",
      life_area: "Work",
    });
  });
});

describe("universal search", () => {
  const openPalette = async () => {
    await userEvent.keyboard("{Meta>}k{/Meta}");
    const palette = await screen.findByRole("dialog");
    await userEvent.type(
      within(palette).getByLabelText("Search memories, todos, and conversations"),
      "the",
    );
    return palette;
  };

  it("groups results across memories, todos, and conversations", async () => {
    renderAt("/");
    expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
    const palette = await openPalette();

    expect(await within(palette).findByRole("option", { name: /Talk framing/ })).toBeInTheDocument();
    expect(within(palette).getByRole("option", { name: /Prepare the DevCon demo/ })).toBeInTheDocument();
    expect(within(palette).getByRole("option", { name: /NeuralSearch launch plan/ })).toBeInTheDocument();
    expect(within(palette).getByText("Conversation history")).toBeInTheDocument();
    // Counts come from the endpoint rather than the rendered rows.
    expect(within(palette).getByRole("button", { name: "Everything 4" })).toBeInTheDocument();

    await userEvent.click(within(palette).getByRole("button", { name: /^Todos/ }));
    await waitFor(() => expect(within(palette).queryByRole("option", { name: /Talk framing/ })).not.toBeInTheDocument());
    expect(within(palette).getByRole("option", { name: /Prepare the DevCon demo/ })).toBeInTheDocument();
    expect(requestedUrls.some(url => url.includes("/api/search") && url.includes("types=todo"))).toBe(true);

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("opens the memory a result points at", async () => {
    renderAt("/");
    const palette = await openPalette();
    await userEvent.click(await within(palette).findByRole("option", { name: /Talk framing/ }));

    const editor = await screen.findByRole("dialog");
    expect(editor).toHaveTextContent("Edit memory");
    expect(within(editor).getByDisplayValue("Talk framing")).toBeInTheDocument();
  });

  it("walks arrow keys down the rendered order, not the response order", async () => {
    renderAt("/");
    const palette = await openPalette();
    await within(palette).findByRole("option", { name: /Talk framing/ });

    // Rendered order is the agent, both memories, the todo, then the message —
    // the endpoint returns the second memory last.
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(within(palette).getByRole("option", { name: /Prepare the DevCon demo/ }))
      .toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{Enter}");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    expect(await screen.findByRole("dialog")).toHaveTextContent("Edit task");
  });

  it("keeps the highlighted row in view", async () => {
    // The result list scrolls, and jsdom has no layout, so the call is the only
    // observable part of following the highlight past the fold.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      renderAt("/");
      const palette = await openPalette();
      await within(palette).findByRole("option", { name: /Talk framing/ });
      scrollIntoView.mockClear();

      await userEvent.keyboard("{ArrowDown}");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("asks the agent on Enter without picking a row", async () => {
    renderAt("/");
    const palette = await openPalette();
    // The agent row is selected by default, so Enter needs no navigation.
    expect(await within(palette).findByRole("option", { name: /Ask the agent/ }))
      .toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{Enter}");
    await expectPanel(true);
    // Handing the question over sends it; it does not wait for a second Enter.
    const sent = await within(agentPanel() as HTMLElement).findByRole("article");
    expect(sent).toHaveAttribute("data-role", "user");
    expect(sent).toHaveTextContent("the");
    expect(screen.getByPlaceholderText(/Ask about your work/)).toHaveValue("");
  });
});

/** Without Agent Studio credentials the same shortcut has to reach the demo chat. */
describe("fallback agent panel", () => {
  it("takes over the panel and sends through the local demo chat", async () => {
    vi.stubEnv("VITE_ALGOLIA_AGENT_ID", "");
    try {
      renderAt("/");
      expect(await screen.findByText("Your day, in focus.")).toBeInTheDocument();
      await userEvent.keyboard("{Meta>}k{/Meta}");
      const palette = await screen.findByRole("dialog");
      await userEvent.type(within(palette).getByLabelText("Search memories, todos, and conversations"), "wifi");
      await userEvent.click(await within(palette).findByRole("option", { name: /Ask the agent/ }));

      const panel = await screen.findByRole("complementary", { name: "Fieldnote agent" });
      expect(within(panel).getByText("Local demo mode")).toBeInTheDocument();
      // The handed-over question is sent, not parked in the composer.
      await waitFor(() => expect(requestedUrls.some(url => url.endsWith("/api/chat"))).toBe(true));
      const composer = within(panel).getByLabelText("Message the agent");
      expect(composer).toHaveValue("");

      await userEvent.click(await within(panel).findByRole("button", { name: /Remember that my conference talk/ }));
      expect(composer).toHaveValue("Remember that my conference talk is about NeuralSearch.");
      const before = requestedUrls.length;
      await userEvent.click(within(panel).getByRole("button", { name: "Send" }));
      await waitFor(() => expect(
        requestedUrls.slice(before).some(url => url.endsWith("/api/chat")),
      ).toBe(true));
      expect(composer).toHaveValue("");

      await userEvent.click(within(panel).getByRole("button", { name: "Close agent panel" }));
      await waitFor(() => expect(panel.getAttribute("data-open")).toBe("false"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("receives a prefilled sentence without sending it", async () => {
    vi.stubEnv("VITE_ALGOLIA_AGENT_ID", "");
    try {
      renderAt("/");
      await userEvent.click(await screen.findByRole("button", { name: "Remember something" }));
      const panel = await screen.findByRole("complementary", { name: "Fieldnote agent" });
      expect(within(panel).getByLabelText("Message the agent")).toHaveValue("Remember that ");
      expect(within(panel).getByText("Start with what’s on your mind.")).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("clears what is typed in the composer without sending it", async () => {
    vi.stubEnv("VITE_ALGOLIA_AGENT_ID", "");
    try {
      renderAt("/");
      await userEvent.click(await screen.findByRole("button", { name: "Remember something" }));
      const panel = await screen.findByRole("complementary", { name: "Fieldnote agent" });
      const composer = within(panel).getByLabelText("Message the agent");
      expect(composer).toHaveValue("Remember that ");
      const before = requestedUrls.length;

      await userEvent.click(within(panel).getByRole("button", { name: "Clear input" }));
      expect(composer).toHaveValue("");
      expect(composer).toHaveFocus();
      // Nothing to clear, so the button goes away, and nothing was sent.
      expect(within(panel).queryByRole("button", { name: "Clear input" })).toBeNull();
      expect(requestedUrls.slice(before).some(url => url.endsWith("/api/chat"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /**
   * `/api/chat` takes a sentence and nothing else, so here the attachment has to
   * go in as text. The chip is the same either way.
   */
  it("writes an attached record into the message it cannot send as context", async () => {
    vi.stubEnv("VITE_ALGOLIA_AGENT_ID", "");
    try {
      renderAt("/memories");
      expect(await screen.findByText("Memory, made useful.")).toBeInTheDocument();
      await userEvent.click(await screen.findByRole("button", { name: "Attach to chat: Talk framing" }));

      const panel = await screen.findByRole("complementary", { name: "Fieldnote agent" });
      expect(within(panel).getByText("Talk framing")).toBeInTheDocument();
      await userEvent.type(within(panel).getByLabelText("Message the agent"), "what did I mean by this?");
      await userEvent.click(within(panel).getByRole("button", { name: "Send" }));

      await waitFor(() => expect(lastChatMessage()).toBe(
        "[Attached record]\n- Talk framing\n\nwhat did I mean by this?",
      ));
      expect(within(panel).queryByText("Talk framing")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** Settings shows one tab at a time; a test that crosses tabs clicks the menu like a person would. */
const openTab = (name: RegExp) => userEvent.click(screen.getByRole("tab", { name }));

it("renders secure messaging and event integration settings", async () => {
  window.localStorage.clear();
  // Sections used to remember being open; they are always open now, and the old key goes.
  window.localStorage.setItem("fieldnote:settings-sections", JSON.stringify({ "delivery-schedule": true }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /General/ })).toHaveAttribute("aria-selected", "true");
  expect(window.localStorage.getItem("fieldnote:settings-sections")).toBeNull();
  await openTab(/Messaging/);
  expect(screen.getByText("Message provider")).toBeInTheDocument();
  // The schedule is not a provider setting; it has a tab of its own.
  expect(screen.queryByText("Delivery schedule")).not.toBeInTheDocument();
  expect(screen.getByText("Twilio SMS")).toBeInTheDocument();
  expect(screen.queryByDisplayValue(/secret/i)).not.toBeInTheDocument();
  // Sendblue is the other half of the toggle, and its form replaces Twilio's.
  await userEvent.click(screen.getByRole("tab", { name: /Sendblue/ }));
  expect(screen.getByText("Sendblue iMessage")).toBeInTheDocument();
  expect(screen.queryByText("Twilio SMS")).not.toBeInTheDocument();
  // The tapback and threading tools have no UI of their own, so this panel is
  // the only place they are announced.
  expect(screen.getByText(/reply with a tapback instead of a message/)).toBeInTheDocument();
  expect(screen.getByLabelText("API key ID")).toHaveValue("");
  await openTab(/Schedule/);
  expect(screen.getByText("Delivery schedule")).toBeInTheDocument();
  // Every section is open: the schedule's controls are there without a click.
  expect(screen.getByRole("button", { name: /Save SMS schedule/ })).toBeVisible();
  await openTab(/Connections/);
  expect(screen.getByText("Meeting notes")).toBeInTheDocument();
  expect(screen.getByText("Jira & Confluence")).toBeInTheDocument();
  await openTab(/Advanced/);
  // Search mode, its actions, and the index names share one panel now.
  expect(screen.getByText("Search mode")).toBeInTheDocument();
  expect(screen.getByText("devcon_assistant_todos")).toBeInTheDocument();
  const explainer = screen.getByText("The consistency contract").closest("details") as HTMLDetailsElement;
  expect(explainer.open).toBe(false);
  await userEvent.click(screen.getByText("Danger zone"));
  await userEvent.click(screen.getByRole("button", { name: "Replace with demo data" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("This cannot be undone");
  const destructiveButton = screen.getByRole("button", { name: "Delete and seed" });
  expect(destructiveButton).toBeDisabled();
  await userEvent.type(within(dialog).getByRole("textbox"), "SEED");
  expect(destructiveButton).toBeEnabled();
});

/**
 * After a deploy the provider still calls the old tunnel, and nothing in the
 * app fails loudly. The Settings page shows the origin it was served from
 * beside the webhook field so the move is visible and one click fixes it.
 */
it("offers the origin the app is served from as the webhook URL", async () => {
  const original = window.location;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...original, origin: "https://assistant.example.com" },
  });
  window.localStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/settings?tab=messaging"]}><App /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Settings.")).toBeInTheDocument();
    // Nothing saved yet, so the field starts as the current origin and the
    // endpoints the provider will be pointed at are spelled out.
    const field = screen.getByLabelText("Public HTTPS URL");
    expect(field).toHaveValue("https://assistant.example.com");
    expect(screen.getByText("Matches where this app is running.")).toBeInTheDocument();
    expect(screen.getByText("https://assistant.example.com/api/webhooks/twilio/sms")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect & configure" })).toBeInTheDocument();
    // Typing an older URL brings the current one back as a one-click fix.
    await userEvent.clear(field);
    await userEvent.type(field, "https://old-tunnel.ngrok-free.app");
    expect(screen.queryByText("Matches where this app is running.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use this URL" }));
    expect(field).toHaveValue("https://assistant.example.com");
  } finally {
    Object.defineProperty(window, "location", { configurable: true, value: original });
  }
});

it("keeps the webhook field empty in development, where the origin is plain HTTP", async () => {
  window.localStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=messaging"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  expect(screen.getByLabelText("Public HTTPS URL")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Use this URL" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Connect Twilio" })).toBeInTheDocument();
});

it("badges a group chat's classification and renames it inline", async () => {
  window.localStorage.clear();
  lifeAreaPatches.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=organize"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  await userEvent.click(screen.getByText("Classifications"));
  expect(await screen.findByText("Group chat")).toBeInTheDocument();
  expect(screen.getAllByText("Default classification")).toHaveLength(2);
  // The defaults cannot be renamed or removed; the group's area can be both.
  expect(screen.queryByRole("button", { name: "Rename Work" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Rename Home" }));
  const field = screen.getByLabelText("New name for Home");
  await userEvent.clear(field);
  await userEvent.type(field, "Sarah & me{Enter}");
  expect(await screen.findByText("Classification renamed")).toBeInTheDocument();
  expect(lifeAreaPatches).toEqual([{ id: "area_group", body: { name: "Sarah & me" } }]);
});

/** The owner's evening question is one switch beside the daily digest, and off is null. */
it("saves the owner's evening check-in time with the SMS schedule", async () => {
  window.localStorage.clear();
  notificationSaves.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=schedule"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  const time = screen.getByLabelText("Evening check-in time");
  expect(time).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: /Save SMS schedule/ }));
  await waitFor(() => expect(notificationSaves).toHaveLength(1));
  expect(notificationSaves[0].eveningCheckinTime).toBe(null);

  expect(screen.getByLabelText("My evening check-in wording")).not.toBeVisible();
  await userEvent.click(screen.getByRole("checkbox", { name: "My evening check-in" }));
  expect(time).toBeEnabled();
  fireEvent.change(time, { target: { value: "21:15" } });
  await userEvent.click(screen.getByRole("button", { name: /Save SMS schedule/ }));
  await waitFor(() => expect(notificationSaves).toHaveLength(2));
  expect(notificationSaves[1].eveningCheckinTime).toBe("21:15");
  // Blank wording is the default.
  expect(notificationSaves[1].eveningCheckinPrompt).toBe(null);

  // The wording shows the default and takes the owner's own; it saves with the schedule.
  const wording = screen.getByLabelText("My evening check-in wording") as HTMLTextAreaElement;
  expect(wording.placeholder).toBe("Ask me how today went, in one warm line.");
  expect(wording.value).toBe("");
  fireEvent.change(wording, { target: { value: "  Ask me for a high and a low, then a mood 1–5.  " } });
  // Switching the check-in off and back on keeps the typed wording: the field and what Save sends agree.
  await userEvent.click(screen.getByRole("checkbox", { name: "My evening check-in" }));
  expect(wording).not.toBeVisible();
  await userEvent.click(screen.getByRole("checkbox", { name: "My evening check-in" }));
  expect(screen.getByLabelText("My evening check-in wording")).toHaveValue("  Ask me for a high and a low, then a mood 1–5.  ");
  await userEvent.click(screen.getByRole("button", { name: /Save SMS schedule/ }));
  await waitFor(() => expect(notificationSaves).toHaveLength(3));
  expect(notificationSaves[2].eveningCheckinPrompt).toBe("Ask me for a high and a low, then a mood 1–5.");
});

/** A group's voice: whether it waits to be named, what it is called there, and its Soul. */
it("shapes a group's voice from the Group chats section", async () => {
  window.localStorage.clear();
  lifeAreaPatches.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=groups"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();

  const named = await screen.findByLabelText("Answer only when named in Home");
  expect(named).not.toBeChecked();
  await userEvent.click(named);
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { reply_mode: "named_only" } }));

  const nickname = screen.getByLabelText("Nickname in Home");
  await userEvent.type(nickname, "Goop{Enter}");
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { assistant_nickname: "Goop" } }));

  const soul = screen.getByLabelText("Soul for Home");
  fireEvent.change(soul, { target: { value: "- One line.\n- No follow-up questions. " } });
  await userEvent.click(within(soul.closest(".ask-editor") as HTMLElement).getByRole("button", { name: /Save Soul/ }));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { soul: "- One line.\n- No follow-up questions." } }));
  await userEvent.click(await within(soul.closest(".ask-editor") as HTMLElement).findByRole("button", { name: /Reset/ }));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { soul: null } }));

  // The group's profile sits beside its Soul: edited by hand, or rewritten from its memories.
  groupProfileSaves.length = 0;
  const profile = screen.getByLabelText("Profile for Home");
  const editor = profile.closest(".ask-editor") as HTMLElement;
  fireEvent.change(profile, { target: { value: "People: Sam — the owner's sister." } });
  expect(within(editor).getByRole("button", { name: /Rewrite now/ })).toBeDisabled();
  await userEvent.click(within(editor).getByRole("button", { name: /Save profile/ }));
  await waitFor(() => expect(groupProfileSaves).toEqual([{ id: "area_group", profile: "People: Sam — the owner's sister." }]));
  await waitFor(() => expect(within(editor).getByRole("button", { name: /Rewrite now/ })).toBeEnabled());
  await userEvent.click(within(editor).getByRole("button", { name: /Rewrite now/ }));
  await waitFor(() => expect(groupProfileSaves.at(-1)).toEqual({ id: "area_group", profile: "People: rewritten." }));
});

/** The owner's own Soul sits in its own section, with the preference backfill beside it. */
it("saves the owner's Soul and tags preference memories", async () => {
  window.localStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=assistant"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  const soul = await screen.findByLabelText("Your Soul");
  fireEvent.change(soul, { target: { value: "- Dry humour is fine." } });
  await userEvent.click(within(soul.closest(".ask-editor") as HTMLElement).getByRole("button", { name: /Save Soul/ }));
  await waitFor(() => expect(soulSaves).toEqual(["- Dry humour is fine."]));
  await userEvent.click(screen.getByRole("button", { name: /Tag preference memories/ }));
  expect(await screen.findByText("Tagged 2 memories as preferences")).toBeInTheDocument();
});

it("saves each tab's own fields only, so staged edits on the other tab are not persisted", async () => {
  window.localStorage.clear();
  notificationSaves.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=schedule"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  // An unsaved edit on Schedule...
  fireEvent.change(await screen.findByPlaceholderText("+17185551234"), { target: { value: "+17185550000" } });
  // ...is not sent when the group tab saves.
  await openTab(/Group chats/);
  fireEvent.change(screen.getByPlaceholderText("Sarah"), { target: { value: "Sarah" } });
  fireEvent.change(screen.getByPlaceholderText("+17185550123"), { target: { value: "+17185550123" } });
  await userEvent.click(screen.getByRole("button", { name: /Add trusted contact/ }));
  await userEvent.click(screen.getByRole("button", { name: /Save who can talk/ }));
  await waitFor(() => expect(notificationSaves).toHaveLength(1));
  expect(notificationSaves[0].trustedContacts).toEqual([{ phone: "+17185550123", name: "Sarah" }]);
  expect(notificationSaves[0].recipientPhone).toBe(null);
});

/**
 * Everything per group lives in the Group chats section: who may talk there,
 * and each group's check-ins. A switch saves at once with the remembered time.
 */
it("schedules a group's check-ins, and a copy to the owner, from the Group chats section", async () => {
  window.localStorage.clear();
  lifeAreaPatches.length = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=organize"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  const classifications = (await screen.findByText("Group chat")).closest(".settings-section")!;

  await openTab(/Group chats/);
  expect(await screen.findByText("Who can talk to the assistant")).toBeInTheDocument();
  expect(screen.queryByLabelText("Morning check-in for Work")).not.toBeInTheDocument();

  const morning = screen.getByLabelText("Morning check-in for Home");
  const groupChats = morning.closest(".settings-section")!;
  expect(classifications).not.toContainElement(morning);
  expect(groupChats).toHaveTextContent("Group chats");
  expect(groupChats).toContainElement(screen.getByRole("button", { name: /Add trusted contact/ }));
  expect(morning).not.toBeChecked();
  expect(screen.getByLabelText("Morning check-in time for Home")).toBeDisabled();
  await userEvent.click(morning);
  await waitFor(() => expect(lifeAreaPatches).toEqual([{ id: "area_group", body: { morning_checkin_time: "08:30" } }]));

  const eveningTime = screen.getByLabelText("Evening check-in time for Home");
  await userEvent.click(screen.getByLabelText("Evening check-in for Home"));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { evening_checkin_time: "20:30" } }));
  // A time input fires change per segment; the time saves once the field is left.
  const patchesBeforeTyping = lifeAreaPatches.length;
  fireEvent.change(eveningTime, { target: { value: "21:00" } });
  expect(eveningTime).toHaveValue("21:00");
  expect(lifeAreaPatches).toHaveLength(patchesBeforeTyping);
  fireEvent.blur(eveningTime);
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { evening_checkin_time: "21:00" } }));

  const copy = screen.getByLabelText("Also text me a copy for Home");
  expect(copy).not.toBeChecked();
  await userEvent.click(copy);
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { checkin_copy_to_owner: true } }));

  // Pictures are kept unless the group's switch is turned off.
  const keepPictures = screen.getByLabelText("Save pictures sent in Home");
  expect(keepPictures).toBeChecked();
  await userEvent.click(keepPictures);
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { keep_pictures: false } }));

  // The wording shows the default with the group named, saves the owner's own, and goes back on "Use default".
  const wording = screen.getByLabelText("Morning check-in wording for Home") as HTMLTextAreaElement;
  expect(wording.placeholder).toBe('Write this morning\'s check-in for the group chat "Home": two or three warm sentences.');
  expect(wording.value).toBe("");
  const editor = wording.closest(".ask-editor") as HTMLElement;
  expect(within(editor).getByText("Default")).toBeInTheDocument();
  expect(within(editor).getByRole("button", { name: /Save wording/ })).toBeDisabled();
  fireEvent.change(wording, { target: { value: "Morning, {group}! One playful line, then who's taking what. " } });
  expect(within(editor).getByText("Your wording")).toBeInTheDocument();
  await userEvent.click(within(editor).getByRole("button", { name: /Save wording/ }));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({
    id: "area_group", body: { morning_checkin_prompt: "Morning, {group}! One playful line, then who's taking what." },
  }));
  await userEvent.click(await within(editor).findByRole("button", { name: /Use default/ }));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({ id: "area_group", body: { morning_checkin_prompt: null } }));
  expect(screen.getByLabelText("Evening check-in wording for Home")).toHaveAttribute("placeholder", 'Ask the group chat "Home" how today went.');

  // The agent can write it from what the chat is for; the draft lands in the field, unsaved, to read first.
  askDrafts.length = 0;
  const patchesBefore = lifeAreaPatches.length;
  await userEvent.click(within(editor).getByRole("button", { name: /Help me write it/ }));
  const about = within(editor).getByLabelText("Morning check-in wording for Home: what it should be like");
  expect(within(editor).getByRole("button", { name: /Write it/ })).toBeDisabled();
  await userEvent.type(about, "Sarah and me running the house");
  await userEvent.click(within(editor).getByRole("button", { name: /Write it/ }));
  await waitFor(() => expect(wording.value).toBe("Drafted for: Sarah and me running the house"));
  expect(askDrafts).toEqual([{ kind: "group_morning", brief: "Sarah and me running the house", life_area_id: "area_group", current: null }]);
  expect(lifeAreaPatches).toHaveLength(patchesBefore);
  expect(within(editor).getByText("Your wording")).toBeInTheDocument();
  expect(within(editor).queryByLabelText(/what it should be like/)).not.toBeInTheDocument();
  await userEvent.click(within(editor).getByRole("button", { name: /Save wording/ }));
  await waitFor(() => expect(lifeAreaPatches.at(-1)).toEqual({
    id: "area_group", body: { morning_checkin_prompt: "Drafted for: Sarah and me running the house" },
  }));
});

it("fills the brief form from the end-of-day template and flags a send time inside quiet hours", async () => {
  window.localStorage.clear();
  resetAtlassianFixtures();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=assistant"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();

  const briefSection = screen.getByText("Digest briefs").closest(".settings-section") as HTMLElement;
  const newBrief = briefSection.querySelector(".brief-new") as HTMLElement;
  await userEvent.click(within(newBrief).getByRole("button", { name: /End-of-day reflection/ }));

  const sendTime = within(newBrief).getByLabelText("Texted at");
  expect(within(newBrief).getByLabelText("Brief name")).toHaveValue("End-of-day reflection");
  expect(sendTime).toHaveValue("21:00");
  expect((within(newBrief).getByLabelText("Instruction") as HTMLTextAreaElement).value)
    .toContain("anything I want to record");

  // Quiet hours run 22:00–07:00, and a brief scheduled inside them is silently
  // never sent, so the form has to say so before the brief is created.
  expect(within(newBrief).queryByText(/falls inside your quiet hours/)).not.toBeInTheDocument();
  fireEvent.change(sendTime, { target: { value: "23:00" } });
  expect(await within(newBrief).findByText(/11:00 PM falls inside your quiet hours/)).toBeInTheDocument();
  fireEvent.change(sendTime, { target: { value: "21:00" } });
  expect(within(newBrief).queryByText(/falls inside your quiet hours/)).not.toBeInTheDocument();

  await userEvent.click(within(newBrief).getByRole("button", { name: /Add brief/ }));
  expect(await screen.findByText("Brief created. Pin the boards and spaces it should cover.")).toBeInTheDocument();
  expect(digestBriefs[0]).toMatchObject({ name: "End-of-day reflection", sendTime: "21:00" });
  expect(String(digestBriefs[0].prompt)).toContain("It is the end of my day.");
});

it("connects Atlassian and pins a board and a space to a digest brief", async () => {
  window.localStorage.clear();
  resetAtlassianFixtures();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=connections"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Settings.")).toBeInTheDocument();

  const atlassianSection = screen.getByText("Jira & Confluence").closest(".settings-section") as HTMLElement;
  const connect = within(atlassianSection).getByRole("button", { name: "Connect Atlassian" });
  expect(connect).toBeDisabled();
  await userEvent.type(within(atlassianSection).getByLabelText("Site URL"), "https://example.atlassian.net");
  await userEvent.type(within(atlassianSection).getByLabelText("Atlassian account email"), "demo@example.com");
  await userEvent.type(within(atlassianSection).getByLabelText("API token"), "atlassian-token");
  expect(connect).toBeEnabled();
  await userEvent.click(connect);
  expect(await screen.findByText("Atlassian connected for Jira and Confluence")).toBeInTheDocument();
  // Each product is licensed separately, so the card reports them separately.
  expect(await within(atlassianSection).findByText("Jira available")).toBeInTheDocument();
  expect(within(atlassianSection).getByText("Confluence available")).toBeInTheDocument();

  await openTab(/Assistant/);
  const briefSection = screen.getByText("Digest briefs").closest(".settings-section") as HTMLElement;
  const newBrief = briefSection.querySelector(".brief-new") as HTMLElement;
  await userEvent.type(within(newBrief).getByLabelText("Brief name"), "Morning sweep");
  await userEvent.type(within(newBrief).getByLabelText("Instruction"), "What is in review?");
  await userEvent.click(within(newBrief).getByRole("button", { name: /Add brief/ }));
  expect(await screen.findByText("Brief created. Pin the boards and spaces it should cover.")).toBeInTheDocument();

  const saved = await within(briefSection).findByText("Morning sweep");
  await userEvent.click(saved);
  const editor = saved.closest("details") as HTMLDetailsElement;
  expect(within(editor).getByText(/Nothing pinned/)).toBeInTheDocument();

  await userEvent.type(within(editor).getByLabelText("Pin a Jira board"), "Grow");
  await userEvent.click(await within(editor).findByRole("button", { name: /Growth · GROW/ }));
  await userEvent.selectOptions(within(editor).getByLabelText("Pin a Confluence space"), "GROW");
  expect(within(editor).getByText("Unsaved")).toBeInTheDocument();
  expect(within(editor).getByRole("button", { name: /Unpin Growth$/ })).toBeInTheDocument();

  await userEvent.click(within(editor).getByRole("button", { name: /Save brief/ }));
  expect(await screen.findByText("“Morning sweep” saved")).toBeInTheDocument();
  expect(digestBriefs[0].resources).toEqual([
    { type: "jira_board", id: "84", name: "Growth" },
    { type: "confluence_space", id: "GROW", name: "Growth space" },
  ]);
  // The toast disappears after four seconds, so the write needs a confirmation
  // that stays with the brief it belongs to.
  expect(within(editor).queryByText("Unsaved")).not.toBeInTheDocument();
  expect(await within(editor).findByRole("status")).toHaveTextContent(/Saved\. It will text you at 8:00/);

  await userEvent.click(within(editor).getByRole("button", { name: /Test now/ }));
  expect(await within(editor).findByText("GROW-12 moved to In Review since yesterday.")).toBeInTheDocument();
  expect(within(editor).getByText("Preview · not sent")).toBeInTheDocument();
  expect(within(editor).getByText(/43 characters/)).toBeInTheDocument();

  // Unpinning is the only way back out, so it has to survive a round trip.
  await userEvent.click(within(editor).getByRole("button", { name: /Unpin Growth space/ }));
  await userEvent.click(within(editor).getByRole("button", { name: /Save brief/ }));
  await waitFor(() => expect(digestBriefs[0].resources).toEqual([
    { type: "jira_board", id: "84", name: "Growth" },
  ]));
});

it("defaults to keyword search and reports what the NeuralSearch toggle achieved", async () => {
  window.localStorage.clear();
  health.neuralSearch.enabled = false;
  neuralSearchSetupDetails = null;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=advanced"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("Under the hood");
  expect(screen.getByText("Algolia keyword search")).toBeInTheDocument();

  const toggle = screen.getByRole("checkbox", { name: /NeuralSearch/ });
  expect(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(await screen.findByText("Search mode set to NeuralSearch.")).toBeInTheDocument();
  expect(await screen.findByText("Algolia NeuralSearch")).toBeInTheDocument();

  // An application Algolia refuses to activate keeps running, on keyword search.
  neuralSearchSetupDetails = { neuralSearch: "unavailable" };
  await userEvent.click(screen.getByRole("checkbox", { name: /NeuralSearch/ }));
  expect(await screen.findByText(/refused to activate NeuralSearch/)).toBeInTheDocument();
  neuralSearchSetupDetails = null;
  health.neuralSearch.enabled = false;
});

/**
 * Whether finishing the last step finishes the task itself is a matter of how
 * someone works, so it is answered once in settings and enforced server-side
 * for every surface, including the Agent.
 */
it("saves whether a task closes itself with its last subtask", async () => {
  window.localStorage.clear();
  taskPreferences.autoCompleteParent = false;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByText("Tasks"));
  expect(screen.getByText("Parent stays open")).toBeInTheDocument();

  const toggle = screen.getByRole("checkbox", { name: /last subtask/ });
  expect(toggle).not.toBeChecked();
  await userEvent.click(toggle);

  expect(await screen.findByText("A task will close itself once its last subtask is done")).toBeInTheDocument();
  expect(taskPreferences.autoCompleteParent).toBe(true);
  expect(await screen.findByText("Parent closes itself")).toBeInTheDocument();
  taskPreferences.autoCompleteParent = false;
});

it("spins only the maintenance button that is actually running", async () => {
  window.localStorage.clear();
  let release = () => {};
  adminActionGate = new Promise<void>(resolve => { release = resolve; });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings?tab=advanced"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("Under the hood");
  const reindex = screen.getByRole("button", { name: "Reindex" });
  const configure = screen.getByRole("button", { name: "Configure Algolia" });
  expect(reindex).toHaveAttribute("aria-busy", "false");

  await userEvent.click(reindex);
  // One mutation drives all three, so the row would otherwise spin as a whole.
  expect(reindex).toHaveAttribute("aria-busy", "true");
  expect(configure).toHaveAttribute("aria-busy", "false");
  expect(configure).toBeDisabled();

  release();
  adminActionGate = null;
  expect(await screen.findByText("Reindex complete")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Reindex" })).toBeEnabled());
  expect(screen.getByRole("button", { name: "Reindex" })).toHaveAttribute("aria-busy", "false");
});

it("explains searchable conversations and the core feature loops", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/setup"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("One thought. One clear path.")).toBeInTheDocument();
  // The heading carries a deliberate line break, so match across its elements.
  expect(screen.getByRole("heading", { name: /One private system\.\s*Four useful loops\./ })).toBeInTheDocument();
  expect(screen.getByText("Remember the conversation")).toBeInTheDocument();
  expect(screen.getByText("Six doors into the same system.")).toBeInTheDocument();
  expect(screen.getByText("iMessage with Sendblue")).toBeInTheDocument();
  expect(screen.getByText(/answer with a tapback or reply inside a thread/)).toBeInTheDocument();
  expect(screen.getByText("Share it in a group chat")).toBeInTheDocument();
  expect(screen.getByText(/never reaches your own todos and memories/)).toBeInTheDocument();
  expect(screen.getByText("Look it up on the web")).toBeInTheDocument();
  expect(screen.getByText("Read from Atlassian")).toBeInTheDocument();
  expect(screen.getByText(/A brief you write in your own words runs on its own schedule/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /Recall/ }));
  expect(screen.getByText(/Web or SMS conversation text/)).toBeInTheDocument();
});

it("shows what the assistant does on its own under Background work", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/history"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole("tab", { name: "Background work" }));

  const owner = await screen.findByRole("article", { name: "You" });
  expect(within(owner).getByText(/Last read .* · kept 1 new fact/)).toBeInTheDocument();
  expect(within(owner).getByText("Last kept a fact").nextElementSibling).not.toHaveTextContent("Never");
  expect(within(owner).getByText(/After 3 more messages \(1 of 4 new so far\)/)).toBeInTheDocument();
  expect(within(owner).getByRole("link", { name: "Sarah's birthday" })).toBeInTheDocument();
  expect(within(owner).getByText("Dry humour.")).toBeInTheDocument();
  expect(within(owner).getByText("Rewrite due")).toBeInTheDocument();
  expect(within(owner).getByRole("button", { name: /Refresh profile/ })).toBeEnabled();
  const group = screen.getByRole("article", { name: "Sarah & me" });
  expect(within(group).getByText("Not read yet")).toBeInTheDocument();
  expect(within(group).getByText("Last read").nextElementSibling).toHaveTextContent("Never");
  expect(within(group).getByText(/^Not before /)).toBeInTheDocument();
  expect(within(group).getByRole("button", { name: /Refresh profile/ })).toBeDisabled();

  const drafts = screen.getByRole("region", { name: "Digest drafts" });
  expect(within(drafts).getByText("Morning Jira sweep")).toBeInTheDocument();
  expect(within(drafts).getByText("OPS-12 moved to In Review.")).toBeInTheDocument();
});

it("keeps the History tabs reachable by keyboard, and Background work open when the chat list fails", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/history"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  const conversations = await screen.findByRole("tab", { name: "Conversations" });
  const background = screen.getByRole("tab", { name: "Background work" });
  expect(conversations).toHaveAttribute("tabindex", "0");
  expect(background).toHaveAttribute("tabindex", "-1");
  expect(conversations).toHaveAttribute("aria-controls", "history-panel-conversations");
  expect(document.getElementById("history-panel-conversations")).toHaveAttribute("role", "tabpanel");
  conversations.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(await screen.findByRole("tab", { name: "Background work", selected: true })).toBeInTheDocument();
  expect(await screen.findByRole("article", { name: "You" })).toBeInTheDocument();
  expect(document.getElementById("history-panel-background")).toHaveAttribute("aria-labelledby", "history-tab-background");
});

it("opens Background work from a link even when the conversation list cannot load", async () => {
  const real = globalThis.fetch;
  const failing = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/conversations/channels")) return new Response(JSON.stringify({ error: "down" }), { status: 500 });
    return real(input, init);
  });
  vi.stubGlobal("fetch", failing);
  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/history?tab=background"]}><App /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("article", { name: "You" })).toBeInTheDocument();
  } finally {
    vi.stubGlobal("fetch", real);
  }
});

it("renders complete channel conversation history", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/history"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Every message, in one place.")).toBeInTheDocument();
  expect((await screen.findAllByText("Web Agent")).length).toBeGreaterThan(0);
  expect((await screen.findAllByText("Text Messages (+17185551111)")).length).toBeGreaterThan(0);
  expect((await screen.findAllByText("Web conversation message 35")).length).toBeGreaterThan(0);
  const search = screen.getByPlaceholderText("Search conversations…");
  await userEvent.type(search, "launch plan");
  expect(await screen.findByText("Semantic search · Algolia")).toBeInTheDocument();

  // A result marks the words it matched, in the row and in the message it opens,
  // and the message it opens is the one the reader is left looking at.
  const result = await screen.findByRole("button", { name: /We discussed the NeuralSearch launch plan/ });
  expect([...result.querySelectorAll("mark")].map(mark => mark.textContent)).toEqual(["launch", "plan"]);
  await userEvent.click(result);
  const opened = document.querySelector(".history-message.search-hit");
  expect(opened).toBeTruthy();
  expect([...(opened?.querySelectorAll("mark") ?? [])].map(mark => mark.textContent)).toEqual(["launch", "plan"]);
  await userEvent.clear(search);
  await userEvent.click((await screen.findAllByText("Reflection generator"))[0]);
  expect(await screen.findByText("This month · Jul 1–Jul 31")).toBeInTheDocument();
  expect(screen.getByText("Drafting from 2 selected records")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Highlights" })).toBeInTheDocument();
  expect(screen.queryByText(/Call get_reflection_evidence with internal arguments/)).not.toBeInTheDocument();

  // A digest thread is a drafting workspace, not a conversation, so it is not listed here.
  expect(screen.queryByText("Digest drafts")).not.toBeInTheDocument();

  // A tool call is persisted twice, so the archive has to show it once, beside
  // the step that ran it rather than repeated under the reply that followed.
  await userEvent.click((await screen.findAllByText("Text Messages (+17185551111)"))[0]);
  expect(await screen.findByText("create_memory")).toBeInTheDocument();
  expect(screen.getAllByText("create_memory")).toHaveLength(1);
  const traced = document.querySelector(".history-message.role-tool");
  expect(traced?.querySelector(".history-trace")).toBeTruthy();
  // Delivery status belongs to messages the user was actually sent.
  expect(traced?.querySelector("footer")).not.toHaveTextContent("delivered");

  // A run of calls is one dated entry naming what it did, not one bubble per
  // call, and the individual cards are still there behind it.
  expect(document.querySelectorAll(".history-message.role-tool")).toHaveLength(1);
  expect(traced?.querySelectorAll("time")).toHaveLength(1);
  expect(screen.getByText("3 tool calls")).toBeInTheDocument();
  expect(screen.getByText("create_memory, set_todo_status ×2")).toBeInTheDocument();
  expect(traced?.querySelectorAll(".history-trace-run-body .history-trace")).toHaveLength(3);

  // A tapback and a threaded reply are answers in their own right, so they read
  // as part of the conversation rather than as arguments inside a tool card.
  const reacted = document.querySelector(".history-message.inbound .history-reactions");
  expect(reacted).toHaveTextContent("❤️");
  const threaded = [...document.querySelectorAll(".history-message")]
    .find(node => node.textContent?.includes("Saved it as today's journal entry."));
  expect(threaded?.querySelector(".history-reply-quote")).toHaveTextContent("Remember this conversation");
  // Inside a thread, both sides show the thread's first message, as Messages draws it.
  for (const text of ["anxious 2/5", "valid, that's a lot at once"]) {
    const inThread = [...document.querySelectorAll(".history-message")].find(node => node.textContent?.includes(text));
    expect(inThread?.querySelector(".history-reply-quote")).toHaveTextContent("Where is your check in?");
  }
  // A group's check-in echoed to the owner's own line says which group it came from.
  const echoed = [...document.querySelectorAll(".history-message")]
    .find(node => node.textContent?.includes("[Home] Evening, both!"));
  expect(echoed?.querySelector(".history-speaker")).toHaveTextContent("Copy of Home’s evening check-in");

  // A group chat is titled by its name rather than a group id, and several
  // people write into it, so each of their bubbles says who.
  await userEvent.click((await screen.findAllByText("Group chat · Sarah & me"))[0]);
  expect(await screen.findByText("Remind me to bring the print-outs Wednesday")).toBeInTheDocument();
  expect(document.querySelector(".history-message.inbound .history-speaker")).toHaveTextContent("Sarah");
  expect(document.querySelector(".history-message.outbound .history-speaker")).toBeNull();
  expect(screen.queryByText(/3fa85f64/)).not.toBeInTheDocument();
  // A message filed while the group asked for quiet says so, and a look at a picture is on the record.
  const held = [...document.querySelectorAll(".history-message")].find(node => node.textContent?.includes("leftovers for yall"));
  expect(held?.querySelector(".history-held")).toHaveTextContent("Held — quiet until named");
  expect(screen.getByText("view_image")).toBeInTheDocument();
  expect(screen.getByText("Vision")).toBeInTheDocument();
});

/**
 * A deep-linked message used to be scrolled to and then immediately undone: the
 * same effect cleared the target, re-ran, found none, and pinned the list to the
 * newest message instead — so the jump worked or did not depending on timing.
 */
it("lands on a linked message instead of the newest one", async () => {
  const scrolled: number[] = [];
  const layout = {
    scrollTo: { configurable: true, writable: true, value: (to: ScrollToOptions) => void scrolled.push(to.top ?? 0) },
    scrollHeight: { configurable: true, get: () => 4000 },
    clientHeight: { configurable: true, get: () => 600 },
  };
  for (const [name, descriptor] of Object.entries(layout)) {
    Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
  try {
    renderAt("/history?thread=thread_web&message=message_launch&q=launch+plan");
    const opened = await waitFor(() => {
      const node = document.querySelector(".history-message.search-hit");
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    expect(opened).toHaveTextContent("We discussed the NeuralSearch launch plan.");
    // The query travels with the link, so the palette's marks survive the jump.
    expect([...opened.querySelectorAll("mark")].map(mark => mark.textContent)).toEqual(["launch", "plan"]);
    await waitFor(() => expect(scrolled).not.toHaveLength(0));
    expect(scrolled).not.toContain(4000);
  } finally {
    for (const name of Object.keys(layout)) {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  }
});

it("renders flexible reflection evidence, period controls, and highlight capture", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/reflections"]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Reflections.")).toBeInTheDocument();
  expect(screen.getByText("Shipped onboarding")).toBeInTheDocument();
  expect(screen.getByText("0 selected")).toBeInTheDocument();
  const search = screen.getByLabelText("Search reflection evidence");
  await userEvent.type(search, "something missing");
  expect(screen.getByText("No matching evidence.")).toBeInTheDocument();
  await userEvent.clear(search);
  await userEvent.click(screen.getByRole("button", { name: "Select" }));
  expect(vi.mocked(fetch).mock.calls.some(call => String(call[0]).includes("/api/reflections/selections"))).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Custom" }));
  expect(screen.getByLabelText("Reflection start date")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Log a highlight" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Capture a moment worth remembering");
});

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Rows are only comparable to each other once scoped to the task they describe. */
const taskRow = (title: string) =>
  screen.getByText(title).closest("tr") as HTMLElement;

it("lists tasks with status, schedule and subtask progress", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  const demo = taskRow("Prepare the DevCon demo");
  expect(within(demo).getByRole("button", { name: "Status: To do" })).toBeInTheDocument();
  expect(within(demo).getByText("Aug 1 · 12:00 PM")).toBeInTheDocument();
  expect(within(demo).getByText("! high")).toBeInTheDocument();
  expect(within(demo).getByText("1/1")).toBeInTheDocument();

  expect(within(taskRow("Rehearse the walkthrough"))
    .getByRole("button", { name: "Status: In progress" })).toBeInTheDocument();
  expect(within(taskRow("Book the flight"))
    .getByRole("button", { name: "Status: Done" })).toBeInTheDocument();
  // A subtask keeps the list dense by staying folded into its parent's count.
  expect(screen.queryByText("Write the outline")).not.toBeInTheDocument();

  // A row carries both times: the due date the task is measured against and the
  // reminder that will actually go out, with a count of the extras.
  const scheduled = taskRow("Review RFC for Alex");
  expect(within(scheduled).getByText("Jul 29")).toBeInTheDocument();
  expect(within(scheduled).getByText("Jul 29 · 9:00 AM +1")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: /Hide done/ }));
  expect(await screen.findByRole("button", { name: /Show done/ })).toBeInTheDocument();
  expect(requestedUrls.some(url => url.includes("includeDone=false"))).toBe(true);
  expect(screen.queryByText("Book the flight")).not.toBeInTheDocument();
});

/**
 * The board opens on the owner's own work; a group chat's tasks are one tab
 * over. Search narrows whatever is showing and keeps a family together.
 */
it("opens on my items and searches the tasks that are showing", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  // Picking an area the server has not been asked for yet re-renders the page
  // around a spinner, so the filter is looked up fresh each time.
  const areaTab = (name: string) => within(screen.getByLabelText("Life area filter")).getByRole("button", { name });
  expect(areaTab("My items")).toHaveClass("active");
  expect(screen.getByText("Prepare the DevCon demo")).toBeInTheDocument();
  expect(screen.queryByText("Buy cat litter")).not.toBeInTheDocument();
  // Asked of the server, so the row limit is spent on the owner's own tasks.
  expect(requestedUrls.some(url => url.includes("/api/todos?") && url.includes("scope=mine"))).toBe(true);

  await userEvent.click(areaTab("All areas"));
  expect(await screen.findByText("Buy cat litter")).toBeInTheDocument();
  expect(screen.getByText("Prepare the DevCon demo")).toBeInTheDocument();

  const beforeHome = requestedUrls.length;
  await userEvent.click(areaTab("Home"));
  expect(await screen.findByText("Buy cat litter")).toBeInTheDocument();
  await waitFor(() => expect(requestedUrls.slice(beforeHome).some(url => url.includes("life_area_id=area_group"))).toBe(true));
  await waitFor(() => expect(screen.queryByText("Prepare the DevCon demo")).not.toBeInTheDocument());

  await userEvent.click(areaTab("My items"));
  expect(await screen.findByText("Prepare the DevCon demo")).toBeInTheDocument();

  // A step's words find its parent, so the match has somewhere to hang.
  await userEvent.type(screen.getByLabelText("Search tasks"), "outline");
  expect(screen.getByText("Prepare the DevCon demo")).toBeInTheDocument();
  expect(screen.queryByText("Rehearse the walkthrough")).not.toBeInTheDocument();
  expect(screen.queryByText("Book the flight")).not.toBeInTheDocument();

  await userEvent.clear(screen.getByLabelText("Search tasks"));
  await userEvent.type(screen.getByLabelText("Search tasks"), "nothing like this");
  expect(screen.getByText("No tasks match this view.")).toBeInTheDocument();
});

/** Which list you work from is a habit, like the view, and is remembered the same way. */
it("remembers the area filter between visits and forgets one that no longer exists", async () => {
  const first = renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  const areaTab = (name: string) => within(screen.getByLabelText("Life area filter")).getByRole("button", { name });
  await userEvent.click(areaTab("Home"));
  expect(await screen.findByText("Buy cat litter")).toBeInTheDocument();
  first.unmount();

  const second = renderAt("/todos");
  expect(await screen.findByText("Buy cat litter")).toBeInTheDocument();
  expect(areaTab("Home")).toHaveAttribute("aria-pressed", "true");
  second.unmount();

  // The remembered area is gone: the page falls back rather than filtering on nothing.
  window.localStorage.setItem("fieldnote:todos:area", "area_deleted");
  renderAt("/todos");
  expect(await screen.findByText("Prepare the DevCon demo")).toBeInTheDocument();
  await waitFor(() => expect(areaTab("My items")).toHaveAttribute("aria-pressed", "true"));
});

/** Without a group chat, "My items" is "All areas" under another name, so it is not offered. */
it("hides the My items tab when no group chat has an area", async () => {
  servedLifeAreas = lifeAreas.filter(area => !area.is_group);
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  const filter = screen.getByLabelText("Life area filter");
  await waitFor(() => expect(within(filter).getByRole("button", { name: "All areas" })).toHaveAttribute("aria-pressed", "true"));
  expect(within(filter).queryByRole("button", { name: "My items" })).not.toBeInTheDocument();
  expect(screen.getByText("Prepare the DevCon demo")).toBeInTheDocument();
});

/** A link is to a record, which may be a group's; a filter that hid it would defeat the link. */
it("opens wide when a link asks for a specific task", async () => {
  renderAt("/todos?open=todo_group");
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByLabelText("Task")).toHaveValue("Buy cat litter");
  expect(within(screen.getByLabelText("Life area filter")).getByRole("button", { name: "All areas" })).toHaveClass("active");
});

/**
 * Dragging only exists on the board, so the list needs a way to move a task on
 * its own. Both views end up calling the same endpoint.
 */
it("changes a task's status from its row", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  const row = taskRow("Prepare the DevCon demo");
  await userEvent.click(within(row).getByRole("button", { name: "Status: To do" }));
  const menu = within(row).getByRole("menu");
  expect(within(menu).getByRole("menuitemradio", { name: "To do" }))
    .toHaveAttribute("aria-checked", "true");

  const writes = todoWrites.length;
  await userEvent.click(within(menu).getByRole("menuitemradio", { name: "In progress" }));
  await waitFor(() => expect(todoWrites.length).toBe(writes + 1));
  expect(todoWrites.at(-1)).toMatchObject({ method: "PATCH", body: { status: "in_progress" } });
  expect(within(row).queryByRole("menu")).not.toBeInTheDocument();
});

/**
 * The count told the reader that work existed without ever naming it, so both
 * the chevron and the count itself open the steps as rows of their own.
 */
it("opens a task's subtasks from its row", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  const demo = taskRow("Prepare the DevCon demo");
  await userEvent.click(within(demo).getByText("1/1"));
  const subtask = taskRow("Write the outline");
  expect(within(subtask).getByRole("button", { name: "Status: Done" })).toBeInTheDocument();

  await userEvent.click(within(demo).getByRole("button", { name: "Hide subtasks of Prepare the DevCon demo" }));
  expect(screen.queryByText("Write the outline")).not.toBeInTheDocument();
});

/**
 * A step left under a finished task is owed but unreachable, since only
 * top-level rows are ever drawn. The slip is caught where it happens.
 */
it("asks what to do with the open steps before finishing their task", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  const row = taskRow("Wrap the sprint");

  const writes = todoWrites.length;
  await userEvent.click(within(row).getByRole("button", { name: "Status: To do" }));
  await userEvent.click(within(within(row).getByRole("menu")).getByRole("menuitemradio", { name: "Done" }));
  const asked = await screen.findByRole("dialog");
  expect(asked).toHaveTextContent("Wrap the sprint still has 1 subtask to go");
  expect(within(asked).getByText("Send the recap")).toBeInTheDocument();
  expect(todoWrites.length).toBe(writes);

  await userEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(todoWrites.length).toBe(writes);

  await userEvent.click(within(row).getByRole("button", { name: "Status: To do" }));
  await userEvent.click(within(within(row).getByRole("menu")).getByRole("menuitemradio", { name: "Done" }));
  await userEvent.click(await screen.findByRole("button", { name: "Finish all 2" }));

  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(todoWrites.slice(writes)).toEqual([
    { method: "PATCH", body: { status: "done" } },
    { method: "PATCH", body: { status: "done" } },
  ]);
  // The step closes before the task that owns it, never the other way round.
  expect(requestedUrls.filter(url => url.includes("/status")).slice(-2)).toEqual([
    "/api/todos/todo_open_sub/status",
    "/api/todos/todo_open_parent/status",
  ]);

  // A search that shows the task but not its step changes what is drawn, not
  // what is owed: the step still stands between the task and Done.
  await userEvent.type(screen.getByLabelText("Search tasks"), "sprint");
  expect(screen.queryByText("Prepare the DevCon demo")).not.toBeInTheDocument();
  const narrowed = taskRow("Wrap the sprint");
  await userEvent.click(within(narrowed).getByRole("button", { name: "Status: To do" }));
  await userEvent.click(within(within(narrowed).getByRole("menu")).getByRole("menuitemradio", { name: "Done" }));
  const askedAgain = await screen.findByRole("dialog");
  expect(askedAgain).toHaveTextContent("Wrap the sprint still has 1 subtask to go");
  expect(within(askedAgain).getByText("Send the recap")).toBeInTheDocument();
  await userEvent.click(within(askedAgain).getByRole("button", { name: "Cancel" }));
});

it("groups the same tasks into columns on the board", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Board" }));

  const pending = (await screen.findByText("To do")).closest("section") as HTMLElement;
  expect(within(pending).getByText("Prepare the DevCon demo")).toBeInTheDocument();
  expect(within(pending).getByText("1/1 subtasks")).toBeInTheDocument();
  expect(within(screen.getByText("In progress").closest("section") as HTMLElement)
    .getByText("Rehearse the walkthrough")).toBeInTheDocument();
  expect(within(screen.getByText("Done").closest("section") as HTMLElement)
    .getByText("Book the flight")).toBeInTheDocument();
  expect(within(pending).getByText("! high")).toBeInTheDocument();
  expect(within(pending).getByText("Due Aug 1 · 12:00 PM")).toBeInTheDocument();

  const scheduled = within(pending).getByText("Review RFC for Alex").closest("article") as HTMLElement;
  expect(within(scheduled).getByText("Due Jul 29")).toBeInTheDocument();
  expect(within(scheduled).getByText("Jul 29 · 9:00 AM +1")).toBeInTheDocument();

  // Cards are still draggable, which is the only reason the board is kept.
  expect(within(scheduled).getByRole("button", { name: "Drag task" })).toBeInTheDocument();

  // Hiding done work takes the cards away and leaves the column: finishing a
  // task is a drag to Done, and the target has to be there to drag to.
  await userEvent.click(screen.getByRole("button", { name: /Hide done/ }));
  const done = (await screen.findByText("Done")).closest("section") as HTMLElement;
  expect(within(done).queryByText("Book the flight")).not.toBeInTheDocument();
  expect(within(done).getByText("Done tasks are hidden · drop here to finish")).toBeInTheDocument();
  expect(within(done).getByText("hidden")).toBeInTheDocument();
});

/** A card has room for the checklist, so the steps read and tick in place. */
it("ticks a subtask off from the board card it belongs to", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Board" }));

  const card = (await screen.findByText("Prepare the DevCon demo")).closest("article") as HTMLElement;
  const check = within(card).getByRole("checkbox", { name: "Reopen subtask Write the outline" });
  expect(check).toBeChecked();

  const writes = todoWrites.length;
  await userEvent.click(check);
  await waitFor(() => expect(todoWrites.length).toBe(writes + 1));
  expect(todoWrites.at(-1)).toMatchObject({ method: "PATCH", body: { status: "pending" } });

  // The summary folds a long list away without hiding that it is there.
  await userEvent.click(within(card).getByText("1/1 subtasks"));
  expect(within(card).queryByText("Write the outline")).not.toBeInTheDocument();
});

/** Repeating work comes round again, so it gets its own lane and folds away. */
it("splits the board into one-off and recurring lanes", async () => {
  const repeating = todos.find(item => item.id === "todo_open_parent")! as (typeof todos)[number] & { recurrence?: Todo["recurrence"] };
  repeating.recurrence = { freq: "daily", interval: 1, weekdays: [], time: "09:00", lead_minutes: null };
  try {
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Board" }));

    const oneOff = await screen.findByRole("group", { name: "One-off" });
    const recurring = screen.getByRole("group", { name: "Recurring" });
    expect(within(recurring).getByText("Wrap the sprint")).toBeInTheDocument();
    expect(within(oneOff).queryByText("Wrap the sprint")).not.toBeInTheDocument();
    expect(within(oneOff).getByText("Prepare the DevCon demo")).toBeInTheDocument();

    await userEvent.click(within(recurring).getByRole("button", { name: /Recurring/ }));
    expect(within(recurring).queryByText("Wrap the sprint")).not.toBeInTheDocument();
    expect(within(recurring).getByText("1")).toBeInTheDocument();
  } finally {
    repeating.recurrence = null;
    localStorage.removeItem("todos:recurring-open");
  }
});

/** A step someone has started does not look untouched: its box, a word, and the summary say so. */
it("shows which of a card's subtasks are in progress", async () => {
  const step = todos.find(item => item.id === "todo_open_sub")!;
  step.status = "in_progress";
  try {
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Board" }));

    const card = (await screen.findByText("Wrap the sprint")).closest("article") as HTMLElement;
    const check = within(card).getByRole("checkbox", { name: "Complete subtask Send the recap (in progress)" });
    expect(check).not.toBeChecked();
    expect(check).toHaveAttribute("data-status", "in_progress");
    expect(within(card).getByRole("button", { name: "In progress: subtask Send the recap", pressed: true })).toBeInTheDocument();
    expect(within(card).getByText("In progress")).toBeInTheDocument();
    expect(within(card).getByText("· 1 in progress")).toBeInTheDocument();
    const bar = within(card).getByRole("progressbar", { name: "0 of 1 subtasks done" });
    expect(bar.querySelector(".progress-going")).toHaveStyle({ width: "100%" });
  } finally {
    step.status = "pending";
  }
});

/** Starting a step is one click on its row; the same button takes it back to to do. */
it("marks a subtask in progress from its board card", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Board" }));

  const card = (await screen.findByText("Wrap the sprint")).closest("article") as HTMLElement;
  const writes = todoWrites.length;
  await userEvent.click(within(card).getByRole("button", { name: "In progress: subtask Send the recap", pressed: false }));
  await waitFor(() => expect(todoWrites.length).toBe(writes + 1));
  expect(todoWrites.at(-1)).toMatchObject({ method: "PATCH", body: { status: "in_progress" } });
});

it("manages a task's subtasks from the editor", async () => {
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Prepare the DevCon demo" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("1 of 1 done")).toBeInTheDocument();
  expect(within(dialog).getByRole("progressbar", { name: "1 of 1 subtasks done" })).toHaveAttribute("aria-valuenow", "1");
  expect(within(dialog).getByText("Write the outline")).toBeInTheDocument();
  // Nesting is only ever drawn one level deep, so a parent cannot be filed away.
  expect(within(dialog).getByLabelText("Parent")).toBeDisabled();

  const writes = todoWrites.length;
  await userEvent.type(within(dialog).getByLabelText("New subtask"), "Rehearse the close{Enter}");
  await waitFor(() => expect(todoWrites.length).toBe(writes + 1));
  expect(todoWrites.at(-1)).toMatchObject({
    method: "POST",
    body: { title: "Rehearse the close", parent_id: "todo_1" },
  });
  // Enter adds the line rather than saving the task and closing the editor.
  expect(within(dialog).getByLabelText("New subtask")).toHaveValue("");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

it("keeps a log of timestamped notes on a task, written by you or the assistant", async () => {
  todoNotes = [{
    id: "comment_seed", todo_id: "todo_1", body: "Venue confirmed Thursday", author: "agent", author_name: "Sarah",
    created_at: "2026-07-24T15:30:00.000Z",
  }];
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Prepare the DevCon demo" }));
  const dialog = await screen.findByRole("dialog");

  const log = await within(dialog).findByRole("list", { name: "Task notes" });
  expect(within(log).getByText("Venue confirmed Thursday")).toBeInTheDocument();
  expect(within(log).getByText("Assistant · for Sarah")).toBeInTheDocument();
  const stamp = within(log).getByText(/^Today, /);
  expect(stamp).toHaveAttribute("datetime", "2026-07-24T15:30:00.000Z");
  expect(stamp).toHaveAttribute("title", expect.stringMatching(/Jul 24, 2026/));

  // Posting is its own button and shortcut: Enter-free, so it never saves the task and closes the editor.
  const post = within(dialog).getByRole("button", { name: /Post/ });
  expect(post).toBeDisabled();
  await userEvent.type(within(dialog).getByLabelText("New note"), "Rehearsal moved to Friday");
  await userEvent.click(post);
  await waitFor(() => expect(noteWrites).toEqual([{
    method: "POST", url: "/api/todos/todo_1/comments", body: { body: "Rehearsal moved to Friday" },
  }]));
  expect(await within(dialog).findByText("Rehearsal moved to Friday")).toBeInTheDocument();
  expect(within(dialog).getByText("You")).toBeInTheDocument();
  expect(within(dialog).getByLabelText("New note")).toHaveValue("");
  expect(screen.getByRole("dialog")).toBeInTheDocument();

  await userEvent.type(within(dialog).getByLabelText("New note"), "Sent the agenda{Control>}{Enter}{/Control}");
  await waitFor(() => expect(noteWrites.at(-1)).toMatchObject({ method: "POST", body: { body: "Sent the agenda" } }));

  await userEvent.click(within(await within(dialog).findByRole("list", { name: "Task notes" })).getAllByRole("button", { name: /^Delete note from Assistant, Today, / })[0]);
  await answerConfirm("Delete");
  await waitFor(() => expect(noteWrites.at(-1)).toMatchObject({ method: "DELETE", url: "/api/todos/todo_1/comments/comment_seed" }));
  await waitFor(() => expect(within(dialog).queryByText("Venue confirmed Thursday")).not.toBeInTheDocument());
});

it("keeps a note you wrote when saving fails, and leaves a note when you decline to delete it", async () => {
  todoNotes = [{
    id: "comment_seed", todo_id: "todo_1", body: "Venue confirmed Thursday", author: "agent", author_name: "Sarah",
    created_at: "2026-07-24T15:30:00.000Z",
  }];
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Prepare the DevCon demo" }));
  const dialog = await screen.findByRole("dialog");
  const note = within(dialog).getByLabelText("New note");

  failNoteWrites = true;
  await userEvent.type(note, "Call the caterer");
  await userEvent.click(within(dialog).getByRole("button", { name: /Post/ }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("The note was not saved");
  expect(note).toHaveValue("Call the caterer");
  await userEvent.type(note, "!");
  await waitFor(() => expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument());

  const writes = noteWrites.length;
  await userEvent.click(within(await within(dialog).findByRole("list", { name: "Task notes" })).getByRole("button", { name: /^Delete note/ }));
  await answerConfirm("Cancel");
  expect(noteWrites.length).toBe(writes);
  expect(within(dialog).getByText("Venue confirmed Thursday")).toBeInTheDocument();
  // Escape cancels the question and leaves the task open behind it.
  await userEvent.click(within(await within(dialog).findByRole("list", { name: "Task notes" })).getByRole("button", { name: /^Delete note/ }));
  await screen.findByRole("dialog", { name: "Are you sure?" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Are you sure?" })).not.toBeInTheDocument());
  expect(screen.getByRole("dialog", { name: /./ })).toBeInTheDocument();
  expect(noteWrites.length).toBe(writes);
});

it("offers no notes while a task is still being captured", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /New task/ }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).queryByLabelText("New note")).not.toBeInTheDocument();
});

/** A task being captured has no id yet, so its steps ride along on the create. */
it("captures a new task together with its subtasks", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /New task/ }));
  const dialog = await screen.findByRole("dialog");

  await userEvent.type(within(dialog).getByLabelText("Task"), "Ship the demo script");
  await userEvent.type(within(dialog).getByLabelText("New subtask"), "Draft it{Enter}");
  await userEvent.type(within(dialog).getByLabelText("New subtask"), "Read it aloud{Enter}");
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove subtask Draft it" }));
  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));

  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(todoWrites.at(-1)).toMatchObject({
    method: "POST",
    body: { title: "Ship the demo script", subtasks: [{ title: "Read it aloud" }] },
  });
});

it("filters the board by life area and opens the task editor", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Work" }));
  await waitFor(() => expect(requestedUrls.some(url => url.includes("life_area_id=area_work"))).toBe(true));

  await userEvent.click(screen.getByRole("button", { name: /New task/ }));
  expect(await screen.findByRole("dialog")).toBeInTheDocument();
});

/** The board's area filter is the one thing on it a new task can inherit. */
it("starts a new task in the life area the board is filtered to", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();

  // "My items" is the default and is not an area, so nothing is filled in.
  await userEvent.click(screen.getByRole("button", { name: /New task/ }));
  expect(within(await screen.findByRole("dialog")).getByLabelText("Life area")).toHaveValue("");
  await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  await userEvent.click(screen.getByRole("button", { name: "Work" }));
  await userEvent.click(screen.getByRole("button", { name: /New task/ }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByLabelText("Life area")).toHaveValue("area_work");

  await userEvent.type(within(dialog).getByLabelText("Task"), "Draft the agenda");
  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(todoWrites.at(-1)).toMatchObject({
    method: "POST", body: { title: "Draft the agenda", life_area_id: "area_work", life_area_source: "user" },
  });
});

/** Writes only: a reschedule is followed by the refetch it invalidated. */
const todoWriteUrls = () => requestedUrls.filter(url => /^\/api\/todos\/[^/?]+$/.test(url));

/** Opens the third view and hands back the chip named by its accessible label. */
async function openCalendar() {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Calendar" }));
  return await screen.findByRole("heading", { name: "July 2026" });
}

/**
 * Moving a chip is a pointer gesture the layout drives, and jsdom lays nothing
 * out. The keyboard path reaches the same code by date arithmetic instead, so
 * it is what the reschedules are asserted through.
 */
async function moveChip(name: string, keys: string) {
  const chip = screen.getByRole("button", { name });
  chip.focus();
  await userEvent.keyboard("m");
  await userEvent.keyboard(keys);
}

it("places every due date and reminder on the month grid", async () => {
  await openCalendar();

  // A due date sitting on midnight is the all-day convention the list view
  // prints as a bare day, and its two reminders are cards of their own.
  const wednesday = screen.getByLabelText("Wednesday, July 29");
  await userEvent.click(within(wednesday).getByRole("button", { name: /^\+\d+ more$/ }));
  expect(within(wednesday).getByRole("button", { name: "Due · Review RFC for Alex · Jul 29" })).toBeInTheDocument();
  expect(within(wednesday).getByRole("button", { name: "Reminder · Review RFC for Alex · Jul 29 · 9:00 AM" })).toBeInTheDocument();
  expect(within(wednesday).getByRole("button", { name: "Extra reminder · Review RFC for Alex · Jul 29 · 2:00 PM" })).toBeInTheDocument();

  // A step keeps its own date and says whose step it is, which is the same
  // relationship the connector lines draw.
  const august = screen.getByLabelText("Saturday, August 1");
  await userEvent.click(within(august).getByRole("button", { name: /^\+\d+ more$/ }));
  expect(within(august).getByRole("button", {
    name: "Due · Write the outline, step of Prepare the DevCon demo · Aug 1 · 12:00 PM",
  })).toBeInTheDocument();
  expect(screen.getByText("Part of Prepare the DevCon demo, which has 1 step.")).toBeInTheDocument();

  // Anything with no deadline waits beside the grid instead of going missing,
  // with the steps filed under the task they belong to.
  const rail = screen.getByLabelText("Unscheduled tasks");
  const parent = within(rail).getByRole("button", { name: "Due · Wrap the sprint · no date yet" });
  expect(within(rail).getByRole("button", {
    name: "Due · Send the recap, step of Wrap the sprint · no date yet",
  })).toBeInTheDocument();
  expect(within(rail).getByText("Steps of Wrap the sprint")).toBeInTheDocument();
  // The count is what says a chain is there before anything has been hovered.
  expect(within(parent).getByText("1")).toBeInTheDocument();
  // Which date is missing is said on the card, not left to the column heading.
  expect(within(parent).getByText("No due date")).toBeInTheDocument();
});

it("reschedules a due date by moving its chip to another day", async () => {
  await openCalendar();
  const writes = todoWrites.length;

  await moveChip("Due · Review RFC for Alex · Jul 29", "{ArrowRight}{Enter}");

  await waitFor(() => expect(todoWrites.length).toBe(writes + 1));
  // The day changes and the time of day does not, so an all-day task stays one.
  expect(todoWrites.at(-1)).toMatchObject({ method: "PATCH", body: { due_at: "2026-07-30T04:00:00.000Z" } });
  expect(todoWriteUrls().at(-1)).toBe("/api/todos/todo_reminder");
});

/** The API refuses a reminder in the past, so the drop is refused before it. */
it("refuses to move a reminder into the past", async () => {
  await openCalendar();
  const writes = todoWrites.length;

  await moveChip("Reminder · Review RFC for Alex · Jul 29 · 9:00 AM", "{ArrowLeft>6/}{Enter}");

  expect(await screen.findByText("A reminder has to be in the future.")).toBeInTheDocument();
  expect(todoWrites.length).toBe(writes);
});

it("moves a step on its own, and with its task when Shift is held", async () => {
  await openCalendar();
  const august = screen.getByLabelText("Saturday, August 1");
  await userEvent.click(within(august).getByRole("button", { name: /^\+\d+ more$/ }));

  const alone = todoWrites.length;
  await moveChip("Due · Write the outline, step of Prepare the DevCon demo · Aug 1 · 12:00 PM", "{ArrowRight}{Enter}");
  await waitFor(() => expect(todoWrites.length).toBe(alone + 1));
  expect(todoWriteUrls().at(-1)).toBe("/api/todos/todo_sub");

  // The parent moving with Shift down carries every dated step by the same
  // offset, so a project that slips a day does not leave its work behind.
  const chain = todoWrites.length;
  await moveChip("Due · Prepare the DevCon demo · Aug 1 · 12:00 PM", "{ArrowRight}{Shift>}{Enter}{/Shift}");
  await waitFor(() => expect(todoWrites.length).toBe(chain + 2));
  expect(todoWrites.slice(chain)).toEqual([
    { method: "PATCH", body: { due_at: "2026-08-02T16:00:00.000Z" } },
    { method: "PATCH", body: { due_at: "2026-08-02T16:00:00.000Z" } },
  ]);
  expect(todoWriteUrls().slice(-2)).toEqual(["/api/todos/todo_1", "/api/todos/todo_sub"]);
});

it("switches to a week of half-hour slots and captures a task from an empty one", async () => {
  await openCalendar();
  await userEvent.click(screen.getByRole("button", { name: "Week" }));
  await userEvent.click(screen.getByRole("button", { name: "Next week" }));
  expect(screen.getByRole("heading", { name: "Jul 26 – Aug 1, 2026" })).toBeInTheDocument();

  // A due date with no hour on it sits above the timed grid; a reminder lands
  // in the slot that holds its time.
  await userEvent.click(screen.getByRole("button", { name: "Expand tasks due at any time" }));
  const anyTime = screen.getByLabelText("Any time, Wednesday, July 29");
  const due = within(anyTime).getByRole("button", { name: "Due · Review RFC for Alex · Jul 29" });
  const reminder = screen.getByRole("button", { name: "Reminder · Review RFC for Alex · Jul 29 · 9:00 AM" });
  expect(reminder.closest("[data-time]")).toHaveAttribute("data-time", "09:00");
  // The two dates one task holds are told apart on the cards themselves, not
  // just by where they landed.
  expect(within(due).getByText("Due · any time")).toBeInTheDocument();
  expect(within(reminder).getByText("Reminder · 9:00 AM")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Add a task on Friday, July 31" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByLabelText(/^Due/)).toHaveValue("2026-07-31T09:00");
});

describe("opening a task in the chat", () => {
  beforeEach(() => { window.localStorage.removeItem("fieldnote:todos:open-in"); });

  it("starts a new-task message when an empty day is pressed, and opens no form", async () => {
    await openCalendar();
    await userEvent.click(screen.getByRole("button", { name: "Add a task on Friday, July 31" }));
    await expectPanel(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(agentPanel() as HTMLElement).getByPlaceholderText(/Ask about your work/))
      .toHaveValue("Add a task due Friday, July 31 (2026-07-31) at 9:00 AM: ");
  });

  it("names the area a task is for when the filter picks one of yours, but never a group's name", async () => {
    window.localStorage.setItem("fieldnote:todos:area", "area_work");
    await openCalendar();
    await userEvent.click(screen.getByRole("button", { name: "Add a task on Friday, July 31" }));
    expect(within(agentPanel() as HTMLElement).getByPlaceholderText(/Ask about your work/))
      .toHaveValue("Add a task in Work due Friday, July 31 (2026-07-31) at 9:00 AM: ");

    cleanup();
    window.localStorage.setItem("fieldnote:todos:area", "area_group");
    await openCalendar();
    await userEvent.click(screen.getByRole("button", { name: "Add a task on Friday, July 31" }));
    // A group's name is whatever its members called it, so it is not written into the owner's own sentence.
    expect(within(agentPanel() as HTMLElement).getByPlaceholderText(/Ask about your work/))
      .toHaveValue("Add a task due Friday, July 31 (2026-07-31) at 9:00 AM: ");
  });

  it("attaches a chip, and offers the same button on the chip itself", async () => {
    await openCalendar();
    await userEvent.click(screen.getByRole("button", { name: "Due · Review RFC for Alex · Jul 29" }));
    await expectPanel(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(agentPanel() as HTMLElement).getByText("Review RFC for Alex")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Attached to chat: Review RFC for Alex/ }).length).toBeGreaterThan(0);
  });

  it("opens the form from the pencil, and on an Alt-click", async () => {
    await openCalendar();
    await userEvent.click(screen.getAllByRole("button", { name: "Edit: Review RFC for Alex" })[0]);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    cleanup();

    window.localStorage.setItem("fieldnote:todos:view", "table");
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    fireEvent.click(within(taskRow("Prepare the DevCon demo")).getByRole("button", { name: "Prepare the DevCon demo" }), { altKey: true });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("attaches a list row on a plain click", async () => {
    renderAt("/todos");
    expect(await screen.findByText("The board.")).toBeInTheDocument();
    const row = taskRow("Prepare the DevCon demo");
    await userEvent.click(within(row).getByRole("button", { name: "Prepare the DevCon demo" }));
    await expectPanel(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Attached to chat: Prepare the DevCon demo" }))
      .toBeInTheDocument();
  });

  it("is a setting that defaults to chat and is remembered", async () => {
    renderAt("/settings");
    const chat = await screen.findByRole("radio", { name: "Open in chat" });
    expect(chat).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Open the editor" }));
    expect(window.localStorage.getItem("fieldnote:todos:open-in")).toBe("editor");
  });
});

it("comes back to the view and filters the last visit left set", async () => {
  const first = await openCalendar();
  expect(first).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Week" }));
  await userEvent.click(screen.getByRole("button", { name: /Hide done/ }));
  cleanup();

  // A second visit opens where the first one stopped rather than back on the
  // list, and still has the finished work put away.
  renderAt("/todos");
  expect(await screen.findByRole("heading", { name: "Jul 19 – 25, 2026" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Show done/ })).toBeInTheDocument();
});

it("folds the any-time row down to one line a task until it is opened", async () => {
  await openCalendar();
  await userEvent.click(screen.getByRole("button", { name: "Week" }));
  await userEvent.click(screen.getByRole("button", { name: "Next week" }));

  // Folded, a card is a title and nothing else, so a row of undated work does
  // not push the hours off the screen.
  const anyTime = screen.getByLabelText("Any time, Wednesday, July 29");
  const due = within(anyTime).getByRole("button", { name: "Due · Review RFC for Alex · Jul 29" });
  expect(due).toHaveClass("dense");
  expect(within(due).queryByText("Due · any time")).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Expand tasks due at any time" }));
  expect(within(anyTime).getByRole("button", { name: "Due · Review RFC for Alex · Jul 29" }))
    .not.toHaveClass("dense");
  expect(within(anyTime).getByText("Due · any time")).toBeInTheDocument();
});

it("puts the undated rail and its steps away on request", async () => {
  await openCalendar();
  const rail = screen.getByLabelText("Unscheduled tasks");
  expect(within(rail).getByRole("button", {
    name: "Due · Send the recap, step of Wrap the sprint · no date yet",
  })).toBeInTheDocument();

  // Steps are undated on purpose, being the checklist under something already
  // scheduled, so the rail can list only work that has no home at all.
  await userEvent.click(within(rail).getByRole("button", { name: /Hide 1 undated step/ }));
  expect(within(rail).queryByText("Steps of Wrap the sprint")).not.toBeInTheDocument();
  expect(within(rail).getByRole("button", { name: "Due · Wrap the sprint · no date yet" })).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "No due date" }));
  expect(screen.queryByLabelText("Unscheduled tasks")).not.toBeInTheDocument();
});

it("says how many links it has to draw and goes quiet when it has none", async () => {
  await openCalendar();
  // One dated task on this month has a step with a date of its own.
  expect(screen.getByRole("button", { name: "Links (1)" })).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "Week" }));
  const idle = screen.getByRole("button", { name: "Links" });
  expect(idle).toBeDisabled();
  expect(idle).toHaveAttribute("title", "No task on this range has a step with a date of its own");
});

it("keeps the hidden-done filter when the calendar takes over the page", async () => {
  renderAt("/todos");
  expect(await screen.findByText("The board.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /Hide done/ }));
  await userEvent.click(screen.getByRole("button", { name: "Calendar" }));

  expect(await screen.findByRole("heading", { name: "July 2026" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Due · Prepare the DevCon demo · Aug 1 · 12:00 PM" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Book the flight/ })).not.toBeInTheDocument();
});

it("edits the reminder and its extras from the task editor", async () => {
  const timezone = "America/New_York";
  const inDays = (days: number) =>
    toZonedDateTimeLocal(new Date(Date.now() + days * 86_400_000).toISOString(), timezone);
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Review RFC for Alex" }));
  const dialog = await screen.findByRole("dialog");

  // The schedule the agent wrote is what the form opens with, in the timezone the
  // user reads everything else in.
  const primary = within(dialog).getByLabelText(/Remind me/);
  expect(primary).toHaveValue("2026-07-29T09:00");
  expect(within(dialog).getByLabelText("Extra reminder 1")).toHaveValue("2026-07-29T14:00");

  // A reminder in the past would fire the moment it was saved, so it is refused
  // before the write rather than after it.
  const writes = todoWrites.length;
  fireEvent.change(primary, { target: { value: "2020-01-01T09:00" } });
  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
  expect(await within(dialog).findByText("A new reminder has to be in the future.")).toBeInTheDocument();
  expect(todoWrites.length).toBe(writes);

  fireEvent.change(primary, { target: { value: inDays(2) } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove extra reminder 1" }));
  await userEvent.click(within(dialog).getByRole("button", { name: /Add a reminder/ }));
  fireEvent.change(within(dialog).getByLabelText("Extra reminder 1"), { target: { value: inDays(3) } });
  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));

  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(todoWrites.at(-1)).toMatchObject({
    method: "PATCH",
    body: {
      reminder_at: zonedDateTimeLocalToIso(inDays(2), timezone),
      extra_reminders: [zonedDateTimeLocalToIso(inDays(3), timezone)],
    },
  });
});

it("describes a repeating task by its rule and sends the rule instead of dates", async () => {
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Review RFC for Alex" }));
  const dialog = await screen.findByRole("dialog");

  // Choosing a repeat swaps the dated fields for the rule's own controls.
  await userEvent.selectOptions(within(dialog).getByLabelText("Repeats"), "weekly");
  expect(within(dialog).queryByLabelText(/Remind me/)).not.toBeInTheDocument();
  expect(within(dialog).queryByLabelText(/^Due/)).not.toBeInTheDocument();
  expect(within(dialog).getByLabelText("Parent")).toBeDisabled();

  // Weekly without a day is not a schedule, so it is refused before the write.
  const writes = todoWrites.length;
  fireEvent.change(within(dialog).getByLabelText(/^At/), { target: { value: "21:00" } });
  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
  expect(await within(dialog).findByText("Pick at least one day of the week.")).toBeInTheDocument();
  expect(todoWrites.length).toBe(writes);

  await userEvent.click(within(dialog).getByRole("button", { name: "Monday" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Friday" }));
  // Mon and Fri are three days apart, so a text the day before still lands after
  // the previous occurrence is over; a daily task at 9pm cannot offer that.
  expect(within(dialog).getByRole("option", { name: "1 day before" })).toBeInTheDocument();
  await userEvent.selectOptions(within(dialog).getByLabelText("Text me"), "15");
  expect(within(dialog).getByText("Mon, Fri at 9:00 PM · 15 minutes before")).toBeInTheDocument();

  await userEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  const write = todoWrites.at(-1) as { method: string; body: Record<string, unknown> };
  expect(write.method).toBe("PATCH");
  expect(write.body.recurrence).toEqual({ freq: "weekly", interval: 1, weekdays: [1, 5], time: "21:00", lead_minutes: 15 });
  // The rule owns the schedule, so no stale wall-clock values ride along.
  expect(write.body).not.toHaveProperty("due_at");
  expect(write.body).not.toHaveProperty("reminder_at");
});

it("keeps a daily task's text within the day and offers a checklist that comes round with it", async () => {
  renderAt("/todos");
  await userEvent.click(await screen.findByRole("button", { name: "Review RFC for Alex" }));
  const dialog = await screen.findByRole("dialog");

  await userEvent.selectOptions(within(dialog).getByLabelText("Repeats"), "daily");
  fireEvent.change(within(dialog).getByLabelText(/^At/), { target: { value: "09:00" } });
  // Every day at 9 rolls on at midnight, so a text a day ahead would already be
  // late when it was scheduled; an hour ahead is fine.
  expect(within(dialog).queryByRole("option", { name: "1 day before" })).not.toBeInTheDocument();
  expect(within(dialog).getByRole("option", { name: "1 hour before" })).toBeInTheDocument();
  expect(within(dialog).getByText(/its subtasks open again/)).toBeInTheDocument();
  expect(within(dialog).getByLabelText("New subtask")).toBeInTheDocument();
});

it("opens a task from the keyboard and traps focus in the editor", async () => {
  renderAt("/todos");
  const title = await screen.findByRole("button", { name: "Prepare the DevCon demo" });

  title.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

  // Shift+Tab off the first control has to wrap to the last one rather than
  // escaping to the page behind the dialog.
  const controls = [...dialog.querySelectorAll<HTMLElement>("button,input,select,textarea")];
  controls[0].focus();
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(controls.at(-1));

  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(document.activeElement).toBe(title);
});

it("keeps the settings tabs in the address and moves between them with the arrow keys", async () => {
  renderAt("/settings?tab=connections");
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  const tabs = screen.getAllByRole("tab").filter(tab => tab.id.startsWith("settings-tab-"));
  expect(tabs).toHaveLength(8);
  const connections = screen.getByRole("tab", { name: /Connections/ });
  expect(connections).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", connections.id);
  expect(screen.getByText("Meeting notes")).toBeInTheDocument();
  expect(screen.queryByText("Message provider")).not.toBeInTheDocument();

  connections.focus();
  await userEvent.keyboard("{ArrowRight}");
  const advanced = screen.getByRole("tab", { name: /Advanced/ });
  expect(advanced).toHaveAttribute("aria-selected", "true");
  expect(advanced).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: /General/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{End}");
  expect(screen.getByRole("tab", { name: /Advanced/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Home}");
  expect(screen.getByText("Appearance")).toBeInTheDocument();
});

it("gives the schedule and the classifications tabs of their own", async () => {
  renderAt("/settings");
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  expect(screen.getByText("Appearance")).toBeInTheDocument();
  expect(screen.queryByText("Classifications")).not.toBeInTheDocument();
  await openTab(/Organize/);
  expect(await screen.findByText("Classifications")).toBeVisible();
  await openTab(/Schedule/);
  expect(await screen.findByText("Delivery schedule")).toBeVisible();
  expect(screen.getByRole("tab", { name: /Schedule/ })).toHaveTextContent(/Delivery on|Paused|\d/);
});

it("gives group chats a tab of their own, apart from the message provider", async () => {
  renderAt("/settings?tab=messaging");
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  expect(screen.getByText("Message provider")).toBeInTheDocument();
  expect(screen.queryByText("Who can talk to the assistant")).not.toBeInTheDocument();
  await openTab(/Group chats/);
  expect(await screen.findByText("Who can talk to the assistant")).toBeVisible();
  expect(screen.getByRole("tab", { name: /Group chats/ })).toHaveAttribute("aria-selected", "true");
});

it("falls back to the first settings tab for a tab it does not know", async () => {
  renderAt("/settings?tab=nonsense");
  expect(await screen.findByText("Settings.")).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /General/ })).toHaveAttribute("aria-selected", "true");
});

it("lists hosted pages with who can open them, shows poll results, and revokes a link", async () => {
  renderAt("/pages");
  expect(await screen.findByText("Pages.")).toBeInTheDocument();
  expect(await screen.findByText("Dinner Friday")).toBeInTheDocument();
  expect(document.querySelector(".page-audience.shared")).toHaveTextContent("Shared");
  expect(screen.getByText("Private")).toBeInTheDocument();
  expect(screen.getByText("In Home")).toBeInTheDocument();
  expect(screen.getByText("4 views")).toBeInTheDocument();
  expect(screen.getByText("2 answers")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Results" }));
  expect(await screen.findByText("Where to eat?")).toBeInTheDocument();
  expect(screen.getByText("Sarah, Dev")).toBeInTheDocument();

  await userEvent.click(screen.getAllByRole("button", { name: /Revoke/ })[0]);
  await answerConfirm("Revoke");
  await waitFor(() => expect(revokedPages).toEqual(["page_poll"]));
});

it("lists the pictures the assistant kept, filters them, and deletes one", async () => {
  renderAt("/attachments");
  expect(await screen.findByText("Pictures, kept.")).toBeInTheDocument();
  expect(await screen.findByText("Corner Market, invoice 4471, total 42.17 USD.")).toBeInTheDocument();
  expect(screen.getByText("A dog on a beach.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "From memory" })).toHaveAttribute("href", "/memories?open=memory_1");
  // The card's picture is decoration (its name is on the button), so it has no image role.
  const openReceipt = screen.getByRole("button", { name: /^Open saved document/ });
  expect(openReceipt.querySelector("img")).toHaveAttribute("src", "/api/attachments/attachment_receipt/file");

  await userEvent.click(screen.getByRole("button", { name: "Documents" }));
  await waitFor(() => expect(screen.queryByText("A dog on a beach.")).not.toBeInTheDocument());
  expect(requestedUrls.some(url => url.includes("/api/attachments?") && url.includes("kind=document"))).toBe(true);

  // The full picture opens beside what was read off it.
  await userEvent.click(screen.getByRole("button", { name: /^Open saved document/ }));
  const viewer = await screen.findByRole("dialog");
  expect(within(viewer).getByRole("img")).toHaveAttribute("src", "/api/attachments/attachment_receipt/file");
  await userEvent.keyboard("{Escape}");

  const listRequests = () => requestedUrls.filter(url => url.includes("/api/attachments?")).length;
  const before = listRequests();
  await userEvent.click(screen.getByRole("button", { name: /^Delete saved document/ }));
  expect(await screen.findByRole("dialog", { name: "Are you sure?" })).toHaveTextContent(/conversation/i);
  await answerConfirm("Delete");
  await waitFor(() => expect(deletedAttachments).toEqual(["attachment_receipt"]));
  await waitFor(() => expect(listRequests()).toBeGreaterThan(before));
});

it("says so when a picture could not be deleted", async () => {
  attachmentDeleteFails = true;
  renderAt("/attachments");
  expect(await screen.findByText("A dog on a beach.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^Delete saved document/ }));
  await answerConfirm("Delete");
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be deleted");
  expect(deletedAttachments).toEqual([]);
});

it("looks at a memory's picture without opening the memory behind it", async () => {
  renderAt("/memories");
  expect(await screen.findByText("Venue wifi")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^Open saved document/ }));
  const viewer = await screen.findByRole("dialog");
  // The viewer is drawn outside the row but React still routes its clicks through it.
  await userEvent.click(within(viewer).getByRole("img"));
  await userEvent.click(within(viewer).getByText("Corner Market, invoice 4471, total 42.17 USD."));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("switches memory views and searches by meaning", async () => {
  renderAt("/memories");
  expect(await screen.findByText("Memory, made useful.")).toBeInTheDocument();
  expect(await screen.findByText("Talk framing")).toBeInTheDocument();
  expect(screen.getByText("Venue wifi")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Facts" }));
  expect(await screen.findByText("Venue wifi")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText("Talk framing")).not.toBeInTheDocument());

  await userEvent.click(screen.getByRole("button", { name: "Journals" }));
  expect(await screen.findByText("Good run-through", { exact: false })).toBeInTheDocument();
  expect(screen.getByText("July 18, 2026")).toBeInTheDocument();
  // A group's shared entry is under its own area, and shows one mood chip per person rather than the blend.
  expect(screen.queryByText("Day wrap-up – Home", { exact: false })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Home" }));
  const shared = (await screen.findByText("Day wrap-up – Home", { exact: false })).closest("article") as HTMLElement;
  const chips = within(shared).getAllByTitle(/of 5$/);
  expect(chips.map(chip => chip.getAttribute("title"))).toEqual(["Sarah: drained, 2 of 5", "you: good, 4 of 5"]);
  expect(within(shared).queryByText("Sarah drained · the owner good")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "My items" }));

  await userEvent.click(screen.getByRole("button", { name: "Everything" }));
  const search = await screen.findByPlaceholderText("Search by meaning, person, place, or phrase…");
  // Nothing is being ranked until there is a query, so no engine is claimed.
  expect(screen.queryByText("Ranked by Algolia")).not.toBeInTheDocument();
  await userEvent.type(search, "wifi");
  expect(await screen.findByText("Venue wifi")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText("Talk framing")).not.toBeInTheDocument());
  expect(await screen.findByText("Ranked by Algolia")).toBeInTheDocument();
  expect(requestedUrls.some(url => url.includes("/api/memories?") && url.includes("query=wifi"))).toBe(true);

  await userEvent.clear(search);
  await userEvent.type(search, "nothing here");
  expect(await screen.findByText("No memories match this view.")).toBeInTheDocument();
});

it("opens a memory from anywhere on its row, not only its title", async () => {
  renderAt("/memories");
  const title = await screen.findByRole("button", { name: "Venue wifi" });
  const row = title.closest("tr") as HTMLElement;
  // An untitled entry, or one whose moods fill the title cell, leaves little title to hit.
  await userEvent.click(row.querySelectorAll("td")[4]);
  expect(await screen.findByRole("dialog")).toHaveTextContent("Edit memory");
});

it("previews markdown while editing a memory", async () => {
  renderAt("/memories?open=memory_1");
  const editor = await screen.findByRole("dialog");
  expect(editor).toHaveTextContent("Edit memory");

  const content = editor.querySelector("textarea") as HTMLTextAreaElement;
  await userEvent.clear(content);
  await userEvent.type(content, "## Framing{Enter}Lead with **the contract**.");
  await userEvent.click(within(editor).getByRole("tab", { name: /Preview/ }));

  expect(within(editor).getByRole("heading", { name: "Framing" })).toBeInTheDocument();
  expect(within(editor).getByText("the contract").tagName).toBe("STRONG");

  await userEvent.click(within(editor).getByRole("tab", { name: /Write/ }));
  expect(editor.querySelector("textarea")).toHaveValue("## Framing\nLead with **the contract**.");
});

/**
 * A shared entry's moods are each person's, recorded from the chat. The editor
 * shows them and leaves them alone: saving a retitled entry sends no mood
 * fields, so the derived label and average stay true to the people underneath.
 */
it("shows a shared entry's moods read-only and saves without touching them", async () => {
  renderAt("/memories?open=memory_home_day");
  const editor = await screen.findByRole("dialog");
  expect(editor).toHaveTextContent("Moods, one each");
  const chips = within(editor).getAllByTitle(/of 5$/);
  expect(chips.map(chip => chip.getAttribute("title"))).toEqual(["Sarah: drained, 2 of 5", "you: good, 4 of 5"]);
  expect(within(editor).queryByRole("button", { name: /Mood 3 of 5/ })).not.toBeInTheDocument();
  expect(within(editor).queryByLabelText("In your own words")).not.toBeInTheDocument();

  const title = within(editor).getByPlaceholderText("Optional, but useful");
  await userEvent.clear(title);
  await userEvent.type(title, "Day wrap-up – Home, revised");
  await userEvent.click(within(editor).getByRole("button", { name: "Save memory" }));
  await waitFor(() => {
    const patch = vi.mocked(fetch).mock.calls.find(([input, init]) => String(input).includes("/api/memories/memory_home_day") && init?.method === "PATCH");
    expect(patch).toBeTruthy();
    const body = JSON.parse(String(patch![1]?.body)) as Record<string, unknown>;
    expect(body.title).toBe("Day wrap-up – Home, revised");
    expect("mood_score" in body).toBe(false);
    expect("mood_label" in body).toBe(false);
    expect("moods" in body).toBe(false);
  });
});

it("asks before deleting a memory", async () => {
  renderAt("/memories");
  expect(await screen.findByText("Talk framing")).toBeInTheDocument();
  const before = requestedUrls.length;

  await userEvent.click(screen.getAllByRole("button", { name: "Delete memory" })[0]);
  await answerConfirm("Cancel");
  expect(requestedUrls.slice(before).some(url => url.includes("/api/memories/memory_1"))).toBe(false);

  await userEvent.click(screen.getAllByRole("button", { name: "Delete memory" })[0]);
  await answerConfirm("Delete");
  await waitFor(() =>
    expect(requestedUrls.some(url => url.includes("/api/memories/memory_1"))).toBe(true));
});

describe("session expiry", () => {
  function stubLocation(pathname: string, search = "") {
    const original = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...original, pathname, search, assign },
    });
    return {
      assign,
      restore: () => Object.defineProperty(window, "location", { configurable: true, value: original }),
    };
  }

  it("sends an expired session back to login with the current path preserved", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 401 }));
    const location = stubLocation("/memories", "?kind=fact");
    try {
      await expect(api.memories({ kind: "all", query: "" })).rejects.toThrowError(/Authentication required/);
      expect(location.assign).toHaveBeenCalledWith("/login?next=%2Fmemories%3Fkind%3Dfact");
    } finally {
      location.restore();
    }
  });

  it("never redirects away from the login page itself", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 401 }));
    const location = stubLocation("/login");
    try {
      await expect(api.health()).rejects.toThrowError(/Authentication required/);
      expect(location.assign).not.toHaveBeenCalled();
    } finally {
      location.restore();
    }
  });
});

it("aborts an agent tool call whose response never arrives", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(fetch).mockImplementationOnce((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const pending = expect(api.executeAgentTool("create_memory", { content: "My name is Natan" }))
      .rejects.toThrowError(/abort/i);
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
  } finally {
    vi.useRealTimers();
  }
});

describe("the Insights page", () => {
  it("is one of the secondary pages", async () => {
    renderAt("/");
    const more = await screen.findByRole("navigation", { name: "Secondary pages" });
    expect(within(more).getByRole("link", { name: "Insights" })).toHaveAttribute("href", "/insights");
  });

  it("shows the headline numbers and a section each for tasks, memories and the assistant", async () => {
    renderAt("/insights");
    const highlights = await screen.findByRole("region", { name: "Highlights" });
    expect(within(highlights).getByText("Tasks completed").closest("div")).toHaveTextContent(/^Tasks completed9/);
    expect(within(highlights).getByText("64%")).toBeInTheDocument();
    expect(within(highlights).getByText("4 days")).toBeInTheDocument();
    expect(within(highlights).getByText("27")).toBeInTheDocument();
    for (const name of ["Tasks", "Memories and mood", "Assistant"]) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument();
    }
    expect(screen.getByText("Water the plants")).toBeInTheDocument();
    expect(screen.getByText("create todo")).toBeInTheDocument();
    expect(insightsRequests[0]).toContain("days=30");
  });

  it("reads a chart's values out beside it, not only on hover", async () => {
    renderAt("/insights");
    await screen.findByRole("region", { name: "Highlights" });
    const group = screen.getByRole("group", { name: "Average mood by weekday" });
    expect(within(group).getByText("Mon: 4.0 of 5")).toBeInTheDocument();
  });

  it("asks again for a longer window and remembers the choice", async () => {
    renderAt("/insights");
    await screen.findByRole("region", { name: "Highlights" });
    await userEvent.click(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: "90 days" }));
    await waitFor(() => expect(insightsRequests.some(request => request.includes("days=90"))).toBe(true));
    expect(window.localStorage.getItem("fieldnote:insights:range")).toBe("90");

    cleanup();
    renderAt("/insights");
    await screen.findByRole("region", { name: "Highlights" });
    expect(screen.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
  });
});
